import React, { useEffect, useRef, useState } from 'react';

export type MarimoOrbState = 'idle' | 'thinking' | 'reading' | 'settled' | 'sleepy';
export type MarimoEmote = 'none' | 'happy' | 'wink' | 'curious' | 'pearl';

interface MarimoOrbProps {
  state: MarimoOrbState;
  hasDue?: boolean;
  size?: number;
  emote?: MarimoEmote;
  interactive?: boolean;
  titleSuffix?: string;
  onInteract?: () => void;
}

const CLICK_EMOTES: MarimoEmote[] = ['happy', 'wink', 'pearl', 'curious'];

export const MarimoOrb: React.FC<MarimoOrbProps> = ({
  state,
  hasDue = false,
  size = 40,
  emote = 'none',
  interactive = true,
  titleSuffix,
  onInteract
}) => {
  const [burstEmote, setBurstEmote] = useState<MarimoEmote>('none');
  const [squish, setSquish] = useState(false);
  const emoteIndexRef = useRef(0);
  const burstTimerRef = useRef<number | null>(null);
  const squishTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (burstTimerRef.current !== null) window.clearTimeout(burstTimerRef.current);
      if (squishTimerRef.current !== null) window.clearTimeout(squishTimerRef.current);
    };
  }, []);

  const activeEmote: MarimoEmote = burstEmote !== 'none' ? burstEmote : emote;

  const titleMap: Record<MarimoOrbState, string> = {
    idle: hasDue ? 'Marimo is resting (reminder due)' : 'Marimo is resting calmly',
    thinking: 'Marimo is thinking',
    reading: 'Marimo is reading or using a tool',
    settled: 'Marimo saved your update',
    sleepy: 'Marimo is sleepy (local model disconnected)'
  };

  const fullTitle = titleSuffix ? `${titleMap[state]} · ${titleSuffix}` : titleMap[state];

  const handleClick = () => {
    if (!interactive) return;
    const next = CLICK_EMOTES[emoteIndexRef.current % CLICK_EMOTES.length];
    emoteIndexRef.current += 1;
    setBurstEmote(next);
    setSquish(true);

    if (burstTimerRef.current !== null) window.clearTimeout(burstTimerRef.current);
    if (squishTimerRef.current !== null) window.clearTimeout(squishTimerRef.current);

    squishTimerRef.current = window.setTimeout(() => {
      setSquish(false);
      squishTimerRef.current = null;
    }, 360);

    burstTimerRef.current = window.setTimeout(() => {
      setBurstEmote('none');
      burstTimerRef.current = null;
    }, 1700);

    onInteract?.();
  };

  const pupilOffsetX =
    activeEmote === 'curious'
      ? 24.8
      : state === 'thinking'
        ? 24.4
        : state === 'reading'
          ? 24.1
          : 22.2;
  const pupilOffsetY =
    activeEmote === 'curious'
      ? 29.4
      : state === 'thinking'
        ? 29.8
        : state === 'reading'
          ? 30.8
          : 30.4;

  const showBubbles = activeEmote === 'pearl' || activeEmote === 'happy' || state === 'settled';

  return (
    <div
      className={`marimo-orb ${state}${hasDue ? ' has-due' : ''}${
        activeEmote !== 'none' ? ` emote-${activeEmote}` : ''
      }${squish ? ' squished' : ''}${interactive ? ' interactive' : ''}`}
      style={{ width: size, height: size }}
      title={fullTitle}
      aria-label={fullTitle}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={handleClick}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleClick();
              }
            }
          : undefined
      }
    >
      <span className="marimo-ripple" aria-hidden="true" />
      <span className="marimo-aura" aria-hidden="true" />
      {hasDue && <span className="marimo-due-dot" aria-hidden="true" />}
      <svg
        className="marimo-orb-svg"
        viewBox="0 0 64 64"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <defs>
          <radialGradient id="marimoGrad" cx="42%" cy="35%" r="65%">
            <stop offset="0%" stopColor="#6B9E44" />
            <stop offset="55%" stopColor="#3F6D27" />
            <stop offset="100%" stopColor="#264718" />
          </radialGradient>
        </defs>

        <g className="marimo-orb-body">
          {/* Little waving moss arms */}
          <path
            d={
              activeEmote === 'happy' || activeEmote === 'wink'
                ? 'M11 33 C5 29, 4 23, 8 21 C10 20, 12 24, 13 28'
                : 'M11 35 C6 33, 5 27, 8 25 C10 24, 12 27, 13 30'
            }
            fill="#4A7A2E"
            stroke="#264718"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          <path
            d={
              activeEmote === 'happy' || activeEmote === 'wink'
                ? 'M53 33 C59 29, 60 23, 56 21 C54 20, 52 24, 51 28'
                : 'M53 35 C58 33, 59 27, 56 25 C54 24, 52 27, 51 30'
            }
            fill="#4A7A2E"
            stroke="#264718"
            strokeWidth="1.2"
            strokeLinecap="round"
          />

          {/* Fuzzy moss ball silhouette */}
          <path
            d="M32 9 L35 11 L39 9.5 L41 12 L45 11.5 L46 14.5 L50 15 L49.5 18.5 L53.5 20.5 L52 24 L55.5 26.5 L53.5 30 L56 33.5 L53.5 36.5 L55 40.5 L51.5 43 L52.5 46.5 L48.5 48 L48 51.5 L44 51.5 L42.5 54.5 L38.5 53.5 L36 56 L32 54.5 L28 56 L25.5 53.5 L21.5 54.5 L20 51.5 L16 51.5 L15.5 48 L11.5 46.5 L12.5 43 L9 40.5 L10.5 36.5 L8 33.5 L10.5 30 L8.5 26.5 L12 24 L10.5 20.5 L14.5 18.5 L14 15 L18 14.5 L19 11.5 L23 12 L25 9.5 L29 11 Z"
            fill="url(#marimoGrad)"
            stroke="#244316"
            strokeWidth="1.1"
            strokeLinejoin="round"
          />

          {/* Soft inner highlight */}
          <ellipse cx="26" cy="21" rx="9" ry="5" fill="rgba(165, 214, 118, 0.18)" />

          {/* Rosy cheeks */}
          <ellipse
            cx="18.5"
            cy="38.5"
            rx="3.3"
            ry="1.9"
            fill="#C97E7B"
            opacity={activeEmote === 'happy' || activeEmote === 'wink' ? '0.96' : '0.82'}
          />
          <ellipse
            cx="45.5"
            cy="38.5"
            rx="3.3"
            ry="1.9"
            fill="#C97E7B"
            opacity={activeEmote === 'happy' || activeEmote === 'wink' ? '0.96' : '0.82'}
          />

          {/* Eyes */}
          {activeEmote === 'happy' ? (
            <>
              <path
                d="M19.5 33 Q23.5 28.5 27.5 33"
                fill="none"
                stroke="#172415"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d="M36.5 33 Q40.5 28.5 44.5 33"
                fill="none"
                stroke="#172415"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
            </>
          ) : activeEmote === 'wink' ? (
            <>
              <g className="marimo-eye">
                <circle cx="23.5" cy="32" r="4.5" fill="#172415" stroke="#F4F6EE" strokeWidth="1.1" />
                <circle cx={pupilOffsetX} cy={pupilOffsetY} r="1.6" fill="#FFFFFF" />
                <circle cx="25.2" cy="33.5" r="0.8" fill="#FFFFFF" opacity="0.85" />
              </g>
              <path
                d="M36.5 32.5 Q40.5 29 44.5 32.5"
                fill="none"
                stroke="#172415"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
            </>
          ) : state === 'sleepy' ? (
            <>
              <path
                d="M19.5 32.5 Q23.5 35 27.5 32.5"
                fill="none"
                stroke="#172415"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
              <path
                d="M36.5 32.5 Q40.5 35 44.5 32.5"
                fill="none"
                stroke="#172415"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
            </>
          ) : (
            <>
              <g className="marimo-eye">
                <circle cx="23.5" cy="32" r="4.5" fill="#172415" stroke="#F4F6EE" strokeWidth="1.1" />
                <circle cx={pupilOffsetX} cy={pupilOffsetY} r="1.6" fill="#FFFFFF" />
                <circle cx="25.2" cy="33.5" r="0.8" fill="#FFFFFF" opacity="0.85" />
              </g>
              <g className="marimo-eye">
                <circle cx="40.5" cy="32" r="4.5" fill="#172415" stroke="#F4F6EE" strokeWidth="1.1" />
                <circle cx={pupilOffsetX + 17} cy={pupilOffsetY} r="1.6" fill="#FFFFFF" />
                <circle cx="42.2" cy="33.5" r="0.8" fill="#FFFFFF" opacity="0.85" />
              </g>
            </>
          )}

          {/* Mouth adapts subtly by state & emote */}
          {activeEmote === 'curious' ? (
            <ellipse cx="32" cy="40" rx="1.7" ry="2.2" fill="#A64E52" stroke="#1E3518" strokeWidth="0.9" />
          ) : state === 'thinking' ? (
            <circle cx="32" cy="40.5" r="2.1" fill="#A64E52" stroke="#1E3518" strokeWidth="0.9" />
          ) : state === 'reading' ? (
            <path
              d="M28.5 39.5 Q32 42 35.5 39.5"
              fill="none"
              stroke="#1E3518"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          ) : state === 'sleepy' ? (
            <ellipse cx="32" cy="40.5" rx="2.1" ry="1.4" fill="#9E5659" stroke="#1E3518" strokeWidth="0.9" />
          ) : (
            <path
              d="M28 38.5 Q32 44.5 36 38.5 Z"
              fill="#C75C61"
              stroke="#1E3518"
              strokeWidth="1"
              strokeLinejoin="round"
            />
          )}

          {/* Oxygen pearling bubbles */}
          {showBubbles && (
            <g className="marimo-pearls">
              <circle cx="17" cy="14" r="1.6" fill="rgba(218, 245, 224, 0.9)" stroke="#6B9E44" strokeWidth="0.7" />
              <circle cx="48" cy="12" r="2.1" fill="rgba(218, 245, 224, 0.9)" stroke="#6B9E44" strokeWidth="0.7" />
              <circle cx="43" cy="6" r="1.2" fill="rgba(218, 245, 224, 0.85)" stroke="#6B9E44" strokeWidth="0.6" />
            </g>
          )}

          {/* Tiny ambient sparkle when thinking, reading, settled, or happy */}
          {(state === 'thinking' || state === 'reading' || state === 'settled' || activeEmote === 'happy') && (
            <path
              d="M52 10 L53 12.5 L55.5 13.5 L53 14.5 L52 17 L51 14.5 L48.5 13.5 L51 12.5 Z"
              fill="#7CB368"
            />
          )}
        </g>
      </svg>
    </div>
  );
};
