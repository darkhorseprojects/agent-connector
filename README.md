# Agent Connector

Connects Janet agents to Discord. OPA selects one complete invocation policy; the agent interprets its own
configuration. PA supplies transport codecs, not a runner or application framework.

```text
Discord event -> authenticated facts -> OPA -> selected policy -> agent.invoke(input, config, imports)
                                                               |
                                           supplied functions <-+
```

## Run

Requires Deno, Janet with the installed `pa` module, OPA, and a platform keyring. Keep the OPA API private: anyone
allowed to change its policy/data can configure executable agents and capabilities. `local:operator` represents trusted
local CLI access, not an identity supplied by a remote user.

```sh
deno task check
deno task compile
opa run --server --addr=127.0.0.1:8181 examples/discord.rego examples/policies.json
export OPA_URL=http://127.0.0.1:8181
agc check code
agc invoke initialize < /dev/null
printf '(+ 1 2)' | agc invoke code
agc connect agent:6d98e649-45e4-46fb-b2eb-f086a9c6823a
agc run agent:6d98e649-45e4-46fb-b2eb-f086a9c6823a
```

Edit the example's canonical absolute paths, handles, Discord IDs, and model first. Provision an agent handle once and
retain it across policies, renames, moves, and credential rotation. `connect` stores the bot credential by handle and
registers `/agent prompt [policy]`. It does not initialize an agent. Initialization is agent configuration, demonstrated
by the local-only `initialize` policy. `check` validates an OPA selection without starting the agent. `invoke` reads
bounded stdin bytes. No command rewrites deployment files or erases stores. `--debug` includes full diagnostics.

Service examples are in `packaging/`. Run OPA separately and supply `OPA_URL` to the service environment; on Windows use
the user/system environment for the scheduled task. Runtime stdout is protocol-only; diagnostics use stderr.

## Policies and routing

`examples/discord.rego` is deployment-owned Rego, not built-in routing logic. AGC queries `/v1/data/agc/invoke` for a
selection and `/v1/data/agc/allow` before execution, imports, typing, thread creation, and each output fragment. Missing
or malformed decisions fail. The selection is `{policy, revision, route, settings}` or null. Settings contain:

- `handle`: stable agent identity, not a credential or policy name.
- `janet`: absolute `module` and `directory`, optional `environment`, `transport`, and `imports`.
- `limits`: required `stop_ms`; optional `rpc_bytes` (8388608), `web_ms` (150000), `invocation_ms` (0: unlimited), and
  `output_messages` (0: unlimited).
- `config`: any agent-owned JSON value. AGC never interprets it.
- Optional `callers` and `disabled`, used by the example policy.

Everything except routing lives under the selected policy. There is no inherited configuration merge. Several policies
may select one agent handle with different configuration and imports; their process module, directory, environment and
transport must agree. The example Rego adds Zinc's `conversation` and `request` configuration from authenticated event
facts. That expression belongs to the deployment: replace it for agents with a different configuration schema.

The supplied selection order is explicit policy, exact channel/thread, parent channel, member, then guild. Member routes
accept DMs and mentions; channel routes accept eligible messages and start a thread outside an existing thread. Guild
routes are mention/command fallbacks. Explicit requests require a matching `callers` entry and never fall back after
denial. Disabled winning policies do not fall through. Bot/webhook loop exclusions remain transport behavior.

Discord facts include the authenticated namespaced user, current member roles, application, channel, thread parent,
guild, conversation, and source event ID. Roles are fetched before selection and refreshed before effects; no
user-supplied roles or policy claims are trusted. Thread placement is reselected and must preserve the selected policy.
`run HANDLE` only admits policies for that agent's connection.

For managed deployments, publish Rego and suitable static data as versioned OPA bundles. Keep large or rapidly changing
identity data in a control-plane database and supply relevant authenticated attributes to decision input. Bundle updates
are eventually consistent; design freshness/revocation requirements explicitly. YAML/JSON are optional authoring
formats, not files read on every invocation. AGC neither embeds Rego rules nor builds a policy database.

## Imports

Built-ins under `janet.imports` are booleans:

```yaml
imports:
  exa: true
  tinyfish: false
  discord: true
  research:
    policy: research-public
    documentation: "(research/invoke text) invokes the research agent."
```

An enabled provider exposes all supported operations. Discord operations use the bot's platform permissions; an omitted
channel uses the current conversation. Other destinations need no per-method/channel configuration lists. Deployment
Rego can restrict the actual method, parameters or target in `operation` when needed. A named peer exposes
`alias/invoke` with UTF-8 text input. Its target policy must authorize the calling agent's handle. Peer calls are newly
agent-authored calls, not impersonation of the original user; recursive runtime cycles are rejected.

`agc login exa|tinyfish|codex` stores provider credentials. `agc credential codex` returns provider headers. Secrets are
not placed in OPA data or agent import documentation.

## Invocation and delivery

The agent exports `invoke(input, config, imports)`. Its process entry point receives an ordinary PA call with base64
input, opaque config, and imported binding documentation, then builds a Janet environment of remote functions. AGC
invokes the agent, not PA. There is no `app/open`, discovery, profile catalogue, signed context, or special notification
envelope.

There is one active top-level invocation per process connection. Imported calls and agent-internal tasks may overlap.
Calls for the same handle queue; unrelated agent handles can run concurrently, subject to their own storage ownership.
An invocation timeout aborts its connection and stops the child, so old imported functions cannot acquire another call's
authority. An interrupted call or uncertain external action is never automatically retried.

Discord and CLI invocations supply an optional `output` function accepting Markdown. This is a caller-provided binding,
not a PA requirement. Non-null return values are also delivered. Agents own output interpretation; AGC only splits
Markdown within Discord's limit or attaches indivisible oversized content. It does not discover commands, execute code
fences, download images, fetch application history, or maintain agent navigation/options. Typing follows invocation
lifetime.

Delivery and thread receipts are RAM-only. Attempts without receipts are not resent. Restart restores no imported
functions or delivery authority; an agent may retain work but must explicitly reattach it through a new authorized call.
Shutdown closes stdin, waits `stop_ms`, then kills an unresponsive child.
