import { loadOpenRouterKey } from "./auth.ts";

const MAXIMUM_BYTES = 8 * 1024 * 1024;
type Grant = { models: ReadonlySet<string>; requests: Set<AbortController> };

export class ModelProxy {
  readonly #grants = new Map<string, Grant>();
  readonly #server: Deno.HttpServer;
  readonly #origin: string;

  constructor() {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#handle(request),
    );
    this.#origin = `http://127.0.0.1:${(this.#server.addr as Deno.NetAddr).port}`;
  }

  grant(models: ReadonlySet<string>): { config: { origin: string; token: string }; revoke: () => void } {
    const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const grant: Grant = { models: new Set(models), requests: new Set() };
    this.#grants.set(token, grant);
    return {
      config: { origin: this.#origin, token },
      revoke: () => {
        this.#grants.delete(token);
        for (const controller of grant.requests) controller.abort();
      },
    };
  }

  async close(): Promise<void> {
    for (const grant of this.#grants.values()) {
      for (const controller of grant.requests) controller.abort();
    }
    this.#grants.clear();
    await this.#server.shutdown();
  }

  async #handle(request: Request): Promise<Response> {
    const authorization = request.headers.get("authorization");
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const grant = this.#grants.get(token);
    if (!grant) return new Response(null, { status: 401 });
    const path = new URL(request.url).pathname;
    if (
      !(request.method === "POST" && path === "/v1/chat/completions" ||
        request.method === "GET" && path === "/v1/models")
    ) {
      return new Response(null, { status: 404 });
    }
    const controller = new AbortController();
    grant.requests.add(controller);
    let streaming = false;
    try {
      if (request.method === "GET") {
        const response = await fetch("https://openrouter.ai/api/v1/models", {
          redirect: "error",
          signal: AbortSignal.any([request.signal, controller.signal]),
          headers: { authorization: `Bearer ${await loadOpenRouterKey()}` },
        });
        if (!response.ok || !response.body) throw new Error(`OpenRouter catalog failed: HTTP ${response.status}`);
        const chunks: Uint8Array[] = [];
        let length = 0;
        for await (const chunk of response.body) {
          length += chunk.length;
          if (length > MAXIMUM_BYTES) {
            controller.abort();
            throw new Error("OpenRouter catalog exceeds byte limit");
          }
          chunks.push(chunk);
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (!Array.isArray(catalog.data)) throw new Error("invalid OpenRouter catalog");
        if (!this.#grants.has(token)) return new Response(null, { status: 401 });
        return Response.json({
          data: catalog.data.filter((model: { id: string }) => grant.models.has(`openrouter:${model.id}`)),
        });
      }
      let length = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of request.body ?? []) {
        length += chunk.length;
        if (length > MAXIMUM_BYTES) return new Response(null, { status: 413 });
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return new Response(null, { status: 400 });
      const body = value as Record<string, unknown>;
      if (
        typeof body.model !== "string" || !grant.models.has(`openrouter:${body.model}`) ||
        body.stream !== true || !Array.isArray(body.messages) || !Array.isArray(body.tools) ||
        !Number.isSafeInteger(body.max_tokens) || (body.max_tokens as number) < 1 ||
        (body.max_tokens as number) > 8192
      ) return new Response(null, { status: 403 });
      if (!this.#grants.has(token)) return new Response(null, { status: 401 });
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([request.signal, controller.signal]),
        headers: {
          authorization: `Bearer ${await loadOpenRouterKey()}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: bytes,
      });
      if (!response.body) throw new Error("OpenRouter response has no body");
      const reader = response.body.getReader();
      let received = 0;
      const bounded = new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const next = await reader.read();
            if (next.done) {
              grant.requests.delete(controller);
              output.close();
              return;
            }
            received += next.value.length;
            if (received > MAXIMUM_BYTES) throw new Error("OpenRouter response exceeds byte limit");
            output.enqueue(next.value);
          } catch (error) {
            grant.requests.delete(controller);
            controller.abort();
            output.error(error);
          }
        },
        async cancel(reason) {
          grant.requests.delete(controller);
          controller.abort();
          await reader.cancel(reason);
        },
      });
      streaming = true;
      return new Response(bounded, {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "application/octet-stream" },
      });
    } catch (error) {
      return Response.json({ error: { message: error instanceof Error ? error.message : String(error) } }, {
        status: 502,
      });
    } finally {
      if (!streaming) grant.requests.delete(controller);
    }
  }
}
