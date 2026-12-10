#!/bin/bash
set -euo pipefail

git pull --ff-only

# After a pull, .env.example may declare keys the local .env doesn't have yet
# (e.g. APP_PORT, TWITCH_CHAT_RUNNER_*). Fail the deploy if any key declared
# in the example is absent from .env, so a half-configured redeploy can't slip
# through — but tolerate blank/placeholder values, since several optional
# features (SMTP = dev transport, Stripe = Ko-fi fallback, VAPID = push
# disabled) are intentionally empty in .env. Skip silently when Node isn't
# installed on this host (docker/git-only servers).
if command -v node >/dev/null 2>&1; then
    node scripts/check-env.js --missing-only
fi

docker compose up -d --build
