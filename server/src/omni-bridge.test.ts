import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { DEFAULT_SETTINGS, type AppSettings } from './config.js';
import { McpManager } from './mcp.js';
import {
  OmniBridgeManager,
  buildNormalizedSessionInit,
  wrapFcUpstreamEvent
} from './omni-bridge.js';

function createMockBackend(): Promise<{
  port: number;
  received: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    if (req.url?.includes('/sessions/') && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  const wss = new WebSocketServer({ server, path: '/backend' });

  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      received.push(msg);
      if (msg.type === 'session.init') {
        const payload = msg.payload as Record<string, unknown>;
        ws.send(
          JSON.stringify({
            type: 'session.created',
            session_id: 'mock-sess-1',
            mode: payload.mode
          })
        );
      } else if (msg.type === 'input.append') {
        const input = msg.input as Record<string, unknown>;
        if (Array.isArray(input.messages)) {
          ws.send(
            JSON.stringify({
              type: 'response.output.delta',
              response_id: 'r1',
              kind: 'text',
              delta: { kind: 'text', text: 'Hello from turn_based.' }
            })
          );
          ws.send(
            JSON.stringify({
              type: 'response.done',
              response_id: 'r1',
              text: 'Hello from turn_based.'
            })
          );
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        received,
        close: async () => {
          for (const client of wss.clients) {
            client.terminate();
          }
          server.closeAllConnections?.();
          await new Promise<void>((r) => wss.close(() => r()));
          await new Promise<void>((r) => server.close(() => r()));
        }
      });
    });
  });
}

describe('omni-bridge protocol helpers', () => {
  it('strips voice clone keys and sets system_prompt when fcEnabled=false', () => {
    const out = buildNormalizedSessionInit({
      rawPayload: { ref_audio_base64: 'secret', voice: { foo: 1 }, use_tts: true },
      systemPrompt: 'You are Marimo.',
      modality: 'audio',
      fcEnabled: false
    });
    assert.equal(out.mode, 'full_duplex');
    assert.equal(out.fc_duplex, false);
    assert.equal(out.use_tts, true);
    assert.equal(out.system_prompt, 'You are Marimo.');
    assert.equal('ref_audio_base64' in out, false);
    assert.equal('voice' in out, false);
  });

  it('strips legacy forbidden keys and builds system.segments+tools when fcEnabled=true', () => {
    const out = buildNormalizedSessionInit({
      rawPayload: {
        system_prompt: 'legacy',
        instructions: 'legacy',
        tools: [{ bad: true }],
        ref_audio_path: '/tmp/a.wav'
      },
      systemPrompt: 'Omni system prompt',
      modality: 'omni',
      fcEnabled: true,
      tools: [
        {
          name: 'jot_note',
          displayName: 'jot_note',
          description: 'Save a note',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          source: 'builtin',
          requireConfirm: false,
          execute: async () => 'ok'
        }
      ]
    });
    assert.equal(out.fc_duplex, true);
    assert.equal(out.input_mode, 'omni');
    assert.equal(out.generate_audio, true);
    assert.equal('system_prompt' in out, false);
    assert.equal('instructions' in out, false);
    assert.equal('tools' in out, false);
    assert.equal('ref_audio_path' in out, false);
    const sys = out.system as { segments: Array<{ text: string }>; tools: Array<{ name: string }> };
    assert.equal(sys.segments[0]?.text, 'Omni system prompt');
    assert.equal(sys.tools[0]?.name, 'jot_note');
  });

  it('injects server-supplied reference voice WAV for plain duplex and FC modes', () => {
    const plain = buildNormalizedSessionInit({
      systemPrompt: 'You are Marimo.',
      modality: 'audio',
      fcEnabled: false,
      refAudioBase64: 'UklGRmockwav'
    });
    assert.equal(plain.ref_audio_base64, 'UklGRmockwav');
    assert.equal(plain.tts_ref_audio_base64, 'UklGRmockwav');

    const fc = buildNormalizedSessionInit({
      systemPrompt: 'You are Marimo.',
      modality: 'omni',
      fcEnabled: true,
      refAudioBase64: 'UklGRmockwav'
    });
    assert.equal('ref_audio_base64' in fc, false);
    assert.deepEqual(fc.tts_prompt_audio, {
      source: 'base64',
      format: 'wav',
      data: 'UklGRmockwav'
    });
  });

  it('wraps FC upstream tool_result events into input.append envelopes', () => {
    const wrapped = wrapFcUpstreamEvent({
      type: 'input.tool_result',
      tool_call_id: 'call_1',
      content: 'saved'
    });
    assert.deepEqual(wrapped, {
      type: 'input.append',
      input: { type: 'tool_result', tool_call_id: 'call_1', content: 'saved' }
    });
    assert.equal(wrapFcUpstreamEvent({ type: 'unknown' }), null);
  });
});

