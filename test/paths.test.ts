import { describe, expect, it } from 'vitest';
import {
  buildSpawnSpec,
  formatBashCommand,
  shellQuote,
  toWslPath,
} from '../src/codex/paths';

describe('paths and spawn helpers', () => {
  it('converts Windows drive paths to /mnt/<drive> paths', () => {
    expect(toWslPath('C:\\Users\\JediArchives\\Desktop\\vault')).toBe(
      '/mnt/c/Users/JediArchives/Desktop/vault',
    );
    expect(toWslPath('D:/Notes/Vault/')).toBe('/mnt/d/Notes/Vault');
    expect(toWslPath('C:')).toBe('/mnt/c');
  });

  it('converts UNC WSL paths to POSIX paths inside WSL', () => {
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu-26.04\\home\\caleb\\vault')).toBe(
      '/home/caleb/vault',
    );
    expect(toWslPath('\\\\wsl$\\Ubuntu\\var\\tmp\\')).toBe('/var/tmp');
    expect(toWslPath('//wsl.localhost/Ubuntu-26.04')).toBe('/');
  });

  it('preserves already-POSIX paths', () => {
    expect(toWslPath('/home/caleb/vault')).toBe('/home/caleb/vault');
  });

  it('quotes shell arguments and expands leading ~/ cleanly', () => {
    expect(shellQuote('codex')).toBe("'codex'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(formatBashCommand('~/.local/bin/codex')).toBe('"$HOME"/\'.local/bin/codex\'');
    expect(formatBashCommand('~')).toBe('"$HOME"');
  });

  it('builds WSL spawn args with optional distro and PATH fallback', () => {
    const spec = buildSpawnSpec({
      platform: 'win32',
      executionMode: 'wsl',
      wslDistro: 'Ubuntu-26.04',
      cliCommand: 'codex',
    });

    expect(spec.mode).toBe('wsl');
    expect(spec.command).toBe('wsl.exe');
    expect(spec.args.slice(0, 5)).toEqual(['-d', 'Ubuntu-26.04', '--', 'bash', '-lc']);
    expect(spec.args[5]).toContain('$HOME/.local/bin');
    expect(spec.args[5]).toContain("exec 'codex' app-server --listen stdio://");
  });

  it('builds native spawn spec on Windows native mode and non-Windows platforms', () => {
    const winNative = buildSpawnSpec({
      platform: 'win32',
      executionMode: 'native',
      cliCommand: 'C:\\tools\\codex.exe',
    });
    expect(winNative).toEqual({
      mode: 'native',
      command: 'C:\\tools\\codex.exe',
      args: ['app-server', '--listen', 'stdio://'],
    });

    const linuxForceNative = buildSpawnSpec({
      platform: 'linux',
      executionMode: 'wsl',
      cliCommand: 'codex',
    });
    expect(linuxForceNative).toEqual({
      mode: 'native',
      command: 'codex',
      args: ['app-server', '--listen', 'stdio://'],
    });
  });
});
