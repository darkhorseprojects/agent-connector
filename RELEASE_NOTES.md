# Unreleased — configuration 3

- Current local PA Program/Import SDK and Effect/platform-node 4.0.2.
- Native Janet Discord package; no bundled Lua JSON implementation.
- Explicit boundary/member/delegation limits and independent bounded service-grant lifetimes.
- Strict committed Zinc rendering, complete paginated replay and no Connector summary stage.
- End-to-end authenticated RPC/rendering/expiry regression probes.

The notes below are historical; their Lua/protocol requirements do not apply to this stack.

# Agent Connector v0.2.0

## Requirements

Install a protocol-2 `agent`, the matching Lua 5.5 shared library, and your agent package separately. For source builds,
use PA SDK 0.2. Connector configuration uses YAML version 2.

## Migrate configuration

Stop Connector and back up `ac.yaml`. Preserve member/channel/guild routes and migrate these settings:

| Old setting                      | Current setting                                      |
| -------------------------------- | ---------------------------------------------------- |
| PA ceilings directly on a policy | Policy `limits.memory_bytes` / `limits.instructions` |
| `model_access`                   | Policy `models`                                      |
| Free-form `overrides`            | Allowed schema paths in `options`                    |

JSON policies need an `input` template and a package providing the named `describe` member. For Zinc, rename
`config.model` to `config.chat`; use paths such as `config.run.tokens` and `input.parent` instead of option aliases. For
current Zinc, replace boolean `thinking` with an explicit effort (`medium` or `none`) and use token value `0` for
automatic budgets. Package-defined string choices now become Discord choices. Hosted chat uses capacity discovered
through its scoped catalog instead of a fixed 8,192-token maximum; image models may omit tools. Model permissions and
byte bounds remain unchanged.

`models` authorizes remote references, while `config.chat`/`config.rerank` select them. See
[Configuration](https://github.com/darkhorseprojects/agent-connector/wiki/Configuration) for a complete policy.

Existing directory-scoped Discord and user-scoped OpenRouter credentials can be reused. Caller override strings are not
expanded as credential templates.

After migrating:

```sh
agc check /path/to/agent-directory
agc run /path/to/agent-directory
```

`check` validates packages and descriptions without inference or Discord registration. `run` refreshes commands and
starts the gateway. Verify model providers separately.

## Output and failures

Zinc delivers completed root turns with quoted reasoning, Lua tool calls, and text tool results. JSON packages must emit
branch-tagged events and return the terminal result contract described in
[Routing and requests](https://github.com/darkhorseprojects/agent-connector/wiki/Routing-and-Requests).

Public failures carry incident IDs. Use `agc incident ID` to inspect retained private messages and details; logs can
contain sensitive agent/tool data.
