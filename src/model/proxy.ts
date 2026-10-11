import { ByteSliceStream } from "@std/streams/byte-slice-stream";

const MAXIMUM_BYTES = 8 * 1024 * 1024;
type Grant = { models: Map<string, number | null>; controller: AbortController; timer?: ReturnType<typeof setTimeout> };

export class ModelProxy {
  readonly #grants = new Map<string, Grant>();
  readonly #server: Deno.HttpServer;
  readonly #origin: string;

  constructor(readonly key: string) {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#handle(request),
    );
    this.#origin = `http://127.0.0.1:${(this.#server.addr as Deno.NetAddr).port}`;
  }

  grant(
    models: ReadonlySet<string>,
    lifetimeMs: number,
  ): { config: { origin: string; token: string }; revoke: () => void } {
    const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const grant: Grant = {
      models: new Map([...models].map((model) => [model, null])),
      controller: new AbortController(),
    };
    this.#grants.set(token, grant);
    grant.timer = setTimeout(() => {
      this.#grants.delete(token);
      grant.controller.abort();
    }, lifetimeMs);
    return {
      config: { origin: this.#origin, token },
      revoke: () => {
        clearTimeout(grant.timer);
        this.#grants.delete(token);
        grant.controller.abort();
      },
    };
  }

  async close(): Promise<void> {
    for (const grant of this.#grants.values()) {
      clearTimeout(grant.timer);
      grant.controller.abort();
    }
    this.#grants.clear();
    await this.#server.shutdown();
  }

  async #handle(request: Request): Promise<Response> {
    const authorization = request.headers.get("authorization");
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const grant = this.#grants.get(token);
    if (!grant) return new Response(null, { status: 401 });
    const url = new URL(request.url);
    const path = url.pathname;
    if (
      !(request.method === "POST" && (path === "/v1/chat/completions" || path === "/v1/rerank") ||
        request.method === "GET" && path === "/v1/models")
    ) {
      return new Response(null, { status: 404 });
    }
    const controller = new AbortController();
    try {
      if (request.method === "GET") {
        const modality = url.searchParams.get("output_modalities") ?? "text";
        if (modality !== "text" && modality !== "rerank") return new Response(null, { status: 400 });
        const response = await fetch(`https://openrouter.ai/api/v1/models?output_modalities=${modality}`, {
          redirect: "error",
          signal: AbortSignal.any([request.signal, grant.controller.signal, controller.signal]),
          headers: { authorization: `Bearer ${this.key}` },
        });
        if (!response.ok || !response.body) throw new Error(`OpenRouter catalog failed: HTTP ${response.status}`);
        const bytes = new Uint8Array(
          await new Response(response.body.pipeThrough(new ByteSliceStream(0, MAXIMUM_BYTES))).arrayBuffer(),
        );
        if (bytes.length > MAXIMUM_BYTES) {
          controller.abort();
          throw new Error("OpenRouter catalog exceeds byte limit");
        }
        const catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (!Array.isArray(catalog.data)) throw new Error("invalid OpenRouter catalog");
        if (!this.#grants.has(token)) return new Response(null, { status: 401 });
        const records = catalog.data.filter((model: { id: string }) => grant.models.has(`openrouter:${model.id}`));
        if (modality === "text") {
          for (const model of records) {
            const top = model.top_provider;
            const output = top?.max_completion_tokens;
            if (
              !Number.isSafeInteger(model.context_length) || model.context_length < 1 ||
              !Number.isSafeInteger(top?.context_length) || top.context_length < 1 ||
              output !== null && (!Number.isSafeInteger(output) || output < 1)
            ) throw new Error(`invalid model capacity: ${model.id}`);
            grant.models.set(
              `openrouter:${model.id}`,
              Math.min(model.context_length, top.context_length, output === null ? top.context_length : output),
            );
          }
        }
        return Response.json({ data: records });
      }
      const bytes = new Uint8Array(
        await new Response(request.body?.pipeThrough(new ByteSliceStream(0, MAXIMUM_BYTES))).arrayBuffer(),
      );
      if (bytes.length > MAXIMUM_BYTES) return new Response(null, { status: 413 });
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return new Response(null, { status: 400 });
      const body = value as Record<string, unknown>;
      if (
        "models" in body || "route" in body || "fallbacks" in body ||
        typeof body.model !== "string" || !grant.models.has(`openrouter:${body.model}`)
      ) return new Response(null, { status: 403 });
      if (
        path === "/v1/chat/completions" && (
            body.stream !== true || !Array.isArray(body.messages) ||
            body.tools !== undefined && !Array.isArray(body.tools) ||
            !Number.isSafeInteger(body.max_tokens) || (body.max_tokens as number) < 1 ||
            (body.max_tokens as number) > (grant.models.get(`openrouter:${body.model}`) ?? 0)
          ) || path === "/v1/rerank" && (
            typeof body.query !== "string" || !body.query || !Array.isArray(body.documents) ||
            !body.documents.length || body.documents.some((document) => typeof document !== "string") ||
            !Number.isSafeInteger(body.top_n) || (body.top_n as number) < 1 ||
            (body.top_n as number) > body.documents.length
          )
      ) return new Response(null, { status: 403 });
      if (!this.#grants.has(token)) return new Response(null, { status: 401 });
      const response = await fetch(`https://openrouter.ai/api${path}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([request.signal, grant.controller.signal, controller.signal]),
        headers: {
          authorization: `Bearer ${this.key}`,
          "content-type": "application/json",
          accept: path === "/v1/rerank" ? "application/json" : "text/event-stream",
        },
        body: bytes,
      });
      if (!response.body) throw new Error("OpenRouter response has no body");
      let received = 0;
      const bounded = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          received += chunk.length;
          if (received > MAXIMUM_BYTES) throw new Error("OpenRouter response exceeds byte limit");
          output.enqueue(chunk);
        },
      });
      return new Response(response.body.pipeThrough(bounded), {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "application/octet-stream" },
      });
    } catch (error) {
      return Response.json({ error: { message: error instanceof Error ? error.message : String(error) } }, {
        status: 502,
      });
    }
  }
}
