import { fromMarkdown } from "mdast-util-from-markdown";

export function splitDiscordMessages(text: string, maximum = 2000, language?: string) {
  if (!Number.isSafeInteger(maximum) || maximum < 64) throw new RangeError("maximum must be an integer of at least 64");
  if (text === "" && language !== undefined) {
    return [{ content: `\`\`\`${language === "janet" ? "clojure" : language.slice(0, 32)}\n\n\`\`\`` }];
  }
  const sections: { text: string; language?: string; quote?: boolean }[] = [];
  if (language !== undefined) sections.push({ text, language });
  else {
    let offset = 0;
    for (const node of fromMarkdown(text).children) {
      if (node.type !== "code" && node.type !== "blockquote") continue;
      const start = node.position!.start.offset!;
      if (start > offset) sections.push({ text: text.slice(offset, start) });
      sections.push(
        node.type === "blockquote" ? { text: text.slice(start, node.position!.end.offset!), quote: true } : {
          text: node.value,
          language: node.lang && /^[a-z0-9_+-]{1,32}$/i.test(node.lang) ? node.lang : "text",
        },
      );
      offset = node.position!.end.offset!;
    }
    if (offset < text.length) sections.push({ text: text.slice(offset) });
  }
  const messages: { content: string }[] = [];
  let pending = "";
  for (const section of sections) {
    const tag = section.language === "janet" ? "clojure" : section.language?.slice(0, 32);
    for (let offset = 0; offset < section.text.length;) {
      const prefix = section.quote && offset > 0 && section.text[offset - 1] !== "\n" ? "> " : "";
      const room = maximum - (tag === undefined ? 0 : tag.length + 8) - prefix.length;
      let end = Math.min(section.text.length, offset + room);
      const fence = tag === undefined ? -1 : section.text.indexOf("```", offset);
      if (fence !== -1 && fence + 2 < end) end = fence + 2;
      else if (end - offset === room) {
        const newline = section.text.lastIndexOf("\n", end - 1);
        if (newline >= offset + room / 2) end = newline + 1;
      }
      if (end < section.text.length && lowSurrogate(section.text.charCodeAt(end))) end--;
      const body = section.text.slice(offset, end);
      const content = tag === undefined ? prefix + body : `\`\`\`${tag}\n${body}\n\`\`\``;
      const separator = pending && tag !== undefined ? "\n" : "";
      if (pending.length + separator.length + content.length > maximum) {
        if (pending.trim()) messages.push({ content: pending });
        pending = "";
      }
      pending += (pending && tag !== undefined ? "\n" : "") + content;
      offset = end;
    }
  }
  if (pending.trim()) messages.push({ content: pending });
  return messages;
}

export function deriveThreadTitle(request: string, maximum = 48): string {
  if (!Number.isSafeInteger(maximum) || maximum < 4) throw new RangeError("maximum must be at least 4");
  const title = request.replace(/[\r\n]+/g, " ").trim() || "Agent request";
  if (title.length <= maximum) return title;
  let end = maximum - 1;
  if (lowSurrogate(title.charCodeAt(end))) end--;
  return `${title.slice(0, end).trimEnd()}…`;
}

const lowSurrogate = (code: number) => code >= 0xDC00 && code <= 0xDFFF;
