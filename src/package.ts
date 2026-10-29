import manifest from "../deno.json" with { type: "json" };

const directory = new URL(`../dist/lib/agc/${manifest.version}/`, import.meta.url);
await Deno.mkdir(directory, { recursive: true });
for (const name of ["capability", "discord", "agent"]) {
  await Deno.copyFile(new URL(`../packages/${name}.janet`, import.meta.url), new URL(`${name}.janet`, directory));
}
