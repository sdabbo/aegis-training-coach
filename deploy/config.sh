# Settings shared by setup.sh and deploy.sh. Override any of them in the environment, e.g.
#   REGION=europe-west1 deploy/deploy.sh
# The project and Firestore database default to the Firebase project the app signs in with.

firebase_value() {
  node -e "process.stdout.write(String(require('./firebase-applet-config.json')['$1'] || ''))"
}

PROJECT_ID="${PROJECT_ID:-$(firebase_value projectId)}"
FIRESTORE_DB="${FIRESTORE_DB:-$(firebase_value firestoreDatabaseId)}"
FIRESTORE_DB="${FIRESTORE_DB:-(default)}"
# Only used when the database doesn't exist yet; an existing database keeps its location
FIRESTORE_LOCATION="${FIRESTORE_LOCATION:-eur3}"
REGION="${REGION:-europe-west3}"
SERVICE="${SERVICE:-aegis}"
# Time zone for the server's "today" and for the morning scheduler
APP_TIMEZONE="${APP_TIMEZONE:-Europe/Berlin}"
# Hours (in APP_TIMEZONE) when Cloud Scheduler wakes the server: notifications go out in the hour each athlete
# picked (5-11). Between runs the server sleeps, which keeps it within Cloud Run's free tier for one person.
CRON_SCHEDULE="${CRON_SCHEDULE:-0 5-11 * * *}"

RUN_SA="aegis-server@${PROJECT_ID}.iam.gserviceaccount.com"
CRON_SA="aegis-scheduler@${PROJECT_ID}.iam.gserviceaccount.com"
# GitHub Actions deploys as this account, signed in through Workload Identity Federation (no stored key)
DEPLOY_SA="aegis-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
# Artifact Registry repository for the images GitHub Actions builds
REPOSITORY="${REPOSITORY:-aegis}"
# The GitHub repository allowed to deploy, e.g. "owner/name"; from the git remote unless set
GITHUB_REPO="${GITHUB_REPO:-$(git remote get-url origin 2>/dev/null | sed -E 's#^(git@github\.com:|https://([^@/]+@)?github\.com/)##; s#\.git$##')}"

die() {
  echo "Error: $*" >&2
  exit 1
}

# A value from .env, without printing it
env_value() {
  [ -f .env ] || return 0
  { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# Cloud Run's address is known before the first deploy: https://<service>-<project number>.<region>.run.app
service_url() {
  PROJECT_NUMBER="${PROJECT_NUMBER:-$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')}"
  echo "https://$SERVICE-$PROJECT_NUMBER.$REGION.run.app"
}

# New service accounts take a few seconds before permissions can be granted to them
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    "$@" && return 0
    [ "$attempt" = 6 ] && return 1
    echo "  (not ready yet, retrying in 10 s)"
    sleep 10
  done
}

check_access() {
  command -v gcloud >/dev/null || die "Install the Google Cloud CLI: https://cloud.google.com/sdk/docs/install"
  local account
  account="$(gcloud config get-value account 2>/dev/null)"
  gcloud projects describe "$PROJECT_ID" --format='value(projectId)' >/dev/null 2>&1 ||
    die "$account cannot open project $PROJECT_ID. Sign in with the account that owns it: gcloud auth login"
  echo "Project $PROJECT_ID as $account"
}
