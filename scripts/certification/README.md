# Local checks

`pnpm certify` runs the portable Node runner: frozen install, dependency-ordered workspace build, lint, typecheck and tests. No Bash/WSL/Turbo required. Console output gives SHA, commands, exit codes and timings; save it locally if useful. A failure exits nonzero. Skipped integration tests are not passes.

`pnpm smoke` checks running API/web (set API_SMOKE_URL / WEB_SMOKE_URL as required). Live integrations and full release certification remain separate gates.
