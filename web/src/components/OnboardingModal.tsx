import React, { useEffect, useState } from 'react';
import { CheckCircle2, Cpu, HardDrive, Mic, Radio, Server, X } from 'lucide-react';
import {
  completeOnboarding,
  getEnvCheck,
  updateSettings,
  type EnvCheckResult,
  type PublicAppSettings,
  type RuntimeMode
} from '../lib/api';

interface OnboardingModalProps {
  open: boolean;
  settings: PublicAppSettings;
  onComplete: (next: PublicAppSettings) => void;
  onClose: () => void;
}

function formatGb(bytes: number | null): string {
  if (bytes === null) return 'Unknown';
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export const OnboardingModal: React.FC<OnboardingModalProps> = ({
  open,
  settings,
  onComplete,
  onClose
}) => {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [env, setEnv] = useState<EnvCheckResult | null>(null);
  const [mode, setMode] = useState<RuntimeMode>(settings.runtimeMode);
  const [gatewayUrl, setGatewayUrl] = useState(settings.omniGatewayUrl);
  const [engineUrl, setEngineUrl] = useState(settings.omniEngineUrl);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setMode(settings.runtimeMode);
    setGatewayUrl(settings.omniGatewayUrl);
    setEngineUrl(settings.omniEngineUrl);
    void getEnvCheck().then(setEnv).catch(() => setEnv(null));
  }, [open, settings.omniEngineUrl, settings.omniGatewayUrl, settings.runtimeMode]);

  if (!open) return null;

  const handleFinish = async () => {
    setSaving(true);
    try {
      await updateSettings({
        runtimeMode: mode,
        omniGatewayUrl: gatewayUrl.trim(),
        omniEngineUrl: engineUrl.trim(),
        ...(apiKey.trim() ? { omniApiKey: apiKey.trim() } : {})
      });
      const done = await completeOnboarding();
      onComplete(done);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Welcome to My Marimo">
      <div className="modal-card onboarding-card">
        <div className="modal-header">
          <div className="modal-title-group">
            <img src="/marimo-logo.png" alt="" className="mini-mark" />
            <div>
              <h2>Set up My Marimo</h2>
              <p className="muted-text">Step {step} of 3 · MiniCPM-o 5.5 omni assistant</p>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close setup">
            <X size={18} />
          </button>
        </div>

        {step === 1 && (
          <div className="modal-body">
            <p className="lead-text">
              My Marimo speaks, listens, and sees locally using <strong>MiniCPM-o 5.5</strong>, with plain Markdown memory you own.
            </p>
            <div className="env-grid">
              <div className="env-tile">
                <Cpu size={16} />
                <div>
                  <span className="env-label">Acceleration</span>
                  <strong>{env?.hardware.gpuName || (env?.hardware.accel === 'cpu' ? 'CPU only' : 'Checking…')}</strong>
                </div>
              </div>
              <div className="env-tile">
                <Server size={16} />
                <div>
                  <span className="env-label">System RAM</span>
                  <strong>{env ? formatGb(env.hardware.totalRamBytes) : '…'}</strong>
                </div>
              </div>
              <div className="env-tile">
                <HardDrive size={16} />
                <div>
                  <span className="env-label">Free disk</span>
                  <strong>{env ? formatGb(env.freeBytes) : '…'}</strong>
                </div>
              </div>
              <div className="env-tile">
                <CheckCircle2 size={16} />
                <div>
                  <span className="env-label">Local binary & pack</span>
                  <strong>
                    {env
                      ? `${env.omniBinaryFound ? 'Engine ready' : 'Engine missing'} · ${env.modelPack.presentFiles}/${env.modelPack.totalFiles} files`
                      : '…'}
                  </strong>
                </div>
              </div>
            </div>
            {env?.hardware.warnings.map((w, i) => (
              <p key={i} className="inline-note">{w}</p>
            ))}
          </div>
        )}

        {step === 2 && (
          <div className="modal-body">
            <p className="muted-text">Choose how My Marimo reaches MiniCPM-o 5.5:</p>
            <div className="mode-cards">
              <button
                type="button"
                className={`mode-card${mode === 'external-gateway' ? ' active' : ''}`}
                onClick={() => setMode('external-gateway')}
              >
                <Radio size={18} />
                <strong>Realtime Gateway / API</strong>
                <span>Use an existing <code>ws://.../v1/realtime</code> (e.g., <code>:8066</code>) or hosted API.</span>
              </button>
              <button
                type="button"
                className={`mode-card${mode === 'external-engine' ? ' active' : ''}`}
                onClick={() => setMode('external-engine')}
              >
                <Server size={18} />
                <strong>External llama-omni-server</strong>
                <span>Connect directly to an already-running engine (e.g., <code>http://127.0.0.1:19095</code>).</span>
              </button>
              <button
                type="button"
                className={`mode-card${mode === 'managed' ? ' active' : ''}`}
                onClick={() => setMode('managed')}
              >
                <HardDrive size={18} />
                <strong>Managed Local Runtime</strong>
                <span>Let Marimo download the 23 GB model pack and launch <code>llama-omni-server</code>.</span>
              </button>
            </div>

            {mode === 'external-gateway' && (
              <div className="field-stack">
                <label className="field-label" htmlFor="ob-gw">WebSocket gateway URL</label>
                <input
                  id="ob-gw"
                  className="text-input"
                  value={gatewayUrl}
                  onChange={(e) => setGatewayUrl(e.target.value)}
                  placeholder="ws://127.0.0.1:8066/v1/realtime"
                />
                <label className="field-label" htmlFor="ob-key">API key (optional)</label>
                <input
                  id="ob-key"
                  type="password"
                  className="text-input"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Leave blank for local gateways"
                />
              </div>
            )}

            {mode === 'external-engine' && (
              <div className="field-stack">
                <label className="field-label" htmlFor="ob-eng">Engine HTTP URL</label>
                <input
                  id="ob-eng"
                  className="text-input"
                  value={engineUrl}
                  onChange={(e) => setEngineUrl(e.target.value)}
                  placeholder="http://127.0.0.1:19095"
                />
              </div>
            )}

            {mode === 'managed' && (
              <p className="inline-note">
                After finishing setup, open <strong>Settings → Runtime &amp; Model Pack</strong> to download any missing GGUF files and start the local engine (or run <code>npm run fetch:omni</code> if <code>llama-omni-server</code> is not yet installed).
              </p>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="modal-body">
            <div className="ready-banner">
              <Mic size={22} />
              <div>
                <strong>Ready for your first conversation</strong>
                <p className="muted-text">
                  Tap the moss ball or press <strong>Talk</strong> to begin a live session. You can interrupt naturally at any time, switch on camera/screen, or open <strong>Settings → Phone / LAN Access</strong> to pair your phone.
                </p>
              </div>
            </div>
            <p className="inline-note">
              Function calling stays <strong>off by default</strong> for smooth real-time speech on consumer GPUs. Turn it on later under <strong>Settings → Live Audio &amp; Video</strong> if your backend has headroom.
            </p>
          </div>
        )}

        <div className="modal-footer">
          {step > 1 ? (
            <button type="button" className="btn-ghost" onClick={() => setStep((s) => (s - 1) as 1 | 2)}>
              Back
            </button>
          ) : (
            <button type="button" className="btn-ghost" onClick={onClose}>
              Skip for now
            </button>
          )}
          {step < 3 ? (
            <button type="button" className="btn-primary" onClick={() => setStep((s) => (s + 1) as 2 | 3)}>
              Continue
            </button>
          ) : (
            <button type="button" className="btn-primary" onClick={handleFinish} disabled={saving}>
              {saving ? 'Saving…' : 'Open My Marimo'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
