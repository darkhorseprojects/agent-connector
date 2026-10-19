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
  const modality = url.searchParams.get("output_modalities") ?? "text";
  const catalog = store.catalog(scope, modality) as {
    data: {
      id: string;
      context_length: number;
      top_provider: { context_length: number; max_completion_tokens: number | null };
    }[];
  } | undefined;
  let body: Record<string, unknown> | undefined;
  if (request.method === "GET") {
    if (
      !["text", "rerank"].includes(modality) || url.searchParams.getAll("output_modalities").length > 1 ||
      [...url.searchParams.keys()].some((key) => key !== "output_modalities")
    ) throw new Error("invalid catalog request");
    if (catalog) return { status: 200, body: JSON.stringify(catalog) };
  } else {
    if (url.search || typeof request.body !== "string") throw new Error("invalid model request body");
    const value = JSON.parse(request.body);
    if (
      !value || typeof value !== "object" || Array.isArray(value) || "models" in value || "route" in value ||
      "fallbacks" in value || typeof value.model !== "string" || !allowed.has(`openrouter:${value.model}`)
    ) {
      throw new Error("model is not permitted");
    }
    if (path.endsWith("/chat/completions")) {
      const model = catalog?.data.find((item) => item.id === value.model);
      const maximum = model &&
        Math.min(
          model.context_length,
          model.top_provider.context_length,
          model.top_provider.max_completion_tokens ?? model.top_provider.context_length,
        );
      if (
        value.stream !== false || !Array.isArray(value.messages) ||
        value.tools !== undefined && !Array.isArray(value.tools) ||
        !Number.isSafeInteger(value.max_tokens) || value.max_tokens < 1 ||
        value.max_tokens > (maximum ?? 0)
      ) throw new Error("invalid chat bounds");
      value.provider = { ...value.provider, require_parameters: true, allow_fallbacks: false };
    } else if (
      typeof value.query !== "string" || !value.query || !Array.isArray(value.documents) || !value.documents.length ||
      value.documents.some((text: unknown) => typeof text !== "string") || !Number.isSafeInteger(value.top_n) ||
      value.top_n < 1 || value.top_n > value.documents.length
    ) throw new Error("invalid rerank request");
    body = value;
  }
  const response = await fetch(url, {
    method: request.method,
    redirect: "error",
    signal,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.body || request.method === "GET" && !response.ok) {
    throw new Error(`OpenRouter response failed: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(
    await new Response(response.body.pipeThrough(new ByteSliceStream(0, authority.maximumBytes))).arrayBuffer(),
  );
  if (bytes.length > authority.maximumBytes) throw new Error("model response exceeds byte limit");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (request.method === "POST") return { status: response.status, body: text };
  const result = JSON.parse(text);
  if (!Array.isArray(result.data)) throw new Error("invalid model catalog");
  const data = result.data.filter((model: { id: string }) => allowed.has(`openrouter:${model.id}`));
  if (modality === "text") {
    for (const model of data) {
      const top = model.top_provider;
      const output = top?.max_completion_tokens;
      if (
        !Number.isSafeInteger(model.context_length) || model.context_length < 1 ||
        !Number.isSafeInteger(top?.context_length) || top.context_length < 1 ||
        output !== null && (!Number.isSafeInteger(output) || output < 1)
      ) throw new Error(`invalid model capacity: ${model.id}`);
    }
  }
  store.authority(scope);
  store.catalog(scope, modality, { data });
  return { status: 200, body: JSON.stringify({ data }) };
}
