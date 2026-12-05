import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';
import { CodexAppServerClient } from '../src/codex/CodexAppServerClient';

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  stdinEnded = false;

  constructor() {
    super();
    this.stdin.on('finish', () => {
      this.stdinEnded = true;
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      queueMicrotask(() => {
        this.emit('exit', null, this.signalCode);
      });
    }
    return true;
  }
}

function readJsonLines(stream: PassThrough, onLine: (msg: Record<string, unknown>) => void): void {
  let buf = '';
  stream.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.trim()) {
        onLine(JSON.parse(line) as Record<string, unknown>);
      }
      idx = buf.indexOf('\n');
    }
  });
}

describe('CodexAppServerClient', () => {
  it('completes initialize handshake and preserves U+2028/U+2029 and split UTF-8 chunks', async () => {
    const fakeChild = new FakeChildProcess();
    const receivedFromClient: Array<Record<string, unknown>> = [];

    readJsonLines(fakeChild.stdin, (msg) => {
      receivedFromClient.push(msg);
      if (msg.method === 'initialize') {
        fakeChild.stdout.write(
          JSON.stringify({
            id: msg.id,
            result: {
              codexHome: '/home/caleb/.codex',
              platformFamily: 'unix',
              platformOs: 'linux',
              userAgent: 'test',
            },
          }) + '\r\n',
        );
      } else if (msg.method === 'echo/test') {
        const payload = JSON.stringify({
          id: msg.id,
          result: { text: 'line1\u2028line2\u2029emoji 🚀' },
        }) + '\r\n';
        const bytes = Buffer.from(payload, 'utf8');
        // Split right inside the 4-byte emoji UTF-8 sequence!
        const splitAt = bytes.length - 4;
        fakeChild.stdout.write(bytes.subarray(0, splitAt));
        setTimeout(() => {
          fakeChild.stdout.write(bytes.subarray(splitAt));
        }, 5);
      }
    });

    const client = new CodexAppServerClient({
      platform: 'linux',
      spawnFn: () => fakeChild as unknown as ChildProcess,
    });

    const init = await client.connect();
    expect(init.codexHome).toBe('/home/caleb/.codex');

    expect(receivedFromClient[0]).toEqual({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'obsidian-codex-voice',
          title: 'codex voice',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    });
    expect(receivedFromClient[1]).toEqual({
      method: 'initialized',
      params: {},
    });

    const echoResult = await client.request<{ text: string }>('echo/test', { ok: true });
    expect(echoResult.text).toBe('line1\u2028line2\u2029emoji 🚀');

    client.dispose();
    expect(fakeChild.stdin.writableEnded).toBe(true);
    expect(fakeChild.killedSignals).toContain('SIGTERM');
  });

  it('spawns wsl.exe with windowsHide and PATH fallback when platform is win32 and mode is wsl', async () => {
    const fakeChild = new FakeChildProcess();
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; windowsHide?: boolean }> = [];

    readJsonLines(fakeChild.stdin, (msg) => {
      if (msg.method === 'initialize') {
        fakeChild.stdout.write(
          JSON.stringify({
            id: msg.id,
            result: {
              codexHome: '/home/caleb/.codex',
              platformFamily: 'unix',
              platformOs: 'linux',
              userAgent: 'test',
            },
          }) + '\n',
        );
      }
    });

    const client = new CodexAppServerClient({
      platform: 'win32',
      executionMode: 'wsl',
      wslDistro: 'Ubuntu-26.04',
      cliCommand: 'codex',
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, windowsHide: opts.windowsHide });
        return fakeChild as unknown as ChildProcess;
      },
    });

    await client.connect();
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe('wsl.exe');
    expect(spawnCalls[0].windowsHide).toBe(true);
    expect(spawnCalls[0].args.slice(0, 5)).toEqual(['-d', 'Ubuntu-26.04', '--', 'bash', '-lc']);
    expect(client.resolveCwd('C:\\Users\\JediArchives\\Desktop\\vault')).toBe(
      '/mnt/c/Users/JediArchives/Desktop/vault',
    );
    client.dispose();
  });

  it('delivers notifications, rejects server requests cleanly, and enriches crash errors with stderr', async () => {
    const fakeChild = new FakeChildProcess();
    const sentToServer: Array<Record<string, unknown>> = [];

    readJsonLines(fakeChild.stdin, (msg) => {
      sentToServer.push(msg);
      if (msg.method === 'initialize') {
        fakeChild.stdout.write(
          JSON.stringify({
            id: msg.id,
            result: {
              codexHome: '/home/caleb/.codex',
              platformFamily: 'unix',
              platformOs: 'linux',
              userAgent: 'test',
            },
          }) + '\n',
        );
      }
    });

    const client = new CodexAppServerClient({
      platform: 'linux',
      spawnFn: () => fakeChild as unknown as ChildProcess,
    });

    const notifications: Array<{ method: string; params?: unknown }> = [];
    client.onNotification((n) => notifications.push(n));

    await client.connect();

    // Server sends notification + unsupported server request
    fakeChild.stdout.write(
      JSON.stringify({ method: 'thread/realtime/started', params: { threadId: 't1', version: 'v3' } }) +
        '\n' +
        JSON.stringify({ id: 99, method: 'item/commandExecution/requestApproval', params: {} }) +
        '\n',
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(notifications).toEqual([
      { method: 'thread/realtime/started', params: { threadId: 't1', version: 'v3' } },
    ]);
    expect(sentToServer.some((m) => m.id === 99 && m.error !== undefined)).toBe(true);

    // Pending request fails with stderr tail when child crashes
    const pending = client.request('thread/start', { cwd: '/tmp' });
    fakeChild.stderr.write('fatal: auth expired\n');
    fakeChild.exitCode = 1;
    fakeChild.emit('exit', 1, null);

    await expect(pending).rejects.toThrow(/fatal: auth expired/);
    client.dispose();
  });
});
