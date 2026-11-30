# Deploying Aegis to Cloud Run

Aegis runs as one Cloud Run service in the Firebase project the app signs in with
(`firebase-applet-config.json`). User data lives in that project's Firestore database. Secrets are kept in
Secret Manager. Cloud Scheduler wakes the server in the morning for Strava sync and notifications.

```
Browser ──► Cloud Run "aegis" (Express + React build, max 1 instance)
               ├─ Firestore            user data, shared summit cache, Gemini usage
               ├─ Secret Manager       Gemini key, Strava secret, push keys
               └─ Strava, Gemini, OpenStreetMap, intervals.icu (planned runs for Garmin watches)
Cloud Scheduler ──► POST /internal/cron   hourly 5:00-11:00 (Europe/Berlin)
Strava ──► POST /strava/webhook           seconds after an activity is uploaded, changed or deleted
GitHub Actions ──► push to main: check, build image, deploy
```

## Before the first deploy

1. Create a Firebase project in the [Firebase console](https://console.firebase.google.com/) (it is also a
   Google Cloud project). In it:
   - Under **Authentication → Sign-in method**, turn on **Google**.
   - Under **Project settings → General → Your apps**, add a web app. Copy its `apiKey`, `appId`,
     `authDomain`, `projectId`, `storageBucket` and `messagingSenderId` into `firebase-applet-config.json`.
     Keep `firestoreDatabaseId` as `(default)`: `deploy/setup.sh` creates the database.
2. Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install). Sign in with the Google account
   that owns the Firebase project:
   ```bash
   gcloud auth login
   ```
   The scripts pass `--project` to every command, so your default gcloud project stays as it is.
3. Turn on billing for the project. Cloud Run needs a billing account even when usage stays within the free
   tier.
