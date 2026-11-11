import { z } from "zod";
import { AgentError } from "../agent.ts";
import { AllowedMentionsTypes } from "discord-api-types/v10";
import type { API } from "@discordjs/core/http-only";
import { type DiscordState, type Owner } from "./state.ts";

export const discordExports = {
  context: "(discord/context) returns the authenticated Discord context.",
  "list-messages": "(discord/list-messages &opt limit before) lists channel messages with provenance.",
  "get-message": "(discord/get-message id) returns a message with provenance.",
  receipt: "(discord/receipt operation) returns a known create-message receipt; unknown does not prove non-delivery.",
  "create-message": "(discord/create-message text) sends text to the current channel.",
  "edit-message": "(discord/edit-message id text) edits a message owned by this request.",
  "delete-message": "(discord/delete-message id) deletes an owned message.",
  "add-reaction": "(discord/add-reaction id emoji) reacts to the inquiry or an owned message.",
  "remove-reaction": "(discord/remove-reaction id emoji) removes this bot's reaction.",
};
const Id = z.string().regex(/^\d{17,20}$/);
const Text = z.string().min(1).regex(/^[^\0]+$/);
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("context"), args: z.tuple([]) }),
  z.strictObject({
    type: z.literal("list-messages"),
    args: z.tuple([z.number().int().min(1).max(100).nullish(), Id.nullish()]),
  }),
  z.strictObject({ type: z.literal("get-message"), args: z.tuple([Id]) }),
  z.strictObject({ type: z.literal("receipt"), args: z.tuple([Text]) }),
  z.strictObject({ type: z.literal("create-message"), args: z.tuple([Text.max(2000)]) }),
  z.strictObject({ type: z.literal("edit-message"), args: z.tuple([Id, Text.max(2000)]) }),
  z.strictObject({ type: z.literal("delete-message"), args: z.tuple([Id]) }),
  z.strictObject({ type: z.literal("add-reaction"), args: z.tuple([Id, Text]) }),
  z.strictObject({ type: z.literal("remove-reaction"), args: z.tuple([Id, Text]) }),
]);

export async function discord(
  api: API,
  owner: Owner,
  method: string,
  args: unknown[],
  state: DiscordState,
  states: DiscordState[],
  persistent: boolean,
  signal: AbortSignal,
  operation: string,
  authorize: (owner: Owner) => Promise<unknown>,
): Promise<unknown> {
  const request = Request.parse({ type: method, args });
  const context = owner.context;
  switch (request.type) {
    case "context":
      return context;
    case "receipt":
      return state.receipt(owner.request, request.args[0]);
    case "list-messages": {
      const messages = await api.channels.getMessages(context.channel, {
        limit: request.args[0] ?? 20,
        before: request.args[1] ?? undefined,
      }, { signal });
      const provenance = new Map(
        states.flatMap((state) => [...state.provenance(messages.map((message) => message.id))]),
      );
      return messages.map((message) => ({ ...message, presentation: provenance.get(message.id) }));
    }
    case "get-message": {
      const id = request.args[0];
      const channel = id === context.message && context.messageChannel ? context.messageChannel : context.channel;
      const message = await api.channels.getMessage(channel, id, { signal });
      const provenance = new Map(states.flatMap((state) => [...state.provenance([id])]));
      return { ...message, presentation: provenance.get(id) };
    }
    case "create-message":
      return await state.deliver(
        owner,
        context.channel,
        { key: `import:${operation}`, content: request.args[0], mentions: true },
        persistent,
        api,
        signal,
        authorize,
      );
    default: {
      const id = request.args[0];
      const reaction = request.type === "add-reaction" || request.type === "remove-reaction";
      const original = reaction && context.messageChannel !== undefined && id === context.message;
      if (!original && !state.owns(owner.request, id)) {
        throw new AgentError(
          "MessageOwnershipDenied",
          "Connector only permits modifying messages owned by this request",
        );
      }
      const channel = original ? context.messageChannel! : context.channel;
      switch (request.type) {
        case "edit-message":
          await api.channels.editMessage(channel, id, {
            content: request.args[1],
            allowed_mentions: { parse: [AllowedMentionsTypes.User] },
          }, { signal });
          break;
        case "delete-message":
          await api.channels.deleteMessage(channel, id, { signal });
          break;
        case "add-reaction":
          await api.channels.addMessageReaction(channel, id, request.args[1], { signal });
          break;
        case "remove-reaction":
          await api.channels.deleteOwnMessageReaction(channel, id, request.args[1], { signal });
      }
      return true;
    }
  }
}
