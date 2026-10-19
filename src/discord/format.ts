type Fence = Readonly<{ marker: string; opening: string }>;

export function splitDiscordMessages(text: string, maximum = 2000): string[] {
  if (!Number.isSafeInteger(maximum) || maximum < 16) throw new RangeError("maximum must be an integer of at least 16");
  const messages: string[] = [];
  const markers: { start: number; end: number; complete: boolean; fence?: Fence }[] = [];
  let fence: Fence | undefined;
  for (const match of text.matchAll(/(?:^|(?<=\n)) {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/g)) {
    const [line, marker, info] = match;
    if (fence) {
      if (marker[0] !== fence.marker[0] || marker.length < fence.marker.length || !/^[ \t]*$/.test(info)) continue;
      fence = undefined;
    } else {
      if (marker[0] === "`" && info.includes("`")) continue;
      const opening = line.replace(/\r?\n$/, "");
      if (opening.length + 2 * marker.length + 4 <= maximum) fence = { marker, opening };
    }
    markers.push({ start: match.index, end: match.index + line.length, complete: line.endsWith("\n"), fence });
  }
  const finalFence = fence;
  fence = undefined;
  let offset = 0;
  let markerIndex = 0;
  let quote = "";
  while (text.trim()) {
    if (fence) {
      const closing = text.match(/^(?:[ \t]*\r?\n)* {0,3}(`+|~+)[ \t]*(?:\r?\n[ \t]*)*$/);
      if (closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length) break;
    }
    const prefix = fence ? `${fence.opening}\n` : quote;
    const preview = prefix + text;
    const final = preview + (finalFence ? `${preview.endsWith("\n") ? "" : "\n"}${finalFence.marker}` : "");
    if (final.length <= maximum) {
      messages.push(final);
      break;
    }
    let budget = maximum - prefix.length - 1;
    let cut = 0;
    let content = "";
    let next = markerIndex;
    let nextFence: Fence | undefined = fence;
    do {
      if (budget < 1) throw new Error("code fence exceeds Discord message limit");
      const portion = text.slice(0, budget);
      const paragraph = [...portion.matchAll(/\r?\n[ \t]*\r?\n/g)].at(-1);
      cut = paragraph ? paragraph.index + paragraph[0].length : 0;
      if (cut < budget / 2) cut = portion.lastIndexOf("\n") + 1;
      if (cut < budget / 2) {
        const whitespace = [...portion.matchAll(/[ \t]+/g)].at(-1);
        cut = whitespace ? whitespace.index + whitespace[0].length : 0;
      }
      if (cut < budget / 2) cut = budget;
      next = markerIndex;
      nextFence = fence;
      while (next < markers.length && markers[next].start < offset + cut) {
        const marker = markers[next];
        if (marker.end > offset + cut) {
          cut = marker.start - offset;
          break;
        }
        if (!marker.complete) break;
        nextFence = marker.fence;
        next++;
      }
      if (lowSurrogate(text.charCodeAt(cut))) cut--;
      if (!cut) throw new Error("code fence exceeds Discord message limit");
      const raw = text.slice(0, cut);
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
    offset += cut;
    markerIndex = next;
    fence = nextFence;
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
