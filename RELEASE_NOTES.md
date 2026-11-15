# Release notes

Configuration and handles now belong to policies; routes only select policy names. Discovery and import grants are
policy-scoped. Discord tools default to the authenticated current conversation, including DMs; extra destinations
require explicit grants. Signed invocation scopes preserve routing authority across restart without a durable
operational ledger.

RAM-only previews deliver at safe overflow or completion. Completed messages retain deduplication and boundary footers;
activity notifications drive typing. Inspection replies share formatting and may report a resolved reference. Reset
still clears only RAM navigation and options. No version bump, migration or automatic deletion is included.
