const encoder = new TextEncoder();

export async function readSecret(label: string): Promise<string> {
  if (!Deno.stdin.isTerminal()) throw new Error("secret input requires a terminal");
  await Deno.stdout.write(encoder.encode(`${label}: `));
  const input = new Uint8Array(1);
  const secret: number[] = [];
  Deno.stdin.setRaw(true);
  try {
    while (true) {
      if (await Deno.stdin.read(input) === null) throw new Error("secret input ended unexpectedly");
      const byte = input[0];
      if (byte === 3) throw new DOMException("secret input interrupted", "AbortError");
      if (byte === 10 || byte === 13) break;
      if (byte === 8 || byte === 127) secret.pop();
      else {
        if (byte < 33 || byte > 126 || secret.length === 8192) throw new Error("secret contains invalid input");
        secret.push(byte);
      }
    }
  } finally {
    Deno.stdin.setRaw(false);
    await Deno.stdout.write(encoder.encode("\n"));
  }
  if (!secret.length) throw new Error("token cannot be empty");
  return String.fromCharCode(...secret);
}

export async function keyring(identity: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry(
    "io.darkhorseprojects.agent-connector",
    new Uint8Array(digest).toHex(),
    Deno.build.os === "linux" ? { linux: { store: "secret-service" } } : undefined,
  );
}
