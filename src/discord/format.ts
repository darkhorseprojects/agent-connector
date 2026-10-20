type Fence = Readonly<{ marker: string; opening: string }>;

export function splitDiscordMessages(text: string, maximum = 2000): string[] {
  if (!Number.isSafeInteger(maximum) || maximum < 16) throw new RangeError("maximum must be an integer of at least 16");
  const messages: string[] = [];
  let fence: Fence | undefined;
  let quote = "";
  let offset = 0;
  let lineEnd = 0;
  while (offset < text.length) {
    if (fence) {
      const closing = text.slice(offset).match(/^(?:[ \t]*\r?\n)* {0,3}(`+|~+)[ \t]*(?:\r?\n[ \t]*)*$/);
      if (closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length) break;
    }
    const prefix = fence ? `${fence.opening}\n` : quote;
    let chunk = "";
    while (offset < text.length) {
      const start = offset === 0 || text[offset - 1] === "\n";
      if (offset >= lineEnd) {
        const newline = text.indexOf("\n", offset);
        lineEnd = newline < 0 ? text.length : newline + 1;
      }
      const line = text.slice(offset, lineEnd);
      const marker = start && /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)$/.exec(line);
      let next = fence;
      if (marker) {
        if (fence) {
          if (
            marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && /^[ \t]*$/.test(marker[2])
          ) next = undefined;
        } else if (
          !(marker[1][0] === "`" && marker[2].includes("`")) &&
          line.trimEnd().length + 2 * marker[1].length + 4 <= maximum
        ) {
          next = { marker: marker[1], opening: line.replace(/\r?\n$/, "") };
        }
      }
      const budget = maximum - prefix.length - chunk.length - (next ? next.marker.length + 1 : 0);
      if (line.length <= budget) {
        chunk += line;
        offset = lineEnd;
        fence = next;
        quote = "";
        if (
          /^\r?\n$/.test(line) && chunk.length >= maximum / 2 &&
          text.length - offset > maximum - prefix.length - chunk.length
        ) break;
        continue;
      }
      if (chunk && (chunk.length >= maximum / 2 || budget < 1 || marker && next !== fence)) break;
      if (marker && next !== fence) throw new Error("code fence exceeds Discord message limit");
      if (budget < 1) throw new Error("continuation exceeds Discord message limit");
      const portion = line.slice(0, budget);
      let cut = Math.max(portion.lastIndexOf(" "), portion.lastIndexOf("\t")) + 1;
      if (cut < budget / 2) cut = budget;
      if (lowSurrogate(line.charCodeAt(cut))) cut--;
      if (!cut && chunk) break;
      if (!cut) throw new Error("continuation exceeds Discord message limit");
      if (start && !fence) quote = line.match(/^ {0,3}(?:>[ \t]?)+/)?.[0] ?? "";
      chunk += line.slice(0, cut);
      offset += cut;
      break;
    }
    if (!chunk) throw new Error("code fence exceeds Discord message limit");
    const content = prefix + chunk + (fence ? `${chunk.endsWith("\n") ? "" : "\n"}${fence.marker}` : "");
    if (content.trim()) messages.push(content);
  }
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
