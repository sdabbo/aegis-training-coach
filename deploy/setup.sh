#!/usr/bin/env bash
# One-time Google Cloud setup for Aegis: APIs, the Firestore database and its rules, service accounts, secrets,
# the morning scheduler, Google sign-in on the Cloud Run address, and deploys from GitHub Actions.
# Safe to run again; run it again after changing a secret in .env (e.g. a new Strava client secret).
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/config.sh
check_access
P=(--project "$PROJECT_ID")

if [ "$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingEnabled)' 2>/dev/null)" = "False" ]; then
  die "Billing is off for $PROJECT_ID. Cloud Run needs a billing account (one person stays within the free tier): https://console.cloud.google.com/billing/linkedaccount?project=$PROJECT_ID"
fi

echo "Turning on the APIs…"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com firebaserules.googleapis.com secretmanager.googleapis.com cloudscheduler.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com identitytoolkit.googleapis.com "${P[@]}"

echo "Firestore database $FIRESTORE_DB…"
if ! gcloud firestore databases describe --database="$FIRESTORE_DB" "${P[@]}" >/dev/null 2>&1; then
  gcloud firestore databases create --database="$FIRESTORE_DB" --location="$FIRESTORE_LOCATION" --type=firestore-native "${P[@]}"
fi

# Only the server reads and writes Firestore (with its service account); the rules shut out browsers
echo "Firestore rules…"
TOKEN="$(gcloud auth print-access-token)"
RULESET="$(node -e '
  const fs = require("fs");
  process.stdout.write(JSON.stringify({ source: { files: [{ name: "firestore.rules", content: fs.readFileSync("firestore.rules", "utf8") }] } }));
' | curl -sf -X POST "https://firebaserules.googleapis.com/v1/projects/$PROJECT_ID/rulesets" \
  -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT_ID" -H "Content-Type: application/json" --data-binary @- |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).name))')" ||
  die "Could not upload the Firestore rules. Is Firebase set up for $PROJECT_ID?"
RELEASE="cloud.firestore"
[ "$FIRESTORE_DB" != "(default)" ] && RELEASE="cloud.firestore/$FIRESTORE_DB"
BODY="{\"release\":{\"name\":\"projects/$PROJECT_ID/releases/$RELEASE\",\"rulesetName\":\"$RULESET\"}}"
curl -sf -X PATCH "https://firebaserules.googleapis.com/v1/projects/$PROJECT_ID/releases/$RELEASE" \
  -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT_ID" -H "Content-Type: application/json" -d "$BODY" >/dev/null ||
  curl -sf -X POST "https://firebaserules.googleapis.com/v1/projects/$PROJECT_ID/releases" \
    -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT_ID" -H "Content-Type: application/json" \
    -d "{\"name\":\"projects/$PROJECT_ID/releases/$RELEASE\",\"rulesetName\":\"$RULESET\"}" >/dev/null ||
    die "Could not activate the Firestore rules."

echo "Service accounts…"
for sa in "aegis-server:Aegis server" "aegis-scheduler:Aegis scheduler"; do
  name="${sa%%:*}"
  gcloud iam service-accounts describe "$name@$PROJECT_ID.iam.gserviceaccount.com" "${P[@]}" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$name" --display-name "${sa#*:}" "${P[@]}"
done
# Aegis's database only, not the project's others (Paperwork's is in the same project)
retry gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$RUN_SA" --role roles/datastore.user \
  --condition="expression=resource.name == \"projects/$PROJECT_ID/databases/$FIRESTORE_DB\",title=aegis-own-db-only" >/dev/null
# Deploying from source builds the image in Cloud Build, which runs as the default compute account
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$PROJECT_NUMBER-compute@developer.gserviceaccount.com" \
  --role roles/run.builder --condition=None >/dev/null

# Secrets in Secret Manager. Values come from .env on this machine and are never printed.
put_secret() {
  local name="$1" value="$2"
  [ -n "$value" ] || die "No value for $name. Add it to .env first."
  if ! gcloud secrets describe "$name" "${P[@]}" >/dev/null 2>&1; then
    printf '%s' "$value" | gcloud secrets create "$name" --data-file=- --replication-policy=automatic "${P[@]}" >/dev/null
    echo "  $name: created"
  elif [ "$(gcloud secrets versions access latest --secret "$name" "${P[@]}" 2>/dev/null | shasum -a 256)" != "$(printf '%s' "$value" | shasum -a 256)" ]; then
    printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=- "${P[@]}" >/dev/null
    echo "  $name: updated"
  else
    echo "  $name: unchanged"
  fi
  retry gcloud secrets add-iam-policy-binding "$name" --member "serviceAccount:$RUN_SA" --role roles/secretmanager.secretAccessor "${P[@]}" >/dev/null
}

echo "Secrets…"
put_secret gemini-api-key "$(env_value GEMINI_API_KEY)"
put_secret strava-client-secret "$(env_value STRAVA_CLIENT_SECRET)"
# Push notification keys: made once. New keys would cut off every device that turned notifications on.
if gcloud secrets describe vapid-private-key "${P[@]}" >/dev/null 2>&1; then
  echo "  vapid keys: unchanged"
else
  KEYS="$(node_modules/.bin/web-push generate-vapid-keys --json)"
  put_secret vapid-public-key "$(printf '%s' "$KEYS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).publicKey))')"
  put_secret vapid-private-key "$(printf '%s' "$KEYS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).privateKey))')"
fi

URL="$(service_url)"
DOMAIN="${URL#https://}"

echo "Morning schedule…"
JOB=(aegis-morning --location "$REGION" "${P[@]}" --schedule "$CRON_SCHEDULE" --time-zone "$APP_TIMEZONE"
  --uri "$URL/internal/cron" --http-method POST --oidc-service-account-email "$CRON_SA" --oidc-token-audience "$URL" --attempt-deadline 600s)
