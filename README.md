# Agent Connector

Connector owns Discord routing, authorization, credentials, context preparation, presentation staging and delivery. It
invokes agents from source. It is a separately installed application, not an agent installation under ~/.agents.

## Install and configure

Install Connector normally, with its packaged Janet adapters beside its own installation. Development source invocation
uses Deno and the repository's packages directory. The existing compile task packages those adapters with Connector; no
agent or Zinc executable is required.

Agents live under ~/.agents on Linux/macOS or %LOCALAPPDATA%\agents on Windows. Each agent owns its source,
dependencies, generated assets, ac.yaml, private/history.db and .agc/requests.db. There is no shared source,
runtime-library or asset folder.

Provision a Zinc source checkout and its local Janet dependencies/assets first. Copy examples/zinc.yaml to that agent's
ac.yaml, set grants and model choices, and make the instance directory private. Run agc init DIRECTORY to initialize
fresh execution state, agc connect DIRECTORY to register a Discord bot, and agc run DIRECTORY to run Connector. agc
check DIRECTORY validates configuration and source discovery without executing a task.

module identifies the source entry, normally src/main.janet. Connector infers Janet invocation from the .janet module;
no command manifest, executable override or language-probing fallback is used. JANET_PATH selects that agent's own
jpm_tree/lib.

## Worktree agents

agc create NAME --from INSTANCE creates a detached Git worktree under the platform agent directory and copies a renamed
configuration with fresh peer grants. It starts at the source's committed HEAD; uncommitted edits are not copied.
Provision that worktree's dependencies/assets, then run agc init and agc connect for it. Runtime state and credentials
are not copied. Each worktree can be modified and committed independently.

## Pipeline

Connector commits a request before invoking self. self returns a committed admission receipt, not an execution outcome.
A separate source run process starts from recorded dispatch intent and watches the database for admission; receipt
delivery does not gate execution. Connector monitors execution separately from observation; an observer timeout does not
kill that process. Multiple source runners coordinate through Zinc's database claims and parallel limit.

Read-only observe invocations tail committed records. Connector atomically stages rendered messages and advances its
cursor before returning to observation. A separate delivery loop sends staged output, so Discord slowness does not gate
observation or execution. Source EOF and process exit are not task outcomes.

concurrency bounds preparation/admission and discovery, not already attached observations. pending_requests bounds the
number of open requests. Slow observers therefore do not consume admission capacity indefinitely.

Persistent requests automatically reattach on Connector restart and after observation timeouts. Executor failures and
other observation errors stop automatic rescheduling of that Connector request; they do not prove execution was undone.
The same request identity prevents duplicate admission. Finishing an inquiry does not join its background scripts;
observation can remain attached while those scripts finish. Queue controls include add, list and abort; no manual resume
operation is needed.

Messages and /agent replace earlier work in the same configured lane. /queue add does not replace it. /abort explicitly
requests cancellation without rolling back committed state or external effects. Failed cancellation pauses until an
explicit /abort retry. Source run lifetime is not tied to an observation AbortSignal.

## Authority and capabilities

Named routes select policies. Direct Janet execution requires explicit discord.execute membership and an
inference-disabled user profile. The agent profile remains available for explicit delegated inquiries. Every Connector
capability invocation rechecks the request grant. Source fingerprints and configuration identify deployments; changed
authority or source is not silently substituted for saved work.

Connector owns Exa, TinyFish, Discord and peer adapters. Grant imports explicitly and expose only their selected Janet
bindings. @connector adapter paths resolve against Connector's own installation, not an agent directory or PA library
cache. Credentials stay in the platform keyring or configured credential helper/environment, not in an agent's shared
state.

Peer self admits independent work and returns a handle. Reciprocal trust is required; code execution needs both grants.
Persistent peer status reads committed state. There is no implicit peer-result collection or cancellation caused by an
observer disconnect. Temporary peer admission is fire-and-forget: its process can continue, but the handle cannot
promise later status or recovery.

## Temporary work

persist:false uses a bounded RAM session. The source process owns it and keeps execution independent of observer
success. Connector retains temporary input and presentation content only in memory. Losing the owning process can lose
progress and outcomes. Temporary sessions are not silently recreated after restart, and their loss is not reported as
proof that external effects failed.

## Delivery and diagnostics

A delivery has a deterministic key, a recorded attempt and an optional remote receipt. A crash after an attempt without
a receipt is ambiguous; Connector does not automatically resend it. Other deliveries and task execution continue.
Temporary delivery metadata omits content on disk.

agc incident ID DIRECTORY reports retained Connector diagnostics and delivery errors, plus Zinc's own execution
diagnostics for persistent requests. --debug includes structured details and --json emits records. Connector does not
mirror Zinc's execution states or outcomes into its ledger. Originating error codes and messages are presented directly;
subprocess stderr is retained as bounded failure detail rather than overwriting diagnostics chunk by chunk. Executor
protocol errors and presented task diagnostics are visible in the terminal without --debug.

world view inspects committed JSON values. views and render inspect recorded prompts, memory selection and exact
requests. Heap-image save/discard/switch commands no longer exist; authorized scripts publish explicit state with
task/commit.

## Protocol and development

The PA SDK exports only Message, encode and decode. Agent and capability calls use the same version-1
call/ready/event/result/error grammar. Connector owns source spawning and operation-parameter validation; PA owns
bounded framing and lifecycle validation.

Run deno task check for existing formatting, lint and TypeScript checks. No version numbers or schema versions were
increased. Old execution/Connector ledger layouts require fresh state; no migration or compatibility layer is provided.
The three repositories must be updated together.
