import manifest from "../deno.json" with { type: "json" };

const directory = new URL(`../dist/lib/agc/${manifest.version}/`, import.meta.url);
await Deno.mkdir(directory, { recursive: true });
for await (const entry of Deno.readDir(directory)) {
  await Deno.remove(new URL(entry.name, directory), { recursive: true });
}
await Deno.copyFile(new URL("../packages/discord.janet", import.meta.url), new URL("discord.janet", directory));
