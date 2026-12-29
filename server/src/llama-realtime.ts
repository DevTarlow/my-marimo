// llama.cpp realtime dialect support (e.g. LiquidAI LFM3-Omni-2B served by
// `llama serve`): an OpenAI-Realtime-style WebSocket API that is turn-based
// (input_audio_buffer.commit -> response.create) and speaks base64 PCM16,
// unlike the MiniCPM gateway dialect (continuous full-duplex, Float32 units)
// that the rest of My Marimo is built around. This module holds the pure
// translators between the two dialects plus a text-turn client; the bridge
// in omni-bridge.ts wires them into live sessions.
import WebSocket from 'ws';
import type { AppSettings } from './config.js';

export class LlamaRealtimeUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlamaRealtimeUnreachableError';
  }
}

export function isLlamaRealtimeDialect(
  settings: Pick<AppSettings, 'runtimeMode' | 'omniGatewayDialect'>
): boolean {
  return settings.runtimeMode === 'external-gateway' && settings.omniGatewayDialect === 'llama-realtime';
}

// ── Sample conversion ────────────────────────────────────────────────────────
// Marimo's browser pipeline is Float32 PCM end to end; llama.cpp realtime is
// PCM16. Conversions clamp like standard PCM encoders do.

export function float32ToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
  }
  return out;
}

export function pcm16ToFloat32(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = samples[i]! / 0x8000;
  }
  return out;
}

export function float32Base64ToPcm16Base64(audioBase64: string): string {
  const bytes = Buffer.from(audioBase64, 'base64');
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
  const pcm = float32ToPcm16(floats);
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}

export function pcm16Base64ToFloat32Base64(audioBase64: string): string {
  const bytes = Buffer.from(audioBase64, 'base64');
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const floats = pcm16ToFloat32(pcm);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64');
}

export function float32Base64Rms(audioBase64: string): number {
  const bytes = Buffer.from(audioBase64, 'base64');
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
  if (floats.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < floats.length; i += 1) {
    sum += floats[i]! * floats[i]!;
  }
  return Math.sqrt(sum / floats.length);
}

// ── Utterance gate ───────────────────────────────────────────────────────────
// The MiniCPM backend decides turn boundaries itself; llama.cpp realtime
// needs an explicit commit. Marimo sends fixed 1-second units, so the gate
// works per unit: leading silence is dropped, speech is forwarded, and the
// first silent unit after speech ends the utterance. While a response is
// being generated the microphone is dropped (half-duplex).

export interface UtteranceGateDecision {
  forward: boolean;
  commit: boolean;
}

export class RealtimeUtteranceGate {
  private heardSpeech = false;
  private unitsInUtterance = 0;
  private awaitingResponse = false;
  private readonly silenceRms: number;
  private readonly maxUnits: number;

  constructor(options: { silenceRms?: number; maxUnits?: number } = {}) {
    this.silenceRms = options.silenceRms ?? 0.02;
    this.maxUnits = options.maxUnits ?? 30;
  }

  pushUnit(rms: number): UtteranceGateDecision {
    if (this.awaitingResponse) {
      return { forward: false, commit: false };
    }
    if (rms >= this.silenceRms) {
      this.heardSpeech = true;
      this.unitsInUtterance += 1;
      if (this.unitsInUtterance >= this.maxUnits) {
        this.awaitingResponse = true;
        return { forward: true, commit: true };
      }
      return { forward: true, commit: false };
    }
    if (this.heardSpeech) {
      this.awaitingResponse = true;
      return { forward: true, commit: true };
    }
    return { forward: false, commit: false };
  }

  responseDone(): void {
    this.heardSpeech = false;
    this.unitsInUtterance = 0;
    this.awaitingResponse = false;
  }

  get busy(): boolean {
    return this.awaitingResponse;
  }
}

// ── Event builders ───────────────────────────────────────────────────────────

export function buildRealtimeSessionUpdate(options: {
  instructions: string;
  useTts: boolean;
  inputSampleRate?: number;
}): Record<string, unknown> {
  return {
    type: 'session.update',
    session: {
      instructions: options.instructions,
      output_modalities: options.useTts ? ['text', 'audio'] : ['text'],
      audio: { input: { format: { rate: options.inputSampleRate ?? 16_000 } } }
    }
  };
}

export function buildRealtimeTextItem(
  role: 'user' | 'assistant',
  text: string
): Record<string, unknown> {
  return {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role,
      content: [{ type: 'input_text', text }]
    }
  };
}

export function extractRealtimeResponseText(event: Record<string, unknown>): string {
  const response = event.response as Record<string, unknown> | undefined;
  const output = Array.isArray(response?.output) ? response.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const content = (item as Record<string, unknown>)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (p.type === 'output_text' && typeof p.text === 'string') {
        parts.push(p.text);
      }
    }
  }
  return parts.join('');
}

// ── Server event translation ─────────────────────────────────────────────────
// Translates llama.cpp realtime server events into the Marimo backend events
// the bridge already handles (session.created / response.output.delta /
// response.done / error). Session bookkeeping events are swallowed.

export class LlamaRealtimeEventTranslator {
  private outputSampleRate = 24_000;
  backendSessionId = '';

  get sampleRate(): number {
    return this.outputSampleRate;
  }

