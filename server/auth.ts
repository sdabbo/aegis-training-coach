import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// Firebase ID tokens are signed by Google's securetoken service account
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

const firebaseProjectId: string = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf-8')
).projectId;

// Google's own ID tokens, which Cloud Scheduler sends for its service account
const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

// True for Cloud Scheduler's calls: a Google-signed token for CRON_SERVICE_ACCOUNT, issued for this service
export async function verifySchedulerToken(authHeader: string | undefined): Promise<boolean> {
  const account = process.env.CRON_SERVICE_ACCOUNT;
  const audience = process.env.CRON_AUDIENCE || process.env.APP_URL;
  if (!account || !audience || !authHeader?.startsWith('Bearer ')) return false;
  try {
    const { payload } = await jwtVerify(authHeader.slice('Bearer '.length), GOOGLE_JWKS, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience,
      algorithms: ['RS256'],
    });
    return payload.email === account && payload.email_verified === true;
  } catch {
    return false;
  }
}

// Guests get a random, client-generated ID; being unguessable is what keeps their data private
const GUEST_ID_PATTERN = /^guest-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function verifyFirebaseIdToken(token: string) {
  const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
    issuer: `https://securetoken.google.com/${firebaseProjectId}`,
    audience: firebaseProjectId,
    algorithms: ['RS256'],
  });
  if (!payload.sub) throw new Error('Token has no subject');
  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : undefined,
    emailVerified: payload.email_verified === true,
  };
}

// ALLOWED_EMAILS (comma-separated) limits sign-in to those Google accounts; empty allows any account
const allowedEmails = new Set(
  (process.env.ALLOWED_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean)
);

// Guests use the AI without signing in, so they are off by default in production; ALLOW_GUESTS overrides
export function guestsAllowed(): boolean {
  if (process.env.ALLOW_GUESTS === 'true') return true;
  if (process.env.ALLOW_GUESTS === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

// Resolves the caller from a Firebase ID token (signed-in users) or a guest ID header,
// and exposes it as res.locals.userId. Requests with neither are rejected.
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    let user;
    try {
      user = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length));
    } catch {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    if (allowedEmails.size > 0 && !(user.email && user.emailVerified && allowedEmails.has(user.email))) {
      return res.status(403).json({ error: 'This Google account is not allowed to use this app.', code: 'not_allowed' });
    }
    res.locals.userId = user.uid;
    return next();
  }

  const guestId = req.get('x-guest-id');
  if (guestId && GUEST_ID_PATTERN.test(guestId)) {
    if (!guestsAllowed()) {
      return res.status(403).json({ error: 'Guest access is turned off. Please sign in with Google.', code: 'guests_disabled' });
    }
    res.locals.userId = guestId;
    return next();
  }

  return res.status(401).json({ error: 'Not signed in.' });
}

// Strava OAuth state: a one-time random value mapped server-side to the user who started the flow,
// so the callback cannot be pointed at someone else's account.
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const oauthStates = new Map<string, { userId: string; expiresAt: number }>();

export function createOAuthState(userId: string): string {
  const now = Date.now();
  for (const [key, entry] of oauthStates) {
    if (entry.expiresAt < now) oauthStates.delete(key);
  }
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, { userId, expiresAt: now + OAUTH_STATE_TTL_MS });
  return state;
}

export function consumeOAuthState(state: string): string | null {
  const entry = oauthStates.get(state);
  oauthStates.delete(state);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.userId;
}
