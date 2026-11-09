import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { configureParameters, parseConfig } from "./config.ts";
import { runAgent } from "./agent.ts";

export async function configureInstance(config: ReturnType<typeof parseConfig>, signal?: AbortSignal) {
  const agents: Record<string, import("./config.ts").Agent> = {};
  for (const [name, agent] of Object.entries(config.agents)) {
    agents[name] = configureParameters(agent, await runAgent({ agent, entry: "describe", signal }).result);
    if (agent.user) {
      await runAgent({ agent: { ...agent, config: agent.user.config }, entry: "describe", signal }).result;
    }
  }
  return { ...config, agents };
}

export async function createInstance(name: string, from: string) {
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new Error("invalid instance name");
  const origin = await Deno.realPath(from);
  const source = await Deno.readTextFile(join(origin, "ac.yaml"));
  const config = parseConfig(source, origin);
  const entries = Object.entries(config.agents);
  if (entries.length !== 1) throw new Error("instance creation requires one named deployment");
  const [previous] = entries[0];
  const local = Deno.env.get("LOCALAPPDATA");
  if (Deno.build.os === "windows" && !local) throw new Error("LOCALAPPDATA is required");
  const root = Deno.build.os === "windows" ? join(local!, "agents") : join(homedir(), ".agents");
  await Deno.mkdir(root, { recursive: true, mode: 0o700 });
  const directory = join(await Deno.realPath(root), name);
  const added = await new Deno.Command("git", {
    args: ["-C", origin, "worktree", "add", "--detach", directory, "HEAD"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!added.success) throw new Error(new TextDecoder().decode(added.stderr));
  if (Deno.build.os !== "windows") await Deno.chmod(directory, 0o700);
  const document = parseYaml(source) as Record<string, unknown>;
  const agent = (document.agents as Record<string, Record<string, unknown>>)[previous];
  document.agents = { [name]: { ...agent, directory: "." } };
  document.routes = Object.fromEntries(
    Object.entries(config.routes).map((
      [kind, routes],
    ) => [kind, Object.fromEntries(Object.keys(routes).map((id) => [id, name]))]),
  );
  document.peers = {};
  try {
    await Deno.writeTextFile(join(directory, "ac.yaml"), stringifyYaml(document), { createNew: true, mode: 0o600 });
  } catch (error) {
    throw new Error(`Configuration failed; inspect preserved worktree ${directory}`, { cause: error });
  }
  return { directory };
}
