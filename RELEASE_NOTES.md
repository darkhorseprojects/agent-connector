# Release notes

Connector uses the existing bidirectional PA connection for capabilities. The separate HTTP broker, bearer tokens and
Zinc-operation polling are removed. Agent-to-agent dispatch registers only self, status and wait; authorized owner/local
interfaces retain queues, cancellation, memory, configuration, diagnostics and recovery.

Each agent's own ac.yaml retains its durable handle. Owner initialization saves a UUIDv4 when absent; importers read
without overriding it. New instances receive new handles. Names, locations, credentials and revisions remain separate
from authorship. Current grants still govern every dispatch.

Discord capability arguments name channels and messages explicitly, with channel/action grants and locally selected
credentials. Exa and TinyFish remain Connector-owned. Disconnected calls and ambiguous external effects are not retried
automatically. No cross-process work durability is promised. Versions and database layouts are unchanged.
