# Decisions

- PostgreSQL rejected the partial inline UNIQUE clause in immutable migration 0016. The migration runner normalizes that clause only when the historical file matches its exact SHA-256. Its historical bytes and checksum are preserved. Migration 0018 applies the session-scoped index.
- The pinned Hermes provider and child hooks are observers. Identity evidence cannot establish preventive enforcement. The application and plugin keep inference and delegation disabled. [Pinned hooks](https://github.com/NousResearch/hermes-agent/blob/8fc0374447313e276f6b9a2764bfc750190c966a/website/docs/user-guide/features/hooks.md)
- Embeddings require an explicit model and version, a USD ceiling and a bound on serialized request size. Unknown usage keeps its UNKNOWN status and the ledger accounts for the full reserved liability.
- PostgreSQL ratifies Valkey admissions to preserve limits across counter restarts and failover. If the durable ledger cannot confirm an admission, the operation fails closed.
- SSE reconnect uses persisted sequence numbers and recovers terminal state. A replacement pump settles from authoritative state when upstream has no verified replay cursor. It emits a resync notice for the interruption.
