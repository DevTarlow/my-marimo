import React, { useEffect, useState } from 'react';
import {
  Check,
  Download,
  Play,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2,
  X
} from 'lucide-react';
import {
  cancelModelDownload,
  deleteVoiceFile,
  getEnvCheck,
  getLanStatus,
  getMcpState,
  listVoices,
  refreshMcpState,
  revokeLanDevice,
  saveMcpState,
  startLanPairing,
  startManagedRuntime,
  startModelDownload,
  stopManagedRuntime,
  toggleLanMode,
  updateSettings,
  uploadVoiceFile,
  type EnvCheckResult,
  type LanStatus,
  type McpConfig,
  type McpServerStatus,
  type OmniGatewayDialect,
  type OmniStatus,
  type PublicAppSettings,
  type RuntimeMode
} from '../lib/api';
import { playConnectChime, unlockAudio } from '../lib/alerts';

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
  const [mcpConfig, setMcpConfig] = useState<McpConfig>({ servers: [] });
  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([]);
  const [voices, setVoices] = useState<string[]>([]);
  const [busyMsg, setBusyMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    if (!open) return;
    setErrMsg('');
    setBusyMsg('');
    if (isLanClient) {
      setTab('live');
      return;
    }
    void getEnvCheck().then(setEnv).catch(() => {});
    void getLanStatus().then(setLan).catch(() => {});
    void listVoices().then((res) => setVoices(res.voices)).catch(() => {});
    void getMcpState()
      .then((res) => {
        setMcpConfig(res.config);
        setMcpStatuses(res.statuses);
      })
      .catch(() => {});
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

  const dl = omniStatus?.runtime.download;
  const dlPct =
    dl && dl.bytesTotal > 0 ? Math.min(100, Math.round((dl.bytesDone / dl.bytesTotal) * 100)) : 0;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Settings">
      <div className="modal-card settings-card">
        <div className="modal-header">
          <div>
            <h2>Settings</h2>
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
                onClick={() => setTab('runtime')}
              >
                Backend &amp; Models
              </button>
            )}
            <button
              type="button"
              className={`tab-btn${tab === 'live' ? ' active' : ''}`}
              onClick={() => setTab('live')}
            >
              Audio &amp; Video
            </button>
            {!isLanClient && (
              <button
                type="button"
                className={`tab-btn${tab === 'lan' ? ' active' : ''}`}
                onClick={() => setTab('lan')}
              >
                Phone / LAN
              </button>
            )}
            <button
              type="button"
              className={`tab-btn${tab === 'memory' ? ' active' : ''}`}
              onClick={() => setTab('memory')}
            >
              Memory &amp; Alerts
            </button>
            {!isLanClient && (
              <button
                type="button"
                className={`tab-btn${tab === 'mcp' ? ' active' : ''}`}
                onClick={() => setTab('mcp')}
              >
                MCP Tools
              </button>
            )}
            <button
              type="button"
              className={`tab-btn${tab === 'appearance' ? ' active' : ''}`}
              onClick={() => setTab('appearance')}
            >
              Appearance
            </button>
          </nav>

          <div className="settings-content">
            {errMsg && <p className="form-error">{errMsg}</p>}
            {busyMsg && <p className="inline-note">{busyMsg}</p>}

            {tab === 'runtime' && !isLanClient && (
              <div className="settings-section">
                <h3>Connection Mode</h3>
                <p className="muted-text">
                  All three modes connect to an OpenBMB <strong>MiniCPM-o 5.5</strong> backend (or a gateway using its <code>/v1/realtime</code> protocol). Gateway / API mode can instead serve a llama.cpp omni model such as LFM3-Omni-2B when the <strong>llama.cpp realtime</strong> gateway protocol is selected below.
                </p>
                <div className="segmented">
                  {(
                    [
                      ['external-gateway', 'Gateway / API'],
                      ['external-engine', 'External Engine'],
                      ['managed', 'Managed Local']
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
                    <label className="field-label">Gateway protocol</label>
                    <div className="segmented">
                      {(
                        [
                          ['minicpm', 'MiniCPM-o gateway'],
                          ['llama-realtime', 'llama.cpp realtime (LFM3-Omni)']
                        ] as Array<[OmniGatewayDialect, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={(settings.omniGatewayDialect ?? 'minicpm') === val ? 'active' : ''}
                          onClick={() => void patch({ omniGatewayDialect: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <p className="muted-text">
                      llama.cpp realtime serves models such as LiquidAI LFM3-Omni-2B from
                      a <code>llama serve</code> <code>/v1/realtime</code> endpoint. Voice is
                      turn-based there: no video, tool calls, or custom voice clips.
                    </p>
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

                    <div className="inline-grid-2">
                      <div>
                        <label className="field-label" htmlFor="st-ncmoe">MoE CPU layers (-ncmoe)</label>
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
                        <label className="field-label" htmlFor="st-port">Managed engine port</label>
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

                <h3>Vision</h3>
                <p className="muted-text">
                  Captures 1 frame per 1-second audio unit to stay in sync with MiniCPM-o 5.5.
                </p>

                <label className="toggle-row">
                  <div>
                    <strong>Enable live vision by default</strong>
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
                    <strong>Function calling (experimental)</strong>
                    <span className="muted-text">
                      Off by default. Exposes built-in and active MCP tools in both live voice calls and typed text chat. May stutter speech on 12 GB cards or laptops.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.omniFcEnabled}
                    onChange={(e) => void patch({ omniFcEnabled: e.target.checked })}
                  />
                </label>
              </div>
            )}

            {tab === 'lan' && !isLanClient && (
              <div className="settings-section">
                <h3>Phone / Local Network (HTTPS)</h3>
                <p className="muted-text">
                  Opens a self-signed HTTPS listener so your phone can use microphone and camera on the same Wi-Fi network.
                </p>

                <label className="toggle-row">
                  <div>
                    <strong>Enable LAN HTTPS access</strong>
                    <span className="muted-text">Port {settings.lanPort} · requires 6-digit PIN pairing</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(lan?.enabled)}
                    onChange={() => void handleToggleLan()}
                  />
                </label>

                {lan?.enabled && (
                  <>
                    <div className="status-box">
                      <div>
                        <strong><Smartphone size={14} /> Open on your phone</strong>
                        {lan.urls.map((u) => (
                          <p key={u} className="mono-url">{u}</p>
                        ))}
                        <p className="muted-text">Accept the local self-signed certificate warning once in your mobile browser.</p>
                      </div>
                    </div>

                    <div className="status-box">
                      <div>
                        <strong><ShieldCheck size={14} /> Device pairing PIN</strong>
                        {lan.activePin ? (
                          <p className="big-pin">{lan.activePin.pin}</p>
                        ) : (
                          <p className="muted-text">Generate a single-use 6-digit PIN valid for 5 minutes.</p>
                        )}
                      </div>
                      <button type="button" className="btn-primary" onClick={handleStartPairing}>
                        {lan.activePin ? 'New PIN' : 'Start pairing'}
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

                <label className="toggle-row">
                  <div>
                    <strong>Reminder alerts</strong>
                    <span className="muted-text">Notify when scheduled @YYYY-MM-DD HH:MM reminders are due.</span>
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
              </div>
            )}

            {tab === 'mcp' && !isLanClient && (
              <div className="settings-section">
                <div className="section-head">
                  <h3>MCP Servers</h3>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={async () => {
                      const res = await refreshMcpState();
                      setMcpConfig(res.config);
                      setMcpStatuses(res.statuses);
                    }}
                  >
                    <RefreshCw size={14} /> Refresh
                  </button>
                </div>
                <p className="muted-text">
                  Edit <code>data/mcp.json</code> or toggle servers below. Active MCP tools are exposed in live calls and typed text chat when <strong>Function calling</strong> is enabled.
                </p>
                {mcpStatuses.length === 0 ? (
                  <p className="muted-text">No MCP servers configured yet.</p>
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
                          checked={s.enabled}
                          onChange={async (e) => {
                            const nextServers = mcpConfig.servers.map((srv) =>
                              srv.id === s.id ? { ...srv, enabled: e.target.checked } : srv
                            );
                            const res = await saveMcpState({ servers: nextServers });
                            setMcpConfig(res.config);
                            setMcpStatuses(res.statuses);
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
    </div>
  );
};
