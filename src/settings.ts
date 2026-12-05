import type { AccountVoiceOption, ExecutionMode } from './codex/types';

export interface CodexVoiceSettings {
  executionMode: ExecutionMode;
  wslDistro: string;
  cliCommand: string;
  voice: string;
  startupPrompt: string;
  cachedVoices: AccountVoiceOption[];
  accountSelectedVoice: string;
}

export function createDefaultSettings(platform: NodeJS.Platform = process.platform): CodexVoiceSettings {
  return {
    executionMode: platform === 'win32' ? 'wsl' : 'native',
    wslDistro: '',
    cliCommand: 'codex',
    voice: '',
    startupPrompt: '',
    cachedVoices: [],
    accountSelectedVoice: '',
  };
}

export function mergeSettings(
  loaded: Partial<CodexVoiceSettings> | null | undefined,
  platform: NodeJS.Platform = process.platform,
): CodexVoiceSettings {
  const defaults = createDefaultSettings(platform);
  if (!loaded || typeof loaded !== 'object') {
    return defaults;
  }

  return {
    executionMode:
      loaded.executionMode === 'wsl' || loaded.executionMode === 'native'
        ? loaded.executionMode
        : defaults.executionMode,
    wslDistro: typeof loaded.wslDistro === 'string' ? loaded.wslDistro : defaults.wslDistro,
    cliCommand:
      typeof loaded.cliCommand === 'string' && loaded.cliCommand.trim().length > 0
        ? loaded.cliCommand
        : defaults.cliCommand,
    voice: typeof loaded.voice === 'string' ? loaded.voice : defaults.voice,
    startupPrompt:
      typeof loaded.startupPrompt === 'string' ? loaded.startupPrompt : defaults.startupPrompt,
    cachedVoices: Array.isArray(loaded.cachedVoices)
      ? loaded.cachedVoices.filter(
          (item): item is AccountVoiceOption =>
            Boolean(item) && typeof item.voice === 'string' && typeof item.name === 'string',
        )
      : defaults.cachedVoices,
    accountSelectedVoice:
      typeof loaded.accountSelectedVoice === 'string'
        ? loaded.accountSelectedVoice
        : defaults.accountSelectedVoice,
  };
}
