import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import type { Authority, Store } from "../store.ts";

export async function model(
  key: string,
  authority: Authority,
  scope: string,
  input: unknown,
  store: Store,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid model request");
  const request = input as Record<string, unknown>;
  if (
    Object.keys(request).some((key) => !["url", "method", "body"].includes(key)) ||
    typeof request.url !== "string" || typeof request.method !== "string"
  ) throw new Error("invalid model request");
  const url = new URL(request.url);
  const path = url.pathname;
  if (
    url.origin !== "https://openrouter.ai" || url.username || url.password || url.hash ||
    !(request.method === "GET" && path === "/api/v1/models" ||
      request.method === "POST" && ["/api/v1/chat/completions", "/api/v1/rerank"].includes(path))
  ) {
    throw new Error("model endpoint is not permitted");
  }
  const allowed = new Set(authority.models);
  if (request.method === "GET") {
    const modality = url.searchParams.get("output_modalities") ?? "text";
    if (
      !["text", "rerank"].includes(modality) || [...url.searchParams.keys()].some((key) => key !== "output_modalities")
    ) throw new Error("invalid catalog request");
    const response = await fetch(url, { redirect: "error", signal, headers: { authorization: `Bearer ${key}` } });
    if (!response.ok || !response.body) throw new Error(`OpenRouter catalog failed: HTTP ${response.status}`);
    const bytes = new Uint8Array(
      await new Response(response.body.pipeThrough(new ByteSliceStream(0, authority.maximumBytes))).arrayBuffer(),
    );
    if (bytes.length > authority.maximumBytes) throw new Error("model catalog exceeds byte limit");
    const catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(catalog.data)) throw new Error("invalid model catalog");
    const data = catalog.data.filter((model: { id: string }) => allowed.has(`openrouter:${model.id}`));
    if (modality === "text") {
      const capacity: Record<string, number> = {};
      for (const model of data) {
        const top = model.top_provider;
        const output = top?.max_completion_tokens;
        if (
          !Number.isSafeInteger(model.context_length) || model.context_length < 1 ||
          !Number.isSafeInteger(top?.context_length) || top.context_length < 1 ||
          output !== null && (!Number.isSafeInteger(output) || output < 1)
        ) throw new Error(`invalid model capacity: ${model.id}`);
        capacity[`openrouter:${model.id}`] = Math.min(
          model.context_length,
          top.context_length,
          output === null ? top.context_length : output,
        );
      }
      store.authority(scope);
      store.capacity(scope, capacity);
    }
    return { status: 200, body: JSON.stringify({ data }) };
  }
  if (url.search || typeof request.body !== "string") throw new Error("invalid model request body");
  const body = JSON.parse(request.body);
  if (
    !body || typeof body !== "object" || Array.isArray(body) || "models" in body || "route" in body ||
    "fallbacks" in body ||
    typeof body.model !== "string" || !allowed.has(`openrouter:${body.model}`)
  ) throw new Error("model is not permitted");
  if (path.endsWith("/chat/completions")) {
    if (
      body.stream !== false || !Array.isArray(body.messages) ||
      body.tools !== undefined && !Array.isArray(body.tools) ||
      !Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1 ||
      body.max_tokens > (store.capacity(scope)[`openrouter:${body.model}`] ?? 0)
    ) throw new Error("invalid chat bounds");
    body.provider = { ...body.provider, require_parameters: true, allow_fallbacks: false };
  } else if (
    typeof body.query !== "string" || !body.query || !Array.isArray(body.documents) || !body.documents.length ||
    body.documents.some((text: unknown) => typeof text !== "string") || !Number.isSafeInteger(body.top_n) ||
    body.top_n < 1 || body.top_n > body.documents.length
  ) {
    throw new Error("invalid rerank request");
  }
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.body) throw new Error("model response has no body");
  const bytes = new Uint8Array(
    await new Response(response.body.pipeThrough(new ByteSliceStream(0, authority.maximumBytes))).arrayBuffer(),
  );
  if (bytes.length > authority.maximumBytes) throw new Error("model response exceeds byte limit");
  return { status: response.status, body: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
}
