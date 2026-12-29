import React from 'react';

export type MarimoOrbState =
  | 'idle'
  | 'connecting'
  | 'listening'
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
  const style = {
    '--orb-size': `${size}px`,
    '--orb-amp': clamped.toFixed(3)
  } as React.CSSProperties;

  const label =
    ariaLabel ??
    {
      idle: 'Marimo is resting in calm water',
      connecting: 'Marimo is connecting',
      listening: 'Marimo is listening',
      speaking: 'Marimo is speaking',
      thinking: 'Marimo is thinking',
      sleepy: 'Marimo is offline'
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
      <span className="moss-orb__vessel" aria-hidden="true">
        <img
          src="/marimo-logo.png"
          alt=""
          className="moss-orb__logo"
          draggable={false}
        />
        <span className="moss-orb__meniscus" />
        <span className="moss-orb__sheen" />
      </span>
      <span className="moss-orb__bubble moss-orb__bubble--a" aria-hidden="true" />
      <span className="moss-orb__bubble moss-orb__bubble--b" aria-hidden="true" />
      <span className="moss-orb__bubble moss-orb__bubble--c" aria-hidden="true" />
      {hasDue && <span className="moss-orb__due-dot" aria-hidden="true" />}
    </button>
  );
};
