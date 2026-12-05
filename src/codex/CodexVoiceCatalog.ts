import type {
  AccountVoiceOption,
  AccountVoiceSettingsReadResponse,
  AccountVoiceSettingsWriteParams,
  AccountVoiceSettingsWriteResponse,
  ThreadRealtimeListVoicesResponse,
} from './types';

export interface VoiceCatalogRpc {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface VoiceCatalog {
  selected: string;
  voices: AccountVoiceOption[];
  source: 'account' | 'realtime-fallback';
}

function formatVoiceLabel(voice: string): string {
  if (!voice) {
    return voice;
  }
  return voice.charAt(0).toUpperCase() + voice.slice(1);
}

/**
 * Read available voices and current selection using exact codex 0.174.0 schemas.
 * Prefers `account/voiceSettings/read` (params: null) and falls back to `thread/realtime/listVoices` (params: {}).
 */
export async function readVoiceCatalog(client: VoiceCatalogRpc): Promise<VoiceCatalog> {
  try {
    const account = await client.request<AccountVoiceSettingsReadResponse>(
      'account/voiceSettings/read',
      null,
    );
    if (account && Array.isArray(account.voices) && account.voices.length > 0) {
      return {
        selected: typeof account.selected === 'string' ? account.selected : '',
        voices: account.voices.map((v) => ({
          name: v.name,
          voice: v.voice,
        })),
        source: 'account',
      };
    }
  } catch {
    // Fall through to thread/realtime/listVoices fallback.
  }

  const list = await client.request<ThreadRealtimeListVoicesResponse>(
    'thread/realtime/listVoices',
    {},
  );
  const rawLists = [
    ...(list?.voices?.v3 ?? []),
    ...(list?.voices?.v2 ?? []),
    ...(list?.voices?.v1 ?? []),
  ];
  const seen = new Set<string>();
  const voices: AccountVoiceOption[] = [];
  for (const voice of rawLists) {
    if (!voice || seen.has(voice)) {
      continue;
    }
    seen.add(voice);
    voices.push({
      voice,
      name: formatVoiceLabel(voice),
    });
  }

  const selected = list?.voices?.defaultV2 || list?.voices?.defaultV1 || voices[0]?.voice || '';
  return {
    selected,
    voices,
    source: 'realtime-fallback',
  };
}

/**
 * Resolve a voice setting (either wire ID like "glimmer" or display name like "Sol")
 * against the catalog's wire IDs.
 */
export function resolveVoiceId(catalog: VoiceCatalog, desiredVoice: string): string {
  const trimmed = desiredVoice.trim();
  if (!trimmed) {
    return '';
  }

  const exactVoice = catalog.voices.find((entry) => entry.voice === trimmed);
  if (exactVoice) {
    return exactVoice.voice;
  }

  const lower = trimmed.toLowerCase();
  const byVoiceInsensitive = catalog.voices.find((entry) => entry.voice.toLowerCase() === lower);
  if (byVoiceInsensitive) {
    return byVoiceInsensitive.voice;
  }

  const byNameInsensitive = catalog.voices.find((entry) => entry.name.toLowerCase() === lower);
  if (byNameInsensitive) {
    return byNameInsensitive.voice;
  }

  return trimmed;
}

/**
 * Find the display name for a voice ID (for UI labels like "voice // sol").
 */
export function getVoiceDisplayName(
  voices: readonly AccountVoiceOption[],
  voiceId: string,
): string {
  const trimmed = voiceId.trim();
  if (!trimmed) {
    return 'default';
  }
  const match = voices.find(
    (entry) =>
      entry.voice === trimmed ||
      entry.voice.toLowerCase() === trimmed.toLowerCase() ||
      entry.name.toLowerCase() === trimmed.toLowerCase(),
  );
  return match ? match.name : formatVoiceLabel(trimmed);
}

/**
 * Write `account/voiceSettings/write` only when a voice override is specified and differs from current.
 */
export async function syncVoiceSelection(
  client: VoiceCatalogRpc,
  desiredVoice: string,
  catalog?: VoiceCatalog,
): Promise<{ catalog: VoiceCatalog; selected: string; changed: boolean }> {
  const resolvedCatalog = catalog ?? (await readVoiceCatalog(client));
  const trimmed = desiredVoice.trim();
  if (!trimmed) {
    return {
      catalog: resolvedCatalog,
      selected: resolvedCatalog.selected,
      changed: false,
    };
  }

  const targetVoice = resolveVoiceId(resolvedCatalog, trimmed);
  if (!targetVoice || targetVoice === resolvedCatalog.selected) {
    return {
      catalog: resolvedCatalog,
      selected: resolvedCatalog.selected || targetVoice,
      changed: false,
    };
  }

  const params: AccountVoiceSettingsWriteParams = { voice: targetVoice };
  await client.request<AccountVoiceSettingsWriteResponse>('account/voiceSettings/write', params);
  return {
    catalog: {
      ...resolvedCatalog,
      selected: targetVoice,
    },
    selected: targetVoice,
    changed: true,
  };
}
