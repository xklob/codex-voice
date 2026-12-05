import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
  type ExitInfo,
} from '../codex/CodexAppServerClient';
import {
  getVoiceDisplayName,
  readVoiceCatalog,
  syncVoiceSelection,
  type VoiceCatalog,
} from '../codex/CodexVoiceCatalog';
import type {
  ConversationTextRole,
  ExecutionMode,
  JsonRpcNotification,
  ThreadRealtimeClosedNotification,
  ThreadRealtimeErrorNotification,
  ThreadRealtimeItemCompletedNotification,
  ThreadRealtimeItemTranscriptDeltaNotification,
  ThreadRealtimeSdpNotification,
  ThreadRealtimeStartParams,
  ThreadRealtimeStartedNotification,
  ThreadRealtimeTranscriptDeltaNotification,
  ThreadRealtimeTranscriptDoneNotification,
  ThreadResumeResponse,
  ThreadStartResponse,
} from '../codex/types';

export type VoiceSessionState = 'idle' | 'connecting' | 'live' | 'stopping' | 'error';

export interface VoiceLevels {
  input: number;
  output: number;
}

export interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  isFinal: boolean;
  timestamp: number;
}

export interface VoiceSessionSnapshot {
  state: VoiceSessionState;
  statusDetail: string;
  threadId: string | null;
  realtimeSessionId: string | null;
  activeVoiceId: string | null;
  activeVoiceName: string | null;
  muted: boolean;
  levels: VoiceLevels;
  transcripts: TranscriptEntry[];
  lastError: string | null;
  catalog: VoiceCatalog | null;
}

export interface StartVoiceSessionOptions {
  cwd: string;
  executionMode: ExecutionMode;
  wslDistro?: string;
  cliCommand?: string;
  voice?: string;
  startupPrompt?: string;
  resumeThreadId?: string;
}

export interface AppServerClientLike {
  readonly effectiveMode: ExecutionMode;
  resolveCwd(cwd: string): string;
  connect(): Promise<unknown>;
  request<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T>;
  onNotification(listener: (notification: JsonRpcNotification) => void): () => void;
  onExit(listener: (info: ExitInfo) => void): () => void;
  dispose(): void;
}

export interface AudioElementLike {
  autoplay: boolean;
  muted: boolean;
  srcObject: MediaProvider | MediaStream | null;
  play?: () => Promise<void> | void;
  pause?: () => void;
  remove?: () => void;
  setAttribute?: (name: string, value: string) => void;
}

export interface CodexRealtimeSessionDeps {
  createClient?: (options: CodexAppServerClientOptions) => AppServerClientLike;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createPeerConnection?: () => RTCPeerConnection;
  createAudioContext?: () => AudioContext | null;
  createAudioElement?: () => AudioElementLike | null;
  createMediaStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  iceGatheringTimeoutMs?: number;
  sdpTimeoutMs?: number;
}

interface ActiveRun {
  id: number;
  cancelled: boolean;
  client: AppServerClientLike;
  threadId: string | null;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  localStream: MediaStream | null;
  remoteStreams: Set<MediaStream>;
  audioEl: AudioElementLike | null;
  audioCtx: AudioContext | null;
  inputAnalyser: AnalyserNode | null;
  outputAnalyser: AnalyserNode | null;
  levelTimer: ReturnType<typeof setInterval> | null;
  unsubNotification: (() => void) | null;
  unsubExit: (() => void) | null;
  sawFlatTranscript: boolean;
  realtimeStartSent: boolean;
  itemRoles: Map<string, 'user' | 'assistant'>;
  rejectSdp?: (error: Error) => void;
}

const DEFAULT_ICE_TIMEOUT_MS = 1_500;
const DEFAULT_SDP_TIMEOUT_MS = 20_000;
const LEVEL_POLL_MS = 50;

class SessionCancelledError extends Error {
  constructor() {
    super('Voice session cancelled');
  }
}

function generateUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `cv-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function computeAnalyserLevel(analyser: AnalyserNode | null, buffer: Uint8Array<ArrayBuffer>): number {
  if (!analyser) {
    return 0;
  }
  analyser.getByteTimeDomainData(buffer);
  let sumSquares = 0;
  for (let i = 0; i < buffer.length; i++) {
    const centered = (buffer[i] - 128) / 128;
    sumSquares += centered * centered;
  }
  const rms = Math.sqrt(sumSquares / buffer.length);
  return Math.min(1, rms * 4.5);
}

function defaultCreateAudioElement(): AudioElementLike | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const el = document.createElement('audio');
  el.autoplay = true;
  el.setAttribute('playsinline', '');
  return el;
}

function defaultCreateAudioContext(): AudioContext | null {
  const Ctor =
    typeof globalThis.AudioContext === 'function'
      ? globalThis.AudioContext
      : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return typeof Ctor === 'function' ? new Ctor() : null;
}

export class CodexRealtimeSession {
  private readonly deps: CodexRealtimeSessionDeps;
  private readonly iceGatheringTimeoutMs: number;
  private readonly sdpTimeoutMs: number;
  private readonly listeners = new Set<(snapshot: VoiceSessionSnapshot) => void>();

  private runSeq = 0;
  private activeRun: ActiveRun | null = null;
  private stopPromise: Promise<void> | null = null;

  private state: VoiceSessionState = 'idle';
  private statusDetail = 'idle';
  private threadId: string | null = null;
  private realtimeSessionId: string | null = null;
  private activeVoiceId: string | null = null;
  private activeVoiceName: string | null = null;
  private muted = false;
  private levels: VoiceLevels = { input: 0, output: 0 };
  private transcripts: TranscriptEntry[] = [];
  private lastError: string | null = null;
  private catalog: VoiceCatalog | null = null;

  constructor(deps: CodexRealtimeSessionDeps = {}) {
    this.deps = deps;
    this.iceGatheringTimeoutMs = deps.iceGatheringTimeoutMs ?? DEFAULT_ICE_TIMEOUT_MS;
    this.sdpTimeoutMs = deps.sdpTimeoutMs ?? DEFAULT_SDP_TIMEOUT_MS;
  }

  getSnapshot(): VoiceSessionSnapshot {
    return {
      state: this.state,
      statusDetail: this.statusDetail,
      threadId: this.threadId,
      realtimeSessionId: this.realtimeSessionId,
      activeVoiceId: this.activeVoiceId,
      activeVoiceName: this.activeVoiceName,
      muted: this.muted,
      levels: { ...this.levels },
      transcripts: this.transcripts.map((entry) => ({ ...entry })),
      lastError: this.lastError,
      catalog: this.catalog
        ? {
            selected: this.catalog.selected,
            source: this.catalog.source,
            voices: this.catalog.voices.map((v) => ({ ...v })),
          }
        : null,
    };
  }

  subscribe(listener: (snapshot: VoiceSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearTranscripts(): void {
    this.transcripts = [];
    this.emitSnapshot();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.activeRun?.localStream) {
      for (const track of this.activeRun.localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    if (muted) {
      this.levels = { ...this.levels, input: 0 };
    }
    if (this.state === 'live') {
      this.statusDetail = muted ? 'muted' : 'listening';
    }
    this.emitSnapshot();
  }

  async start(options: StartVoiceSessionOptions): Promise<void> {
    if (this.state === 'stopping' && this.stopPromise) {
      await this.stopPromise;
    }
    if (this.state === 'connecting' || this.state === 'live') {
      throw new Error('Voice session is already active');
    }

    const clientFactory =
      this.deps.createClient ?? ((clientOpts) => new CodexAppServerClient(clientOpts));
    const client = clientFactory({
      executionMode: options.executionMode,
      wslDistro: options.wslDistro,
      cliCommand: options.cliCommand,
    });

    const run: ActiveRun = {
      id: ++this.runSeq,
      cancelled: false,
      client,
      threadId: null,
      pc: null,
      dc: null,
      localStream: null,
      remoteStreams: new Set(),
      audioEl: null,
      audioCtx: null,
      inputAnalyser: null,
      outputAnalyser: null,
      levelTimer: null,
      unsubNotification: null,
      unsubExit: null,
      sawFlatTranscript: false,
      realtimeStartSent: false,
      itemRoles: new Map(),
    };

    this.activeRun = run;
    this.lastError = null;
    this.threadId = null;
    this.realtimeSessionId = null;
    this.levels = { input: 0, output: 0 };
    this.state = 'connecting';
    this.statusDetail = 'connecting codex';
    this.emitSnapshot();

    try {
      await client.connect();
      this.assertActiveRun(run);

      // Sync voice setting if configured & read voice catalog for display metadata.
      this.statusDetail = 'syncing voice';
      this.emitSnapshot();
      await this.syncVoice(run, options.voice);
      this.assertActiveRun(run);

      // Start or resume thread.
      this.statusDetail = options.resumeThreadId ? 'resuming thread' : 'starting thread';
      this.emitSnapshot();

      let threadId: string;
      if (options.resumeThreadId?.trim()) {
        const res = await client.request<ThreadResumeResponse>('thread/resume', {
          threadId: options.resumeThreadId.trim(),
        });
        threadId = res.thread.id;
      } else {
        const res = await client.request<ThreadStartResponse>('thread/start', {
          cwd: client.resolveCwd(options.cwd),
          ephemeral: false,
        });
        threadId = res.thread.id;
      }
      this.assertActiveRun(run);

      run.threadId = threadId;
      this.threadId = threadId;

      // Acquire microphone.
      this.statusDetail = 'acquiring mic';
      this.emitSnapshot();
      const localStream = await this.acquireMicrophone();
      if (run.cancelled || this.activeRun !== run) {
        this.stopStreamTracks(localStream);
        throw new SessionCancelledError();
      }
      run.localStream = localStream;
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !this.muted;
      }

      // Initialize Web Audio metering + detached audio element.
      this.setupAudioPipeline(run, localStream);

      // Initialize WebRTC peer connection & data channel before creating offer.
      this.statusDetail = 'negotiating webrtc';
      this.emitSnapshot();
      const pc = this.createPeerConnection();
      run.pc = pc;

      for (const track of localStream.getAudioTracks()) {
        pc.addTrack(track, localStream);
      }

      const dc = pc.createDataChannel('oai-events');
      run.dc = dc;
      dc.onmessage = (event) => {
        this.handleDataChannelMessage(run, event.data);
      };

      pc.ontrack = (event) => {
        this.handleRemoteTrack(run, event);
      };

      pc.onconnectionstatechange = () => {
        if (run.cancelled || this.activeRun !== run) {
          return;
        }
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (this.state === 'live') {
            void this.failActiveRun(run, `WebRTC connection ${pc.connectionState}`);
          }
        }
      };

      const offer = await pc.createOffer();
      this.assertActiveRun(run);
      await pc.setLocalDescription(offer);
      this.assertActiveRun(run);

      await this.waitForIceGathering(pc);
      this.assertActiveRun(run);

      const localSdp = pc.localDescription?.sdp ?? offer.sdp;
      if (!localSdp) {
        throw new Error('Failed to generate local WebRTC SDP offer');
      }

      // Register notification & exit handlers BEFORE calling thread/realtime/start.
      const sdpPromise = this.registerSessionListeners(run, pc, threadId);

      const startParams: ThreadRealtimeStartParams = {
        threadId,
        outputModality: 'audio',
        transport: {
          type: 'webrtc',
          sdp: localSdp,
        },
        voiceSessionId: generateUuid(),
        ...(options.startupPrompt?.trim() ? { prompt: options.startupPrompt.trim() } : {}),
      };

      run.realtimeStartSent = true;
      await client.request('thread/realtime/start', startParams);
      this.assertActiveRun(run);

      await sdpPromise;
      this.assertActiveRun(run);
    } catch (error) {
      if (error instanceof SessionCancelledError || run.cancelled) {
        await this.cleanupRun(run, false);
        if (this.activeRun === run) {
          this.activeRun = null;
        }
        if (!this.isIdle()) {
          this.transitionIdle();
        }
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      await this.failActiveRun(run, message);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  async sendText(
    text: string,
    role: ConversationTextRole = 'user',
    displayLabel?: string,
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    const run = this.activeRun;
    if (!run || run.cancelled || this.state !== 'live' || !run.threadId) {
      throw new Error('Cannot send text while voice session is not live');
    }

    await run.client.request('thread/realtime/appendText', {
      threadId: run.threadId,
      text: trimmed,
      role,
    });
    if (displayLabel) {
      this.appendSystemTranscript(displayLabel);
      this.emitSnapshot();
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const run = this.activeRun;
    if (!run) {
      if (this.state !== 'idle') {
        this.transitionIdle();
      }
      return;
    }

    this.stopPromise = this.performStop(run);
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  dispose(): void {
    const run = this.activeRun;
    if (run) {
      run.cancelled = true;
      run.rejectSdp?.(new SessionCancelledError());
      run.rejectSdp = undefined;
      void this.cleanupRun(run, false);
      this.activeRun = null;
    }
    this.listeners.clear();
  }

  private async performStop(run: ActiveRun): Promise<void> {
    run.cancelled = true;
    run.rejectSdp?.(new SessionCancelledError());
    run.rejectSdp = undefined;

    if (this.state !== 'idle') {
      this.state = 'stopping';
      this.statusDetail = 'stopping';
      this.emitSnapshot();
    }

    await this.cleanupRun(run, true);
    if (this.activeRun === run) {
      this.activeRun = null;
    }
    this.transitionIdle();
  }

  private isIdle(): boolean {
    return this.state === 'idle';
  }

  private transitionIdle(): void {
    this.state = 'idle';
    this.statusDetail = 'idle';
    this.threadId = null;
    this.realtimeSessionId = null;
    this.levels = { input: 0, output: 0 };
    this.emitSnapshot();
  }

  private async failActiveRun(run: ActiveRun, message: string): Promise<void> {
    const alreadyCleaned = this.activeRun !== run;
    run.cancelled = true;
    run.rejectSdp?.(new Error(message));
    run.rejectSdp = undefined;

    if (!alreadyCleaned) {
      await this.cleanupRun(run, false);
      if (this.activeRun === run) {
        this.activeRun = null;
      }
    }

    this.state = 'error';
    this.statusDetail = 'error';
    this.lastError = message;
    this.levels = { input: 0, output: 0 };
    this.appendSystemTranscript(`error // ${message}`);
    this.emitSnapshot();
  }

  private assertActiveRun(run: ActiveRun): void {
    if (run.cancelled || this.activeRun !== run) {
      throw new SessionCancelledError();
    }
  }

  private async syncVoice(run: ActiveRun, desiredVoice?: string): Promise<void> {
    try {
      const catalog = await readVoiceCatalog(run.client);
      if (run.cancelled || this.activeRun !== run) {
        return;
      }
      this.catalog = catalog;

      const trimmedDesired = desiredVoice?.trim() ?? '';
      if (trimmedDesired) {
        const synced = await syncVoiceSelection(run.client, trimmedDesired, catalog);
        this.catalog = synced.catalog;
        this.activeVoiceId = synced.selected;
        this.activeVoiceName = getVoiceDisplayName(synced.catalog.voices, synced.selected);
      } else {
        this.activeVoiceId = catalog.selected || null;
        this.activeVoiceName = catalog.selected
          ? getVoiceDisplayName(catalog.voices, catalog.selected)
          : 'default';
      }
    } catch {
      // Non-fatal if voice catalog read/write isn't supported; fall back gracefully.
      if (desiredVoice?.trim()) {
        try {
          await run.client.request('account/voiceSettings/write', {
            voice: desiredVoice.trim(),
          });
        } catch {
          // Ignore and proceed with server default voice.
        }
        this.activeVoiceId = desiredVoice.trim();
        this.activeVoiceName = desiredVoice.trim();
      }
    }
  }

  private async acquireMicrophone(): Promise<MediaStream> {
    const constraints: MediaStreamConstraints = {
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    };
    if (this.deps.getUserMedia) {
      return this.deps.getUserMedia(constraints);
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture (navigator.mediaDevices.getUserMedia) is unavailable');
    }
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  private createPeerConnection(): RTCPeerConnection {
    if (this.deps.createPeerConnection) {
      return this.deps.createPeerConnection();
    }
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC RTCPeerConnection is unavailable in this environment');
    }
    return new RTCPeerConnection();
  }

  private setupAudioPipeline(run: ActiveRun, localStream: MediaStream): void {
    try {
      const audioEl =
        this.deps.createAudioElement !== undefined
          ? this.deps.createAudioElement()
          : defaultCreateAudioElement();
      run.audioEl = audioEl;

      const audioCtx =
        this.deps.createAudioContext !== undefined
          ? this.deps.createAudioContext()
          : defaultCreateAudioContext();
      run.audioCtx = audioCtx;

      if (audioCtx) {
        if (typeof audioCtx.resume === 'function' && audioCtx.state === 'suspended') {
          void audioCtx.resume().catch(() => {});
        }
        const source = audioCtx.createMediaStreamSource(localStream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser);
        run.inputAnalyser = analyser;

        const inputBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        const outputBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        run.levelTimer = setInterval(() => {
          if (run.cancelled || this.activeRun !== run) {
            return;
          }
          const nextInput = this.muted
            ? 0
            : computeAnalyserLevel(run.inputAnalyser, inputBuf);
          const nextOutput = computeAnalyserLevel(run.outputAnalyser, outputBuf);

          if (
            Math.abs(nextInput - this.levels.input) >= 0.02 ||
            Math.abs(nextOutput - this.levels.output) >= 0.02 ||
            (nextInput === 0 && this.levels.input !== 0) ||
            (nextOutput === 0 && this.levels.output !== 0)
          ) {
            this.levels = { input: nextInput, output: nextOutput };
            this.emitSnapshot();
          }
        }, LEVEL_POLL_MS);
        run.levelTimer.unref?.();
      }
    } catch {
      // Metering is optional; do not fail voice session if AudioContext is restricted.
    }
  }

  private handleRemoteTrack(run: ActiveRun, event: RTCTrackEvent): void {
    if (run.cancelled || this.activeRun !== run) {
      return;
    }

    let remoteStream: MediaStream | null = event.streams?.[0] ?? null;
    if (!remoteStream && event.track) {
      if (this.deps.createMediaStream) {
        remoteStream = this.deps.createMediaStream([event.track]);
      } else if (typeof MediaStream !== 'undefined') {
        remoteStream = new MediaStream([event.track]);
      }
    }
    if (!remoteStream) {
      return;
    }

    run.remoteStreams.add(remoteStream);

    if (run.audioEl) {
      run.audioEl.srcObject = remoteStream;
      if (typeof run.audioEl.play === 'function') {
        try {
          const maybePromise = run.audioEl.play();
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
            void (maybePromise as Promise<void>).catch(() => {});
          }
        } catch {
          // Ignore autoplay rejections cleanly.
        }
      }
    }

    if (run.audioCtx && !run.outputAnalyser) {
      try {
        const remoteSource = run.audioCtx.createMediaStreamSource(remoteStream);
        const remoteAnalyser = run.audioCtx.createAnalyser();
        remoteAnalyser.fftSize = 256;
        remoteAnalyser.smoothingTimeConstant = 0.6;
        remoteSource.connect(remoteAnalyser);
        run.outputAnalyser = remoteAnalyser;
      } catch {
        // Ignore remote analyser failure.
      }
    }
  }

  private waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (typeof pc.removeEventListener === 'function') {
          pc.removeEventListener('icegatheringstatechange', onStateChange);
          pc.removeEventListener('icecandidate', onIceCandidate);
        }
        resolve();
      };

      const onStateChange = () => {
        if (pc.iceGatheringState === 'complete') {
          finish();
        }
      };

      const onIceCandidate = (ev: RTCPeerConnectionIceEvent) => {
        if (ev.candidate === null) {
          finish();
        }
      };

      const timer = setTimeout(finish, this.iceGatheringTimeoutMs);
      timer.unref?.();

      if (typeof pc.addEventListener === 'function') {
        pc.addEventListener('icegatheringstatechange', onStateChange);
        pc.addEventListener('icecandidate', onIceCandidate);
      } else {
        const prevState = pc.onicegatheringstatechange;
        const prevCand = pc.onicecandidate;
        pc.onicegatheringstatechange = (ev) => {
          prevState?.call(pc, ev);
          onStateChange();
        };
        pc.onicecandidate = (ev) => {
          prevCand?.call(pc, ev);
          onIceCandidate(ev);
        };
      }
    });
  }

  private registerSessionListeners(
    run: ActiveRun,
    pc: RTCPeerConnection,
    threadId: string,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(sdpTimer);
        run.rejectSdp = undefined;
        resolve();
      };

      const settleReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(sdpTimer);
        run.rejectSdp = undefined;
        reject(err);
      };

      run.rejectSdp = settleReject;

      const sdpTimer = setTimeout(() => {
        settleReject(
          new Error(`Timed out waiting for thread/realtime/sdp after ${this.sdpTimeoutMs}ms`),
        );
      }, this.sdpTimeoutMs);
      sdpTimer.unref?.();

      run.unsubExit = run.client.onExit((info) => {
        if (run.cancelled || this.activeRun !== run) {
          return;
        }
        const detail = info.stderr ? `: ${info.stderr}` : '';
        const msg = `codex app-server exited unexpectedly${detail}`;
        if (!settled) {
          settleReject(new Error(msg));
        } else {
          void this.failActiveRun(run, msg);
        }
      });

      run.unsubNotification = run.client.onNotification((notification) => {
        if (run.cancelled || this.activeRun !== run) {
          return;
        }
        const params = notification.params as Record<string, unknown> | undefined;
        if (!params || params.threadId !== threadId) {
          return;
        }

        switch (notification.method) {
          case 'thread/realtime/started': {
            const payload = params as unknown as ThreadRealtimeStartedNotification;
            this.realtimeSessionId = payload.realtimeSessionId ?? null;
            this.emitSnapshot();
            break;
          }
          case 'thread/realtime/sdp': {
            const payload = params as unknown as ThreadRealtimeSdpNotification;
            void this.applyRemoteSdp(run, pc, payload.sdp)
              .then(() => {
                settleResolve();
              })
              .catch((err) => {
                settleReject(err instanceof Error ? err : new Error(String(err)));
              });
            break;
          }
          case 'thread/realtime/transcript/delta': {
            run.sawFlatTranscript = true;
            const payload = params as unknown as ThreadRealtimeTranscriptDeltaNotification;
            this.appendTranscriptDelta(
              payload.role === 'user' ? 'user' : 'assistant',
              payload.delta,
            );
            break;
          }
          case 'thread/realtime/transcript/done': {
            run.sawFlatTranscript = true;
            const payload = params as unknown as ThreadRealtimeTranscriptDoneNotification;
            this.finalizeTranscript(
              payload.role === 'user' ? 'user' : 'assistant',
              payload.text,
            );
            break;
          }
          case 'thread/realtime/item/started': {
            const payload = params as unknown as ThreadRealtimeItemCompletedNotification;
            if (payload.item?.id && (payload.item.role === 'user' || payload.item.role === 'assistant')) {
              run.itemRoles.set(payload.item.id, payload.item.role);
            }
            break;
          }
          case 'thread/realtime/item/transcript/delta': {
            if (run.sawFlatTranscript) {
              break;
            }
            const payload = params as unknown as ThreadRealtimeItemTranscriptDeltaNotification;
            const role = run.itemRoles.get(payload.itemId) ?? 'assistant';
            this.appendTranscriptDelta(role, payload.delta);
            break;
          }
          case 'thread/realtime/item/completed': {
            if (run.sawFlatTranscript) {
              break;
            }
            const payload = params as unknown as ThreadRealtimeItemCompletedNotification;
            const item = payload.item;
            if (item?.type === 'transcriptSegment' && item.text) {
              this.finalizeTranscript(item.role === 'user' ? 'user' : 'assistant', item.text);
            } else if (item?.type === 'frame' && item.channels?.voice_transcript?.text) {
              const vt = item.channels.voice_transcript;
              this.finalizeTranscript(vt.role === 'user' ? 'user' : 'assistant', vt.text);
            }
            break;
          }
          case 'thread/realtime/error': {
            const payload = params as unknown as ThreadRealtimeErrorNotification;
            const msg = payload.message || 'Realtime session error';
            if (!settled) {
              settleReject(new Error(msg));
            } else {
              void this.failActiveRun(run, msg);
            }
            break;
          }
          case 'thread/realtime/closed': {
            const payload = params as unknown as ThreadRealtimeClosedNotification;
            const msg = payload.reason
              ? `Realtime session closed: ${payload.reason}`
              : 'Realtime session closed';
            if (!settled) {
              settleReject(new Error(msg));
            } else {
              this.appendSystemTranscript(
                payload.reason ? `closed // ${payload.reason}` : 'closed // remote ended',
              );
              void this.stop();
            }
            break;
          }
          default:
            break;
        }
      });
    });
  }

  private async applyRemoteSdp(
    run: ActiveRun,
    pc: RTCPeerConnection,
    sdp: string,
  ): Promise<void> {
    if (!sdp) {
      throw new Error('Received empty remote SDP from codex app-server');
    }
    this.assertActiveRun(run);
    await pc.setRemoteDescription({ type: 'answer', sdp });
    this.assertActiveRun(run);
    this.state = 'live';
    this.statusDetail = this.muted ? 'muted' : 'listening';
    this.emitSnapshot();
  }

  private handleDataChannelMessage(run: ActiveRun, raw: unknown): void {
    if (run.cancelled || this.activeRun !== run || typeof raw !== 'string') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    const event = parsed as Record<string, unknown>;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!type || this.state !== 'live') {
      return;
    }

    if (type === 'input_audio_buffer.speech_started') {
      this.statusDetail = this.muted ? 'muted' : 'listening (speech)';
      this.emitSnapshot();
    } else if (type === 'input_audio_buffer.speech_stopped') {
      this.statusDetail = 'thinking';
      this.emitSnapshot();
    } else if (type === 'response.audio.delta' || type === 'response.output_audio.delta') {
      this.statusDetail = 'speaking';
      this.emitSnapshot();
    } else if (type === 'response.done') {
      this.statusDetail = this.muted ? 'muted' : 'listening';
      this.emitSnapshot();
    } else if (type === 'error') {
      const errObj = event.error as Record<string, unknown> | undefined;
      const msg =
        (errObj && typeof errObj.message === 'string' && errObj.message) ||
        (typeof event.message === 'string' && event.message) ||
        'Realtime data channel error';
      this.appendSystemTranscript(`error // ${msg}`);
      this.emitSnapshot();
    }
  }

  private appendTranscriptDelta(role: 'user' | 'assistant', delta: string): void {
    if (!delta) {
      return;
    }
    const last = this.transcripts[this.transcripts.length - 1];
    if (last && !last.isFinal && last.role === role) {
      last.text += delta;
    } else {
      this.transcripts.push({
        id: generateUuid(),
        role,
        text: delta,
        isFinal: false,
        timestamp: Date.now(),
      });
    }
    this.emitSnapshot();
  }

  private finalizeTranscript(role: 'user' | 'assistant', text: string): void {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    for (let i = this.transcripts.length - 1; i >= 0; i--) {
      const entry = this.transcripts[i];
      if (!entry.isFinal && entry.role === role) {
        entry.text = trimmed;
        entry.isFinal = true;
        this.emitSnapshot();
        return;
      }
    }

    this.transcripts.push({
      id: generateUuid(),
      role,
      text: trimmed,
      isFinal: true,
      timestamp: Date.now(),
    });
    this.emitSnapshot();
  }

  private appendSystemTranscript(text: string): void {
    this.transcripts.push({
      id: generateUuid(),
      role: 'system',
      text,
      isFinal: true,
      timestamp: Date.now(),
    });
  }

  private async cleanupRun(run: ActiveRun, sendStopRpc: boolean): Promise<void> {
    if (run.levelTimer) {
      clearInterval(run.levelTimer);
      run.levelTimer = null;
    }

    run.unsubNotification?.();
    run.unsubNotification = null;
    run.unsubExit?.();
    run.unsubExit = null;

    if (sendStopRpc && run.threadId && run.realtimeStartSent) {
      try {
        await run.client.request(
          'thread/realtime/stop',
          { threadId: run.threadId },
          { timeoutMs: 2_500 },
        );
      } catch {
        // Best-effort RPC stop.
      }
    }

    if (run.dc) {
      try {
        run.dc.onmessage = null;
        run.dc.close();
      } catch {
        // Ignore close errors.
      }
      run.dc = null;
    }

    if (run.pc) {
      try {
        run.pc.ontrack = null;
        run.pc.onconnectionstatechange = null;
        run.pc.onicecandidate = null;
        run.pc.onicegatheringstatechange = null;
        run.pc.close();
      } catch {
        // Ignore close errors.
      }
      run.pc = null;
    }

    if (run.localStream) {
      this.stopStreamTracks(run.localStream);
      run.localStream = null;
    }

    for (const remote of run.remoteStreams) {
      this.stopStreamTracks(remote);
    }
    run.remoteStreams.clear();

    if (run.audioEl) {
      try {
        run.audioEl.pause?.();
        run.audioEl.srcObject = null;
        run.audioEl.remove?.();
      } catch {
        // Ignore DOM teardown errors.
      }
      run.audioEl = null;
    }

    run.inputAnalyser = null;
    run.outputAnalyser = null;
    if (run.audioCtx) {
      try {
        await run.audioCtx.close();
      } catch {
        // Ignore AudioContext close errors.
      }
      run.audioCtx = null;
    }

    run.client.dispose();
  }

  private stopStreamTracks(stream: MediaStream): void {
    try {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore individual track stop error.
        }
      }
    } catch {
      // Ignore getTracks errors.
    }
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Protect session loop from UI listener errors.
      }
    }
  }
}
