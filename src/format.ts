export const DISCORD_MAX_CHARS = 2000;

export function splitDiscordMessage(
  text: string,
  limit = DISCORD_MAX_CHARS,
): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return [];
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  let openFence: string | null = null;

  while (remaining.length > 0) {
    const prefix = openFence ? `${openFence}\n` : "";
    const budget = limit - prefix.length - 5; // reserve space for closing fence "\n```"

    if (prefix.length + remaining.length <= limit) {
      chunks.push(prefix + remaining);
      break;
    }

    let cut = remaining.lastIndexOf("\n", budget);
    if (cut < Math.floor(budget * 0.4)) {
      cut = remaining.lastIndexOf(" ", budget);
    }
    if (cut <= 0) {
      cut = budget;
    }

    let piece = remaining.slice(0, cut);
    remaining = remaining.slice(cut).replace(/^\n+/, "");

    const fenceState = trackFence(openFence, piece);
    if (fenceState) {
      piece += "\n```";
    }
    chunks.push(prefix + piece);
    openFence = fenceState;
  }

  return chunks;
}

function trackFence(initial: string | null, text: string): string | null {
  let state = initial;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      if (state) {
        state = null;
      } else {
        state = trimmed.slice(0, 32);
      }
    }
  }
  return state;
}

export function extensionForMime(mime: string): string {
  const clean = mime.split(";")[0].trim().toLowerCase();
  switch (clean) {
    case "text/plain":
      return "txt";
    case "text/markdown":
      return "md";
    case "application/json":
      return "json";
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "application/pdf":
      return "pdf";
    default:
      return "bin";
  }
}
