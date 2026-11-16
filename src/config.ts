import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";

export const dataDirectory = join(
  Deno.build.os === "windows"
    ? Deno.env.get("LOCALAPPDATA")!
    : Deno.build.os === "darwin"
    ? join(homedir(), "Library", "Application Support")
    : Deno.env.get("XDG_DATA_HOME") ?? join(homedir(), ".local", "share"),
  "agc",
);
const Text = z.string().min(1).refine((value) => value.isWellFormed() && !value.includes("\0"));
const Positive = z.number().int().min(1).max(2147483647);
const Name = Text.regex(/^(?!__proto__$|prototype$|constructor$)[a-z][a-z0-9_-]{0,31}$/);
const Path = Text.refine(isAbsolute, "Runtime paths must be absolute");
export const Limits = z.strictObject({
  stop_ms: Positive,
  rpc_bytes: Positive.default(8388608),
  web_ms: Positive.default(150000),
  invocation_ms: z.number().int().min(0).max(2147483647).default(0),
  output_messages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});
export const PeerImport = z.strictObject({ policy: Name, documentation: Text });
const Settings = z.strictObject({
  handle: Text,
  disabled: z.boolean().optional(),
  janet: z.strictObject({
    module: Path,
    directory: Path,
    environment: z.record(Text, Text).optional(),
    transport: z.strictObject({ "frame-bytes": Positive, "admission-seconds": z.number().positive() }),
    imports: z.record(Name, z.union([z.boolean(), PeerImport])).superRefine((imports, context) => {
      for (const [name, value] of Object.entries(imports)) {
        if (["exa", "tinyfish", "discord"].includes(name) !== (typeof value === "boolean")) {
          context.addIssue({
            code: "custom",
            path: [name],
            message: "Built-ins are booleans; named imports select a policy",
          });
        }
        if (name === "output") {
          context.addIssue({ code: "custom", path: [name], message: "output is supplied by the caller" });
        }
      }
    }),
  }),
  limits: Limits,
  config: z.unknown(),
});
export const Decision = z.strictObject({
  policy: Name,
  revision: Text,
  route: z.enum(["channel", "member", "guild"]),
  settings: Settings,
});
export const Deployment = z.strictObject({
  opa: z.url(),
  revision: Text,
  commands: z.array(z.strictObject({
    name: Name,
    description: Text.max(100),
    options: z.array(
      z.object({
        type: z.union([z.literal(3), z.literal(4), z.literal(5)]),
        name: Name,
        description: Text.max(100),
      }).passthrough(),
    ).max(25).optional(),
  })).min(1).max(100),
  policies: z.record(Name, Settings),
  routes: z.strictObject({
    members: z.record(Text, Name),
    channels: z.record(Text, Name),
    guilds: z.record(Text, Name),
  }),
}).superRefine((deployment, context) => {
  if (new Set(Object.values(deployment.policies).map((settings) => settings.handle)).size !== 1) {
    context.addIssue({ code: "custom", path: ["policies"], message: "An agent directory must own one agent handle" });
  }
  for (const [kind, routes] of Object.entries(deployment.routes)) {
    for (const [id, policy] of Object.entries(routes)) {
      if (!Object.hasOwn(deployment.policies, policy)) {
        context.addIssue({ code: "custom", path: ["routes", kind, id], message: "Unknown policy" });
      }
    }
  }
});
export type Deployment = z.infer<typeof Deployment>;
export type Decision = z.infer<typeof Decision>;
export type Settings = z.infer<typeof Settings>;
export type Limits = z.infer<typeof Limits>;
export type Source = {
  platform: "discord" | "agent";
  connector: string | null;
  subject: { handle: string; roles: string[] };
  resource: {
    application: string | null;
    channel: string | null;
    parent: string | null;
    guild: string | null;
    conversation: string;
  };
  event: {
    id: string;
    dm: boolean;
    mentioned: boolean;
    command: { name: string; arguments: Readonly<Record<string, string | number | boolean>> } | null;
  };
  requested_policy: string | null;
};
