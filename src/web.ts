import { AgentError } from "./agent.ts";
import { z } from "zod";
import type { Limits } from "./config.ts";
import { keyring } from "./credentials.ts";
import { ByteSliceStream } from "@std/streams/byte-slice-stream";

export const webBindings = {
  exa: {
    "exa/search":
      "(exa/search request) returns Exa JSON. Required :query. Optional :type (auto/deep), :numResults, :includeDomains, :excludeDomains, :startPublishedDate, :endPublishedDate, :contents. Dates are ISO timestamps. Contents accepts :text, :highlights, :maxAgeHours; defaults to highlights.",
    "exa/fetch":
      "(exa/fetch request) returns page JSON and statuses. Required :urls. Optional :text (default true), :highlights, :maxAgeHours. Use :text {:maxCharacters n} to bound each page.",
  },
  tinyfish: {
    "tinyfish/search":
      "(tinyfish/search request) returns TinyFish JSON. Required :query. Optional :purpose, :location, :language, :include_domains, :exclude_domains, :recency_minutes, :after_date, :before_date, :domain_type, :pub_year_min, :pub_year_max, :page. Domain filters are strings; dates are YYYY-MM-DD.",
    "tinyfish/fetch":
      "(tinyfish/fetch request) retrieves up to ten :urls. Optional :purpose, :format, :links, :image_links, :iframe_links, :ttl, :per_url_timeout_ms. Inspect :results and :errors. No browser control.",
  },
};

const Text = z.string().min(1).regex(/^[^\0]+$/);
const HttpUrl = z.url({ protocol: /^https?$/ });
const ExaText = z.union([
  z.boolean(),
  z.strictObject({ maxCharacters: z.number().int().min(1).max(1000000).optional() }),
]);
const ExaHighlights = z.union([
  z.boolean(),
  z.strictObject({
    query: Text.optional(),
    maxCharacters: z.number().int().min(1).max(1000000).optional(),
  }),
]);
const ExaContents = z.strictObject({
  text: ExaText.optional(),
  highlights: ExaHighlights.optional(),
  maxAgeHours: z.number().int().min(-1).max(720).optional(),
});
const ExaSearch = z.strictObject({
  query: Text,
  type: z.enum(["auto", "deep"]).optional(),
  numResults: z.number().int().min(1).max(100).optional(),
  includeDomains: z.array(Text).optional(),
  excludeDomains: z.array(Text).optional(),
  startPublishedDate: z.iso.datetime({ offset: true }).optional(),
  endPublishedDate: z.iso.datetime({ offset: true }).optional(),
  contents: ExaContents.prefault({ highlights: true }),
});
const ExaFetch = ExaContents.extend({
  urls: z.array(HttpUrl).min(1).max(100),
  text: ExaText.default(true),
});
const TinyfishSearch = z.strictObject({
  query: Text,
  purpose: Text.max(2000).optional(),
  location: Text.optional(),
  language: Text.optional(),
  include_domains: Text.optional(),
  exclude_domains: Text.optional(),
  recency_minutes: z.number().int().min(1).max(5256000).optional(),
  after_date: z.iso.date().optional(),
  before_date: z.iso.date().optional(),
  domain_type: z.enum(["web", "news", "research_paper"]).optional(),
  pub_year_min: z.number().int().min(0).max(9999).optional(),
  pub_year_max: z.number().int().min(0).max(9999).optional(),
  page: z.number().int().min(0).max(10).optional(),
});
const TinyfishFetch = z.strictObject({
  urls: z.array(HttpUrl).min(1).max(10),
  purpose: Text.max(2000).optional(),
  format: z.enum(["markdown", "html", "json"]).optional(),
  links: z.boolean().optional(),
  image_links: z.boolean().optional(),
  iframe_links: z.boolean().optional(),
  ttl: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  per_url_timeout_ms: z.number().int().min(1).max(110000).optional(),
});

export async function webRequest(
  provider: "exa" | "tinyfish",
  operation: string,
  input: unknown,
  limits: Limits,
  signal: AbortSignal,
): Promise<unknown> {
  if (operation !== "search" && operation !== "fetch") {
    throw new AgentError("InvalidWebOperation", "expected search or fetch");
  }
  const request = (
    provider === "exa"
      ? operation === "search" ? ExaSearch : ExaFetch
      : operation === "search"
      ? TinyfishSearch
      : TinyfishFetch
  ).parse(input);
  const url = new URL(
    provider === "exa"
      ? `https://api.exa.ai/${operation === "search" ? "search" : "contents"}`
      : operation === "search"
      ? "https://api.search.tinyfish.ai"
      : "https://api.fetch.tinyfish.ai",
  );
  const get = provider === "tinyfish" && operation === "search";
  if (get) {
    for (const [name, value] of Object.entries(request)) url.searchParams.set(name, String(value));
  }
  const key = await (await keyring(provider)).getPassword();
  if (key === undefined) throw new AgentError("MissingCredential", `run 'agc login ${provider}' first`);
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(limits.web_ms)]);
  try {
    active.throwIfAborted();
    const response = await fetch(url, {
      method: get ? "GET" : "POST",
      headers: { "X-API-Key": key, "Accept": "application/json", "Content-Type": "application/json" },
      body: get ? undefined : JSON.stringify(request),
      redirect: "error",
      signal: active,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AgentError(
        "WebProviderError",
        `${provider} ${operation}: HTTP ${response.status}`,
        undefined,
        { provider, operation, status: response.status },
      );
    }
    if (!response.body) throw new AgentError("InvalidWebResponse", `${provider} returned an empty response`);
    const bytes = await new Response(response.body.pipeThrough(new ByteSliceStream(0, limits.rpc_bytes + 1))).bytes();
    if (bytes.length > limits.rpc_bytes) {
      throw new AgentError("TransportLimit", "Web response exceeds rpc_bytes; provider usage may have occurred");
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    controller.abort();
  }
}
