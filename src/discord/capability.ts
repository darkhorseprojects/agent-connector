import { z } from "zod";
import type { API } from "@discordjs/core/http-only";
import type { Authority, Store } from "../store.ts";

const Id = z.string().regex(/^\d{17,20}$/);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Content = Text.max(2000);
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("context") }),
  z.strictObject({
    type: z.literal("listMessages"),
    limit: z.number().int().min(1).max(50).optional(),
    before: Id.optional(),
  }),
  z.strictObject({ type: z.literal("getMessage"), message: Id }),
  z.strictObject({ type: z.literal("createMessage"), content: Content }),
  z.strictObject({ type: z.literal("editMessage"), message: Id, content: Content }),
  z.strictObject({ type: z.literal("deleteMessage"), message: Id }),
  z.strictObject({ type: z.literal("addReaction"), message: Id, emoji: Text }),
  z.strictObject({ type: z.literal("removeReaction"), message: Id, emoji: Text }),
]);

export async function discord(
  api: API,
  authority: Authority,
  value: unknown,
  store: Store,
  signal: AbortSignal,
): Promise<unknown> {
  const request = Request.parse(value);
  const context = authority.context;
  switch (request.type) {
    case "context":
      return context;
    case "listMessages": {
      const messages = await api.channels.getMessages(context.channel, {
        limit: request.limit ?? 20,
        before: request.before,
      }, { signal });
      return messages.map((item) => {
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
      return await api.channels.getMessage(context.channel, request.message, { signal });
    case "createMessage": {
      if (!authority.request) throw new Error("message creation requires an admitted request");
      const result = await api.channels.createMessage(context.channel, {
        content: request.content,
        allowed_mentions: { parse: [] },
      }, { signal });
      store.event(authority.request, "owned", { message: result.id });
      return { id: result.id };
    }
    default: {
      const reaction = request.type === "addReaction" || request.type === "removeReaction";
      const original = reaction && context.messageChannel !== undefined && request.message === context.message;
      const owned = authority.request && store.last(authority.request, "owned", "message", request.message);
      if (!original && !owned) throw new Error("message is outside this capability scope");
      const channel = original ? context.messageChannel! : context.channel;
      switch (request.type) {
        case "editMessage":
          await api.channels.editMessage(channel, request.message, {
            content: request.content,
            allowed_mentions: { parse: [] },
          }, { signal });
          break;
        case "deleteMessage":
          await api.channels.deleteMessage(channel, request.message, { signal });
          break;
        case "addReaction":
          await api.channels.addMessageReaction(channel, request.message, request.emoji, { signal });
          break;
        case "removeReaction":
          await api.channels.deleteOwnMessageReaction(channel, request.message, request.emoji, { signal });
      }
      return true;
    }
  }
}
