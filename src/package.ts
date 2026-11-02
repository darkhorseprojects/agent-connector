import manifest from "../deno.json" with { type: "json" };

const directory = new URL(`../dist/lib/agc/${manifest.version}/`, import.meta.url);
await Deno.mkdir(directory, { recursive: true });
for await (const entry of Deno.readDir(directory)) {
  await Deno.remove(new URL(entry.name, directory), { recursive: true });
}
for (const name of ["discord", "exa", "tinyfish"]) {
  await Deno.copyFile(new URL(`../packages/${name}.janet`, import.meta.url), new URL(`${name}.janet`, directory));
}
