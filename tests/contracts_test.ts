import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Effect, Stream } from "effect";
import { spawn } from "@darkhorseprojects/portable-agents";
import { configureParameters, invocationConfig, parseConfig } from "../src/config.ts";
import { discord, type DiscordRest } from "../src/discord/capability.ts";
import { Store } from "../src/store.ts";

Deno.test("queue, catch-up, frozen authority and scoped Discord", async () => {
  const directory = ".contract-check";
  Deno.mkdirSync(directory);
  const store = new Store(directory);
  const context = {
    application: "111111111111111111",
    policy: "fixture",
    member: "222222222222222222",
    channel: "333333333333333333",
    message: "444444444444444444",
  };
  const source = {
    command: false,
    kind: "text" as const,
    preferences: {},
    channel: context.channel,
    createThread: false,
    attachments: [],
  };
  try {
    store.catchUp(context, "historical Janet ```janet (danger) ```", "old", 2);
    assert.equal(store.open().length, 0);
    const first = store.admit({
      id: "first",
      deployment: "deployment",
      grantExpiresAt: Date.now() + 5000,
      context: { ...context, message: "444444444444444445" },
      input: "inquiry",
      overrides: {},
      source,
    }, "first");
    assert.deepEqual(first.source.history, ["historical Janet ```janet (danger) ```"]);
    store.event(first.id, "failure");
    const second = store.admit({
      ...first,
      id: "second",
      context: { ...context, message: "444444444444444446" },
      source,
    }, "second");
    assert.equal(second.source.history, undefined);
    assert.deepEqual(store.open().map((item) => item.id), ["second"]);
    store.catchUp(second.context, "already queued", "second", 2);
    const authority = {
      request: second.id,
      context: {
        application: context.application,
        policy: context.policy,
        memberId: context.member,
        channelId: context.channel,
        messageId: context.message,
        messageChannelId: context.channel,
      },
      models: [],
      expires: Date.now() + 5000,
      maximumBytes: 4096,
      deployment: "deployment",
    };
    const scope = store.grant(authority);
    assert.equal(store.grant({ ...authority, expires: authority.expires + 10000 }), scope);
    assert.equal(store.authority(scope).expires, authority.expires);
    const sent: string[] = [];
    const rest = {
      post: (path: string) => {
        sent.push(path);
        return Promise.resolve({ id: "555555555555555555" });
      },
      patch: (path: string) => {
        sent.push(path);
        return Promise.resolve(true);
      },
    } as unknown as DiscordRest;
    const signal = new AbortController().signal;
    await discord(rest, store.authority(scope), { type: "createMessage", content: "hello" }, store, signal);
    await discord(
      rest,
      store.authority(scope),
      { type: "editMessage", message: "555555555555555555", content: "edited" },
      store,
      signal,
    );
    await assert.rejects(
      discord(rest, store.authority(scope), { type: "deleteMessage", message: "666666666666666666" }, store, signal),
    );
    assert.equal(sent.length, 2);
    store.event(second.id, "abort_requested");
    assert.throws(() => store.authority(scope), /revoked/);
    console.log("failure lane retired; catch-up never admitted; scope lifetime frozen; ownership enforced");
  } finally {
    store.close();
    Deno.removeSync(directory, { recursive: true });
  }
});

Deno.test("ordinary capability descriptors and independent human profile", () => {
  const agent = parseConfig(
    JSON.stringify({
      version: 1,
      limits: { stop_ms: 100, grant_lifetime_ms: 5000 },
      agents: {
        fixture: {
          program: { sourceDir: ".", entryModule: "fixture.janet", entry: "self" },
          limits: { frameBytes: 1048576, depth: 32, admissionSeconds: 3 },
          input: { text: "${prompt}" },
          capabilities: { example: { module: "example.janet", config: { principal: "${member}" } } },
          config: { inference: true, commit: false },
          user: { members: ["222222222222222222"], config: { inference: false, commit: true } },
        },
      },
      policies: {},
    }),
    Deno.cwd(),
  ).agents.fixture;
  configureParameters(agent, {
    input: "json",
    output: "json",
    durable: true,
    schema: {
      config: {
        inference: { type: "boolean" },
        capabilities: { type: "dictionary", provided: true },
        agent: { type: "dictionary", profile: true },
      },
      input: {},
    },
    parameters: [],
  });
  const config = JSON.parse(new TextDecoder().decode(invocationConfig(
    agent,
    {
      application: "111111111111111111",
      policy: "fixture",
      member: "222222222222222222",
      channel: "333333333333333333",
      message: "444444444444444444",
    },
    {},
    { capabilities: {} },
    "user",
  )));
  assert.equal(config.commit, true);
  assert.equal(config.inference, false);
  assert.equal(config.agent.commit, false);
  assert.equal(config.agent.inference, true);
  assert.equal(config.capabilities.example.config.principal, "222222222222222222");
  assert.equal(config.capabilities.example.program, undefined);
});

Deno.test("SDK terminal bytes through the compiled PA executable", async () => {
  const root = new URL("../../portable-agents/", import.meta.url);
  const directory = fileURLToPath(root);
  const output = await Effect.runPromise(Stream.runCollect(spawn(
    {
      program: { sourceDir: directory, entryModule: "tests/fixture.janet", entry: "echo" },
      limits: { frameBytes: 1048576, depth: 32, admissionSeconds: 3 },
      command: [directory + "dist/" + (Deno.build.os === "windows" ? "agent.exe" : "agent")],
      environment: { JANET_PATH: Deno.cwd() + "/.." },
    },
    new Uint8Array([0, 255, 42]),
    new Uint8Array(),
  )));
  assert.equal(output[0].type, "emit");
  const result = output.at(-1)!;
  assert.equal(result.type, "result");
  if (result.type === "result") assert.deepEqual(result.output, new Uint8Array([0, 255, 42]));
});
