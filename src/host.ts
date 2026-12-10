import {
  chunkBytes,
  decodeBase64,
  encode,
  frames,
  type Frame,
  type Json,
  type Media,
} from "@portable-agents/sdk";
import type { CapabilityRegistry } from "./capabilities.ts";
import type { Policy } from "./policy.ts";

export function formatError(err: Json): string {
  if (typeof err === "string") return err;
  return JSON.stringify(err);
}

export type CompletedItem = {
  id: number;
  item: string;
  media: Media;
  bytes: Uint8Array;
};

class ChunkAssembler {
  private readonly items = new Map<string, { id: number; item: string; media: Media; parts: Uint8Array[]; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxItemBytes = 16 * 1024 * 1024,
    private readonly maxTotalBytes = 64 * 1024 * 1024,
  ) {}

  push(frame: Extract<Frame, { type: "chunk" }>): CompletedItem | null {
    const item = frame.item ?? "";
    const key = `${frame.id}:${item}`;
    const raw = decodeBase64(frame.data);
    if (this.totalBytes + raw.length > this.maxTotalBytes) {
      throw new Error("PA chunk assembler total limit exceeded");
    }

    let entry = this.items.get(key);
    if (!entry) {
      if (!frame.media) throw new Error("PA first chunk missing media metadata");
      if (raw.length > this.maxItemBytes) throw new Error("PA chunk assembler item limit exceeded");
      if (!frame.more) {
        return { id: frame.id, item, media: frame.media, bytes: raw };
      }
      entry = { id: frame.id, item, media: frame.media, parts: [raw], bytes: raw.length };
      this.items.set(key, entry);
      this.totalBytes += raw.length;
      return null;
    }

    if (entry.bytes + raw.length > this.maxItemBytes) {
      throw new Error("PA chunk assembler item limit exceeded");
    }
    entry.parts.push(raw);
    entry.bytes += raw.length;
    this.totalBytes += raw.length;

    if (frame.more) return null;

    this.items.delete(key);
    this.totalBytes -= entry.bytes;
    const merged = new Uint8Array(entry.bytes);
    let off = 0;
    for (const p of entry.parts) {
      merged.set(p, off);
      off += p.length;
    }
    return { id: entry.id, item: entry.item, media: entry.media, bytes: merged };
  }

  dropCall(callId: number): void {
    const prefix = `${callId}:`;
    for (const [k, v] of this.items.entries()) {
      if (k.startsWith(prefix)) {
        this.totalBytes -= v.bytes;
        this.items.delete(k);
      }
    }
  }
}

export type CallMediaInput = {
  item?: string;
  media: Media;
  bytes: Uint8Array;
};

export type JsonSchema = {
  type?: string;
  description?: string;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, JsonSchema>;
};

export type CommandSpec = {
  description?: string;
  schema?: JsonSchema;
};

export class PaCallError extends Error {
  constructor(readonly frameError: Json) {
    super(formatError(frameError));
    this.name = "PaCallError";
  }
}

export type ActiveCallHooks = {
  actor?: string;
  channel?: string;
  guild?: string;
  allowedCapabilities: Set<string>;
  onEmit?: (item: CompletedItem) => void | Promise<void>;
  resolve: (value: Json | undefined) => void;
  reject: (err: Error) => void;
};

