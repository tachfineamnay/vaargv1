# Tasks
1. Pinned Hermes call-site inspection complete. The provider profile can supply a client, but the pure request-header seam is memoized. The native delegation routing callback lacks the verified child identity.
2. Hermes provider boundary partial. The container loses provider credentials and external routes. Per-request forwarding and durable reservation at the forwarding boundary remain open.
3. Pinned Hermes built and booted in Docker. A real HTTP run showed the inference veto and zero inference requests at the synthetic upstream. Authorized forwarding and delegated inference remain open.
4. Official Hatchet verified. The retry, import-transaction race, lost acknowledgement, cancellation and authorization expiry passed. A targeted restart test verified completed-run persistence after engine restart and queued execution after worker restart.
5. Affected TypeScript verification and the existing workflow regression passed. Graphify refreshed locally.
