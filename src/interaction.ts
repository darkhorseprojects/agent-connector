import { z } from "zod";

const Text = z.string().refine((value) => value.isWellFormed(), "Invalid Unicode");
const Identity = { id: Text.min(1), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) };
const Content = z.strictObject({
  ...Identity,
  type: z.enum(["response", "reasoning", "tool-call", "tool-result"]),
  format: z.enum(["markdown", "quote", "code", "json"]),
  text: Text,
  done: z.boolean(),
  language: Text.regex(/^[a-z0-9_+-]{1,32}$/i).optional(),
  reply: Text.min(1).optional(),
});
export const OutputEvent = z.strictObject({
  stream: Text.min(1),
  cursor: Text.min(1),
  context: Text.min(1).nullish(),
  work: z.unknown(),
  state: z.unknown().optional(),
  retain: z.boolean(),
  output: z.union([
    Content,
    z.strictObject({ ...Identity, type: z.literal("metadata"), text: Text.max(1000).regex(/^[^\r\n]*$/) }),
  ]),
});
export type OutputEvent = z.infer<typeof OutputEvent>;
export type PendingOutput = z.infer<typeof Content> & {
  context: string;
  work: unknown;
  retain: boolean;
  footer: string;
  next: number;
  bytes: number;
};
