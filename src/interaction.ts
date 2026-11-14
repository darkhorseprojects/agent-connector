import { z } from "zod";

const Text = z.string().refine((value) => value.isWellFormed(), "Invalid Unicode");
export const OutputEvent = z.strictObject({
  stream: Text.min(1),
  cursor: z.unknown(),
  context: Text.min(1).nullish(),
  work: z.unknown(),
  state: z.unknown().optional(),
  output: z.strictObject({
    id: Text.min(1),
    type: z.enum(["response", "reasoning", "tool-call", "tool-result"]),
    format: z.enum(["markdown", "quote", "code", "json"]),
    text: Text,
    language: Text.regex(/^[a-z0-9_+-]{1,32}$/i).optional(),
    reply: Text.min(1).optional(),
    footer: Text.max(1000).regex(/^[^\r\n]*$/).optional(),
  }),
});
export type OutputEvent = z.infer<typeof OutputEvent>;
