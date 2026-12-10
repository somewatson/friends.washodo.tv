#!/bin/bash
set -euo pipefail

git pull --ff-only

# After a pull, .env.example may declare keys the local .env doesn't have yet.
# This is ADVISORY only: nearly every example key is optional (dev tooling,
# email/Stripe/push fallbacks) or has a code default, so a lean .env is normal.
# Print the drift report and CONTINUE rather than blocking the deploy. Skip
# silently when Node isn't installed on this host (docker/git-only servers).
if command -v node >/dev/null 2>&1; then
    if node scripts/check-env.js --missing-only; then
        echo "✔ .env is up to date with .env.example"
    else
        echo "⚠ .env is missing some example keys — continuing (they are optional or covered by code defaults). Check the EXTRA list too: those are stale keys still in your .env."
    fi
fi

docker compose up -d --build
