import { z } from "zod";
import { splitDiscordMessages } from "./format.ts";
import { DiagnosticSchema } from "../runtime/agent.ts";
import type { Delivery } from "./state.ts";

const Id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Frame = z.strictObject({
  root: Id,
  store: z.string().min(1),
  agent: z.string().min(1),
  request: z.string().min(1),
  inquiry: Id.nullable(),
  loop: Id.nullable(),
  reply: Id.nullable(),
  status: z.string(),
  persist: z.boolean(),
  sequence: Id,
  body: z.string(),
  language: z.enum(["clojure", "json", "text"]).nullable(),
  diagnostic: DiagnosticSchema.nullish(),
});

export function render(value: unknown): { frame: z.infer<typeof Frame>; messages: Delivery[] } {
  const frame = Frame.parse(value);
  if (!frame.body.trim()) return { frame, messages: [] };
  const footer = "-# " + [
    frame.inquiry !== null && `#${frame.inquiry}${frame.loop === null ? "" : ` (↻${frame.loop})`} →`,
    `#${frame.sequence}`,
    !["accepted", "done", "complete", "tools", "continue"].includes(frame.status) && `· ${frame.status}`,
    !frame.persist && "· temporary",
  ].filter(Boolean).join(" ");
  const body = frame.language === "json" ? JSON.stringify(JSON.parse(frame.body), null, 2) : frame.body;
  const key = `${frame.store}/${frame.sequence}/0`;
  const reply = frame.reply === null ? undefined : `${frame.store}/${frame.reply}/0`;
  if (frame.language === "json" && body.length > 2000 - footer.length - 1) {
    return {
      frame,
      messages: [{
        content: footer,
        key,
        reply,
        file: { name: `${frame.sequence}.json`, text: body },
      }],
    };
  }
  const parts = splitDiscordMessages(body, 2000 - footer.length - 1, frame.language ?? undefined);
  return {
    frame,
    messages: parts.map((part, index) => ({
      content: [part.content.trimEnd(), index === parts.length - 1 ? footer : ""].filter(Boolean).join("\n"),
      key: `${frame.store}/${frame.sequence}/${index}`,
      reply: index === 0 ? reply : undefined,
    })),
  };
}
