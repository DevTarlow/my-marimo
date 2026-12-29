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
import { parseTextToolCall, runTextChatWithTools, type UnifiedTool } from './tools.js';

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

function createMockLlamaBackend(): Promise<{
  port: number;
  received: Array<Record<string, unknown>>;
  connections: () => number;
  close: () => Promise<void>;
}> {
  const received: Array<Record<string, unknown>> = [];
  let connectionCount = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'lfm3-omni-2b' }] }));
  });
  const wss = new WebSocketServer({ server, path: '/v1/realtime' });

  wss.on('connection', (ws) => {
    connectionCount += 1;
    ws.send(
      JSON.stringify({
        type: 'session.created',
        session: {
          id: 'sess_llama',
          model: 'lfm3-omni-2b',
          audio: {
            input: { format: { rate: 16000 } },
            output: { format: { rate: 24000 } }
          }
        }
      })
    );
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      received.push(msg);
      if (msg.type === 'response.create') {
        ws.send(
          JSON.stringify({ type: 'response.output_text.delta', response_id: 'r1', delta: 'Blue' })
        );
        ws.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            response_id: 'r1',
            delta: Buffer.from(new Int16Array([0, 16384]).buffer).toString('base64')
          })
        );
        ws.send(
          JSON.stringify({
            type: 'response.done',
            response: {
              id: 'r1',
              status: 'completed',
              output: [{ content: [{ type: 'output_text', text: 'Blue' }] }]
            }
          })
        );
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
        connections: () => connectionCount,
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

