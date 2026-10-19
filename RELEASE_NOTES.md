# 0.3.0

Connector consumes PA through one native async JSON boundary. Subprocess observation no longer mixes Effect streams with
promises and abort controllers.

Discovery requires `inquiry-v1`, exposed parameter defaults and explicit profile metadata. Connector no longer
interprets the application's entire schema. Option application preserves sibling configuration fields and human
capability maps remain whole-field replacements.

Invocation and capability contexts use the same `member`, `channel`, `guild` and `message` names. Source-message
reaction authority remains explicit. The Discord proxy declarations share one checked invocation path.

SQLite maintains latest lifecycle facts and projects FIFO readiness and interruption barriers. Runtime state owns only
live observations. Listing requests is read-only; scheduling owns temporary-input-loss transitions. Temporary input is
absent from the ledger rather than represented by a fabricated inquiry. Delivery intents, acknowledgments, revocation
and ambiguous-send protection remain.

Model capability processes no longer load the Discord gateway. Schema imports are direct, embedded libraries are
rewritten only when changed, and compilation uses the configured sibling PA SDK without an alternate import-map mode.

Discovery returns completed deployments with indexed parameter paths. Scope-owned model catalog snapshots avoid repeated
provider discovery and a second persisted capacity map. Compilation excludes non-runtime Effect public declarations.

The request ledger is schema version 3. Preserve old stores and provision a fresh deployment; there is no migration or
compatibility adapter. Install matching PA, Connector libraries and Zinc sources.

CI checks sources once and verifies admission ordering, cancellation and compiled native-addon loading. Ordinary changes
build three platforms; tags and manual runs build all six. Dependencies are cached and packaging uses one cross-platform
implementation. GitHub releases own CLI distribution.
