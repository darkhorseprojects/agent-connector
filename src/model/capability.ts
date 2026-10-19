import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import type { Authority, Store } from "../store.ts";

const Capacity = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Catalog = z.object({ data: z.array(z.looseObject({ id: z.string() })) });
const TextModel = z.looseObject({
  id: z.string(),
  context_length: Capacity,
  top_provider: z.looseObject({ context_length: Capacity, max_completion_tokens: Capacity.nullable() }),
});

export async function model(
  key: string,
  authority: Authority,
  scope: string,
  input: unknown,
  store: Store,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  const request = z.strictObject({
    url: z.string(),
    method: z.enum(["GET", "POST"]),
    body: z.string().nullable().optional(),
  }).parse(input);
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
  const catalog = store.catalog(scope, modality) as { data: z.infer<typeof TextModel>[] } | undefined;
  let body: Record<string, unknown> | undefined;
  if (request.method === "GET") {
    if (
      !["text", "rerank"].includes(modality) || url.searchParams.getAll("output_modalities").length > 1 ||
      [...url.searchParams.keys()].some((key) => key !== "output_modalities")
    ) throw new Error("invalid catalog request");
    if (catalog) return { status: 200, body: JSON.stringify(catalog) };
  } else {
    if (url.search || typeof request.body !== "string") throw new Error("invalid model request body");
    const value = z.looseObject({
      model: z.string().refine((id) => allowed.has(`openrouter:${id}`)),
      models: z.never().optional(),
      route: z.never().optional(),
      fallbacks: z.never().optional(),
    }).parse(JSON.parse(request.body));
    if (path.endsWith("/chat/completions")) {
      const model = catalog?.data.find((item) => item.id === value.model);
      const maximum = model &&
        Math.min(
          model.context_length,
          model.top_provider.context_length,
          model.top_provider.max_completion_tokens ?? model.top_provider.context_length,
        );
      body = z.looseObject({
        stream: z.literal(false),
        messages: z.array(z.unknown()),
        tools: z.array(z.unknown()).optional(),
        max_tokens: Capacity.max(maximum ?? 0),
        provider: z.record(z.string(), z.unknown()).optional(),
      }).parse(value);
      body.provider = { ...body.provider as object, require_parameters: true, allow_fallbacks: false };
    } else {
      body = z.looseObject({ query: z.string().min(1), documents: z.array(z.string()).min(1), top_n: Capacity })
        .refine((value) => value.top_n <= value.documents.length).parse(value);
    }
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
    await new Response(
      response.body.pipeThrough(new ByteSliceStream(0, authority.maximumBytes + 1)),
    ).arrayBuffer(),
  );
  if (bytes.length > authority.maximumBytes) throw new Error("model response exceeds byte limit");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (request.method === "POST") return { status: response.status, body: text };
  const data = Catalog.parse(JSON.parse(text)).data.filter((model) => allowed.has(`openrouter:${model.id}`));
  if (modality === "text") z.array(TextModel).parse(data);
  store.authority(scope);
  store.catalog(scope, modality, { data });
  return { status: 200, body: JSON.stringify({ data }) };
}
