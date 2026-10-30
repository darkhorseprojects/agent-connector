# Agent Connector 0.2.0

- Isolated instance provisioning retains immutable code, never copies mutable state or credentials.
- Configured peer callables reuse target admission and render through target identity. Owned temporary instances join
  before cleanup.
- Discord and peers share bounded capability transport and stable operation-derived identities. Synchronous peers
  try-start through the target's existing lease; busy targets reject instead of queuing. Cross-agent ancestry tracking
  is removed.
- Unlimited observation by default; finite durable observation detaches without cancellation. Queue resume/restart
  reattaches without code replay.
- Presentation retains agent/caller coordinates and provenance; capability presentation uses acknowledged deltas.
- Bot mentions require configured peer IDs, explicit mentions and normal routing. Ordinary sends keep mentions disabled.
- World operations include binding removal and Janet source inspection; direct code inherits the language environment.
  Inspection summaries come from the application, and delivery reuses one receipt lookup path.
- Release-owned libraries replace per-instance executable copies; temporary provisioning reuses its discovery result.
- SQLite owns atomic delivery reservations and caches prepared statements. Indexed provenance batches each history page;
  terminal facts no longer duplicate complete outcomes or diagnostics.
- Observation disposal and inspection command declarations have single owners. Capability input obeys its granted byte
  ceiling.
- Inquiry-v1 and ledger schema 1 remain at package version 0.2.0; use matching Zinc 0.2.0 and fresh stores for
  incompatible layouts. Preserve old ledgers/databases/world repositories; no compatibility layer or automatic
  conversion. PA wire remains 1.
