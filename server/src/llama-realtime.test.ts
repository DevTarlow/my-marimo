import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import {
  LlamaRealtimeEventTranslator,
  RealtimeUtteranceGate,
  buildRealtimeSessionUpdate,
  buildTextTurnPlan,
  extractRealtimeResponseText,
  float32Base64ToPcm16Base64,
  float32ToPcm16,
  isLlamaRealtimeDialect,
  pcm16Base64ToFloat32Base64,
  pcm16ToFloat32,
  runLlamaRealtimeTextTurn
} from './llama-realtime.js';
import { DEFAULT_SETTINGS } from './config.js';

function f32Base64(samples: number[]): string {
  return Buffer.from(new Float32Array(samples).buffer).toString('base64');
}

describe('llama-realtime dialect gate', () => {
  it('only applies to gateway mode with the dialect selected', () => {
    assert.equal(isLlamaRealtimeDialect(DEFAULT_SETTINGS), false);
    assert.equal(
      isLlamaRealtimeDialect({ ...DEFAULT_SETTINGS, omniGatewayDialect: 'llama-realtime' }),
      true
    );
    assert.equal(
      isLlamaRealtimeDialect({
        ...DEFAULT_SETTINGS,
        runtimeMode: 'managed',
        omniGatewayDialect: 'llama-realtime'
      }),
      false
    );
  });
});

describe('sample conversion', () => {
  it('converts Float32 to PCM16 with clamping and back', () => {
    const pcm = float32ToPcm16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
    assert.deepEqual(Array.from(pcm), [0, 16384, -16384, 32767, -32768, 32767, -32768]);
    const back = pcm16ToFloat32(new Int16Array([0, 16384, -32768]));
    assert.equal(back[0], 0);
    assert.equal(back[1], 0.5);
    assert.equal(back[2], -1);
  });

  it('round-trips base64 audio between the two encodings', () => {
    const original = f32Base64([0, 0.25, -0.25, 0.75]);
    const pcmB64 = float32Base64ToPcm16Base64(original);
    const pcmBuf = Buffer.from(pcmB64, 'base64');
    const pcm = new Int16Array(pcmBuf.buffer, pcmBuf.byteOffset, pcmBuf.byteLength / 2);
    assert.deepEqual(Array.from(pcm), [0, 8192, -8192, 24575]);
    const restoredBuf = Buffer.from(pcm16Base64ToFloat32Base64(pcmB64), 'base64');
    const restored = new Float32Array(
      restoredBuf.buffer,
      restoredBuf.byteOffset,
      restoredBuf.byteLength / 4
    );
    assert.equal(restored[1], 0.25);
    assert.equal(restored[2], -0.25);
  });
});

describe('RealtimeUtteranceGate', () => {
  it('drops leading silence, forwards speech, and commits on the first silent unit', () => {
    const gate = new RealtimeUtteranceGate({ silenceRms: 0.02 });
    assert.deepEqual(gate.pushUnit(0.001), { forward: false, commit: false });
    assert.deepEqual(gate.pushUnit(0.4), { forward: true, commit: false });
    assert.deepEqual(gate.pushUnit(0.3), { forward: true, commit: false });
    assert.deepEqual(gate.pushUnit(0.001), { forward: true, commit: true });
  });

  it('drops the microphone while a response is in flight, then resets', () => {
    const gate = new RealtimeUtteranceGate({ silenceRms: 0.02 });
    gate.pushUnit(0.4);
    gate.pushUnit(0.001);
    assert.equal(gate.busy, true);
    assert.deepEqual(gate.pushUnit(0.5), { forward: false, commit: false });
    gate.responseDone();
    assert.equal(gate.busy, false);
    assert.deepEqual(gate.pushUnit(0.5), { forward: true, commit: false });
  });

  it('commits an over-long utterance at the unit cap', () => {
    const gate = new RealtimeUtteranceGate({ silenceRms: 0.02, maxUnits: 3 });
    assert.deepEqual(gate.pushUnit(0.4), { forward: true, commit: false });
    assert.deepEqual(gate.pushUnit(0.4), { forward: true, commit: false });
    assert.deepEqual(gate.pushUnit(0.4), { forward: true, commit: true });
  });
});

