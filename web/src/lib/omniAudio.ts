// Clean Web Audio engine for MiniCPM-o 5.5 full-duplex:
// - Mic captures exact 1-second (16,000-sample) mono Float32 PCM units at 16 kHz.
// - Speaker uses a 200 ms jitter buffer, resamples to AudioContext.sampleRate,
//   and never drops queued speech on turn boundaries (`listen`).

const TARGET_SAMPLE_RATE = 16_000;
const UNIT_DURATION_MS = 1000;
const UNIT_SAMPLES = Math.round((TARGET_SAMPLE_RATE * UNIT_DURATION_MS) / 1000);
const DEFAULT_PLAYBACK_DELAY_MS = 200;

function float32ToBase64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToFloat32(b64: string): Float32Array {
  const clean = b64.includes(',') ? b64.split(',')[1] ?? '' : b64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 3.5);
}

export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const lo = Math.floor(srcPos);
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = srcPos - lo;
    out[i] = input[lo]! * (1 - frac) + input[hi]! * frac;
  }
  return out;
}

export class OmniAudioCapture {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private sink: GainNode | null = null;
  private pending: Float32Array = new Float32Array(0);
  private muted = false;
  private running = false;

  constructor(
    private readonly callbacks: {
      /** Called once per completed 1-second 16 kHz mono Float32 PCM unit. */
      onUnit: (audioBase64: string) => void;
      onLevel?: (rms: number) => void;
    }
  ) {}

  setMuted(nextMuted: boolean): void {
    this.muted = nextMuted;
    if (this.muted) {
      this.callbacks.onLevel?.(0);
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access requires HTTPS (on LAN/phone) or localhost.');
    }

    // Keep echoCancellation on so assistant TTS does not loop back,
    // but disable noiseSuppression/autoGainControl which can suppress real speech.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false
      },
      video: false
    });

    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) throw new Error('Web Audio API is unavailable in this browser.');

    const ctx = new Ctx();
    this.ctx = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const source = ctx.createMediaStreamSource(this.stream);
    this.source = source;

    const processor = ctx.createScriptProcessor(4096, 1, 1);
    this.processor = processor;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    this.sink = sink;

    this.pending = new Float32Array(0);
    this.running = true;

    processor.onaudioprocess = (event) => {
      if (!this.running || !this.ctx) return;
      const raw = event.inputBuffer.getChannelData(0);
      const level = this.muted ? 0 : computeRms(raw);
      this.callbacks.onLevel?.(level);

      const frame = this.muted ? new Float32Array(raw.length) : raw;
      const merged = new Float32Array(this.pending.length + frame.length);
      merged.set(this.pending, 0);
      merged.set(frame, this.pending.length);
      this.pending = merged;

      const sourceRate = this.ctx.sampleRate;
      const sourceSamplesPerUnit = Math.round(sourceRate * (UNIT_DURATION_MS / 1000));
      while (this.pending.length >= sourceSamplesPerUnit) {
        const oneSecond = this.pending.subarray(0, sourceSamplesPerUnit);
        this.pending = this.pending.slice(sourceSamplesPerUnit);
        const resampled = resampleLinear(oneSecond, sourceRate, TARGET_SAMPLE_RATE);
        const exact =
          resampled.length === UNIT_SAMPLES
            ? resampled
            : resampleLinear(resampled, resampled.length, UNIT_SAMPLES);
        this.callbacks.onUnit(float32ToBase64(exact));
      }
    };

    source.connect(processor);
    processor.connect(sink);
    sink.connect(ctx.destination);
  }

  stop(): void {
    this.running = false;
    this.pending = new Float32Array(0);
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    this.source?.disconnect();
    this.sink?.disconnect();
    this.source = null;
    this.sink = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.callbacks.onLevel?.(0);
  }
}

