import { describe, expect, it, vi } from 'vitest';
import type { ExitInfo } from '../src/codex/CodexAppServerClient';
import type { JsonRpcNotification } from '../src/codex/types';
import {
  CodexRealtimeSession,
  type AppServerClientLike,
  type AudioElementLike,
} from '../src/voice/CodexRealtimeSession';

class FakeMediaStreamTrack {
  enabled = true;
  stopped = false;
  kind = 'audio';
  stop(): void {
    this.stopped = true;
  }
}

class FakeMediaStream {
  constructor(private readonly tracks: FakeMediaStreamTrack[]) {}
  getTracks(): MediaStreamTrack[] {
    return this.tracks as unknown as MediaStreamTrack[];
  }
  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks as unknown as MediaStreamTrack[];
  }
}

class FakeDataChannel {
  closed = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(public readonly label: string) {}
  close(): void {
    this.closed = true;
  }
}

class FakePeerConnection {
  iceGatheringState: RTCIceGatheringState = 'complete';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;

  addedTracks: MediaStreamTrack[] = [];
  dataChannels: FakeDataChannel[] = [];
  closed = false;
  callOrder: string[] = [];

  addTrack(track: MediaStreamTrack): RTCRtpSender {
    this.addedTracks.push(track);
    this.callOrder.push('addTrack');
    return {} as RTCRtpSender;
  }

  createDataChannel(label: string): RTCDataChannel {
    const dc = new FakeDataChannel(label);
    this.dataChannels.push(dc);
    this.callOrder.push(`createDataChannel:${label}`);
    return dc as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.callOrder.push('createOffer');
    return { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.callOrder.push('setLocalDescription');
    this.localDescription = desc as RTCSessionDescription;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.callOrder.push('setRemoteDescription');
    this.remoteDescription = desc as RTCSessionDescription;
  }

  close(): void {
    this.closed = true;
  }
}

class FakeAudioContext {
  state: AudioContextState = 'running';
  closed = false;
  createMediaStreamSource(): MediaStreamAudioSourceNode {
    return { connect: vi.fn() } as unknown as MediaStreamAudioSourceNode;
  }
  createAnalyser(): AnalyserNode {
    return {
      fftSize: 256,
      smoothingTimeConstant: 0.6,
      frequencyBinCount: 128,
      getByteTimeDomainData: (arr: Uint8Array) => {
        arr.fill(128);
      },
    } as unknown as AnalyserNode;
  }
  async resume(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

class MockAppServerClient implements AppServerClientLike {
  readonly effectiveMode = 'wsl' as const;
  disposed = false;
  calls: Array<{ method: string; params: unknown }> = [];
  private notificationListeners = new Set<(n: JsonRpcNotification) => void>();
  private exitListeners = new Set<(info: ExitInfo) => void>();

  constructor(
    private readonly handler: (
      method: string,
      params: unknown,
      emitNotification: (n: JsonRpcNotification) => void,
    ) => Promise<unknown>,
  ) {}

  resolveCwd(cwd: string): string {
    return cwd === 'C:\\Users\\JediArchives\\Desktop\\vault'
      ? '/mnt/c/Users/JediArchives/Desktop/vault'
      : cwd;
  }

  async connect(): Promise<unknown> {
    this.calls.push({ method: 'connect', params: null });
    return { codexHome: '/home/caleb/.codex' };
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params });
    return (await this.handler(method, params, (n) => this.emitNotification(n))) as T;
  }

