# Agent Connector

Runs Janet applications and connects them to Discord. Applications own durable work. Connector keeps options,
navigation, routing, and delivery buffers in RAM; only configuration and credentials persist.

## Run

Requires Deno, Janet with the `pa` module installed, and a platform keyring. Build with configured source imports
available:

```sh
deno task check
deno task compile
agc init DIRECTORY
agc check DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

Only `init` provisions a missing handle and requests fresh initialization. It does not erase stores. `check` opens the
application and may recover work. `connect` saves credentials and registers commands. `run` observes new output. Use
`--debug` for full diagnostics. Service examples are in `packaging/`.

`ac.yaml` selects the module, directory, transport limits, opaque application config/profiles, imports, exports, and
routes. Paths are relative to the configuration; `${instance}` and `${directory}` expand to canonical directories.
Preserve handles across moves and restart after application configuration changes. Applications or service managers
prevent conflicting execution owners. Connector launches `janet -t MODULE` with `PA_HANDLE`/`PA_FRAME_BYTES`, discovers
the application through `app/open`, and treats work/navigation/cursors as opaque. Stdout is protocol-only.

## Discord

```yaml
routes:
  members:
    "111111111111111111": { profile: assistant, execute: direct }
  channels:
    "222222222222222222": { profile: assistant, methods: [get-message, create-message] }
  guilds: {}
```

Route priority is channel, parent channel, member, then guild. Assigned channels open threads; other guild routes
require a mention. Channel method grants do not inherit. Direct Janet execution requires a member `execute` grant and
application authorization. Standalone `janet` and `clojure` fences both contain Janet source; Clojure is only the
display highlighter.

`imports.discord.options` chooses discovered `/agent` fields. Without a prompt, `/agent` merges them into the RAM
overlay and executes nothing. Inquiries use defaults, then that overlay, then inquiry-specific fields. Only prompt-free
changes persist. Images require a prompt. `/reset` clears the overlay and navigation, not history or running work.
Application commands read data or update RAM navigation; they cannot admit work. Catch-up messages are bounded evidence.

## Imports and delivery

Explicit grants enable `exa/*`, `tinyfish/*`, and `discord/*`. Discord tools require `imports.discord`, explicit
channel-method grants, and application binding permission; image support alone grants no message operations.
`agc login exa|tinyfish|codex` saves keyring credentials; `agc credential codex` returns request headers. Peer imports
use `ALIAS: {directory: ../peer, bindings: [ask]}` under `imports.agents`. Exports declare `method`, `profile`,
`callers`, and `documentation`. Both sides authorize forwarding; the original caller is preserved. Owner methods cannot
be exported.

Output and command replies share a formatter. Each output event is a complete, immutable typed message with an optional
application footer. Provider deltas are not output events. Messages split at safe 2,000-character boundaries;
indivisible oversized content becomes an attachment. Channel drains preserve order and recheck authority. Applied
message IDs are deduplicated without retaining their bodies as output buffers.

Restart loses overlays, cursors, and delivery tracking. Fresh observation starts live; unknown tickets are not delivered
and historical delivery is not replayed. Attempts without receipts are not resent within the process. There is no `.agc`
execution state or incident store. Credentials use separate refresh locking. Observation timeout does not cancel work.
Shutdown closes stdin, waits `stop_ms`, then kills an unresponsive child.
