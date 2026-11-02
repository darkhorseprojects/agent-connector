import { z } from "zod";
import { deriveThreadTitle, splitDiscordMessages } from "./format.ts";
import { DiagnosticSchema } from "../agent.ts";

const Id = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Frame = z.strictObject({
  kind: z.string(),
  run: Id,
  branch: Id,
  agent: z.string().min(1),
  caller: z.strictObject({ agent: z.string().min(1), request: z.string().min(1), branch: Id }).nullable(),
  prompt: Id.nullable(),
  related: Id.nullable(),
  status: z.string(),
  request: z.string().min(1),
  persist: z.boolean(),
  sequence: Id,
  world: z.strictObject({ path: z.string(), blob: z.string(), ref: z.string().nullish() }),
  body: z.string(),
  diagnostic: DiagnosticSchema.optional(),
});
export function render(value: unknown) {
  const frame = Frame.parse(value);
  if (!frame.body.trim()) return { frame, messages: [] };
  const model = frame.prompt !== null;
  const point = frame.prompt ?? frame.sequence;
  const label = frame.persist ? `#${point}` : `local ${point}`;
  const origin = [
    `${frame.world.path}@${frame.world.blob.slice(0, 7)}`,
    frame.world.ref?.replace(/^refs\/heads\//, ""),
  ]
    .filter(Boolean).map((part) => deriveThreadTitle(part!, 48).replace(/[\\`*_~|[\]<>]/g, "\\$&")).join(" · ");
  const kind = model ? "model" : frame.kind.replaceAll("-", " ");
  const footer = "-# " + [
    `${frame.agent.split(/[\\/]/).at(-1)} · call ${frame.branch}${
      frame.caller ? ` ← ${frame.caller.agent.split(/[\\/]/).at(-1)}/${frame.caller.branch}` : ""
    }`,
    frame.kind === "summary" ? frame.body : `${kind} ${label}`,
    frame.related && `→ ${frame.persist ? "#" : "local "}${frame.related}`,
    !model && !["complete", "tools"].includes(frame.status) && frame.status,
    origin,
    !frame.persist && "temporary",
    (frame.kind === "error" || frame.status === "failed") && `incident ${frame.request}`,
  ].filter(Boolean).join(" · ");
  const maximum = 2000 - footer.length - 1;
  const parts = frame.kind === "summary" ? [{ content: "" }] : splitDiscordMessages(
    frame.body,
    maximum,
    frame.kind === "code-admission" ? "janet" : frame.kind === "tool-result" ? "text" : undefined,
  );
  return {
    frame,
    messages: parts.map((part, index) => ({
      content: [part.content.trimEnd(), footer].filter(Boolean).join("\n"),
      key: `${frame.agent}/${frame.request}/${frame.branch}:${point}:body:${index}`,
      presentation: {
        agent: frame.agent,
        request: frame.request,
        branch: frame.branch,
        kind: frame.kind,
        event: point,
        sequence: index === parts.length - 1 ? frame.sequence : undefined,
      },
      persistent: frame.persist,
    })),
  };
}
