// Loaded before every other module, since several read their settings from .env as they load
import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import { apiRouter } from './server/routes.js';
import { getUserDatabase, updateUserDatabase, saveUserDatabase } from './server/db.js';
import { exchangeStravaCode, syncStravaActivities } from './server/strava.js';
import { consumeOAuthState, guestsAllowed, verifySchedulerToken } from './server/auth.js';
import { runScheduledWork } from './server/scheduler.js';
import { WEBHOOK_PATH, answerValidation, ensureWebhookSubscription, handleEvent, parseEvent } from './server/stravaWebhook.js';
import { watchPlanChanges } from './server/intervals.js';
import { watchNewActivities } from './server/checkIns.js';


// Plan changes go on to intervals.icu and from there to Garmin watches
watchPlanChanges();
// Check-ins also for activities a sync finds before Strava's webhook does
watchNewActivities();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

app.use(express.json());

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!
  ));
}

// Health check (not /healthz: Cloud Run reserves paths ending in "z")
app.get('/health', (_req, res) => {
  res.type('text/plain').send('ok');
});

// Scheduled work (Strava auto-sync, morning notifications). Deployed, only Cloud Scheduler may call it.
app.post('/internal/cron', async (req, res) => {
  if (isProduction && !(await verifySchedulerToken(req.get('authorization')))) return res.status(403).end();
  try {
    res.json(await runScheduledWork());
  } catch (err: any) {
    console.error('Scheduled work failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// Strava's webhook (see server/stravaWebhook.ts): Strava checks the address once, then posts its events.
// Strava wants an answer within 2 seconds, so events are handled after answering.
app.get(WEBHOOK_PATH, (req, res) => {
  const challenge = answerValidation(req.query);
  if (challenge === null) return res.status(403).end();
  res.json({ 'hub.challenge': challenge });
});
app.post(WEBHOOK_PATH, (req, res) => {
  res.status(200).end();
  const event = parseEvent(req.body);
  if (event) handleEvent(event);
});

// Public settings the sign-in screen needs before anyone is signed in
app.get('/api/public-config', (_req, res) => {
  res.json({ guestsAllowed: guestsAllowed() });
});

// Mount API routes
app.use('/api', apiRouter);

// Third-Party OAuth callback according to oauth-integration skill
const oauthCallbackHandler = async (req: Request, res: Response) => {
  const { code, error } = req.query;

  if (error) {
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>Strava Connection Cancelled</title></head>
        <body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 32px; text-align: center;">
          <h2 style="color: #ef4444;">Strava Connection Error</h2>
          <p>${escapeHtml(error)}</p>
          <button onclick="window.close()" style="background: #334155; color: white; padding: 8px 16px; border: none; border-radius: 6px; cursor: pointer;">Close Window</button>
        </body>
      </html>
    `);
  }

  if (!code || typeof code !== 'string') {
    return res.status(400).send('Authorization code missing.');
  }

  try {
    const userId = typeof req.query.state === 'string' ? consumeOAuthState(req.query.state) : null;
    if (!userId) {
      throw new Error('This Strava sign-in link has expired. Please start the connection again from the app.');
    }
    const db = await getUserDatabase(userId);
    const clientId = process.env.STRAVA_CLIENT_ID || db.stravaAuth.clientId;
    const clientSecret = process.env.STRAVA_CLIENT_SECRET || db.stravaAuth.clientSecret;

    if (!clientId || !clientSecret) {
      throw new Error('Strava Client ID or Secret is not configured.');
    }

    const { accessToken, refreshToken, expiresAt, athlete } = await exchangeStravaCode(
      clientId,
      clientSecret,
      code
    );

    // Update database credentials & athlete info for this user
    await updateUserDatabase(userId, data => {
      data.stravaAuth.accessToken = accessToken;
      data.stravaAuth.refreshToken = refreshToken;
      data.stravaAuth.expiresAt = expiresAt;
      data.stravaAuth.isConnected = true;
      data.stravaAuth.connectedAt = new Date().toISOString();
      data.stravaAuth.scope = typeof req.query.scope === 'string' ? req.query.scope : undefined;
      if (data.activityNaming) data.activityNaming.needsPermission = undefined;
      // Fetched again with the permissions just granted
      data.shoes = undefined;

      if (athlete) {
        if (athlete.id) data.athlete.stravaAthleteId = athlete.id;
        if (athlete.firstname) data.athlete.firstname = athlete.firstname;
        if (athlete.lastname) data.athlete.lastname = athlete.lastname;
        if (athlete.profile_medium) data.athlete.profileMedium = athlete.profile_medium;
        if (athlete.city) data.athlete.city = athlete.city;
        if (athlete.country) data.athlete.country = athlete.country;
      }
    });

    // Import the athlete's history in the background. Started before responding, so the app's
    // status poll already sees the sync as running when the popup reports success.
    const syncDb = await getUserDatabase(userId);
    syncStravaActivities(syncDb, { fullSync: true })
      .then(() => {
        saveUserDatabase(userId, syncDb);
        console.log(`Initial Strava sync completed successfully for user ${userId}.`);
      })
      .catch(syncErr => {
        console.error(`Initial Strava background sync error for user ${userId}:`, syncErr);
      });

    // Send postMessage and auto-close popup window
    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <title>Strava Connected</title>
        </head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #090d16; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center;">
          <div style="background: #131c2e; padding: 32px; border-radius: 16px; border: 1px solid #1e293b; max-width: 400px; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);">
            <div style="width: 56px; height: 56px; border-radius: 28px; background: #fc4c02; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px;">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="white">
                <path d="M15.387 17.944l-2.089-4.116h-3.065L15.387 24l5.15-10.172h-3.066m-7.008-5.599l2.836 5.598h4.172L10.463 0l-7.925 15.65h4.172"/>
              </svg>
            </div>
            <h2 style="font-size: 20px; font-weight: 700; margin: 0 0 8px; color: #f8fafc;">Strava Connected!</h2>
            <p style="color: #94a3b8; font-size: 14px; margin: 0 0 20px;">Your activities are now syncing with your AI Endurance training plan. This window will close shortly.</p>
            <div style="color: #10b981; font-size: 13px; font-weight: 600;">Closing window...</div>
          </div>
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS' }, '*');
              setTimeout(() => {
                window.close();
              }, 1200);
            } else {
              window.location.href = '/';
            }
          </script>
        </body>
      </html>
    `);
  } catch (error: any) {
    console.error('OAuth callback error:', error);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
        <body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 32px; text-align: center;">
          <h2 style="color: #ef4444;">Authentication Failed</h2>
          <p>${escapeHtml(error.message || 'Unknown error during token exchange')}</p>
          <button onclick="window.close()" style="background: #334155; color: white; padding: 8px 16px; border: none; border-radius: 6px; cursor: pointer;">Close</button>
        </body>
      </html>
    `);
  }
};

// Register both /auth/callback and /auth/callback/ as recommended by oauth skill
app.get(['/auth/callback', '/auth/callback/'], oauthCallbackHandler);

// Locally a timer stands in for Cloud Scheduler (Cloud Run sets K_SERVICE; its instances sleep between requests)
if (!process.env.K_SERVICE) {
  setInterval(() => {
    runScheduledWork().catch(err => console.error('Scheduled work failed:', err));
  }, 10 * 60 * 1000);
}

async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    // Built files have content hashes in their names and never change; everything else is revalidated
    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          res.setHeader('Cache-Control', filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      })
    );
    // The app's pages (/coach, /map/peaks, …) are routed in the browser; missing files stay 404s
    app.get('/{*splat}', (req, res) => {
      if (path.extname(req.path) || req.path.startsWith('/api/')) return res.status(404).end();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    // Strava can only reach a public address; locally, syncs and opening the app pick up new activities
    const appUrl = process.env.APP_URL;
    if (isProduction && appUrl?.startsWith('https://')) ensureWebhookSubscription(appUrl);
  });
}

startServer();
