import { z } from "zod";

const Text = z.string().refine((value) => value.isWellFormed(), "Invalid Unicode");
const Content = z.strictObject({
  type: z.enum(["response", "reasoning", "tool-call", "tool-result"]),
  format: z.enum(["markdown", "quote", "code", "json"]),
  text: Text,
  language: Text.regex(/^[a-z0-9_+-]{1,32}$/i).optional(),
});
const Base = { stream: Text.min(1), context: Text.min(1).nullish(), work: z.unknown() };
export const OutputEvent = z.strictObject({
  ...Base,
  kind: z.literal("message"),
  cursor: z.unknown(),
  state: z.unknown().optional(),
  output: Content.extend({
    id: Text.min(1),
    reply: Text.min(1).optional(),
    footer: Text.max(1000).regex(/^[^\r\n]*$/).optional(),
  }),
});
export const Notification = z.discriminatedUnion("kind", [
  OutputEvent,
  z.strictObject({ ...Base, kind: z.literal("delta"), item: Text.min(1), output: Content }),
  z.strictObject({ ...Base, kind: z.literal("busy"), value: z.boolean() }),
]);
export type OutputEvent = z.infer<typeof OutputEvent>;
