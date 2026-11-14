import { fromMarkdown } from "mdast-util-from-markdown";
import { isDeepStrictEqual } from "node:util";
import type { OutputEvent, PendingOutput } from "../interaction.ts";

export type Delivery = { key: string; content: string; reply?: string; file?: { name: string; text: string } };
type Node = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
};

export function splitDiscordMessages(
  text: string,
  maximum: number,
  format: PendingOutput["format"],
  language: string | undefined,
  done: boolean,
) {
  const parts: string[] = [];
  const wrap = (body: string) =>
    format === "code"
      ? `\`\`\`${language ?? "text"}\n${body}\n\`\`\``
      : format === "quote"
      ? body.replace(/^/gm, "> ")
      : body;
  if (format === "json") {
    if (!done) return { parts, rest: text };
    text = JSON.stringify(JSON.parse(text), null, 2);
    const content = `\`\`\`json\n${text}\n\`\`\``;
    return content.length <= maximum
      ? { parts: [content], rest: "" }
      : { parts, rest: "", file: { name: "output.json", text } };
  }
  for (;;) {
    const content = wrap(text);
    if (format === "code" && text.includes("```")) break;
    if (content.length <= maximum) {
      if (done) {
        if (text.trim()) parts.push(content);
        text = "";
      }
      return { parts, rest: text };
    }
    let selected: { end: number; before: string; content: string; rank: number; size: number } | undefined;
    const spans: { start: number; end: number; before: string; after: string }[] = [];
    if (format === "code") spans.push({ start: 0, end: text.length, before: "", after: "" });
    else {
      const stack = [{ node: fromMarkdown(text) as Node, before: "", after: "", root: true }];
      let references = false;
      while (stack.length) {
        const { node, before, after, root } = stack.pop()!;
        const start = node.position?.start.offset ?? 0;
        const end = node.position?.end.offset ?? text.length;
        if (node.type === "text") {
          const unresolved = text.slice(start, end).search(/[\\\[\]*_`<~]/);
          spans.push({ start, end: unresolved < 0 ? end : start + unresolved, before, after });
        } else if (node.type === "code") {
          if (before) continue;
          const source = text.slice(start, end);
          const opening = /^ {0,3}(`{3,32})[a-z0-9_+-]{0,32}[ \t]{0,3}\r?\n/i.exec(source);
          if (!opening) continue;
          const closing = new RegExp("\\n {0,3}`{" + opening[1].length + ",}[ \\t]*$").exec(source);
          spans.push({
            start: start + opening[0].length,
            end: closing ? start + closing.index : end,
            before: before + opening[0],
            after: "\n" + opening[1] + after,
          });
        } else if (
          ["link", "image", "inlineCode", "html", "definition", "linkReference", "imageReference"].includes(node.type)
        ) {
          if (["definition", "linkReference", "imageReference"].includes(node.type)) references = true;
          continue;
        } else if (node.children) {
          let open = "";
          let close = "";
          if (["strong", "emphasis", "heading", "blockquote", "listItem"].includes(node.type) && node.children.length) {
            open = text.slice(start, node.children[0].position!.start.offset!);
            if (["strong", "emphasis"].includes(node.type)) {
              close = text.slice(node.children.at(-1)!.position!.end.offset!, end);
            }
          }
          for (const child of node.children) {
            stack.push({ node: child, before: before + open, after: close + after, root: false });
            if (root && child.position!.end.offset! < text.length) {
              spans.push({
                start: child.position!.end.offset!,
                end: child.position!.end.offset!,
                before: "",
                after: "",
              });
            }
          }
        }
      }
      if (references) spans.length = 0;
    }
    for (const span of spans) {
      for (let end = Math.max(1, span.start); end <= Math.min(span.end - (span.after ? 1 : 0), maximum); end++) {
        const inline = span.after && !span.after.startsWith("\n");
        if (
          end <= span.before.length || lowSurrogate(text.charCodeAt(end)) ||
          text[end - 1] === "\r" && text[end] === "\n" ||
          inline && /\s/.test(text[end])
        ) continue;
        const raw = text.slice(0, end);
        const content = wrap(inline ? raw.trimEnd() + span.after + raw.slice(raw.trimEnd().length) : raw + span.after);
        const size = content.length;
        if (size > maximum) break;
        const rank = text.slice(end - 2, end) === "\n\n"
          ? 3
          : text[end - 1] === "\n"
          ? 2
          : /\s/.test(text[end - 1])
          ? 1
          : 0;
        if (
          !selected || size >= maximum / 2 && selected.size < maximum / 2 ||
          (size >= maximum / 2) === (selected.size >= maximum / 2) &&
            (rank > selected.rank || rank === selected.rank && end > selected.end)
        ) selected = { end, before: span.before, content, rank, size };
      }
    }
    if (!selected) break;
    parts.push(selected.content);
    const tail = text.slice(selected.end);
    text = (tail.startsWith(selected.before) ? "" : selected.before) + tail;
  }
  return done
    ? { parts, rest: "", file: { name: format === "code" ? "output.txt" : "output.md", text } }
    : { parts, rest: text };
}

export function render(event: OutputEvent, previous: PendingOutput | undefined, maximumBytes: number) {
  const update = event.output;
  if (update.revision !== (previous ? previous.revision + 1 : 0)) throw new Error("Output revision gap");
  if (previous?.done) throw new Error("Output is already complete");
  if (
    previous && (previous.context !== event.context || previous.retain !== event.retain ||
      !isDeepStrictEqual(previous.work, event.work))
  ) throw new Error("Output ownership changed");
  if (update.type === "metadata") {
    if (!previous) throw new Error("Metadata requires an open message");
    return { output: { ...previous, revision: update.revision, footer: update.text }, messages: [] as Delivery[] };
  }
  if (previous) {
    for (const field of ["type", "format", "language", "reply"] as const) {
      if (previous[field] !== update[field]) throw new Error("Output format changed");
    }
  }
  const output: PendingOutput = {
    ...update,
    context: event.context!,
    work: event.work,
    retain: event.retain,
    text: (previous?.text ?? "") + update.text,
    footer: previous?.footer ?? "",
    next: previous?.next ?? 0,
    bytes: (previous?.bytes ?? 0) + new TextEncoder().encode(update.text).length,
  };
  if (output.bytes > maximumBytes) throw new Error("Output exceeds rpc_bytes");
  const suffix = output.done && output.footer ? `-# ${output.footer}` : "";
  const { parts, rest, file } = splitDiscordMessages(
    output.text,
    2000 - (suffix ? suffix.length + 1 : 0),
    output.format,
    output.language,
    output.done,
  );
  const messages: Delivery[] = parts.map((content) => ({ key: "", content }));
  if (file) messages.push({ key: "", content: "", file });
  if (suffix) {
    if (!messages.length) messages.push({ key: "", content: "" });
    const last = messages.at(-1)!;
    last.content = [last.content, suffix].filter(Boolean).join("\n");
  }
  for (const message of messages) {
    message.key = JSON.stringify([event.stream, output.id, output.next]);
    if (output.next === 0 && output.reply) message.reply = JSON.stringify([event.stream, output.reply, 0]);
    output.next++;
  }
  output.text = rest;
  return { output, messages };
}

export function deriveThreadTitle(request: string, maximum = 48): string {
  const title = request.replace(/[\r\n]+/g, " ").trim() || "Agent request";
  if (title.length <= maximum) return title;
  let end = maximum - 1;
  if (lowSurrogate(title.charCodeAt(end))) end--;
  return `${title.slice(0, end).trimEnd()}…`;
}

const lowSurrogate = (code: number) => code >= 0xDC00 && code <= 0xDFFF;
