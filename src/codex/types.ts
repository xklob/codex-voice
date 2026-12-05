export type ExecutionMode = 'wsl' | 'native';

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface InitializeClientInfo {
  name: string;
  title?: string | null;
  version: string;
}

export interface InitializeCapabilities {
  experimentalApi?: boolean;
  optOutNotificationMethods?: string[] | null;
}

export interface InitializeParams {
  clientInfo: InitializeClientInfo;
  capabilities?: InitializeCapabilities | null;
}

export interface InitializeResponse {
  codexHome: string;
  platformFamily: string;
  platformOs: string;
  userAgent: string;
}

export interface AccountVoiceOption {
  name: string;
  voice: string;
}

export interface AccountVoiceSettingsReadResponse {
  selected: string;
  voices: AccountVoiceOption[];
}

export interface AccountVoiceSettingsWriteParams {
  voice: string;
}

export type AccountVoiceSettingsWriteResponse = Record<string, never>;

export interface ThreadRealtimeListVoicesResponse {
  voices: {
    defaultV1: string;
    defaultV2: string;
    v1: string[];
    v2: string[];
    v3?: string[];
  };
}

export interface CodexThread {
  id: string;
  cwd: string;
  ephemeral: boolean;
  modelProvider: string;
  preview: string;
  name?: string | null;
  cliVersion: string;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadStartParams {
  cwd?: string | null;
  ephemeral?: boolean | null;
  model?: string | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
}

export interface ThreadStartResponse {
  cwd: string;
  model: string;
  modelProvider: string;
  thread: CodexThread;
}

export interface ThreadResumeParams {
  threadId: string;
  cwd?: string | null;
}

export interface ThreadResumeResponse {
  cwd: string;
  model: string;
  modelProvider: string;
  thread: CodexThread;
}

export type RealtimeOutputModality = 'text' | 'audio';
export type RealtimeConversationVersion = 'v1' | 'v2' | 'v3';
export type ConversationTextRole = 'user' | 'developer' | 'assistant';

export type ThreadRealtimeStartTransport =
  | { type: 'webrtc'; sdp: string }
  | { type: 'websocket' }
  | { type: 'existingCall'; callId: string };

export interface ThreadRealtimeStartParams {
  threadId: string;
  outputModality: RealtimeOutputModality;
  transport?: ThreadRealtimeStartTransport | null;
  prompt?: string | null;
  voiceSessionId?: string | null;
  realtimeStartInstructions?: string | null;
  realtimeEndInstructions?: string | null;
  includeStartupContext?: boolean | null;
  model?: string | null;
  version?: RealtimeConversationVersion | null;
}

export type ThreadRealtimeStartResponse = Record<string, never>;

export interface ThreadRealtimeAppendTextParams {
  threadId: string;
  text: string;
  role?: ConversationTextRole;
}

export type ThreadRealtimeAppendTextResponse = Record<string, never>;

export interface ThreadRealtimeStopParams {
  threadId: string;
}

export type ThreadRealtimeStopResponse = Record<string, never>;

export interface ThreadRealtimeStartedNotification {
  threadId: string;
  version: RealtimeConversationVersion;
  realtimeSessionId?: string | null;
}

export interface ThreadRealtimeSdpNotification {
  threadId: string;
  sdp: string;
}

export interface ThreadRealtimeTranscriptDeltaNotification {
  threadId: string;
  role: string;
  delta: string;
}

export interface ThreadRealtimeTranscriptDoneNotification {
  threadId: string;
  role: string;
  text: string;
}

export interface ThreadRealtimeItem {
  id: string;
  realtimeSessionId: string;
  type: string;
  role?: 'user' | 'assistant';
  text?: string;
  channels?: {
    voice_transcript?: {
      role: 'user' | 'assistant';
      text: string;
    };
  };
  outcome?: 'ended' | 'failed';
  observedAtMs?: number | null;
}

export interface ThreadRealtimeItemStartedNotification {
  threadId: string;
  item: ThreadRealtimeItem;
}

export interface ThreadRealtimeItemTranscriptDeltaNotification {
  threadId: string;
  itemId: string;
  delta: string;
}

export interface ThreadRealtimeItemCompletedNotification {
  threadId: string;
  item: ThreadRealtimeItem;
}

export interface ThreadRealtimeErrorNotification {
  threadId: string;
  message: string;
}

export interface ThreadRealtimeClosedNotification {
  threadId: string;
  reason?: string | null;
}
