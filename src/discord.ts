import type { CompletedItem } from "@portable-agents/sdk";
import { extensionForMime, splitDiscordMessage } from "./format.ts";
import type { AgentHost, CallMediaInput } from "./host.ts";
import type { SyncStore } from "./sync.ts";

const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";

// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DEFAULT_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

type DiscordAttachment = {
  id: string;
  filename: string;
  content_type?: string;
  url: string;
  size: number;
};

type DiscordMessage = {
  id: string;
  channel_id: string;
  guild_id?: string;
  content: string;
  timestamp: string;
  author: {
    id: string;
    username: string;
    bot?: boolean;
  };
  attachments?: DiscordAttachment[];
};

export type DiscordAdapterOptions = {
  token: string;
  host: AgentHost;
  sync: SyncStore;
  allowedChannels?: Set<string>;
  destinationId?: string;
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export class DiscordAdapter {
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private seq: number | null = null;
  private stopped = false;
  private readonly destination: string;

  constructor(private readonly opts: DiscordAdapterOptions) {
    this.destination = opts.destinationId ?? "zinc";
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, "shutdown");
      this.ws = null;
    }
  }

  private connect(): void {
    const ws = new WebSocket(DISCORD_GATEWAY);
    this.ws = ws;

    ws.onmessage = (ev) => {
      const payload = JSON.parse(String(ev.data)) as {
        op: number;
        s?: number | null;
        t?: string | null;
        d?: unknown;
      };
      if (typeof payload.s === "number") {
        this.seq = payload.s;
      }

      if (payload.op === 10) {
        const d = payload.d as { heartbeat_interval: number };
        this.startHeartbeat(d.heartbeat_interval);
        this.identify();
      } else if (payload.op === 1) {
        this.sendGateway({ op: 1, d: this.seq });
      } else if (payload.op === 7 || payload.op === 9) {
        ws.close(4000, "reconnect");
      } else if (payload.op === 0 && payload.t === "MESSAGE_CREATE") {
        void this.onMessageCreate(payload.d as DiscordMessage);
      }
    };

    ws.onclose = () => {
      if (this.heartbeatTimer !== null) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (!this.stopped) {
        setTimeout(() => this.connect(), 3000);
      }
    };

    ws.onerror = (ev) => {
      console.error("[discord] gateway error:", ev);
    };
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.sendGateway({ op: 1, d: this.seq });
    }, intervalMs);
  }

  private identify(): void {
    this.sendGateway({
      op: 2,
      d: {
        token: this.opts.token,
        intents: DEFAULT_INTENTS,
        properties: {
          os: Deno.build.os,
          browser: "agent-connector",
          device: "agent-connector",
        },
      },
    });
  }

  private sendGateway(data: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  private async onMessageCreate(msg: DiscordMessage): Promise<void> {
    if (msg.author.bot) return;
    if (
      this.opts.allowedChannels &&
      this.opts.allowedChannels.size > 0 &&
      !this.opts.allowedChannels.has(msg.channel_id)
    ) {
      return;
    }

    const sourceKey = `discord:channel:${msg.channel_id}`;
    const prevCursor = this.opts.sync.getCursor(sourceKey, this.destination);
    if (prevCursor && BigInt(msg.id) <= BigInt(prevCursor)) {
      return;
    }

    const chunks: CallMediaInput[] = [];
    if (msg.attachments) {
      for (const att of msg.attachments) {
        if (att.size > 8 * 1024 * 1024) continue;
        try {
          const res = await fetch(att.url);
          if (!res.ok) continue;
          const bytes = new Uint8Array(await res.arrayBuffer());
          chunks.push({
            item: att.filename,
            media: {
              mime: att.content_type ?? "application/octet-stream",
              disposition: "attachment",
            },
            bytes,
          });
        } catch (err) {
          console.error(`[discord] failed downloading attachment ${att.filename}:`, err);
        }
      }
    }

    let accepted = false;
    let deliveryQueue = Promise.resolve();

    try {
      await this.opts.host.call({
        actor: msg.author.id,
        channel: msg.channel_id,
        value: {
          channel: msg.channel_id,
          guild: msg.guild_id ?? null,
          message_id: msg.id,
          author: {
            id: msg.author.id,
            username: msg.author.username,
          },
          text: msg.content,
          timestamp: msg.timestamp,
        },
        chunks,
        onAccepted: (payload) => {
          if (payload.durable) {
            accepted = true;
            this.opts.sync.setCursor(sourceKey, this.destination, msg.id);
          }
        },
        onEmit: (item) => {
          deliveryQueue = deliveryQueue.then(() =>
            this.deliverItem(msg.channel_id, item, msg.id),
          );
          return deliveryQueue;
        },
      });
      await deliveryQueue;
      if (!accepted) {
        this.opts.sync.setCursor(sourceKey, this.destination, msg.id);
      }
    } catch (err) {
      console.error(`[discord] call failed for message ${msg.id}:`, err);
    }
  }

  private async deliverItem(
    channelId: string,
    item: CompletedItem,
    fallbackReplyId: string,
  ): Promise<void> {
    const replyTo = item.media.reply ?? fallbackReplyId;
    if (
      item.media.disposition === "inline" &&
      item.media.mime.startsWith("text/")
    ) {
      const text = utf8Decoder.decode(item.bytes);
      const parts = splitDiscordMessage(text);
      for (let i = 0; i < parts.length; i++) {
        await this.postMessage(channelId, parts[i], i === 0 ? replyTo : undefined);
      }
      return;
    }

    const filename =
      item.item && item.item.length > 0
        ? item.item
        : `output.${extensionForMime(item.media.mime)}`;
    await this.postAttachment(channelId, filename, item.media.mime, item.bytes, replyTo);
  }

  private async postMessage(
    channelId: string,
    content: string,
    replyTo?: string,
  ): Promise<void> {
    const body: Record<string, unknown> = { content };
    if (replyTo) {
      body.message_reference = { message_id: replyTo, fail_if_not_exists: false };
    }
    const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bot ${this.opts.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error(`[discord] POST message failed (${res.status}): ${await res.text()}`);
    }
  }

  private async postAttachment(
    channelId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
    replyTo?: string,
  ): Promise<void> {
    const form = new FormData();
    const payload: Record<string, unknown> = {};
    if (replyTo) {
      payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
    }
    form.append("payload_json", JSON.stringify(payload));
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime });
    form.append("files[0]", blob, filename);

    const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: { authorization: `Bot ${this.opts.token}` },
      body: form,
    });
    if (!res.ok) {
      console.error(`[discord] POST attachment failed (${res.status}): ${await res.text()}`);
    }
  }
}
