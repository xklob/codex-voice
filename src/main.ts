import { FileSystemAdapter, MarkdownView, Notice, Plugin, type WorkspaceLeaf } from 'obsidian';
import { CodexAppServerClient } from './codex/CodexAppServerClient';
import { readVoiceCatalog, type VoiceCatalog } from './codex/CodexVoiceCatalog';
import { createDefaultSettings, mergeSettings, type CodexVoiceSettings } from './settings';
import { CodexVoiceSettingTab } from './ui/SettingsTab';
import { VIEW_TYPE_CODEX_VOICE, VoiceView } from './ui/VoiceView';
import { RainbowController } from './ui/rainbow';
import { CodexRealtimeSession } from './voice/CodexRealtimeSession';

const MAX_NOTE_CONTEXT_CHARS = 12_000;

export default class CodexVoicePlugin extends Plugin {
  settings: CodexVoiceSettings = createDefaultSettings();
  session!: CodexRealtimeSession;
  readonly rainbow = new RainbowController();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.session = new CodexRealtimeSession();

    this.registerView(VIEW_TYPE_CODEX_VOICE, (leaf) => new VoiceView(leaf, this));

    this.addRibbonIcon('mic', 'codex voice', () => {
      void this.activateView();
    });

    this.addCommand({
      id: 'open-codex-voice',
      name: 'Open codex voice',
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: 'toggle-codex-voice-session',
      name: 'Start or stop codex voice session',
      callback: () => {
        void this.toggleSession();
      },
    });

    this.addCommand({
      id: 'toggle-codex-voice-mute',
      name: 'Toggle codex voice microphone mute',
      callback: () => {
        this.toggleMute(true);
      },
    });

    this.addCommand({
      id: 'send-note-context-to-codex-voice',
      name: 'Send active note context to codex voice',
      callback: () => {
        void this.sendActiveNoteContext();
      },
    });

    this.addSettingTab(new CodexVoiceSettingTab(this.app, this));
  }

  onunload(): void {
    this.rainbow.dispose();
    this.session?.dispose();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<CodexVoiceSettings> | null | undefined;
    this.settings = mergeSettings(loaded);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.notifyViewsSettingsChanged();
  }

  async activateView(): Promise<WorkspaceLeaf | null> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_CODEX_VOICE);
    let leaf: WorkspaceLeaf | null = existing[0] ?? null;

    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
      if (leaf) {
        await leaf.setViewState({
          type: VIEW_TYPE_CODEX_VOICE,
          active: true,
        });
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
    }
    return leaf;
  }

  getVaultBasePath(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return process.cwd();
  }

  async startSession(): Promise<void> {
    try {
      await this.session.start({
        cwd: this.getVaultBasePath(),
        executionMode: this.settings.executionMode,
        wslDistro: this.settings.wslDistro,
        cliCommand: this.settings.cliCommand,
        voice: this.settings.voice,
        startupPrompt: this.settings.startupPrompt,
      });

      const catalog = this.session.getSnapshot().catalog;
      if (catalog && catalog.voices.length > 0) {
        this.settings.cachedVoices = catalog.voices;
        this.settings.accountSelectedVoice = catalog.selected;
        await this.saveSettings();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      new Notice(`codex voice // ${msg}`);
    }
  }

  async stopSession(): Promise<void> {
    await this.session.stop();
  }

  async toggleSession(): Promise<void> {
    const state = this.session.getSnapshot().state;
    if (state === 'live' || state === 'connecting') {
      await this.stopSession();
      return;
    }
    if (state === 'stopping') {
      return;
    }
    await this.activateView();
    await this.startSession();
  }

  toggleMute(showNotice = false): void {
    const snapshot = this.session.getSnapshot();
    const nextMuted = !snapshot.muted;
    this.session.setMuted(nextMuted);
    if (showNotice) {
      new Notice(`codex voice // ${nextMuted ? 'muted' : 'unmuted'}`);
    }
  }

  async sendLiveText(text: string): Promise<void> {
    try {
      await this.session.sendText(text, 'user', `you (text) // ${text}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      new Notice(`codex voice // ${msg}`);
    }
  }

  async sendActiveNoteContext(): Promise<void> {
    const snapshot = this.session.getSnapshot();
    if (snapshot.state !== 'live') {
      new Notice('codex voice // start a voice session first');
      return;
    }

    const markdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = markdownView?.file ?? this.app.workspace.getActiveFile();
    if (!activeFile) {
      new Notice('codex voice // no active note found');
      return;
    }

    const selection = markdownView?.editor?.getSelection()?.trim() ?? '';
    let body = selection;
    let modeLabel = 'selection';

    if (!body) {
      const fullContent = await this.app.vault.cachedRead(activeFile);
      body = fullContent.trim();
      modeLabel = 'note';
    }

    if (!body) {
      new Notice(`codex voice // "${activeFile.basename}" is empty`);
      return;
    }

    const truncated =
      body.length > MAX_NOTE_CONTEXT_CHARS
        ? `${body.slice(0, MAX_NOTE_CONTEXT_CHARS)}\n\n[truncated]`
        : body;

    const contextPayload = [
      `Active Obsidian note: ${activeFile.basename} (${activeFile.path})`,
      modeLabel === 'selection' ? 'Selected excerpt:' : 'Note contents:',
      truncated,
    ].join('\n');

    try {
      await this.session.sendText(
        contextPayload,
        'user',
        `context // ${activeFile.basename} (${modeLabel})`,
      );
      new Notice(`codex voice // sent ${activeFile.basename}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      new Notice(`codex voice // ${msg}`);
    }
  }

  async updateVoiceSetting(voice: string): Promise<void> {
    this.settings.voice = voice;
    await this.saveSettings();
  }

  async refreshVoiceCatalog(announce = false): Promise<VoiceCatalog> {
    const client = new CodexAppServerClient({
      executionMode: this.settings.executionMode,
      wslDistro: this.settings.wslDistro,
      cliCommand: this.settings.cliCommand,
    });

    try {
      await client.connect();
      const catalog = await readVoiceCatalog(client);
      this.settings.cachedVoices = catalog.voices;
      this.settings.accountSelectedVoice = catalog.selected;
      await this.saveSettings();
      if (announce) {
        new Notice(`codex voice // synced ${catalog.voices.length} voices`);
      }
      return catalog;
    } catch (error) {
      if (announce) {
        const msg = error instanceof Error ? error.message : String(error);
        new Notice(`codex voice // voice sync failed: ${msg}`);
      }
      throw error;
    } finally {
      client.dispose();
    }
  }

  private notifyViewsSettingsChanged(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CODEX_VOICE)) {
      if (leaf.view instanceof VoiceView) {
        leaf.view.refreshViewSettings();
      }
    }
  }
}
