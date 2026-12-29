import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { verifyLanPin } from '../lib/api';

interface PairingScreenProps {
  onPaired: () => void;
}

function suggestDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Phone';
  const ua = navigator.userAgent || '';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  return 'Phone';
}

export const PairingScreen: React.FC<PairingScreenProps> = ({ onPaired }) => {
  const [pin, setPin] = useState('');
  const [deviceName, setDeviceName] = useState(suggestDeviceName);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await verifyLanPin(pin.trim(), deviceName.trim() || 'Phone');
      onPaired();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not pair this device.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="pond-shell pairing-shell">
      <div className="pond-caustics" aria-hidden="true" />
      <form className="pairing-card" onSubmit={handleSubmit}>
        <div className="pairing-mark">
          <img src="/marimo-logo.png" alt="My Marimo" />
        </div>
        <h1>Pair with My Marimo</h1>
        <p className="muted-text">
          Enter the 6-digit code shown in <strong>Settings → Phone Access</strong> on your computer.
        </p>

        <label className="field-label" htmlFor="pair-pin">
          <Lock size={14} aria-hidden="true" /> Pairing code
        </label>
        <input
          id="pair-pin"
          className="text-input pin-input"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="000000"
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
          autoFocus
        />

        <label className="field-label" htmlFor="pair-name">
          Device name
        </label>
        <input
          id="pair-name"
          className="text-input"
          placeholder="Phone, tablet..."
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
        />

        {error && <p className="form-error" role="alert">{error}</p>}

        <button
          type="submit"
          className="btn-primary pairing-submit"
          disabled={submitting || pin.length < 6}
        >
          {submitting ? 'Pairing…' : 'Connect device'}
        </button>
      </form>
    </div>
  );
};
