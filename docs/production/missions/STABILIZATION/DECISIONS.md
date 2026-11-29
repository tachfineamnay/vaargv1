# Decisions

- The requested baseline was fetched by exact SHA. It contains the initially checked-out FL08 commit as an ancestor, so a new local branch was created directly at the baseline without merging or modifying the original branch.
- A global stabilization mission does not authorize deployment, provider spending, live sends or production mutations, nor does simulated evidence satisfy a real gate.
- Expired or absent provider idempotency deadlines are insufficient evidence to retry an UNKNOWN delivery; preserve uncertainty rather than extending the window.
