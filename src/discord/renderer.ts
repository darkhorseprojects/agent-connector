import { z } from "zod";
import { deriveThreadTitle, splitDiscordMessages } from "./format.ts";
import type { Delivery } from "../store.ts";

const Coordinate = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Id = Coordinate.min(1);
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
  author: z.string(),
  at: z.string(),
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
  start: Id.nullable(),
  parent: Coordinate,
  memory_range: z.object({ start: Coordinate, end: Coordinate }),
});

export function render(
  value: unknown,
  terminal = false,
  introduced = false,
): { frame: z.infer<typeof Frame>; messages: Delivery[] } {
  const frame = terminal ? Result.parse(value) : Frame.parse(value);
  if (!terminal && frame.type === "result") throw new Error("result requires terminal delivery");
  if (frame.type !== "display" || !frame.body?.trim()) return { frame, messages: [] };
  const label = frame.persist ? `#${frame.event}` : `temporary ${frame.sequence}`;
  const ref = frame.world.ref?.replace(/^refs\/heads\//, "");
  const origin = [
    frame.world.name,
    ref && `${ref}${frame.world.revision ? `@${frame.world.revision.slice(0, 7)}` : ""}`,
  ]
    .filter(Boolean).map((part) => deriveThreadTitle(part!, 48).replace(/[\\`*_~|[\]<>]/g, "\\$&")).join(" · ");
  const tool = frame.kind === "code-admission"
    ? `tool ${label}`
    : frame.kind === "tool-result" || frame.related !== null
    ? `result ${label}${frame.related ? ` → tool ${frame.persist ? "#" : "temporary "}${frame.related}` : ""}`
    : "";
  const introduction = `**self ${frame.branch}${frame.caller ? ` ← ${frame.caller}` : ""}** · ${origin}${
    frame.persist ? "" : " · temporary"
  }`;
  const action = tool ? `**self ${frame.branch} · ${tool}${frame.status === "failed" ? " failed" : ""}**` : "";
  const heading = [
    !introduced ? introduction : "",
    tool && `**${introduced ? `self ${frame.branch} · ` : ""}${tool}${frame.status === "failed" ? " failed" : ""}**`,
  ].filter(Boolean).join("\n\n");
  const footer = !tool || frame.status !== "complete"
    ? "-# " + [
      `self ${frame.branch}`,
      frame.kind === "response" && ["complete", "tools"].includes(frame.status) ? "" : frame.status,
      `event ${label}`,
      frame.prompt && `${frame.persist ? "prompt #" : "local prompt "}${frame.prompt}`,
      frame.kind === "error" && `incident ${frame.execution.split("/")[0]}`,
    ].filter(Boolean).join(" · ")
    : "";
  const parts = splitDiscordMessages(
    frame.body,
    2000 - introduction.length - action.length - footer.length - 6,
    frame.language ?? undefined,
  );
  return {
    frame,
    messages: parts.map((part, index) => ({
      ...part,
      content: `${index === 0 && heading ? `${heading}\n\n` : ""}${part.content}${
        index === parts.length - 1 && footer ? `\n\n${footer}` : ""
      }`,
      key: `${frame.execution}:${frame.sequence}:body:${index}`,
      execution: frame.execution,
      persistent: frame.persist,
    })),
  };
}
