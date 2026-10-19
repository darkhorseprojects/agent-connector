import { dirname, fromFileUrl, join } from "@std/path";
import { createRequire } from "node:module";

const root = fromFileUrl(new URL("..", import.meta.url));
const output = join(root, "dist", Deno.build.os === "windows" ? "agc.exe" : "agc");
const effect = dirname(createRequire(import.meta.url).resolve("effect/package.json"));
const excluded = ["src", "ai-docs", "AGENTS.md", "CLAUDE.md"].map((path) => join(effect, path));
for await (const entry of Deno.readDir(join(effect, "dist"))) {
  if (entry.name.endsWith(".d.ts")) excluded.push(join(effect, "dist", entry.name));
}
if (Deno.args.length) throw new Error("usage: deno task compile");

await Deno.remove(join(root, "dist"), { recursive: true }).catch((error) => {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
});
await Deno.mkdir(join(root, "dist"), { recursive: true });
const status = await new Deno.Command(Deno.execPath(), {
  cwd: root,
  args: [
    "compile",
    "--no-check",
    "--exclude-unused-npm",
    ...excluded.flatMap((path) => ["--exclude", path]),
    "--frozen",
    "--allow-read",
    "--allow-write",
    "--allow-net",
    "--allow-run",
    "--allow-env",
    "--allow-ffi",
    "--allow-sys=uid,gid",
    "--include",
    "packages",
    "--output",
    output,
    "src/main.ts",
  ],
  stdin: "null",
  stdout: "inherit",
  stderr: "inherit",
}).spawn().status;
if (!status.success) throw new Error(`deno compile failed with status ${status.code}`);
for (
  const path of [
    "LICENSE",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "packaging/systemd/agc.service.example",
    "packaging/launchd/io.darkhorseprojects.agc.plist.example",
    "packaging/windows/install-agc-task.ps1",
    "packaging/windows/remove-agc-task.ps1",
  ]
) {
  const destination = join(root, "dist", path);
  await Deno.mkdir(dirname(destination), { recursive: true });
  await Deno.copyFile(join(root, path), destination);
}
