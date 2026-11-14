# Agent Connector

Hosts Janet applications over [Portable Agents](https://github.com/darkhorseprojects/portable-agents). Owns process
connections, Discord intake/delivery, credentials, and authorized imports. Applications own execution, work, and
recovery.

## Build and run

Requires Deno, Janet, PA's installed Janet library, and a platform keyring. Build with sibling source checkouts:

```sh
deno task check
deno task compile
agc init DIRECTORY
agc check DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

The executable embeds PA's TypeScript codec. Install it outside agent checkouts; service environments need `JANET_PATH`,
CA certificates, and keyring access. Startup examples are in `packaging/`.

`init` provisions a missing author handle and requests fresh initialization without erasing stores. `check` opens the
application and may recover work. `connect` saves a bot credential and registers commands. `run` observes output.
`incident ID DIRECTORY [--json]` reads diagnostics without starting the application; `--debug` includes full errors.

## Application contract

Agents implement PA's
[interaction contract](https://github.com/darkhorseprojects/portable-agents/blob/main/interaction.md). Connector starts
`janet -t MODULE`, supplies `PA_HANDLE`/`PA_FRAME_BYTES`, discovers profiles/options/commands, and treats work,
navigation, and cursors as opaque. Stdout is PA only; diagnostics use stderr.

`ac.yaml` selects `module`, working `directory`, `transport`, `limits`, `profile`, opaque `config`/`profiles`,
`imports`, `exports`, and `routes`. Module paths are relative to the configuration. `${instance}` is the canonical
installation; `${directory}` is its working repository. Preserve an agent's handle across moves; new agents need new
handles. Restart Connector after application configuration changes. Each process has one exclusive owner.

## Discord routes

```yaml
routes:
  members:
    "111111111111111111": { profile: assistant, execute: direct }
  channels:
    "222222222222222222": { profile: assistant, methods: [get-message, create-message] }
  guilds: {}
```

Selection is channel, parent channel, member, then guild. Assigned channels accept messages and open threads; other
guild routes require a mention. Channel method grants do not inherit. Only an explicit member `execute` grant permits
standalone Janet input. Applications independently validate it. `imports.discord` enables images and named discovered
options.

`/agent` submits input or changes local options; `/reset` clears those options; `/abort` requests cancellation of
selected work. Other commands come from the application. Catch-up messages are bounded evidence, not additional prompts.

## Imports

`exa/search`, `exa/fetch`, `tinyfish/search`, `tinyfish/fetch`, and granted `discord/*` operations use explicit host
grants. `agc login exa|tinyfish|codex` stores credentials; `agc credential codex` returns fresh request headers.

`imports.agents.ALIAS: {directory: ../peer, bindings: [ask]}` selects peer exports. A target export declares `method`,
`profile`, `callers`, and `documentation`. Both sides must authorize forwarding; the original authenticated caller is
preserved. Owner-only methods cannot be exported. Arguments and results stay opaque.

## Streaming and delivery

Deltas accumulate without Discord edits. Send only on explicit message/loop completion or a split required by the
2,000-character rendered limit. No timers or paragraph-triggered sends. Formats are Markdown, quotes, code, and JSON;
footers are application-authored. Unfinished or indivisible markup is retained or attached rather than broken.

`.agc/discord.json` retains tickets, navigation, partial messages, cursors, outbox receipts, and incidents. Buffers and
cursors persist together when parts are staged; unsaved deltas replay after restart. Non-retained profiles stay in RAM.
Channel drains preserve order and recheck destination authority. Attempts persist before dispatch; uncertain attempts
are never automatically repeated. Observation timeout does not cancel work. Shutdown closes stdin, waits `stop_ms`, then
kills an unresponsive process.

Archive old Connector state before this output-contract cutover. No compatibility reader, version bump, or schema-number
change is supplied. Existing handle-keyed credentials remain usable.
