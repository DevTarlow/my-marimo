import React, { useEffect, useRef } from 'react';
import { MicOff } from 'lucide-react';

export type MarimoOrbState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'muted'
  | 'speaking'
  | 'thinking'
  | 'sleepy';

interface MarimoOrbProps {
  state: MarimoOrbState;
  inputLevel?: number;
  outputLevel?: number;
  hasDue?: boolean;
  size?: number;
  onClick?: () => void;
  ariaLabel?: string;
}

interface WaterPalette {
  backTop: string;
  backBottom: string;
  frontTop: string;
  frontBottom: string;
  crest: string;
  synth: string;
  caustic: string;
  bubble: string;
}

interface BubbleParticle {
  /** Normalized horizontal position within the sphere (0.16..0.84). */
  x: number;
  /** Normalized vertical progress inside the water (0 = bottom, 1 = surface). */
  progress: number;
  /** Radius in CSS px at base 216px orb size. */
  radius: number;
  /** Base upward speed in progress/sec. */
  speed: number;
  /** Horizontal wobble phase. */
  phase: number;
  /** Wobble amplitude in normalized width. */
  wobble: number;
}

const DEFAULT_PALETTE: WaterPalette = {
  backTop: 'rgba(116, 174, 152, 0.34)',
  backBottom: 'rgba(54, 112, 92, 0.44)',
  frontTop: 'rgba(148, 204, 186, 0.30)',
  frontBottom: 'rgba(56, 118, 96, 0.42)',
  crest: 'rgba(255, 255, 255, 0.84)',
  synth: 'rgba(82, 168, 134, 0.72)',
  caustic: 'rgba(232, 255, 244, 0.46)',
  bubble: 'rgba(255, 255, 255, 0.72)'
};

function createBubbles(): BubbleParticle[] {
  return [
    { x: 0.28, progress: 0.15, radius: 1.9, speed: 0.13, phase: 0.4, wobble: 0.015 },
    { x: 0.38, progress: 0.62, radius: 1.5, speed: 0.16, phase: 1.9, wobble: 0.012 },
    { x: 0.49, progress: 0.35, radius: 2.1, speed: 0.11, phase: 3.1, wobble: 0.016 },
    { x: 0.60, progress: 0.78, radius: 1.4, speed: 0.17, phase: 4.5, wobble: 0.013 },
    { x: 0.70, progress: 0.24, radius: 1.8, speed: 0.14, phase: 5.4, wobble: 0.014 },
    { x: 0.34, progress: 0.88, radius: 1.2, speed: 0.18, phase: 2.6, wobble: 0.011 },
    { x: 0.65, progress: 0.50, radius: 1.6, speed: 0.135, phase: 0.9, wobble: 0.014 }
  ];
}

function readWaterPalette(el: HTMLElement | null): WaterPalette {
  if (!el) return DEFAULT_PALETTE;
  const cs = getComputedStyle(el);
  const pick = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    backTop: pick('--water-back-top', DEFAULT_PALETTE.backTop),
    backBottom: pick('--water-back-bottom', DEFAULT_PALETTE.backBottom),
    frontTop: pick('--water-front-top', DEFAULT_PALETTE.frontTop),
    frontBottom: pick('--water-front-bottom', DEFAULT_PALETTE.frontBottom),
    crest: pick('--water-crest', DEFAULT_PALETTE.crest),
    synth: pick('--water-synth', DEFAULT_PALETTE.synth),
    caustic: pick('--water-caustic', DEFAULT_PALETTE.caustic),
    bubble: pick('--water-bubble', DEFAULT_PALETTE.bubble)
  };
}

/**
 * Evaluates the water surface Y coordinate (in px) at normalized x u in [0, 1].
 * Combines gentle terrarium slosh with multi-harmonic synthesizer waves when active.
 */
