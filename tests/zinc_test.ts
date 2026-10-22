import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "@darkhorseprojects/portable-agents";
import { runAgent } from "../src/agent.ts";
import { configureParameters, parseConfig } from "../src/config.ts";
import { render } from "../src/discord/renderer.ts";
import { Store } from "../src/store.ts";

Deno.test("compiled Connector and PA execute fresh Zinc with matching libraries", async () => {
  const source = Deno.env.get("ZINC_SOURCE");
  const executable = Deno.env.get("AGC_EXECUTABLE");
  const library = Deno.env.get("JANET_PATH");
  assert(source && executable && library, "ZINC_SOURCE, AGC_EXECUTABLE and JANET_PATH are required");
  const directory = await Deno.makeTempDir({ dir: ".", prefix: ".verify-" });
  const location = await Deno.realPath(directory);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) =>
      Response.json(
        request.method === "GET"
          ? {
            data: [{
              id: "mock",
              context_length: 65536,
              top_provider: { context_length: 65536 },
              supported_parameters: [],
              architecture: { input_modalities: ["text"] },
            }],
          }
          : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Connector Zinc answer" } }] },
      ),
  );
  let store: Store | undefined;
  try {
    await Deno.writeTextFile(join(location, "world.janet"), "");
    const limits = {
      pending_requests: 32,
      lifetime_ms: 60000,
      stop_ms: 5000,
      rpc_bytes: 8388608,
      output_messages: 32,
      grant_lifetime_ms: 60000,
    };
    const configSource = JSON.stringify({
      version: 1,
      limits,
      agents: {
        zinc: {
          program: { sourceDir: source, entryModule: "zinc.md", entry: "self", dependencies: { library } },
          environment: { JANET_PATH: library },
          limits: { frameBytes: 16777216, admissionSeconds: 10 },
          discord: true,
          options: ["config.chat", "input.persist"],
          config: {
            source: "connector-integration",
            world: "connector-integration",
            store: join(location, "history.db"),
            file: join(location, "world.janet"),
            repl: true,
            search: false,
            chat: "openrouter:mock",
            providers: { openrouter: { url: `http://127.0.0.1:${server.addr.port}` } },
            capabilities: { "memory/expand": {} },
          },
          user: { members: ["222222222222222222"], config: { inference: false, capabilities: { save: {} } } },
        },
      },
      policies: { members: { "222222222222222222": "zinc" } },
    });
    await Deno.writeTextFile(join(location, "ac.yaml"), configSource);
    const checked = await new Deno.Command(executable, { args: ["check", location] }).output();
    assert.equal(checked.code, 0, new TextDecoder().decode(checked.stderr));
    for (const name of ["discord", "model", "process"]) {
      assert((await Deno.readTextFile(join(location, ".agc", "libraries", `${name}.janet`))).length > 0);
    }
    const config = parseConfig(configSource, location);
    const deployment = config.agents.zinc;
    const agent = configureParameters(
      deployment,
      await runAgent({ agent: deployment, entry: "describe", input: "" }),
    );
    store = new Store(config);
    const context = {
      application: "111111111111111111",
      policy: "zinc",
      member: "222222222222222222",
      channel: "333333333333333333",
      message: "444444444444444444",
    };
    const input = JSON.stringify({
      text: "integration inquiry",
      request: "integration",
      author: context.member,
      at: "2026-01-01T00:00:00.000Z",
    });
    const id = store.admit({
      id: "integration",
      deployment: agent.deployment,
      grantExpiresAt: Date.now() + limits.grant_lifetime_ms,
      context,
      input,
      persistent: true,
      overrides: {},
      source: { command: false, view: "agent", replace: true, createThread: false },
    }, "integration");
    const service = store.grant(id);
    const messages: string[] = [];
    store.event(id, "invocation_attempted");
    const result = await runAgent({
      agent,
      context,
      input,
      service,
      observe(event) {
        if (event.type === "emit" || event.type === "result") {
          const rendered = render(event.value, event.type === "result");
          messages.push(...rendered.messages.map((message) => message.content));
          if (rendered.frame.type === "start") {
            store!.event(id, "application_accepted", { run: rendered.frame.run, branch: rendered.frame.branch });
          }
        }
        return Promise.resolve();
      },
    });
    assert.equal((result as { text: string }).text, "Connector Zinc answer");
    assert(messages.some((message) => message.includes("Connector Zinc answer")));
    assert.deepEqual(await runAgent({ agent, context, input, service }), result);
    store.event(id, "delivered");
    assert.equal(store.open().length, 0);
    const temporary = await runAgent({
      agent,
      context,
      view: "user",
      input: JSON.stringify({
        code: '"PRIVATE_CONNECTOR_TEST"',
        request: "temporary",
        persist: false,
        author: context.member,
        at: "2026-01-01T00:00:00.000Z",
      }),
    });
    assert.equal((temporary as { text: string }).text, "PRIVATE_CONNECTOR_TEST");
    const db = new DatabaseSync(join(location, "history.db"), { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 1);
      assert(!JSON.stringify(db.prepare("SELECT * FROM events").all()).includes("PRIVATE_CONNECTOR_TEST"));
    } finally {
      db.close();
    }
    await Deno.writeTextFile(
      join(location, "proxy.janet"),
      `(module/add-syspath (dyn :library))
(import spork/json :as json)
(import ./.agc/libraries/process :as proxy)
(defn probe [input config]
  (with-dyns [:capability/config (json/decode config true true)] (proxy/spawn {}))
  "")`,
    );
    await assert.rejects(async () => {
      for await (
        const event of spawn(
          {
            program: { sourceDir: location, entryModule: "proxy.janet", entry: "probe", dependencies: { library } },
            limits: agent.limits,
          },
          new Uint8Array(),
          new TextEncoder().encode(JSON.stringify({
            command: [executable, "capability", location, "model"],
            scope: "invalid",
            maximumBytes: 8192,
            timeoutMs: 5000,
          })),
        )
      ) {
        assert.notEqual(event.type, "result");
      }
    }, /scope expired or revoked/);
  } finally {
    store?.close();
    await server.shutdown();
    await Deno.remove(directory, { recursive: true });
  }
});
