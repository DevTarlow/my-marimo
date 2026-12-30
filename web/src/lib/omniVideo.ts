// Clean on-demand camera / screen frame capture helper for MiniCPM-o 5.5 omni sessions.
// Frames are captured synchronously at the end of each 1-second audio unit so audio
// and vision stay lock-stepped with the model's TDM unit window (no drifting interval).

export type VisionSource = 'off' | 'camera' | 'screen';
export type CameraFacing = 'user' | 'environment';

const MAX_EDGE_PX = 640;
const JPEG_QUALITY = 0.78;

export class OmniVideoCapture {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private lastFrameB64: string | null = null;
  private source: VisionSource = 'off';
  private facing: CameraFacing = 'user';

  getMediaStream(): MediaStream | null {
    return this.stream;
  }

  getSource(): VisionSource {
    return this.source;
  }

  getFacing(): CameraFacing {
    return this.facing;
  }

  isMirror(): boolean {
    return this.source === 'camera' && this.facing === 'user';
  }

  async start(
    source: VisionSource,
    options: { facing?: CameraFacing; onEnded?: () => void } = {}
  ): Promise<MediaStream | null> {
    this.stop();
    if (source === 'off') return null;

    if (!navigator.mediaDevices) {
      throw new Error('Camera and screen capture require HTTPS (on LAN/phone) or localhost.');
    }

    const facing = options.facing ?? this.facing;
    this.facing = facing;
    this.source = source;

    let stream: MediaStream;
    try {
      if (source === 'screen') {
        if (!navigator.mediaDevices.getDisplayMedia) {
          throw new Error('Screen sharing is not supported in this browser.');
        }
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { max: 5 } },
          audio: false
        });
      } else {
        if (!navigator.mediaDevices.getUserMedia) {
          throw new Error('Camera access is not supported in this browser.');
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 640 },
            height: { ideal: 480 }
          },
          audio: false
        });
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new Error('Camera permission denied. Allow camera access in your browser site settings.');
      }
      throw new Error(err instanceof Error ? err.message : 'Could not open camera.');
    }

    this.stream = stream;
    if (options.onEnded) {
      for (const track of stream.getVideoTracks()) {
        track.addEventListener(
          'ended',
          () => {
            if (this.stream === stream) {
              options.onEnded?.();
            }
          },
          { once: true }
        );
      }
    }
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play().catch(() => {});

    // Wait briefly for the first decoded frame so the preview and first unit never send black.
    for (let i = 0; i < 40 && !video.videoWidth; i += 1) {
      await new Promise((r) => window.setTimeout(r, 75));
    }

    this.video = video;
    this.canvas = document.createElement('canvas');
    this.captureFrame();
    return stream;
  }

  /** Capture a JPEG frame right when the 1-second audio unit finishes. */
  captureFrame(): string | null {
    const v = this.video;
    const ended = this.stream?.getVideoTracks().every((t) => t.readyState === 'ended');
    if (!this.stream || !v || !this.canvas || ended || !v.videoWidth || !v.videoHeight) {
      return this.lastFrameB64;
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const scale = Math.min(1, MAX_EDGE_PX / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    this.canvas.width = w;
    this.canvas.height = h;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return this.lastFrameB64;
    ctx.save();
    if (this.isMirror()) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, 0, 0, w, h);
    ctx.restore();
    const dataUrl = this.canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    this.lastFrameB64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
    return this.lastFrameB64;
  }

  /** Capture a fresh higher-resolution JPEG snapshot without disturbing the 640px live stream cadence. */
  captureSnapshot(maxEdgePx = 1600, quality = 0.9): string | null {
    const v = this.video;
    const ended = this.stream?.getVideoTracks().every((t) => t.readyState === 'ended');
    if (!this.stream || !v || ended || !v.videoWidth || !v.videoHeight) {
      return this.lastFrameB64;
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const scale = Math.min(1, maxEdgePx / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    const snapCanvas = document.createElement('canvas');
    snapCanvas.width = w;
    snapCanvas.height = h;
    const ctx = snapCanvas.getContext('2d');
    if (!ctx) return this.lastFrameB64;
    ctx.save();
    if (this.isMirror()) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, 0, 0, w, h);
    ctx.restore();
    const dataUrl = snapCanvas.toDataURL('image/jpeg', quality);
    return dataUrl.replace(/^data:image\/jpeg;base64,/, '');
  }

  stop(): void {
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.canvas = null;
    this.lastFrameB64 = null;
    this.source = 'off';
  }
}
