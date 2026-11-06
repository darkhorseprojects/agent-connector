import { z } from "zod";
import { AgentError } from "../agent.ts";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import type { Request as Admission, Store } from "../store.ts";
import type { Deployment } from "../config.ts";

const Id = z.string().regex(/^\d{17,20}$/);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Content = Text.max(2000);
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("context") }),
  z.strictObject({
    type: z.literal("listMessages"),
    limit: z.number().int().min(1).max(100).nullish(),
    before: Id.nullish(),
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
  admission: Admission,
  value: unknown,
  store: Store,
  signal: AbortSignal,
  operation: string,
  peers: Deployment["peers"],
): Promise<unknown> {
  const request = Request.parse(value);
  const context = admission.context;
  const directories = Object.values(peers).map((peer) => peer.directory);
  switch (request.type) {
    case "context":
      return context;
    case "listMessages": {
      const messages = await api.channels.getMessages(context.channel, {
        limit: request.limit ?? 20,
        before: request.before ?? undefined,
      }, { signal });
      const provenance = store.provenance(messages.map((message) => message.id), directories);
      return messages.map((message) => ({ ...message, presentation: provenance.get(message.id) }));
    }
    case "getMessage": {
      const channel = request.message === context.message && context.messageChannel
        ? context.messageChannel
        : context.channel;
      const message = await api.channels.getMessage(channel, request.message, { signal });
      return { ...message, presentation: store.provenance([message.id], directories).get(message.id) };
    }
    case "createMessage": {
      const message = {
        key: `import:${operation}`,
        content: request.content,
        mentions: true,
      };
      const [id] = await store.deliver(admission.id, [message], context.channel, api, signal);
      return { id };
    }
    default: {
      const reaction = request.type === "addReaction" || request.type === "removeReaction";
      const original = reaction && context.messageChannel !== undefined && request.message === context.message;
      const owned = store.owns(admission.id, request.message);
      if (!original && !owned) {
        throw new AgentError(
          "MessageOwnershipDenied",
          "Connector only permits modifying messages owned by this request.",
        );
      }
      const channel = original ? context.messageChannel! : context.channel;
      switch (request.type) {
        case "editMessage":
          await api.channels.editMessage(channel, request.message, {
            content: request.content,
            allowed_mentions: { parse: [AllowedMentionsTypes.User] },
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
