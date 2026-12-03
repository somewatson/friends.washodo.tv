#!/bin/bash
set -euo pipefail

npm run lint
npm run build
git push
git status