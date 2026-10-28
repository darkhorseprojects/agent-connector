import { basename, join, relative } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { configureParameters, parseConfig } from "./config.ts";
import { materializeLibraries, runAgent } from "./agent.ts";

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
    await materializeLibraries(path);
    const target = parseConfig(await Deno.readTextFile(join(path, "ac.yaml")), path).agents[name];
    const discovered = configureParameters(target, await runAgent({ agent: target, entry: "describe", input: "" }));
    if (!discovered.initialize) throw new Error("the application does not expose instance initialization");
    await runAgent({ agent: discovered, entry: discovered.initialize, input: "{}" });
    return path;
  } catch (error) {
    await Deno.remove(path, { recursive: true });
    throw error;
  }
}
