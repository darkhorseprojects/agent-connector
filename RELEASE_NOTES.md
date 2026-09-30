# Agent Connector v0.2.0

Coordinated breaking update for Portable Agents SDK/protocol 2 and Zinc 0.2. These notes describe the source release;
publication is separate.

- Strict YAML 2 puts PA resource ceilings under policy `limits`.
- `options` authorizes typed controls from the package's named `describe` member. `/agent` uses one policy subcommand
  with string, integer, boolean, or numeric fields; free-form YAML overrides are removed.
- Policy `models` authorizes exact OpenRouter references. Trusted provider templates expand to scoped loopback grants.
  Overrides are merged afterward and are never template-expanded.
- Named `models` calls supply autocomplete catalogs. The proxy's bounded `/v1/models` response is filtered by the
  grant's allowlist.
- JSON events/results replace Zinc footer parsing. Rendering is root-branch/content-only and avoids repeating the final
  turn.
- PA terminal failures retain bounded messages/details in private incident records. `agc incident ID` reads retained
  records. Logs may contain sensitive agent data.
- The standalone binary permits `uid`/`gid` queries needed by its Node-compatible process/filesystem dependencies.
- Behavior-test fixtures/jobs are removed. CI retains formatting, builds, and artifact verification.

## Upgrade

Preserve route maps while migrating YAML. Rename `model_access` to `models`; replace `overrides` with typed `options`
and supply the package's JSON `input` template. Update agent config to the package's new contract. `agc check` checks
compilation and the JSON description, not model availability or inference. `agc run` refreshes Discord commands before
connecting.

Existing directory-scoped Discord and user-scoped OpenRouter credentials are reused. Connector does not bundle PA, Lua,
Zinc, a model server, or weights. Install an ABI-compatible Lua 5.5 shared library independently.

Publish PA binaries/SDK 0.2 first. Refresh Connector's registry lock with the published SDK, then perform the frozen
build and publish Connector. A local source build uses `deno task compile ../portable-agents/sdk/mod.ts` and does not
require SDK publication. Local validation does not establish execution on all six release targets.

For JSR CLI permissions and operational instructions, see README and the wiki. Verify published archives against
`SHA256SUMS`.
