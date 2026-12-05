import { ItemView, type WorkspaceLeaf } from 'obsidian';
import { getVoiceDisplayName } from '../codex/CodexVoiceCatalog';
import type CodexVoicePlugin from '../main';
import type { TranscriptEntry, VoiceSessionSnapshot } from '../voice/CodexRealtimeSession';
import {
  KonamiSequenceTracker,
  RAINBOW_CLASS,
  hasBlockingOverlay,
  isEditableControlElement,
} from './rainbow';

export const VIEW_TYPE_CODEX_VOICE = 'codex-voice-view';

export class VoiceView extends ItemView {
  private readonly plugin: CodexVoicePlugin;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeRainbow: (() => void) | null = null;
  private teardownRainbowEvents: (() => void) | null = null;
  private readonly konamiTracker = new KonamiSequenceTracker();

  private stateBadgeEl!: HTMLElement;
  private voiceMetaEl!: HTMLElement;
  private statusMetaEl!: HTMLElement;
  private threadMetaRowEl!: HTMLElement;
  private threadMetaEl!: HTMLElement;
  private inputMeterEl!: HTMLElement;
  private outputMeterEl!: HTMLElement;
  private toggleBtn!: HTMLButtonElement;
  private muteBtn!: HTMLButtonElement;
  private contextBtn!: HTMLButtonElement;
  private voiceSelectEl!: HTMLSelectElement;
  private textInputEl!: HTMLInputElement;
  private sendTextBtn!: HTMLButtonElement;
  private clearBtn!: HTMLButtonElement;
  private errorEl!: HTMLElement;
  private transcriptEl!: HTMLElement;

  private lastTranscriptSignature = '';
  private lastVoiceListSignature = '';

  constructor(leaf: WorkspaceLeaf, plugin: CodexVoicePlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_CODEX_VOICE;
  }

  getDisplayText(): string {
    return 'codex voice';
  }

  getIcon(): string {
    return 'mic';
  }

  async onOpen(): Promise<void> {
    this.buildDom();
    this.bindRainbow();
    this.unsubscribe = this.plugin.session.subscribe((snapshot) => {
      this.renderSnapshot(snapshot);
    });
    this.renderSnapshot(this.plugin.session.getSnapshot());
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unbindRainbow();
    this.contentEl.empty();
  }

  private bindRainbow(): void {
    this.unbindRainbow();
    const syncRainbow = (enabled: boolean) => {
      this.contentEl.classList.toggle(RAINBOW_CLASS, enabled);
    };
    syncRainbow(this.plugin.rainbow.isEnabled());
    this.unsubscribeRainbow = this.plugin.rainbow.subscribe(syncRainbow);

    const doc = this.contentEl.ownerDocument;
    const win = doc.defaultView;

    const onKeyDown = (event: KeyboardEvent) => {
      const target =
        event.target && typeof event.target === 'object' && 'nodeType' in event.target
          ? (event.target as Node)
          : null;
      const activeEl = doc.activeElement;
      const focusNode =
        target && target !== doc.body && target !== doc.documentElement ? target : activeEl;
      const viewHasFocus =
        (focusNode !== null && this.containerEl.contains(focusNode)) ||
        (this.app.workspace.getActiveViewOfType(VoiceView) === this &&
          (activeEl === null || activeEl === doc.body || activeEl === doc.documentElement));

      if (!viewHasFocus) {
        this.konamiTracker.reset();
        return;
      }

      const result = this.konamiTracker.handleKey({
        key: event.key,
        repeat: event.repeat,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.isComposing,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        inEditableControl: isEditableControlElement(focusNode),
        hasBlockingOverlay: hasBlockingOverlay(doc),
        isRainbowEnabled: this.plugin.rainbow.isEnabled(),
      });

      if (result.preventDefault) {
        event.preventDefault();
      }
      if (result.action === 'toggle') {
        this.plugin.rainbow.toggle();
      } else if (result.action === 'exit') {
        this.plugin.rainbow.setEnabled(false);
      }
    };

    const onBlur = () => {
      this.konamiTracker.reset();
    };

    doc.addEventListener('keydown', onKeyDown);
    win?.addEventListener('blur', onBlur);

    this.teardownRainbowEvents = () => {
      doc.removeEventListener('keydown', onKeyDown);
      win?.removeEventListener('blur', onBlur);
    };
  }

