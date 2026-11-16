# Agent Connector

Connects Janet agents to Discord. OPA selects invocation policies; agents own their configuration, installation,
initialization and model servers. PA supplies transport codecs, not a runner or application framework.

```text
Discord event -> authenticated facts -> OPA -> selected policy -> agent.invoke(input, config, imports)
                                                               |
                                           supplied functions <-+
```

## Install and run

Install from the source checkout with Deno:

```sh
deno task install
```

Deno compiles and installs a standalone `agc` executable in one operation, using the existing dependency lock.
`DENO_INSTALL_ROOT` selects the installation root; for example, `DENO_INSTALL_ROOT="$HOME/.local" deno task install`
installs into `~/.local/bin`. Alternatively, put a native executable from the build artifacts on PATH.
`deno task compile` produces those artifacts; it is not an additional installation step. Installed native executables do
not need Deno or the source checkouts at runtime.

Runtime requires Janet with the agent's dependencies, OPA, and a platform keyring. Reuse an installed OPA executable;
AGC does not build OPA or install agents. Agents own their configuration and initialization.

Each agent directory owns `ac.json` and its deployment Rego, conventionally `ac.rego`. A deployment document contains
`opa` (the HTTP/HTTPS OPA endpoint), `revision`, `commands`, `policies`, and `routes` (`members`, `channels`, `guilds`).
Every policy in one directory identifies the same stable agent handle. Multiple policies are optional, not
initialization modes. Runtime paths are canonical absolute paths. Configuration files are never rewritten by AGC.

Start OPA with the agent's Rego and JSON, then run the connector:

```sh
opa run --server --addr=127.0.0.1:8181 --watch /path/to/agent/ac.rego /path/to/agent/ac.json
agc connect /path/to/agent
agc run /path/to/agent
```

`connect` stores the Discord bot credential by handle and registers the deployment's `commands`; `run` refreshes them.
Commands use native Discord definitions with flat string, integer, or boolean options. AGC supplies their name and
arguments as `event.command` to OPA; ordinary messages use null. OPA translates them into agent configuration. Command
registration grants no authority. Neither command initializes or installs the agent. Keep the handle across renames,
moves and credential changes. `run` prints the configuration path and OPA endpoint. There is no public invocation CLI or
agent package manager. `--debug` adds diagnostic details to logs, never Discord. Child stderr is always forwarded to
logs.

Keep the OPA API private: anyone allowed to change its policy/data can configure executable agents and capabilities. Run
OPA, any model server, and AGC independently. AGC does not generate or manage OS services. Diagnostics use stderr; agent
child stdout is protocol-only.

## Policies and routing

Deployment-owned Rego defines `/v1/data/agc/invoke` and `/v1/data/agc/allow`. AGC queries them before execution,
imports, typing, thread creation and each output fragment. Missing or malformed decisions fail. A selection is
`{policy, revision, route, settings}` or null. Settings contain:

- `handle`: stable agent identity, not a credential or policy name.
- `janet`: absolute `module` and `directory`, optional `environment`, `transport`, and `imports`.
- `limits`: required `stop_ms`; optional `rpc_bytes` (8388608), `web_ms` (150000), `invocation_ms` (0: unlimited), and
  `output_messages` (0: unlimited).
- `config`: any agent-owned JSON value. AGC never interprets it.
- Optional deployment-owned `disabled` field.

There is no inherited configuration merge. Policies for the same handle must agree on module, directory, environment and
transport. The deployment, not AGC, translates authenticated facts into agent-specific configuration. The Zinc example
requires explicit policy selections to match an authorized route; peer handles use `routes.members`, not a second caller
allowlist.

Discord facts include the authenticated namespaced user, member roles, application, channel, thread parent, guild,
conversation and source event ID. Roles are fetched before selection and refreshed before effects. No user-supplied
roles or policy claims are trusted. Thread placement is reselected and must preserve the selected policy.
`run DIRECTORY` only admits policies for that directory's agent handle. Bot/webhook loop exclusions remain transport
behavior.

OPA may also load deployment-owned bundles. AGC does not embed routing rules or maintain a policy database.

## Imports

Built-ins under `janet.imports` are booleans:

```json
{
  "exa": true,
  "tinyfish": false,
  "discord": true,
  "research": {
    "policy": "research-public",
    "documentation": "(research/invoke text) invokes the research agent."
  }
}
```

An enabled provider exposes its supported operations. Discord operations use the bot's platform permissions; an omitted
channel uses the current conversation. Deployment Rego can restrict the actual method, parameters or target in
`operation`. Named peers expose `alias/invoke` with UTF-8 text input. The target policy must authorize the calling
agent's handle. Peer calls are newly agent-authored, not impersonation of the original user; recursive runtime cycles
are rejected.

`agc login exa|tinyfish|codex` stores provider credentials. `agc credential codex` returns provider headers. Secrets are
not placed in OPA data or import documentation.

## Invocation and delivery

The agent exports `invoke(input, config, imports)`. Its process entry point receives an ordinary PA call with base64
input, opaque config and imported binding documentation, then builds callable Janet bindings. There is no discovery,
profile catalogue, signed context, detached publication or special notification envelope.

One top-level invocation is active per connection. Calls for the same handle queue; imported calls and internal tasks
may overlap. A timeout aborts the connection and stops the child. Interrupted calls and uncertain actions are never
automatically retried.

Discord supplies an optional `output` function accepting `{type, text, language?, footer?}` records. AGC quotes
`reasoning` with `>`, leaves `response` text unchanged, and fences `tool-call`/`tool-result` with the supplied language
(default `text`). Janet agents can select `clojure` highlighting. Metadata footers use Discord's `-#` syntax. Agents own
the data and publication boundaries; AGC owns presentation. Non-null return values are also delivered as responses, so
agents that publish their answer return null. AGC splits Markdown for Discord or attaches indivisible oversized content.
It does not execute code fences, download images, fetch agent history or maintain agent navigation/options.

Typing begins after queue admission and agent readiness, and stops renewing on completion, failure, timeout or shutdown.
Discord may briefly retain the last indicator. Terminal failures are logged and reported once to the authorized caller;
error delivery respects output limits and current authorization. Failures before authorization are logged without
posting agent diagnostics into a channel. Slash-command intake failures receive a generic ephemeral response.

Delivery and thread receipts are RAM-only. Attempts without receipts are not resent. Restart restores no imported
functions or delivery authority. Shutdown closes stdin, waits `stop_ms`, then kills an unresponsive child.
