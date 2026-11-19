# Agent Connector

Connects Janet agents to Discord. Agents own configuration, command discovery, installation and initialization. OPA owns
routing and authorization. PA owns framing, correlation and connection failure; it is not an agent runner.

## Install and run

```sh
deno task install
```

For a source build, keep the matching Portable Agents checkout alongside this repository. Deno compiles and installs a
standalone `agc` executable with the existing lock. `DENO_INSTALL_ROOT` selects the install root. Native build artifacts
are an alternative; installed executables do not need Deno or the source checkout. Runtime requires Janet, the agent's
dependencies, OPA and a platform keyring. AGC does not install agents or manage services.

Each agent directory owns `ac.json` and its Rego, conventionally `ac.rego`. Deployment JSON contains `opa`, `revision`,
`policies`, and `routes` (`members`, `channels`, `guilds`). Policies in one directory identify the same stable agent
handle. Runtime paths are absolute. Configuration is never rewritten by AGC.

```sh
opa run --server --addr=127.0.0.1:8181 --watch /path/to/agent/ac.rego /path/to/agent/ac.json
agc connect /path/to/agent
agc run /path/to/agent
```

`connect` stores the bot credential by handle and registers source-owned commands; `run` refreshes them. Neither
installs or initializes the agent. There is no deployment command catalogue, public invocation CLI, service generator,
or package manager. Keep handles stable across renames, moves and credential rotation. `--debug` adds diagnostic details
to logs and authorized Discord replies. Child stderr is always forwarded.

PA serves agent methods. `describe` supplies commands and writable setting IDs, not authority. AGC projects those IDs to
Discord option names and sends the original IDs to `prepare` with a normalized context. History support is independent.
Invoke-only agents receive bytes and their opaque config.

Option-only `/agent` calls update RAM settings without invoking the agent or writing its database. Overlay identity is
agent + policy + participant + conversation. Prompt-bearing calls combine the overlay with one-shot options. `/reset`
and connector restart discard it. One participant's settings do not move another's selection.

## Policy and authentication

Keep the OPA API private: changing policy/data can select executables and capabilities. AGC queries
`/v1/data/agc/invoke` for `{policy, revision, route, settings}` or null, and `/v1/data/agc/allow` before configuration,
execution, catch-up, imports, typing, thread creation and delivery. Missing/malformed decisions fail.

Settings contain:

- `handle`: authenticated stable agent identity, not a credential.
- `janet`: absolute `module` and `directory`, optional `environment`, and `transport` limits.
- `limits`: `stop_ms`, optional `rpc_bytes`, `web_ms`, `invocation_ms`, and `output_messages`.
- `config`: agent-owned JSON, with source-declared schema paths used for overrides.
- Optional deployment-owned `disabled` flag.

Policies for the same handle agree on runtime executable settings. Host offerings belong under deployment `imports`,
alongside `config`. Rego owns authorization; discovery and command registration cannot grant it. A source schema does
not replace policy bounds.

Discord facts contain the authenticated namespaced user, current member roles, application, channel, parent, guild,
conversation and source event ID. Roles are fetched before selection and refreshed before actions. Thread placement is
reselected and must preserve the policy. Untrusted role or policy claims are not accepted. `run DIRECTORY` only admits
that directory's agent handle. Bot/webhook loop exclusions remain connector behavior.

## Imports

The selected deployment offers Discord, Exa and TinyFish with boolean grants. A named peer supplies `policy` and
`documentation` and exposes `alias/invoke` with UTF-8 text input. The target policy must authorize the calling agent.
Peer actions are authored by that agent, not by impersonating the original user; recursive host invocation cycles are
rejected.

Discord actions use platform permissions and default to the authorized conversation when no channel is supplied. OPA may
restrict method, parameters and destination on every action. `output` is private caller-supplied plumbing, not a VM
import declaration.

`agc login exa|tinyfish` stores the provider key. `agc login chatgpt DIRECTORY [PROFILE]` opens the system browser for
OpenAI's public-client registration using the deployment handle and a stable local host ID. Approve plan usage in the
desired workspace. Use separate profile labels for different registrations.
`credential chatgpt HANDLE [PROFILE] https://api.openai.com` is a secret-bearing subprocess interface, not an
interactive status command. Only its bearer header goes to the provider; refresh, ID tokens and issued client IDs stay
in the platform keyring. Do not reuse legacy Codex credentials. Manage app permission and usage in ChatGPT Settings.

## Concurrency, catch-up and delivery

The ordinary agent entry point is `invoke(input, config, imports)`. PA carries base64 bytes, opaque configuration and
import documentation. Each outstanding root retains its own handler; reverse IDs such as `h17/1` select that handler,
not authority. Invocations for one process overlap. Busy-path queuing belongs to the agent, not a connector-global lock.
Cancellation denies that invocation's subsequent actions without killing unrelated roots. Connection failure rejects
unresolved calls. Uncertain actions are not automatically retried.

Opt-in intake uses `prepare` → `position` → `append` → `invoke`. The agent selects whether to catch up and returns its
own opaque config. AGC fetches only the authorized Discord interval between the committed cursor and the trigger. The
scan has a deadline and a record limit. No cursor means no historical GET on first contact. A completed scan commits
oldest-first records and its coverage together; on `HistoryMoved`, AGC re-reads the cursor. Unaddressed messages can
append evidence without advancing coverage or invoking the agent. AGC owns no queue or persistent intake ledger.

At `run` startup, AGC supplies enabled local deployment grants to agents advertising activation. These grants do not
carry connector imports or delivery authority. For deployments upgrading to intake, authorize `history` reads for the
selected channel in Rego and replace the agent and connector together.

The supplied output function accepts typed records with `text`, optional `id`, `reply`, `language`, and a display-ready
`footer` string. Reasoning is quoted, responses are Markdown, tool calls/results are fenced, and omitted result language
remains unlabeled. Diagnostics use `type: "diagnostic"` and always have an unlabeled code block. Janet sources use
`clojure`. Results reply to the corresponding script message while its RAM mapping exists. Metadata uses `-#` and
attaches to the final delivered fragment when possible. Markdown is split for Discord or attached when indivisible.
There is no token-preview journal or second publication channel.

Private activity output starts/stops typing according to actual execution, not intake or arbitrary chunks. Errors are
logged and shown to authorized callers as diagnostics. Connector-generated diagnostics include stacks only with
`--debug`. Policy checks apply to every delivery fragment and metadata edit.

Delivery, overlays and output/message mappings are RAM-only. A missing receipt is not proof an action failed; AGC does
not retry uncertain delivery or promise durable output after restart. Shutdown closes stdin, waits `stop_ms`, then kills
an unresponsive process. AGC supplies no durable routing token or extra invocation context field.
