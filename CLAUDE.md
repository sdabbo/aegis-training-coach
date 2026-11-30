# Aegis training coach

## Checks

Before committing, run `npm run lint`, `npm test` and `npm run build`. The same checks run in
`.github/workflows/deploy.yml` on every push and pull request.

## Deploying

Pushing to `main` deploys to Cloud Run through `.github/workflows/deploy.yml` once the repository variables from
`DEPLOY.md` are set. Until then, the workflow only runs the checks.

## Layout

The app is mostly used as an installed app on phones, so check layout changes at phone width.
