# Agent Connector

Connector owns Discord identity, routing, import authorization, admission, presentation, delivery and provider
credentials. Zinc owns execution and state; PA supplies bounded process transport and ordinary foreign imports.
Connector 0.2.0 expects inquiry-v1. PA's wire remains version 1.

## Install and run

Keep agent on PATH. Extract the complete Connector release to an immutable directory and put its agc executable on PATH
through a symlink or equivalent; retain `lib/agc/0.2.0/` beside it. Extract Zinc to an immutable
`~/.agents/shared/zinc/BUILD_ID/` directory. Configure Git author identity.

1. Create a private instance directory (`mkdir -m 700 ~/.agents/zinc` on POSIX), then create its ac.yaml from
   [examples/zinc.yaml](examples/zinc.yaml).
2. Resolve BUILD_ID; set member/model IDs, the absolute credential-command executable, and provider credentials. Run
   `agc login codex` for ChatGPT subscription inference and `agc login exa` for web retrieval; the example also uses an
   API credential for reranking.
3. Run `agc init ~/.agents/zinc` to initialize fresh state.
4. Enable Message Content intent, run `agc connect ~/.agents/zinc`, and invite its bot.
5. Run `agc check ~/.agents/zinc`, then `agc run ~/.agents/zinc`.

Each independent persistent agent gets its own canonical directory, ac.yaml, private/history.db, world repository, .agc
ledger, keyring entry and Discord bot:

```sh
agc create ~/.agents/research --from ~/.agents/zinc
agc connect ~/.agents/research
agc run ~/.agents/research
```

Creation copies configuration, rewrites deployment/routes, retains immutable code references and invokes the
application's advertised initialization entry. It never copies state, credentials or reciprocal peer grants. Use
directory templates for mutable application paths; absolute references to existing state are rejected by fresh
initialization. Applications advertise an optional initialize entry; Connector does not create application-specific
database schemas.

Zinc packages already contain Cygnet and stopwords under assets/. Do not copy them into each instance. Source builds
require Deno 2.9.7 and sibling PA sources: `deno task check`, then `deno task compile`. Deploy the complete `dist/`
directory, including its libraries. Foreign imports require compiled agc; configuration discovery does not install code.

Linux needs libcurl, CA certificates and a Secret Service keyring session. macOS needs curl. Windows needs matching
Janet/curl DLLs beside agent.exe and the Visual C++ runtime; retain bundled licenses. Unix file modes are not Windows
ACLs; restrict Windows instance directories to their owning account. Existing POSIX instance roots must have mode 700.
Native releases target glibc Linux, macOS 15 and Windows 11, on x86-64 and ARM64.

## Configuration and peers

ac.yaml remains version 1. source/module/entry/dependencies select trusted code; environment.JANET_PATH must be set
before Markdown loading. Environment templates resolve against the deployment directory. transport holds frame-bytes and
admission-seconds. Application config remains opaque except discovered options and the identity/caller contract. Routes
retain members/channels/guilds profiles.

Discord settings are capability, inspect, images, options and execute. An execute profile replaces top-level application
fields and must disable inference; it should inherit the normal language environment. Only allowlisted members execute
Janet. Each view declares `janet.imports`; Connector never injects modules into that declaration. Discord uses
`discord: { module: "@connector/discord" }`. Describe advertises options; selectors expand deterministically with
Discord's 25-option limit. Session preferences remain in memory; reset restores YAML defaults.

Explicit peer configuration in each instance:

```yaml
peers:
  research:
    directory: ../research
    code: false
```

Research must independently trust the caller's canonical directory too. Target routes must authorize the invoking
bot/channel. Declare `research: { module: research, export: self }` in that view's `janet.imports` to expose
`(research request)`. Imports reuse target admission, configuration, state and rendering. Target resource limits are not
caller-overridable. Code requires the target's explicit peer grant. Stable operation-derived request IDs retain
independent target outcomes and caller coordinates. Synchronous peers use `queue: false`: the target acquires its
existing execution/world lease immediately or returns `AgentBusy`. Busy calls do not queue or retry, including after
interruption; explicit resume is also nonqueued. This prevents nested and concurrent ownership cycles without ancestry
tracking or a shared scheduler. Cancellation links only that request. Persistent targets render using their own bot
credentials.

Set `temporary: true` on a peer to invoke its existing configuration with `persist: false`. Zinc keeps execution records
and world images in RAM and reads existing history without changing it. No directory, database file, Git object or bot
credential is provisioned. Output renders under the invoking bot and is marked temporary. Borrowed credentials remain in
runtime imports. Temporary execution cannot reattach or recover; only the process holding its live worker handle can
explicitly abort it. Durable callers may retain returned results; Discord sends and other external effects are not
undone.

