import type { Json } from "@portable-agents/sdk";

export type PolicyInput = {
  capability: string;
  parentCallId: number;
  actor?: string;
  channel?: string;
  value?: Json;
};

export type PolicyDecision = {
  allow: boolean;
  reason?: string;
};

export interface Policy {
  evaluate(input: PolicyInput): Promise<PolicyDecision>;
}

export class StaticPolicy implements Policy {
  constructor(private readonly defaultAllow: boolean) {}

  evaluate(input: PolicyInput): Promise<PolicyDecision> {
    return Promise.resolve(
      this.defaultAllow
        ? { allow: true }
        : { allow: false, reason: `denied by default policy: ${input.capability}` },
    );
  }
}

export class OpaPolicy implements Policy {
  constructor(
    private readonly decisionUrl: string,
    private readonly timeoutMs = 3000,
  ) {}

  async evaluate(input: PolicyInput): Promise<PolicyDecision> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.decisionUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { allow: false, reason: `OPA HTTP ${res.status}` };
      }
      const body = (await res.json()) as {
        result?: boolean | { allow?: boolean; reason?: string };
      };
      if (typeof body.result === "boolean") {
        return { allow: body.result, reason: body.result ? undefined : "denied by OPA" };
      }
      if (body.result && typeof body.result === "object") {
        const allow = Boolean(body.result.allow);
        return {
          allow,
          reason: allow ? undefined : body.result.reason ?? "denied by OPA",
        };
      }
      return { allow: false, reason: "malformed OPA decision response" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { allow: false, reason: `OPA request failed: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createPolicy(opaUrl: string | undefined, defaultMode: string): Policy {
  if (opaUrl) {
    return new OpaPolicy(opaUrl);
  }
  return new StaticPolicy(defaultMode.toLowerCase() !== "deny");
}
