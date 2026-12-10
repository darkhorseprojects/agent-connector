# Agent Connector (`agc`)

Host-side Discord Gateway & capability connector for any Portable Agents (PA) child process. `agc` owns routing, sync cursors, policy enforcement, Discord I/O, and capability execution (`route -> sync -> invoke -> perform`); it knows only PA.

## Install

Install `agc` natively as a single executable with Deno:

```bash
git clone https://github.com/darkhorseprojects/agent-connector.git
cd agent-connector
deno task install
```

## Quick Start

Connect a Discord bot (validates the token, stores it in `<os-data-dir>/agc/credentials.json`, and prints the invite URL):

```bash
agc connect
```

Run a single PA agent directly (for example an agent installed in `~/.agents/my-agent`):

```bash
agc run --id my-agent --cwd ~/.agents/my-agent -- elu run
```

Or configure multiple targets, routes, and OPA policy in `<os-data-dir>/agc/config.json` and run:

```bash
agc run
```

```json
{
  "opa_url": "http://127.0.0.1:8181",
  "default_target": "my-agent",
  "targets": {
    "my-agent": {
      "command": ["elu", "run"],
      "cwd": "/home/user/.agents/my-agent",
      "stop_ms": 5000
    }
  },
  "routes": {
    "channels": {},
    "guilds": {},
    "members": {}
  }
}
```

## Sync & Data Directory

`agc` stores its SQLite sync cursor database (`sync.db`), `config.json`, and `credentials.json` in the OS-native application data directory:

- **Linux**: `${XDG_DATA_HOME:-~/.local/share}/agc/`
- **macOS**: `~/Library/Application Support/agc/`
- **Windows**: `%LOCALAPPDATA%\agc\`

Override with `AGC_DATA_DIR` (or `AGC_SYNC_DB_PATH` for the sync DB alone).

## Capabilities

Offered to child processes over PA reverse-calls (`to: [parentId, name]`):

- `time/now`, `http/fetch`
- `discord/send`, `discord/react`, `discord/history`, `discord/thread`
- `peer:<targetId>` (cross-agent PA calls when multiple targets are configured)
