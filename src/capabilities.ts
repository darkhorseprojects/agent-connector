import type { Json, Media } from "@portable-agents/sdk";
import type { Policy } from "./policy.ts";

const DISCORD_API = "https://discord.com/api/v10";

export type CapabilityContext = {
  parentCallId: number;
  callId: number;
  target?: string;
  actor?: string;
  channel?: string;
  guild?: string;
  chunks: Array<{ item: string; media: Media; bytes: Uint8Array }>;
  emitChunk: (media: Media, bytes: Uint8Array, item?: string) => Promise<void>;
};

export type CapabilityHandler = (
  value: Json | undefined,
  ctx: CapabilityContext,
) => Promise<Json | undefined>;

export type Capability = {
  name: string;
  doc: string;
  handler: CapabilityHandler;
};

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, Capability>();

  register(cap: Capability): void {
    this.capabilities.set(cap.name, cap);
  }

  declarations(names?: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    const targetNames = names ?? [...this.capabilities.keys()];
    for (const name of targetNames) {
      const cap = this.capabilities.get(name);
      if (cap) out[name] = cap.doc;
    }
    return out;
  }

  async invoke(
    name: string,
    value: Json | undefined,
    ctx: CapabilityContext,
    policy: Policy,
  ): Promise<Json | undefined> {
    const cap = this.capabilities.get(name);
    if (!cap) throw new Error(`unknown capability: ${name}`);
    const decision = await policy.evaluate({
      capability: name,
      parentCallId: ctx.parentCallId,
      target: ctx.target,
      actor: ctx.actor,
      channel: ctx.channel,
      guild: ctx.guild,
      value,
    });
    if (!decision.allow) {
      throw new Error(decision.reason ?? `policy denied capability: ${name}`);
    }
    return await cap.handler(value, ctx);
  }
}

export function registerDefaultCapabilities(registry: CapabilityRegistry): void {
  registry.register({
    name: "time/now",
    doc: "Return current UTC timestamp in ISO-8601 and epoch milliseconds.",
    handler: () => {
      const now = Date.now();
      return Promise.resolve({ iso: new Date(now).toISOString(), epoch_ms: now });
    },
  });

  registry.register({
    name: "http/fetch",
    doc: "Perform a policy-checked HTTP request ({ url, method?, headers?, body? }) returning status and body chunk.",
    handler: async (value, ctx) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("http/fetch expects { url, method?, headers?, body? }");
      }
      const req = value as Record<string, Json>;
      if (typeof req.url !== "string" || !(req.url.startsWith("http://") || req.url.startsWith("https://"))) {
        throw new Error("http/fetch requires an http(s) url");
      }
      const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
      const headers: Record<string, string> = {};
      if (req.headers && typeof req.headers === "object" && !Array.isArray(req.headers)) {
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers[k] = v;
        }
      }
      const body = typeof req.body === "string" ? req.body : undefined;
      const res = await fetch(req.url, { method, headers, body });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const contentType = res.headers.get("content-type") ?? "application/octet-stream";
      await ctx.emitChunk({ mime: contentType, disposition: "inline" }, bytes, "response");
      return { status: res.status, ok: res.ok, content_type: contentType, bytes: bytes.byteLength };
    },
  });
}

export function registerDiscordCapabilities(registry: CapabilityRegistry, token: string): void {
  const auth = { authorization: `Bot ${token}` };

  registry.register({
    name: "discord/send",
    doc: "Send a Discord message ({ channel?, content, reply_to? }).",
    handler: async (value, ctx) => {
      const req = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, Json>;
      const channel = typeof req.channel === "string" ? req.channel : ctx.channel;
      if (!channel) throw new Error("discord/send requires channel");
      if (typeof req.content !== "string" || !req.content.trim()) throw new Error("discord/send requires non-empty content");
      const body: Record<string, unknown> = { content: req.content.slice(0, 2000) };
      if (typeof req.reply_to === "string") {
        body.message_reference = { message_id: req.reply_to, fail_if_not_exists: false };
      }
      const res = await fetch(`${DISCORD_API}/channels/${channel}/messages`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`discord/send failed (HTTP ${res.status})`);
      const msg = await res.json() as { id: string; channel_id: string };
      return { id: msg.id, channel: msg.channel_id };
    },
  });

  registry.register({
    name: "discord/react",
    doc: "Add a reaction emoji to a Discord message ({ channel?, message_id, emoji }).",
    handler: async (value, ctx) => {
      const req = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, Json>;
      const channel = typeof req.channel === "string" ? req.channel : ctx.channel;
      if (!channel || typeof req.message_id !== "string" || typeof req.emoji !== "string") {
        throw new Error("discord/react requires channel, message_id, and emoji");
      }
      const res = await fetch(
        `${DISCORD_API}/channels/${channel}/messages/${req.message_id}/reactions/${encodeURIComponent(req.emoji)}/@me`,
        { method: "PUT", headers: auth },
      );
      if (!res.ok) throw new Error(`discord/react failed (HTTP ${res.status})`);
      return { ok: true };
    },
  });

  registry.register({
    name: "discord/history",
    doc: "Fetch recent Discord messages in a channel ({ channel?, limit?, before?, after? }).",
    handler: async (value, ctx) => {
      const req = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, Json>;
      const channel = typeof req.channel === "string" ? req.channel : ctx.channel;
      if (!channel) throw new Error("discord/history requires channel");
      const limit = typeof req.limit === "number" ? Math.min(Math.max(1, Math.floor(req.limit)), 50) : 20;
      const qs = new URLSearchParams({ limit: String(limit) });
      if (typeof req.before === "string") qs.set("before", req.before);
      if (typeof req.after === "string") qs.set("after", req.after);
      const res = await fetch(`${DISCORD_API}/channels/${channel}/messages?${qs}`, { headers: auth });
      if (!res.ok) throw new Error(`discord/history failed (HTTP ${res.status})`);
      const msgs = await res.json() as Array<{ id: string; content: string; timestamp: string; author: { id: string; username: string } }>;
      return msgs.map((m) => ({
        id: m.id,
        author: m.author.username,
        author_id: m.author.id,
        content: m.content,
        timestamp: m.timestamp,
      }));
    },
  });

  registry.register({
    name: "discord/thread",
    doc: "Create a public Discord thread ({ channel?, message_id?, name, auto_archive_duration? }).",
    handler: async (value, ctx) => {
      const req = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, Json>;
      const channel = typeof req.channel === "string" ? req.channel : ctx.channel;
      if (!channel || typeof req.name !== "string" || !req.name.trim()) {
        throw new Error("discord/thread requires channel and name");
      }
      const path = typeof req.message_id === "string"
        ? `/channels/${channel}/messages/${req.message_id}/threads`
        : `/channels/${channel}/threads`;
      const body: Record<string, unknown> = {
        name: req.name.slice(0, 100),
        auto_archive_duration: typeof req.auto_archive_duration === "number" ? req.auto_archive_duration : 1440,
      };
      if (typeof req.message_id !== "string") body.type = 11; // PUBLIC_THREAD
      const res = await fetch(`${DISCORD_API}${path}`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`discord/thread failed (HTTP ${res.status})`);
      const th = await res.json() as { id: string; name: string };
      return { id: th.id, name: th.name };
    },
  });
}
