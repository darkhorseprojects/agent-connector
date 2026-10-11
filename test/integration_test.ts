import { Effect } from "effect";
import { call } from "@darkhorseprojects/portable-agents";
import * as Spawner from "@effect/platform-node/child-process";
import * as FileSystem from "@effect/platform-node/file-system";
import * as Path from "@effect/platform-node/path";
import { Layer } from "effect";
import { configureParameters, parseConfig } from "../src/config.ts";
import { DiscordRpcServer } from "../src/discord/rpc.ts";
import { DiscordRenderer } from "../src/discord/renderer.ts";
import { Store } from "../src/store.ts";
import { fromFileUrl, resolve } from "@std/path";

Deno.test("current PA SDK, Janet Discord, scoped RPC, rendering and authority lifetime", async () => {
  const root = fromFileUrl(new URL("..", import.meta.url));
  const directory = resolve(root, "dist", "test-" + crypto.randomUUID());
  const store = new Store(directory);
  const context = {
    application: "12345678901234567",
    policy: "zinc",
    member: "12345678901234568",
    channel: "12345678901234569",
    message: "12345678901234570",
  };
  store.admit({
    id: "rpc-test",
    context,
    input: "",
    overrides: {},
    source: { command: false, channel: context.channel, createThread: false, attachments: [] },
  }, "rpc-test");
  const rpc = new DiscordRpcServer(
    {
      get: () => Promise.resolve([]),
      post: () => Promise.resolve({ id: "12345678901234571" }),
      put: () => Promise.resolve(true),
      patch: () => Promise.resolve(true),
      delete: () => Promise.resolve(true),
    },
    8388608,
    store,
    2000,
  );
  try {
    const grant = rpc.grant({ policy: "zinc", memberId: context.member, channelId: context.channel }, "rpc-test");
    const layer = Layer.provideMerge(Spawner.layer, Layer.merge(FileSystem.layer, Path.layer));
    const output = await Effect.runPromise(
      call(
        {
          command: ["janet", resolve(root, "../portable-agents/src/main.janet")],
          program: {
            sourceDir: resolve(root, "packages/discord"),
            entryModule: "discord",
            dependencies: { library: resolve(root, "../zinc/jpm_tree/lib") },
          },
          limits: { frameBytes: 16777216, depth: 64, inFlight: 32, handles: 4096, admissionSeconds: 10 },
        },
        new TextEncoder().encode('{"type":"context"}'),
        new TextEncoder().encode(grant.config),
      ).pipe(Effect.provide(layer)),
    );
    if (JSON.parse(new TextDecoder().decode(output)).channelId !== context.channel) {
      throw new Error("context escaped grant");
    }
    const config = JSON.parse(grant.config);
    const unauthorized = await fetch(config.origin + "/v1/request", {
      method: "POST",
      headers: { authorization: "Bearer " + config.token },
      body: JSON.stringify({ type: "deleteMessage", message: "12345678901234572" }),
    });
    if (unauthorized.status !== 400) throw new Error("unowned message operation accepted");
    await unauthorized.body?.cancel();
    const messages: string[] = [];
    const renderer = new DiscordRenderer(
      {
        send: (message) => {
          messages.push(message.content);
          return Promise.resolve({ id: "12345678901234571" });
        },
      },
      32,
      true,
    );
    await renderer.event(
      JSON.stringify({
        type: "start",
        sequence: 1,
        event: 1,
        run: 1,
        branch: 1,
        root: true,
        persist: true,
        created_at: "now",
      }),
    );
    await renderer.event(
      JSON.stringify({
        type: "turn",
        sequence: 2,
        event: 2,
        run: 1,
        branch: 1,
        final: true,
        text: "42",
        reasoning: null,
        created_at: "now",
      }),
    );
    await renderer.result(
      JSON.stringify({
        text: "42",
        run: 1,
        branch: 1,
        start: 1,
        event: 2,
        parent: 0,
        memory_range: { start: 0, end: 0 },
        created_at: "now",
        tool_usage: 0,
        revision: "a".repeat(40),
        context_unit: "utf8-quarter-byte",
        usage: { reported_total: 0, budget_accounted: 0, unreported: 0 },
      }),
    );
    if (messages.length !== 2) throw new Error("terminal content duplicated");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const expired = await fetch(config.origin + "/v1/request", {
      method: "POST",
      headers: { authorization: "Bearer " + config.token },
      body: '{"type":"context"}',
    });
    if (expired.status !== 401) throw new Error("expired authority accepted");
    await expired.body?.cancel();
  } finally {
    await rpc.close();
    store.close();
  }
});

Deno.test("configuration v3 explicit imports, nested members and hyphenated options", () => {
  const config = parseConfig(
    JSON.stringify({
      version: 3,
      limits: { grant_lifetime_ms: 1000 },
      policies: {
        zinc: {
          source: "package",
          entry: "zinc",
          limits: { frameBytes: 16777216, depth: 64, inFlight: 32, handles: 4096, admissionSeconds: 10 },
          input: { text: "${prompt}" },
          options: ["config.context-units"],
          imports: { ledger: { policy: "zinc", members: ["receipt"], imports: ["ledger"], spawn: true } },
        },
      },
    }),
    "/srv",
  );
  configureParameters(config.policies.zinc, {
    input: "json",
    output: "json",
    durable: true,
    parameters: [{
      name: "context",
      path: "config.context-units",
      type: "integer",
      description: "Context units",
      minimum: 1,
      maximum: 8192,
    }],
  });
  if (!config.policies.zinc.durable || config.policies.zinc.parameters.length !== 1) {
    throw new Error("contract registration failed");
  }
});

Deno.test("complete Zinc example supports confined Janet auxiliary entries", async () => {
  const config = parseConfig(await Deno.readTextFile(new URL("../../zinc/ac.yaml", import.meta.url)), "/srv/agents");
  if (config.policies.worker.entryModule !== "src/worker.janet" || !config.policies.zinc.imports.ledger.spawn) {
    throw new Error("invalid integrated worker/ledger example");
  }
});
