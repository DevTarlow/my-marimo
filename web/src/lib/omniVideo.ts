// Clean camera / screen frame capture helper for MiniCPM-o 5.5 omni sessions.

export type VisionSource = 'off' | 'camera' | 'screen';
export type CameraFacing = 'user' | 'environment';

const MAX_EDGE_PX = 640;
const JPEG_QUALITY = 0.72;

export class OmniVideoCapture {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private latestFrameB64: string | null = null;
  private timer: number | null = null;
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

  getLatestFrameBase64(): string | null {
    return this.latestFrameB64;
  }

  async start(source: VisionSource, options: { facing?: CameraFacing; fps?: number } = {}): Promise<MediaStream | null> {
    this.stop();
    if (source === 'off') return null;

    if (!navigator.mediaDevices) {
      throw new Error('Camera and screen capture require HTTPS (on LAN/phone) or localhost.');
    }

    const facing = options.facing ?? this.facing;
    this.facing = facing;
    this.source = source;

    let stream: MediaStream;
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

    this.stream = stream;
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
    this.video = video;
    this.canvas = document.createElement('canvas');

    const fps = Math.max(0.5, Math.min(2, options.fps ?? 1));
    const capture = () => {
      if (!this.video || !this.canvas || this.video.videoWidth === 0) return;
      const vw = this.video.videoWidth;
      const vh = this.video.videoHeight;
      const scale = Math.min(1, MAX_EDGE_PX / Math.max(vw, vh));
      const w = Math.max(1, Math.round(vw * scale));
      const h = Math.max(1, Math.round(vh * scale));
      this.canvas.width = w;
      this.canvas.height = h;
      const ctx = this.canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(this.video, 0, 0, w, h);
      const dataUrl = this.canvas.toDataURL('image/jpeg', JPEG_QUALITY);
      this.latestFrameB64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
    };

    capture();
    this.timer = window.setInterval(capture, Math.round(1000 / fps));
    return stream;
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.canvas = null;
    this.latestFrameB64 = null;
    this.source = 'off';
  }
}
