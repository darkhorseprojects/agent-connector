# Release notes

Connector now invokes Janet source directly using the unified version-1 protocol. No command manifest or agent
executable is required. Admission, source execution, database observation, presentation staging and delivery have
separate lifetimes. Persistent requests reattach automatically.

Adapters remain Connector-owned and resolve from its normal installation, outside the agent directory. New agent
variants are independent Git worktrees under the platform agent root. Shared-folder installation and manual queue resume
have been removed.

Connector persistence is requests, deliveries and cursors. Ambiguous sends are not automatically repeated; temporary
content remains in memory. Existing ledgers require fresh initialization. Package, wire and schema versions have not
been increased.
