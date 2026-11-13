import { REST } from "@discordjs/rest";
import type { APIApplicationCommandBasicOption } from "discord-api-types/v10";
import type { Agent, Deployment } from "../config.ts";

const point = {
  type: 4 as const,
  name: "point",
  description: "Event ID; omit for latest context, other events select the nearest related prompt",
  required: false,
  min_value: 1,
};
export const inspections: Record<string, {
  description: string;
  options?: APIApplicationCommandBasicOption[];
}> = {
  views: {
    description: "Inspect memory composition, windows, or summaries",
    options: [point, {
      type: 3,
      name: "mode",
      description: "Memory windows or summary sources",
      choices: ["memory", "summaries"].map((name) => ({ name, value: name })),
    }],
  },
  render: { description: "Download readable and exact model requests", options: [point] },
  "memory summarize": {
    description: "Summarize an inclusive source range; text is the summary itself",
    options: [
      { type: 4, name: "start", description: "First source event; omit for granted history", min_value: 1 },
      { type: 4, name: "end", description: "Last source event; omit for current history", min_value: 1 },
      { type: 3, name: "text", description: "The summary itself, not generation instructions", max_length: 6000 },
    ],
  },
  "memory expand": {
    description: "Return original source without modification",
    options: [point],
  },
  "memory invalidate": {
    description: "Invalidate the summary associated with a point or summary",
    options: [point],
  },
  "world view": {
    description: "Show the current world or a historical snapshot",
    options: [{ type: 3, name: "point", description: "Publication ID or image hash", required: false }],
  },
  "world rewind": {
    description: "Restore a world image; does not undo external effects",
    options: [{ type: 3, name: "point", description: "Publication ID or image hash", required: true }],
  },
};

export async function registerCommand(
  token: string,
  application: string,
  definition: Deployment,
  profiles: Readonly<Record<string, Agent>>,
) {
  const settings = definition.imports.discord!;
  const options = [
    { type: 3, name: "prompt", description: "Prompt or standalone Janet block", required: false, max_length: 6000 },
    ...(settings.images ? [{ type: 11, name: "image", description: "Image for the agent", required: false }] : []),
    ...Object.values(profiles[definition.profile].parameters).map((field) => field.option),
  ];
  if (options.length > 25) throw new TypeError("Discord permits at most 25 /agent options");
  const execute = Object.values(definition.routes.members).some((route) => route.execute !== undefined);
  const available = Object.entries(inspections).filter(([name]) =>
    name === "world rewind" ? execute : settings.inspect || name.startsWith("world ") && execute
  );
  const groups = ["world", "memory"].flatMap((group) => {
    const options = available.filter(([name]) => name.startsWith(`${group} `)).map(([name, command]) => ({
      type: 1,
      name: name.slice(group.length + 1),
      description: command.description,
      options: command.options,
    }));
    return options.length ? [{ name: group, description: `Inspect or modify ${group}`, options }] : [];
  });
  const body = [
    { name: "agent", description: "Run the agent or change your settings", options },
    { name: "reset", description: "Restore ac.yaml settings for your messages here" },
    {
      name: "head",
      description: "Show or select the event to continue from",
      options: [
        { type: 4, name: "point", description: "Event ID; 0 selects empty history", min_value: 0 },
        { type: 3, name: "memory-range", description: "Inclusive start:end; defaults to all history through the head" },
      ],
    },
    {
      name: "queue",
      description: "Queue an inquiry or manage requests",
      options: [
        { type: 1, name: "add", description: "Run an inquiry without replacing current work", options },
        { type: 1, name: "list", description: "List your waiting or active requests" },
        {
          type: 1,
          name: "abort",
          description: "Cancel without rolling back performed effects",
          options: [{ type: 3, name: "request", description: "Request ID", required: true }],
        },
      ],
    },
    { name: "abort", description: "Interrupt current work without submitting an inquiry" },
    ...available.filter(([name]) => !name.includes(" ")).map(([name, command]) => ({
      name,
      description: command.description,
      options: command.options,
    })),
    ...groups,
  ];
  await new REST({ version: "10" }).setToken(token).put(`/applications/${application}/commands`, { body });
  return new Set(body.map((command) => command.name));
}