Bot messages require an explicit mention and normal routing; self-messages and webhooks are rejected. Discord
communication needs no local import grant. `discord/create-message` and `discord/edit-message` accept ordinary `<@id>`
user/bot mentions. Generated presentation remains non-notifying; role and everyone notifications are disabled. The peers
configuration grants local imports only; remove obsolete mention/bot fields.

PA supplies command-backed imports before loading application code. Connector authorizes existing request records; there
is no scope registry or Connector RPC layer. Zinc supplies admitted operation coordinates for stable receipts. Disabled
providers are absent, and authorization precedes effects. The local command boundary is not a network API. Keep trusted
modules outside writable grants.

## Janet imports and web retrieval

Connector packages `discord.janet`, `exa.janet` and `tinyfish.janet` under `lib/agc/0.2.0/` beside agc. These are
Connector-owned imports, not shared libraries. Exa and TinyFish require both a deployment grant and an explicit Zinc
module declaration:

```yaml
agents:
  zinc:
    imports: [exa]
    config:
      janet:
        bindings: ["*"]
        imports:
          exa: { module: "@connector/exa" }
```

Add `tinyfish` to the deployment imports and `tinyfish: { module: "@connector/tinyfish" }` to the Janet imports to
permit it. Restricted binding selections also need `exa/*` or `tinyfish/*`. Removing a deployment grant removes its
foreign host. Connector never adds entries to `janet.imports`. Zinc's `web-search` setting is unrelated: it controls
model-provider-managed search.

`agc login exa` and `agc login tinyfish` prompt for API keys without echo and store them in the platform keyring. Login
stores the key without making a verification request. Keys resolve only inside authorized Connector requests; there are
no secret-printing credential commands for these imports and no environment/file fallback.

```janet
(exa/search {:query "Janet native images" :numResults 5})
(exa/fetch {:urls ["https://janet-lang.org/"] :text {:maxCharacters 12000}})
(tinyfish/search {:query "Janet native images" :include_domains "janet-lang.org,github.com"})
(tinyfish/fetch {:urls ["https://janet-lang.org/"] :format "markdown"})
```

The Janet modules document supported request fields. Responses retain provider-native JSON, including per-URL statuses
or errors. Exa search defaults to highlights; fetch defaults to text. HTTP response consumption is bounded by
`limits.rpc_bytes` and `limits.web_ms` (150000 by default), plus existing authority expiry/revocation. Oversized final
protocol frames fail explicitly. Requests never retry or switch providers automatically. Cancellation and transport
failures do not undo provider usage. Only Exa Search/Contents and TinyFish Search/Fetch are exposed, not browser
control, Agent or Research APIs. API-level errors retain status, not provider error bodies or authentication headers.

Independent reusable Janet modules use immutable `~/.agents/shared/imports/BUILD_ID/` directories. Declare the root
through the existing dependency map; no scanning, automatic installation or global module path is involved:

```yaml
dependencies:
  imports: ../shared/imports/BUILD_ID
config:
  janet:
    imports:
      example: { module: "@imports/example" }
```

This resolves `example.janet` inside that build. Keep trusted modules outside writable grants. An explicit filesystem
grant with `root: /`, `read: true`, `write: true` and selected `fs/*` bindings permits bounded UTF-8 filesystem access
as the operating-system user, not sudo. Links remain rejected. Such a grant removes separation from writable trusted
code, configuration and instance state; it is not enabled in the release example.

Zinc's `janet` setting replaces `repl` without a compatibility alias. Settle old work before updating the YAML and
immutable packages; no database or image-format conversion is involved.

## Provider credentials and models

`agc login codex` opens a loopback PKCE callback on port 1455 and prints a browser authorization URL. Sign in with an
eligible ChatGPT account. Access/refresh tokens and the account ID are stored in the platform keyring, separately from
Discord credentials and instance state. No API-key exchange or Codex harness is involved. A secret-free lock under
`${XDG_STATE_HOME:-~/.local/state}/agc/` serializes refreshes across workers; keyring failures do not fall back to
files.

The trusted machine command `agc credential codex` prints credential headers to stdout. Do not run it for diagnostics or
capture its output in logs. Zinc invokes it just before HTTP requests, so detached workers refresh expired tokens too.
The helper executable must be absolute and outside writable grants. No tokens enter YAML, world images, or recorded
request headers. Use `agc login codex` again when authorization is revoked.

