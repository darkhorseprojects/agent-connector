import { REST } from "@discordjs/rest";

export async function registerCommand(token: string, application: string) {
  await new REST({ version: "10", retries: 0 }).setToken(token).put(`/applications/${application}/commands`, {
    body: [{
      name: "agent",
      description: "Invoke the agent",
      options: [
        { type: 3, name: "prompt", description: "Input for the agent", required: true, max_length: 6000 },
        { type: 3, name: "policy", description: "Explicit policy, if authorized", required: false },
      ],
    }],
  });
}
