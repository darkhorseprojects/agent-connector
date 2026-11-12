import { AgentError } from "../runtime/agent.ts";
import { z } from "zod";
import type { Limits } from "../config.ts";
import { keyring } from "../credentials/keyring.ts";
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

export async function webRequest(
  provider: "exa" | "tinyfish",
  operation: "search" | "fetch",
  input: unknown,
  limits: Limits,
  signal: AbortSignal,
): Promise<unknown> {
  const request = z.record(z.string(), z.unknown()).parse(input);
  if (provider === "exa") {
    if (operation === "search" && request.contents === undefined) request.contents = { highlights: true };
    if (operation === "fetch" && request.text === undefined) request.text = true;
  }
  const url = new URL(
    provider === "exa"
      ? `https://api.exa.ai/${operation === "search" ? "search" : "contents"}`
      : operation === "search"
      ? "https://api.search.tinyfish.ai"
      : "https://api.fetch.tinyfish.ai",
  );
  const get = provider === "tinyfish" && operation === "search";
  if (get) {
    for (const [name, value] of Object.entries(request)) {
      if (!["string", "number", "boolean"].includes(typeof value)) {
        throw new Error("Search parameters must be scalar values");
      }
      url.searchParams.set(name, String(value));
    }
  }
  const key = await (await keyring(provider)).getPassword();
  if (key === undefined) throw new AgentError("MissingCredential", `run 'agc login ${provider}' first`);
  const active = AbortSignal.any([signal, AbortSignal.timeout(limits.web_ms)]);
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
    throw new AgentError("WebProviderError", `${provider} ${operation}: HTTP ${response.status}`, undefined, {
      provider,
      operation,
      status: response.status,
    });
  }
  if (!response.body) throw new AgentError("InvalidWebResponse", `${provider} returned an empty response`);
  const bytes = await new Response(response.body.pipeThrough(new ByteSliceStream(0, limits.rpc_bytes + 1))).bytes();
  if (bytes.length > limits.rpc_bytes) {
    throw new AgentError("TransportLimit", "Web response exceeds rpc_bytes; provider usage may have occurred");
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
