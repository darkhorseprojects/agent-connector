import {
  ACCEPTED_MIME,
  Assembler,
  chunkMedia,
  encode,
  formatError,
  frames,
  isDiagnostic,
  type AcceptedPayload,
  type CompletedItem,
  type Diagnostic,
  type Frame,
  type FrameError,
  type Json,
  type Media,
} from "@portable-agents/sdk";
import type { CapabilityRegistry } from "./capabilities.ts";
import type { Policy } from "./policy.ts";

export type CallMediaInput = {
  item?: string;
  media: Media;
  bytes: Uint8Array;
};

export type CommandOptionSpec = {
  name: string;
  type: "string" | "integer" | "boolean";
  description: string;
};

export type CommandSpec = {
  name: string;
  description: string;
  options?: CommandOptionSpec[];
};

export type AgentDescription = {
  name: string;
  version?: string;
  commands: CommandSpec[];
};

export class PaCallError extends Error {
  readonly diagnostic?: Diagnostic;

  constructor(readonly frameError: FrameError) {
    super(formatError(frameError));
    this.name = "PaCallError";
    if (isDiagnostic(frameError)) {
      this.diagnostic = frameError;
    }
  }
}

export type ActiveCallHooks = {
  actor?: string;
  channel?: string;
  guild?: string;
  allowedCapabilities: Set<string>;
  onAccepted?: (payload: AcceptedPayload) => void | Promise<void>;
  onEmit?: (item: CompletedItem) => void | Promise<void>;
  onPrivateChunk?: (item: CompletedItem) => void | Promise<void>;
  resolve: (value: Json | undefined) => void;
  reject: (err: Error) => void;
};

export type HostOptions = {
  id: string;
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  allowedImports?: string[];
  capabilities: CapabilityRegistry;
  policy: Policy;
  stopMs?: number;
  restartDelayMs?: number;
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class AgentHost {
  private child: Deno.ChildProcess | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private nextCallId = 1;
  private readonly activeCalls = new Map<number, ActiveCallHooks>();
  private readonly assembler = new Assembler();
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

  async describe(timeoutMs = 5000): Promise<AgentDescription | null> {
    try {
      const res = await Promise.race([
        this.call({ value: { op: "describe" }, imports: {} }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("describe timeout")), timeoutMs)),
      ]);
      if (!res || typeof res !== "object" || Array.isArray(res)) return null;
      const obj = res as Record<string, unknown>;
      const commands = Array.isArray(obj.commands) ? obj.commands as CommandSpec[] : [];
      return {
        name: typeof obj.name === "string" ? obj.name : this.opts.id,
        version: typeof obj.version === "string" ? obj.version : undefined,
        commands,
      };
    } catch {
      return null;
    }
  }

  async call(params: {
    value?: Json;
    imports?: Record<string, string>;
    chunks?: CallMediaInput[];
    actor?: string;
    channel?: string;
    guild?: string;
    onAccepted?: (payload: AcceptedPayload) => void | Promise<void>;
    onEmit?: (item: CompletedItem) => void | Promise<void>;
    onPrivateChunk?: (item: CompletedItem) => void | Promise<void>;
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
        onAccepted: params.onAccepted,
        onEmit: params.onEmit,
        onPrivateChunk: params.onPrivateChunk,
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
        for (const frame of chunkMedia(id, ch.media, ch.bytes, ch.item)) {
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
      cwd: this.opts.cwd,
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

      const active = this.activeCalls.get(completed.id);
      if (!active) return;

      if (completed.media.emit) {
        if (active.onEmit) await active.onEmit(completed);
      } else if (completed.media.mime === ACCEPTED_MIME) {
        if (active.onAccepted) {
          const payload = JSON.parse(utf8Decoder.decode(completed.bytes)) as AcceptedPayload;
          await active.onAccepted(payload);
        }
      } else if (active.onPrivateChunk) {
        await active.onPrivateChunk(completed);
      }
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
    if (!frame.to) {
      await this.sendFrame({
        type: "end",
        id: frame.id,
        error: { code: "InvalidCall", message: "child capability call missing required to: [parentCallId, name]" },
      });
      return;
    }
    const [parentCallId, capName] = frame.to;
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
          emitChunk: async (media, bytes, item) => {
            for (const chFrame of chunkMedia(frame.id, media, bytes, item)) {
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
    const encoded = encode(frame);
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