function sampleWaveY(
  u: number,
  size: number,
  baseY: number,
  t: number,
  sloshTilt: number,
  swellAmp: number,
  synthEnergy: number,
  phaseOffset: number,
  isBack: boolean
): number {
  // Smooth edge taper so synthesizer ripples meet the curved glass naturally
  const windowEnv = Math.pow(Math.sin(Math.PI * u), 0.7);
  const centered = u - 0.5;

  // Gentle pendulum slosh across the glass ball
  const slosh = centered * sloshTilt * size * (isBack ? -0.82 : 1);

  // Slow organic water swell
  const swell =
    Math.sin(u * Math.PI * 2.1 + t * (isBack ? -1.15 : 1.35) + phaseOffset) * swellAmp * size +
    Math.sin(u * Math.PI * 3.4 - t * 0.9 + phaseOffset * 1.4) * swellAmp * 0.35 * size;

  // Audio-reactive synthesizer harmonics (active during speaking / listening / thinking)
  const synthScale = synthEnergy * size * (isBack ? 0.042 : 0.068) * windowEnv;
  const synth =
    synthScale > 0.05
      ? (Math.sin(u * Math.PI * 4.0 + t * 5.8 + phaseOffset) * 0.48 +
          Math.sin(u * Math.PI * 7.0 - t * 8.4 + phaseOffset * 1.7) * 0.32 +
          Math.sin(u * Math.PI * 11.0 + t * 11.2 - phaseOffset) * 0.2) *
        synthScale
      : 0;

  return baseY + slosh + swell + synth;
}

