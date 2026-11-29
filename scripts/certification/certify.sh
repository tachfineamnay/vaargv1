#!/usr/bin/env bash
# Legacy entry point; prefer pnpm certify on all platforms.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec node "$ROOT/scripts/certification/certify.mjs"