  translate(event: Record<string, unknown>): Array<Record<string, unknown>> {
    const type = typeof event.type === 'string' ? event.type : '';
    switch (type) {
      case 'session.created': {
        const session = (event.session as Record<string, unknown> | undefined) ?? {};
        if (typeof session.id === 'string') {
          this.backendSessionId = session.id;
        }
        const audio = session.audio as Record<string, unknown> | undefined;
        const output = audio?.output as Record<string, unknown> | undefined;
        const format = output?.format as Record<string, unknown> | undefined;
        if (typeof format?.rate === 'number') {
          this.outputSampleRate = format.rate;
        }
        return [{ type: 'session.created', session_id: this.backendSessionId }];
      }
      case 'response.output_text.delta': {
        const text = typeof event.delta === 'string' ? event.delta : '';
        if (!text) return [];
        return [
          {
            type: 'response.output.delta',
            response_id: event.response_id,
            kind: 'text',
            text,
            delta: { kind: 'text', text }
          }
        ];
      }
      case 'response.output_audio.delta': {
        const audio = typeof event.delta === 'string' ? event.delta : '';
        if (!audio) return [];
        const converted = pcm16Base64ToFloat32Base64(audio);
        return [
          {
            type: 'response.output.delta',
            response_id: event.response_id,
            kind: 'audio',
            audio: converted,
            sample_rate: this.outputSampleRate,
            delta: { kind: 'audio', audio: converted, sample_rate: this.outputSampleRate }
          }
        ];
      }
      case 'response.done': {
        return [
          {
            type: 'response.done',
            response_id: (event.response as Record<string, unknown> | undefined)?.id,
            text: extractRealtimeResponseText(event)
          }
        ];
      }
      case 'error': {
        const errObj = (event.error as Record<string, unknown> | undefined) ?? {};
        return [
          {
            type: 'error',
            error: {
              code: typeof errObj.code === 'string' ? errObj.code : 'backend_error',
              message:
                typeof errObj.message === 'string' ? errObj.message : 'Omni backend error.',
              type: 'server_error'
            }
          }
        ];
      }
      default:
        // session.updated, conversation.*, response.created, *.added/*.done
        // bookkeeping and output_audio_transcript deltas (the interleaved
        // output_text deltas already carry the same words) need no action.
        return [];
    }
  }
}

// ── Text turns ───────────────────────────────────────────────────────────────

export interface RealtimeTextTurnPlan {
  instructions: string;
  /** User message texts to send as conversation items, in order. */
  items: string[];
}

/**
 * llama.cpp's realtime endpoint rejects assistant-role conversation items
 * ("only user messages and function call outputs are supported", verified
 * against the real server), so a history containing assistant turns is
 * folded into the instructions and only the trailing user turn is sent as
 * an item. User-only histories are sent as items verbatim.
 */
export function buildTextTurnPlan(
  systemPrompt: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
): RealtimeTextTurnPlan {
  if (!messages.some((m) => m.role === 'assistant')) {
    return {
      instructions: systemPrompt,
      items: messages.filter((m) => m.role === 'user').map((m) => m.content)
    };
  }

  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  const history = lastUserIndex >= 0 ? messages.slice(0, lastUserIndex) : messages;
  const trailing = lastUserIndex >= 0 ? messages.slice(lastUserIndex) : [];
  const transcript = history
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
    .join('\n');
  return {
    instructions: transcript
      ? `${systemPrompt}\n\nConversation so far:\n${transcript}`
      : systemPrompt,
    items: trailing.filter((m) => m.role === 'user').map((m) => m.content)
  };
}

export async function runLlamaRealtimeTextTurn(options: {
  wsUrl: string;
  headers?: Record<string, string>;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemPrompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const plan = buildTextTurnPlan(options.systemPrompt, options.messages);
  if (plan.items.length === 0) {
    throw new Error('A llama-realtime text turn needs at least one user message.');
  }
  const ws = new WebSocket(options.wsUrl, { headers: options.headers });

  try {
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let initialized = false;
      let fullText = '';

      const finish = (err: Error | null, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(value ?? fullText);
      };
      const onAbort = () => finish(new Error('Request aborted.'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        finish(new Error(`Omni text turn timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);

      ws.on('message', (data) => {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof event.type === 'string' ? event.type : '';
        if (type === 'session.created' && !initialized) {
          initialized = true;
          ws.send(
            JSON.stringify(
              buildRealtimeSessionUpdate({ instructions: plan.instructions, useTts: false })
            )
          );
          for (const item of plan.items) {
            ws.send(JSON.stringify(buildRealtimeTextItem('user', item)));
          }
          ws.send(JSON.stringify({ type: 'response.create' }));
          return;
        }
        if (type === 'response.output_text.delta') {
          const chunk = typeof event.delta === 'string' ? event.delta : '';
          if (chunk) {
            fullText += chunk;
            options.onDelta?.(chunk);
          }
          return;
        }
        if (type === 'response.done') {
          const doneText = extractRealtimeResponseText(event);
          finish(null, (doneText || fullText).trim());
          return;
        }
        if (type === 'error') {
          const errObj = (event.error as Record<string, unknown> | undefined) ?? {};
          finish(
            new Error(
              typeof errObj.message === 'string' ? errObj.message : 'Omni backend error.'
            )
          );
        }
      });

      ws.on('error', () => {
        finish(
          new LlamaRealtimeUnreachableError(
            `Could not connect to the omni backend at ${options.wsUrl}.`
          )
        );
      });

      ws.on('close', () => {
        if (!settled) {
          if (fullText.trim()) finish(null, fullText.trim());
          else {
            finish(
              new LlamaRealtimeUnreachableError(
                `Omni backend closed unexpectedly (${options.wsUrl}).`
              )
            );
          }
        }
      });
    });
  } finally {
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
  }
}
