# Release notes

`deno task install` builds and installs a standalone AGC executable through Deno with the existing dependency lock.
Native build artifacts are an alternative, not another installation step. Service packaging is removed; AGC does not
generate or manage OS services.

Agent directories own `ac.json` and deployment Rego. `connect` and `run` take a directory; public `invoke` and `check`
commands are removed. Agents own installation and initialization. OPA and credentials remain separate from agent state.

Child stderr is visible without debug mode. Authorized Discord requests receive terminal errors, slash-command failures
are logged, and debug details stay in logs. Typing follows the active invocation rather than queued requests.

PA framing, agent invocation, identities and persistence schemas are unchanged.
