# Release notes

Deployment-owned OPA policies select complete invocation settings and authorize effects. Built-in imports are booleans
under `janet`; named peer imports select another policy. Agent configuration stays opaque. Multiple policies can select
one stable agent identity and runtime without a shared application profile catalogue.

AGC invokes the agent over generic PA calls, with one active invocation per process connection and overlapping imports.
Discovery, application commands/navigation/history, signed routing tickets and special output notifications are removed.
The Discord adapter accepts text, manages threads and delivery, and supplies an optional output function. Interrupted
calls and uncertain effects are not retried. Restart restores no imports or delivery authority.

CLI deployments use OPA_URL and agent handles or explicit policy names, not ac.yaml directories. No version bump or
compatibility layer is included.
