import { fromMarkdown } from "mdast-util-from-markdown";
import type { OutputEvent } from "../interaction.ts";

export type Delivery = { key: string; content: string; reply?: string; file?: { name: string; text: string } };
type Node = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
};

export function splitDiscordMessages(
  text: string,
  maximum: number,
  format: OutputEvent["output"]["format"],
  language: string | undefined,
) {
  const parts: string[] = [];
  const label = language === "janet" ? "clojure" : language ?? "text";
  const wrap = (body: string) =>
    format === "code" ? `\`\`\`${label}\n${body}\n\`\`\`` : format === "quote" ? body.replace(/^/gm, "> ") : body;
  if (format === "json") {
    text = JSON.stringify(JSON.parse(text), null, 2);
    const content = `\`\`\`json\n${text}\n\`\`\``;
    return content.length <= maximum ? { parts: [content] } : { parts, file: { name: "output.json", text } };
  }
  for (;;) {
    const content = wrap(text);
    if (format === "code" && text.includes("```")) break;
    if (content.length <= maximum) {
      if (text.trim()) parts.push(content);
      return { parts };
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
  return { parts, file: { name: format === "code" ? "output.txt" : "output.md", text } };
}

export function render(event: OutputEvent, maximumBytes: number): Delivery[] {
  const output = event.output;
  if (new TextEncoder().encode(output.text).length > maximumBytes) throw new Error("Output exceeds rpc_bytes");
  const suffix = output.footer ? `-# ${output.footer}` : "";
  const { parts, file } = splitDiscordMessages(
    output.text,
    2000 - (suffix ? suffix.length + 1 : 0),
    output.format,
    output.language,
  );
  const messages: Delivery[] = parts.map((content) => ({ key: "", content }));
  if (file) messages.push({ key: "", content: "", file });
  if (suffix) {
    if (!messages.length) messages.push({ key: "", content: "" });
    const last = messages.at(-1)!;
    last.content = [last.content, suffix].filter(Boolean).join("\n");
  }
  for (const [index, message] of messages.entries()) {
    message.key = JSON.stringify([event.stream, output.id, index]);
    if (index === 0 && output.reply) message.reply = JSON.stringify([event.stream, output.reply, 0]);
  }
  return messages;
}

export function deriveThreadTitle(request: string, maximum = 48): string {
  const title = request.replace(/[\r\n]+/g, " ").trim() || "Agent request";
  if (title.length <= maximum) return title;
  let end = maximum - 1;
  if (lowSurrogate(title.charCodeAt(end))) end--;
  return `${title.slice(0, end).trimEnd()}…`;
}

const lowSurrogate = (code: number) => code >= 0xDC00 && code <= 0xDFFF;
