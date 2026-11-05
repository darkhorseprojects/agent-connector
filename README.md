# Agent Connector

Connector owns Discord routing, current authority, credentials, source-process supervision, presentation and delivery.
It is installed separately from agents. Portable Agents defines only generic wire framing, not Connector's contracts.

## Installation

Agents live under ~/.agents on Linux/macOS or %LOCALAPPDATA%\agents on Windows. Each owns its source, dependencies,
assets, ac.yaml, private/history.db and .agc/requests.db. There is no shared runtime or source directory.

Provision a Zinc source installation and dependencies/assets. Copy examples/zinc.yaml to ac.yaml, set grants and model
choices, and make the instance directory private. Use agc init DIRECTORY, agc connect DIRECTORY, then agc run DIRECTORY.
agc check validates configuration and source discovery without executing a task.

module selects the .janet source entry; JANET_PATH selects the installation's dependencies. Connector packages its own
Janet adapters alongside its installation. @connector paths resolve there, not inside the agent or PA package.

agc create NAME --from INSTANCE creates a detached Git worktree and renamed configuration with fresh peer grants. It
copies committed source, not uncommitted edits, credentials or runtime state. Provision and initialize it separately.

## Execution

Connector persists a request before invoking self. self emits its committed admission, executes or resumes work, streams
committed presentation and returns an outcome. Admission is not completion. There is no separate execution-run method.

Persistent requests reattach through self using the same request identity and observation cursor. An observation timeout
or disconnect does not kill the source executor. Source ownership and durability belong to the agent's database, not to
stdout, EOF or process exit. Protocol/execution failures remain visible and do not automatically retry failed work.

Connector stages presentation and advances its cursor in one transaction. Delivery runs separately, so Discord latency
does not gate execution. concurrency bounds unattached requests; pending_requests bounds open requests. Attached
observations do not consume admission capacity indefinitely.

Messages and /agent replace earlier work in the configured lane. /queue add preserves it. /queue list and /abort manage
requests; cancellation never rolls back effects. Failed cancellation requires an explicit retry.

## Authority and peers

Routes select policies. Direct Janet execution and world rewind require discord.execute membership and an
inference-disabled user profile. The agent profile remains available for explicit delegation. Every capability call
rechecks the request grant. Source fingerprints and configuration identify deployments; changed source or authority is
not silently substituted.

Grant Exa, TinyFish, Discord and peers explicitly. Credentials remain in the platform keyring or configured
helper/environment, not shared worlds. Peer self uses the same admission-event lifecycle and returns a handle.
Reciprocal trust is required; code execution needs both grants. Detaching observation neither cancels the peer nor
implies completion.

## Delivery and recovery

.agc/requests.db contains requests, deliveries and cursors. Delivery has a stable key, attempted_at and an optional
Discord message receipt. Known receipts can reconcile interrupted source calls automatically. Attempt without receipt
remains uncertain and is never blindly resent. Other work continues.

Temporary input and presentation content remain in memory. Losing their owner can lose progress and outcomes. Temporary
sessions are not recreated on restart, and their loss is not evidence that external effects failed.

agc incident ID DIRECTORY reports retained diagnostics and delivery errors, plus agent execution diagnostics for
persistent requests. --debug includes details; --json emits records. Presented execution errors are labelled execution,
not message.stage.

/world view [id|hash] inspects an image. /world rewind <id|hash> restores one without undoing external effects. Branches
are declared in the agent configuration; there is no world save/fork command. views and render inspect prompts and
memory.

## Development

Run deno task check for formatting, lint and TypeScript checks. No version or schema numbers are increased. Incompatible
stored layouts require fresh state; there is no compatibility layer. PA is independent and needs no changes.
