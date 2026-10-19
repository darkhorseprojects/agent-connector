import * as Schema from "effect/Schema";
import { RequestMethod, type REST } from "@discordjs/rest";
import type { Authority, Store } from "../store.ts";

const Id = Schema.String.check(Schema.isPattern(/^\d{17,20}$/));
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/));
const Content = Text.check(Schema.isMaxLength(2000));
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
    content: Content,
  }),
  Schema.Struct({ type: Schema.Literal("editMessage"), message: Id, content: Content }),
  Schema.Struct({ type: Schema.Literal("deleteMessage"), message: Id }),
  Schema.Struct({ type: Schema.Literal("addReaction"), message: Id, emoji: Text }),
  Schema.Struct({ type: Schema.Literal("removeReaction"), message: Id, emoji: Text }),
]);
const decode = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" });

export async function discord(
  rest: REST,
  authority: Authority,
  value: unknown,
  store: Store,
  signal: AbortSignal,
): Promise<unknown> {
  const request = decode(value);
  const context = authority.context;
  const channel = `/channels/${context.channel}` as const;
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
      const result = await rest.post(`${channel}/messages`, {
        signal,
        body: {
          content: request.content,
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
    default: {
      const reaction = request.type === "addReaction" || request.type === "removeReaction";
      const original = reaction && context.messageChannel !== undefined && request.message === context.message;
      const owned = authority.request && store.facts<{ message: string }>(authority.request, "owned")
        .some((item) => item.message === request.message);
      if (!original && !owned) throw new Error("message is outside this capability scope");
      const route = reaction
        ? `/channels/${original ? context.messageChannel : context.channel}/messages/${request.message}/reactions/${
          encodeURIComponent(request.emoji)
        }/@me` as const
        : `${channel}/messages/${request.message}` as const;
      await rest.request({
        fullRoute: route,
        method: {
          editMessage: RequestMethod.Patch,
          deleteMessage: RequestMethod.Delete,
          addReaction: RequestMethod.Put,
          removeReaction: RequestMethod.Delete,
        }[
          request.type
        ],
        signal,
        body: request.type === "editMessage"
          ? { content: request.content, allowed_mentions: { parse: [] } }
          : undefined,
      });
      return true;
    }
  }
}
