import type { Json } from "@portable-agents/sdk";
import type { RouteTable } from "./config.ts";

export type DispatchInput = {
  source: string;
  channel: string;
  guild?: string | null;
  author: { id: string; username: string; roles?: string[] };
  dm: boolean;
  mentioned: boolean;
  command?: string;
};

export type DispatchDecision = {
  target: string | null;
  reason?: string;
};

export type PolicyInput = {
  capability: string;
  parentCallId: number;
  target?: string;
  actor?: string;
  channel?: string;
  guild?: string;
  value?: Json;
};

export type PolicyDecision = {
  allow: boolean;
  reason?: string;
};

export interface Policy {
  dispatch(input: DispatchInput): Promise<DispatchDecision>;
  evaluate(input: PolicyInput): Promise<PolicyDecision>;
}

export class StaticPolicy implements Policy {
  constructor(
    private readonly defaultAllow: boolean,
    private readonly defaultTarget: string | undefined,
    private readonly routes?: RouteTable,
  ) {}

  dispatch(input: DispatchInput): Promise<DispatchDecision> {
    const r = this.routes;
    const byMember = r?.members?.[input.author.id];
    if (byMember) return Promise.resolve({ target: byMember });
    const byChannel = r?.channels?.[input.channel];
    if (byChannel) return Promise.resolve({ target: byChannel });
    const byGuild = input.guild ? r?.guilds?.[input.guild] : undefined;
    if (byGuild) return Promise.resolve({ target: byGuild });
    if (this.defaultTarget) return Promise.resolve({ target: this.defaultTarget });
    return Promise.resolve({ target: null, reason: "no matching route or default target" });
  }

  evaluate(input: PolicyInput): Promise<PolicyDecision> {
    return Promise.resolve(
      this.defaultAllow
        ? { allow: true }
        : { allow: false, reason: `denied by default policy: ${input.capability}` },
    );
  }
}

export class OpaPolicy implements Policy {
  private readonly baseUrl: string;

  constructor(
    opaUrl: string,
    private readonly fallback: StaticPolicy,
    private readonly timeoutMs = 3000,
  ) {
    this.baseUrl = opaUrl.replace(/\/+$/, "");
  }

  private async query(rule: "dispatch" | "allow", input: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const url = this.baseUrl.includes("/v1/data/")
      ? (rule === "allow" ? this.baseUrl : this.baseUrl.replace(/\/allow$/, "/dispatch"))
      : `${this.baseUrl}/v1/data/agc/${rule}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`OPA ${rule} HTTP ${res.status}`);
      const body = (await res.json()) as { result?: unknown };
      return body.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async dispatch(input: DispatchInput): Promise<DispatchDecision> {
    try {
      const result = await this.query("dispatch", input);
      if (result === null || result === false) return { target: null, reason: "denied by OPA dispatch" };
      if (typeof result === "string") return { target: result };
      if (result && typeof result === "object") {
        const obj = result as { target?: unknown; reason?: unknown };
        if (typeof obj.target === "string") return { target: obj.target };
        if (obj.target === null) return { target: null, reason: typeof obj.reason === "string" ? obj.reason : "denied by OPA" };
      }
      return await this.fallback.dispatch(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { target: null, reason: `OPA dispatch failed: ${msg}` };
    }
  }

  async evaluate(input: PolicyInput): Promise<PolicyDecision> {
    try {
      const result = await this.query("allow", input);
      if (typeof result === "boolean") {
        return { allow: result, reason: result ? undefined : "denied by OPA" };
      }
      if (result && typeof result === "object") {
        const obj = result as { allow?: unknown; reason?: unknown };
        const allow = Boolean(obj.allow);
        return { allow, reason: allow ? undefined : (typeof obj.reason === "string" ? obj.reason : "denied by OPA") };
      }
      return { allow: false, reason: "malformed OPA decision response" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { allow: false, reason: `OPA request failed: ${msg}` };
    }
  }
}

export function createPolicy(opts: {
  opaUrl?: string;
  defaultMode?: string;
  defaultTarget?: string;
  routes?: RouteTable;
}): Policy {
  const fallback = new StaticPolicy(
    (opts.defaultMode ?? "allow").toLowerCase() !== "deny",
    opts.defaultTarget,
    opts.routes,
  );
  return opts.opaUrl ? new OpaPolicy(opts.opaUrl, fallback) : fallback;
}
