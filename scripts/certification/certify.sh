#!/usr/bin/env bash
# Legacy entry point; prefer pnpm certify on all platforms.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
exec pnpm certify
