import { describe, expect, it } from 'vitest';
import {
  EDITABLE_CONTROL_SELECTOR,
  KONAMI_SEQUENCE,
  KonamiSequenceTracker,
  RainbowController,
  VersionTapTracker,
  isEditableControlElement,
} from '../src/ui/rainbow';

describe('RainbowController', () => {
  it('starts off, notifies subscribers on changes, and resets on dispose', () => {
    const controller = new RainbowController();
    const seen: boolean[] = [];
    const unsubscribe = controller.subscribe((enabled) => seen.push(enabled));

    expect(controller.isEnabled()).toBe(false);

    controller.setEnabled(false);
    expect(seen).toEqual([]);

    expect(controller.toggle()).toBe(true);
    expect(controller.isEnabled()).toBe(true);
    expect(seen).toEqual([true]);

    expect(controller.toggle()).toBe(false);
    expect(seen).toEqual([true, false]);

    unsubscribe();
    controller.setEnabled(true);
    expect(seen).toEqual([true, false]);

    controller.dispose();
    expect(controller.isEnabled()).toBe(false);
  });
});

describe('KonamiSequenceTracker', () => {
  const keys = [
    'ArrowUp',
    'ArrowUp',
    'ArrowDown',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'ArrowLeft',
    'ArrowRight',
    'b',
    'a',
  ];

  it('matches the full sequence, prevents arrow default after 2nd arrow, and resets after toggle', () => {
    const tracker = new KonamiSequenceTracker();
    const results = keys.map((key) => tracker.handleKey({ key, isRainbowEnabled: false }));

    expect(results.slice(0, -1).map((r) => r.action)).toEqual(Array(9).fill('none'));
    expect(results[0].preventDefault).toBe(false);
    expect(results[1].preventDefault).toBe(true);
    expect(results[7].preventDefault).toBe(true);
    expect(results[8].preventDefault).toBe(false);
    expect(results[9]).toEqual({ action: 'toggle', preventDefault: false });
  });

  it('handles overlapping leading ArrowUp and uppercase B/A', () => {
    const tracker = new KonamiSequenceTracker();
    const seq = [
      'ArrowUp',
      'ArrowUp',
      'ArrowUp',
      'ArrowDown',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'ArrowLeft',
      'ArrowRight',
      'B',
      'A',
    ];
    let last = { action: 'none' as 'none' | 'toggle' | 'exit', preventDefault: false };
    for (const key of seq) {
      last = tracker.handleKey({ key, isRainbowEnabled: false });
    }
    expect(last.action).toBe('toggle');
  });

  it('exits on Escape only when rainbow is active and resets partial progress', () => {
    const tracker = new KonamiSequenceTracker();
    tracker.handleKey({ key: 'ArrowUp', isRainbowEnabled: false });
    expect(tracker.handleKey({ key: 'Escape', isRainbowEnabled: false })).toEqual({
      action: 'none',
      preventDefault: false,
    });
    expect(tracker.handleKey({ key: 'Escape', isRainbowEnabled: true })).toEqual({
      action: 'exit',
      preventDefault: false,
    });
  });

  it('ignores input while an editable control or blocking overlay is active', () => {
    const tracker = new KonamiSequenceTracker();
    for (const key of keys) {
      const res = tracker.handleKey({
        key,
        inEditableControl: true,
        isRainbowEnabled: false,
      });
      expect(res).toEqual({ action: 'none', preventDefault: false });
    }

    for (const key of keys) {
      const res = tracker.handleKey({
        key,
        hasBlockingOverlay: true,
        isRainbowEnabled: false,
      });
      expect(res).toEqual({ action: 'none', preventDefault: false });
    }
  });

  it('ignores modifier keys and key repeats', () => {
    const tracker = new KonamiSequenceTracker();
    expect(
      tracker.handleKey({ key: 'ArrowUp', repeat: true, isRainbowEnabled: false }),
    ).toEqual({ action: 'none', preventDefault: false });

    tracker.handleKey({ key: 'ArrowUp', isRainbowEnabled: false });
    tracker.handleKey({ key: 'ArrowUp', ctrlKey: true, isRainbowEnabled: false });
    // Previous progress was reset by modifier key, so completing the remaining 8 keys does not toggle.
    for (const key of keys.slice(2)) {
      const res = tracker.handleKey({ key, isRainbowEnabled: false });
      expect(res.action).toBe('none');
    }
  });

  it('keeps KONAMI_SEQUENCE aligned with the 10-key standard sequence', () => {
    expect(KONAMI_SEQUENCE).toEqual([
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
    ]);
  });
});

describe('VersionTapTracker', () => {
  it('toggles on the 7th tap within 3 seconds and resets afterward', () => {
    const tracker = new VersionTapTracker();
    for (let i = 0; i < 6; i++) {
      expect(
        tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 1000 + i * 200 }),
      ).toBe(false);
    }
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 2200 })).toBe(
      true,
    );
    // Count reset after triggering
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 2300 })).toBe(
      false,
    );
  });

  it('does not toggle if the 7th tap arrives after 3 seconds', () => {
    const tracker = new VersionTapTracker();
    for (let i = 0; i < 6; i++) {
      expect(
        tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 1000 + i * 200 }),
      ).toBe(false);
    }
    // 4001 - 1000 = 3001 > 3000 -> starts a new tap window
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 4001 })).toBe(
      false,
    );
  });

  it('resets when tapping off-target and ignores non-primary pointers', () => {
    const tracker = new VersionTapTracker();
    for (let i = 0; i < 5; i++) {
      tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 100 + i * 50 });
    }
    // Non-primary pointer is ignored without resetting
    expect(tracker.handlePointerUp({ isPrimary: false, onTarget: false, timeStamp: 350 })).toBe(
      false,
    );
    // Primary tap off-target resets
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: false, timeStamp: 400 })).toBe(
      false,
    );
    // Two more taps are now only 2/7
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 450 })).toBe(
      false,
    );
    expect(tracker.handlePointerUp({ isPrimary: true, onTarget: true, timeStamp: 500 })).toBe(
      false,
    );
  });
});

describe('isEditableControlElement', () => {
  it('detects editable controls using closest() and handles null safely', () => {
    expect(isEditableControlElement(null)).toBe(false);

    const editable = {
      closest(selector: string) {
        return selector === EDITABLE_CONTROL_SELECTOR ? ({} as Element) : null;
      },
    } as unknown as EventTarget;
    expect(isEditableControlElement(editable)).toBe(true);

    const plain = {
      closest() {
        return null;
      },
    } as unknown as EventTarget;
    expect(isEditableControlElement(plain)).toBe(false);
  });
});
