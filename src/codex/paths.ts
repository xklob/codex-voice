import type { ExecutionMode } from './types';

export interface SpawnSpec {
  command: string;
  args: string[];
  mode: ExecutionMode;
}

/**
 * Quote an argument safely for POSIX sh/bash single-quoted strings.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Format a CLI command path for bash execution, expanding a leading ~/ safely.
 */
export function formatBashCommand(cliCommand: string): string {
  const trimmed = cliCommand.trim() || 'codex';
  if (trimmed === '~') {
    return '"$HOME"';
  }
  if (trimmed.startsWith('~/')) {
    return `"$HOME"/${shellQuote(trimmed.slice(2))}`;
  }
  return shellQuote(trimmed);
}

/**
 * Convert Windows or WSL UNC paths into Linux paths usable inside WSL.
 */
export function toWslPath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    return trimmed;
  }

  const uncMatch = trimmed.match(/^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i);
  if (uncMatch) {
    const rest = (uncMatch[2] ?? '').replace(/\\+/g, '/').replace(/^\/+|\/+$/g, '');
    return rest ? `/${rest}` : '/';
  }

  const driveMatch = trimmed.match(/^([a-zA-Z]):(?:[\\/](.*))?$/);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = (driveMatch[2] ?? '').replace(/\\+/g, '/').replace(/^\/+|\/+$/g, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }

  if (trimmed.startsWith('/')) {
    return trimmed;
  }

  return trimmed.replace(/\\+/g, '/');
}

export interface BuildSpawnSpecOptions {
  platform?: NodeJS.Platform;
  executionMode: ExecutionMode;
  wslDistro?: string;
  cliCommand?: string;
}

/**
 * Build the child_process command and arguments for launching codex app-server.
 */
export function buildSpawnSpec(options: BuildSpawnSpecOptions): SpawnSpec {
  const platform = options.platform ?? process.platform;
  const cliCommand = options.cliCommand?.trim() || 'codex';
  const effectiveMode: ExecutionMode =
    platform === 'win32' && options.executionMode === 'wsl' ? 'wsl' : 'native';

  if (effectiveMode === 'wsl') {
    const distro = options.wslDistro?.trim();
    const pathPrefix =
      'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac; export PATH;';
    const bashScript = `${pathPrefix} exec ${formatBashCommand(cliCommand)} app-server --listen stdio://`;
    const args = [
      ...(distro ? ['-d', distro] : []),
      '--',
      'bash',
      '-lc',
      bashScript,
    ];
    return {
      command: 'wsl.exe',
      args,
      mode: 'wsl',
    };
  }

  return {
    command: cliCommand,
    args: ['app-server', '--listen', 'stdio://'],
    mode: 'native',
  };
}
