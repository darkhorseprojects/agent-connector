import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { z } from "zod";
import type { Store } from "../store.ts";

const Capacity = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Catalog = z.object({ data: z.array(z.looseObject({ id: z.string() })) });

export async function model(
  key: string,
  models: readonly string[],
  maximumBytes: number,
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
  if (
    url.origin !== "https://openrouter.ai" || url.username || url.password || url.hash ||
    !(request.method === "GET" && url.pathname === "/api/v1/models" ||
      request.method === "POST" && ["/api/v1/chat/completions", "/api/v1/rerank"].includes(url.pathname))
  ) throw new Error("model endpoint is not permitted");
  const allowed = new Set(models);
  const modality = url.searchParams.get("output_modalities") ?? "text";
  let body: Record<string, unknown> | undefined;
  if (request.method === "GET") {
    if (
      !["text", "rerank"].includes(modality) || url.searchParams.getAll("output_modalities").length > 1 ||
      [...url.searchParams.keys()].some((key) => key !== "output_modalities")
    ) throw new Error("invalid catalog request");
    const cached = store.catalog(scope, modality);
    if (cached) return { status: 200, body: JSON.stringify(cached) };
  } else {
    if (url.search || typeof request.body !== "string") throw new Error("invalid model request body");
    body = z.looseObject({
      model: z.string().refine((id) => allowed.has(`openrouter:${id}`)),
      models: z.never().optional(),
      route: z.never().optional(),
      fallbacks: z.never().optional(),
      provider: z.record(z.string(), z.unknown()).optional(),
    }).parse(JSON.parse(request.body));
    if (url.pathname.endsWith("/chat/completions")) {
      z.object({
        max_tokens: Capacity,
        stream: z.literal(false),
        provider: z.object({ require_parameters: z.literal(true), allow_fallbacks: z.literal(false) }),
      }).parse(body);
    }
  }
  const response = await fetch(url, {
    method: request.method,
    redirect: "error",
    signal,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : request.body,
  });
  if (!response.body || request.method === "GET" && !response.ok) {
    throw new Error(`OpenRouter response failed: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(
    await new Response(response.body.pipeThrough(new ByteSliceStream(0, maximumBytes + 1))).arrayBuffer(),
  );
  if (bytes.length > maximumBytes) throw new Error("model response exceeds byte limit");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (request.method === "POST") return { status: response.status, body: text };
  const data = Catalog.parse(JSON.parse(text)).data.filter((model) => allowed.has(`openrouter:${model.id}`));
  return { status: 200, body: JSON.stringify(store.catalog(scope, modality, { data })) };
}
