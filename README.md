# Agent Connector (`agent-connector`)

TypeScript (Deno) host process connecting external platforms (Discord Gateway + REST) to any Portable Agents (`pa`) target such as `zinc`.

## Responsibilities

- **Process supervision (`src/host.ts`)**: Spawns and supervises the target process (default `elu run` in `../zinc`) over stdio NDJSON using `@portable-agents/sdk`.
- **Bidirectional PA bridge (`src/host.ts`, `src/capabilities.ts`)**:
  - Sends positive-ID root `call` frames with scoped `imports` declarations and `chunk` media items to the target.
  - Receives `chunk` outputs (ordered `emit: true` user-facing content and private `application/vnd.zinc.accepted+json` durable-acceptance frames) and `end` completions.
  - Serves negative-ID capability `call` frames (`to: [parentCallId, capabilityName]`) back from the target after OPA policy checks.
- **External sync (`src/sync.ts`)**: Sole owner of the `sync(source, destination, cursor)` SQLite table (`node:sqlite`), advancing cursors only after durable acceptance (`application/vnd.zinc.accepted+json`) or clean completion.
- **Policy enforcement (`src/policy.ts`)**: Pluggable `Policy` interface with an OPA HTTP client (`OpaPolicy`) and a local fallback (`AllowAllPolicy` / `DenyByDefaultPolicy`).
- **Discord adapter (`src/discord.ts`, `src/format.ts`)**: Gateway v10 WebSocket consumer, code-fence-aware 2,000-character message splitter, attachment uploader, and ordered reply delivery.
- **Credentials (`src/credentials/mod.ts`)**: Reads connector configuration and credentials from environment variables.

## Quick Start

With `elu` on your `PATH` and `zinc/` alongside `agent-connector/` (Zinc fetches and builds `:sqlite` and `:pa` automatically from its `pkg.elu`):

```bash
export DISCORD_BOT_TOKEN="..."
export ZINC_DB_PATH="./zinc.db"
export AGC_SYNC_DB_PATH="./agc-sync.db"
export AGC_TARGET_CMD="elu run --db ./zinc.db"
export AGC_TARGET_CWD="../zinc"

cd agent-connector
deno task start
```

### Optional Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | (required for Discord) | Bot token for Discord Gateway & REST |
| `DISCORD_ALLOWED_CHANNELS` | `""` (all) | Comma-separated Discord channel IDs |
| `AGC_TARGET_CMD` | `elu run` (with `AGC_TARGET_CWD=../zinc`) | Space-separated target command |
| `AGC_SYNC_DB_PATH` | `./agc-sync.db` | SQLite database path for external sync cursors |
| `OPA_URL` | `""` (disabled) | OPA decision endpoint (e.g. `http://127.0.0.1:8181/v1/data/agc/allow`) |
| `AGC_DEFAULT_POLICY` | `allow` | Fallback when `OPA_URL` is unset (`allow` or `deny`) |
| `AGC_RESTART_DELAY_MS` | `2000` | Delay before restarting an exited target process |
