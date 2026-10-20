import { z } from "zod";
import { splitDiscordMessages } from "./format.ts";
import type { Delivery } from "../store.ts";

const Coordinate = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Id = Coordinate.min(1);
const Frame = z.object({
  type: z.enum(["start", "display", "result"]),
  run: Id,
  branch: Id,
  execution: z.string(),
  persist: z.boolean(),
  author: z.string(),
  at: z.string(),
  sequence: Id,
  event: Id.nullable(),
  world: z.object({ ref: z.string().nullish(), revision: z.string().nullish() }),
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

export function render(value: unknown, terminal = false): { frame: z.infer<typeof Frame>; messages: Delivery[] } {
  const result = terminal ? Result.parse(value) : undefined;
  const frame = result ?? Frame.parse(value);
  if (!terminal && frame.type === "result") throw new Error("result requires terminal delivery");
  let body = frame.body ?? "";
  if (frame.language) {
    let length = 3;
    for (const [ticks] of body.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
    const fence = "`".repeat(length);
    body = `${fence}${frame.language}\n${body}\n${fence}`;
  }
  const parts = result
    ? [{
      key: "coordinates",
      text: result.persist
        ? `-# result #${result.event} · start #${result.start} · parent ${
          result.parent || "none"
        } · memory [${result.memory_range.start},${result.memory_range.end}]`
        : "-# temporary result · no durable history",
    }]
    : frame.type === "display" && body.trim()
    ? [{ key: "body", text: body }]
    : [];
  const footer = `-# ${frame.event === null ? `${frame.execution}:${frame.sequence}` : `#${frame.event}`} · author=${
    JSON.stringify(frame.author)
  } · ${frame.at} · self ${frame.branch}:${frame.execution.slice(0, 6)}${frame.persist ? "" : " · temporary"}${
    frame.world.ref ? ` · ${frame.world.ref}` : ""
  }${frame.world.revision ? ` @ ${frame.world.revision.slice(0, 7)}` : " · unsaved"}`;
  return {
    frame,
    messages: parts.flatMap(({ key, text }) =>
      splitDiscordMessages(text, 2000 - footer.length - 2).map((content, index) => ({
        content: `${content}\n\n${footer}`,
        key: `${frame.execution}:${frame.sequence}:${key}:${index}`,
        persistent: frame.persist,
      }))
    ),
  };
}
