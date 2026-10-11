import { ByteSliceStream } from "@std/streams/byte-slice-stream";
import { Schema } from "effect";
import type { Store } from "../store.ts";

type ContextField = "policy" | "memberId" | "channelId";
export type DiscordContext = Readonly<
  & Record<ContextField, string>
  & Partial<Record<"messageId" | "messageChannelId" | "parentChannelId" | "guildId", string>>
>;
export type DiscordGrant = Readonly<{ config: string; revoke: () => void }>;
type RestFile = Readonly<{ data: Uint8Array; name: string; contentType?: string }>;
type RestOptions = Readonly<{ body?: unknown; query?: URLSearchParams; files?: readonly RestFile[] }>;
type Method = "get" | "post" | "put" | "patch" | "delete";
export type DiscordRest = Readonly<Record<Method, (route: string, options?: RestOptions) => Promise<unknown>>>;
type Grant = { context: DiscordContext; owned: Set<string>; request: string; timer?: ReturnType<typeof setTimeout> };
class RequestError extends Error {}

const Id = Schema.String.check(Schema.isPattern(/^\d{17,20}$/));
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/));
const Content = Text.check(Schema.isMaxLength(2000));
const File = Schema.Struct({ name: Text, data: Text, contentType: Schema.optional(Text) });
const Limit = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 50 }));
const Request = Schema.Union([
  Schema.Struct({ type: Schema.Literal("context") }),
  Schema.Struct({ type: Schema.Literal("listMessages"), limit: Schema.optional(Limit), before: Schema.optional(Id) }),
  Schema.Struct({ type: Schema.Literal("getMessage"), message: Id }),
  Schema.Struct({
    type: Schema.Literal("createMessage"),
    content: Schema.optional(Content),
    files: Schema.optional(Schema.Array(File)),
  }),
  Schema.Struct({ type: Schema.Literal("editMessage"), message: Id, content: Content }),
  Schema.Struct({ type: Schema.Literal("deleteMessage"), message: Id }),
  Schema.Struct({ type: Schema.Literal("addReaction"), message: Id, emoji: Text }),
  Schema.Struct({ type: Schema.Literal("removeReaction"), message: Id, emoji: Text }),
]);
type RpcRequest = Schema.Schema.Type<typeof Request>;
const decode = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" });
const encoder = new TextEncoder();

export class DiscordRpcServer {
  readonly #grants = new Map<string, Grant>();
  readonly #server: Deno.HttpServer;
  readonly #url: string;

