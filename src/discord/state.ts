import type { API } from "@discordjs/core/http-only";
import type { Output } from "@darkhorseprojects/portable-agents";
import type { Limits } from "../config.ts";
import { splitDiscordMessages } from "./format.ts";

export class DiscordState {
  readonly #requests = new Set<string>();
  readonly #delivered = new Map<string, string>();
  readonly overlays = new Map<string, Record<string, unknown>>();
  begin(request: string) {
    if (this.#requests.has(request)) return false;
    this.#requests.add(request);
    return true;
  }
  end(request: string) {
    this.#requests.delete(request);
  }
  delivery(
    api: API,
    channel: string,
    limits: Limits,
    authorize: (signal: AbortSignal) => Promise<void>,
    budget = { messages: 0 },
  ) {
    const fileLimit = Math.min(limits.rpc_bytes, 10 * 1024 * 1024);
    let item: {
      decoder?: TextDecoder;
      bytes?: ArrayBuffer;
      size: number;
      text: string;
      first?: string;
      preview: string;
      next: number;
    } | undefined;
    const key = (id: string) => JSON.stringify([channel, id]);
    return async (output: Output, signal: AbortSignal) => {
      const mime = output.type.split(";", 1)[0].trim().toLowerCase();
      const text = mime === "text/plain" || mime === "text/markdown";
      item ??= {
        decoder: text ? new TextDecoder("utf-8", { fatal: true }) : undefined,
        bytes: text ? undefined : new ArrayBuffer(0, { maxByteLength: fileLimit }),
        size: 0,
        text: "",
        preview: "",
        next: 0,
      };
      item.size += output.data.length;
      if (item.size > (text ? limits.rpc_bytes : fileLimit)) throw new Error("Output exceeds delivery limit");
      const parts: string[] = [];
      let file: { name: string; data: Uint8Array; contentType: string } | undefined;
      if (item.decoder) {
        item.text += item.decoder.decode(output.data, { stream: !output.final });
        if (!output.final && performance.now() < item.next) return;
        const body = mime === "text/plain" ? item.text.replace(/([\\`*_~|>\[\]#])/g, "\\$1") : item.text;
        const split = splitDiscordMessages(body, 2000);
        parts.push(...(output.final ? split.parts : split.parts.slice(0, 1)));
        if (output.final && split.file) {
          file = {
            name: split.file.name,
            data: new TextEncoder().encode(split.file.text),
            contentType: "text/markdown",
          };
        }
      } else {
        const bytes = item.bytes!;
        bytes.resize(item.size);
        new Uint8Array(bytes, item.size - output.data.length).set(output.data);
        if (!output.final) return;
        file = {
          name: `output.${
            ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string, string>)[mime] ?? "bin"
          }`,
          data: new Uint8Array(bytes),
          contentType: output.type,
        };
      }
      if (file && file.data.length > fileLimit) throw new Error("Attachment exceeds delivery limit");
      if (file) parts.push("");
      const additional = parts.length - Number(!!item.first);
      if (limits.output_messages && budget.messages + additional > limits.output_messages) {
        throw new Error("Output message limit exhausted");
      }
      for (const [i, content] of parts.entries()) {
        const files = file && i === parts.length - 1 ? [file] : undefined;
        if (i === 0 && item.first && item.preview === content && !files) continue;
        signal.throwIfAborted();
        await authorize(signal);
        const body = { content, files, allowed_mentions: { parse: [], replied_user: false } };
        if (i === 0 && item.first) await api.channels.editMessage(channel, item.first, body, { signal });
        else {
          const parent = i === 0 && output.reply && this.#delivered.get(key(output.reply));
          const sent = await api.channels.createMessage(channel, {
            ...body,
            message_reference: parent ? { message_id: parent, fail_if_not_exists: false } : undefined,
          }, { signal });
          budget.messages++;
          if (i === 0) {
            item.first = sent.id;
            if (output.id && !this.#delivered.has(key(output.id))) this.#delivered.set(key(output.id), sent.id);
          }
        }
        if (i === 0) item.preview = content;
      }
      item.next = performance.now() + 1000;
      if (output.final) item = undefined;
    };
  }
}