4. Copy `.env.example` to `.env` and fill in:
   - `GEMINI_API_KEY`, from [Google AI Studio](https://aistudio.google.com/apikey).
   - `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET`, from a Strava API application you create at
     <https://www.strava.com/settings/api>. A new Strava application can be connected by one athlete only,
     its owner. To let others connect, raise its athlete capacity there or ask Strava for a review.

## Setup (once)

```bash
deploy/setup.sh
```

This does the following:

- Turns on the APIs and creates the Firestore database if it is missing.
- Deploys `firestore.rules`, which deny all browser access.
- Creates the service accounts `aegis-server` (Firestore and secrets) and `aegis-scheduler` (signs the
  scheduler's calls).
- Stores the secrets from `.env` (`GEMINI_API_KEY`, `STRAVA_CLIENT_SECRET`) and newly made push keys in Secret
  Manager.
- Creates the `aegis-morning` scheduler job.
- Adds the Cloud Run domain to Firebase Authentication's authorized domains, so Google sign-in works there.
- Creates an image repository that keeps only the latest 3 images.
- Sets up deploys from GitHub (see below).

Run it again whenever a secret in `.env` changes. It only adds a new version when a value differs. Values are
never printed.

## Deploy

```bash
ALLOWED_EMAILS=you@example.com deploy/deploy.sh
```

`ALLOWED_EMAILS` is required. It lists the Google accounts that may sign in, comma-separated. You can also set
it in `.env`.

The script builds the image in Cloud Build and deploys it to
`https://aegis-<project number>.europe-west3.run.app`. Do this first deploy from your machine: it also makes
the service public (the app does its own sign-in), which the GitHub deploy account is not allowed to do.

One step is manual: at <https://www.strava.com/settings/api>, set **Authorization Callback Domain** to the
Cloud Run domain the scripts print. Strava allows one domain, but `localhost` keeps working for local
development.

Strava's webhook needs no setup: when the server starts with an `https` `APP_URL`, it subscribes the Strava
app to send its events to `APP_URL/strava/webhook` (see `server/stravaWebhook.ts`). Strava allows one
subscription per app; if another address already has it, the server logs a warning and leaves it alone.

## Automatic deploys from GitHub

`.github/workflows/deploy.yml` runs on every push and pull request:

1. **Check:** type check, tests and build. Pull requests stop here.
2. **Deploy**, for pushes to `main` only: builds the Docker image, pushes it to Artifact Registry and runs
   `deploy/deploy.sh` with it. Deploys run one at a time, in push order. A failed check means no deploy.

GitHub signs in to Google Cloud with Workload Identity Federation, so no Google key is stored in GitHub.
`deploy/setup.sh` sets up the trust. Only pushes to `main` of the repository in `GITHUB_REPO` (from the git
remote) can sign in, and only as `aegis-deployer`. That account may push images and deploy new revisions;
it can't change secrets, data or who may call the service.

To turn it on, run the `gh` commands that `deploy/setup.sh` prints at the end. They set these repository
variables:
- `GCP_PROJECT_ID`
- `GCP_PROJECT_NUMBER`
- `GCP_REGION`
- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_DEPLOY_SERVICE_ACCOUNT`
- `STRAVA_CLIENT_ID`

They also set the secret `ALLOWED_EMAILS`. Optionally add a variable `GEMINI_MODELS`. Until
`GCP_PROJECT_ID` is set, the workflow only runs the checks.

To deploy without a code change, use **Run workflow** on the workflow's page in GitHub. Manual deploys with
`deploy/deploy.sh` keep working too.

Deploys from GitHub don't see your `.env`. The `LIMIT_*` and `GEMINI_DAILY_*` limits then use the defaults in
the code. Add them as repository variables and to the workflow's `env` if you change them.

## Bringing your local data

Activities, plans and chats you have saved locally live in `data/users`. To start the deployed app with them,
upload them once:

```bash
gcloud auth application-default login
npx tsx deploy/upload-local-data.ts
```

Guests are left out unless you add `--guests`. Athletes who already have data in Firestore are skipped unless
you add `--overwrite`.

## Settings

`deploy/config.sh` holds the defaults. Override any of them in the environment:

| Variable | Default | |
| --- | --- | --- |
| `PROJECT_ID` | from `firebase-applet-config.json` | Google Cloud / Firebase project |
| `FIRESTORE_DB` | from `firebase-applet-config.json` | Firestore database |
| `REGION` | `europe-west3` (Frankfurt) | Cloud Run and Cloud Scheduler region |
| `SERVICE` | `aegis` | Cloud Run service name |
| `APP_TIMEZONE` | `Europe/Berlin` | the server's "today" and the scheduler's time zone |
| `CRON_SCHEDULE` | `0 5-11 * * *` | when the scheduler wakes the server |

The deploy sets these Cloud Run options:
- `--max-instances 1`, because plan builds and Strava syncs coordinate in memory.
- `--no-cpu-throttling`, so a plan build keeps running after its request has been answered.

## Costs

For one or a few people, the setup stays within the free tiers. The exception is the Gemini API, which is
billed per use; see `GEMINI_DAILY_*` in `.env.example`.

- **Cloud Run:** the server sleeps between uses. Each morning scheduler run keeps it awake for about 15 minutes.
- **Firestore, Secret Manager, Cloud Scheduler:** all within their free tiers.
- **Artifact Registry:** each deploy stores an image of about 340 MB, and 0.5 GB is free. Cleanup policies keep
  the latest 3 images (`deploy/image-cleanup.json`), which adds up to about 1 GB, or a few cents a month.

If the scheduler ran every few minutes instead, the server would never sleep, and Cloud Run would cost about
$10-15 a month.

## Running the image locally

```bash
docker build -t aegis .
docker run -p 8080:8080 -e ALLOW_GUESTS=true aegis
```

Without `STORAGE=firestore` and credentials, the container keeps data in its own files, which are lost when it
stops. Push notifications stay off without `VAPID_*` keys.