  constructor(
    readonly rest: DiscordRest,
    readonly maximumBytes: number,
    readonly store: Store,
    readonly lifetimeMs: number,
  ) {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) throw new RangeError("RPC limit must be positive");
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#handle(request),
    );
    this.#url = `http://127.0.0.1:${(this.#server.addr as Deno.NetAddr).port}`;
  }

  grant(context: DiscordContext, request: string): DiscordGrant {
    const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const grant: Grant = {
      context: Object.freeze({ ...context }),
      owned: new Set(this.store.facts<{ message: string }>(request, "owned").map((item) => item.message)),
      request,
    };
    this.#grants.set(token, grant);
    grant.timer = setTimeout(() => this.#grants.delete(token), this.lifetimeMs);
    return Object.freeze({
      config: JSON.stringify({
        origin: this.#url,
        token,
        maximumBytes: this.maximumBytes,
        timeoutMs: Math.min(this.lifetimeMs, 600000),
      }),
      revoke: () => {
        clearTimeout(grant.timer);
        this.#grants.delete(token);
      },
    });
  }

  async close(): Promise<void> {
    for (const grant of this.#grants.values()) clearTimeout(grant.timer);
    this.#grants.clear();
    await this.#server.shutdown();
  }

  async #handle(request: Request): Promise<Response> {
    const authorization = request.headers.get("authorization");
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const grant = this.#grants.get(token);
    if (!grant) return reply(401, { error: "unauthorized" }, this.maximumBytes);
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/request") {
      return reply(404, { error: "not found" }, this.maximumBytes);
    }
    const raw = request.headers.get("content-length");
    if (!raw || !/^\d+$/.test(raw)) return reply(411, { error: "content-length is required" }, this.maximumBytes);
    const length = Number(raw);
    if (!Number.isSafeInteger(length) || length > this.maximumBytes) {
      return reply(413, { error: "request exceeds byte limit" }, this.maximumBytes);
    }
    try {
      const bytes = await body(request, length);
      let value: RpcRequest;
      try {
        value = decode(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      } catch {
        throw new RequestError("invalid Discord request");
      }
      if (this.#grants.get(token) !== grant) throw new RequestError("grant is revoked");
      return reply(200, await this.#request(grant, value), this.maximumBytes);
    } catch (error) {
      return reply(error instanceof RequestError ? 400 : 502, {
        error: error instanceof RequestError ? error.message : "Discord operation failed",
      }, this.maximumBytes);
    }
  }

  async #request(grant: Grant, request: RpcRequest): Promise<unknown> {
    const channel = `/channels/${grant.context.channelId}`;
    switch (request.type) {
      case "context":
        return grant.context;
      case "listMessages": {
        const query = new URLSearchParams({ limit: String(request.limit ?? 20) });
        if (request.before) query.set("before", request.before);
        const messages = await this.rest.get(`${channel}/messages`, { query });
        if (!Array.isArray(messages)) throw new Error("Discord list response is invalid");
        return messages.map((item: unknown) => {
          if (
            !item || typeof item !== "object" || !("id" in item) || !("content" in item) ||
            !("author" in item) || !item.author || typeof item.author !== "object" ||
            !("id" in item.author) || !("username" in item.author) ||
            typeof item.id !== "string" || typeof item.content !== "string" ||
            typeof item.author.id !== "string" || typeof item.author.username !== "string"
          ) {
            throw new Error("Discord message is invalid");
          }
          const content = item.content.slice(0, 300);
          const end = /[\uD800-\uDBFF]$/.test(content) ? content.slice(0, -1) : content;
          return {
            id: item.id,
            author: { id: item.author.id, username: item.author.username },
            content: end,
            truncated: end.length < item.content.length,
          };
        });
      }
      case "getMessage":
        return await this.rest.get(`${channel}/messages/${request.message}`);
      case "createMessage": {
        const files = decodeFiles(request.files ?? [], this.maximumBytes);
        if (!request.content && !files.length) throw new RequestError("message content or files are required");
        const attachments = files.map((file, id) => ({ id, filename: file.name }));
        const result = await this.rest.post(`${channel}/messages`, {
          body: { content: request.content, attachments, allowed_mentions: { parse: [] } },
          files,
        });
        const id = result && typeof result === "object" && "id" in result ? String(result.id) : "";
        if (!/^\d{17,20}$/.test(id)) throw new Error("Discord create response has no message id");
        this.store.event(grant.request, "owned", { message: id });
        grant.owned.add(id);
        return { id };
      }
      case "editMessage":
      case "deleteMessage": {
        owned(grant, request.message);
        const route = `${channel}/messages/${request.message}`;
        if (request.type === "editMessage") {
          await this.rest.patch(route, { body: { content: request.content, allowed_mentions: { parse: [] } } });
        } else {
          await this.rest.delete(route);
          grant.owned.delete(request.message);
        }
        return true;
      }
      case "addReaction":
      case "removeReaction": {
        const target = request.message === grant.context.messageId
          ? grant.context.messageChannelId!
          : grant.context.channelId;
        const route = `/channels/${target}/messages/${request.message}/reactions/${
          encodeURIComponent(request.emoji)
        }/@me`;
        if (request.type === "addReaction") await this.rest.put(route);
        else await this.rest.delete(route);
        return true;
      }
    }
  }
}

async function body(request: Request, expected: number): Promise<Uint8Array> {
  const result = new Uint8Array(
    await new Response(request.body?.pipeThrough(new ByteSliceStream(0, expected))).arrayBuffer(),
  );
  if (result.length !== expected) throw new RequestError("request length is invalid");
  return result;
}
function decodeFiles(
  input: readonly Schema.Schema.Type<typeof File>[],
  maximum: number,
): NonNullable<RestOptions["files"]> {
  if (input.length > 1) throw new RequestError("too many attachments");
  let bytes = 0;
  return input.map((file) => {
    let data: Uint8Array;
    try {
      data = Uint8Array.fromBase64(file.data);
    } catch {
      throw new RequestError("file data is not base64");
    }
    bytes += data.length;
    if (bytes > maximum) throw new RequestError("attachments exceed configured byte limit");
    if (/[/\\\0\r\n]/.test(file.name)) throw new RequestError("file name is invalid");
    return file.contentType ? { data, name: file.name, contentType: file.contentType } : { data, name: file.name };
  });
}
function owned(grant: Grant, message: string): void {
  if (!grant.owned.has(message)) throw new RequestError("message is outside this grant");
}
function reply(status: number, value: unknown, maximum: number): Response {
  const bytes = encoder.encode(JSON.stringify(value));
  if (bytes.length > maximum) return new Response(null, { status: 502 });
  return new Response(bytes, { status, headers: { "content-type": "application/json" } });
}
