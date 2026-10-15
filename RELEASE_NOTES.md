# Passive history and one durable input contract

Connector records bounded authorized channel context through the application's `record` export before a new turn,
without response routing or code classification. Reattachment reuses its frozen request and never creates a catch-up
turn. Local history staging, prompt splicing, the live buffer and raw/non-durable rendering are removed.

All inputs use one frozen durable JSON inquiry envelope; deployments no longer configure an `input` template.
Failure/detachment diagnostics now live with request receipts. Use `agc incident ID DIRECTORY`; historical external logs
remain untouched. Fresh schema version 1 only, no migrations.

# Complete segment transport

PA observation switches and incremental append frames are removed. Connector decodes complete emitted frames rather than
assembling UTF-8 fragments. Install the matching PA executable, Janet sources and Connector SDK build together. Existing
delivery receipts remain unchanged.

# Unblock cancellation and restore CLI termination

Durable abort controls no longer wait for retiring observers to finish cleanup. They retain the existing persisted
acknowledgement barrier, while cancelled observers and abort controls do not consume inquiry observation slots.

CLI SIGINT/SIGTERM interception is removed. Ctrl+C terminates Connector immediately without killing independent accepted
execution or pretending to cancel it. In-flight delivery may remain ambiguous. Controlled shutdown closes Discord and
observations concurrently; cancelled autocomplete no longer starts a response.

The matching PA SDK cancels silent stdout reads without waiting for another frame. No database reset, inquiry replay or
model-server change is involved. Loaded-model shutdown remains separate from the verified idle-router signal path.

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
