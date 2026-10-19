export async function keyring(account: string) {
  const { AsyncEntry } = await import(import.meta.resolve("@napi-rs/keyring")) as typeof import("@napi-rs/keyring");
  return new AsyncEntry(
    "io.darkhorseprojects.agent-connector",
    account,
    Deno.build.os === "linux" ? { linux: { store: "secret-service" } } : undefined,
  );
}

export async function loadOpenRouterKey(): Promise<string> {
  const key = await (await keyring("openrouter")).getPassword();
  if (!key) throw new Error("OpenRouter is not connected; run 'agc login openrouter'");
  return key;
}

export async function loginOpenRouter(): Promise<void> {
  if (!Deno.stdin.isTerminal()) throw new Error("OpenRouter login requires a terminal");
  const verifier = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
  const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
    .toBase64({ alphabet: "base64url", omitPadding: true });
  const url = new URL("https://openrouter.ai/auth");
  url.search = new URLSearchParams({
    code_challenge: challenge,
    code_challenge_method: "S256",
    key_label: "Agent Connector",
  })
    .toString();
  console.log(`Open this URL in a browser and authorize the key:\n${url}`);
  const code = globalThis.prompt("Authorization code: ")?.trim();
  if (!code || code.length > 4096 || /\s/.test(code)) throw new Error("invalid authorization code");
  const response = await fetch("https://openrouter.ai/api/v1/auth/keys", {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  });
  if (!response.ok) throw new Error(`OpenRouter authorization failed: HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (
    !value || typeof value !== "object" || !("key" in value) || typeof value.key !== "string" ||
    !value.key || value.key.length > 8192 || /\s/.test(value.key)
  ) throw new Error("invalid OpenRouter key response");
  await (await keyring("openrouter")).setPassword(value.key);
  console.log("OpenRouter connected globally for this OS user.");
}

export async function logoutOpenRouter(): Promise<void> {
  await (await keyring("openrouter")).deletePassword();
  console.log("Local OpenRouter credential removed. Revoke the key at OpenRouter if needed.");
}

export async function openRouterStatus(): Promise<void> {
  console.log(
    (await (await keyring("openrouter")).getPassword()) ? "OpenRouter credential stored" : "OpenRouter not connected",
  );
}
