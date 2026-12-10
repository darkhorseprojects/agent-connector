import type { Declaration, Json, Media } from "@portable-agents/sdk";
import type { Policy } from "./policy.ts";

export type CapabilityContext = {
  parentCallId: number;
  callId: number;
  actor?: string;
  channel?: string;
  emitChunk: (media: Media, bytes: Uint8Array, item?: string) => Promise<void>;
};

export type CapabilityHandler = (
  value: Json | undefined,
  ctx: CapabilityContext,
) => Promise<Json | undefined>;

export type Capability = {
  name: string;
  declaration: Declaration;
  handler: CapabilityHandler;
};

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, Capability>();

  register(cap: Capability): void {
    this.capabilities.set(cap.name, cap);
  }

  declarations(names?: string[]): Record<string, Declaration> {
    const out: Record<string, Declaration> = {};
    const targetNames = names ?? [...this.capabilities.keys()];
    for (const name of targetNames) {
      const cap = this.capabilities.get(name);
      if (cap) out[name] = cap.declaration;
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
    if (!cap) {
      throw new Error(`unknown capability: ${name}`);
    }
    const decision = await policy.evaluate({
      capability: name,
      parentCallId: ctx.parentCallId,
      actor: ctx.actor,
      channel: ctx.channel,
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
    declaration: {
      doc: "Return current UTC timestamp in ISO-8601 and epoch milliseconds.",
    },
    handler: () => {
      const now = Date.now();
      return Promise.resolve({
        iso: new Date(now).toISOString(),
        epoch_ms: now,
      });
    },
  });

  registry.register({
    name: "http/fetch",
    declaration: {
      doc: "Perform a policy-checked HTTP GET/POST request and return status, headers, and body bytes as a chunk.",
      mime: "application/octet-stream",
      disposition: "inline",
    },
    handler: async (value, ctx) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("http/fetch expects an object with { url, method?, headers?, body? }");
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
      await ctx.emitChunk(
        { mime: contentType, disposition: "inline" },
        bytes,
        "response",
      );
      return {
        status: res.status,
        ok: res.ok,
        content_type: contentType,
        bytes: bytes.byteLength,
      };
    },
  });
}
