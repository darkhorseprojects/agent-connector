import { z } from "zod";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import type { InvocationContext } from "../config.ts";

export const discordBindings = {
  "discord/list-messages":
    "(discord/list-messages request) lists messages. Optional :channel (current conversation), :limit, :before.",
  "discord/get-message":
    "(discord/get-message request) gets a message. Required :message; optional :channel (current conversation).",
  "discord/create-message":
    "(discord/create-message request) sends text. Required :text; optional :channel (current conversation).",
  "discord/edit-message":
    "(discord/edit-message request) edits this bot's message. Required :message, :text; optional :channel (current conversation).",
  "discord/delete-message":
    "(discord/delete-message request) deletes a message. Required :message; optional :channel (current conversation).",
  "discord/add-reaction":
    "(discord/add-reaction request) reacts. Required :message, :emoji; optional :channel (current conversation).",
  "discord/remove-reaction":
    "(discord/remove-reaction request) removes this bot's reaction. Required :message, :emoji; optional :channel (current conversation).",
};
const Id = z.string().regex(/^\d{17,20}$/);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Channel = z.strictObject({ channel: Id });
const Message = Channel.extend({ message: Id });

export async function discord(
  api: API,
  method: string,
  params: unknown,
  grant: Readonly<{ methods: readonly string[]; channels: readonly string[] }>,
  scope: InvocationContext,
  signal: AbortSignal,
): Promise<unknown> {
  const source = z.record(z.string(), z.unknown()).parse(params);
  const channel = Id.parse(source.channel ?? scope.channel);
  if (!grant.methods.includes(method) || channel !== scope.channel && !grant.channels.includes(channel)) {
    throw new Error("Discord binding or channel is not granted");
  }
  params = { ...source, channel };
  switch (method) {
    case "list-messages": {
      const request = Channel.extend({
        limit: z.number().int().min(1).max(100).default(20),
        before: Id.optional(),
      }).parse(params);
      return await api.channels.getMessages(channel, { limit: request.limit, before: request.before }, { signal });
    }
    case "get-message": {
      const request = Message.parse(params);
      return await api.channels.getMessage(channel, request.message, { signal });
    }
    case "create-message": {
      const request = Channel.extend({ text: Text.max(2000) }).parse(params);
      return await api.channels.createMessage(channel, {
        content: request.text,
        allowed_mentions: { parse: [AllowedMentionsTypes.User] },
      }, { signal });
    }
    case "edit-message": {
      const request = Message.extend({ text: Text.max(2000) }).parse(params);
      return await api.channels.editMessage(channel, request.message, {
        content: request.text,
        allowed_mentions: { parse: [AllowedMentionsTypes.User] },
      }, { signal });
    }
    case "delete-message": {
      const request = Message.parse(params);
      await api.channels.deleteMessage(channel, request.message, { signal });
      return true;
    }
    case "add-reaction": {
      const request = Message.extend({ emoji: Text }).parse(params);
      await api.channels.addMessageReaction(channel, request.message, request.emoji, { signal });
      return true;
    }
    case "remove-reaction": {
      const request = Message.extend({ emoji: Text }).parse(params);
      await api.channels.deleteOwnMessageReaction(channel, request.message, request.emoji, { signal });
      return true;
    }
    default:
      throw new Error("Unknown Discord binding");
  }
}
