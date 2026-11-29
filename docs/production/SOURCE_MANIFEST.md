# Source integrity

The hashes below identify the exact original documents at bootstrap commit `b0943dd8cd87626cc7c8ac20979eedc830a3d5e9`. Repository paths are canonical aliases. The PRD remains unchanged; ROADMAP.md and prompts/P00.md have an owner-authorized execution-only revision dated 2026-11-26 removing the separate transfer document/stage and adopting Arena-first production. The original bytes and hashes remain verifiable at the bootstrap commit; current revised files are versioned by Git. No product acceptance criteria are changed.

| Original | Repository path | SHA-256 |
|---|---|---|
| VAARG_V1_PRD_INDUSTRIEL_v1.0.md | docs/product/PRD.md | 7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596 |
| VAARG_V1_PRODUCTION_ROADMAP.md | docs/production/ROADMAP.md | c9ece7d09077ca4f902a5a09fe803302a1cad491bcc4b47d70aade4b0737ded7 |
| VAARG_V1_ARENA_P00_START.md | docs/production/prompts/P00.md | d7713c4218db4202a633247b7d840a9a3d7a7d0b57287a513f7df6f817b81cfa |

Git blob IDs respectively: 4adefb0d210f692fce767ac3d78a693a10aa8991, 8370c35bf78cf020f9e5ab61c08a7413325d9c98, fbd7c103475a77fd7fb03156729aa39213860a95.

Validate locally with git hash-object or sha256sum (PowerShell Get-FileHash -Algorithm SHA256). Keep originals intact; approved revisions must be versioned and manifest updated, not silently modified.

2026-11-29: owner-authorized simplification of execution rules. ROADMAP sections 1–3 and 7–8 simplified; mission specifications and coverage matrix preserved. P00 prompt retired; originals and prior revisions remain in Git. PRD unchanged.
