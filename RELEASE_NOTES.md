# Release notes

Connector handles capabilities in an owner-held, request-scoped broker instead of a process per call. Temporary requests
and delivery state stay in RAM. Peer delegation cannot change persistence.

Durable requests reattach after source-process loss. Zinc root outcomes arrive independently of remaining VM work; peer
calls return actual root outcomes rather than admissions. Full Janet source uses clojure fences, and independent
output/results reply to its retained source receipt with code fences and existing reasoning/footer presentation.

Uncertain effects remain available for model-led inspection, including request-scoped Discord receipts by original
operation identity. Execution failures remain terminal and ambiguous sends are not blindly repeated. Configured
authority remains checked without tying requests to source-file hashes. Versions and database layouts are unchanged.
