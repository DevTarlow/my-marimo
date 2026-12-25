import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  Server,
  Sparkles,
  X
} from 'lucide-react';
import {
  cancelLlamaInstall,
  cancelModelDownload,
  completeOnboarding,
  downloadModelPreset,
  getEnvCheck,
  getLlmStatus,
  getRuntimeStatus,
  installLlamaServer,
  registerLocalModelPath,
  setRuntimeMode,
  startManagedRuntime,
  warmupLlm,
  type AppSettings,
  type DownloadProgress,
  type EnvCheckResult,
  type LlamaInstallProgress,
  type ModelProviderId,
  type RuntimeStatusResponse
} from '../lib/api';
import { MarimoOrb } from './MarimoOrb';

interface OnboardingModalProps {
  onClose: () => void;
  onFinished: (settings: AppSettings) => void;
}

type WizardStep = 1 | 2 | 3;

interface ReadySummary {
  connected: boolean;
  label: string;
  endpoint: string;
  modelPath?: string;
  reason?: 'no-llama-server' | 'external-unreachable';
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 'unknown';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export const OnboardingModal: React.FC<OnboardingModalProps> = ({ onClose, onFinished }) => {
  const [step, setStep] = useState<WizardStep>(1);
  const [env, setEnv] = useState<EnvCheckResult | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedPresetId, setSelectedPresetId] = useState('minicpm5-2b-q4_k_m');
  const [provider, setProvider] = useState<ModelProviderId>('huggingface');
  const [selectedExistingModel, setSelectedExistingModel] = useState('');
  const [localModelInput, setLocalModelInput] = useState('');
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [llamaInstallProgress, setLlamaInstallProgress] = useState<LlamaInstallProgress | null>(null);
  const [installingLlama, setInstallingLlama] = useState(false);
  const [starting, setStarting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [readySummary, setReadySummary] = useState<ReadySummary | null>(null);

  const refreshState = useCallback(async (): Promise<{
    env: EnvCheckResult;
    runtime: RuntimeStatusResponse;
  } | null> => {
    setLoading(true);
    setError(null);
    try {
      const [envResp, runtimeResp] = await Promise.all([getEnvCheck(), getRuntimeStatus()]);
      setEnv(envResp);
      setRuntime(runtimeResp);
      if (runtimeResp.models.length > 0) {
        setSelectedExistingModel((prev) => prev || runtimeResp.models[0].path);
        setLocalModelInput((prev) => prev || runtimeResp.models[0].path);
      }
      return { env: envResp, runtime: runtimeResp };
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const busy = downloading || installingLlama || starting;

  const ensureLlamaServerInstalled = async (): Promise<boolean> => {
    const fresh = await refreshState();
    const alreadyFound = fresh ? fresh.env.llamaServerFound : Boolean(env?.llamaServerFound);
    if (alreadyFound) return true;

    const release = fresh ? fresh.env.llamaRelease : env?.llamaRelease;
    if (!release) return false;

    setInstallingLlama(true);
    setStatusMessage(`Installing llama-server (${release.tag}, ${release.backend.toUpperCase()})...`);
    setLlamaInstallProgress({
      active: true,
      phase: 'start',
      tag: release.tag,
      asset: release.asset,
      backend: release.backend,
      bytesDone: 0,
      bytesTotal: release.approxBytes
    });
    try {
      await installLlamaServer({ backend: 'auto' }, (progress) => {
        setLlamaInstallProgress(progress);
        if (progress.phase === 'extracting') {
          setStatusMessage('Extracting llama-server...');
        }
      });
      const updated = await refreshState();
      return Boolean(updated?.env.llamaServerFound);
    } finally {
      setInstallingLlama(false);
      setStatusMessage(null);
    }
  };

  const handleInstallLlamaOnly = async () => {
    setError(null);
    try {
      await ensureLlamaServerInstalled();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        setError(msg);
      }
    }
  };

  const handleCancelLlamaInstall = async () => {
    await cancelLlamaInstall().catch(() => {});
    setInstallingLlama(false);
    setStatusMessage(null);
  };

  const handleUseExternal = async (endpoint: string, label: string) => {
    setError(null);
    setStarting(true);
    setStatusMessage(`Connecting to ${label}...`);
    try {
      await setRuntimeMode('external', endpoint);
      const status = await getLlmStatus().catch(() => null);
      if (status?.connected) {
        void warmupLlm().catch(() => {});
        setReadySummary({
          connected: true,
          label: status.model ? `${label} (${status.model})` : label,
          endpoint
        });
      } else {
        setReadySummary({
          connected: false,
          label,
          endpoint,
          modelPath: selectedExistingModel || localModelInput.trim() || undefined,
          reason: 'external-unreachable'
        });
      }
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
      setStatusMessage(null);
    }
  };

  const handleStartManaged = async (modelPath?: string) => {
    setError(null);
    setStarting(true);
    setStatusMessage('Starting llama-server and warming up model...');
    try {
      const started = await startManagedRuntime(modelPath);
      setReadySummary({
        connected: true,
        label: started.llamaServer.modelName ?? 'Managed MiniCPM5-2B',
        endpoint: started.llamaServer.endpoint ?? started.settings.endpoint,
        modelPath: started.llamaServer.modelPath ?? modelPath
      });
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
      setStatusMessage(null);
    }
  };

  const handleStartExistingModel = async () => {
    const modelPath = selectedExistingModel.trim();
    if (!modelPath) return;
    setError(null);
    try {
      const hasRunner = await ensureLlamaServerInstalled();
      if (hasRunner) {
        await handleStartManaged(modelPath);
      } else {
        setReadySummary({
          connected: false,
          label: modelPath.split(/[\\/]/).pop() ?? 'Local model',
          endpoint: modelPath,
          modelPath,
          reason: 'no-llama-server'
        });
        setStep(3);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        setError(msg);
      }
    }
  };

  const handleDownloadModel = async () => {
    setError(null);
    try {
      // Install llama-server first if missing so the user gets a seamless one-click flow.
      let hasRunner = Boolean(env?.llamaServerFound);
      if (!hasRunner && env?.llamaRelease) {
        hasRunner = await ensureLlamaServerInstalled();
      }

      setDownloading(true);
      setStatusMessage('Downloading MiniCPM5-2B weights...');
      setDownloadProgress({
        active: true,
        phase: 'start',
        bytesDone: 0,
        bytesTotal: 0
      });

      const savedPath = await downloadModelPreset(
        { presetId: selectedPresetId, provider },
        (progress) => setDownloadProgress(progress)
      );
      setLocalModelInput(savedPath);
      setSelectedExistingModel(savedPath);
      setDownloading(false);
      setStatusMessage(null);

      const fresh = await refreshState();
      const runnerReady = fresh ? fresh.env.llamaServerFound : hasRunner;
      if (runnerReady) {
        await handleStartManaged(savedPath);
      } else {
        setReadySummary({
          connected: false,
          label: `Downloaded ${savedPath.split(/[\\/]/).pop() ?? 'model'}`,
          endpoint: savedPath,
          modelPath: savedPath,
          reason: 'no-llama-server'
        });
        setStep(3);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        setError(msg);
      }
    } finally {
      setDownloading(false);
      setStatusMessage(null);
    }
  };

  const handleCancelDownload = async () => {
    await cancelModelDownload().catch(() => {});
    setDownloading(false);
    setStatusMessage(null);
  };

  const handleRegisterAndStart = async () => {
    setError(null);
    setStarting(true);
    try {
      const reg = await registerLocalModelPath(localModelInput);
      setSelectedExistingModel(reg.model.path);
      setStarting(false);

      let hasRunner = Boolean(env?.llamaServerFound);
      if (!hasRunner && env?.llamaRelease) {
        hasRunner = await ensureLlamaServerInstalled();
      } else {
        const fresh = await refreshState();
        hasRunner = fresh ? fresh.env.llamaServerFound : hasRunner;
      }

      if (hasRunner) {
        await handleStartManaged(reg.model.path);
      } else {
        setReadySummary({
          connected: false,
          label: reg.model.name,
          endpoint: reg.model.path,
          modelPath: reg.model.path,
          reason: 'no-llama-server'
        });
        setStep(3);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        setError(msg);
      }
    } finally {
      setStarting(false);
      setStatusMessage(null);
    }
  };

  const handleRecheckAndConnect = async () => {
    setError(null);
    try {
      const modelToRun =
        readySummary?.modelPath || selectedExistingModel || localModelInput.trim() || undefined;
      if (readySummary?.reason === 'no-llama-server' && env?.llamaRelease && modelToRun) {
        const installed = await ensureLlamaServerInstalled();
        if (installed) {
          await handleStartManaged(modelToRun);
          return;
        }
      }

      setStarting(true);
      const fresh = await refreshState();
      if (fresh?.env.llamaServerFound && modelToRun) {
        setStarting(false);
        await handleStartManaged(modelToRun);
        return;
      }
      const status = await getLlmStatus().catch(() => null);
      if (status?.connected) {
        void warmupLlm().catch(() => {});
        setReadySummary({
          connected: true,
          label: status.model || 'Local LLM',
          endpoint: status.endpoint,
          modelPath: modelToRun
        });
        return;
      }
      if (readySummary?.reason === 'no-llama-server') {
        setError(
          'llama-server still not found in data/bin/ or on PATH. Install llama.cpp or load the GGUF in LM Studio / Ollama.'
        );
      } else {
        setError(`No local LLM server responded at ${readySummary?.endpoint ?? 'the configured endpoint'} yet.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        setError(msg);
      }
    } finally {
      setStarting(false);
    }
  };

  const handleFinish = async () => {
    setError(null);
    try {
      const resp = await completeOnboarding();
      onFinished(resp.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const modelPct =
    downloadProgress && downloadProgress.bytesTotal > 0
      ? Math.min(100, Math.round((downloadProgress.bytesDone / downloadProgress.bytesTotal) * 100))
      : null;

  const llamaPct =
    llamaInstallProgress && llamaInstallProgress.bytesTotal > 0
      ? Math.min(
          100,
          Math.round((llamaInstallProgress.bytesDone / llamaInstallProgress.bytesTotal) * 100)
        )
      : null;

  const existingModels = runtime?.models ?? [];

  return (
    <div className="overlay centered" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ maxWidth: 460 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <MarimoOrb
              state={
                step === 3 && readySummary?.connected
                  ? 'settled'
                  : busy
                    ? 'thinking'
                    : 'idle'
              }
              size={30}
              interactive={false}
            />
            <div>
              <h3 style={{ margin: 0 }}>First-Launch Setup</h3>
              <span className="muted-note">Step {step} of 3</span>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close setup">
            <X size={16} />
          </button>
        </div>

        <div className="panel-body">
          {/* Step indicators */}
          <div className="onboarding-steps">
            {([1, 2, 3] as WizardStep[]).map((n) => (
              <span
                key={n}
                className={`onboarding-step-pill ${step === n ? 'active' : step > n ? 'done' : ''}`}
              >
                {n === 1 ? '1. Environment' : n === 2 ? '2. Model' : '3. Ready'}
              </span>
            ))}
          </div>

          {error && (
            <div className="section-card onboarding-error">
              <AlertCircle size={14} />
              <span>{error}</span>
            </div>
          )}

          {statusMessage && (
            <div className="section-card" style={{ gap: 6 }}>
              <div className="muted-note" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Loader2 size={14} className="spin" />
                <span>{statusMessage}</span>
              </div>
              {installingLlama && llamaInstallProgress && (
                <div className="download-progress-wrap">
                  <div className="download-progress-bar">
                    <div
                      className="download-progress-fill"
                      style={{
                        width: `${llamaInstallProgress.phase === 'extracting' ? 95 : llamaPct ?? 12}%`
                      }}
                    />
                  </div>
                  <span className="muted-note">
                    {llamaInstallProgress.phase === 'extracting'
                      ? 'Extracting runtime files...'
                      : `${formatBytes(llamaInstallProgress.bytesDone)}${
                          llamaInstallProgress.bytesTotal > 0
                            ? ` / ${formatBytes(llamaInstallProgress.bytesTotal)} (${llamaPct}%)`
                            : ''
                        }`}
                  </span>
                </div>
              )}
            </div>
          )}

          {step === 1 && (
            <div className="section-card">
              <h4>Environment Check</h4>
              {loading ? (
                <div className="muted-note" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Loader2 size={14} className="spin" />
                  Checking local environment...
                </div>
              ) : env ? (
                <div className="onboarding-checks">
                  <div className="onboarding-check-row">
                    <CheckCircle2 size={14} className={env.dataDirWritable ? 'check-ok' : 'check-warn'} />
                    <span>Data folder writable ({env.dataDirWritable ? 'ok' : 'check permissions'})</span>
                  </div>
                  <div className="onboarding-check-row">
                    <HardDrive size={14} className="check-ok" />
                    <span>Free disk space: {formatBytes(env.freeBytes)}</span>
                  </div>
                  <div className="onboarding-check-row">
                    <Sparkles size={14} className="check-ok" />
                    <span>
                      Detected backend: <strong>{env.backend.recommended.toUpperCase()}</strong> ({env.platform}/{env.arch})
                    </span>
                  </div>
                  <div className="onboarding-check-row">
                    <Server size={14} className={env.llamaServerFound ? 'check-ok' : 'check-warn'} />
                    <span>
                      {env.llamaServerFound
                        ? `llama-server ready (${env.llamaServerPath?.split(/[\\/]/).pop() ?? 'installed'})`
                        : env.llamaRelease
                          ? `llama-server not installed yet (one-click download: ~${formatBytes(env.llamaRelease.approxBytes)})`
                          : 'llama-server not found yet (external LM Studio / Ollama works too)'}
                    </span>
                  </div>
                </div>
              ) : null}

              {!loading && env && !env.llamaServerFound && env.llamaRelease && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                  {installingLlama ? (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void handleCancelLlamaInstall()}
                    >
                      Cancel Install
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleInstallLlamaOnly()}
                      disabled={busy}
                    >
                      <Download size={13} />
                      Install llama-server ({formatBytes(env.llamaRelease.approxBytes)})
                    </button>
                  )}
                  <span className="muted-note">
                    Or click Continue — it installs automatically when you pick a model.
                  </span>
                </div>
              )}

              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleUseExternal('http://127.0.0.1:1234/v1', 'LM Studio (:1234)')}
                  disabled={busy}
                >
                  Use LM Studio
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setStep(2)}
                  disabled={loading || busy}
                >
                  Continue to Model Setup
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <>
              {existingModels.length > 0 && (
                <div className="section-card">
                  <h4>Ready on Disk</h4>
                  <p className="muted-note" style={{ margin: '0 0 8px' }}>
                    Found {existingModels.length === 1 ? 'a local model' : `${existingModels.length} local models`} already saved. Start right away without re-downloading.
                  </p>
                  <div className="field-group">
                    <select
                      className="text-input"
                      value={selectedExistingModel}
                      onChange={(e) => setSelectedExistingModel(e.target.value)}
                      disabled={busy}
                    >
                      {existingModels.map((m) => (
                        <option key={m.path} value={m.path}>
                          {m.name} ({formatBytes(m.sizeBytes)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="onboarding-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleStartExistingModel()}
                      disabled={!selectedExistingModel || busy}
                    >
                      <Play size={13} />
                      {env?.llamaServerFound
                        ? 'Start Marimo'
                        : env?.llamaRelease
                          ? 'Install Runner & Start'
                          : 'Use Selected Model'}
                    </button>
                  </div>
                </div>
              )}

              <div className="section-card">
                <div className="section-title-row">
                  <h4>Download MiniCPM5-2B GGUF</h4>
                  <select
                    className="text-input"
                    style={{ width: 'auto', padding: '4px 8px', fontSize: '0.78rem' }}
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as ModelProviderId)}
                    disabled={busy}
                  >
                    <option value="huggingface">Hugging Face</option>
                    <option value="modelscope">ModelScope</option>
                  </select>
                </div>

                <div className="field-group">
                  {(runtime?.presets ?? []).map((preset) => (
                    <label key={preset.id} className="checkbox-row">
                      <input
                        type="radio"
                        name="model-preset"
                        checked={selectedPresetId === preset.id}
                        onChange={() => setSelectedPresetId(preset.id)}
                        disabled={busy}
                      />
                      <span>
                        <strong>{preset.label}</strong> — <span className="muted-note">{preset.description}</span>
                      </span>
                    </label>
                  ))}
                </div>

                {downloading && downloadProgress && (
                  <div className="download-progress-wrap">
                    <div className="download-progress-bar">
                      <div
                        className="download-progress-fill"
                        style={{ width: `${modelPct ?? 12}%` }}
                      />
                    </div>
                    <span className="muted-note">
                      {formatBytes(downloadProgress.bytesDone)}
                      {downloadProgress.bytesTotal > 0 ? ` / ${formatBytes(downloadProgress.bytesTotal)} (${modelPct}%)` : ''}
                      {' · '}resumable .part file
                    </span>
                  </div>
                )}

                {!env?.llamaServerFound && env?.llamaRelease && (
                  <p className="muted-note" style={{ margin: '0 0 8px' }}>
                    Will automatically install <code>llama-server</code> ({formatBytes(env.llamaRelease.approxBytes)}), download the model, and start it for you.
                  </p>
                )}

                {!env?.llamaServerFound && !env?.llamaRelease && (
                  <p className="muted-note" style={{ margin: '0 0 8px' }}>
                    <code>llama-server</code> is not installed yet — downloading saves the{' '}
                    <code>.gguf</code> file locally, and you will need <code>llama-server</code> (in{' '}
                    <code>data/bin/</code> or on <code>PATH</code>) or LM Studio / Ollama to run it.
                  </p>
                )}

                <div className="onboarding-actions">
                  {downloading ? (
                    <button type="button" className="btn btn-danger" onClick={() => void handleCancelDownload()}>
                      Cancel Download
                    </button>
                  ) : installingLlama ? (
                    <button type="button" className="btn btn-danger" onClick={() => void handleCancelLlamaInstall()}>
                      Cancel Install
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={existingModels.length > 0 ? 'btn' : 'btn btn-primary'}
                      onClick={() => void handleDownloadModel()}
                      disabled={busy}
                    >
                      <Download size={13} />
                      {env?.llamaServerFound || env?.llamaRelease ? 'Download & Start' : 'Download Model'}
                    </button>
                  )}
                </div>
              </div>

              <div className="section-card">
                <h4>Or Use a Local .gguf File</h4>
                <div className="field-group">
                  <input
                    className="text-input"
                    value={localModelInput}
                    onChange={(e) => setLocalModelInput(e.target.value)}
                    placeholder="/path/to/MiniCPM5-2B-Q4_K_M.gguf"
                    disabled={busy}
                  />
                </div>
                <div className="onboarding-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleRegisterAndStart()}
                    disabled={!localModelInput.trim() || busy}
                  >
                    <FolderOpen size={13} />
                    {env?.llamaServerFound || env?.llamaRelease ? 'Load & Start' : 'Register Model'}
                  </button>
                </div>
              </div>

              <div className="section-card">
                <h4>Or Connect an External Server</h4>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => void handleUseExternal('http://127.0.0.1:1234/v1', 'LM Studio (:1234)')}
                    disabled={busy}
                  >
                    LM Studio :1234
                  </button>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => void handleUseExternal('http://127.0.0.1:11434/v1', 'Ollama (:11434)')}
                    disabled={busy}
                  >
                    Ollama :11434
                  </button>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => void handleUseExternal('http://127.0.0.1:8080/v1', 'llama.cpp (:8080)')}
                    disabled={busy}
                  >
                    llama.cpp :8080
                  </button>
                </div>
              </div>
            </>
          )}

          {step === 3 && readySummary?.connected && (
            <div className="section-card" style={{ textAlign: 'center', alignItems: 'center' }}>
              <MarimoOrb state="settled" size={56} interactive={true} />
              <h4 style={{ margin: '8px 0 4px' }}>Marimo is ready</h4>
              <p className="muted-note" style={{ margin: 0 }}>
                {`${readySummary.label} · ${readySummary.endpoint}`}
              </p>
              <div className="onboarding-actions" style={{ justifyContent: 'center', marginTop: 12 }}>
                <button type="button" className="btn btn-primary" onClick={() => void handleFinish()}>
                  <Play size={13} />
                  Start Chatting
                </button>
              </div>
            </div>
          )}

          {step === 3 && !readySummary?.connected && (
            <div className="section-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                <MarimoOrb state="idle" size={40} interactive={true} />
                <div>
                  <h4 style={{ margin: 0 }}>
                    {readySummary?.reason === 'no-llama-server'
                      ? 'Model downloaded — runner needed'
                      : 'Local server not detected yet'}
                  </h4>
                  <span className="muted-note">
                    {readySummary?.reason === 'no-llama-server'
                      ? 'Weights are saved, but llama-server is not installed to launch them automatically.'
                      : `No LLM server responded at ${readySummary?.endpoint ?? 'the selected endpoint'} yet.`}
                  </span>
                </div>
              </div>

              {readySummary?.modelPath && (
                <p className="muted-note" style={{ margin: '4px 0 8px', wordBreak: 'break-all' }}>
                  Saved file: <code>{readySummary.modelPath}</code>
                </p>
              )}

              <p className="muted-note" style={{ margin: '0 0 8px' }}>
                {readySummary?.reason === 'no-llama-server'
                  ? env?.llamaRelease
                    ? 'Click Install & Start below to download the official llama-server binary automatically, or connect an external server.'
                    : 'Install llama-server (put it in data/bin/ or on PATH) and click Re-check & Start, or load this .gguf in LM Studio / Ollama and connect below.'
                  : 'Start your local server in LM Studio, Ollama, or llama.cpp, then click Re-check Connection.'}
              </p>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void handleUseExternal('http://127.0.0.1:1234/v1', 'LM Studio (:1234)')}
                  disabled={busy}
                >
                  Connect LM Studio :1234
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void handleUseExternal('http://127.0.0.1:11434/v1', 'Ollama (:11434)')}
                  disabled={busy}
                >
                  Connect Ollama :11434
                </button>
              </div>

              <div className="onboarding-actions">
                <button type="button" className="btn" onClick={() => setStep(2)} disabled={busy}>
                  Back
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleFinish()}
                  disabled={busy}
                >
                  Finish Later
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleRecheckAndConnect()}
                  disabled={busy}
                >
                  <RefreshCw size={13} className={busy ? 'spin' : undefined} />
                  {readySummary?.reason === 'no-llama-server'
                    ? env?.llamaRelease
                      ? 'Install & Start'
                      : 'Re-check & Start'
                    : 'Re-check Connection'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
