import React, { useEffect, useState } from 'react';
import { CheckCircle2, Cpu, HardDrive, Mic, Radio, RefreshCw, Server, X } from 'lucide-react';
import {
  completeOnboarding,
  getEnvCheck,
  getOmniStatus,
  updateSettings,
  type EnvCheckResult,
  type OmniStatus,
  type PublicAppSettings,
  type RuntimeMode
} from '../lib/api';
import { ModalDialog } from './ModalDialog';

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
  const [omni, setOmni] = useState<OmniStatus | null>(null);
  const [mode, setMode] = useState<RuntimeMode>(settings.runtimeMode);
  const [gatewayUrl, setGatewayUrl] = useState(settings.omniGatewayUrl);
  const [engineUrl, setEngineUrl] = useState(settings.omniEngineUrl);
  const [apiKey, setApiKey] = useState('');
  const [recommendedMode, setRecommendedMode] = useState<RuntimeMode | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setMode(settings.runtimeMode);
    setGatewayUrl(settings.omniGatewayUrl);
    setEngineUrl(settings.omniEngineUrl);
    setTestResult(null);

    void Promise.all([
      getEnvCheck().catch(() => null),
      getOmniStatus().catch(() => null)
    ]).then(([envRes, omniRes]) => {
      setEnv(envRes);
      setOmni(omniRes);
      if (envRes) {
        const rec: RuntimeMode =
          envRes.omniBinaryFound && envRes.modelPack.complete
            ? 'managed'
            : omniRes?.connected
              ? settings.runtimeMode
              : 'external-engine';
        setRecommendedMode(rec);
        if (!omniRes?.connected) setMode(rec);
      }
    });
  }, [open, settings.omniEngineUrl, settings.omniGatewayUrl, settings.runtimeMode]);

  const handleSkip = async () => {
    setSaving(true);
    try {
      const done = await completeOnboarding();
      onComplete(done);
    } catch {
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      await updateSettings({
        runtimeMode: mode,
        omniGatewayUrl: gatewayUrl.trim(),
        omniEngineUrl: engineUrl.trim(),
        ...(apiKey.trim() ? { omniApiKey: apiKey.trim() } : {})
      });
      const status = await getOmniStatus();
      setOmni(status);
      if (status.connected) {
        setTestResult({ ok: true, message: 'Connected and ready to talk.' });
      } else {
        setTestResult({
          ok: false,
          message: status.error || 'Could not reach the server yet. Double-check the address or finish and set it up in Settings.'
        });
      }
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Could not test connection.'
      });
    } finally {
      setTesting(false);
    }
  };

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

  const alreadyReady = Boolean(omni?.connected);

  return (
    <ModalDialog
      open={open}
      onClose={() => void handleSkip()}
      ariaLabelledBy="onboarding-title"
      className="modal-dialog-panel"
    >
      <div className="modal-card onboarding-card">
        <div className="modal-header">
          <div className="modal-title-group">
            <img src="/marimo-logo.png" alt="" className="mini-mark" />
            <div>
              <h2 id="onboarding-title">
                {alreadyReady ? 'Welcome to My Marimo' : 'Set up My Marimo'}
              </h2>
              {!alreadyReady && <p className="muted-text">Step {step} of 3</p>}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleSkip()}
            aria-label="Close setup"
          >
            <X size={18} />
          </button>
        </div>

        {alreadyReady ? (
          <div className="modal-body">
            <div className="ready-banner">
              <CheckCircle2 size={22} />
              <div>
                <strong>Already connected and ready</strong>
                <p className="muted-text">
                  Tap the moss ball or press <strong>Talk</strong> to start your first conversation. You can adjust voice, camera, or phone access anytime in Settings.
                </p>
              </div>
            </div>
          </div>
        ) : (
          <>
            {step === 1 && (
              <div className="modal-body">
                <p className="lead-text">
                  My Marimo listens, sees, and speaks locally using plain Markdown notes you own.
                </p>
                <div className="env-grid">
                  <div className="env-tile">
                    <Cpu size={16} aria-hidden="true" />
                    <div>
                      <span className="env-label">Acceleration</span>
                      <strong>
                        {env?.hardware.gpuName || (env?.hardware.accel === 'cpu' ? 'CPU only' : 'Checking…')}
                      </strong>
                    </div>
                  </div>
                  <div className="env-tile">
                    <Server size={16} aria-hidden="true" />
                    <div>
                      <span className="env-label">System RAM</span>
                      <strong>{env ? formatGb(env.hardware.totalRamBytes) : '…'}</strong>
                    </div>
                  </div>
                  <div className="env-tile">
                    <HardDrive size={16} aria-hidden="true" />
                    <div>
                      <span className="env-label">Free disk</span>
                      <strong>{env ? formatGb(env.freeBytes) : '…'}</strong>
                    </div>
                  </div>
                  <div className="env-tile">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <div>
                      <span className="env-label">Local files</span>
                      <strong>
                        {env
                          ? `${env.omniBinaryFound ? 'Engine ready' : 'Not installed'} · ${env.modelPack.presentFiles}/${env.modelPack.totalFiles} files`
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
                <p className="muted-text">Choose how My Marimo connects:</p>
                <div className="mode-cards">
                  <button
                    type="button"
                    className={`mode-card${mode === 'external-engine' ? ' active' : ''}`}
                    onClick={() => {
                      setMode('external-engine');
                      setTestResult(null);
                    }}
                  >
                    <Server size={18} aria-hidden="true" />
                    <strong>
                      Use an already-running engine
                      {recommendedMode === 'external-engine' ? ' (Recommended)' : ''}
                    </strong>
                    <span>Connect directly to a running local llama-omni-server.</span>
                  </button>
                  <button
                    type="button"
                    className={`mode-card${mode === 'managed' ? ' active' : ''}`}
                    onClick={() => {
                      setMode('managed');
                      setTestResult(null);
                    }}
                  >
                    <HardDrive size={18} aria-hidden="true" />
                    <strong>
                      Run privately on this computer
                      {recommendedMode === 'managed' ? ' (Recommended)' : ''}
                    </strong>
                    <span>Let Marimo download the model files (23 GB) and start the local engine.</span>
                  </button>
                  <button
                    type="button"
                    className={`mode-card${mode === 'external-gateway' ? ' active' : ''}`}
                    onClick={() => {
                      setMode('external-gateway');
                      setTestResult(null);
                    }}
                  >
                    <Radio size={18} aria-hidden="true" />
                    <strong>
                      Connect to a gateway or API
                      {recommendedMode === 'external-gateway' ? ' (Recommended)' : ''}
                    </strong>
                    <span>Compatibility option for an existing realtime gateway or hosted API.</span>
                  </button>
                </div>

                {mode === 'external-gateway' && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="ob-gw">Server address</label>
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
                      placeholder="Leave blank for local servers"
                    />
                  </div>
                )}

                {mode === 'external-engine' && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="ob-eng">Local engine address</label>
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
                    After finishing setup, open <strong>Settings → Connection</strong> to download any missing model files and start the local engine.
                  </p>
                )}

                {mode !== 'managed' && (
                  <div className="inline-row">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={() => void handleTestConnection()}
                      disabled={testing}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      {testing ? 'Checking…' : 'Test connection'}
                    </button>
                    {testResult && (
                      <span
                        className={testResult.ok ? 'ok-badge' : 'muted-text'}
                        role={testResult.ok ? 'status' : 'alert'}
                      >
                        {testResult.message}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {step === 3 && (
              <div className="modal-body">
                <div className="ready-banner">
                  <Mic size={22} aria-hidden="true" />
                  <div>
                    <strong>Ready for your first conversation</strong>
                    <p className="muted-text">
                      Tap the moss ball or press <strong>Talk</strong> to begin. You can turn on your camera or screen anytime, or open <strong>Settings → Phone Access</strong> to pair your phone.
                    </p>
                  </div>
                </div>
                <p className="inline-note">
                  Tool calling stays <strong>off by default</strong> for smooth real-time speech. Turn it on later under <strong>Settings → Voice &amp; Camera</strong> if your setup has headroom.
                </p>
              </div>
            )}
          </>
        )}

        <div className="modal-footer">
          {alreadyReady ? (
            <>
              <span />
              <button type="button" className="btn-primary" onClick={handleFinish} disabled={saving}>
                {saving ? 'Opening…' : 'Start talking'}
              </button>
            </>
          ) : (
            <>
              {step > 1 ? (
                <button type="button" className="btn-ghost" onClick={() => setStep((s) => (s - 1) as 1 | 2)}>
                  Back
                </button>
              ) : (
                <button type="button" className="btn-ghost" onClick={() => void handleSkip()} disabled={saving}>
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
            </>
          )}
        </div>
      </div>
    </ModalDialog>
  );
};
