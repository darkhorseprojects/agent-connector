# Agent Connector

Connector owns Discord routing, request authority, credentials, capability calls, source-process supervision and
delivery. Install it separately from agents. Portable Agents defines process framing, not these policies.

## Installation

Agents live under ~/.agents on Linux/macOS or %LOCALAPPDATA%\agents on Windows. Each installation owns its source,
dependencies, assets, ac.yaml and private/history.db. Connector retains durable routing and delivery state in
.agc/requests.db. Temporary requests use a separate RAM database.

Provision Zinc and its dependencies/assets. Copy examples/zinc.yaml to ac.yaml, configure grants and models, and make
the instance directory private. Run `agc init DIRECTORY`, `agc connect DIRECTORY`, then `agc run DIRECTORY`.
`agc check DIRECTORY` validates configuration and source discovery without running work.

module selects a .janet entry; JANET_PATH selects its dependencies. @connector adapter paths resolve inside Connector's
installation. `agc create NAME --from INSTANCE` creates a detached Git worktree with renamed configuration and no peer
grants. It copies committed source, not credentials or runtime state. Provision and initialize the new installation
separately.

## Execution and recovery

The runtime owns ledger connections, request scheduling, source observation, capability scopes and temporary child
handles. Discord and peer requests use the same execution path; concurrent peer retries share an active observation.
Discord routing borrows runtime-owned ledgers, and read-only inspection does not take ownership of them.

Connector records durable requests before invoking self. An admission event identifies accepted work; committed
presentation and outcomes follow. A committed root outcome can arrive before the source invocation ends: independent
fibers and effects keep running. Persistent reattachment uses the same request identity, store and observation cursor.
Source-process loss leaves durable observation open for reattachment. Zinc reports interrupted continuations and
ambiguous effects to the model, which inspects evidence and continues remaining work without replaying original source.

Observation loss does not cancel the source executor. Connector stages presentation and its cursor in one transaction.
Discord delivery runs separately. concurrency bounds unattached observations; pending_requests bounds open user
requests. Queue capacity is shared by durable and temporary user requests.

Inquiries replace unfinished inquiries and started queued inquiries in the same member/policy/channel lane. Standalone
Janet blocks execute independently without replacing or being replaced by inquiries. Persistent code requests notify the
active same-author inquiry of their source and committed outcomes. Discord message IDs fence late admissions across
durable and temporary ledgers, including when the newer request has completed. /queue add does not replace existing
requests. /queue list and /abort manage requests. Abort does not undo effects or retract delivered messages. Failed
cancellation requires an explicit retry.

## Authority and capabilities

Routes select policies. Direct Janet execution and world rewind require discord.execute membership and an
inference-disabled user profile. Explicit delegation can use the agent profile.

A live owner-held broker handles granted Exa, TinyFish, Discord and peer calls. Each source receives a random
request-scoped bearer through its environment, not persisted configuration. Every call rechecks request and current
configuration authority. The broker does not accept caller-selected request identities or credentials. Source-process
exit revokes its bearer; an already admitted call may retain its receipt after observation loss.

Authority fingerprints cover configured grants and invocation settings, not source-file bytes. Ordinary code commits do
not revoke durable requests merely by changing files. Changed grant configurations remain fenced; this does not
guarantee compatibility with arbitrary capability-contract changes. Local Zinc resource grants are supplied at
invocation. Stop active work before changing local execution grants; new invocations receive the new configuration.

Credentials stay in the platform keyring or configured provider helper/environment. Peer calls require reciprocal trust,
matching persistence and both code grants for code input. A peer's temporary grant must match a temporary caller;
delegation cannot change persistence. Peer calls return committed root outcomes, not admission receipts, while
observation continues independently for remaining execution. Retries reattach to the same deterministic peer request.
Peer status inspects work by its original operation identity. A Discord receipt lookup likewise accepts the original
operation identity.

## Delivery and temporary work

Durable deliveries have stable keys, dispatch timestamps and optional Discord message receipts. Known receipts can
reconcile interrupted creation calls. An attempt without a receipt is uncertain and is not blindly resent. Execution
completion does not imply Discord delivery completion. The internal delivered fact records completed observation, not
confirmed Discord delivery. Delivery errors remain inspectable.

Committed staging wakes channel-local delivery drains. Channels deliver concurrently; each drain keeps queued source and
result messages ordered and includes newly staged work before stopping. Messages do not depend on source-message
receipts. Exact Janet source uses clojure fences; intentional output, direct-user results and failures use code fences.
Complete machine results remain in Zinc history and model context. Reasoning remains quoted. Human-readable footers
appear once per event; delivery metadata retains full provenance. Tool errors are fenced JSON with the original
diagnostic. Capability calls and presentation delivery share a REST rate-limit owner per bot application. stop_ms bounds
cancellation, not delivery. REST network retries are disabled; rate-limit scheduling remains enabled.

Temporary inputs, request metadata, outcomes, diagnostics, presentation and receipts stay in the owner's RAM ledgers.
Source execution also uses RAM. Losing an owner may lose the session; restart neither recovers nor queues it from disk.
External messages and other explicit external effects are not undone or made temporary. RAM ledgers have a page ceiling
derived from rpc_bytes and pending_requests.

`agc incident ID DIRECTORY` reports retained failure/diagnostic snapshots and delivery errors, plus Zinc diagnostics for
durable requests. It is not a complete Connector event history. --debug includes details; --json emits records. /world
view and /world rewind inspect and restore publications. /views and /render inspect prompts and memory; omitting point
selects the latest context. Other events resolve to the nearest related prompt explicitly. Worlds are not separate
memory-history security boundaries.

## Development

Run `deno task check` for formatting, lint and TypeScript checks.
