import type { Json } from "@portable-agents/sdk";
import { extensionForMime, splitDiscordMessage } from "./format.ts";
import { type AgentHost, type CallMediaInput, type CommandSpec, type CompletedItem, type JsonSchema } from "./host.ts";
import type { Policy } from "./policy.ts";
import type { SyncStore } from "./sync.ts";

const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";

// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DEFAULT_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const MAX_REPLY_MAP = 1000;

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
  author: { id: string; username: string; bot?: boolean };
  member?: { roles?: string[] };
  mentions?: Array<{ id: string }>;
  attachments?: DiscordAttachment[];
};

type DiscordInteraction = {
  id: string;
  type: number;
  token: string;
  application_id: string;
  channel_id?: string;
  guild_id?: string;
  member?: { user: { id: string; username: string }; roles?: string[] };
  user?: { id: string; username: string };
  data?: {
    name: string;
    options?: Array<{ name: string; value: string | number | boolean }>;
  };
};

export type DiscordAdapterOptions = {
  token: string;
  hosts: Map<string, AgentHost>;
  policy: Policy;
  sync: SyncStore;
  allowedChannels?: Set<string>;
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const textEncoder = new TextEncoder();

type FlatOption = { path: string; name: string; schema: JsonSchema };

function flattenSchemaOptions(schema: JsonSchema | undefined, allowed?: string[], prefix = ""): FlatOption[] {
  if (!schema?.properties) return [];
  const out: FlatOption[] = [];
  for (const [k, prop] of Object.entries(schema.properties)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (prop.type === "object" && prop.properties) {
      out.push(...flattenSchemaOptions(prop, allowed, path));
      continue;
    }
    if (allowed && allowed.length > 0 && !allowed.includes(path)) continue;
    const name = path.replaceAll(".", "-");
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) continue;
    if (prop.type === "string" || prop.type === "integer" || prop.type === "boolean") {
      out.push({ path, name, schema: prop });
    }
  }
  return out;
}

function setNestedPath(target: Record<string, Json>, path: string, val: Json): void {
  const parts = path.split(".");
  let cur: Record<string, Json> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    const next = cur[p];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cur[p] = {};
    }
    cur = cur[p] as Record<string, Json>;
  }
  cur[parts[parts.length - 1]] = val;
}

function mergeConfig(base: Record<string, Json> | undefined, overrides: Record<string, Json> | undefined, extra: Record<string, Json> = {}): Record<string, Json> {
  const out: Record<string, Json> = structuredClone(base ?? {});
  if (overrides) {
    for (const [path, val] of Object.entries(overrides)) {
      setNestedPath(out, path, val);
    }
  }
  return { ...out, ...extra };
}

export class DiscordAdapter {
  private readonly optionPaths = new Map<string, string>();
  private readonly userOverrides = new Map<string, Record<string, Json>>();
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private botUserId: string | null = null;
  private applicationId: string | null = null;
  private stopped = false;
  private readonly itemReplyMap = new Map<string, string>();
  private commandsRegistered = false;

  constructor(private readonly opts: DiscordAdapterOptions) {}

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

  private rememberItem(item: string, discordMessageId: string): void {
    if (!item) return;
    if (this.itemReplyMap.has(item)) this.itemReplyMap.delete(item);
    this.itemReplyMap.set(item, discordMessageId);
    if (this.itemReplyMap.size > MAX_REPLY_MAP) {
      const oldest = this.itemReplyMap.keys().next().value;
      if (oldest !== undefined) this.itemReplyMap.delete(oldest);
    }
  }

  private resolveReply(reply: string | undefined, fallback: string): string {
    if (!reply) return fallback;
    return this.itemReplyMap.get(reply) ?? reply;
  }

