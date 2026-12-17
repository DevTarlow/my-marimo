import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { listenTauriEvent } from '../src/lib/alerts';

type FakeTauriWindow = {
  __TAURI_INTERNALS__?: {
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    transformCallback: (callback: (event: unknown) => void, once?: boolean) => number;
  };
  __TAURI_EVENT_PLUGIN_INTERNALS__?: {
    unregisterListener: (event: string, handlerId: number) => void;
  };
};

describe('listenTauriEvent', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('registers and unregisters a Tauri v2 event through __TAURI_INTERNALS__', async () => {
    const invocations: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const unregistered: Array<{ event: string; id: number }> = [];
    let storedCallback: ((event: unknown) => void) | undefined;
    const fakeWindow: FakeTauriWindow = {
      __TAURI_INTERNALS__: {
        transformCallback: (callback) => {
          storedCallback = callback;
          return 42;
        },
        invoke: async (cmd, args) => {
          invocations.push({ cmd, args });
          return cmd === 'plugin:event|listen' ? 7 : undefined;
        }
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (event, id) => {
          unregistered.push({ event, id });
        }
      }
    };
    (globalThis as { window?: unknown }).window = fakeWindow;

    const payloads: unknown[] = [];
    const unlisten = await listenTauriEvent('marimo://toggle-mini-jar', (payload) => {
      payloads.push(payload);
    });

    assert.equal(invocations[0]?.cmd, 'plugin:event|listen');
    assert.deepEqual(invocations[0]?.args, {
      event: 'marimo://toggle-mini-jar',
      target: { kind: 'Any' },
      handler: 42
    });
    storedCallback?.({ event: 'marimo://toggle-mini-jar', id: 7, payload: null });
    assert.deepEqual(payloads, [null]);

    unlisten();
    assert.deepEqual(unregistered, [{ event: 'marimo://toggle-mini-jar', id: 7 }]);
    assert.equal(invocations[1]?.cmd, 'plugin:event|unlisten');
    assert.deepEqual(invocations[1]?.args, {
      event: 'marimo://toggle-mini-jar',
      eventId: 7
    });
  });

  it('returns a no-op unlisten outside Tauri', async () => {
    delete (globalThis as { window?: unknown }).window;
    const unlisten = await listenTauriEvent('marimo://toggle-mini-jar', () => {});
    assert.equal(typeof unlisten, 'function');
    unlisten();
  });
});
