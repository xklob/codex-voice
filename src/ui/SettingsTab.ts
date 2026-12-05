import { type App, PluginSettingTab, Setting } from 'obsidian';
import { getVoiceDisplayName } from '../codex/CodexVoiceCatalog';
import type { ExecutionMode } from '../codex/types';
import type CodexVoicePlugin from '../main';
import { RAINBOW_CLASS, VersionTapTracker } from './rainbow';

export class CodexVoiceSettingTab extends PluginSettingTab {
  private readonly plugin: CodexVoicePlugin;
  private renderToken = 0;
  private readonly tapTracker = new VersionTapTracker();
  private teardownRainbow: (() => void) | null = null;

  constructor(app: App, plugin: CodexVoicePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.renderToken++;
    this.unbindRainbow();
  }

  display(): void {
    const token = ++this.renderToken;
    const { containerEl } = this;
    this.unbindRainbow();
    containerEl.empty();
    containerEl.addClass('cv-settings');

    const surfaceEl = containerEl.createDiv({ cls: 'cv-settings-surface' });

    const headerEl = surfaceEl.createEl('h2', { cls: 'cv-settings-header' });
    headerEl.createSpan({ text: 'codex voice ' });
    headerEl.createSpan({
      cls: 'cv-sep',
      text: '//',
      attr: { 'data-konami-ink': '', 'aria-hidden': 'true' },
    });
    headerEl.createSpan({ text: ' settings' });

    new Setting(surfaceEl)
      .setName('Execution mode')
      .setDesc('How Obsidian launches codex app-server on Windows. Non-Windows always uses native.')
      .addDropdown((dropdown) => {
        dropdown
          .addOption('wsl', 'WSL (wsl.exe)')
          .addOption('native', 'Native CLI')
          .setValue(this.plugin.settings.executionMode)
          .onChange(async (value) => {
            this.plugin.settings.executionMode = value as ExecutionMode;
            await this.plugin.saveSettings();
          });
      });

    new Setting(surfaceEl)
      .setName('WSL distro override')
      .setDesc('Optional WSL distribution name (for example Ubuntu-26.04). Leave blank for default.')
      .addText((text) => {
        text
          .setPlaceholder('default distro')
          .setValue(this.plugin.settings.wslDistro)
          .onChange(async (value) => {
            this.plugin.settings.wslDistro = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(surfaceEl)
      .setName('Codex CLI command or path')
      .setDesc('Executable name or path inside the active execution environment.')
      .addText((text) => {
        text
          .setPlaceholder('codex')
          .setValue(this.plugin.settings.cliCommand)
          .onChange(async (value) => {
            this.plugin.settings.cliCommand = value.trim() || 'codex';
            await this.plugin.saveSettings();
          });
      });

    const voiceStatusEl = surfaceEl.createDiv({ cls: 'cv-voice-status' });
    let voiceDropdownEl: HTMLSelectElement | null = null;

    const populateVoiceOptions = () => {
      if (!voiceDropdownEl) {
        return;
      }
      const voices = this.plugin.settings.cachedVoices;
      const selected = this.plugin.settings.voice;
      const accountVoice = this.plugin.settings.accountSelectedVoice;

      voiceDropdownEl.innerHTML = '';

      const defaultOption = document.createElement('option');
      defaultOption.value = '';
      defaultOption.textContent = accountVoice
        ? `Account default (${getVoiceDisplayName(voices, accountVoice)})`
        : 'Account default';
      voiceDropdownEl.appendChild(defaultOption);

      for (const item of voices) {
        const opt = document.createElement('option');
        opt.value = item.voice;
        opt.textContent = item.name;
        voiceDropdownEl.appendChild(opt);
      }

      if (selected && !voices.some((v) => v.voice === selected)) {
        const customOption = document.createElement('option');
        customOption.value = selected;
        customOption.textContent = selected;
        voiceDropdownEl.appendChild(customOption);
      }

      voiceDropdownEl.value = selected;

      if (voices.length > 0) {
        const accountLabel = accountVoice
          ? getVoiceDisplayName(voices, accountVoice).toLowerCase()
          : 'none';
        delete voiceStatusEl.dataset.status;
        voiceStatusEl.textContent = `synced // ${voices.length} voices (account: ${accountLabel})`;
      } else {
        delete voiceStatusEl.dataset.status;
        voiceStatusEl.textContent = 'voices // not synced yet';
      }
    };

    const runVoiceRefresh = async (announce: boolean) => {
      delete voiceStatusEl.dataset.status;
      voiceStatusEl.textContent = 'syncing // reading codex voice catalog...';
      try {
        const catalog = await this.plugin.refreshVoiceCatalog(announce);
        if (token !== this.renderToken) {
          return;
        }
        populateVoiceOptions();
        if (!catalog.voices.length) {
          delete voiceStatusEl.dataset.status;
          voiceStatusEl.textContent = 'voices // none returned';
        }
      } catch (err) {
        if (token !== this.renderToken) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        voiceStatusEl.dataset.status = 'error';
        voiceStatusEl.textContent = `error // ${msg}`;
      }
    };

    const voiceSetting = new Setting(surfaceEl)
      .setName('Default voice')
      .setDesc('Voice synced from Codex account settings. Overrides apply when starting a session.')
      .addDropdown((dropdown) => {
        voiceDropdownEl = dropdown.selectEl;
        populateVoiceOptions();
        dropdown.onChange(async (value) => {
          await this.plugin.updateVoiceSetting(value);
        });
      })
      .addButton((button) => {
        button
          .setButtonText('REFRESH')
          .onClick(async () => {
            button.setDisabled(true);
            try {
              await runVoiceRefresh(true);
            } finally {
              if (token === this.renderToken) {
                button.setDisabled(false);
              }
            }
          });
      });

    voiceSetting.descEl.appendChild(voiceStatusEl);

    new Setting(surfaceEl)
      .setName('Startup prompt')
      .setDesc('Optional prompt sent when starting a live realtime session.')
      .addTextArea((textArea) => {
        textArea.inputEl.addClass('cv-prompt-area');
        textArea
          .setPlaceholder('Optional instructions or context for new voice sessions...')
          .setValue(this.plugin.settings.startupPrompt)
          .onChange(async (value) => {
            this.plugin.settings.startupPrompt = value;
            await this.plugin.saveSettings();
          });
      });

    const footerEl = surfaceEl.createDiv({ cls: 'cv-settings-footer' });
    const versionEl = footerEl.createSpan({
      cls: 'cv-version',
      text: `codex voice // v${this.plugin.manifest.version}`,
      attr: { 'data-konami-taps': '' },
    });

    this.bindRainbow(containerEl, versionEl);

    if (this.plugin.settings.cachedVoices.length === 0) {
      void runVoiceRefresh(false);
    }
  }

  private bindRainbow(containerEl: HTMLElement, versionEl: HTMLElement): void {
    const syncRainbow = (enabled: boolean) => {
      containerEl.classList.toggle(RAINBOW_CLASS, enabled);
    };
    syncRainbow(this.plugin.rainbow.isEnabled());
    const unsubscribeRainbow = this.plugin.rainbow.subscribe(syncRainbow);

    const doc = containerEl.ownerDocument;
    const onPointerUp = (event: PointerEvent) => {
      const target =
        event.target && typeof event.target === 'object' && 'nodeType' in event.target
          ? (event.target as Node)
          : null;
      const shouldToggle = this.tapTracker.handlePointerUp({
        isPrimary: event.isPrimary,
        onTarget: target !== null && versionEl.contains(target),
        timeStamp: event.timeStamp,
      });
      if (shouldToggle) {
        this.plugin.rainbow.toggle();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.repeat &&
        !event.defaultPrevented &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !doc.querySelector('dialog[open], [aria-haspopup][aria-expanded="true"]') &&
        this.plugin.rainbow.isEnabled()
      ) {
        this.plugin.rainbow.setEnabled(false);
      }
    };

    containerEl.addEventListener('pointerup', onPointerUp);
    doc.addEventListener('keydown', onKeyDown);

    this.teardownRainbow = () => {
      unsubscribeRainbow();
      containerEl.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('keydown', onKeyDown);
      this.tapTracker.reset();
      containerEl.classList.remove(RAINBOW_CLASS);
    };
  }

  private unbindRainbow(): void {
    this.teardownRainbow?.();
    this.teardownRainbow = null;
  }
}
