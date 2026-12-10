# Agent Connector (`agent-connector`)

TypeScript (Deno) host process connecting external platforms (Discord Gateway + REST) to any Portable Agents (`pa`) target such as `zinc`.

## Responsibilities

- **Process supervision (`src/host.ts`)**: Spawns and supervises the target process (e.g. `elu --ext ../elu-sqlite/zig-out/lib/libelu_sqlite.so src/main.elu ...`) over stdio NDJSON using `@portable-agents/sdk`.
- **Bidirectional PA bridge (`src/host.ts`, `src/capabilities.ts`)**:
  - Sends positive-ID root `call` frames with scoped `imports` declarations and `chunk` media items to the target.
  - Receives `chunk` outputs (ordered `emit: true` user-facing content and private `application/vnd.zinc.accepted+json` durable-acceptance frames) and `end` completions.
  - Serves negative-ID capability `call` frames (`to: [parentCallId, capabilityName]`) back from the target after OPA policy checks.
- **External sync (`src/sync.ts`)**: Sole owner of the `sync(source, destination, cursor)` SQLite table (`node:sqlite`), advancing cursors only after durable acceptance (`application/vnd.zinc.accepted+json`) or clean completion.
- **Policy enforcement (`src/policy.ts`)**: Pluggable `Policy` interface with an OPA HTTP client (`OpaPolicy`) and a local fallback (`AllowAllPolicy` / `DenyByDefaultPolicy`).
- **Discord adapter (`src/discord.ts`, `src/format.ts`)**: Gateway v10 WebSocket consumer, code-fence-aware 2,000-character message splitter, attachment uploader, and ordered reply delivery.
- **Credentials (`src/credentials/mod.ts`)**: Reads connector configuration and credentials from environment variables.

## Directory Layout

For the Zinc target, put these repositories alongside `agent-connector/` and use `git checkout --detach <commit>` in each dependency:

| Repository | Commit |
| --- | --- |
| [elu](https://github.com/darkhorseprojects/elu) | `6604461fd6e7021e3434135ac6cea89c469ae127` |
| [elu-sqlite](https://github.com/darkhorseprojects/elu-sqlite) | `0b2e54e784f9c78e701cc9d370dabdd15a01f1d9` |
| [portable-agents](https://github.com/darkhorseprojects/portable-agents) | `7ba9b4ca978bac75bd43bb363739991e9f643a55` |
| [zinc](https://github.com/darkhorseprojects/zinc) | `1d8452c19f7d1a3f83b16be5da85b1e25b6c1263` |

Build Elu and the SQLite extension using their READMEs. The connector fetches the TypeScript SDK at the commit pinned in `deno.json`; the local `portable-agents/` checkout supplies Zinc's `pa.elu`.

## Quick Start

```bash
export DISCORD_BOT_TOKEN="..."
export ZINC_DB_PATH="./zinc.db"
export AGC_SYNC_DB_PATH="./agc-sync.db"
export AGC_TARGET_CMD="../elu/zig-out/bin/elu --ext ../elu-sqlite/zig-out/lib/libelu_sqlite.so src/main.elu --db ./zinc.db"
export AGC_TARGET_CWD="../zinc"

cd agent-connector
deno task start
```

### Optional Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | (required for Discord) | Bot token for Discord Gateway & REST |
| `DISCORD_ALLOWED_CHANNELS` | `""` (all) | Comma-separated Discord channel IDs |
| `AGC_TARGET_CMD` | `elu --ext ../elu-sqlite/zig-out/lib/libelu_sqlite.so src/main.elu` (with `AGC_TARGET_CWD=../zinc`) | Space-separated target command |
| `AGC_SYNC_DB_PATH` | `./agc-sync.db` | SQLite database path for external sync cursors |
| `OPA_URL` | `""` (disabled) | OPA decision endpoint (e.g. `http://127.0.0.1:8181/v1/data/agc/allow`) |
| `AGC_DEFAULT_POLICY` | `allow` | Fallback when `OPA_URL` is unset (`allow` or `deny`) |
| `AGC_RESTART_DELAY_MS` | `2000` | Delay before restarting an exited target process |
