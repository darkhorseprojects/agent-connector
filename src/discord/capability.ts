import { z } from "zod";
import type { API } from "@discordjs/core/http-only";
import type { Authority, Store } from "../store.ts";
import type { Deployment } from "../config.ts";

const Id = z.string().regex(/^\d{17,20}$/);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Content = Text.max(2000);
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("context") }),
  z.strictObject({
    type: z.literal("listMessages"),
    limit: z.number().int().min(1).max(100).optional(),
    before: Id.optional(),
  }),
  z.strictObject({ type: z.literal("getMessage"), message: Id }),
  z.strictObject({ type: z.literal("createMessage"), content: Content }),
  z.strictObject({ type: z.literal("mentionPeer"), peer: Text, content: Content }),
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
  operation: string,
  peers: Deployment["peers"],
): Promise<unknown> {
  const request = Request.parse(value);
  const context = authority.context;
  const directories = Object.values(peers).map((peer) => peer.directory);
  switch (request.type) {
    case "context":
      return context;
    case "listMessages": {
      const messages = await api.channels.getMessages(context.channel, {
        limit: request.limit ?? 20,
        before: request.before,
      }, { signal });
      const provenance = store.provenance(messages.map((message) => message.id), directories);
      return messages.map(({ id, author, content }) => ({
        id,
        author: { id: author.id, username: author.username },
        content,
        presentation: provenance.get(id),
      }));
    }
    case "getMessage": {
      const message = await api.channels.getMessage(context.channel, request.message, { signal });
      return { ...message, presentation: store.provenance([message.id], directories).get(message.id) };
    }
    case "mentionPeer":
    case "createMessage": {
      const peer = request.type === "mentionPeer" ? peers[request.peer] : undefined;
      if (request.type === "mentionPeer" && (!peer?.mention || !peer.bot || peer.temporary)) {
        throw new Error("peer mentions are not granted");
      }
      const message = {
        key: `capability:${operation}`,
        content: peer ? `<@${peer.bot}> ${request.content}` : request.content,
        mentions: peer?.bot ? [peer.bot] : undefined,
      };
      if ([...message.content].length > 2000) throw new Error("message exceeds Discord limit");
      const [id] = await store.deliver(authority.request, [message], context.channel, api, signal);
      return { id };
    }
    default: {
      const reaction = request.type === "addReaction" || request.type === "removeReaction";
      const original = reaction && context.messageChannel !== undefined && request.message === context.message;
      const owned = store.owns(authority.request, request.message);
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