if gcloud scheduler jobs describe aegis-morning --location "$REGION" "${P[@]}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${JOB[@]}" >/dev/null
else
  gcloud scheduler jobs create http "${JOB[@]}" >/dev/null
fi

# Google sign-in (Firebase Authentication) only works on authorized domains
echo "Firebase sign-in on $DOMAIN…"
TOKEN="$(gcloud auth print-access-token)"
CONFIG_URL="https://identitytoolkit.googleapis.com/admin/v2/projects/$PROJECT_ID/config"
DOMAINS="$(curl -sf "$CONFIG_URL" -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT_ID" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s).authorizedDomains||[];const add=process.argv[1];process.stdout.write(d.includes(add)?"":JSON.stringify({authorizedDomains:[...d,add]}))})' "$DOMAIN")" ||
  die "Could not read Firebase Authentication settings. Add $DOMAIN under Authentication > Settings > Authorized domains in the Firebase console."
if [ -n "$DOMAINS" ]; then
  curl -sf -X PATCH "$CONFIG_URL?updateMask=authorizedDomains" -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT_ID" \
    -H "Content-Type: application/json" -d "$DOMAINS" >/dev/null || die "Could not add $DOMAIN to Firebase's authorized domains."
fi

# Images: GitHub Actions pushes one per deploy; manual deploys build into cloud-run-source-deploy. Only the
# latest few are kept, so storage stays within the free 0.5 GB.
echo "Image repository…"
gcloud artifacts repositories describe "$REPOSITORY" --location "$REGION" "${P[@]}" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$REPOSITORY" --repository-format docker --location "$REGION" --description "Aegis images" "${P[@]}"
for repo in "$REPOSITORY" cloud-run-source-deploy; do
  if gcloud artifacts repositories describe "$repo" --location "$REGION" "${P[@]}" >/dev/null 2>&1; then
    gcloud artifacts repositories set-cleanup-policies "$repo" --location "$REGION" --policy deploy/image-cleanup.json --no-dry-run "${P[@]}" >/dev/null
  fi
done

# Deploys from GitHub Actions: GitHub's sign-in token for a push to main of this repository is exchanged for
# the deploy account, which may push images and deploy new revisions, nothing else.
if [ -n "$GITHUB_REPO" ]; then
  echo "Deploys from GitHub ($GITHUB_REPO, main branch)…"
  PROJECT_NUMBER="${PROJECT_NUMBER:-$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')}"
  POOL=github-actions
  gcloud iam workload-identity-pools describe "$POOL" --location global "${P[@]}" >/dev/null 2>&1 ||
    gcloud iam workload-identity-pools create "$POOL" --location global --display-name "GitHub Actions" "${P[@]}"
  PROVIDER=(github --location global --workload-identity-pool "$POOL" "${P[@]}"
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref"
    --attribute-condition "assertion.repository == '$GITHUB_REPO' && assertion.ref == 'refs/heads/main'")
  if gcloud iam workload-identity-pools providers describe github --location global --workload-identity-pool "$POOL" "${P[@]}" >/dev/null 2>&1; then
    gcloud iam workload-identity-pools providers update-oidc "${PROVIDER[@]}" >/dev/null
  else
    gcloud iam workload-identity-pools providers create-oidc "${PROVIDER[@]}" --issuer-uri https://token.actions.githubusercontent.com >/dev/null
  fi

  gcloud iam service-accounts describe "$DEPLOY_SA" "${P[@]}" >/dev/null 2>&1 ||
    gcloud iam service-accounts create aegis-deployer --display-name "Aegis deploys from GitHub" "${P[@]}"
  for role in roles/run.developer roles/serviceusage.serviceUsageConsumer; do
    retry gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$DEPLOY_SA" --role "$role" --condition=None >/dev/null
  done
  retry gcloud artifacts repositories add-iam-policy-binding "$REPOSITORY" --location "$REGION" --member "serviceAccount:$DEPLOY_SA" \
    --role roles/artifactregistry.writer "${P[@]}" >/dev/null
  # New revisions run as the server account
  retry gcloud iam service-accounts add-iam-policy-binding "$RUN_SA" --member "serviceAccount:$DEPLOY_SA" \
    --role roles/iam.serviceAccountUser "${P[@]}" >/dev/null
  retry gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" --role roles/iam.workloadIdentityUser "${P[@]}" \
    --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository/$GITHUB_REPO" >/dev/null

  cat <<TEXT

GitHub settings for automatic deploys (repository variables, plus one secret for the allowed accounts):
  gh variable set GCP_PROJECT_ID --repo $GITHUB_REPO --body "$PROJECT_ID"
  gh variable set GCP_PROJECT_NUMBER --repo $GITHUB_REPO --body "$PROJECT_NUMBER"
  gh variable set GCP_REGION --repo $GITHUB_REPO --body "$REGION"
  gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo $GITHUB_REPO --body "projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/providers/github"
  gh variable set GCP_DEPLOY_SERVICE_ACCOUNT --repo $GITHUB_REPO --body "$DEPLOY_SA"
  gh variable set STRAVA_CLIENT_ID --repo $GITHUB_REPO --body "$(env_value STRAVA_CLIENT_ID)"
  gh secret set ALLOWED_EMAILS --repo $GITHUB_REPO
TEXT
fi

echo
echo "Setup done. Next, deploy once from this machine: ALLOWED_EMAILS=you@example.com deploy/deploy.sh"
echo "Then set 'Authorization Callback Domain' to $DOMAIN at https://www.strava.com/settings/api"