export const MarimoOrb: React.FC<MarimoOrbProps> = ({
  state,
  inputLevel = 0,
  outputLevel = 0,
  hasDue = false,
  size = 210,
  onClick,
  ariaLabel
}) => {
  const amp = state === 'speaking' ? outputLevel : state === 'listening' ? inputLevel : 0;
  const clamped = Math.max(0, Math.min(1, amp));

  const vesselRef = useRef<HTMLSpanElement | null>(null);
  const backCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const frontCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const logoRef = useRef<HTMLImageElement | null>(null);

  const livePropsRef = useRef({ state, amp: clamped, size });
  livePropsRef.current = { state, amp: clamped, size };

  useEffect(() => {
    const vessel = vesselRef.current;
    const backCanvas = backCanvasRef.current;
    const frontCanvas = frontCanvasRef.current;
    if (!vessel || !backCanvas || !frontCanvas) return;

    const backCtx = backCanvas.getContext('2d');
    const frontCtx = frontCanvas.getContext('2d');
    if (!backCtx || !frontCtx) return;

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = reducedMotionQuery.matches;
    let palette = readWaterPalette(vessel);
    const bubbles = createBubbles();

    let rafId = 0;
    let lastTs = 0;
    let lastDrawTs = 0;
    let simTime = 0;
    let smoothAmp = 0;
    let smoothSynth = 0;
    let smoothFill = 0.65;
    let paletteVersion = 0;
    let cachedGradKey = '';
    let cachedBackGrad: CanvasGradient | null = null;
    let cachedFrontGrad: CanvasGradient | null = null;
    let sleepyRenderedKey = '';

    const syncCanvasSize = (pxSize: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const target = Math.max(64, Math.round(pxSize * dpr));
      if (backCanvas.width !== target || backCanvas.height !== target) {
        backCanvas.width = target;
        backCanvas.height = target;
        frontCanvas.width = target;
        frontCanvas.height = target;
      }
      return dpr;
    };

    const drawFrame = (dt: number, staticFrame: boolean) => {
      const { state: orbState, amp: targetAmp, size: orbSize } = livePropsRef.current;
      const dpr = syncCanvasSize(orbSize);

      // State-specific water choreography targets
      let targetFill = 0.65; // 0 = top, 1 = bottom (0.65 => bottom ~35% filled)
      let targetSynth = 0;
      let sloshSpeed = 1.05;
      let sloshMag = 0.042;
      let swellMag = 0.015;
      let bubbleBoost = 1;

      if (orbState === 'speaking') {
        targetFill = 0.625;
        // Keep a lively organic cadence even between PCM chunk level updates
        const cadence = 0.24 + 0.16 * Math.sin(simTime * 7.2) * Math.sin(simTime * 3.1);
        targetSynth = Math.min(1, Math.max(cadence, targetAmp * 1.18));
        sloshSpeed = 1.95;
        sloshMag = 0.075 + smoothAmp * 0.05;
        swellMag = 0.022 + smoothAmp * 0.014;
        bubbleBoost = 2.4 + smoothAmp * 1.8;
      } else if (orbState === 'listening') {
        targetFill = 0.638;
        targetSynth = Math.min(1, 0.08 + targetAmp * 1.05);
        sloshSpeed = 1.35;
        sloshMag = 0.052 + smoothAmp * 0.045;
        swellMag = 0.018 + smoothAmp * 0.01;
        bubbleBoost = 1.35 + smoothAmp * 1.2;
      } else if (orbState === 'thinking') {
        targetFill = 0.63;
        targetSynth = 0.28 + 0.14 * Math.sin(simTime * 2.8);
        sloshSpeed = 1.7;
        sloshMag = 0.07;
        swellMag = 0.024;
        bubbleBoost = 2.1;
      } else if (orbState === 'connecting') {
        targetFill = 0.642;
        targetSynth = 0.16 + 0.1 * Math.sin(simTime * 3.4);
        sloshSpeed = 1.45;
        sloshMag = 0.055;
        swellMag = 0.02;
        bubbleBoost = 1.5;
      } else if (orbState === 'muted') {
        targetFill = 0.68;
        targetSynth = 0;
        sloshSpeed = 0.55;
        sloshMag = 0.022;
        swellMag = 0.008;
        bubbleBoost = 0.35;
      } else if (orbState === 'sleepy') {
        targetFill = 0.685;
        targetSynth = 0;
        sloshSpeed = 0.6;
        sloshMag = 0.024;
        swellMag = 0.009;
        bubbleBoost = 0.45;
      }

      if (staticFrame) {
        smoothAmp = targetAmp;
        smoothSynth = 0;
        smoothFill = targetFill;
      } else {
        const attack = targetAmp > smoothAmp ? 0.24 : 0.085;
        smoothAmp += (targetAmp - smoothAmp) * Math.min(1, attack * (dt * 60));
        const synthRate = targetSynth > smoothSynth ? 0.2 : 0.08;
        smoothSynth += (targetSynth - smoothSynth) * Math.min(1, synthRate * (dt * 60));
        smoothFill += (targetFill - smoothFill) * Math.min(1, 0.06 * (dt * 60));
        simTime += dt;
      }

      const t = staticFrame ? 0.7 : simTime;
      const sloshTilt = staticFrame ? 0.018 : Math.sin(t * sloshSpeed) * sloshMag;
      const baseY = orbSize * smoothFill;
      const segments = 56;

      // ── 1. Back Water Layer (behind marimo) ───────────────────────────────
      backCtx.save();
      backCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      backCtx.clearRect(0, 0, orbSize, orbSize);

      backCtx.beginPath();
      for (let i = 0; i <= segments; i += 1) {
        const u = i / segments;
        const x = u * orbSize;
        const y = sampleWaveY(
          u,
          orbSize,
          baseY - orbSize * 0.025,
          t,
          sloshTilt,
          swellMag * 0.85,
          smoothSynth * 0.72,
          1.35,
          true
        );
        if (i === 0) backCtx.moveTo(x, y);
        else backCtx.lineTo(x, y);
      }
      backCtx.lineTo(orbSize, orbSize);
      backCtx.lineTo(0, orbSize);
      backCtx.closePath();

      const gradKey = `${paletteVersion}|${orbSize}|${Math.round(baseY)}`;
      if (gradKey !== cachedGradKey || !cachedBackGrad || !cachedFrontGrad) {
        cachedGradKey = gradKey;
        const bg = backCtx.createLinearGradient(0, baseY - orbSize * 0.08, 0, orbSize);
        bg.addColorStop(0, palette.backTop);
        bg.addColorStop(1, palette.backBottom);
        cachedBackGrad = bg;

        const fg = frontCtx.createLinearGradient(0, baseY - orbSize * 0.04, 0, orbSize);
        fg.addColorStop(0, palette.frontTop);
        fg.addColorStop(1, palette.frontBottom);
        cachedFrontGrad = fg;
      }
      backCtx.fillStyle = cachedBackGrad;
      backCtx.fill();

      // Subtle underwater caustic glow near the bottom of the glass ball
      const causticX = orbSize * (0.5 + sloshTilt * 1.4);
      const causticGrad = backCtx.createRadialGradient(
        causticX,
        orbSize * 0.86,
        orbSize * 0.04,
        causticX,
        orbSize * 0.86,
        orbSize * 0.44
      );
      causticGrad.addColorStop(0, palette.caustic);
      causticGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      backCtx.fillStyle = causticGrad;
      backCtx.fill();
      backCtx.restore();

      // ── 2. Phase-locked buoyancy for the Marimo moss ball ─────────────────
      const logoEl = logoRef.current;
      if (logoEl) {
        if (staticFrame) {
          logoEl.style.transform = 'translate3d(0, 0px, 0) rotate(0deg)';
        } else {
          const centerWave = sampleWaveY(
            0.5,
            orbSize,
            baseY,
            t,
            sloshTilt,
            swellMag,
            smoothSynth * 0.55,
            0,
            false
          );
          const bobOffset = (centerWave - baseY) * 0.55 + Math.sin(t * 1.45 - 0.6) * (orbSize * 0.015);
          const voiceLift = -smoothAmp * orbSize * 0.022;
          const driftX = sloshTilt * orbSize * 0.24;
          const tiltDeg = sloshTilt * 58 + Math.sin(t * 1.15) * 1.2;
          const squash = 1 + smoothAmp * 0.032;
          logoEl.style.transform = `translate3d(${driftX.toFixed(2)}px, ${(bobOffset + voiceLift).toFixed(2)}px, 0) rotate(${tiltDeg.toFixed(2)}deg) scale(${squash.toFixed(3)})`;
        }
      }

      // ── 3. Front Water + Synthesizer Crest + Micro-Bubbles ────────────────
      frontCtx.save();
      frontCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      frontCtx.clearRect(0, 0, orbSize, orbSize);

      const frontPoints: Array<{ x: number; y: number }> = [];
      frontCtx.beginPath();
      for (let i = 0; i <= segments; i += 1) {
        const u = i / segments;
        const x = u * orbSize;
        const y = sampleWaveY(
          u,
          orbSize,
          baseY + orbSize * 0.018,
          t,
          sloshTilt,
          swellMag,
          smoothSynth,
          0,
          false
        );
        frontPoints.push({ x, y });
        if (i === 0) frontCtx.moveTo(x, y);
        else frontCtx.lineTo(x, y);
      }
      frontCtx.lineTo(orbSize, orbSize);
      frontCtx.lineTo(0, orbSize);
      frontCtx.closePath();

      frontCtx.fillStyle = cachedFrontGrad!;
      frontCtx.fill();

      // Clip rising oxygen bubbles strictly beneath the moving water surface
      frontCtx.save();
      frontCtx.clip();
      const sizeScale = orbSize / 216;
      for (const b of bubbles) {
        if (!staticFrame) {
          b.progress += b.speed * bubbleBoost * dt;
          if (b.progress > 1) {
            b.progress -= 1;
          }
        }
        const bx = (b.x + Math.sin(t * 2.1 + b.phase) * b.wobble) * orbSize;
        const by = orbSize * 0.96 - b.progress * (orbSize * 0.96 - baseY);
        const fadeEdge = Math.min(1, b.progress * 5) * Math.min(1, (1 - b.progress) * 4.5);
        const r = b.radius * sizeScale;
        frontCtx.globalAlpha = 0.25 + fadeEdge * 0.65;
        frontCtx.fillStyle = palette.bubble;
        frontCtx.beginPath();
        frontCtx.arc(bx, by, r, 0, Math.PI * 2);
        frontCtx.fill();
      }
      frontCtx.restore();

      // Secondary synthesizer harmonic ribbon along the surface when speaking / listening / thinking
      if (smoothSynth > 0.03) {
        frontCtx.save();
        frontCtx.beginPath();
        for (let i = 0; i <= segments; i += 1) {
          const u = i / segments;
          const x = u * orbSize;
          const y = sampleWaveY(
            u,
            orbSize,
            baseY + orbSize * 0.012,
            t * 1.18,
            sloshTilt * 0.9,
            swellMag * 0.7,
            smoothSynth * 1.18,
            2.2,
            false
          );
          if (i === 0) frontCtx.moveTo(x, y);
          else frontCtx.lineTo(x, y);
        }
        frontCtx.strokeStyle = palette.synth;
        frontCtx.globalAlpha = Math.min(0.85, smoothSynth * 0.95);
        frontCtx.lineWidth = Math.max(1.5, 2.2 * sizeScale);
        frontCtx.lineCap = 'round';
        frontCtx.stroke();
        frontCtx.restore();
      }

      // Luminous water meniscus crest line
      frontCtx.save();
      frontCtx.beginPath();
      for (let i = 0; i < frontPoints.length; i += 1) {
        const pt = frontPoints[i]!;
        if (i === 0) frontCtx.moveTo(pt.x, pt.y);
        else frontCtx.lineTo(pt.x, pt.y);
      }
      frontCtx.strokeStyle = palette.crest;
      frontCtx.lineWidth = Math.max(1.4, (1.8 + smoothSynth * 1.2) * sizeScale);
      frontCtx.lineCap = 'round';
      frontCtx.stroke();
      frontCtx.restore();

      // Subtle bottom glass refraction crescent
      frontCtx.save();
      frontCtx.beginPath();
      frontCtx.arc(orbSize * 0.5, orbSize * 0.5, orbSize * 0.455, Math.PI * 0.24, Math.PI * 0.76);
      frontCtx.strokeStyle = palette.caustic;
      frontCtx.lineWidth = Math.max(2, 3.2 * sizeScale);
      frontCtx.lineCap = 'round';
      frontCtx.stroke();
      frontCtx.restore();

      frontCtx.restore();
    };

    const stopLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const tick = (ts: number) => {
      if (document.hidden || reducedMotion) {
        stopLoop();
        return;
      }
      const { state: orbState, size: orbSize } = livePropsRef.current;
      if (orbState === 'sleepy') {
        const key = `${paletteVersion}|${orbSize}`;
        if (sleepyRenderedKey !== key) {
          drawFrame(0, true);
          sleepyRenderedKey = key;
        }
        lastTs = ts;
        lastDrawTs = ts;
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      sleepyRenderedKey = '';
      // Throttle calm idle/muted states to ~20 FPS to save phone battery.
      const minIntervalMs = orbState === 'idle' || orbState === 'muted' ? 50 : 0;
      if (minIntervalMs > 0 && lastDrawTs && ts - lastDrawTs < minIntervalMs) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      const dt = lastTs ? Math.min(0.08, (ts - lastTs) / 1000) : 1 / 60;
      lastTs = ts;
      lastDrawTs = ts;
      drawFrame(dt, false);
      rafId = window.requestAnimationFrame(tick);
    };

    const startOrRenderStatic = () => {
      stopLoop();
      if (reducedMotion) {
        drawFrame(0, true);
      } else if (!document.hidden) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startOrRenderStatic();
      }
    };

    const onMotionPrefChange = (e: MediaQueryListEvent) => {
      reducedMotion = e.matches;
      startOrRenderStatic();
    };

    // Keep canvas colors synchronized when switching Light Moss / Dark Moss theme
    const themeObserver = new MutationObserver(() => {
      palette = readWaterPalette(vessel);
      paletteVersion += 1;
      sleepyRenderedKey = '';
      if (reducedMotion) drawFrame(0, true);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme']
    });

    document.addEventListener('visibilitychange', onVisibility);
    reducedMotionQuery.addEventListener('change', onMotionPrefChange);
    startOrRenderStatic();

    return () => {
      stopLoop();
      themeObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMotionQuery.removeEventListener('change', onMotionPrefChange);
    };
  }, []);

  const style = {
    '--orb-size': `${size}px`,
    '--orb-amp': clamped.toFixed(3)
  } as React.CSSProperties;

  const label =
    ariaLabel ??
    {
      idle: 'Marimo is resting. Tap to start talking.',
      connecting: 'Connecting to Marimo',
      listening: 'Marimo is listening. Tap to mute.',
      muted: 'Microphone is muted. Tap to unmute.',
      speaking: 'Marimo is speaking. Tap to mute.',
      thinking: 'Marimo is thinking',
      sleepy: 'Not connected yet. Tap to open Settings.'
    }[state];

  return (
    <button
      type="button"
      className={`moss-orb moss-orb--${state}${hasDue ? ' moss-orb--due' : ''}`}
      style={style}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <span className="moss-orb__ripple moss-orb__ripple--outer" aria-hidden="true" />
      <span className="moss-orb__ripple moss-orb__ripple--inner" aria-hidden="true" />
      <span className="moss-orb__glow" aria-hidden="true" />
      <span ref={vesselRef} className="moss-orb__vessel" aria-hidden="true">
        <canvas ref={backCanvasRef} className="moss-orb__water moss-orb__water--back" />
        <img
          ref={logoRef}
          src="/marimo-logo.png"
          alt=""
          className="moss-orb__logo"
          draggable={false}
        />
        <canvas ref={frontCanvasRef} className="moss-orb__water moss-orb__water--front" />
        <span className="moss-orb__meniscus" />
        <span className="moss-orb__sheen" />
      </span>
      {state === 'muted' && (
        <span className="moss-orb__mute-badge" aria-hidden="true">
          <MicOff size={18} />
        </span>
      )}
      {hasDue && <span className="moss-orb__due-dot" aria-hidden="true" />}
    </button>
  );
};
