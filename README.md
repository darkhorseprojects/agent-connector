# Agent Connector

Agent Connector (`agc`) sends authorized Discord messages and `/agent` commands to
[Portable Agents](https://github.com/darkhorseprojects/portable-agents) packages.

## Install

Install the standalone archive for your platform, or the published JSR CLI:

```sh
deno install --global --name agc \
  --allow-env --allow-ffi --allow-net --allow-read --allow-run=agent --allow-write --allow-sys=uid,gid \
  jsr:@darkhorseprojects/agent-connector@^0.2.0
```

Install a protocol-2 `agent`, its Lua 5.5 shared library, and your agent package separately. For Zinc installation and
local model startup, see the [Zinc README](https://github.com/darkhorseprojects/zinc).

## Connect a bot

Create a bot in the Discord Developer Portal and enable its Message Content Intent. Invite it with the `bot` and
`applications.commands` scopes. Grant permission to view/send messages; channel-routed requests also need permission to
create public threads and send messages in threads.

Edit your package directory's `ac.yaml`. For a shipped Zinc policy, replace the empty member route with your Discord
user ID. Enable Discord Developer Mode to copy IDs.

```yaml
members:
  "123456789012345678": zinc
channels: {}
guilds: {}
```

Then run:

```sh
agc check /path/to/zinc
agc connect /path/to/zinc
agc run /path/to/zinc
```

`check` validates packages and option descriptions without starting the bot or requesting inference. `connect` stores
the bot credential in your OS keyring and registers commands; skip it for an already connected directory. `run`
refreshes commands and starts the bot.

A member route works in DMs and requires a bot mention in servers. For example:

```text
@your-bot draw a heart
/agent zinc prompt: draw a heart thinking: medium input_parent: 0 input_through: 0
```

Only options enabled by the policy appear in Discord. For policies, channel routes, imports, and hosted models, see
[Configuration](https://github.com/darkhorseprojects/agent-connector/wiki/Configuration).

## Output and failures

Active requests use Discord's typing indicator. Zinc delivers completed turns with quoted reasoning, Lua tool calls, and
text tool results. A newer request cancels work for the same policy/member/channel.

Failures include an incident ID. Inspect it locally:

```sh
agc incident INCIDENT_ID
```

Private logs can contain agent and tool data. See
[Security and operations](https://github.com/darkhorseprojects/agent-connector/wiki/Security-and-Operations) for
credentials, limits, and log locations. Packages and native modules are trusted code; review their permissions before
exposing a bot.

## Build from source

```sh
deno task check
deno task compile
```

To build against a local PA SDK checkout:

```sh
deno task compile ../portable-agents/sdk/mod.ts
```

The binary is `dist/agc`. See [Development](https://github.com/darkhorseprojects/agent-connector/wiki/Development) for
local SDK typechecking.

License: [AGPL-3.0-only](LICENSE).
