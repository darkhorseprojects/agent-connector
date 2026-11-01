import { Buffer } from "node:buffer";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { keyring } from "./credentials.ts";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const redirectUri = "http://localhost:1455/auth/callback";
const Credential = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expires: z.number().finite(),
  account: z.string().min(1),
});
const Token = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
});

export async function codexCredential(grant?: Record<string, string>) {
  const directory = join(Deno.env.get("XDG_STATE_HOME") ?? join(homedir(), ".local", "state"), "agc");
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  using lock = await Deno.open(join(directory, "codex.lock"), {
    create: true,
    read: true,
    write: true,
    mode: 0o600,
  });
  await lock.lock(true);
  const entry = await keyring("codex");
  let saved: z.infer<typeof Credential> | undefined;
  if (!grant) {
    const source = await entry.getPassword();
    if (source === undefined) throw new Error("no Codex credential; run 'agc login codex'");
    try {
      saved = Credential.parse(JSON.parse(source));
    } catch {
      throw new Error("invalid stored Codex credential; run 'agc login codex'");
    }
    if (saved.expires > Date.now() + 60_000) return saved;
    grant = { grant_type: "refresh_token", refresh_token: saved.refresh };
  }
  const response = await fetch("https://auth.openai.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...grant, client_id: clientId }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Codex token exchange failed: HTTP ${response.status}; run 'agc login codex'`);
  }
  let credential: z.infer<typeof Credential>;
  try {
    const token = Token.parse(await response.json());
    const claims = JSON.parse(Buffer.from(token.access_token.split(".")[1], "base64url").toString("utf8"));
    credential = Credential.parse({
      access: token.access_token,
      refresh: token.refresh_token ?? saved?.refresh,
      expires: Date.now() + token.expires_in * 1000,
      account: claims["https://api.openai.com/auth"]?.chatgpt_account_id,
    });
  } catch {
    throw new Error("invalid Codex token response");
  }
  if (saved && saved.account !== credential.account) throw new Error("Codex account changed during refresh");
  await entry.setPassword(JSON.stringify(credential));
  return credential;
}

export async function loginCodex() {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");
  const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const code = Promise.withResolvers<string>();
  const server = Deno.serve({ hostname: "127.0.0.1", port: 1455, onListen() {} }, (request) => {
    const callback = new URL(request.url);
    if (request.method !== "GET" || callback.pathname !== "/auth/callback") {
      return new Response("Not found", { status: 404 });
    }
    if (callback.searchParams.get("state") !== state) return new Response("State mismatch", { status: 400 });
    if (callback.searchParams.has("error")) {
      code.reject(new Error("Codex authorization was denied"));
      return new Response("Authorization denied", { status: 400 });
    }
    const value = callback.searchParams.get("code");
    if (!value) return new Response("Missing authorization code", { status: 400 });
    code.resolve(value);
    return new Response("Authorization received. Return to your terminal.", {
      headers: { "Cache-Control": "no-store" },
    });
  });
  const timeout = setTimeout(() => code.reject(new Error("Codex login timed out")), 300_000);
  let authorizationCode: string;
  try {
    const url = new URL("https://auth.openai.com/oauth/authorize");
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile email offline_access",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "agc",
    }).toString();
    console.log(`Open in your browser:\n${url}`);
    authorizationCode = await code.promise;
  } finally {
    clearTimeout(timeout);
    await server.shutdown();
  }
  const credential = await codexCredential({
    grant_type: "authorization_code",
    code: authorizationCode,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
  console.log(`Signed in to Codex account ${credential.account}`);
}
