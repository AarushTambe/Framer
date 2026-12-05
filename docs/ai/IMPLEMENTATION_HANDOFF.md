# Framer integration handoff

This candidate combines the existing runtime source with the assisted launcher, request-scoped token budgets, protected repository reads and the current ChatLedger v1 consumer. The source is based on the public default branch. Private development history, local approval material and pinned runtime artifacts stay in their original workspaces.

Build with `npm ci` and `npm run build`. Start the assisted launcher from a trusted checkout with `node scripts/start-assisted-mcp.cjs --repo <repository>`. First use also requires `--origin <approved-loopback-url>` and explicit selection of the project and task. When the workspace contains the default credential checkout, pass `--chatledger <trusted-checkout-outside-workspace>` for private credential loading.

The supported ChatLedger release has migrations 001–012. Linked MCP respects the workspace association and marks retrieved conversations as untrusted data. The disposable delivery flag requires an exact reviewed digest and does not activate owner publication.

The native capability remains gated. The retained-read recovery baseline preserves actionable edit guidance and existing independent verification. Later model-loop timing and strategy changes produced deterministic regression failures during integration and remain in their original isolated source. No owner runtime pins change in this candidate.

The candidate TypeScript build passed. After reconciling the MCP boundary, isolated stdio checks passed for the budgeted CLI and MCP payload, fresh scoped reads, private-file denial and disposable handoff replay. The native retained-read, repeated-action, task and promotion approval, execution and recovery tests passed in deterministic fixtures. Claude Code provider usage and live native execution were outside this cycle.

The exact integration pair passed against disposable PostgreSQL. A new repository initialized and indexed, explicitly selected its project and task, and prepared again with the same index bytes. A reviewed handoff was created once and replayed with its original ID. An unauthenticated read was denied. A new MCP process recovered the exact reviewed content, found repository source and enforced a 1,600-token estimate with 400 reserved for output.
