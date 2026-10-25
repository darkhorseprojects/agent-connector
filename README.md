# Agent Connector

Connector 0.2.0 routes authenticated Discord inquiries to PA programs. It owns routing, credentials, admission, delivery
and the Discord capability library. Zinc owns worlds, execution profiles, resource grants and history. There are no
local capability servers, sockets or embedded Janet interpreter. Connector expects the `inquiry-v1` application
interface; ordinary PA programs invoked through the CLI or SDK do not need to implement it.

## Build and install

Use Deno 2.9.7 and matching sibling Portable Agents sources:

```sh
deno task check
deno task compile
```

Install `dist/agc` (`agc.exe` on Windows) and the matching PA schema-1 `agent` separately. For Zinc, extract its
platform-specific runtime artifact as `DEPLOYMENT/runtime`: `zinc.md` and `models.ini` are at that directory's root,
with dependencies in `runtime/lib`. Keep configuration, world files and databases outside it. Do not deploy a Jpm build
tree. See [examples/zinc.yaml](examples/zinc.yaml).

Connector embeds its ordinary Janet Discord library and materializes it under `DEPLOYMENT/.agc/libraries`. CI builds and
packages Linux, macOS and Windows on x86-64 and ARM64. Package versions are 0.2.0; wire and database numbers are
independent.

```sh
agc connect DIRECTORY
agc check DIRECTORY
agc run DIRECTORY
agc incident ID DIRECTORY
agc incident ID DIRECTORY --json
```

`connect` creates configuration if absent, registers commands and stores the bot credential in the platform keyring.
`check` discovers the `inquiry-v1` contract. `run` observes Discord. `--debug` exposes full diagnostics on stderr;
normal errors include a code, stage, actionable reason and incident ID. `incident --debug` and `incident --json` include
ordered control/delivery events; normal incident output shows failures and diagnostics. Details can contain private
content. Credentials, capability scopes and authorization headers are not presentation metadata.

## Discord

- Normal messages and `/agent` inquiries interrupt current work here, then run with frozen options. `/agent` options
  without an inquiry update in-memory member/channel defaults; `/reset` restores YAML defaults, not history/worlds.
- `/queue add` queues FIFO work without interrupting. `/queue list` shows current admissions; `/queue abort request`
  cancels one. `/abort` interrupts active work without discarding explicit waiting queue entries.
- Standalone `janet` fences select allowlisted human execution. Other prose and historical fences are not evaluated.
- `/save message call` requires your Git commit message and the call whose world should be saved. Optional
  branch/merge/push settings pass to the application; its grants remain authoritative.
- `/views point` downloads recorded chronological/semantic windows, coordinates, candidates, scores and cutoff.
  `/render point` downloads the exact full provider request. `point` is a model-admission event ID, shown as
  `prompt #123`. Inspection is ephemeral, does not interrupt work, and requires explicit deployment `inspect: true`. It
  never grants another source namespace.

Presentation is deterministic and footer-only: self/parent, tool/result relationship, event/prompt, world and revision.
Long output splits into bounded messages with continuation coordinates and independently closed code fences; ordinary
output never becomes an attachment. Janet source uses Discord's `clojure` highlighting alias. Full provenance and memory
bounds remain in application records and inspection. Temporary coordinates are explicitly local, not durable IDs.
Committed compaction displays source membership, not generated summary text. Rerank output stays hidden; self branches,
reasoning visibility, refusals and failures remain visible. Terminal envelopes create no extra coordinates message.

## Configuration and authority

See [examples/zinc.yaml](examples/zinc.yaml). Version 1 defines deployments in `agents` and assignments in
`policies.members/channels/guilds`. Only whitelisted application options are published. `user.members` separately
permits direct execution; `user.config` replaces whole top-level fields, including capability maps. Human profiles
disable inference and delegate text through the explicit agent profile. Programs select source directory, entry
module/function and dependency roots. Set `environment.JANET_PATH` before loading Markdown so the lazy Remarkable parser
is available. Alternate interpreter launchers are not supported.

`discord: true` supplies `${discord.capability}`; put it in the application's capability map and select the desired
Discord functions in Zinc's `repl.functions`. The one-shot path is:

```text
Janet Discord library → agc capability DIRECTORY → Discord HTTPS
```

Zinc owns named filesystem/HTTP/process grants, provider model allowlists and credential references. Configure those
inside each profile's `config`; Connector passes them through without interpreting them. Provider credentials use Zinc's
`token-env` setting, such as `OPENROUTER_API_KEY`, supplied by the deployment environment. The old Connector `models`,
OpenRouter template variables and login/auth commands are removed. Model autocomplete calls Zinc directly.

The service checks current routing/deployment, application identity, absolute expiry, cancellation, byte limits and
message ownership. Scopes travel over stdin, not command lines. Libraries and deployment files require an immutable
trusted view; same-user hostile native filesystem access is outside this logical boundary.

## Ordering, recovery and retention

Application presentation and Discord capability sends share one outbox. Complete presentation prefixes reserve
atomically before sending, so split output cannot interleave with a capability effect inside that prefix. The store
alone owns root acceptance and delivery receipts; a receipt projects its sent state atomically. Temporary children
replay their frozen parent presentation prefix. Concurrent processes wait for active deliveries. Unsent expired
reservations can be reclaimed; attempted sends remain uncertain and are never blindly resent. Output quotas and
ownership apply to both paths. Edits/deletes are restricted to request-owned messages; reactions also permit the
inquiry. Arbitrary external mutations are not exactly-once work.

Admissions, replacements, cancellation and acknowledgments survive restart. Replacement waits for application
cancellation acknowledgment, not merely a closed observer. Passive recent channel intake goes through `record`, not
executable turns. Known deliveries are not copied back into history. Reattachment retains the same request key,
deployment and original application cutoffs.

Connector owns its ordinary Deno subprocess and stream observation. PA's SDK only encodes requests and decodes bounded
wire frames. Applications write NDJSON presentation to stdout and return final bytes; Connector reassembles records
across output chunks and requires successful process exit before delivering the final result. Stderr streams into
Connector-owned incident logging without retaining an entire log. Background descendants' inherited stderr does not
delay root completion.

Nonpersistent inputs/bodies/details remain in RAM. The ledger retains only control metadata, delivery ordering and
receipts. Lost temporary input/outcomes cannot be replayed. Closing observation does not kill accepted application work;
deadlines and grants are anchored to admission and never extended by retries.

`.agc/requests.db` has schema version 1. Incompatible layouts are rejected, not migrated; preserve old deployments and
provision fresh state explicitly. Unix permission modes are not Windows ACL isolation. Linux keyring use requires a
Secret Service session. Supervisors must supply PATH/module/libcurl locations and must not kill accepted executors
through their job/cgroup if independent lifetime is required. The systemd and launchd examples leave worker processes
alive when Connector stops. Windows job/Task Scheduler termination may kill descendants; terminating Connector itself is
the supported lifetime boundary. Ctrl+C stops Connector immediately; it is not `/abort`.

Wire, presentation, configuration and database schemas are 1; package versions are 0.2.0. Changing deployment
environment changes its fingerprint: resolve open admissions deliberately, without rebinding or replaying them under a
different deployment.
