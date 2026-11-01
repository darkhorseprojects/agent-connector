export async function keyring(identity: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry(
    "io.darkhorseprojects.agent-connector",
    new Uint8Array(digest).toHex(),
    Deno.build.os === "linux" ? { linux: { store: "secret-service" } } : undefined,
  );
}
