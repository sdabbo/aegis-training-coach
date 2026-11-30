#!/usr/bin/env bash
# Deploys Aegis to Cloud Run. Run deploy/setup.sh once before the first deploy.
#
# From your machine (builds the image in Cloud Build; needed for the very first deploy):
#   ALLOWED_EMAILS=you@example.com deploy/deploy.sh
# From GitHub Actions on every push to main (.github/workflows/deploy.yml), with the image it built:
#   IMAGE=europe-west3-docker.pkg.dev/<project>/aegis/aegis:<commit> deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/config.sh
P=(--project "$PROJECT_ID")

# GitHub Actions sets CI. Its deploy account may only deploy, so the project details come from variables.
if [ -n "${CI:-}" ]; then
  [ -n "${PROJECT_NUMBER:-}" ] || die "Set the GCP_PROJECT_NUMBER variable in GitHub."
  gcloud run services describe "$SERVICE" --region "$REGION" "${P[@]}" >/dev/null 2>&1 ||
    die "Service $SERVICE doesn't exist yet. Deploy once from your machine with deploy/deploy.sh, which also makes it public."
else
  check_access
fi

ALLOWED_EMAILS="${ALLOWED_EMAILS:-$(env_value ALLOWED_EMAILS)}"
[ -n "$ALLOWED_EMAILS" ] || die "Set ALLOWED_EMAILS (comma-separated Google accounts). Without it, any Google account could sign in and use your Gemini and Strava quota."
STRAVA_CLIENT_ID="${STRAVA_CLIENT_ID:-$(env_value STRAVA_CLIENT_ID)}"
[ -n "$STRAVA_CLIENT_ID" ] || die "STRAVA_CLIENT_ID is missing (in .env, or as a GitHub variable)."
GEMINI_MODELS="${GEMINI_MODELS:-$(env_value GEMINI_MODELS)}"
URL="$(service_url)"

ENV_FILE="$(mktemp)"
trap 'rm -f "$ENV_FILE"' EXIT
yaml() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1"; }
cat >"$ENV_FILE" <<YAML
NODE_ENV: production
STORAGE: firestore
TZ: $(yaml "$APP_TIMEZONE")
APP_URL: $(yaml "$URL")
ALLOWED_EMAILS: $(yaml "$ALLOWED_EMAILS")
ALLOW_GUESTS: "false"
STRAVA_CLIENT_ID: $(yaml "$STRAVA_CLIENT_ID")
GEMINI_MODELS: $(yaml "${GEMINI_MODELS:-gemini-3.8-flash,gemini-2.5-flash}")
CRON_SERVICE_ACCOUNT: $(yaml "$CRON_SA")
CRON_AUDIENCE: $(yaml "$URL")
VAPID_SUBJECT: $(yaml "$URL")
YAML
for key in LIMIT_CHAT_PER_DAY LIMIT_PLAN_BUILDS_PER_DAY GEMINI_DAILY_REQUEST_LIMIT GEMINI_DAILY_TOKEN_LIMIT; do
  value="${!key:-$(env_value "$key")}"
  [ -n "$value" ] && echo "$key: $(yaml "$value")" >>"$ENV_FILE"
done

if [ -n "${IMAGE:-}" ]; then
  SOURCE=(--image "$IMAGE")
  echo "Deploying $IMAGE to $REGION…"
else
  SOURCE=(--source .)
  echo "Building and deploying $SERVICE to $REGION (takes a few minutes)…"
fi
# The first deploy makes the service public (the app does its own sign-in). Later deploys keep that setting,
# so GitHub's deploy account doesn't need the right to change who may call the service.
PUBLIC=()
[ -z "${CI:-}" ] && PUBLIC=(--allow-unauthenticated)

# One instance at most (plan builds and Strava syncs coordinate in memory). CPU stays on while an instance
# runs, so plan builds keep going after the request that started them has been answered.
gcloud run deploy "$SERVICE" "${SOURCE[@]}" --region "$REGION" "${P[@]}" --quiet \
  ${PUBLIC[@]+"${PUBLIC[@]}"} \
  --service-account "$RUN_SA" \
  --min-instances 0 --max-instances 1 \
  --no-cpu-throttling --cpu 1 --memory 1Gi --timeout 600 \
  --env-vars-file "$ENV_FILE" \
  --set-secrets "GEMINI_API_KEY=gemini-api-key:latest,STRAVA_CLIENT_SECRET=strava-client-secret:latest,VAPID_PUBLIC_KEY=vapid-public-key:latest,VAPID_PRIVATE_KEY=vapid-private-key:latest"

# Manual deploys build into Cloud Run's own image repository, created by the first one; keep it small too
if [ -z "${IMAGE:-}" ] && gcloud artifacts repositories describe cloud-run-source-deploy --location "$REGION" "${P[@]}" >/dev/null 2>&1; then
  gcloud artifacts repositories set-cleanup-policies cloud-run-source-deploy --location "$REGION" \
    --policy deploy/image-cleanup.json --no-dry-run "${P[@]}" >/dev/null || true
fi

echo
echo "Aegis is live at $URL"
