// A JSON-RPC 2.0 client for one `vibe-app-server` child process over stdio.
//
// One process serves one Archon turn: the provider starts it, opens or resumes the session,
// runs the turn and closes it. Vibe persists sessions under its own home, so a later turn's
// process resumes the same session. Stdout carries only protocol frames (vibe guarantees it);
// stderr is drained and dropped, because it can carry user-message text.
import { type ChildProcess, spawn } from 'node:child_process';
import { type RpcErrorPayload, rpcErrorSchema } from './wire';

/** Vibe answered a request with a JSON-RPC error. `code` and `data` are vibe's structured values. */
export class VibeRpcError extends Error {
  readonly code: string | number;
  readonly data: unknown;
  readonly method: string;
  constructor(method: string, error: RpcErrorPayload) {
    super(`${method}: ${String(error.code)}: ${error.message}`);
    this.name = 'VibeRpcError';
    this.method = method;
    this.code = error.code;
    this.data = error.data;
  }
}

/** The app-server process exited, or could not start, while work was outstanding. */
export class VibeProcessError extends Error {
  readonly kind: 'spawn_failed' | 'exited';
  /** The spawn error's errno code (`ENOENT`), when the process never started. */
  readonly errno?: string;
  constructor(kind: 'spawn_failed' | 'exited', message: string, errno?: string) {
    super(message);
    this.name = 'VibeProcessError';
    this.kind = kind;
    if (errno !== undefined) this.errno = errno;
  }
}

/** Vibe sent something this provider cannot read: a version drift, not a vendor failure. */
export class VibeProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VibeProtocolError';
  }
}

export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;
export type NotificationHandler = (method: string, params: unknown) => void;

export interface VibeAppServerOptions {
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  onServerRequest: ServerRequestHandler;
  onNotification: NotificationHandler;
  /** Called once when the connection ends for any reason: exit, protocol error or close. */
  onClosed?: (error: Error | undefined) => void;
}

/** Vibe answers a method it does not serve with this standard JSON-RPC code. */
const METHOD_NOT_FOUND = -32601;
/** Grace for a clean exit after stdin closes, before the process is signalled. */
const EXIT_GRACE_MS = 5_000;
const KILL_GRACE_MS = 2_000;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class VibeAppServer {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private readonly exited: Promise<void>;
  private nextId = 1;
  private buffer = '';
  private closedError: Error | undefined;
  private closed = false;

  private constructor(private readonly options: VibeAppServerOptions) {
    this.child = spawn(options.binary, [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr?.resume();
    // A write to a process that already died fails with EPIPE. Without a listener the
    // stream's 'error' event would crash the plugin; the exit handler reports the death.
    this.child.stdin?.on('error', () => {
      this.fail(new VibeProcessError('exited', 'vibe-app-server closed its input'));
    });
    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.fail(
          new VibeProcessError(
            'exited',
            `vibe-app-server exited (${signal ?? `code ${String(code)}`})`
          )
        );
        resolve();
      });
      this.child.once('error', (error: NodeJS.ErrnoException) => {
        this.fail(
          new VibeProcessError('spawn_failed', `could not start ${options.binary}`, error.code)
        );
        resolve();
      });
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (data: string) => this.read(data));
  }

  static start(options: VibeAppServerOptions): VibeAppServer {
    return new VibeAppServer(options);
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        this.closedError ?? new VibeProcessError('exited', 'connection closed')
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
  }

  /** Ends the connection and waits for the process: stdin close, then SIGTERM, then SIGKILL. */
  async close(): Promise<void> {
    this.fail(undefined);
    this.child.stdin?.end();
    if (await this.waitForExit(EXIT_GRACE_MS)) return;
    this.child.kill('SIGTERM');
    if (await this.waitForExit(KILL_GRACE_MS)) return;
    this.child.kill('SIGKILL');
    await this.exited;
  }

  private waitForExit(ms: number): Promise<boolean> {
    return Promise.race([
      this.exited.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms).unref()),
    ]);
  }

  private write(message: object): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return;
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  private read(data: string): void {
    this.buffer += data;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim().length > 0) this.dispatch(line);
      if (this.closed) return;
      newline = this.buffer.indexOf('\n');
    }
  }

  private dispatch(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.fail(
        new VibeProtocolError(
          `vibe-app-server wrote a line that is not JSON (${line.length} bytes)`
        )
      );
      return;
    }
    const { id, method } = message;
    if (typeof method === 'string') {
      if (id === undefined) {
        this.options.onNotification(method, message.params);
      } else {
        this.answer(id, method, message.params);
      }
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (message.error !== undefined) {
      const parsed = rpcErrorSchema.safeParse(message.error);
      pending.reject(
        parsed.success
          ? new VibeRpcError(pending.method, parsed.data)
          : new VibeProtocolError(`${pending.method}: malformed error reply`)
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private answer(id: unknown, method: string, params: unknown): void {
    this.options.onServerRequest(method, params).then(
      result => this.write({ jsonrpc: '2.0', id, result }),
      (error: unknown) => {
        const unsupported = error instanceof UnsupportedServerRequest;
        this.write({
          jsonrpc: '2.0',
          id,
          error: {
            code: unsupported ? METHOD_NOT_FOUND : -32603,
            message: unsupported ? `${method} is not served by Archon` : 'Archon handler failed',
          },
        });
      }
    );
  }

  private fail(error: Error | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.closedError = error;
    for (const pending of this.pending.values()) {
      pending.reject(error ?? new VibeProcessError('exited', 'connection closed'));
    }
    this.pending.clear();
    this.options.onClosed?.(error);
  }
}

/** Thrown by a server-request handler for a method this provider does not serve. */
export class UnsupportedServerRequest extends Error {
  constructor(method: string) {
    super(`unsupported server request ${method}`);
    this.name = 'UnsupportedServerRequest';
  }
}
