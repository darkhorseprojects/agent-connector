# Agent Connector — configuration 3

Connector uses the current local Portable Agents Program/Import SDK and Effect/platform-node 4.0.2. It packages a native Janet Discord service and does not embed an agent runtime.

## Policies and grants

Policies require explicit PA limits, member/delegation lists and optional Spawn permission. Command arguments can expand authenticated request context for per-principal filesystem scopes; imported commands use their target policy's directory and name. No shell interpolation or generated launcher selection is involved.

Only whitelisted schema paths become Discord parameters. Zinc's configuration schema/defaults live in `zinc.md`. Input/configuration templates expand authorized identity and private service values; caller overrides do not expand as credential templates.

Bot and provider credentials stay in Connector-owned storage and scoped services. Grants have independently bounded lifetimes covering accepted work, not merely an observing Effect Scope. Shutdown and expiry can still leave effects uncertain.

## Zinc integration

Worlds are separately provisioned resident evaluators. Connector routes requests through an explicitly granted relay; it does not start a REPL, persist its heap, commit world files or activate revisions. Keep private controllers and service implementations outside writable worlds.

Committed events and immutable terminal results drive Discord rendering. Replay pages the complete event stream and advances Connector's own cursors. Connector has no response-summary stage. Delivery receipts reuse known effects and do not blindly repeat unknown remote outcomes.

Configuration version 2 and earlier PA protocols are unsupported. Preserve credentials and routes when replacing configuration, and use `agc check DIRECTORY` before `agc run DIRECTORY`. Private incident records may contain sensitive tool and conversation data.
