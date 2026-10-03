# Agent Connector

Agent Connector (`agc`) routes authorized Discord messages and typed `/agent` commands to
[Portable Agents](https://github.com/darkhorseprojects/portable-agents) policies. It owns routing, credentials, scoped
proxies, process lifetimes, and presentation. Packages own their behavior; Connector does not make trusted packages
inherently safe.

## Install

Install the standalone archive for your platform, or the published JSR CLI:

```sh
deno install --global --name agc \
  --allow-env --allow-ffi --allow-net --allow-read --allow-run=agent --allow-write --allow-sys=uid,gid \
  jsr:@darkhorseprojects/agent-connector@^0.2.0
```

The 0.2 source update requires PA protocol 2 and SDK 0.2. Publish those before the Connector release. Install `agent`
and an architecture-compatible Lua 5.5 shared library separately. Binaries request `liblua5.5.so.0` on Linux,
`@rpath/liblua.5.5.dylib` on macOS, or `lua55.dll` on Windows.

Connector does not bundle PA, Lua, Zinc, or model weights. Its private Discord Import package is embedded and
materialized in the per-user application-data directory when a Discord-enabled policy is checked or run. Agent packages
are selected independently through policy configuration.

## Connect

```sh
agc connect /path/to/zinc
agc check /path/to/zinc
agc run /path/to/zinc
```

`connect` validates a Discord bot token, registers commands, and stores a directory-scoped credential in the OS keyring.
Existing credentials can be reused. `run` validates policy descriptions and refreshes typed commands before starting the
gateway client.

For hosted chat or reranking, `agc login openrouter` uses browser PKCE and stores the minted key globally for the OS
user. `agc auth status` reports its presence; `agc logout openrouter` removes the local copy. Revoke the key at
OpenRouter separately if needed. Neither account credential is written to YAML or passed to an agent.

## Configure

Connector reads strict YAML 2. A local Zinc policy looks like:

```yaml
version: 2
policies:
  zinc:
    source: package
    entry: zinc
    limits:
      memory_bytes: 100663296
      instructions: 200000000
    discord: true
    images: true
    options: [
      config.chat,
      config.rerank,
      config.thinking,
      config.run.tokens,
      config.run.rounds,
      input.parent,
      input.through,
    ]
    input:
      text: "${prompt}"
      images: "${images}"
    config:
      actor: "discord:${application}:${policy}:member:${member}:channel:${channel}"
      preset: configured
      store: "${directory}/state/zinc.db"
      cygnet: "${directory}/data/cygnet.db"
      providers:
        llama:
          url: http://127.0.0.1:8000
members: {}
channels: {}
guilds: {}
```

Empty routes deny access. A JSON policy's named `describe` member defines option types, paths, bounds, and autocomplete
roles. Policy `options` authorizes exact schema paths and generates `/agent zinc` controls. Zinc derives Discord names
from paths: `config.run.tokens` becomes `run_tokens`, while `input.parent` becomes `input_parent`. Its complete config
schema and defaults live in `package/zinc.md`; Connector does not maintain a separate Zinc setting list. There is no
free-form `/agent config` override. Object-valued providers/tool grants stay in trusted YAML. Non-JSON policies can
still receive plain text without typed controls.

For hosted Zinc models, add both remote references to policy `models`, select them independently in `config.chat` and
`config.rerank`, and add `config.providers.openrouter` with `url: "${openrouter.url}"` and
`token: "${openrouter.token}"`. The policy allowlist and selected references are distinct settings. The scoped proxy
supports chat SSE, rerank JSON, and role-filtered model discovery. Local models still need their server.

Only trusted templates are expanded, before typed overrides are merged. Caller strings containing `${...}` remain
literal. Only explicitly allowlisted scalar paths become caller controls; do not enable actor, preset, or database-path
controls for untrusted callers. Imported leaf policies receive their own model grants. Migrate `config.model` to
`config.chat` and old option aliases to schema paths explicitly; no compatibility aliases are retained.

## Requests and output

Channel/thread-parent routes precede member and guild routes. Member/guild routes in servers require a bot mention; DMs
require a member route. Slash commands use the same authorization and must select the routed policy. A newer request
cancels in-flight work for the same policy/member/channel.

Image-enabled policies accept up to four PNG/JPEG/WebP images with a combined 4 MiB limit. Images are not retained for
follow-up requests. Global concurrency, pending-request, lifetime, RPC-byte, and output-message limits apply separately.

For JSON policies, Connector validates Zinc's branch-tagged events and terminal result. Completed root turns include
quoted reasoning and response text; tool calls use Lua blocks and results use text blocks. Nested replies are not
rendered. Long messages are split with code fences preserved and mentions disabled. Terminal output does not duplicate
an already-delivered final turn. No Markdown footer parsing is used.

Failures produce a concise public incident ID. Private, rotating JSONL records retain bounded messages, tracebacks,
stage/policy/branch metadata, and tool failures. They can contain agent data: protect them as sensitive, not
metadata-only logs.

```sh
agc incident INCIDENT_ID
```

`profiling: true` adds bounded timing observations. Child processes inherit Connector's environment unchanged; package
code and native modules are trusted authority.

## Development

```sh
deno task check
deno task compile
```

Registry builds require the published PA SDK and its refreshed `deno.lock`. For coordinated source development before
publication:

```sh
deno fmt --check
deno lint src tools
deno task compile ../portable-agents/sdk/mod.ts
```

Compilation also typechecks the entry and embeds the keyring addon and Discord assets. CI builds six platform archives
and verifies release closure; no behavior tests are retained. See the
[wiki](https://github.com/darkhorseprojects/agent-connector/wiki) for configuration and operations. License:
[AGPL-3.0-only](LICENSE).
