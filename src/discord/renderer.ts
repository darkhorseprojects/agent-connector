import { z } from "zod";
import { deriveThreadTitle, splitDiscordMessages } from "./format.ts";

const Id = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Frame = z.object({
  type: z.enum(["start", "display", "result"]),
  kind: z.string(),
  run: Id,
  branch: Id,
  caller: Id.nullable(),
  prompt: Id.nullable(),
  related: Id.nullable(),
  status: z.string(),
  execution: z.string(),
  persist: z.boolean(),
  sequence: Id,
  event: Id.nullable(),
  world: z.object({ name: z.string(), ref: z.string().nullish(), revision: z.string().nullish() }),
  root: z.boolean(),
  body: z.string().nullish(),
  language: z.string().regex(/^[a-z0-9_+-]+$/).nullish(),
});
const Result = Frame.extend({
  type: z.literal("result"),
  final: z.literal(true),
});

export function render(value: unknown, terminal = false) {
  const frame = terminal ? Result.parse(value) : Frame.parse(value);
  if (!terminal && frame.type === "result") throw new Error("result requires terminal delivery");
  if (frame.type !== "display" || !frame.body?.trim()) return { frame, messages: [] };
  const label = frame.persist ? `#${frame.event}` : `local ${frame.sequence}`;
  const ref = frame.world.ref?.replace(/^refs\/heads\//, "");
  const origin = [
    frame.world.name,
    ref && `${ref}${frame.world.revision ? `@${frame.world.revision.slice(0, 7)}` : ""}`,
  ]
    .filter(Boolean).map((part) => deriveThreadTitle(part!, 48).replace(/[\\`*_~|[\]<>]/g, "\\$&")).join(" · ");
  const action = frame.kind === "code-admission"
    ? `tool ${label}`
    : frame.kind === "tool-result" || frame.related !== null
    ? `result ${label}`
    : frame.kind === "summary"
    ? frame.body
    : `${frame.kind === "model-outcome" ? "model" : frame.kind} ${label}`;
  const footer = "-# " + [
    `self ${frame.branch}${frame.caller ? ` ← ${frame.caller}` : ""}`,
    action,
    frame.related && `→ ${frame.persist ? "#" : "local "}${frame.related}`,
    !["complete", "tools"].includes(frame.status) && frame.status,
    frame.prompt && `${frame.persist ? "prompt #" : "local prompt "}${frame.prompt}`,
    origin,
    !frame.persist && "temporary",
    (frame.kind === "error" || frame.status === "failed") && `incident ${frame.execution.split("/")[0]}`,
  ].filter(Boolean).join(" · ");
  const parts = frame.kind === "summary" ? [{ content: "" }] : splitDiscordMessages(
    frame.body,
    2000 - footer.length - ` · ${frame.body.length}/${frame.body.length}`.length - 2,
    frame.language ?? undefined,
  );
  return {
    frame,
    messages: parts.map((part, index) => ({
      content: [part.content, footer + (parts.length > 1 ? ` · ${index + 1}/${parts.length}` : "")]
        .filter(Boolean).join("\n\n"),
      key: `${frame.execution}:${frame.sequence}:body:${index}`,
      persistent: frame.persist,
    })),
  };
}
