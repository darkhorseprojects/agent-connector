type Fence = Readonly<{ marker: string; opening: string }>;

export function splitDiscordMessages(text: string, maximum = 2000): string[] {
  if (!Number.isSafeInteger(maximum) || maximum < 16) throw new RangeError("maximum must be an integer of at least 16");
  const messages: string[] = [];
  let fence: Fence | undefined;
  let quote = "";
  while (text.trim()) {
    if (fence) {
      const closing = text.match(/^(?:[ \t]*\r?\n)* {0,3}(`+|~+)[ \t]*(?:\r?\n[ \t]*)*$/);
      if (closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length) break;
    }
    const prefix = fence ? `${fence.opening}\n` : quote;
    const finalFence = fenceAfter(text, fence, true, maximum);
    const preview = prefix + text;
    const final = preview + (finalFence ? `${preview.endsWith("\n") ? "" : "\n"}${finalFence.marker}` : "");
    if (final.length <= maximum) {
      messages.push(final);
      break;
    }
    let budget = maximum - prefix.length - 1;
    let cut = 0;
    let content = "";
    let nextFence: Fence | undefined;
    do {
      if (budget < 1) throw new Error("code fence exceeds Discord message limit");
      const portion = text.slice(0, budget);
      const paragraph = [...portion.matchAll(/\r?\n[ \t]*\r?\n/g)].at(-1);
      cut = paragraph ? paragraph.index! + paragraph[0].length : 0;
      if (cut < budget / 2) cut = portion.lastIndexOf("\n") + 1;
      if (cut < budget / 2) {
        const whitespace = [...portion.matchAll(/[ \t]+/g)].at(-1);
        cut = whitespace ? whitespace.index! + whitespace[0].length : 0;
      }
      if (cut < budget / 2) cut = budget;
      const start = text.lastIndexOf("\n", cut - 1) + 1;
      const end = text.indexOf("\n", start);
      const line = text.slice(start, end === -1 ? text.length : end);
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      const before = fenceAfter(text.slice(0, start), fence, false, maximum);
      if (
        marker && cut > start && cut < start + line.length &&
        (before
          ? marker[1][0] === before.marker[0] && marker[1].length >= before.marker.length &&
            /^[ \t]*$/.test(marker[2])
          : marker[1][0] !== "`" || !marker[2].includes("`"))
      ) cut = start;
      if (lowSurrogate(text.charCodeAt(cut))) cut--;
      if (!cut) throw new Error("code fence exceeds Discord message limit");
      const raw = text.slice(0, cut);
      nextFence = fenceAfter(raw, fence, false, maximum);
      content = prefix + raw + (nextFence ? `${raw.endsWith("\n") ? "" : "\n"}${nextFence.marker}` : "");
      budget -= content.length - maximum;
    } while (content.length > maximum);
    if (content.trim()) messages.push(content);
    const raw = text.slice(0, cut);
    const line = raw.slice(raw.lastIndexOf("\n") + 1);
    quote = !nextFence && !raw.endsWith("\n")
      ? ((raw.includes("\n") ? "" : quote) + line).match(/^ {0,3}(?:>[ \t]?)+/)?.[0] ?? ""
      : "";
    text = text.slice(cut);
    fence = nextFence;
  }
  return messages;
}

function fenceAfter(text: string, previous: Fence | undefined, final: boolean, maximum: number): Fence | undefined {
  let fence = previous;
  const lines = text.split("\n");
  const count = final ? lines.length : lines.length - 1;
  for (let index = 0; index < count; index++) {
    const line = lines[index].replace(/\r$/, "");
    const closing = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
    if (fence && closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length) {
      fence = undefined;
    } else if (!fence) {
      const opening = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (
        opening && (opening[1][0] !== "`" || !opening[2].includes("`")) &&
        opening[0].length + 2 * opening[1].length + 4 <= maximum
      ) {
        fence = { marker: opening[1], opening: opening[0] };
      }
    }
  }
  return fence;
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
