# Release Phase

This phase is orchestrator-driven. No agent session is launched.

The orchestrator directly manages:

1. **Semantic version determination** — analyzes prior phase output to determine major/minor/patch bump
2. **Git tagging** — creates annotated tag and pushes to origin
3. **GitHub release** — creates release with auto-generated notes from PR titles
4. **CHANGELOG.md** — prepends entry categorized by conventional commit prefixes
5. **Unleash feature flag** — creates toggle, enables in production, manages progressive rollout:
   - Internal employees (segment targeting)
   - Beta users (25% gradual rollout)
   - General availability (100% rollout)
6. **Jira notification** — posts release summary with version, flag status, and rollout stage
