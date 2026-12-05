import { describe, expect, it, vi } from 'vitest';
import {
  getVoiceDisplayName,
  readVoiceCatalog,
  resolveVoiceId,
  syncVoiceSelection,
  type VoiceCatalogRpc,
} from '../src/codex/CodexVoiceCatalog';

function asRpc(fn: (method: string, params?: unknown) => Promise<unknown>): VoiceCatalogRpc {
  return {
    request: fn as VoiceCatalogRpc['request'],
  };
}

describe('CodexVoiceCatalog', () => {
  it('reads account voice settings with params: null', async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      expect(method).toBe('account/voiceSettings/read');
      expect(params).toBeNull();
      return {
        selected: 'glimmer',
        voices: [
          { voice: 'glimmer', name: 'Sol' },
          { voice: 'orbit', name: 'Spruce' },
        ],
      };
    });

    const catalog = await readVoiceCatalog(asRpc(request));
    expect(catalog.source).toBe('account');
    expect(catalog.selected).toBe('glimmer');
    expect(catalog.voices).toHaveLength(2);
    expect(resolveVoiceId(catalog, 'Sol')).toBe('glimmer');
    expect(getVoiceDisplayName(catalog.voices, 'glimmer')).toBe('Sol');
  });

  it('falls back to thread/realtime/listVoices when account/voiceSettings/read fails', async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'account/voiceSettings/read') {
        throw new Error('unsupported');
      }
      expect(method).toBe('thread/realtime/listVoices');
      expect(params).toEqual({});
      return {
        voices: {
          defaultV1: 'cove',
          defaultV2: 'marin',
          v1: ['cove', 'sol'],
          v2: ['marin'],
          v3: ['sol', 'vale'],
        },
      };
    });

    const catalog = await readVoiceCatalog(asRpc(request));
    expect(catalog.source).toBe('realtime-fallback');
    expect(catalog.selected).toBe('marin');
    expect(catalog.voices.map((v) => v.voice)).toEqual(['sol', 'vale', 'marin', 'cove']);
  });

  it('skips account/voiceSettings/write when selection matches current and writes when different', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'account/voiceSettings/read') {
        return {
          selected: 'glimmer',
          voices: [
            { voice: 'glimmer', name: 'Sol' },
            { voice: 'orbit', name: 'Spruce' },
          ],
        };
      }
      return {};
    });

    const rpc = asRpc(request);
    const unchanged = await syncVoiceSelection(rpc, 'Sol');
    expect(unchanged.changed).toBe(false);
    expect(unchanged.selected).toBe('glimmer');
    expect(request).toHaveBeenCalledTimes(1);

    const changed = await syncVoiceSelection(rpc, 'Spruce', unchanged.catalog);
    expect(changed.changed).toBe(true);
    expect(changed.selected).toBe('orbit');
    expect(request).toHaveBeenLastCalledWith('account/voiceSettings/write', { voice: 'orbit' });
  });
});
