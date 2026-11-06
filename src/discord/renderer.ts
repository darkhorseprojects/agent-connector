import { z } from "zod";
import { deriveThreadTitle, splitDiscordMessages } from "./format.ts";
import { DiagnosticSchema } from "../agent.ts";

const Id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Frame = z.strictObject({
  kind: z.string(),
  script: Id.nullable(),
  root: Id,
  store: z.string().min(1),
  agent: z.string().min(1),
  request: z.string().min(1),
  call: z.string().min(1).nullable(),
  reply: Id.nullable(),
  parent: Id.nullable(),
  status: z.string(),
  world: z.string(),
  persist: z.boolean(),
  sequence: Id,
  body: z.string(),
  language: z.enum(["clojure", "json", "text"]).nullable(),
  diagnostic: DiagnosticSchema.nullish(),
});

export function render(value: unknown) {
  const frame = Frame.parse(value);
  if (!frame.body.trim() && frame.language === null) return { frame, messages: [] };
  const point = frame.kind === "model" ? Id.parse(frame.parent) : frame.sequence;
  const footer = "-# " + [
    `${frame.agent.split(/[\\/]/).at(-1)} · ${
      frame.script === null ? `inquiry ${frame.root}` : `script ${frame.script}`
    }`,
    `${frame.kind} ${frame.persist ? "#" : "local "}${point}`,
    frame.call && `call ${frame.call}`,
    frame.status !== "done" && frame.status !== "complete" && frame.status,
    deriveThreadTitle(frame.world, 48).replace(/[\\`*_~|[\]<>]/g, "\\$&"),
    !frame.persist && "temporary",
    frame.diagnostic && `incident ${frame.request}`,
  ].filter(Boolean).join(" · ");
  const body = frame.language === "json" ? JSON.stringify(JSON.parse(frame.body), null, 2) : frame.body;
  const parts = splitDiscordMessages(body, 2000 - footer.length - 1, frame.language ?? undefined);
  return {
    frame,
    messages: parts.map((part, index) => ({
      content: [part.content.trimEnd(), footer].filter(Boolean).join("\n"),
      key: `${frame.store}/${frame.sequence}/${index}`,
      presentation: {
        agent: frame.agent,
        request: frame.request,
        script: frame.script,
        call: frame.call,
        kind: frame.kind,
        event: point,
        sequence: index === parts.length - 1 ? frame.sequence : undefined,
      },
      persistent: frame.persist,
      reply: frame.reply ?? undefined,
    })),
  };
}