export type HostOptions = {
  id: string;
  command: string[];
  env?: Record<string, string>;
  allowedImports?: string[];
  allowedOptions?: string[];
  baseConfig?: Record<string, Json>;
  capabilities: CapabilityRegistry;
  policy: Policy;
  stopMs?: number;
  restartDelayMs?: number;
};

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class AgentHost {
  private child: Deno.ChildProcess | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private nextCallId = 1;
  private readonly activeCalls = new Map<number, ActiveCallHooks>();
  private readonly pendingCaps = new Map<number, { frame: Extract<Frame, { type: "call" }>; chunks: CompletedItem[] }>();
  private readonly assembler = new ChunkAssembler();
  private stopping = false;

  constructor(readonly opts: HostOptions) {}

  get id(): string {
    return this.opts.id;
  }

  start(): void {
    this.stopping = false;
    this.spawnProcess();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    if (this.writer) {
      try {
        await this.writer.close();
      } catch {
        // ignore close errors on shutdown
      }
      this.writer = null;
    }
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      const stopMs = this.opts.stopMs ?? 5000;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, stopMs);
      try {
        await child.status;
      } catch {
        // ignore
      } finally {
        clearTimeout(timer);
      }
    }
    this.failAllCalls(new Error("agent host stopped"));
  }

  async readSchema(timeoutMs = 5000): Promise<JsonSchema | null> {
    if (this.opts.command.length === 0) return null;
    const [cmd, ...args] = this.opts.command;
    try {
      const proc = new Deno.Command(cmd, {
        args: [...args, "--schema", "--json"],
        env: this.opts.env,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      });
      const out = await Promise.race([
        proc.output(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("schema timeout")), timeoutMs)),
      ]);
      if (!out.success) return null;
      const parsed = JSON.parse(utf8Decoder.decode(out.stdout)) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as JsonSchema;
    } catch {
      return null;
    }
  }

  async readCommands(timeoutMs = 5000): Promise<Record<string, CommandSpec> | null> {
    if (this.opts.command.length === 0) return null;
    const [cmd, ...args] = this.opts.command;
    try {
      const proc = new Deno.Command(cmd, {
        args: [...args, "--commands", "--json"],
        env: this.opts.env,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      });
      const out = await Promise.race([
        proc.output(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("commands timeout")), timeoutMs)),
      ]);
      if (!out.success) return null;
      const parsed = JSON.parse(utf8Decoder.decode(out.stdout)) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as Record<string, CommandSpec>;
    } catch {
      return null;
    }
  }

  async runCommand(
    name: string,
    flags: Record<string, string | number | boolean> = {},
    timeoutMs = 15000,
  ): Promise<string> {
    if (this.opts.command.length === 0) {
      throw new Error(`target '${this.opts.id}' has empty command`);
    }
    const [cmd, ...baseArgs] = this.opts.command;
    const cliArgs = [...baseArgs, name];
    for (const [k, v] of Object.entries(flags)) {
      if (v === undefined || v === false) continue;
      if (v === true) {
        cliArgs.push(`--${k}`);
      } else {
        cliArgs.push(`--${k}`, String(v));
      }
    }
    const proc = new Deno.Command(cmd, {
      args: cliArgs,
      env: this.opts.env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    });
    const out = await Promise.race([
      proc.output(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`command '${name}' timed out`)), timeoutMs)),
    ]);
    const stdout = utf8Decoder.decode(out.stdout).trim();
    if (!out.success) {
      const stderr = utf8Decoder.decode(out.stderr).trim();
      throw new Error(stderr || stdout || `command '${name}' exited with code ${out.code}`);
    }
    return stdout || "ok";
  }

  async call(params: {
    value?: Json;
    imports?: Record<string, string>;
    chunks?: CallMediaInput[];
    actor?: string;
    channel?: string;
    guild?: string;
      onEmit?: (item: CompletedItem) => void | Promise<void>;
    }): Promise<Json | undefined> {
    if (!this.writer) {
      throw new Error(`target agent '${this.opts.id}' is not running`);
    }
    const id = this.nextCallId++;
    const imports = params.imports ?? this.opts.capabilities.declarations(this.opts.allowedImports);
    const allowedCapabilities = new Set(Object.keys(imports));

    const resultPromise = new Promise<Json | undefined>((resolve, reject) => {
      this.activeCalls.set(id, {
        actor: params.actor,
        channel: params.channel,
        guild: params.guild,
        allowedCapabilities,
        onEmit: params.onEmit,
        resolve,
        reject,
      });
    });

    const callFrame: Frame = {
      type: "call",
      id,
      ...(params.value !== undefined ? { value: params.value } : {}),
      ...(Object.keys(imports).length > 0 ? { imports } : {}),
    };
    await this.sendFrame(callFrame);

    if (params.chunks) {
      for (const ch of params.chunks) {
        for (const frame of chunkBytes(id, ch.media, ch.bytes, ch.item)) {
          await this.sendFrame(frame);
        }
      }
    }

    return await resultPromise;
  }

  private spawnProcess(): void {
    if (this.opts.command.length === 0) {
      throw new Error("target command must not be empty");
    }
    const [cmd, ...args] = this.opts.command;
    const command = new Deno.Command(cmd, {
      args,
      env: this.opts.env,
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    });

    const child = command.spawn();
    this.child = child;
    this.writer = child.stdin.getWriter();

    void this.readLoop(child);
    void this.watchExit(child);
  }

  private async watchExit(child: Deno.ChildProcess): Promise<void> {
    const status = await child.status;
    if (this.child === child) {
      this.child = null;
      this.writer = null;
    }
    this.failAllCalls(
      new Error(`target '${this.opts.id}' exited (code=${status.code}, signal=${status.signal ?? "none"})`),
    );
    if (!this.stopping) {
      const delay = this.opts.restartDelayMs ?? 2000;
      console.error(`[agc] target '${this.opts.id}' exited with code ${status.code}; restarting in ${delay}ms`);
      setTimeout(() => {
        if (!this.stopping) this.spawnProcess();
      }, delay);
    }
  }

  private async readLoop(child: Deno.ChildProcess): Promise<void> {
    try {
      for await (const frame of frames(child.stdout)) {
        await this.handleFrame(frame);
      }
    } catch (err) {
      console.error(`[agc] target '${this.opts.id}' stdout read error:`, err);
    }
  }

  private async handleFrame(frame: Frame): Promise<void> {
    if (frame.type === "call") {
      void this.handleCapabilityCall(frame);
      return;
    }

    if (frame.type === "chunk") {
      const completed = this.assembler.push(frame);
      if (!completed) return;

      const pendingCap = this.pendingCaps.get(completed.id);
      if (pendingCap) {
        pendingCap.chunks.push(completed);
        if (completed.item === "") {
          this.pendingCaps.delete(completed.id);
          void this.dispatchCapabilityCall(pendingCap.frame, pendingCap.chunks);
        }
        return;
      }

      const active = this.activeCalls.get(completed.id);
      if (!active) return;

      if (active.onEmit) await active.onEmit(completed);
      return;
    }

    if (frame.type === "end") {
      this.assembler.dropCall(frame.id);
      const active = this.activeCalls.get(frame.id);
      if (!active) return;
      this.activeCalls.delete(frame.id);
      if (frame.error !== undefined) {
        active.reject(new PaCallError(frame.error));
      } else {
        active.resolve(frame.value);
      }
    }
  }

  private async handleCapabilityCall(frame: Extract<Frame, { type: "call" }>): Promise<void> {
    if (!frame.to || !Array.isArray(frame.to)) {
      await this.sendFrame({
        type: "end",
        id: frame.id,
        error: { code: "InvalidCall", message: "child capability call missing required to: [parentCallId, name]" },
      });
      return;
    }
    if (frame.value === undefined) {
      this.pendingCaps.set(frame.id, { frame, chunks: [] });
      return;
    }
    await this.dispatchCapabilityCall(frame, []);
  }

  private async dispatchCapabilityCall(
    frame: Extract<Frame, { type: "call" }>,
    chunks: CompletedItem[],
  ): Promise<void> {
    const [parentCallId, capName] = frame.to!;
    const parent = this.activeCalls.get(parentCallId);
    if (!parent) {
      await this.sendFrame({
        type: "end",
        id: frame.id,
        error: { code: "InactiveParent", message: `parent call ${parentCallId} is not active` },
      });
      return;
    }
    if (!parent.allowedCapabilities.has(capName)) {
      await this.sendFrame({
        type: "end",
        id: frame.id,
        error: { code: "Unauthorized", message: `capability not imported on call ${parentCallId}: ${capName}` },
      });
      return;
    }

    try {
      const value = await this.opts.capabilities.invoke(
        capName,
        frame.value,
        {
          parentCallId,
          callId: frame.id,
          target: this.opts.id,
          actor: parent.actor,
          channel: parent.channel,
          guild: parent.guild,
          chunks,
          emitChunk: async (media, bytes, item) => {
            for (const chFrame of chunkBytes(frame.id, media, bytes, item)) {
              await this.sendFrame(chFrame);
            }
          },
        },
        this.opts.policy,
      );
      await this.sendFrame({
        type: "end",
        id: frame.id,
        ...(value !== undefined ? { value } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.sendFrame({
        type: "end",
        id: frame.id,
        error: { code: "CapabilityError", message: msg },
      });
    }
  }

  private sendFrame(frame: Frame): Promise<void> {
    const encoded = textEncoder.encode(encode(frame));
    const task = this.writeQueue.then(async () => {
      if (!this.writer) throw new Error("cannot write frame: target stdin closed");
      await this.writer.write(encoded);
    });
    this.writeQueue = task.catch(() => {});
    return task;
  }

  private failAllCalls(err: Error): void {
    for (const [id, active] of this.activeCalls.entries()) {
      this.assembler.dropCall(id);
      active.reject(err);
    }
    this.activeCalls.clear();
  }
}
