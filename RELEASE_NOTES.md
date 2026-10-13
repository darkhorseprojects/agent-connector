# Agent Connector 0.2.0

## Discord interface and execution views

`/agent` no longer requires a deployment subcommand. Options-only calls change private, channel-scoped temporary
defaults; `/reset` restores YAML settings without resetting history or the world. Prompt-bearing options remain
one-shot. Queue add is removed. Standalone Janet fences select authorized direct execution; ordinary prompts never
become code implicitly.

A separately authorized `user` view overrides configuration and Imports. Human `self` calls delegate to the normal agent
catalog, preventing permission escalation. `/commit` uses the user's Git member independently of the agent's
permissions. Operation kind, settings and authority remain frozen at admission; interrupted commits are not replayed.
This ledger revision rejects old admissions lacking operation metadata; preserve them and provision fresh state.

Stable Effect/platform-node 4.0.3 replaces 4.0.2. Compiled binaries enable corrected Deno request cancellation and
interaction responses use Discord flags. The existing Lua-era visual style remains unchanged.

## Configuration 1

Connector invokes PA packages through PA's TypeScript SDK, which launches the `agent call` CLI and validates protocol-1
completion. Zinc is an optional package, not a build dependency or separate executable. Its deployment example now lives
in Connector's `examples/zinc.yaml`; resident startup remains invoker-owned and uses PA's ordinary `serve` member.

Named `agents` contain PA Program/Import descriptors, private application configuration and Connector settings.
`policies` contains only member/channel/guild routing assignments. REPL and Git are inline Imports, not routing targets
or slash commands. Earlier configuration shapes are rejected without a compatibility layer.

Imports declare explicit members and narrower delegation. `program: self` inherits the root program and exact effective
configuration, including caller overrides and model gateway grants. Connector resolves the reference before passing
ordinary descriptors to PA.

Programs publish complete configuration/input schemas through `describe`. Only whitelisted paths become Discord
parameters. A dictionary schema field marked `grants: true` receives a manifest derived from actual Import members.
Caller overrides do not expand as credential templates. Application configuration is validated by its program, not a
duplicate Connector schema. Model autocomplete materializes matching Imports while withholding Discord and independent
Spawn, including narrower delegation and the exact effective self configuration.

## Authority and delivery

Bot/provider credentials remain in Connector-owned storage and scoped services. Grants have bounded lifetimes
independent of observation. Command arguments expand authenticated context without a shell. Keep privileged
implementations outside writable worlds.

Zinc provides separately supervised resident evaluators and fresh effect relays. Connector does not start a REPL or
persist its heap. Committed events and immutable results drive rendering; paginated replay advances Connector-owned
cursors. Delivery receipts reuse known effects and refuse blind retries of unknown outcomes. Rendering is sequential;
detachment stops new sends and settles the current delivery before releasing its observation lane. PA tracebacks remain
diagnostics until the SDK validates the terminal, EOF and process status.

Admissions persist a deployment digest and an absolute grant deadline. Configuration changes cannot silently select a
new actor/store/world or extend accepted authority. Changed deployments block automatic execution and reattachment. The
digest covers descriptors/settings, not implementation-file contents or ephemeral gateway tokens.

Zinc format-1 results identify byte-derived estimates with `context_unit: "token-estimate"`. Provider usage remains
`reported_total` and `unreported`; `tool_usage` remains the shared run estimate. Zinc's task `retry-policy` is distinct
from Connector routing policies, which are unchanged.

PA protocol, Connector configuration and ledger, and Zinc history/retrieval schemas use version 1 during development.
This Connector ledger schema requires a fresh ledger. Reconcile outstanding work and preserve the old ledger and its
sidecars after stopping its invoker-owned processes; there is no migration or automatic reissue of unfinished requests.
Effect/platform-node 4.0.2 and the native Janet Discord service are unchanged. Use `agc check DIRECTORY` before
`agc run DIRECTORY`. Private incident records can contain sensitive tool and conversation data.
