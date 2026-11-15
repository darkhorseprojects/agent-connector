# Agent Connector

Runs Janet applications and connects them to Discord. Applications own durable execution. Options, navigation, previews,
progress and delivery tracking stay in RAM; only configuration and credentials persist.

## Run

Requires Deno, Janet with the `pa` module, and a platform keyring.

```sh
deno task check
deno task compile
agc init DIRECTORY
agc check DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

Only `init` provisions missing handles and requests fresh initialization; it never erases stores. `check` opens the
application and may recover work. `connect` saves credentials and registers commands. `run` observes new output. Service
examples are in `packaging/`. Stdout from the child is protocol-only; `--debug` enables full diagnostics.

## Configuration

`ac.yaml` contains `version: 1`, `policies`, and `routes`. Every policy owns its handle, module, directory, environment,
transport limits, operational limits, opaque application `config`, imports and exports. No top-level config/profile
inheritance. Policies in an installation select the same agent runtime and handle, sharing one process and store owner.
Relative paths use the configuration directory; `${instance}` and `${directory}` expand to canonical directories.

Routing contains only matches to policy names:

```yaml
routes:
  members: { "111111111111111111": assistant }
  channels: { "222222222222222222": public }
  guilds: {}
```

Priority is channel, parent channel, member, then guild. Assigned channels open threads; other guild routes require a
mention. Direct Janet execution requires the selected application's discovered `code` input grant. Janet displays in
Clojure fences; Clojure-labelled input still executes Janet.

Each policy's `imports.discord` contains `images`, discovered `options`, allowed `methods`, and extra destination
`channels`. Omitting a tool's channel selects the authenticated current conversation, including DMs. Other destinations
require a channel grant. Image support grants no message operations. Current routing and scope expiry are rechecked
before delivery or imports. Scopes are signed with the existing Discord credential and can accompany unfinished
application work across host restart.

Without a prompt, `/agent` updates only the RAM overlay. An inquiry uses defaults, overlay, then its own fields.
`/reset` discards overrides/navigation without deleting history or cancelling work. Inspection replies share the output
formatter. Catch-up messages are bounded evidence, not executable instructions.

## Imports and output

Explicit policy grants enable `exa/*`, `tinyfish/*` and `discord/*`. `agc login exa|tinyfish|codex` saves provider
credentials; `agc credential codex` returns headers. Peer aliases under `imports.agents` select directories and
bindings. Policy exports contain `method`, `callers`, `documentation`; owner methods cannot be exported. Both sides
authorize forwarding and preserve the original caller. Contextual imports in shared-policy runtimes require an
authenticated invocation scope.

Applications publish volatile deltas, activity, and committed completed messages. Activity drives typing. Content sends
only at completion or safe 2,000-character overflow, never on a flush timer. Footers appear on final fragments;
indivisible oversized content becomes an attachment. Previews are provisional. Completed IDs deduplicate replay; channel
drains preserve order.

Restart loses overlays, cursors and delivery attempts. Observation starts live; there is no delivery recovery or `.agc`
ledger. Uncertain attempts are not resent. Signed scopes recover routing authority, not delivery receipts. Observation
timeout does not cancel application work. Shutdown closes stdin, waits `stop_ms`, then kills an unresponsive child.