describe('realtime event translation', () => {
  it('builds a session.update with modalities from the TTS setting', () => {
    const withTts = buildRealtimeSessionUpdate({ instructions: 'Be kind.', useTts: true });
    assert.equal(withTts.type, 'session.update');
    const session = withTts.session as { output_modalities: string[] };
    assert.deepEqual(session.output_modalities, ['text', 'audio']);
    const textOnly = buildRealtimeSessionUpdate({ instructions: 'Be kind.', useTts: false });
    assert.deepEqual(
      (textOnly.session as { output_modalities: string[] }).output_modalities,
      ['text']
    );
  });

  it('learns the output sample rate and session id from session.created', () => {
    const translator = new LlamaRealtimeEventTranslator();
    const out = translator.translate({
      type: 'session.created',
      session: { id: 'sess_1', audio: { output: { format: { rate: 24000 } } } }
    });
    assert.deepEqual(out, [{ type: 'session.created', session_id: 'sess_1' }]);
    assert.equal(translator.sampleRate, 24000);
  });

  it('translates text and audio deltas into Marimo delta events', () => {
    const translator = new LlamaRealtimeEventTranslator();
    const text = translator.translate({
      type: 'response.output_text.delta',
      response_id: 'r1',
      delta: 'Blue'
    });
    assert.equal(text[0]?.type, 'response.output.delta');
    assert.equal(text[0]?.kind, 'text');
    assert.equal(text[0]?.text, 'Blue');

    const pcmB64 = Buffer.from(new Int16Array([0, 16384]).buffer).toString('base64');
    const audio = translator.translate({
      type: 'response.output_audio.delta',
      response_id: 'r1',
      delta: pcmB64
    });
    assert.equal(audio[0]?.kind, 'audio');
    assert.equal(audio[0]?.sample_rate, 24000);
    const audioBuf = Buffer.from(String(audio[0]?.audio), 'base64');
    const floats = new Float32Array(audioBuf.buffer, audioBuf.byteOffset, audioBuf.byteLength / 4);
    assert.equal(floats[1], 0.5);
  });

  it('extracts response text from response.done output parts', () => {
    const done = {
      type: 'response.done',
      response: {
        id: 'r1',
        output: [
          { content: [{ type: 'output_text', text: 'Blue' }, { type: 'output_audio', transcript: '' }] }
        ]
      }
    };
    assert.equal(extractRealtimeResponseText(done), 'Blue');
    const translator = new LlamaRealtimeEventTranslator();
    const out = translator.translate(done);
    assert.deepEqual(out, [{ type: 'response.done', response_id: 'r1', text: 'Blue' }]);
  });

  it('swallows bookkeeping events and maps errors', () => {
    const translator = new LlamaRealtimeEventTranslator();
    assert.deepEqual(translator.translate({ type: 'session.updated', session: {} }), []);
    assert.deepEqual(translator.translate({ type: 'response.created', response: {} }), []);
    const err = translator.translate({ type: 'error', error: { message: 'boom' } });
    assert.equal(err[0]?.type, 'error');
    assert.equal((err[0]?.error as { message: string }).message, 'boom');
  });
});

describe('buildTextTurnPlan', () => {
  it('sends user-only histories as items with the plain system prompt', () => {
    const plan = buildTextTurnPlan('Be terse.', [
      { role: 'user', content: 'one' },
      { role: 'user', content: 'two' }
    ]);
    assert.equal(plan.instructions, 'Be terse.');
    assert.deepEqual(plan.items, ['one', 'two']);
  });

  it('folds assistant history into instructions and sends only the trailing user turn', () => {
    const plan = buildTextTurnPlan('Be terse.', [
      { role: 'user', content: 'What color is the sky?' },
      { role: 'assistant', content: 'Blue.' },
      { role: 'user', content: 'And grass?' }
    ]);
    assert.deepEqual(plan.items, ['And grass?']);
    assert.ok(plan.instructions.includes('Conversation so far:'));
    assert.ok(plan.instructions.includes('User: What color is the sky?'));
    assert.ok(plan.instructions.includes('Assistant: Blue.'));
  });

  it('returns no items when the history has no user message', () => {
    const plan = buildTextTurnPlan('Be terse.', [{ role: 'assistant', content: 'Hi.' }]);
    assert.deepEqual(plan.items, []);
  });
});

describe('runLlamaRealtimeTextTurn', () => {
  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;

  afterEach(async () => {
    if (wss) {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss?.close(() => r()));
      wss = null;
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server?.close(() => r()));
      server = null;
    }
  });

  it('runs a text turn against a mock llama.cpp realtime server', async () => {
    const received: Array<Record<string, unknown>> = [];
    server = http.createServer();
    wss = new WebSocketServer({ server, path: '/v1/realtime' });
    wss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'session.created',
          session: { id: 'sess_mock', audio: { output: { format: { rate: 24000 } } } }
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
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const deltas: string[] = [];
    const reply = await runLlamaRealtimeTextTurn({
      wsUrl: `ws://127.0.0.1:${port}/v1/realtime`,
      messages: [{ role: 'user', content: 'What color is the sky?' }],
      systemPrompt: 'Answer in one word.',
      onDelta: (d) => deltas.push(d)
    });
    assert.equal(reply, 'Blue');
    assert.deepEqual(deltas, ['Blue']);
    const update = received.find((m) => m.type === 'session.update');
    assert.equal(
      (update?.session as { instructions: string }).instructions,
      'Answer in one word.'
    );
    const item = received.find((m) => m.type === 'conversation.item.create');
    const content = (item?.item as { content: Array<{ text: string }> }).content;
    assert.equal(content[0]?.text, 'What color is the sky?');
  });
});
