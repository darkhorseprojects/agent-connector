import { basename, join, relative } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { configureParameters, parseConfig } from "./config.ts";
import { runAgent } from "./agent.ts";

export async function configureInstance(config: ReturnType<typeof parseConfig>, signal?: AbortSignal) {
  const libraries = join(config.directory, ".agc", "libraries");
  await Deno.mkdir(libraries, { recursive: true, mode: 0o700 });
  for (const name of ["capability", "discord", "agent"]) {
    const output = join(libraries, `${name}.janet`);
    const source = await Deno.readTextFile(new URL(`../packages/${name}.janet`, import.meta.url));
    const staged = `${output}.${crypto.randomUUID()}`;
    await Deno.writeTextFile(staged, source);
    await Deno.rename(staged, output);
  }
  const agents: Record<string, import("./config.ts").Agent> = {};
  for (const [name, agent] of Object.entries(config.agents)) {
    agents[name] = configureParameters(agent, await runAgent({ agent, entry: "describe", input: "", signal }));
  }
  return { ...config, agents };
}

export async function createInstance(directory: string, from: string, owner?: string): Promise<string> {
  const temporary = owner !== undefined;
  const origin = await Deno.realPath(from);
  const source = await Deno.readTextFile(join(origin, "ac.yaml"));
  const config = parseConfig(source, origin);
  const entries = Object.entries(config.agents);
  if (entries.length !== 1) throw new Error("instance creation requires one named deployment");
  const [previous, deployment] = entries[0];
  const name = basename(directory);
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new Error("invalid instance name");
  await Deno.mkdir(directory, { mode: 0o700 });
  const path = await Deno.realPath(directory);
  try {
    const document = parseYaml(source) as Record<string, unknown>;
    const agent = (document.agents as Record<string, Record<string, unknown>>)[previous];
    document.owner = owner;
    document.agents = {
      [name]: {
        ...agent,
        directory: ".",
        source: relative(path, deployment.program.sourceDir),
        dependencies: Object.fromEntries(
          Object.entries(deployment.program.dependencies).map(([name, target]) => [name, relative(path, target)]),
        ),
        environment: deployment.environment,
        config: temporary ? { ...deployment.config, ephemeral: true } : deployment.config,
      },
    };
    document.routes = Object.fromEntries(
      Object.entries(config.routes).map((
        [kind, routes],
      ) => [kind, Object.fromEntries(Object.keys(routes).map((id) => [id, name]))]),
    );
    document.peers = temporary
      ? Object.fromEntries(
        Object.entries(config.peers).map((
          [name, peer],
        ) => [name, { ...peer, directory: relative(path, peer.directory) }]),
      )
      : {};
    await Deno.writeTextFile(join(path, "ac.yaml"), stringifyYaml(document), { createNew: true, mode: 0o600 });
    const target =
      (await configureInstance(parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path))).agents[name];
    if (!target.initialize) throw new Error("the application does not expose instance initialization");
    await runAgent({ agent: target, entry: target.initialize, input: "{}" });
    return path;
  } catch (error) {
    await Deno.remove(path, { recursive: true });
    throw error;
  }
}
