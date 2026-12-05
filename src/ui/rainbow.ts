export const RAINBOW_CLASS = 'cv-psychedelic';

export const KONAMI_SEQUENCE = [
  'arrowup',
  'arrowup',
  'arrowdown',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'arrowleft',
  'arrowright',
  'b',
  'a',
] as const;

export const KONAMI_TAP_COUNT = 7;
export const KONAMI_TAP_WINDOW_MS = 3000;

export const EDITABLE_CONTROL_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="slider"], [role="menu"], [role="tablist"], [role="radiogroup"], [role="spinbutton"]';

export const BLOCKING_OVERLAY_SELECTOR =
  'dialog[open], [aria-haspopup][aria-expanded="true"], .modal-container';

export type RainbowListener = (enabled: boolean) => void;

export class RainbowController {
  private enabled = false;
  private readonly listeners = new Set<RainbowListener>();

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    if (this.enabled === next) {
      return;
    }
    this.enabled = next;
    for (const listener of this.listeners) {
      listener(this.enabled);
    }
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  subscribe(listener: RainbowListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.enabled = false;
    this.listeners.clear();
  }
}

export interface KonamiKeyInput {
  key: string;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  inEditableControl?: boolean;
  hasBlockingOverlay?: boolean;
  isRainbowEnabled: boolean;
}

export interface KonamiKeyResult {
  action: 'none' | 'toggle' | 'exit';
  preventDefault: boolean;
}

export class KonamiSequenceTracker {
  private readonly entered: string[] = [];

  reset(): void {
    this.entered.length = 0;
  }

  handleKey(input: KonamiKeyInput): KonamiKeyResult {
    if (input.repeat) {
      return { action: 'none', preventDefault: false };
    }
    if (
      input.defaultPrevented ||
      input.isComposing ||
      input.altKey ||
      input.ctrlKey ||
      input.metaKey ||
      input.shiftKey ||
      input.hasBlockingOverlay
    ) {
      this.reset();
      return { action: 'none', preventDefault: false };
    }
    if (input.key === 'Escape') {
      this.reset();
      return {
        action: input.isRainbowEnabled ? 'exit' : 'none',
        preventDefault: false,
      };
    }
    if (input.inEditableControl) {
      this.reset();
      return { action: 'none', preventDefault: false };
    }

    this.entered.push(input.key.toLowerCase());
    while (
      this.entered.length > 0 &&
      !this.entered.every((key, index) => key === KONAMI_SEQUENCE[index])
    ) {
      this.entered.shift();
    }

    const preventDefault = this.entered.length >= 2 && input.key.startsWith('Arrow');
    if (this.entered.length === KONAMI_SEQUENCE.length) {
      this.reset();
      return { action: 'toggle', preventDefault };
    }

    return { action: 'none', preventDefault };
  }
}

export interface VersionTapInput {
  isPrimary?: boolean;
  onTarget: boolean;
  timeStamp: number;
}

export class VersionTapTracker {
  private taps = 0;
  private firstTap = 0;

  reset(): void {
    this.taps = 0;
    this.firstTap = 0;
  }

  handlePointerUp(input: VersionTapInput): boolean {
    if (input.isPrimary === false) {
      return false;
    }
    if (!input.onTarget) {
      this.reset();
      return false;
    }
    if (!this.taps || input.timeStamp - this.firstTap > KONAMI_TAP_WINDOW_MS) {
      this.taps = 0;
      this.firstTap = input.timeStamp;
    }
    this.taps += 1;
    if (this.taps === KONAMI_TAP_COUNT) {
      this.reset();
      return true;
    }
    return false;
  }
}

export function isEditableControlElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const maybeEl = target as { closest?: (selector: string) => Element | null };
  if (typeof maybeEl.closest !== 'function') {
    return false;
  }
  return Boolean(maybeEl.closest(EDITABLE_CONTROL_SELECTOR));
}

export function hasBlockingOverlay(doc: Document): boolean {
  return Boolean(doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
}
