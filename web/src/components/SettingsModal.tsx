import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Play,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2,
  X
} from 'lucide-react';
import { ModalDialog } from './ModalDialog';
import { encodeQr, qrToSvgPath } from '../lib/qrCode';
import {
  cancelModelDownload,
  deleteVoiceFile,
  getEnvCheck,
  getLanStatus,
  getMcpState,
  listVoices,
  refreshMcpState,
  revokeLanDevice,
  startLanPairing,
  startManagedRuntime,
  startModelDownload,
  stopManagedRuntime,
  toggleLanMode,
  toggleMcpServer,
  updateSettings,
  uploadVoiceFile,
  type EnvCheckResult,
  type LanStatus,
  type McpServerStatus,
  type OmniStatus,
  type PublicAppSettings,
  type RuntimeMode
} from '../lib/api';
import {
  getNotificationPermission,
  playConnectChime,
  previewReminderSound,
  requestNotificationPermission,
  unlockAudio
} from '../lib/alerts';

interface SettingsModalProps {
  open: boolean;
  isLanClient: boolean;
  settings: PublicAppSettings;
  omniStatus: OmniStatus | null;
  onSettingsChange: (next: PublicAppSettings) => void;
  onRefreshStatus: () => void;
  onClose: () => void;
}

type TabId = 'runtime' | 'live' | 'lan' | 'memory' | 'mcp' | 'appearance';

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  isLanClient,
  settings,
  omniStatus,
  onSettingsChange,
  onRefreshStatus,
  onClose
}) => {
  const [tab, setTab] = useState<TabId>(isLanClient ? 'live' : 'runtime');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [env, setEnv] = useState<EnvCheckResult | null>(null);
  const [lan, setLan] = useState<LanStatus | null>(null);
  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([]);
  const [mcpToolTokens, setMcpToolTokens] = useState<number | null>(null);
  const [voices, setVoices] = useState<string[]>([]);
  const [busyMsg, setBusyMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [pinSecondsLeft, setPinSecondsLeft] = useState<number | null>(null);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getNotificationPermission()
  );

  useEffect(() => {
    const expiresAt = lan?.activePin?.expiresAt;
    if (!expiresAt) {
      setPinSecondsLeft(null);
      return;
    }
    const update = () => {
      const secs = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      setPinSecondsLeft(secs);
      if (secs === 0) {
        setLan((prev) => (prev ? { ...prev, activePin: null } : prev));
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [lan?.activePin?.expiresAt]);

  useEffect(() => {
    if (!open) return;
    setErrMsg('');
    setBusyMsg('');
    void getMcpState()
      .then((res) => {
        setMcpStatuses(res.statuses);
        setMcpToolTokens(typeof res.estimatedToolTokens === 'number' ? res.estimatedToolTokens : null);
      })
      .catch(() => {});
    if (isLanClient) {
      setTab('live');
      return;
    }
    void getEnvCheck().then(setEnv).catch(() => {});
    void getLanStatus().then(setLan).catch(() => {});
    void listVoices().then((res) => setVoices(res.voices)).catch(() => {});
  }, [open, isLanClient]);

  if (!open) return null;

  const patch = async (partial: Parameters<typeof updateSettings>[0]) => {
    setErrMsg('');
    try {
      const next = await updateSettings(partial);
      onSettingsChange(next);
      onRefreshStatus();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Could not save settings.');
    }
  };

  const handleStartRuntime = async () => {
    setErrMsg('');
    setBusyMsg('Starting llama-omni-server & initializing omni context (may take ~30-90s)…');
    try {
      await startManagedRuntime();
      onRefreshStatus();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Failed to start engine.');
    } finally {
      setBusyMsg('');
    }
  };

  const handleStopRuntime = async () => {
    setErrMsg('');
    try {
      await stopManagedRuntime();
      onRefreshStatus();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Failed to stop engine.');
    }
  };

  const handleDownloadPack = async (provider: 'huggingface' | 'modelscope') => {
    setErrMsg('');
    try {
      await startModelDownload({ provider, modelDir: settings.omniModelDir });
      onRefreshStatus();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Could not start download.');
    }
  };

  const handleToggleLan = async () => {
    setErrMsg('');
    try {
      const next = await toggleLanMode(!lan?.enabled, settings.lanPort);
      setLan(next);
      onSettingsChange({ ...settings, lanModeEnabled: next.enabled, lanPort: next.port });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Could not toggle LAN HTTPS.');
    }
  };

  const handleStartPairing = async () => {
    setErrMsg('');
    try {
      const pin = await startLanPairing();
      setLan((prev) => (prev ? { ...prev, activePin: pin } : prev));
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Could not start pairing.');
    }
  };

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const primaryLanUrl = lan?.urls?.[0] ?? '';
  const pairingQr = primaryLanUrl ? encodeQr(primaryLanUrl) : null;
  const pairingQrSvg = pairingQr ? qrToSvgPath(pairingQr, 4) : null;
  const pinCountdown =
    pinSecondsLeft !== null
      ? `${Math.floor(pinSecondsLeft / 60)}:${String(pinSecondsLeft % 60).padStart(2, '0')}`
      : null;

  const dl = omniStatus?.runtime.download;
  const dlPct =
    dl && dl.bytesTotal > 0 ? Math.min(100, Math.round((dl.bytesDone / dl.bytesTotal) * 100)) : 0;

  return (
    <ModalDialog open={open} onClose={onClose} ariaLabelledBy="settings-dialog-title" className="modal-dialog-panel">
      <div className="modal-card settings-card">
        <div className="modal-header">
          <div>
            <h2 id="settings-dialog-title">Settings</h2>
            <p className="muted-text">My Marimo · MiniCPM-o 5.5 Assistant</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <X size={18} />
          </button>
        </div>

        <div className="settings-layout">
          <nav className="settings-tabs" aria-label="Settings sections">
            {!isLanClient && (
              <button
                type="button"
                className={`tab-btn${tab === 'runtime' ? ' active' : ''}`}
                aria-current={tab === 'runtime' ? 'page' : undefined}
                onClick={() => setTab('runtime')}
              >
                Connection
              </button>
            )}
            <button
              type="button"
              className={`tab-btn${tab === 'live' ? ' active' : ''}`}
              aria-current={tab === 'live' ? 'page' : undefined}
              onClick={() => setTab('live')}
            >
              Voice &amp; Camera
            </button>
            {!isLanClient && (
              <button
                type="button"
                className={`tab-btn${tab === 'lan' ? ' active' : ''}`}
                aria-current={tab === 'lan' ? 'page' : undefined}
                onClick={() => setTab('lan')}
              >
                Phone Access
              </button>
            )}
            <button
              type="button"
              className={`tab-btn${tab === 'memory' ? ' active' : ''}`}
              aria-current={tab === 'memory' ? 'page' : undefined}
              onClick={() => setTab('memory')}
            >
              Memory &amp; Reminders
            </button>
            <button
              type="button"
              className={`tab-btn${tab === 'mcp' ? ' active' : ''}`}
              aria-current={tab === 'mcp' ? 'page' : undefined}
              onClick={() => setTab('mcp')}
            >
              Connected Tools
            </button>
            <button
              type="button"
              className={`tab-btn${tab === 'appearance' ? ' active' : ''}`}
              aria-current={tab === 'appearance' ? 'page' : undefined}
              onClick={() => setTab('appearance')}
            >
              Appearance
            </button>
          </nav>

          <div className="settings-content">
            {errMsg && <p className="form-error" role="alert">{errMsg}</p>}
            {busyMsg && <p className="inline-note">{busyMsg}</p>}

            {tab === 'runtime' && !isLanClient && (
              <div className="settings-section">
                <h3>Connection Mode</h3>
                <p className="muted-text">
                  All three modes connect to an OpenBMB <strong>MiniCPM-o 5.5</strong> backend (or a gateway using its <code>/v1/realtime</code> protocol).
                </p>
                <div className="segmented">
                  {(
                    [
                      ['external-engine', 'External Engine'],
                      ['managed', 'Managed Local'],
                      ['external-gateway', 'Gateway / API']
                    ] as Array<[RuntimeMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={settings.runtimeMode === val ? 'active' : ''}
                      onClick={() => void patch({ runtimeMode: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {settings.runtimeMode === 'external-gateway' && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="st-gw">WebSocket Gateway URL</label>
                    <input
                      id="st-gw"
                      className="text-input"
                      defaultValue={settings.omniGatewayUrl}
                      onBlur={(e) => void patch({ omniGatewayUrl: e.target.value })}
                      placeholder="ws://127.0.0.1:8066/v1/realtime"
                    />
                    <label className="field-label" htmlFor="st-key">
                      API Key {settings.hasOmniApiKey ? `(saved: ${settings.omniApiKeyPreview})` : '(optional)'}
                    </label>
                    <div className="inline-row">
                      <input
                        id="st-key"
                        type="password"
                        className="text-input"
                        value={apiKeyInput}
                        onChange={(e) => setApiKeyInput(e.target.value)}
                        placeholder="Paste key to update"
                      />
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={async () => {
                          if (!apiKeyInput.trim()) return;
                          await patch({ omniApiKey: apiKeyInput.trim() });
                          setApiKeyInput('');
                        }}
                      >
                        Save
                      </button>
                      {settings.hasOmniApiKey && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => void patch({ clearOmniApiKey: true })}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {settings.runtimeMode === 'external-engine' && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="st-eng">llama-omni-server URL</label>
                    <input
                      id="st-eng"
                      className="text-input"
                      defaultValue={settings.omniEngineUrl}
                      onBlur={(e) => void patch({ omniEngineUrl: e.target.value })}
                      placeholder="http://127.0.0.1:19095"
                    />
                  </div>
                )}

                {settings.runtimeMode === 'managed' && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="st-dir">Model pack directory (10 GGUF files)</label>
                    <input
                      id="st-dir"
                      className="text-input"
                      defaultValue={settings.omniModelDir}
                      onBlur={(e) => void patch({ omniModelDir: e.target.value })}
                    />

                    <div className="status-box">
                      <div>
                        <strong>{env?.omniBinaryFound ? 'llama-omni-server found' : 'llama-omni-server missing'}</strong>
                        <p className="muted-text">
                          {env?.omniBinaryPath || 'Run "npm run fetch:omni" to build/install.'}
                        </p>
                      </div>
                      <div className="inline-row">
                        {omniStatus?.runtime.running ? (
                          <button type="button" className="btn-secondary" onClick={handleStopRuntime}>
                            <Square size={14} /> Stop
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn-primary"
                            onClick={handleStartRuntime}
                            disabled={!env?.omniBinaryFound || !omniStatus?.modelPack.complete}
                          >
                            <Play size={14} /> Start
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="status-box">
                      <div>
                        <strong>
                          Model pack: {omniStatus?.modelPack.presentFiles ?? 0}/{omniStatus?.modelPack.totalFiles ?? 10} files
                        </strong>
                        <p className="muted-text">
                          {fmtBytes(omniStatus?.modelPack.bytesPresent ?? 0)} / {fmtBytes(omniStatus?.modelPack.bytesTotal ?? 0)}
                        </p>
                        {dl?.active && (
                          <div className="progress-wrap">
                            <div className="progress-bar" style={{ width: `${dlPct}%` }} />
                            <span className="muted-text">
                              {dl.currentFile} ({dlPct}%)
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="inline-row">
                        {dl?.active ? (
                          <button type="button" className="btn-secondary" onClick={() => void cancelModelDownload()}>
                            Cancel
                          </button>
                        ) : !omniStatus?.modelPack.complete ? (
                          <>
                            <button type="button" className="btn-primary" onClick={() => void handleDownloadPack('huggingface')}>
                              <Download size={14} /> HuggingFace
                            </button>
                            <button type="button" className="btn-secondary" onClick={() => void handleDownloadPack('modelscope')}>
                              ModelScope
                            </button>
                          </>
                        ) : (
                          <span className="ok-badge"><Check size={14} /> Complete</span>
                        )}
                      </div>
                    </div>

                    <details className="advanced-details">
                      <summary>Advanced engine settings</summary>
                      <div className="inline-grid-2">
                        <div>
                          <label className="field-label" htmlFor="st-ncmoe">CPU memory offload (-ncmoe)</label>
                          <input
                            id="st-ncmoe"
                            type="number"
                            min={0}
                            max={64}
                            className="text-input"
                            placeholder={String(env?.hardware.recommendedMoeCpuLayers ?? 35)}
                            defaultValue={settings.omniMoeCpuLayers ?? ''}
                            onBlur={(e) => {
                              const raw = e.target.value.trim();
                              void patch({ omniMoeCpuLayers: raw === '' ? null : Number(raw) });
                            }}
                          />
                        </div>
                        <div>
                          <label className="field-label" htmlFor="st-port">Local server port</label>
                          <input
                            id="st-port"
                            type="number"
                            min={1024}
                            max={65535}
                            className="text-input"
                            defaultValue={settings.managedEnginePort}
                            onBlur={(e) => void patch({ managedEnginePort: Number(e.target.value) })}
                          />
                        </div>
                      </div>
                      <div className="field-stack" style={{ marginTop: 10 }}>
                        <label className="field-label" htmlFor="st-ctx">Context window (-c)</label>
                        <select
                          id="st-ctx"
                          className="text-input"
                          value={settings.omniContextSize}
                          onChange={(e) => void patch({ omniContextSize: Number(e.target.value) })}
                        >
                          <option value={8192}>8,192 tokens (saves VRAM on 12 GB GPUs)</option>
                          <option value={12288}>12,288 tokens</option>
                          <option value={16384}>16,384 tokens (default)</option>
                          <option value={24576}>24,576 tokens</option>
                          <option value={32768}>32,768 tokens (high VRAM)</option>
                        </select>
                      </div>
                    </details>
                  </div>
                )}
              </div>
            )}

            {tab === 'live' && (
              <div className="settings-section">
                <h3>Voice &amp; Speech</h3>
                <div className="field-stack">
                  <label className="field-label">Reply &amp; voice language</label>
                  <div className="segmented">
                    {(
                      [
                        ['en', 'English'],
                        ['zh', 'Chinese (中文)'],
                        ['auto', 'Auto-match']
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={(settings.omniLanguage ?? 'en') === val ? 'active' : ''}
                        onClick={() => void patch({ omniLanguage: val })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <p className="muted-text">
                    Applies to new conversations. End and restart an active call after changing language.
                  </p>
                </div>

                <label className="toggle-row">
                  <div>
                    <strong>Speak replies aloud</strong>
                    <span className="muted-text">Turn off for silent live captions only.</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.omniUseTts ?? true}
                    onChange={(e) => void patch({ omniUseTts: e.target.checked })}
                  />
                </label>

                <div className="field-stack">
                  <label className="field-label" htmlFor="st-vol">
                    Voice output volume ({settings.omniOutputVolume ?? 100}%)
                  </label>
                  <input
                    id="st-vol"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={settings.omniOutputVolume ?? 100}
                    onChange={(e) => void patch({ omniOutputVolume: Number(e.target.value) })}
                  />
                </div>

                <label className="toggle-row">
                  <div>
                    <strong>Connection ready sound</strong>
                    <span className="muted-text">Play a gentle chime once the live channel finishes opening.</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.omniConnectSound ?? true}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      void patch({ omniConnectSound: enabled });
                      if (enabled) {
                        void unlockAudio().then((ok) => {
                          if (ok) void playConnectChime(settings.omniOutputVolume ?? 100);
                        });
                      }
                    }}
                  />
                </label>

                {!isLanClient && (
                  <div className="field-stack">
                    <label className="field-label" htmlFor="st-voice">Reference voice (.wav)</label>
                    <select
                      id="st-voice"
                      className="text-input"
                      value={settings.omniVoiceFile || ''}
                      onChange={(e) => void patch({ omniVoiceFile: e.target.value })}
                    >
                      <option value="">Default MiniCPM-o 5.5 voice</option>
                      {voices.map((v) => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                    <div className="inline-row">
                      <label className="btn-secondary btn-sm">
                        Upload .wav sample
                        <input
                          type="file"
                          accept=".wav,audio/wav"
                          hidden
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            e.target.value = '';
                            if (!file) return;
                            setErrMsg('');
                            try {
                              const up = await uploadVoiceFile(file);
                              const refreshed = await listVoices();
                              setVoices(refreshed.voices);
                              await patch({ omniVoiceFile: up.filename });
                            } catch (err) {
                              setErrMsg(err instanceof Error ? err.message : 'Upload failed.');
                            }
                          }}
                        />
                      </label>
                      {settings.omniVoiceFile && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={async () => {
                            await deleteVoiceFile(settings.omniVoiceFile);
                            const refreshed = await listVoices();
                            setVoices(refreshed.voices);
                            await patch({ omniVoiceFile: '' });
                          }}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                    <p className="muted-text">
                      Custom voice cloning works in <strong>External Engine</strong> (direct <code>:19095</code>) or <strong>Managed Local</strong> mode. External Python gateways (<code>:8066</code>) ignore custom voice clips and always use the built-in voice.
                    </p>
                  </div>
                )}

                <h3>Camera &amp; Screen</h3>
                <p className="muted-text">
                  Shares a snapshot every second so Marimo can see what you&apos;re looking at.
                </p>

                <label className="toggle-row">
                  <div>
                    <strong>Turn on camera by default</strong>
                    <span className="muted-text">Start new calls with camera enabled instead of voice-only.</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.omniVisionEnabled}
                    onChange={(e) => void patch({ omniVisionEnabled: e.target.checked })}
                  />
                </label>

                <label className="toggle-row">
                  <div>
                    <strong>Let Marimo use tools (beta)</strong>
                    <span className="muted-text">
                      Allows Marimo to check reminders, notes, and connected apps while talking. Best on faster GPUs or hosted servers.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.omniFcEnabled}
                    onChange={(e) => void patch({ omniFcEnabled: e.target.checked })}
                  />
                </label>
                {settings.runtimeMode === 'managed' &&
                  omniStatus?.runtime.running &&
                  omniStatus.runtime.fcMode !== settings.omniFcEnabled && (
                    <p className="inline-note">
                      Restart the managed engine in <strong>Settings → Connection</strong> to apply this tool-calling change.
                    </p>
                  )}
              </div>
            )}

            {tab === 'lan' && !isLanClient && (
              <div className="settings-section">
                <h3>Use on your phone</h3>
                <p className="muted-text">
                  Lets your phone connect securely on the same Wi-Fi network so you can use its mic and camera.
                </p>

                <label className="toggle-row">
                  <div>
                    <strong>Allow phone connection on this Wi-Fi</strong>
                    <span className="muted-text">Protected with a one-time 6-digit code</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(lan?.enabled)}
                    onChange={() => void handleToggleLan()}
                  />
                </label>

                {lan?.enabled && (
                  <>
                    <div className="status-box lan-qr-box">
                      {pairingQrSvg && (
                        <div className="qr-frame" aria-label={`QR code for ${primaryLanUrl}`}>
                          <svg
                            viewBox={pairingQrSvg.viewBox}
                            width="116"
                            height="116"
                            shapeRendering="crispEdges"
                            role="img"
                            aria-label="Scan to open My Marimo on your phone"
                          >
                            <rect width="100%" height="100%" fill="#ffffff" />
                            <path d={pairingQrSvg.d} fill="#142318" />
                          </svg>
                        </div>
                      )}
                      <div className="lan-url-col">
                        <strong><Smartphone size={14} aria-hidden="true" /> Open on your phone</strong>
                        {lan.urls.map((u, idx) => (
                          <div key={u} className="inline-row">
                            <p className="mono-url">{u}</p>
                            {idx === 0 && (
                              <button
                                type="button"
                                className="btn-ghost btn-sm"
                                onClick={() => void handleCopyUrl(u)}
                              >
                                {copiedUrl ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                                {copiedUrl ? 'Copied' : 'Copy'}
                              </button>
                            )}
                          </div>
                        ))}
                        <details className="advanced-details">
                          <summary>Why does my phone show a security warning?</summary>
                          <p className="muted-text">
                            Because My Marimo runs privately on your home Wi-Fi instead of the public internet, it creates a local certificate that your phone doesn&apos;t recognize yet. You only need to continue past it once:
                          </p>
                          <ul className="cert-steps">
                            <li><strong>iPhone / Safari:</strong> Tap <em>Show Details</em> → <em>visit this website</em> → <em>Visit Website</em>.</li>
                            <li><strong>Android / Chrome:</strong> Tap <em>Advanced</em> → <em>Proceed to address (unsafe)</em>.</li>
                          </ul>
                        </details>
                      </div>
                    </div>

                    <div className="status-box">
                      <div>
                        <strong><ShieldCheck size={14} aria-hidden="true" /> Pairing code</strong>
                        {lan.activePin ? (
                          <div className="inline-row">
                            <p className="big-pin">{lan.activePin.pin}</p>
                            {pinCountdown && (
                              <span className="muted-text tabular-nums">Expires in {pinCountdown}</span>
                            )}
                          </div>
                        ) : (
                          <p className="muted-text">Generate a one-time 6-digit code valid for 5 minutes.</p>
                        )}
                      </div>
                      <button type="button" className="btn-primary" onClick={handleStartPairing}>
                        {lan.activePin ? 'New code' : 'Start pairing'}
                      </button>
                    </div>

                    <h4>Paired Devices</h4>
                    {lan.devices.length === 0 ? (
                      <p className="muted-text">No phones or tablets paired yet.</p>
                    ) : (
                      <div className="device-list">
                        {lan.devices.map((d) => (
                          <div key={d.id} className="device-row">
                            <div>
                              <strong>{d.name}</strong>
                              <span className="muted-text">Last seen {new Date(d.lastSeenAt).toLocaleString()}</span>
                            </div>
                            <button
                              type="button"
                              className="icon-btn danger"
                              aria-label={`Revoke ${d.name}`}
                              onClick={async () => {
                                await revokeLanDevice(d.id);
                                setLan(await getLanStatus());
                              }}
                            >
                              <Trash2 size={15} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {tab === 'memory' && (
              <div className="settings-section">
                <h3>Reflection &amp; Reminders</h3>
                <label className="field-label">Learning update mode</label>
                <div className="segmented">
                  {(
                    [
                      ['review', 'Review first'],
                      ['auto-summary', 'Auto-apply'],
                      ['quiet', 'Quiet']
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={settings.growthFeedbackMode === val ? 'active' : ''}
                      onClick={() => void patch({ growthFeedbackMode: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <label className="field-label">Reflection detail</label>
                <div className="segmented">
                  {(
                    [
                      ['concise', 'Concise'],
                      ['detailed', 'Detailed']
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={(settings.reflectionDetail ?? 'concise') === val ? 'active' : ''}
                      onClick={() => void patch({ reflectionDetail: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <label className="toggle-row">
                  <div>
                    <strong>Reminder alerts</strong>
                    <span className="muted-text">Notify when a scheduled reminder is due.</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.reminderAlertsEnabled}
                    onChange={(e) => void patch({ reminderAlertsEnabled: e.target.checked })}
                  />
                </label>

                <label className="toggle-row">
                  <div>
                    <strong>Mute alert chime</strong>
                    <span className="muted-text">Visual banner only (always silent during live voice calls).</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.muteReminderSound}
                    onChange={(e) => void patch({ muteReminderSound: e.target.checked })}
                  />
                </label>

                <div className="field-stack">
                  <label className="field-label" htmlFor="st-notif-sound">Alert sound</label>
                  <div className="inline-row">
                    <select
                      id="st-notif-sound"
                      className="text-input"
                      value={settings.notificationSound}
                      onChange={(e) =>
                        void patch({
                          notificationSound: e.target.value as PublicAppSettings['notificationSound']
                        })
                      }
                    >
                      <option value="chime">Chime</option>
                      <option value="bell">Bell</option>
                      <option value="soft-ping">Soft ping</option>
                      <option value="none">None</option>
                    </select>
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      disabled={settings.notificationSound === 'none'}
                      onClick={() =>
                        void previewReminderSound(settings.notificationSound, settings.notificationVolume)
                      }
                    >
                      Preview
                    </button>
                  </div>
                </div>

                <div className="field-stack">
                  <label className="field-label" htmlFor="st-notif-vol">
                    Alert volume ({settings.notificationVolume}%)
                  </label>
                  <input
                    id="st-notif-vol"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={settings.notificationVolume}
                    onChange={(e) => void patch({ notificationVolume: Number(e.target.value) })}
                  />
                </div>

                {notifPermission !== 'unsupported' && (
                  <div className="status-box">
                    <div>
                      <strong>Browser notifications</strong>
                      <p className="muted-text">
                        {notifPermission === 'granted'
                          ? 'Enabled for due reminders when not in a live call.'
                          : notifPermission === 'denied'
                            ? 'Blocked in browser site settings.'
                            : 'Allow desktop/mobile notifications when reminders come due.'}
                      </p>
                    </div>
                    {notifPermission === 'default' && (
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        onClick={async () => {
                          const next = await requestNotificationPermission();
                          setNotifPermission(next);
                        }}
                      >
                        Enable
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {tab === 'mcp' && (
              <div className="settings-section">
                <div className="section-head">
                  <h3>Connected Tools</h3>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={async () => {
                      setErrMsg('');
                      try {
                        const res = await refreshMcpState();
                        setMcpStatuses(res.statuses);
                        setMcpToolTokens(typeof res.estimatedToolTokens === 'number' ? res.estimatedToolTokens : null);
                      } catch (err) {
                        setErrMsg(err instanceof Error ? err.message : 'Could not refresh tools.');
                      }
                    }}
                  >
                    <RefreshCw size={14} /> Refresh
                  </button>
                </div>
                <p className="muted-text">
                  Toggle connected tool servers below. Active tools are available when <strong>Let Marimo use tools</strong> is enabled in Voice &amp; Camera.
                </p>
                {mcpToolTokens !== null && (
                  <p className={mcpToolTokens > 1500 ? 'inline-note' : 'muted-text'}>
                    Estimated live tool-schema budget: <strong>~{mcpToolTokens.toLocaleString()} tokens</strong>
                    {mcpToolTokens > 1500
                      ? ' — large toolsets can slow live voice startup on 12 GB GPUs.'
                      : ' (compact for live voice).'}
                  </p>
                )}
                <details className="advanced-details">
                  <summary>Advanced setup (MCP config)</summary>
                  <p className="muted-text">
                    {isLanClient ? (
                      <>
                        Adding or editing Model Context Protocol servers in <code>data/mcp.json</code> is done on the host machine. You can toggle and refresh existing servers here.
                      </>
                    ) : (
                      <>
                        Configure Model Context Protocol servers in <code>data/mcp.json</code>, then press Refresh.
                      </>
                    )}
                  </p>
                </details>
                {mcpStatuses.length === 0 ? (
                  <p className="muted-text">No connected tools configured yet.</p>
                ) : (
                  <div className="device-list">
                    {mcpStatuses.map((s) => (
                      <div key={s.id} className="device-row">
                        <div>
                          <strong>{s.name}</strong>
                          <span className="muted-text">
                            {s.connected
                              ? `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`
                              : s.error || 'Disconnected'}
                          </span>
                        </div>
                        <input
                          type="checkbox"
                          aria-label={`Enable ${s.name}`}
                          checked={s.enabled}
                          onChange={async (e) => {
                            setErrMsg('');
                            try {
                              const res = await toggleMcpServer(s.id, e.target.checked);
                              setMcpStatuses(res.statuses);
                              setMcpToolTokens(typeof res.estimatedToolTokens === 'number' ? res.estimatedToolTokens : null);
                            } catch (err) {
                              setErrMsg(err instanceof Error ? err.message : 'Could not update tool server.');
                            }
                          }}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === 'appearance' && (
              <div className="settings-section">
                <h3>Theme</h3>
                <div className="segmented">
                  <button
                    type="button"
                    className={settings.theme === 'light' ? 'active' : ''}
                    onClick={() => void patch({ theme: 'light' })}
                  >
                    Light Moss
                  </button>
                  <button
                    type="button"
                    className={settings.theme === 'dark-moss' ? 'active' : ''}
                    onClick={() => void patch({ theme: 'dark-moss' })}
                  >
                    Dark Moss
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
