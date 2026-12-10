export interface CredentialStore {
  get(name: string): string | undefined;
  require(name: string): string;
}

export class EnvCredentials implements CredentialStore {
  get(name: string): string | undefined {
    const val = Deno.env.get(name);
    return val && val.trim().length > 0 ? val.trim() : undefined;
  }

  require(name: string): string {
    const val = this.get(name);
    if (!val) {
      throw new Error(`Missing required credential environment variable: ${name}`);
    }
    return val;
  }
}

export function splitCommand(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        parts.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}