describe('OmniBridgeManager', () => {
  let backend: Awaited<ReturnType<typeof createMockBackend>> | null = null;
  let proxyServer: http.Server | null = null;

  afterEach(async () => {
    if (proxyServer) {
      proxyServer.closeAllConnections?.();
      await new Promise<void>((r) => proxyServer?.close(() => r()));
      proxyServer = null;
    }
    if (backend) {
      await backend.close();
      backend = null;
    }
  });

  it('runs a turn_based text turn cleanly against the backend', async () => {
    backend = await createMockBackend();
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      runtimeMode: 'external-engine',
      omniEngineUrl: `http://127.0.0.1:${backend.port}`
    };
    const bridge = new OmniBridgeManager({
      loadSettings: async () => settings,
      loadMcpConfig: async () => ({ servers: [] }),
      mcpManager: new McpManager(),
      getManagedEngineUrl: () => null
    });

    const reply = await bridge.runTextTurn([{ role: 'user', content: 'hi' }], {
      systemPrompt: 'Short reply.'
    });
    assert.equal(reply, 'Hello from turn_based.');
    const init = backend.received.find((m) => m.type === 'session.init');
    assert.equal((init?.payload as Record<string, unknown>)?.mode, 'turn_based');
    assert.equal((init?.payload as Record<string, unknown>)?.use_tts, false);
  });

  it('enforces single-session busy lock until takeover is requested', async () => {
    backend = await createMockBackend();
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      runtimeMode: 'external-engine',
      omniEngineUrl: `http://127.0.0.1:${backend.port}`
    };
    const bridge = new OmniBridgeManager({
      loadSettings: async () => settings,
      loadMcpConfig: async () => ({ servers: [] }),
      mcpManager: new McpManager(),
      getManagedEngineUrl: () => null
    });

    proxyServer = http.createServer();
    proxyServer.on('upgrade', (req, socket, head) => {
      bridge.handleUpgrade(req, socket, head, 'local');
    });
    await new Promise<void>((r) => proxyServer?.listen(0, '127.0.0.1', () => r()));
    const addr = proxyServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const c1 = new WebSocket(`ws://127.0.0.1:${port}/ws/omni?mode=audio`);
    const c1Created = new Promise<Record<string, unknown>>((resolve) => {
      c1.on('message', (d) => {
        const msg = JSON.parse(String(d)) as Record<string, unknown>;
        if (msg.type === 'session.created') resolve(msg);
      });
    });
    await new Promise<void>((r) => c1.once('open', () => r()));
    c1.send(JSON.stringify({ type: 'session.init', payload: { input_mode: 'audio' } }));
    const created = await c1Created;
    assert.equal(created.type, 'session.created');
    assert.equal(bridge.isBusy(), true);

    const c2 = new WebSocket(`ws://127.0.0.1:${port}/ws/omni?mode=audio`);
    const c2Err = await new Promise<Record<string, unknown>>((resolve) => {
      c2.on('message', (d) => resolve(JSON.parse(String(d)) as Record<string, unknown>));
    });
    assert.equal((c2Err.error as Record<string, unknown>)?.code, 'session_busy');

    c2.terminate();
    c1.close();
    await new Promise((r) => setTimeout(r, 80));
    c1.terminate();
    assert.equal(bridge.isBusy(), false);
  });
});
