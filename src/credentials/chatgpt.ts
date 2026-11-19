import { createRemoteJWKSet, jwtVerify } from "jose";
import { join } from "node:path";
import { z } from "zod";
import { dataDirectory } from "../config.ts";
import { keyring } from "./keyring.ts";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
const Session = z.object({
  client: z.string(),
  subject: z.string(),
  id: z.string(),
  access: z.string(),
  refresh: z.string(),
  expires: z.number(),
  scope: z.string(),
});
const Token = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  id_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.literal("Bearer", { error: "Expected bearer token" }).or(z.literal("bearer")),
});
const random = () => crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });

export async function chatgpt(handle: string, profile: string, login: boolean) {
  if (!handle || !/^[\w.-]{1,64}$/.test(profile)) throw new Error("Invalid credential profile");
  await Deno.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  using lock = await Deno.open(join(dataDirectory, "chatgpt.lock"), { create: true, write: true, mode: 0o600 });
  await lock.lock(true);
  const record = await keyring(JSON.stringify(["chatgpt", handle, profile]));
  const stored = await record.getPassword();
  const saved = stored === undefined ? undefined : Session.parse(JSON.parse(stored));
  let client = saved?.client;
  let nonce: string | undefined;
  let grant: Record<string, string>;
  if (login) {
    const host = await keyring("chatgpt:host");
    let identity = await host.getPassword();
    if (!identity) {
      identity = `urn:uuid:${crypto.randomUUID()}`;
      await host.setPassword(identity);
    }
    const state = random(), verifier = random();
    nonce = random();
    const callback = Promise.withResolvers<URLSearchParams>();
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
      const url = new URL(request.url);
      if (request.method !== "GET" || url.pathname !== "/auth/callback" || url.searchParams.get("state") !== state) {
        return new Response("Invalid callback", { status: 400 });
      }
      callback.resolve(url.searchParams);
      return new Response("Return to Agent Connector to finish sign-in.", {
        headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    });
    const redirect = `http://127.0.0.1:${server.addr.port}/auth/callback`;
    const timeout = setTimeout(() => callback.reject(new Error("Sign-in timed out")), 300_000);
    try {
      const url = new URL(`${issuer}/api/accounts/authorize`);
      url.search = new URLSearchParams({
        client_id: client ?? "dynamic_agent_client",
        ...(client ? { id_token_hint: saved!.id } : { agent_name_hint: "Agent Connector" }),
        ext_agent_host_id: identity,
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        resource,
        redirect_uri: redirect,
        response_type: "code",
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
          .toBase64({ alphabet: "base64url", omitPadding: true }),
      }).toString();
      const [program, ...args] = Deno.build.os === "windows"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler"]
        : [Deno.build.os === "darwin" ? "open" : "xdg-open"];
      const browser = new Deno.Command(program, {
        args: [...args, url.href],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();
      void browser.status.then((s) => {
        if (!s.success) callback.reject(new Error("Could not open system browser"));
      });
      const result = await callback.promise;
      if (result.has("error") || !result.get("code")) throw new Error("ChatGPT sign-in was not authorized");
      const issued = result.get("client_id");
      if ((!client && !issued) || issued === "dynamic_agent_client" || (client && issued && client !== issued)) {
        throw new Error("Invalid ChatGPT registration");
      }
      client ??= issued!;
      grant = {
        grant_type: "authorization_code",
        code: result.get("code")!,
        code_verifier: verifier,
        redirect_uri: redirect,
      };
    } finally {
      clearTimeout(timeout);
      await server.shutdown();
    }
  } else {
    if (!saved) throw new Error("Run agc login chatgpt DIRECTORY for this profile");
    if (saved.expires > Date.now() + 60_000) return saved.access;
    grant = { grant_type: "refresh_token", refresh_token: saved.refresh };
  }
  const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ ...grant, client_id: client!, resource }),
  });
  if (!response.ok) throw new Error(`ChatGPT token exchange: HTTP ${response.status}`);
  const token = Token.parse(await response.json());
  const scope = token.scope ?? (!login && saved?.scope);
  if (!scope || !scope.split(" ").includes("chatgpt.tokens.use.direct")) {
    throw new Error("ChatGPT plan use not granted");
  }
  let subject = saved?.subject;
  if (token.id_token) {
    const { payload } = await jwtVerify(token.id_token, jwks, {
      issuer,
      audience: client!,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "iat"],
    });
    if (!payload.sub || (nonce && payload.nonce !== nonce) || (subject && subject !== payload.sub)) {
      throw new Error("ChatGPT identity mismatch");
    }
    subject = payload.sub;
  } else if (login) throw new Error("Missing ID token");
  await record.setPassword(
    JSON.stringify(
      Session.parse({
        client,
        subject,
        id: token.id_token ?? saved?.id,
        access: token.access_token,
        refresh: token.refresh_token ?? (!login ? saved?.refresh : undefined),
        expires: Date.now() + token.expires_in * 1000,
        scope,
      }),
    ),
  );
  return token.access_token;
}
