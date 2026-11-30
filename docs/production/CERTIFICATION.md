# Release checks

Only for preparing a real release, not a prerequisite for developing or committing changes.

- Build and run the intended release with its actual configuration; check migrations, health and recovery.
- Verify the customer journeys and provider integrations that will be enabled, including prices, checkout, identity and consent.
- Verify access isolation, secrets, data safety and backup/restore. Test agent confinement before enabling it.
- Use the relevant product acceptance criteria in [PRD §13](../product/PRD.md#13-recette-fonctionnelle-et-gates-go--no-go). Keep unverified or unavailable features disabled where needed.

Report actual failures or missing verification. Fixtures are useful for development, but do not establish live integration success. Use the owner's intended release scope and authorization; do not claim production readiness without evidence.
