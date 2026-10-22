# 0.3.0

Discord `/save` requires an explicit call ID. Reconnecting interactions receive a final response instead of remaining
deferred. Markdown is packed by complete blocks; oversized blocks and unsafe code fences become UTF-8 attachments with
the same durable intent, acknowledgment and temporary-content privacy rules. Provenance display is bounded and escaped.

Connector consumes PA through one native async JSON boundary. Subprocess observation no longer mixes Effect streams with
promises and abort controllers.

Discovery requires `inquiry-v3`, exposed parameter defaults and explicit profile metadata. Connector no longer
interprets the application's entire schema. Option application preserves sibling configuration fields and human
capability maps remain whole-field replacements.

Invocation and capability contexts use the same `member`, `channel`, `guild` and `message` names. Source-message
reaction authority remains explicit. The Discord proxy declarations share one checked invocation path.

SQLite maintains latest lifecycle facts and projects FIFO readiness and interruption barriers. Runtime state owns only
live observations. Queue hydration owns temporary-input-loss transitions before readiness is calculated. Temporary input
is absent from the ledger rather than represented by a fabricated inquiry. Delivery intents, acknowledgments, revocation
and ambiguous-send protection remain.

Model capability processes no longer load the Discord gateway. Schema imports are direct, embedded libraries are
rewritten only when changed, and compilation uses the configured sibling PA SDK without an alternate import-map mode.

Discovery returns completed deployments with indexed parameter paths. Scope-owned model catalog snapshots avoid repeated
provider discovery and a second persisted capacity map. Compilation bundles JavaScript and explicitly includes the
lazily loaded native keyring package and minifies the embedded JavaScript.

Replacement edges own interruption ancestry, request-bound scopes derive authority from admissions, and one awaited
delivery path handles application-owned display envelopes and terminal coordinates using stable receipt keys.

Zod replaces Effect Schema. Configured parameters own their validators and paths. Validated named options are retained
directly and materialized through one path implementation. Private capability calls carry structured JSON directly, and
bounded reads detect overflow instead of clipping responses. The ledger owns one immutable admission metadata envelope
with separate input payloads and queries delivery receipts by key.

Atomic admission, send reservations and network delivery belong to the store, including Discord capability messages.
Thread lanes and catch-up cursors use the execution channel. Uninvoked requests cancel even after deployment changes;
temporary inputs and child deliveries stay excluded from other members' history intake. Typed control receipts carry
optional private payloads, which are discarded wholesale for temporary requests. Lifecycle facts distinguish
preparation, invocation attempts and application acceptance. Capability opens no longer acquire a schema write lock on
an initialized ledger. Discord formatting uses standard Markdown block parsing rather than a custom continuation parser.

The Discord gateway uses raw typed payloads and thin official APIs rather than discord.js cached objects. Interaction
handlers own replies; source ancestry is authoritative, including cache misses. Zinc owns presentation and model
capacity accounting. Connector retains scoped catalog caching, model/endpoint grants and byte bounds. PA protocol 2
removes depth from configured transport limits.

The request schema resets to version 1. Preserve pre-reset stores and provision a fresh deployment; there is no
migration or compatibility adapter. Install matching PA, Connector libraries and Zinc sources.

CI checks sources once and builds three platforms for ordinary changes; tags and manual runs build all six. Dependencies
are cached. Release archives are assembled directly from the executable and repository assets without copied staging
trees or a compile wrapper. GitHub releases own CLI distribution.
