import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { buildSpawnSpec, toWslPath } from './paths';
import type {
  ExecutionMode,
  InitializeParams,
  InitializeResponse,
  JsonRpcId,
  JsonRpcNotification,
  JsonRpcResponse,
} from './types';

export { buildSpawnSpec, formatBashCommand, shellQuote, toWslPath } from './paths';

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface CodexAppServerClientOptions {
  executionMode?: ExecutionMode;
  wslDistro?: string;
  cliCommand?: string;
  platform?: NodeJS.Platform;
  defaultTimeoutMs?: number;
  spawnFn?: SpawnFunction;
  clientInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  onProtocolError?: (error: Error) => void;
}

export interface RequestOptions {
  timeoutMs?: number;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 1_500;
const STDERR_MAX_LINES = 40;
const STDERR_MAX_CHARS = 8_192;

export class CodexAppServerClient {
  private readonly options: CodexAppServerClientOptions;
  private readonly spawnFn: SpawnFunction;
  private readonly platform: NodeJS.Platform;
  private readonly defaultTimeoutMs: number;

  private child: ChildProcess | null = null;
  private connectPromise: Promise<InitializeResponse> | null = null;
  private initialized = false;
  private disposed = false;
  private nextId = 1;

  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private stderrLines: string[] = [];

  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly notificationListeners = new Set<(notification: JsonRpcNotification) => void>();
  private readonly exitListeners = new Set<(info: ExitInfo) => void>();
  private killTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: CodexAppServerClientOptions = {}) {
    this.options = options;
    this.spawnFn = options.spawnFn ?? (spawn as SpawnFunction);
    this.platform = options.platform ?? process.platform;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.initialized && !this.disposed && this.child !== null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get effectiveMode(): ExecutionMode {
    const requested = this.options.executionMode ?? (this.platform === 'win32' ? 'wsl' : 'native');
    return this.platform === 'win32' && requested === 'wsl' ? 'wsl' : 'native';
  }

  resolveCwd(cwd: string): string {
    return this.effectiveMode === 'wsl' ? toWslPath(cwd) : cwd;
  }

  getStderrTail(): string {
    const lines = [...this.stderrLines];
    if (this.stderrBuffer.trim()) {
      lines.push(this.stderrBuffer.trimEnd());
    }
    const joined = lines.join('\n').trim();
    if (joined.length <= STDERR_MAX_CHARS) {
      return joined;
    }
    return joined.slice(joined.length - STDERR_MAX_CHARS);
  }

  onNotification(listener: (notification: JsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onExit(listener: (info: ExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async connect(): Promise<InitializeResponse> {
    if (this.disposed) {
      throw new Error('Codex app-server client has been disposed');
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.performConnect();
    try {
      return await this.connectPromise;
    } catch (error) {
      this.connectPromise = null;
      throw error;
    }
  }

  private async performConnect(): Promise<InitializeResponse> {
    const spec = buildSpawnSpec({
      platform: this.platform,
      executionMode: this.options.executionMode ?? (this.platform === 'win32' ? 'wsl' : 'native'),
      wslDistro: this.options.wslDistro,
      cliCommand: this.options.cliCommand,
    });

    const child = this.spawnFn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child = child;
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.stderrLines = [];

    if (!child.stdin || !child.stdout) {
      this.dispose();
      throw new Error('Failed to open stdio streams for codex app-server');
    }

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits while writing.
    });

    child.stdout.on('data', (chunk: Buffer | string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.handleStderrChunk(chunk);
    });

    child.on('error', (err: Error) => {
      const wrapped = this.enrichError(`Failed to spawn codex app-server (${spec.command}): ${err.message}`);
      this.rejectAllPending(wrapped);
      this.emitExit(null, null);
    });

    child.on('exit', (code, signal) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      this.flushDecoders();
      this.child = null;
      this.initialized = false;
      const err = this.enrichError(
        `codex app-server exited (${code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`})`,
      );
      this.rejectAllPending(err);
      this.emitExit(code, signal);
    });

    const initParams: InitializeParams = {
      clientInfo: {
        name: this.options.clientInfo?.name ?? 'obsidian-codex-voice',
        title: this.options.clientInfo?.title ?? 'codex voice',
        version: this.options.clientInfo?.version ?? '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    };

    try {
      const result = await this.sendRequest<InitializeResponse>('initialize', initParams);
      if (this.disposed) {
        throw new Error('Codex app-server client disposed during handshake');
      }
      this.notify('initialized', {});
      this.initialized = true;
      return result;
    } catch (error) {
      this.dispose();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    if (this.disposed) {
      throw new Error(`Cannot send "${method}": client is disposed`);
    }
    if (!this.initialized || !this.child) {
      throw new Error(`Cannot send "${method}": client is not connected`);
    }
    return this.sendRequest<T>(method, params, options);
  }

  notify(method: string, params?: unknown): void {
    if (this.disposed || !this.child?.stdin?.writable) {
      return;
    }
    const payload = params === undefined ? { method } : { method, params };
    this.writeLine(payload);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.initialized = false;

    this.rejectAllPending(new Error('Codex app-server client disposed'));
    this.notificationListeners.clear();
    this.exitListeners.clear();

    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }

    try {
      child.stdin?.end();
    } catch {
      // Ignore stream close errors during shutdown.
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // Child may already be terminated.
    }

    if (child.exitCode === null && child.signalCode === null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      }, KILL_GRACE_MS);
      this.killTimer.unref?.();
    }
  }

  private sendRequest<T>(
    method: string,
    params?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin || !child.stdin.writable) {
      return Promise.reject(new Error(`Cannot send "${method}": codex stdin is unavailable`));
    }

    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.enrichError(`Request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        const message = params === undefined ? { id, method } : { id, method, params };
        this.writeLine(message);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private writeLine(payload: unknown): void {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdoutChunk(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk);
    if (!text) {
      return;
    }
    this.stdoutBuffer += text;
    this.drainStdoutLines();
  }

  private drainStdoutLines(): void {
    // Search strictly for LF (0x0A) so U+2028/U+2029 inside JSON payloads never split lines.
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      this.processLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private flushDecoders(): void {
    const remainingOut = this.stdoutDecoder.end();
    if (remainingOut) {
      this.stdoutBuffer += remainingOut;
    }
    this.drainStdoutLines();
    if (this.stdoutBuffer.trim().length > 0) {
      const trailing = this.stdoutBuffer.endsWith('\r')
        ? this.stdoutBuffer.slice(0, -1)
        : this.stdoutBuffer;
      this.stdoutBuffer = '';
      this.processLine(trailing);
    }

    const remainingErr = this.stderrDecoder.end();
    if (remainingErr) {
      this.appendStderr(remainingErr);
    }
  }

  private processLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const error = new Error(
        `Invalid JSON-RPC line from codex app-server: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.options.onProtocolError?.(error);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    const record = parsed as Record<string, unknown>;

    // Response or error to one of our requests
    if ('id' in record && !('method' in record)) {
      const response = record as unknown as JsonRpcResponse;
      const pending = this.pending.get(response.id);
      if (!pending) {
        return;
      }
      this.pending.delete(response.id);
      clearTimeout(pending.timer);

      if (response.error) {
        const detail = response.error.message || 'Unknown RPC error';
        pending.reject(new Error(`${pending.method} failed (${response.error.code}): ${detail}`));
      } else {
        pending.resolve(response.result);
      }
      return;
    }

    // Server-initiated request: respond cleanly so server does not stall waiting
    if ('id' in record && typeof record.method === 'string') {
      try {
        this.writeLine({
          id: record.id as JsonRpcId,
          error: {
            code: -32601,
            message: `Unsupported server request "${record.method}" in codex voice`,
          },
        });
      } catch {
        // Ignore if stream closed.
      }
      return;
    }

    // Server notification
    if (typeof record.method === 'string') {
      const notification: JsonRpcNotification = {
        method: record.method,
        params: record.params,
      };
      for (const listener of [...this.notificationListeners]) {
        try {
          listener(notification);
        } catch (err) {
          this.options.onProtocolError?.(
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      }
    }
  }

  private handleStderrChunk(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
    if (text) {
      this.appendStderr(text);
    }
  }

  private appendStderr(text: string): void {
    this.stderrBuffer += text;
    let newlineIndex = this.stderrBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.stderrBuffer.slice(0, newlineIndex);
      this.stderrBuffer = this.stderrBuffer.slice(newlineIndex + 1);
      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (cleanLine.trim().length > 0) {
        this.stderrLines.push(cleanLine);
        if (this.stderrLines.length > STDERR_MAX_LINES) {
          this.stderrLines.shift();
        }
      }
      newlineIndex = this.stderrBuffer.indexOf('\n');
    }

    if (this.stderrBuffer.length > STDERR_MAX_CHARS) {
      this.stderrBuffer = this.stderrBuffer.slice(this.stderrBuffer.length - STDERR_MAX_CHARS);
    }
  }

  private enrichError(message: string): Error {
    const stderr = this.getStderrTail();
    return stderr ? new Error(`${message}\n${stderr}`) : new Error(message);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    const info: ExitInfo = {
      code,
      signal,
      stderr: this.getStderrTail(),
    };
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // Ignore listener errors during shutdown.
      }
    }
  }
}
