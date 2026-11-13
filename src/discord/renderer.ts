import { z } from "zod";
import { splitDiscordMessages } from "./format.ts";
import type { Delivery } from "./state.ts";

const Output = z.strictObject({
  stream: z.string().min(1),
  cursor: z.string().min(1),
  context: z.string().nullish(),
  work: z.unknown(),
  state: z.unknown().optional(),
  retain: z.boolean(),
  output: z.strictObject({
    id: z.string().min(1),
    reply: z.string().optional(),
    text: z.string(),
    language: z.string().nullish(),
    footer: z.string().optional(),
  }),
});
export function render(value: unknown) {
  const event = Output.parse(value);
  const { id, reply, text, language, footer = "" } = event.output;
  const suffix = footer ? `-# ${footer.slice(0, 1000)}` : "";
  const body = language === "json" ? JSON.stringify(JSON.parse(text), null, 2) : text;
  let messages: Delivery[] = [];
  if (body.trim()) {
    messages = language === "json" && body.length > 2000 - suffix.length - 1
      ? [{
        key: `${id}/0`,
        reply: reply ? `${reply}/0` : undefined,
        content: suffix,
        file: { name: "output.json", text: body },
      }]
      : splitDiscordMessages(body, 2000 - suffix.length - 1, language ?? undefined).map((part, index, parts) => ({
        key: `${id}/${index}`,
        reply: index === 0 && reply ? `${reply}/0` : undefined,
        content: [part.content.trimEnd(), index === parts.length - 1 ? suffix : ""].filter(Boolean).join("\n"),
      }));
  }
  return { event, messages };
}
