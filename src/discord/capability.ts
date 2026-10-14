import { Schema } from "effect";
import type { Authority, Store } from "../store.ts";

type RestOptions = {
  body?: unknown;
  query?: URLSearchParams;
  files?: { data: Uint8Array; name: string; contentType?: string }[];
  signal: AbortSignal;
};
export type DiscordRest = Record<
  "get" | "post" | "put" | "patch" | "delete",
  (route: string, options: RestOptions) => Promise<unknown>
>;
const Id = Schema.String.check(Schema.isPattern(/^\d{17,20}$/));
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/));
const Content = Text.check(Schema.isMaxLength(2000));
const File = Schema.Struct({ name: Text, data: Text, contentType: Schema.optional(Text) });
const Request = Schema.Union([
  Schema.Struct({ type: Schema.Literal("context") }),
  Schema.Struct({
    type: Schema.Literal("listMessages"),
    limit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 50 }))),
    before: Schema.optional(Id),
  }),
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
const decode = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" });

export async function discord(
  rest: DiscordRest,
  authority: Authority,
  value: unknown,
  store: Store,
  signal: AbortSignal,
): Promise<unknown> {
  const request = decode(value);
  const context = authority.context;
  const channel = `/channels/${context.channelId}`;
  const owned = new Set(
    authority.request ? store.facts<{ message: string }>(authority.request, "owned").map((item) => item.message) : [],
  );
  switch (request.type) {
    case "context":
      return context;
    case "listMessages": {
      const query = new URLSearchParams({ limit: String(request.limit ?? 20) });
      if (request.before) query.set("before", request.before);
      const messages = await rest.get(`${channel}/messages`, { query, signal });
      if (!Array.isArray(messages)) throw new Error("Discord list response is invalid");
      return messages.map((item) => {
        if (
          typeof item?.id !== "string" || typeof item.content !== "string" || typeof item.author?.id !== "string" ||
          typeof item.author.username !== "string"
        ) {
          throw new Error("Discord message is invalid");
        }
        const content = item.content.slice(0, 300);
        return {
          id: item.id,
          author: { id: item.author.id, username: item.author.username },
          content: /[\uD800-\uDBFF]$/.test(content) ? content.slice(0, -1) : content,
          truncated: content.length < item.content.length,
        };
      });
    }
    case "getMessage":
      return await rest.get(`${channel}/messages/${request.message}`, { signal });
    case "createMessage": {
      if (!authority.request) throw new Error("message creation requires an admitted request");
      if ((request.files?.length ?? 0) > 1) throw new Error("too many attachments");
      const files = (request.files ?? []).map((file) => {
        const data = Uint8Array.fromBase64(file.data);
        if (data.length > authority.maximumBytes || /[/\\\0\r\n]/.test(file.name)) {
          throw new Error("invalid attachment");
        }
        return { data, name: file.name, contentType: file.contentType };
      });
      if (!request.content && !files.length) throw new Error("message content or files are required");
      const result = await rest.post(`${channel}/messages`, {
        signal,
        files,
        body: {
          content: request.content,
          attachments: files.map((file, id) => ({ id, filename: file.name })),
          allowed_mentions: { parse: [] },
        },
      });
      if (
        !result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string" ||
        !/^\d{17,20}$/.test(result.id)
      ) {
        throw new Error("Discord create response has no message id");
      }
      store.event(authority.request, "owned", { message: result.id });
      return { id: result.id };
    }
    case "editMessage":
    case "deleteMessage": {
      if (!owned.has(request.message)) throw new Error("message is outside this capability scope");
      if (request.type === "editMessage") {
        await rest.patch(`${channel}/messages/${request.message}`, {
          signal,
          body: { content: request.content, allowed_mentions: { parse: [] } },
        });
      } else await rest.delete(`${channel}/messages/${request.message}`, { signal });
      return true;
    }
    case "addReaction":
    case "removeReaction": {
      if (request.message !== context.messageId && !owned.has(request.message)) {
        throw new Error("message is outside this capability scope");
      }
      const target = request.message === context.messageId ? context.messageChannelId! : context.channelId;
      const route = `/channels/${target}/messages/${request.message}/reactions/${
        encodeURIComponent(request.emoji)
      }/@me`;
      if (request.type === "addReaction") await rest.put(route, { signal });
      else await rest.delete(route, { signal });
      return true;
    }
  }
}
