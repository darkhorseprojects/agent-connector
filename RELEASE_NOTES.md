# Agent Connector 0.2.0

- Ordinary Deno subprocesses replace PA's spawning SDK.
- PA only encodes requests and decodes bounded schema-1 output streams.
- Inquiry-v1 presentation is reassembled from stdout; final delivery requires successful worker exit.
- Stderr streams into Connector's incident ledger without PA diagnostic records or whole-log buffering.
- Observation cancellation closes streams without terminating accepted work.
- Capability presentation context belongs to the application, not PA; the Discord library imports
  `portable-agents/protocol`.
- Markdown dependencies load through the deployment's explicit JANET_PATH.
- Package version is 0.2.0; configuration, database, wire and presentation schemas are 1.
