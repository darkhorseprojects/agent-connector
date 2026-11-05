# Release notes

Connector handles capabilities in an owner-held, request-scoped broker instead of a process per call. Temporary requests
and delivery state stay in RAM. Peer delegation cannot change persistence.

Durable requests reattach after source-process loss. Execution failures remain terminal, and ambiguous sends are not
blindly repeated. Configured authority remains checked without tying requests to source-file hashes.
