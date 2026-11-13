# Release notes

## Application interaction cutover

Connector still hosts Janet processes over the unchanged PA envelope protocol. Application manifests now describe each
profile's input kinds, submission options and commands. Navigation, work references and output cursors are opaque.
Zinc-specific handles, ID ranges, nested inference configuration, presentation fields and recovery calls are removed.

Routing tickets, authorization and delivery receipts belong to Connector. Applications only echo opaque tickets. Peer
imports forward configured target exports with fixed profiles and explicit caller grants; Connector no longer assumes
peers implement Zinc's self/status/wait contract. Queueing is an application option, not a transport scheduler.

Use the agent's own configuration example; Zinc supplies examples/ac.yaml. Archive old Connector state before cutover.
Old transport formats are not silently converted. Existing handle-keyed credentials remain usable. No version or schema
number is changed.
