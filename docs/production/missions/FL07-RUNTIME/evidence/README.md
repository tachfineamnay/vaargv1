# Local runtime evidence

Sanitized outcomes are recorded in [VALIDATION](../VALIDATION.md).

The Hatchet regression uses the dedicated loopback PostgreSQL database `vaarg_fl07_runtime` on port 56617 with a restricted VAARG login created by the test. The official Lite engine runs as `vaarg-fl07-unlock-engine`, labeled `vaarg.lab=fl07-unlock`, with its own database `hatchet_fl07_runtime` in the same ephemeral PostgreSQL instance. The engine listens on port 56618 internally and externally for gRPC. Its REST listener uses container port 8888 and loopback port 56619. The advertised gRPC address `127.0.0.1:56618` must work inside the Lite container as well as from the SDK process. Use the local admin CLI to issue a short-lived token and pass it as `FL07_HATCHET_TEST_TOKEN`. Set `FL07_HATCHET_TEST_DATABASE_URL` to the dedicated database URL.

```powershell
pnpm --filter @vaarg/persistence build
pnpm --filter @vaarg/worker exec vitest run test/hatchet-runtime.pg.test.ts
```

The isolated Hermes smoke reads its test API key from the container environment. Its in-network synthetic HTTP peer is named `synthetic` and listens on 8999. Set `LAB_OUTSIDE_IP` to the IP of the second synthetic server on a disjoint bridge. The script expects the existing fail-closed state.

```powershell
docker build --tag vaarg-fl07-runtime-hermes:8fc0374 --file deploy/hermes/Dockerfile .
Get-Content -Raw deploy/hermes/test-locked-runtime.py | docker exec -i -e LAB_OUTSIDE_IP=$outsideIp vaarg-fl07-unlock-hermes-runtime python -
```
