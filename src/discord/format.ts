import { fromMarkdown } from "mdast-util-from-markdown";

export type FormattedMessage = {
  content: string;
  attachment?: { name: string; text: string };
};

export function splitDiscordMessages(text: string, maximum = 2000, language?: string): FormattedMessage[] {
  if (!Number.isSafeInteger(maximum) || maximum < 16) throw new RangeError("maximum must be an integer of at least 16");
  if (language !== undefined) {
    const tag = language === "janet" ? "clojure" : language.slice(0, 32);
    const content = `\`\`\`${tag}\n${text}\n\`\`\``;
    return content.length <= maximum && !text.includes("```")
      ? [{ content }]
      : [{ content: "Output attached.", attachment: { name: `output.${language}`, text } }];
  }
  const messages: FormattedMessage[] = [];
  let pending = "";
  let end = 0;
  for (const node of fromMarkdown(text).children) {
    const start = node.position!.start.offset!;
    const next = node.position!.end.offset!;
    const separator = text.slice(end, start);
    let content = text.slice(start, next);
    let attachment: FormattedMessage["attachment"];
    if (node.type === "code") {
      const language = node.lang && /^[a-z0-9_+-]{1,32}$/i.test(node.lang) ? node.lang : "";
      content = `\`\`\`${language === "janet" ? "clojure" : language}\n${node.value}\n\`\`\``;
      if (content.length > maximum || node.value.includes("```")) {
        attachment = { name: `output.${language || "txt"}`, text: node.value };
      }
    } else if (content.length > maximum) {
      attachment = { name: "output.md", text: content };
    }
    if (attachment || pending.length + separator.length + content.length > maximum) {
      if (pending.trim()) messages.push({ content: pending });
      pending = "";
    }
    if (attachment) messages.push({ content: "Output attached.", attachment });
    else pending += (pending ? separator : "") + content;
    end = next;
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
