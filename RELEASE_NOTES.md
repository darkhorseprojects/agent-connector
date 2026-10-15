# Interrupt by default

Normal messages and `/agent` inquiries interrupt current work. `/queue add` explicitly queues; `/queue list`,
`/queue abort request` and standalone `/abort` remain available. Both abort commands use one durable cancellation path.

Replacement waits for application acknowledgement. Cancellation controls survive gateway restart and do not require a
free observation slot. An unconfirmed abort blocks replacement; accepted execution is never stopped merely by observer
cleanup.

The capability protocol returns whole responses, without model chunk frames. Install the matching Janet libraries and
Zinc sources together. Existing databases, outcomes and IDs are retained.

Optional latency profiling and its `profiling` flag/reporting tool are removed; incident diagnostics and durable
lifecycle/delivery receipts remain. The coordinated Zinc/Connector implementation is over 10% smaller by nonblank source
lines, counting all additions.

# Development baseline

Known failures now retire from the execution queue instead of poisoning a lane. Historical catch-up is bounded context
for the next live inquiry, never a new turn or human-code execution.

Connector provides ordinary documented Janet capability libraries over one-shot executable commands. Local HTTP servers
and fake agent/Git import programs are removed. Scopes, deadlines, model bounds and message ownership persist in the
request ledger independently of gateway observation.

Zinc owns self delegation and commit permissions. Connector authenticates callers and selects the application profile;
discovery is generic.

PA SDK observation closes pipes rather than killing accepted process trees. Durable delivery receipts, ambiguous-effect
handling and reattachment checks remain.

Install matching binaries/sources and provision the new deployment configuration. Preserve old development state; no old
configuration/ledger adapters or automatic reissues are provided.
