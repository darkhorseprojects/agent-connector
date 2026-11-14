# Release notes

Connector assembles PA presentation deltas and sends only on explicit completion or a required size split. Partial
messages and cursors share durable outbox snapshots; unsaved updates replay. Typed formatting and application-authored
boundary footers replace application-specific presentation assumptions. Channel drains include newly staged messages.

Process hosting is in `process.ts`/`host.ts`; Discord credentials live with other credentials. The separate renderer was
folded into formatting. Work and navigation remain opaque, peer exports require grants on both sides, and uncertain
attempts are never repeated automatically.

Archive old Connector state before cutover. No compatibility reader, version bump, or schema-number change is supplied.
