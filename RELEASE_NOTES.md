# 0.3.0

Connector consumes PA through one native async JSON boundary. Subprocess observation no longer mixes Effect streams with
promises and abort controllers.

Discovery requires `inquiry-v1`, exposed parameter defaults and explicit profile metadata. Connector no longer
interprets the application's entire schema. Option application preserves sibling configuration fields and human
capability maps remain whole-field replacements.

Invocation and capability contexts use the same `member`, `channel`, `guild` and `message` names. Source-message
reaction authority remains explicit. The Discord proxy declarations share one checked invocation path.

Request snapshots include durable lifecycle facts. Listing requests is read-only; scheduling owns temporary-input-loss
transitions. Temporary input is absent from the ledger rather than represented by a fabricated inquiry. Delivery
intents, acknowledgments, revocation and ambiguous-send protection remain.

Model capability processes no longer load the Discord gateway. Schema imports are direct, embedded libraries are
rewritten only when changed, and compilation uses the configured sibling PA SDK without an alternate import-map mode.

The request ledger is schema version 2. Preserve old stores and provision a fresh deployment; there is no migration or
compatibility adapter. Install matching PA, Connector libraries and Zinc sources.

CI checks sources once and builds all six native targets without repeated type checking. GitHub releases own CLI
distribution; the redundant JSR CLI publication path is removed. No test jobs or fixtures are added.
