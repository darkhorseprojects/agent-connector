# Agent Connector

Connector hosts Janet agents over Portable Agents. It owns process connections, Discord intake and delivery,
credentials, and authorized external binding forwarding. Applications own execution, work identities, completion, memory
and durability.

```text
Discord ──► Connector ──PA──► Janet application
                │                    │
         external bindings     application-owned state
                │                    │
         Discord delivery ◄── committed generic output
```

## Install and run

Install Janet/JPM and PA's Janet library using their normal shared installation locations. Install an agent's complete
repository into `~/.agents/NAME` (`%USERPROFILE%\.agents\NAME` on Windows), not into the Janet module directory. The
checkout is the agent installation; another clone or worktree gets independent configuration and state. Connector and
shared dependencies do not belong inside it.

Build from sibling `agent-connector` and `portable-agents` checkouts:

```sh
deno task check
deno task compile
```

Compilation embeds PA's TypeScript codec. The installed executable does not require those source checkouts. Install it
with normal OS tools. `JANET_PATH`, the service user's keyring, trusted CA certificates and Janet must be available to
the service environment. Existing systemd, launchd and Windows packaging examples configure normal host startup.

An agent supplies its own `ac.yaml` example. Zinc's is `zinc/examples/ac.yaml`.

```sh
agc init DIRECTORY
agc check DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

`init` provisions a missing durable author handle and requests fresh application initialization. It never erases a
store. `check` starts/configures the application without submitting work. An initialized application may resume durable
work when opened, including for a check. `connect` registers Discord commands and saves its bot credential. `run` opens
the gateway and observes output. `incident ID DIRECTORY [--json]` reads Connector delivery/intake diagnostics. `--debug`
includes full diagnostics. Application inspection is exposed through discovered commands, not a Zinc-specific
diagnostics method.

## Application contract

Connector always starts `janet -t MODULE`; agents are Janet programs, not arbitrary command executables. `module`
resolves relative to the agent's `ac.yaml`, independently of its working `directory`. The PA environment supplies
authoritative `PA_HANDLE` and `PA_FRAME_BYTES`. Stderr carries diagnostics; stdout carries bounded PA envelopes only.

The [application interaction contract](https://github.com/darkhorseprojects/portable-agents/blob/main/interaction.md) is
separate from PA framing. Connector calls `app/open`, passes opaque application settings, and reads each profile's
input/option/command descriptions. It does not inject a nested inference profile, parse application work references,
interpret branch/memory state, or compare output cursors numerically. Work recovery belongs to application startup, not
observation or waiting.

`config` contains shared opaque application settings; `profiles.NAME` supplies shallow overrides. `profile` selects the
default. `${instance}` is the canonical agent installation directory; `${directory}` is its independent working
repository. Only these host-owned variables are expanded. Application configuration changes require restarting
Connector.

One `ac.yaml` owns one handle. Owner startup can generate a UUIDv4 when absent; importers require the saved handle.
Preserve it across moves or credential changes. A new agent gets a new handle. Names, locations, profiles, work
references and deployment hashes are not author identities. Each host holds exclusive process ownership until the child
closes.

## Routes and Discord

```yaml
routes:
  members:
    "111111111111111111": { profile: assistant, execute: direct }
  channels:
    "222222222222222222":
      profile: assistant
      methods: [get-message, create-message]
  guilds: {}
```

Selection precedence is channel, parent channel, member, then guild. Assigned channels accept messages automatically and
open threads; other guild routes require a mention. A channel's method grants never inherit from its parent. Only an
explicit member `execute` route permits standalone Janet blocks, and only while its profile matches the selected route.
The application independently authorizes code input. Connector does not inspect an `inference` setting.

`imports.discord` enables Discord with optional `images` and explicit `options` names matching discovered submission
parameters. `/agent` submits text/images or changes local RAM options. A standalone Janet block uses the direct profile.
`/reset` clears option preferences, not application history. `/abort` requests cancellation of the selected opaque work.
Application commands are registered from descriptors; Zinc's memory/world commands are not hardcoded in Connector.
Queuing is an application boolean option, not another Connector scheduler or `/queue` protocol.

Intake is serialized only while admitting messages in the same transport context. Applications retain all execution
ordering. Missed channel messages are bounded source information, not additional prompts to run. Positions advance only
after admission. Known delivery receipts prevent ingesting Connector's own output. Image downloads are restricted to
Discord's HTTPS CDN, with byte and MIME limits.

## Imports and peers

Connector supplies documentation and dispatches external bindings over the same bidirectional PA connection.
Documentation is not authority. Web imports are `exa/search`, `exa/fetch`, `tinyfish/search`, and `tinyfish/fetch`.
Provider validation, fixed endpoints, credentials, cancellation, response limits and timeouts remain in their respective
implementations. Discord calls explicitly identify granted channels/resources. Use `agc login exa`,
`agc login tinyfish`, or `agc login codex` to provision credentials. `agc credential codex` returns fresh request
headers for a configured credential command.

Peer imports forward configured exported bindings, not Zinc-shaped `self/status/wait` wrappers:

```yaml
imports:
  agents:
    research:
      directory: ../research
      bindings: [ask, read]
```

The target declares its own exports:

```yaml
exports:
  ask:
    method: app/submit
    profile: assistant
    callers: [AUTHORIZED_SOURCE_HANDLE]
    documentation: "(research/ask request) submits input to the research application."
  read:
    method: app/read
    profile: assistant
    callers: [AUTHORIZED_SOURCE_HANDLE]
    documentation: "(research/read request) reads research work."
```

Both the source's import selection and target's export grant must permit the call. The target profile is fixed by its
export; arguments and results remain otherwise opaque. Target applications authorize their own work references. Owner
configuration and observation cannot be exported. Forwarding preserves the authenticated caller. Recursive `self` inside
Zinc never uses peer forwarding or launches another configured agent.

## Delivery and restart

`.agc/discord.json` retains opaque application navigation, routing tickets, observation cursors, transport positions,
delivery attempts/receipts and incidents. Profiles declaring non-retained metadata keep their
sessions/tickets/deliveries in RAM. Connector is not the execution ledger.

Connector issues an opaque ticket before submitting an interaction. The ticket owns destination, authenticated member,
profile, deployment and expiry locally. Applications echo it on output. Before delivery, Connector checks current
routes, expiry and bot application identity without querying application execution state. Only output matching the
admission's opaque work may update its selected navigation; child output cannot silently switch the selected session.

Output IDs deduplicate staging. Cursors advance only after output is staged. Channel-local drains preserve order;
channels can deliver concurrently. Attempts are saved before dispatch. Attempted-without-receipt records are uncertain
and never automatically resent. Stopping observation or reaching a timeout does not cancel work. Process shutdown closes
stdin, waits `stop_ms`, then kills an unresponsive child; unresolved PA calls fail without replay.

Before this rewrite, stop old work and archive old application/Connector state. The new interaction contract
deliberately has no compatibility reader for old Zinc handles, event ranges, nested profiles or presentation frames.
Initialize fresh state; do not copy old `.agc/discord.json` into it. Existing author-handle-keyed credentials remain
usable. No version or schema number is bumped, and no historical identity or uncertain action is silently rewritten.
