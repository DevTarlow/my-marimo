// Clean Web Audio engine for full-duplex 16 kHz Float32 PCM capture & gapless playback.

const TARGET_SAMPLE_RATE = 16_000;
const CHUNK_DURATION_MS = 250; // Emit 4 chunks/sec (smooth for duplex TDM + low overhead)
const CHUNK_SAMPLES = Math.round((TARGET_SAMPLE_RATE * CHUNK_DURATION_MS) / 1000);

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
  const binary = atob(b64);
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

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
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
  private buffer: number[] = [];
  private muted = false;

  constructor(
    private readonly callbacks: {
      onChunk: (audioBase64: string) => void;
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
    if (this.stream) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Microphone access requires HTTPS (on LAN/phone) or localhost.'
      );
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });
    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const source = ctx.createMediaStreamSource(this.stream);
    this.source = source;

    // ScriptProcessorNode provides broad compatibility including mobile Safari & Firefox.
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    this.processor = processor;
    const sink = ctx.createGain();
    sink.gain.value = 0;

    processor.onaudioprocess = (event) => {
      const raw = event.inputBuffer.getChannelData(0);
      const resampled = resampleLinear(raw, ctx.sampleRate, TARGET_SAMPLE_RATE);
      const level = this.muted ? 0 : computeRms(resampled);
      this.callbacks.onLevel?.(level);

      for (let i = 0; i < resampled.length; i += 1) {
        this.buffer.push(this.muted ? 0 : resampled[i]!);
      }
      while (this.buffer.length >= CHUNK_SAMPLES) {
        const slice = new Float32Array(this.buffer.splice(0, CHUNK_SAMPLES));
        this.callbacks.onChunk(float32ToBase64(slice));
      }
    };

    source.connect(processor);
    processor.connect(sink);
    sink.connect(ctx.destination);
  }

  stop(): void {
    this.buffer = [];
    this.processor?.disconnect();
    this.source?.disconnect();
    this.processor = null;
    this.source = null;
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
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private sampleRate = 24_000;
  private decayTimer: number | null = null;

  constructor(private readonly onLevel?: (rms: number) => void) {}

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  enqueueBase64Pcm(audioBase64: string, sampleRate = 24_000): void {
    if (!audioBase64) return;
    this.sampleRate = sampleRate;
    let samples: Float32Array;
    try {
      samples = base64ToFloat32(audioBase64);
    } catch {
      return;
    }
    if (samples.length === 0) return;

    const ctx = this.ensureContext();
    const buffer = ctx.createBuffer(1, samples.length, this.sampleRate);
    buffer.getChannelData(0).set(samples);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStartTime);
    src.start(startAt);
    this.nextStartTime = startAt + buffer.duration;
    this.activeSources.add(src);
    this.onLevel?.(computeRms(samples));

    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0) {
        if (this.decayTimer) window.clearTimeout(this.decayTimer);
        this.decayTimer = window.setTimeout(() => {
          if (this.activeSources.size === 0) this.onLevel?.(0);
        }, 120);
      }
    };
  }

  flush(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
    }
    this.activeSources.clear();
    if (this.ctx) {
      this.nextStartTime = this.ctx.currentTime;
    } else {
      this.nextStartTime = 0;
    }
    this.onLevel?.(0);
  }

  destroy(): void {
    this.flush();
    if (this.decayTimer) window.clearTimeout(this.decayTimer);
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
