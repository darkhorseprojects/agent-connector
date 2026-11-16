import { Decision, type Source } from "./config.ts";

export class Policy {
  constructor(readonly url: URL) {
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("OPA_URL must use HTTP or HTTPS");
  }
  async query(rule: "invoke" | "allow", input: unknown, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(new URL(`/v1/data/agc/${rule}`, this.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input }),
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error(`OPA ${rule}: HTTP ${response.status}`);
    const body = await response.json();
    if (!body || typeof body !== "object" || !Object.hasOwn(body, "result")) {
      throw new Error(`OPA ${rule} returned no decision`);
    }
    return body.result;
  }
  async select(source: Source, signal: AbortSignal) {
    return Decision.nullable().parse(await this.query("invoke", source, signal));
  }
  async authorize(
    decision: Decision,
    source: Source,
    operation: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) {
    if (
      await this.query("allow", {
        invocation: source,
        policy: decision.policy,
        settings: decision.settings,
        operation,
      }, signal) !== true
    ) throw new Error("Invocation authority changed or operation denied");
  }
}
