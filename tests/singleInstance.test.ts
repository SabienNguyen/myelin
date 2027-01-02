import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- the Electron shell is plain ESM with no type declarations
import { claimSingleInstance } from '../electron/singleInstance.mjs';

// A stand-in for Electron's `app`: only the three calls the module makes.
function fakeApp(grantsLock: boolean) {
  const handlers: Record<string, () => void> = {};
  return {
    requestSingleInstanceLock: vi.fn(() => grantsLock),
    quit: vi.fn(),
    on: vi.fn((event: string, fn: () => void) => { handlers[event] = fn; }),
    emit: (event: string) => handlers[event]?.(),
  };
}

function fakeWindow(opts: { minimized?: boolean; destroyed?: boolean } = {}) {
  return {
    isDestroyed: vi.fn(() => opts.destroyed ?? false),
    isMinimized: vi.fn(() => opts.minimized ?? false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
}

describe('claimSingleInstance', () => {
  it('the first instance boots and registers for second launches', () => {
    const app = fakeApp(true);
    expect(claimSingleInstance(app, () => [])).toBe(true);
    expect(app.quit).not.toHaveBeenCalled();
    expect(app.on).toHaveBeenCalledWith('second-instance', expect.any(Function));
  });

  it('a second instance quits and is told NOT to boot a server', () => {
    const app = fakeApp(false);
    expect(claimSingleInstance(app, () => [])).toBe(false);
    expect(app.quit).toHaveBeenCalledOnce();
    // It must not wait for second-instance events either: it is on its way out.
    expect(app.on).not.toHaveBeenCalled();
  });

  it('a second launch focuses the first window, restoring it if it was minimised', () => {
    const app = fakeApp(true);
    const win = fakeWindow({ minimized: true });
    claimSingleInstance(app, () => [win]);
    app.emit('second-instance');
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('does not restore a window that is not minimised', () => {
    const app = fakeApp(true);
    const win = fakeWindow();
    claimSingleInstance(app, () => [win]);
    app.emit('second-instance');
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('skips a destroyed window and does nothing while the first instance is still booting', () => {
    const app = fakeApp(true);
    const dead = fakeWindow({ destroyed: true });
    const live = fakeWindow();
    claimSingleInstance(app, () => [dead, live]);
    app.emit('second-instance');
    expect(dead.focus).not.toHaveBeenCalled();
    expect(live.focus).toHaveBeenCalledOnce();

    const booting = fakeApp(true);
    claimSingleInstance(booting, () => []);
    expect(() => booting.emit('second-instance')).not.toThrow();
  });
});