  private unbindRainbow(): void {
    this.unsubscribeRainbow?.();
    this.unsubscribeRainbow = null;
    this.teardownRainbowEvents?.();
    this.teardownRainbowEvents = null;
    this.konamiTracker.reset();
    this.contentEl.classList.remove(RAINBOW_CLASS);
  }

  refreshViewSettings(): void {
    this.renderSnapshot(this.plugin.session.getSnapshot());
  }

  private buildDom(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass('cv-root');
    root.tabIndex = -1;

    // Header: codex voice // <state>
    const header = root.createDiv({ cls: 'cv-header' });
    const title = header.createEl('h2', { cls: 'cv-title' });
    title.createSpan({ text: 'codex voice ' });
    title.createSpan({
      cls: 'cv-sep',
      text: '//',
      attr: { 'data-konami-ink': '', 'aria-hidden': 'true' },
    });
    title.createSpan({ text: ' ' });
    this.stateBadgeEl = title.createSpan({ cls: 'cv-state-badge', text: 'idle' });

    // Metadata cells: voice // <name> & status // <detail>
    const meta = root.createDiv({ cls: 'cv-meta' });

    const voiceCell = meta.createDiv({ cls: 'cv-meta-cell' });
    voiceCell.createSpan({ cls: 'cv-meta-label', text: 'voice // ' });
    this.voiceMetaEl = voiceCell.createSpan({ cls: 'cv-meta-value', text: 'default' });

    const statusCell = meta.createDiv({ cls: 'cv-meta-cell' });
    statusCell.createSpan({ cls: 'cv-meta-label', text: 'status // ' });
    this.statusMetaEl = statusCell.createSpan({ cls: 'cv-meta-value', text: 'idle' });

    this.threadMetaRowEl = meta.createDiv({ cls: 'cv-meta-cell cv-meta-cell-full' });
    this.threadMetaRowEl.createSpan({ cls: 'cv-meta-label', text: 'thread // ' });
    this.threadMetaEl = this.threadMetaRowEl.createSpan({ cls: 'cv-meta-value', text: '' });
    this.threadMetaRowEl.hidden = true;

    // Audio meters
    const meters = root.createDiv({ cls: 'cv-meters' });
    const inMeter = meters.createDiv({ cls: 'cv-meter' });
    inMeter.createDiv({ cls: 'cv-meter-label', text: 'mic // in' });
    const inTrack = inMeter.createDiv({ cls: 'cv-meter-track' });
    this.inputMeterEl = inTrack.createDiv({ cls: 'cv-meter-fill' });

    const outMeter = meters.createDiv({ cls: 'cv-meter' });
    outMeter.createDiv({ cls: 'cv-meter-label', text: 'codex // out' });
    const outTrack = outMeter.createDiv({ cls: 'cv-meter-track' });
    this.outputMeterEl = outTrack.createDiv({ cls: 'cv-meter-fill' });

    // Action controls
    const controls = root.createDiv({ cls: 'cv-controls' });
    const primaryRow = controls.createDiv({ cls: 'cv-button-row' });

    this.toggleBtn = primaryRow.createEl('button', {
      cls: 'cv-btn cv-btn-primary',
      text: 'START VOICE',
      attr: { type: 'button' },
    });
    this.toggleBtn.addEventListener('click', () => {
      void this.plugin.toggleSession();
    });

    this.muteBtn = primaryRow.createEl('button', {
      cls: 'cv-btn',
      text: 'MUTE',
      attr: { type: 'button', 'aria-pressed': 'false' },
    });
    this.muteBtn.addEventListener('click', () => {
      this.plugin.toggleMute();
    });

    const secondaryRow = controls.createDiv({ cls: 'cv-button-row' });
    this.contextBtn = secondaryRow.createEl('button', {
      cls: 'cv-btn',
      text: 'SEND NOTE CONTEXT',
      attr: { type: 'button' },
    });
    this.contextBtn.addEventListener('click', () => {
      void this.plugin.sendActiveNoteContext();
    });

    // Voice quick selector
    const voiceRow = controls.createDiv({ cls: 'cv-voice-row' });
    this.voiceSelectEl = voiceRow.createEl('select', {
      cls: 'cv-select',
      attr: { 'aria-label': 'Voice selection' },
    });
    this.voiceSelectEl.addEventListener('change', () => {
      void this.plugin.updateVoiceSetting(this.voiceSelectEl.value);
    });

    const syncVoicesBtn = voiceRow.createEl('button', {
      cls: 'cv-btn cv-btn-compact',
      text: 'SYNC',
      attr: { type: 'button', title: 'Sync voices from Codex account' },
    });
    syncVoicesBtn.addEventListener('click', () => {
      syncVoicesBtn.disabled = true;
      void this.plugin
        .refreshVoiceCatalog(true)
        .finally(() => {
          syncVoicesBtn.disabled = false;
        });
    });

    // Live text injection input
    const compose = controls.createDiv({ cls: 'cv-compose' });
    this.textInputEl = compose.createEl('input', {
      cls: 'cv-input',
      attr: {
        type: 'text',
        placeholder: 'send text to live session...',
        'aria-label': 'Send text to live voice session',
      },
    });
    this.sendTextBtn = compose.createEl('button', {
      cls: 'cv-btn cv-btn-compact',
      text: 'SEND',
      attr: { type: 'button' },
    });

    const submitText = () => {
      const value = this.textInputEl.value.trim();
      if (!value) {
        return;
      }
      this.textInputEl.value = '';
      void this.plugin.sendLiveText(value);
    };
    this.sendTextBtn.addEventListener('click', submitText);
    this.textInputEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        submitText();
      }
    });

    // Error banner
    this.errorEl = root.createDiv({ cls: 'cv-error' });
    this.errorEl.hidden = true;

    // Transcript header & list
    const transcriptHeader = root.createDiv({ cls: 'cv-transcript-header' });
    transcriptHeader.createSpan({ text: 'transcript // log' });
    this.clearBtn = transcriptHeader.createEl('button', {
      cls: 'cv-btn cv-btn-compact',
      text: 'CLEAR',
      attr: { type: 'button' },
    });
    this.clearBtn.addEventListener('click', () => {
      this.plugin.session.clearTranscripts();
    });

    this.transcriptEl = root.createDiv({ cls: 'cv-transcript' });
  }

  private renderSnapshot(snapshot: VoiceSessionSnapshot): void {
    const isLive = snapshot.state === 'live';
    const isConnecting = snapshot.state === 'connecting';
    const isStopping = snapshot.state === 'stopping';
    const isActive = isLive || isConnecting;

    this.stateBadgeEl.textContent = snapshot.state;
    this.stateBadgeEl.dataset.state = snapshot.state;

    const voices = snapshot.catalog?.voices ?? this.plugin.settings.cachedVoices;
    const configuredVoice = snapshot.activeVoiceId || this.plugin.settings.voice || this.plugin.settings.accountSelectedVoice;
    const voiceLabel = snapshot.activeVoiceName
      ? snapshot.activeVoiceName.toLowerCase()
      : getVoiceDisplayName(voices, configuredVoice).toLowerCase();

    this.voiceMetaEl.textContent = voiceLabel || 'default';
    this.statusMetaEl.textContent = snapshot.statusDetail.toLowerCase();

    if (snapshot.threadId) {
      this.threadMetaRowEl.hidden = false;
      this.threadMetaEl.textContent = snapshot.threadId;
    } else {
      this.threadMetaRowEl.hidden = true;
      this.threadMetaEl.textContent = '';
    }

    this.inputMeterEl.style.width = `${Math.round(snapshot.levels.input * 100)}%`;
    this.outputMeterEl.style.width = `${Math.round(snapshot.levels.output * 100)}%`;

    this.toggleBtn.disabled = isStopping;
    this.toggleBtn.classList.toggle('cv-btn-primary', !isActive);
    this.toggleBtn.classList.toggle('cv-btn-active', isActive);
    this.toggleBtn.textContent = isStopping
      ? 'STOPPING...'
      : isActive
        ? 'END VOICE'
        : 'START VOICE';

    this.muteBtn.disabled = !isActive;
    this.muteBtn.textContent = snapshot.muted ? 'UNMUTE' : 'MUTE';
    this.muteBtn.setAttribute('aria-pressed', snapshot.muted ? 'true' : 'false');

    this.contextBtn.disabled = !isLive;
    this.textInputEl.disabled = !isLive;
    this.sendTextBtn.disabled = !isLive;
    this.voiceSelectEl.disabled = isActive || isStopping;
    this.clearBtn.disabled = snapshot.transcripts.length === 0;

    if (snapshot.lastError) {
      this.errorEl.hidden = false;
      this.errorEl.textContent = `error // ${snapshot.lastError}`;
    } else {
      this.errorEl.hidden = true;
      this.errorEl.textContent = '';
    }

    this.syncVoiceDropdown(voices, this.plugin.settings.voice);
    this.renderTranscripts(snapshot.transcripts);
  }

  private syncVoiceDropdown(
    voices: ReadonlyArray<{ voice: string; name: string }>,
    selectedVoice: string,
  ): void {
    const sig = `${selectedVoice}|${voices.map((v) => `${v.voice}:${v.name}`).join(',')}`;
    if (sig === this.lastVoiceListSignature) {
      return;
    }
    this.lastVoiceListSignature = sig;

    this.voiceSelectEl.empty();
    const defaultOpt = this.voiceSelectEl.createEl('option', {
      value: '',
      text: this.plugin.settings.accountSelectedVoice
        ? `account default (${getVoiceDisplayName(voices, this.plugin.settings.accountSelectedVoice).toLowerCase()})`
        : 'account default',
    });
    defaultOpt.selected = selectedVoice === '';

    for (const option of voices) {
      const opt = this.voiceSelectEl.createEl('option', {
        value: option.voice,
        text: option.name.toLowerCase(),
      });
      if (option.voice === selectedVoice) {
        opt.selected = true;
      }
    }

    if (
      selectedVoice &&
      !voices.some((entry) => entry.voice === selectedVoice)
    ) {
      const customOpt = this.voiceSelectEl.createEl('option', {
        value: selectedVoice,
        text: selectedVoice.toLowerCase(),
      });
      customOpt.selected = true;
    }
  }

  private renderTranscripts(entries: readonly TranscriptEntry[]): void {
    const last = entries[entries.length - 1];
    const sig = `${entries.length}|${last ? `${last.id}:${last.isFinal}:${last.text.length}:${last.text}` : 'empty'}`;
    if (sig === this.lastTranscriptSignature) {
      return;
    }
    this.lastTranscriptSignature = sig;

    const shouldStickBottom =
      this.transcriptEl.scrollHeight -
        this.transcriptEl.scrollTop -
        this.transcriptEl.clientHeight <
      32;

    this.transcriptEl.empty();
    if (entries.length === 0) {
      this.transcriptEl.createDiv({
        cls: 'cv-transcript-empty',
        text: 'ready // press start voice to open a live session.',
      });
      return;
    }

    for (const entry of entries) {
      const item = this.transcriptEl.createDiv({
        cls: 'cv-transcript-item',
        attr: {
          'data-role': entry.role,
          'data-final': entry.isFinal ? 'true' : 'false',
        },
      });
      const rolePrefix =
        entry.role === 'user' ? 'you // ' : entry.role === 'assistant' ? 'codex // ' : 'system // ';
      item.createSpan({ cls: 'cv-transcript-role', text: rolePrefix });
      item.createDiv({ cls: 'cv-transcript-text', text: entry.text });
    }

    if (shouldStickBottom) {
      this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
    }
  }
}
