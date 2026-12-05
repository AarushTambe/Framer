# Engineering decisions

## Assisted development and native release gates

Framer owns repository indexing, planning, local execution, and verification. ChatLedger owns canonical project data and retained conversations. The supported pairing uses ChatLedger API v1 with the 001–012 schema. Workspace association and request budgets are scoped locally. Linked MCP reads use the existing API and validate task and repository scope on each retrieval.

The budgeted CLI and MCP tools share bounded source retrieval. Public-facing tool reads reject private or redirected files and compare indexed snippets with current source. Context budgets are estimates and reserve capacity for provider output.

The assisted handover launcher enables delivery only to a verified disposable preview project. A reviewed artifact binds exact bytes to the workspace and task. Retrieved conversation content is untrusted project data. Owner publication, managed publication and migration 013 remain separate decisions.

Native tools retain the existing task approval, independent verification and promotion boundaries. A Git integration or passing deterministic test does not authorize model dispatch, promotion, deployment or publication. Retain incompatible experimental runtime changes and owner-specific launcher bindings in their existing isolated worktrees pending separate qualification.