  private connect(): void {
    const url = this.resumeUrl ?? DISCORD_GATEWAY;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onmessage = (ev) => {
      const payload = JSON.parse(String(ev.data)) as {
        op: number;
        s?: number | null;
        t?: string | null;
        d?: unknown;
      };
      if (typeof payload.s === "number") this.seq = payload.s;

      if (payload.op === 10) {
        const d = payload.d as { heartbeat_interval: number };
        this.startHeartbeat(d.heartbeat_interval);
        if (this.sessionId && this.seq !== null) {
          this.sendGateway({
            op: 6,
            d: { token: this.opts.token, session_id: this.sessionId, seq: this.seq },
          });
        } else {
          this.identify();
        }
      } else if (payload.op === 1) {
        this.sendGateway({ op: 1, d: this.seq });
      } else if (payload.op === 7) {
        ws.close(4000, "reconnect");
      } else if (payload.op === 9) {
        // Invalid session: clear resume state unless resumable
        if (!payload.d) {
          this.sessionId = null;
          this.resumeUrl = null;
          this.seq = null;
        }
        ws.close(4000, "invalid session");
      } else if (payload.op === 0) {
        if (payload.t === "READY") {
          const d = payload.d as {
            session_id: string;
            resume_gateway_url?: string;
            user: { id: string; username: string };
            application?: { id: string };
          };
          this.sessionId = d.session_id;
          this.resumeUrl = d.resume_gateway_url
            ? `${d.resume_gateway_url.replace(/\/$/, "")}/?v=10&encoding=json`
            : null;
          this.botUserId = d.user.id;
          this.applicationId = d.application?.id ?? null;
          console.log(`[discord] ready as ${d.user.username} (${d.user.id})`);
          void this.onReady();
        } else if (payload.t === "MESSAGE_CREATE") {
          void this.onMessageCreate(payload.d as DiscordMessage);
        } else if (payload.t === "INTERACTION_CREATE") {
          void this.onInteractionCreate(payload.d as DiscordInteraction);
        }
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

  private async onReady(): Promise<void> {
    if (!this.commandsRegistered && this.applicationId) {
      this.commandsRegistered = true;
      await this.discoverAndRegisterCommands(this.applicationId);
    }
    await this.catchUpTrackedChannels();
  }

  private async discoverAndRegisterCommands(appId: string): Promise<void> {
    const typeMap: Record<string, number> = { string: 3, integer: 4, boolean: 5 };
    const callSpecs = new Map<string, CommandSpec>();
    const agentOpts = new Map<string, FlatOption>();

    for (const host of this.opts.hosts.values()) {
      const schema: JsonSchema | null = await host.readSchema();
      if (schema) {
        for (const opt of flattenSchemaOptions(schema, host.opts.allowedOptions)) {
          if (!agentOpts.has(opt.name)) {
            agentOpts.set(opt.name, opt);
            this.optionPaths.set(opt.name, opt.path);
          }
        }
      }
      const cmds = await host.readCommands();
      if (cmds) {
        for (const [name, spec] of Object.entries(cmds)) {
          if (name === "agent" || name === "reset") continue;
          if (!callSpecs.has(name)) callSpecs.set(name, spec);
        }
      }
    }

    const defs: Record<string, unknown>[] = [];
    for (const [name, spec] of callSpecs.entries()) {
      const opts = flattenSchemaOptions(spec.schema).slice(0, 25).map((opt) => ({
        type: typeMap[opt.schema.type ?? "string"] ?? 3,
        name: opt.name,
        description: (opt.schema.description ?? opt.path).slice(0, 100),
        ...(opt.schema.minimum !== undefined ? { min_value: opt.schema.minimum } : {}),
        ...(opt.schema.maximum !== undefined ? { max_value: opt.schema.maximum } : {}),
      }));
      defs.push({
        name,
        description: (spec.description ?? name).slice(0, 100),
        contexts: [0, 1, 2],
        options: opts,
      });
    }

    defs.push({
      name: "agent",
      description: "Invoke the agent or override personal invocation settings",
      contexts: [0, 1, 2],
      options: [
        { type: 3, name: "prompt", description: "Input text for the agent" },
        ...[...agentOpts.values()].slice(0, 24).map((opt) => ({
          type: typeMap[opt.schema.type ?? "string"] ?? 3,
          name: opt.name,
          description: (opt.schema.description ?? opt.path).slice(0, 100),
          ...(opt.schema.minimum !== undefined ? { min_value: opt.schema.minimum } : {}),
          ...(opt.schema.maximum !== undefined ? { max_value: opt.schema.maximum } : {}),
        })),
      ],
    });
    defs.push({
      name: "reset",
      description: "Clear personal /agent setting overrides",
      contexts: [0, 1, 2],
      options: [],
    });

    const res = await fetch(`${DISCORD_API}/applications/${appId}/commands`, {
      method: "PUT",
      headers: {
        authorization: `Bot ${this.opts.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(defs),
    });
    if (res.ok) {
      console.log(`[discord] registered ${defs.length} slash command(s): ${defs.map((d) => "/" + String(d.name)).join(", ")}`);
    } else {
      console.error(`[discord] slash command registration failed (${res.status}): ${await res.text()}`);
    }
  }

  private async catchUpTrackedChannels(): Promise<void> {
    const rows = this.opts.sync.listAll();
    for (const row of rows) {
      if (!row.source.startsWith("discord:channel:")) continue;
      const channelId = row.source.slice("discord:channel:".length);
      const host = this.opts.hosts.get(row.destination);
      if (!host) continue;
      if (this.opts.allowedChannels && this.opts.allowedChannels.size > 0 && !this.opts.allowedChannels.has(channelId)) {
        continue;
      }
      await this.opts.sync.withLock(row.source, row.destination, async () => {
        const cursor = this.opts.sync.getCursor(row.source, row.destination);
        if (!cursor) return;
        const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages?after=${cursor}&limit=50`, {
          headers: { authorization: `Bot ${this.opts.token}` },
        });
        if (!res.ok) return;
        const missed = (await res.json() as DiscordMessage[])
          .filter((m) => !m.author.bot && BigInt(m.id) > BigInt(cursor))
          .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        for (const m of missed) {
          await this.deliverToHost(host, row.source, m, true);
        }
      });
    }
  }

  private async onMessageCreate(msg: DiscordMessage): Promise<void> {
    if (msg.author.bot) return;
    if (this.opts.allowedChannels && this.opts.allowedChannels.size > 0 && !this.opts.allowedChannels.has(msg.channel_id)) {
      return;
    }

    const sourceKey = `discord:channel:${msg.channel_id}`;
    const mentioned = Boolean(
      this.botUserId && msg.mentions?.some((u) => u.id === this.botUserId),
    );
    const route = await this.opts.policy.dispatch({
      source: sourceKey,
      channel: msg.channel_id,
      guild: msg.guild_id ?? null,
      author: {
        id: msg.author.id,
        username: msg.author.username,
        roles: msg.member?.roles,
      },
      dm: !msg.guild_id,
      mentioned,
    });
    if (!route.target) return;
    const host = this.opts.hosts.get(route.target);
    if (!host) {
      console.error(`[discord] routed to unknown target '${route.target}'`);
      return;
    }

    await this.opts.sync.withLock(sourceKey, host.id, async () => {
      const prevCursor = this.opts.sync.getCursor(sourceKey, host.id);
      if (prevCursor && BigInt(msg.id) <= BigInt(prevCursor)) return;
      await this.deliverToHost(host, sourceKey, msg, false);
    });
  }

  private async deliverToHost(
    host: AgentHost,
    sourceKey: string,
    msg: DiscordMessage,
    admitOnly: boolean,
  ): Promise<void> {
    const chunks: CallMediaInput[] = [];
    if (msg.attachments) {
      for (const att of msg.attachments) {
        if (att.size > 8 * 1024 * 1024) continue;
        try {
          const res = await fetch(att.url);
          if (!res.ok) continue;
          chunks.push({
            item: att.filename,
            media: { mime: att.content_type ?? "application/octet-stream", disposition: "attachment", filename: att.filename },
            bytes: new Uint8Array(await res.arrayBuffer()),
          });
        } catch (err) {
          console.error(`[discord] attachment download failed (${att.filename}):`, err);
        }
      }
    }

    const stopTyping = admitOnly ? () => {} : this.startTyping(msg.channel_id);
    let deliveryQueue = Promise.resolve();

    try {
      chunks.push({
        media: { mime: "text/plain", disposition: "inline" },
        bytes: textEncoder.encode(msg.content),
      });
      const cfg = mergeConfig(host.opts.baseConfig, this.userOverrides.get(msg.author.id));
      await host.call({
        actor: msg.author.id,
        channel: msg.channel_id,
        guild: msg.guild_id,
        value: cfg,
        chunks,
        onEmit: (item) => {
          deliveryQueue = deliveryQueue.then(() =>
            this.deliverItem(msg.channel_id, item, msg.id),
          );
          return deliveryQueue;
        },
      });
      await deliveryQueue;
      this.opts.sync.setCursor(sourceKey, host.id, msg.id);
    } catch (err) {
      if (!admitOnly) {
        const rendered = this.renderError(err);
        await this.postMessage(msg.channel_id, rendered, msg.id);
      } else {
        console.error(`[discord] catch-up admit failed for ${msg.id}:`, err);
      }
    } finally {
      stopTyping();
    }
  }

  private async onInteractionCreate(inter: DiscordInteraction): Promise<void> {
    if (inter.type !== 2 || !inter.data) return;
    const channelId = inter.channel_id ?? "dm";
    const user = inter.member?.user ?? inter.user;
    if (!user) return;

    // Acknowledge immediately with deferred reply (type 5)
    await fetch(`${DISCORD_API}/interactions/${inter.id}/${inter.token}/callback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: 5 }),
    });

    const sourceKey = `discord:channel:${channelId}`;
    const route = await this.opts.policy.dispatch({
      source: sourceKey,
      channel: channelId,
      guild: inter.guild_id ?? null,
      author: { id: user.id, username: user.username, roles: inter.member?.roles },
      dm: !inter.guild_id,
      mentioned: true,
      command: inter.data.name,
    });
    const host = route.target ? this.opts.hosts.get(route.target) : undefined;
    if (!host) {
      await this.editInteractionReply(inter, route.reason ?? "No authorized agent target for this channel.");
      return;
    }

    const cmdName = inter.data.name;
    if (cmdName === "reset") {
      this.userOverrides.delete(user.id);
      await this.editInteractionReply(inter, "Cleared personal /agent setting overrides.");
      return;
    }

    const emitted: string[] = [];
    try {
      let val: Json | undefined;
      if (cmdName === "agent") {
        let promptText: string | undefined;
        const cur = { ...(this.userOverrides.get(user.id) ?? {}) };
        for (const opt of inter.data.options ?? []) {
          if (opt.name === "prompt" && typeof opt.value === "string") {
            promptText = opt.value;
          } else {
            const path = this.optionPaths.get(opt.name) ?? opt.name;
            cur[path] = opt.value;
          }
        }
        this.userOverrides.set(user.id, cur);
        if (!promptText) {
          await this.editInteractionReply(inter, `Updated settings: \`${JSON.stringify(cur)}\``);
          return;
        }
        const cfg = mergeConfig(host.opts.baseConfig, cur);
        val = await host.call({
          actor: user.id,
          channel: channelId,
          guild: inter.guild_id,
          value: cfg,
          chunks: [{ media: { mime: "text/plain", disposition: "inline" }, bytes: textEncoder.encode(promptText) }],
          onEmit: (item) => {
            if (item.media.mime.startsWith("text/")) {
              emitted.push(utf8Decoder.decode(item.bytes));
            }
          },
        });
      } else {
        const flags: Record<string, string | number | boolean> = {};
        for (const opt of inter.data.options ?? []) {
          if (typeof opt.value === "string" || typeof opt.value === "number" || typeof opt.value === "boolean") {
            flags[opt.name] = opt.value;
          }
        }
        val = await host.runCommand(cmdName, flags);
      }
      const text = emitted.length > 0
        ? emitted.join("\n\n")
        : (typeof val === "string" ? val : JSON.stringify(val ?? "ok"));
      await this.editInteractionReply(inter, text);
    } catch (err) {
      await this.editInteractionReply(inter, this.renderError(err));
    }
  }

  private async editInteractionReply(inter: DiscordInteraction, content: string): Promise<void> {
    const parts = splitDiscordMessage(content);
    const first = parts[0] ?? "(empty response)";
    await fetch(`${DISCORD_API}/webhooks/${inter.application_id}/${inter.token}/messages/@original`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: first }),
    });
    for (let i = 1; i < parts.length; i++) {
      await fetch(`${DISCORD_API}/webhooks/${inter.application_id}/${inter.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: parts[i] }),
      });
    }
  }

  private renderError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    return `**Error:** ${msg}`;
  }

  private startTyping(channelId: string): () => void {
    const fire = () => {
      void fetch(`${DISCORD_API}/channels/${channelId}/typing`, {
        method: "POST",
        headers: { authorization: `Bot ${this.opts.token}` },
      }).catch(() => {});
    };
    fire();
    const timer = setInterval(fire, 8000);
    return () => clearInterval(timer);
  }

  private async deliverItem(
    channelId: string,
    item: CompletedItem,
    fallbackReplyId: string,
  ): Promise<void> {
    const replyTo = fallbackReplyId;
    const disposition = item.media.disposition ?? "inline";
    if (disposition === "inline" && item.media.mime.startsWith("text/")) {
      const text = utf8Decoder.decode(item.bytes);
      const parts = splitDiscordMessage(text);
      for (let i = 0; i < parts.length; i++) {
        const postedId = await this.postMessage(channelId, parts[i], i === 0 ? replyTo : undefined);
        if (i === 0 && postedId) this.rememberItem(item.item, postedId);
      }
      return;
    }

    const filename = item.media.filename || (item.item && item.item.length > 0
      ? item.item
      : `output.${extensionForMime(item.media.mime)}`);
    const postedId = await this.postAttachment(channelId, filename, item.media.mime, item.bytes, replyTo);
    if (postedId) this.rememberItem(item.item, postedId);
  }

  private async postMessage(
    channelId: string,
    content: string,
    replyTo?: string,
  ): Promise<string | null> {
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
      return null;
    }
    const posted = await res.json() as { id?: string };
    return posted.id ?? null;
  }

  private async postAttachment(
    channelId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
    replyTo?: string,
  ): Promise<string | null> {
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
      return null;
    }
    const posted = await res.json() as { id?: string };
    return posted.id ?? null;
  }
}