Providers and models live in the application's config in ac.yaml; see [examples/zinc.yaml](examples/zinc.yaml). Zinc
accepts arbitrary provider names and Chat Completions, Responses and rerank protocols. Configured catalogue and
properties endpoints retain live discovery; ID-keyed models maps restrict access and can supply explicit capabilities.
Static models require a role and context capacity. Existing config/chat and config/rerank options select provider:model
references, including session overrides and autocomplete. There is no separate provider selector or bundled model list.

Codex Responses requests go directly to `chatgpt.com/backend-api/codex/responses` with ChatGPT credentials and consume
subscription entitlement, not Platform API credits. Availability and limits depend on the account, and the backend is
not a stable public API. The example grants a conservative 32k context budget, not a model maximum. The subscription
backend does not support a hard output-token request limit; output-field: none makes that explicit. Local deadlines and
summary validation cannot undo server-side usage. Reranking through a separately configured API remains API usage.

## Observation, presentation and recovery

Messages and /agent replace current work; /queue add queues without replacement. Queue list/abort/resume and /abort
manage admissions. A standalone Janet fence is allowlisted direct execution; surrounding prose/history is never
executed. World view displays Janet definition source; save/discard/switch/remove use the same application operations as
code. Editing requires execution authority; viewing requires inspection or execution authority. Views/render show
application-provided composition bars and download readable recorded windows or exact requests privately.
`/views mode:summaries` focuses on summary sources. Set `discord.images: true` to accept image attachments and expose
`/agent image`; the Zinc example enables it. Request authority stays open until owned execution settles. Zinc runs each
model tool batch concurrently in a shared world and settles its native fibers before the next model round.

Observation defaults to unlimited (observation_ms: 0). After an invocation attempt, observation and presentation
failures detach and retain diagnostics rather than closing request authority or implicitly cancelling execution. Queue
resume or Connector restart reattaches durable execution using the same immutable ID. Zinc's initial self entry admits
work and observes independent task workers; both initial and reattached observers use read-only SQLite connections.
Execution alone owns claims, leases, recovery and commits. Admission receipts are separate from presentation frames.
Connector does not serialize execution behind presentation receipts; Zinc owns world ordering and execution capacity.
Receipts suppress duplicate presentation. Temporary execution cannot reattach. Explicit replacement/abort still cancels
while the owning process retains a temporary worker's handle. One process owns gateway scheduling per instance; queue
reads never recover another process's inputs. Synchronous peer imports own their target observations; the gateway does
not schedule a second observer for them. A detached peer observation returns an inspection error, not an implicit abort
or an indefinite wait. Initial preparation is atomically claimed. Interrupted preparation without an invocation receipt
is retained for inspection, not silently replayed. Failed cancellation pauses the lane. Grant lifetime defaults to
86400000 ms; explicit zero is unlimited but remains revocable when the request closes. Admission, delivery and stop
leases stay finite.

Committed reasoning and parallel tool results remain visible; uncommitted streaming previews are not presented. Footers
retain agent/request/run/branch/caller coordinates; temporary output is marked. Known Discord history returns
presentation provenance and full content, separately from explicitly created conversation. Presentation has one input:
application stdout. Import calls never carry presentation frames. Delivery consumes committed events, not repeated
whole-run prefixes. The final chunk's receipt records its event sequence, so reattachment skips fully delivered events
without skipping partial sends. Both kinds of sends share delivery intents/receipts and atomic lease reservation;
unacknowledged external effects remain uncertain, never automatically resent. Connector completion records contain no
execution result; durable peer reattachment reads Zinc's journal. Temporary inputs, output content, outcomes and
diagnostic payloads are not retained in the Connector ledger; delivery identifiers and receipts remain. Provenance is
indexed and batched across each history page. Output_messages defaults to zero/unlimited; failures retain incident IDs.

Connect registers commands and stores tokens in the platform keyring. Check only discovers the contract, not
resources/providers. Routine agent stderr is retained in incidents and printed only with --debug; autocomplete failures
are debug-only. Request failures retain a concise terminal diagnostic. `agc incident ID DIRECTORY --json` and --debug
read private execution diagnostics directly from Zinc's journal alongside Connector's own diagnostics. `--debug` also
prints structured execution errors as they are observed, without copying them into the Connector ledger. Temporary
execution diagnostics disappear with the worker. Accepted workers survive Connector exit unless a supervisor kills
descendants; use /abort, not Ctrl+C, to cancel application work.

**Ledger schema 1; matching Zinc/Connector 0.2.0 required.** Stop admissions, settle old work, and preserve old
databases/world Git repositories before provisioning fresh image-based state. No silent migration, code replay or
compatibility mode. Older schema-1 layouts are rejected; preserve them and provision fresh state. Moving a canonical
instance directory requires reconnecting its path-derived keyring entry.