function floatUnitBase64(value: number): string {
  const samples = new Float32Array(16_000).fill(value);
  return Buffer.from(samples.buffer).toString('base64');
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
    assert.equal('use_tts' in out, false);
    assert.equal('ref_audio_path' in out, false);
    const sys = out.system as {
      segments: Array<{ kind: string; text: string }>;
      tools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
    };
    assert.equal(sys.segments[0]?.kind, 'text');
    assert.equal(sys.segments[0]?.text, 'Omni system prompt');
    assert.equal(sys.tools[0]?.type, 'function');
    assert.equal(sys.tools[0]?.function.name, 'jot_note');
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
    const append = backend.received.find((m) => m.type === 'input.append');
    const sentMessages = (append?.input as { messages?: Array<{ role: string; content: string }> })?.messages ?? [];
    assert.equal(sentMessages[0]?.role, 'system');
    assert.equal(sentMessages[0]?.content, 'Short reply.');
    assert.equal(sentMessages[1]?.role, 'user');
    assert.equal(sentMessages[1]?.content, 'hi');
  });

  it('parses text tool calls and runs MCP tools in typed chat while blocking confirm-gated tools', async () => {
    assert.deepEqual(
      parseTextToolCall('<tool_call>{"name":"get_my_snapshot","arguments":{}}</tool_call>'),
      { name: 'get_my_snapshot', arguments: {} }
    );
    assert.deepEqual(
      parseTextToolCall('Sure!\n<tool_call>\n```json\n{"name":"list_tasks","arguments":{"status":"open"}}\n```\n</tool_call>'),
      { name: 'list_tasks', arguments: { status: 'open' } }
    );
    assert.equal(parseTextToolCall('Just a normal answer.'), null);

    let executed = 0;
    const tools: UnifiedTool[] = [
      {
        name: 'get_my_snapshot',
        displayName: 'get_my_snapshot',
        description: 'Snapshot',
        inputSchema: { type: 'object', properties: {} },
        source: 'mcp',
        serverId: 'lichen-mcp',
        serverName: 'lichen-mcp',
        originalName: 'get_my_snapshot',
        requireConfirm: false,
        execute: async () => {
          executed += 1;
          return 'Focus: Ship My Marimo';
        }
      },
      {
        name: 'archive_note',
        displayName: 'archive_note',
        description: 'Archive a note',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        source: 'mcp',
        serverId: 'lichen-mcp',
        serverName: 'lichen-mcp',
        originalName: 'archive_note',
        requireConfirm: true,
        execute: async () => {
          executed += 1;
          return 'archived';
        }
      }
    ];

    const calls: Array<{ len: number; sys: string }> = [];
    const ok = await runTextChatWithTools([{ role: 'user', content: 'Check Lichen' }], {
      tools,
      systemPrompt: 'sys-with-tools',
      answerSystemPrompt: 'sys-answer-only',
      runTextTurn: async (msgs, opts) => {
        calls.push({ len: msgs.length, sys: opts.systemPrompt });
        if (calls.length === 1) {
          assert.equal(opts.systemPrompt, 'sys-with-tools');
          return '<tool_call>{"name":"get_my_snapshot","arguments":{}}</tool_call>';
        }
        assert.equal(opts.systemPrompt, 'sys-answer-only');
        assert.match(msgs[msgs.length - 1]?.content ?? '', /Focus: Ship My Marimo/);
        return 'Your current focus is Ship My Marimo.';
      }
    });
    assert.equal(ok.reply, 'Your current focus is Ship My Marimo.');
    assert.equal(ok.usedTools.length, 1);
    assert.equal(ok.usedTools[0]?.name, 'get_my_snapshot');
    assert.equal(executed, 1);

    const blocked = await runTextChatWithTools([{ role: 'user', content: 'Archive note abc' }], {
      tools,
      systemPrompt: 'sys',
      runTextTurn: async () => '<tool_call>{"name":"archive_note","arguments":{"id":"abc"}}</tool_call>'
    });
    assert.match(blocked.reply, /confirmation/i);
    assert.equal(executed, 1);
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

  it('normalizes fc_duplex spoken deltas and executes response.tool_call.done', async () => {
    const receivedBackend: Array<Record<string, unknown>> = [];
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
        receivedBackend.push(msg);
        if (msg.type === 'session.init') {
          ws.send(JSON.stringify({ type: 'session.created', session_id: 'fc-sess-1', mode: 'full_duplex' }));
          ws.send(
            JSON.stringify({
              type: 'response.spoken.delta',
              unit_index: 1,
              audio: 'AAAA',
              sample_rate: 24000
            })
          );
          ws.send(
            JSON.stringify({
              type: 'response.spoken.delta',
              unit_index: 1,
              steps: [{ kind: 'text', text: 'Checking Lichen.' }]
            })
          );
          ws.send(
            JSON.stringify({
              type: 'response.spoken.end',
              unit_index: 1,
              reason: 'turn_eos',
              full_text: 'Checking Lichen.'
            })
          );
          ws.send(
            JSON.stringify({
              type: 'response.tool_call.done',
              tool_call_id: 'tc_42',
              unit_index: 1,
              call: { name: 'get_my_snapshot', arguments: {} }
            })
          );
        }
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const bPort = (server.address() as { port: number }).port;

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      runtimeMode: 'external-engine',
      omniEngineUrl: `http://127.0.0.1:${bPort}`,
      omniFcEnabled: true
    };
    const fakeMcp = {
      getStatuses: () => [
        {
          id: 'lichen-mcp',
          name: 'lichen-mcp',
          enabled: true,
          requireConfirm: false,
          transport: 'stdio' as const,
          connected: true,
          tools: [
            {
              name: 'get_my_snapshot',
              description: 'Snapshot',
              inputSchema: { type: 'object', properties: {} },
              enabled: true,
              requireConfirm: false
            }
          ]
        }
      ],
      callTool: async () => 'Lichen OK'
    } as unknown as McpManager;

    const bridge = new OmniBridgeManager({
      loadSettings: async () => settings,
      loadMcpConfig: async () => ({
        servers: [
          {
            id: 'lichen-mcp',
            name: 'lichen-mcp',
            enabled: true,
            requireConfirm: false,
            transport: 'stdio',
            enabledTools: {},
            toolConfirmOverrides: {}
          }
        ]
      }),
      mcpManager: fakeMcp,
      getManagedEngineUrl: () => null
    });

    proxyServer = http.createServer();
    proxyServer.on('upgrade', (req, socket, head) => {
      bridge.handleUpgrade(req, socket, head, 'local');
    });
    await new Promise<void>((r) => proxyServer?.listen(0, '127.0.0.1', () => r()));
    const pPort = (proxyServer.address() as { port: number }).port;

    const events: Array<Record<string, unknown>> = [];
    const client = new WebSocket(`ws://127.0.0.1:${pPort}/ws/omni?mode=audio`);
    client.on('message', (d) => events.push(JSON.parse(String(d)) as Record<string, unknown>));
    await new Promise<void>((r) => client.once('open', () => r()));
    client.send(JSON.stringify({ type: 'session.init', payload: { input_mode: 'audio', use_tts: true } }));

    await new Promise((r) => setTimeout(r, 150));

    // Verify tool_call.done executed and returned tool_result to backend
    assert.ok(events.some((e) => e.type === 'response.output.delta' && e.kind === 'audio' && e.audio === 'AAAA'));
    assert.ok(events.some((e) => e.type === 'response.output.delta' && e.kind === 'text' && e.text === 'Checking Lichen.'));
    assert.ok(events.some((e) => e.type === 'response.done' && e.text === 'Checking Lichen.'));
    assert.ok(events.some((e) => e.type === 'marimo.tool_result' && e.tool_call_id === 'tc_42' && e.status === 'completed'));
    const sentResult = receivedBackend.find(
      (m) =>
        m.type === 'input.append' &&
        (m.input as Record<string, unknown>)?.type === 'tool_result' &&
        (m.input as Record<string, unknown>)?.tool_call_id === 'tc_42'
    );
    assert.ok(sentResult);

    client.close();
    await new Promise((r) => setTimeout(r, 80));
    client.terminate();
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections?.();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe('OmniBridgeManager llama-realtime dialect', () => {
  let backend: Awaited<ReturnType<typeof createMockLlamaBackend>> | null = null;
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

  async function setup(): Promise<{ bridge: OmniBridgeManager; port: number }> {
    backend = await createMockLlamaBackend();
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      runtimeMode: 'external-gateway',
      omniGatewayUrl: `ws://127.0.0.1:${backend.port}/v1/realtime`,
      omniGatewayDialect: 'llama-realtime',
      omniFcEnabled: true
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
    return { bridge, port };
  }

  it('translates a live voice session end to end', async () => {
    const { port } = await setup();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/omni?mode=audio`);
    const events: Array<Record<string, unknown>> = [];
    const done = new Promise<void>((resolve) => {
      client.on('message', (d) => {
        const msg = JSON.parse(String(d)) as Record<string, unknown>;
        events.push(msg);
        if (msg.type === 'response.done') resolve();
      });
    });
    await new Promise<void>((r) => client.once('open', () => r()));
    client.send(
      JSON.stringify({
        type: 'session.init',
        payload: { mode: 'full_duplex', input_mode: 'audio', use_tts: true }
      })
    );
    // Wait for the bridge to confirm the backend session before sending audio.
    await new Promise<void>((resolve) => {
      const check = () => (events.some((e) => e.type === 'session.created') ? resolve() : setTimeout(check, 10));
      check();
    });
    const created = events.find((e) => e.type === 'session.created');
    assert.equal(created?.marimo_fc_enabled, false);

    client.send(
      JSON.stringify({
        type: 'input.append',
        input: { input_id: 'u_000000', audio_base64: floatUnitBase64(0.5) }
      })
    );
    client.send(
      JSON.stringify({
        type: 'input.append',
        input: { input_id: 'u_000001', audio_base64: floatUnitBase64(0) }
      })
    );
    await done;
    client.send(JSON.stringify({ type: 'session.close', reason: 'test_done' }));
    client.terminate();

    const update = backend!.received.find((m) => m.type === 'session.update');
    const session = update?.session as { output_modalities?: string[] } | undefined;
    assert.deepEqual(session?.output_modalities, ['text', 'audio']);
    const appends = backend!.received.filter((m) => m.type === 'input_audio_buffer.append');
    assert.equal(appends.length, 2);
    const pcm = Buffer.from(String(appends[0]?.audio), 'base64');
    assert.equal(pcm.byteLength, 32_000);
    assert.equal(pcm.readInt16LE(0), 16384);
    const types = backend!.received.map((m) => m.type);
    assert.ok(types.indexOf('input_audio_buffer.commit') < types.indexOf('response.create'));
    assert.ok(types.indexOf('input_audio_buffer.commit') > types.lastIndexOf('input_audio_buffer.append'));

    const textDelta = events.find((e) => e.type === 'response.output.delta' && e.kind === 'text');
    assert.equal(textDelta?.text, 'Blue');
    const audioDelta = events.find((e) => e.type === 'response.output.delta' && e.kind === 'audio');
    assert.equal(audioDelta?.sample_rate, 24_000);
    const audioBytes = Buffer.from(String(audioDelta?.audio), 'base64');
    const audioFloats = new Float32Array(
      audioBytes.buffer,
      audioBytes.byteOffset,
      audioBytes.byteLength / 4
    );
    assert.equal(audioFloats[1], 0.5);
    const doneEvent = events.find((e) => e.type === 'response.done');
    assert.equal(doneEvent?.text, 'Blue');
  });

  it('rejects video sessions before connecting to the backend', async () => {
    const { port } = await setup();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/omni?mode=omni`);
    const errEvent = await new Promise<Record<string, unknown>>((resolve) => {
      client.on('message', (d) => {
        const msg = JSON.parse(String(d)) as Record<string, unknown>;
        if (msg.type === 'error') resolve(msg);
      });
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'session.init',
            payload: { mode: 'full_duplex', input_mode: 'omni', use_tts: true }
          })
        );
      });
    });
    client.terminate();
    assert.equal((errEvent.error as Record<string, unknown>)?.code, 'unsupported_modality');
    assert.equal(backend!.connections(), 0);
  });

  it('folds assistant history into instructions on text turns', async () => {
    const { bridge } = await setup();
    const reply = await bridge.runTextTurn(
      [
        { role: 'user', content: 'What color is the sky?' },
        { role: 'assistant', content: 'Blue.' },
        { role: 'user', content: 'Say it again.' }
      ],
      { systemPrompt: 'Be terse.' }
    );
    assert.equal(reply, 'Blue');
    const items = backend!.received.filter((m) => m.type === 'conversation.item.create');
    assert.equal(items.length, 1);
    const item = items[0]?.item as { role: string; content: Array<{ text: string }> };
    assert.equal(item.role, 'user');
    assert.equal(item.content[0]?.text, 'Say it again.');
    const update = backend!.received.find((m) => m.type === 'session.update');
    const instructions = (update?.session as { instructions?: string })?.instructions ?? '';
    assert.ok(instructions.includes('Assistant: Blue.'));
  });
});