export class OmniAudioPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private volume = 1;
  private nextStartTime = 0;
  private playing = false;
  private activeSources = new Set<AudioBufferSourceNode>();
  private pendingChunks: Array<{ samples: Float32Array; rms: number }> = [];
  private delayTimer: number | null = null;
  private decayTimer: number | null = null;
  private playbackDelayMs: number;

  constructor(
    private readonly onLevel?: (rms: number) => void,
    initialVolume = 1,
    playbackDelayMs = DEFAULT_PLAYBACK_DELAY_MS
  ) {
    this.volume = Math.max(0, Math.min(1, initialVolume));
    this.playbackDelayMs = playbackDelayMs;
  }

  setVolume(vol01: number): void {
    this.volume = Math.max(0, Math.min(1, vol01));
    if (this.gainNode) {
      this.gainNode.gain.value = this.volume;
    }
  }

  /**
   * Call synchronously inside a click/tap handler so iOS Safari and mobile
   * Chrome unlock audio playback before the WebSocket emits its first chunk.
   */
  prime(): void {
    const ctx = this.ensureContext();
    try {
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.gainNode ?? ctx.destination);
      src.start(0);
    } catch {
      // ignore autoplay restriction quirks
    }
  }

  private ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  enqueueBase64Pcm(audioBase64: string, inputSampleRate = 24_000): void {
    if (!audioBase64) return;
    let raw: Float32Array;
    try {
      raw = base64ToFloat32(audioBase64);
    } catch {
      return;
    }
    if (raw.length === 0) return;

    const ctx = this.ensureContext();
    const resampled = resampleLinear(raw, inputSampleRate, ctx.sampleRate);
    const rms = computeRms(raw);

    if (this.playing) {
      this.scheduleChunk(resampled, rms);
      return;
    }

    this.pendingChunks.push({ samples: resampled, rms });
    if (!this.delayTimer) {
      if (this.playbackDelayMs <= 0) {
        this.startScheduledPlayback();
      } else {
        this.delayTimer = window.setTimeout(() => {
          this.delayTimer = null;
          if (this.pendingChunks.length > 0) {
            this.startScheduledPlayback();
          }
        }, this.playbackDelayMs);
      }
    }
  }

  /**
   * Called on turn boundaries (`listen` / `response.done`).
   * Flushes any delayed pre-buffer so short replies still play completely,
   * and NEVER discards already-scheduled audio still draining to the speaker.
   */
  endTurn(): void {
    if (!this.playing && this.pendingChunks.length > 0) {
      if (this.delayTimer !== null) {
        window.clearTimeout(this.delayTimer);
        this.delayTimer = null;
      }
      this.startScheduledPlayback();
    }
  }

  private startScheduledPlayback(): void {
    if (this.playing) return;
    const ctx = this.ensureContext();
    this.playing = true;
    if (this.nextStartTime < ctx.currentTime) {
      this.nextStartTime = ctx.currentTime + 0.015;
    }
    const queue = this.pendingChunks;
    this.pendingChunks = [];
    for (const chunk of queue) {
      this.scheduleChunk(chunk.samples, chunk.rms);
    }
  }

  private scheduleChunk(samples: Float32Array, rms: number): void {
    const ctx = this.ensureContext();
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.getChannelData(0).set(samples);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gainNode ?? ctx.destination);

    const now = ctx.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now;
    }
    src.start(this.nextStartTime);
    this.nextStartTime += buffer.duration;
    this.activeSources.add(src);
    this.onLevel?.(rms);

    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0) {
        if (this.decayTimer !== null) window.clearTimeout(this.decayTimer);
        this.decayTimer = window.setTimeout(() => {
          if (this.activeSources.size === 0 && this.pendingChunks.length === 0) {
            this.playing = false;
            this.onLevel?.(0);
          }
        }, 160);
      }
    };
  }

  /** Hard barge-in / stop: immediately discards queued audio. */
  flush(): void {
    if (this.delayTimer !== null) {
      window.clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeSources.clear();
    this.pendingChunks = [];
    this.playing = false;
    this.nextStartTime = this.ctx ? this.ctx.currentTime : 0;
    this.onLevel?.(0);
  }

  destroy(): void {
    this.flush();
    if (this.decayTimer !== null) {
      window.clearTimeout(this.decayTimer);
      this.decayTimer = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gainNode = null;
    }
  }
}