  onNotification(listener: (n: JsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onExit(listener: (info: ExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  emitNotification(n: JsonRpcNotification): void {
    for (const l of this.notificationListeners) {
      l(n);
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}

describe('CodexRealtimeSession', () => {
  it('negotiates WebRTC handshake, handles transcripts, mute, appendText, and clean stop', async () => {
    const localTrack = new FakeMediaStreamTrack();
    const remoteTrack = new FakeMediaStreamTrack();
    const localStream = new FakeMediaStream([localTrack]);
    const remoteStream = new FakeMediaStream([remoteTrack]);
    const fakePc = new FakePeerConnection();
    const fakeAudioCtx = new FakeAudioContext();
    const fakeAudioEl: AudioElementLike & { paused: boolean; removed: boolean } = {
      autoplay: false,
      muted: false,
      srcObject: null,
      paused: false,
      removed: false,
      play: vi.fn(async () => {}),
      pause() {
        this.paused = true;
      },
      remove() {
        this.removed = true;
      },
      setAttribute: vi.fn(),
    };

    let clientInstance!: MockAppServerClient;
    const session = new CodexRealtimeSession({
      createClient: () => {
        clientInstance = new MockAppServerClient(async (method, _params, emit) => {
          if (method === 'account/voiceSettings/read') {
            return {
              selected: 'cove',
              voices: [
                { voice: 'cove', name: 'Cove' },
                { voice: 'glimmer', name: 'Sol' },
              ],
            };
          }
          if (method === 'account/voiceSettings/write') {
            return {};
          }
          if (method === 'thread/start') {
            return { thread: { id: 'thr_123' }, cwd: '/mnt/c/Users/JediArchives/Desktop/vault' };
          }
          if (method === 'thread/realtime/start') {
            queueMicrotask(() => {
              emit({
                method: 'thread/realtime/started',
                params: { threadId: 'thr_123', version: 'v3', realtimeSessionId: 'rt_1' },
              });
              emit({
                method: 'thread/realtime/sdp',
                params: { threadId: 'thr_123', sdp: 'v=0\r\no=- answer\r\n' },
              });
            });
            return {};
          }
          if (method === 'thread/realtime/appendText') {
            return {};
          }
          if (method === 'thread/realtime/stop') {
            return {};
          }
          return {};
        });
        return clientInstance;
      },
      getUserMedia: async () => localStream as unknown as MediaStream,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      createAudioContext: () => fakeAudioCtx as unknown as AudioContext,
      createAudioElement: () => fakeAudioEl,
    });

    await session.start({
      cwd: 'C:\\Users\\JediArchives\\Desktop\\vault',
      executionMode: 'wsl',
      voice: 'Sol',
      startupPrompt: 'Be concise',
    });

    expect(session.getSnapshot().state).toBe('live');
    expect(session.getSnapshot().threadId).toBe('thr_123');
    expect(session.getSnapshot().realtimeSessionId).toBe('rt_1');
    expect(session.getSnapshot().activeVoiceId).toBe('glimmer');
    expect(session.getSnapshot().activeVoiceName).toBe('Sol');

    expect(fakePc.callOrder.indexOf('createDataChannel:oai-events')).toBeLessThan(
      fakePc.callOrder.indexOf('createOffer'),
    );
    expect(fakePc.remoteDescription).toEqual({
      type: 'answer',
      sdp: 'v=0\r\no=- answer\r\n',
    });

    expect(clientInstance.calls.find((c) => c.method === 'account/voiceSettings/write')?.params).toEqual({
      voice: 'glimmer',
    });
    expect(clientInstance.calls.find((c) => c.method === 'thread/start')?.params).toEqual({
      cwd: '/mnt/c/Users/JediArchives/Desktop/vault',
      ephemeral: false,
    });
    const rtStart = clientInstance.calls.find((c) => c.method === 'thread/realtime/start')?.params as Record<
      string,
      unknown
    >;
    expect(rtStart.threadId).toBe('thr_123');
    expect(rtStart.outputModality).toBe('audio');
    expect(rtStart.prompt).toBe('Be concise');
    expect((rtStart.transport as Record<string, unknown>).type).toBe('webrtc');

    // Simulate remote audio track + data channel events + transcripts
    fakePc.ontrack?.({
      streams: [remoteStream as unknown as MediaStream],
      track: remoteTrack as unknown as MediaStreamTrack,
    } as unknown as RTCTrackEvent);
    expect(fakeAudioEl.srcObject).toBe(remoteStream);

    fakePc.dataChannels[0].onmessage?.({ data: '{invalid json' });
    fakePc.dataChannels[0].onmessage?.({
      data: JSON.stringify({ type: 'response.output_audio.delta' }),
    });
    expect(session.getSnapshot().statusDetail).toBe('speaking');

    clientInstance.emitNotification({
      method: 'thread/realtime/transcript/delta',
      params: { threadId: 'thr_123', role: 'assistant', delta: 'Hel' },
    });
    clientInstance.emitNotification({
      method: 'thread/realtime/transcript/delta',
      params: { threadId: 'thr_123', role: 'assistant', delta: 'lo!' },
    });
    clientInstance.emitNotification({
      method: 'thread/realtime/transcript/done',
      params: { threadId: 'thr_123', role: 'assistant', text: 'Hello!' },
    });
    expect(session.getSnapshot().transcripts).toHaveLength(1);
    expect(session.getSnapshot().transcripts[0].text).toBe('Hello!');
    expect(session.getSnapshot().transcripts[0].isFinal).toBe(true);

    // Mute toggle
    session.setMuted(true);
    expect(localTrack.enabled).toBe(false);
    session.setMuted(false);
    expect(localTrack.enabled).toBe(true);

    // Send text context
    await session.sendText('Note title: Plan', 'user', 'context // Plan');
    expect(clientInstance.calls.find((c) => c.method === 'thread/realtime/appendText')?.params).toEqual({
      threadId: 'thr_123',
      text: 'Note title: Plan',
      role: 'user',
    });

    // Clean stop tears everything down
    await session.stop();
    expect(session.getSnapshot().state).toBe('idle');
    expect(clientInstance.calls.some((c) => c.method === 'thread/realtime/stop')).toBe(true);
    expect(fakePc.dataChannels[0].closed).toBe(true);
    expect(fakePc.closed).toBe(true);
    expect(localTrack.stopped).toBe(true);
    expect(remoteTrack.stopped).toBe(true);
    expect(fakeAudioCtx.closed).toBe(true);
    expect(fakeAudioEl.paused).toBe(true);
    expect(fakeAudioEl.srcObject).toBeNull();
    expect(fakeAudioEl.removed).toBe(true);
    expect(clientInstance.disposed).toBe(true);
  });

  it('cleans up cleanly if stop() is called while waiting for thread/realtime/sdp', async () => {
    const localTrack = new FakeMediaStreamTrack();
    const localStream = new FakeMediaStream([localTrack]);
    const fakePc = new FakePeerConnection();
    let clientInstance!: MockAppServerClient;

    const session = new CodexRealtimeSession({
      sdpTimeoutMs: 5000,
      createClient: () => {
        clientInstance = new MockAppServerClient(async (method) => {
          if (method === 'account/voiceSettings/read') {
            return { selected: 'cove', voices: [{ voice: 'cove', name: 'Cove' }] };
          }
          if (method === 'thread/start') {
            return { thread: { id: 'thr_cancel' } };
          }
          return {};
        });
        return clientInstance;
      },
      getUserMedia: async () => localStream as unknown as MediaStream,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      createAudioContext: () => new FakeAudioContext() as unknown as AudioContext,
      createAudioElement: () => null,
    });

    const startPromise = session.start({
      cwd: '/tmp/vault',
      executionMode: 'native',
    });

    // Wait until thread/realtime/start is called, then stop before SDP arrives
    await new Promise((r) => setTimeout(r, 20));
    await session.stop();
    await startPromise;

    expect(session.getSnapshot().state).toBe('idle');
    expect(localTrack.stopped).toBe(true);
    expect(fakePc.closed).toBe(true);
    expect(clientInstance.disposed).toBe(true);
  });

  it('transitions to error and tears down resources on thread/realtime/error', async () => {
    const localTrack = new FakeMediaStreamTrack();
    const localStream = new FakeMediaStream([localTrack]);
    const fakePc = new FakePeerConnection();
    let clientInstance!: MockAppServerClient;

    const session = new CodexRealtimeSession({
      createClient: () => {
        clientInstance = new MockAppServerClient(async (method, _params, emit) => {
          if (method === 'account/voiceSettings/read') {
            return { selected: 'cove', voices: [{ voice: 'cove', name: 'Cove' }] };
          }
          if (method === 'thread/resume') {
            return { thread: { id: 'thr_resume_1' } };
          }
          if (method === 'thread/realtime/start') {
            queueMicrotask(() => {
              emit({
                method: 'thread/realtime/error',
                params: { threadId: 'thr_resume_1', message: 'Upstream realtime unavailable' },
              });
            });
            return {};
          }
          return {};
        });
        return clientInstance;
      },
      getUserMedia: async () => localStream as unknown as MediaStream,
      createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
      createAudioContext: () => new FakeAudioContext() as unknown as AudioContext,
      createAudioElement: () => null,
    });

    await expect(
      session.start({
        cwd: '/tmp/vault',
        executionMode: 'native',
        resumeThreadId: 'thr_resume_1',
      }),
    ).rejects.toThrow(/Upstream realtime unavailable/);

    expect(clientInstance.calls.some((c) => c.method === 'thread/resume')).toBe(true);
    expect(session.getSnapshot().state).toBe('error');
    expect(session.getSnapshot().lastError).toContain('Upstream realtime unavailable');
    expect(localTrack.stopped).toBe(true);
    expect(fakePc.closed).toBe(true);
    expect(clientInstance.disposed).toBe(true);
  });
});
