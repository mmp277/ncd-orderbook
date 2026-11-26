#!/usr/bin/env sh
# Usage: ADMIN_KEY=... ./burst.sh <BASE_URL>      (needs Node 18+; no npm install required)
set -e
if [ -z "$1" ]; then
  echo "usage: ADMIN_KEY=<key> ./burst.sh <BASE_URL>" >&2
  exit 2
fi
exec node "$(dirname "$0")/burst/burst.mjs" "$1" "${ADMIN_KEY:?set ADMIN_KEY}"
