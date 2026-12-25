import React, { useEffect, useState } from 'react';
import { Check, Copy, Download, Play, Plus, RefreshCw, Square, Trash2, Upload, Volume2, X } from 'lucide-react';
import {
  clearTrainingData,
  deleteAdapter,
  getLlmStatus,
  getMcpState,
  getRuntimeStatus,
  getTrainingExportUrl,
  getTrainingStats,
  installLlamaServer,
  refreshMcp,
  reloadManagedAdapters,
  saveMcpConfig,
  setRuntimeMode,
  startManagedRuntime,
  stopManagedRuntime,
  updateSettings,
  uploadAdapterGguf,
  type AdapterListItem,
  type AppSettings,
  type GrowthFeedbackMode,
  type LlamaInstallProgress,
  type LlmStatus,
  type McpServerConfig,
  type McpStateResponse,
  type NotificationSound,
  type ReflectionDetailLevel,
  type RuntimeStatusResponse,
  type TrainingStats
} from '../lib/api';
import { previewReminderSound } from '../lib/alerts';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  onClose: () => void;
  onSettingsUpdated: (next: AppSettings) => void;
  onStatusUpdated: (status: LlmStatus) => void;
  onOpenSetupGuide?: () => void;
}

function parseKeyValueLines(raw: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      result[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  onClose,
  onSettingsUpdated,
  onStatusUpdated,
  onOpenSetupGuide
}) => {
  const [endpoint, setEndpoint] = useState(settings.endpoint);
  const [model, setModel] = useState(settings.model);
  const [contextLimitStr, setContextLimitStr] = useState(String(settings.contextLimitTokens));
  const [enableThinking, setEnableThinking] = useState(settings.enableThinking);
  const [noThinkPrefill, setNoThinkPrefill] = useState(settings.noThinkPrefill);
  const [theme, setTheme] = useState<'light' | 'dark-moss'>(settings.theme);
  const [growthFeedbackMode, setGrowthFeedbackMode] = useState<GrowthFeedbackMode>(
    settings.growthFeedbackMode
  );
  const [reflectionDetail, setReflectionDetail] = useState<ReflectionDetailLevel>(
    settings.reflectionDetail
  );
  const [devFineTuneCapture, setDevFineTuneCapture] = useState(settings.devFineTuneCapture);
  const [activeLoraAdapter, setActiveLoraAdapter] = useState(settings.activeLoraAdapter);
  const [trainingStats, setTrainingStats] = useState<TrainingStats | null>(null);
  const [confirmClearTraining, setConfirmClearTraining] = useState(false);
  const [copiedLoraCmd, setCopiedLoraCmd] = useState(false);
  const [runtimeState, setRuntimeState] = useState<RuntimeStatusResponse | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [llamaInstallProgress, setLlamaInstallProgress] = useState<LlamaInstallProgress | null>(null);
  const [selectedModelPath, setSelectedModelPath] = useState(settings.managedModelPath);
  const [adapterError, setAdapterError] = useState<string | null>(null);
  const [adapterUploading, setAdapterUploading] = useState(false);
  const [reminderAlertsEnabled, setReminderAlertsEnabled] = useState(settings.reminderAlertsEnabled);
  const [muteReminderSound, setMuteReminderSound] = useState(settings.muteReminderSound);
  const [notificationSound, setNotificationSound] = useState<NotificationSound>(
    settings.notificationSound
  );
  const [notificationVolume, setNotificationVolume] = useState<number>(settings.notificationVolume);
  const [useCustomSampling, setUseCustomSampling] = useState(settings.useCustomSampling);
  const [temperatureStr, setTemperatureStr] = useState(
    settings.samplingOverrides.temperature !== undefined
      ? String(settings.samplingOverrides.temperature)
      : ''
  );
  const [topPStr, setTopPStr] = useState(
    settings.samplingOverrides.top_p !== undefined ? String(settings.samplingOverrides.top_p) : ''
  );
  const [topKStr, setTopKStr] = useState(
    settings.samplingOverrides.top_k !== undefined ? String(settings.samplingOverrides.top_k) : ''
  );
  const [minPStr, setMinPStr] = useState(
    settings.samplingOverrides.min_p !== undefined ? String(settings.samplingOverrides.min_p) : ''
  );
  const [presencePenaltyStr, setPresencePenaltyStr] = useState(
    settings.samplingOverrides.presence_penalty !== undefined
      ? String(settings.samplingOverrides.presence_penalty)
      : ''
  );
  const [repetitionPenaltyStr, setRepetitionPenaltyStr] = useState(
    settings.samplingOverrides.repetition_penalty !== undefined
      ? String(settings.samplingOverrides.repetition_penalty)
      : ''
  );

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const [mcpState, setMcpState] = useState<McpStateResponse | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);

  const [showAddServer, setShowAddServer] = useState(false);
  const [newName, setNewName] = useState('');
  const [newTransport, setNewTransport] = useState<'stdio' | 'http'>('stdio');
  const [newCommand, setNewCommand] = useState('');
  const [newArgs, setNewArgs] = useState('');
  const [newEnv, setNewEnv] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [newHeaders, setNewHeaders] = useState('');
  const [newRequireConfirm, setNewRequireConfirm] = useState(true);

  useEffect(() => {
    if (!open) return;
    setEndpoint(settings.endpoint);
    setModel(settings.model);
    setContextLimitStr(String(settings.contextLimitTokens));
    setEnableThinking(settings.enableThinking);
    setNoThinkPrefill(settings.noThinkPrefill);
    setTheme(settings.theme);
    setGrowthFeedbackMode(settings.growthFeedbackMode);
    setReflectionDetail(settings.reflectionDetail);
    setDevFineTuneCapture(settings.devFineTuneCapture);
    setActiveLoraAdapter(settings.activeLoraAdapter);
    setConfirmClearTraining(false);
    setCopiedLoraCmd(false);
    setReminderAlertsEnabled(settings.reminderAlertsEnabled);
    setMuteReminderSound(settings.muteReminderSound);
    setNotificationSound(settings.notificationSound);
    setNotificationVolume(settings.notificationVolume);
    setUseCustomSampling(settings.useCustomSampling);
    setTemperatureStr(
      settings.samplingOverrides.temperature !== undefined
        ? String(settings.samplingOverrides.temperature)
        : ''
    );
    setTopPStr(
      settings.samplingOverrides.top_p !== undefined ? String(settings.samplingOverrides.top_p) : ''
    );
    setTopKStr(
      settings.samplingOverrides.top_k !== undefined ? String(settings.samplingOverrides.top_k) : ''
    );
    setMinPStr(
      settings.samplingOverrides.min_p !== undefined ? String(settings.samplingOverrides.min_p) : ''
    );
    setPresencePenaltyStr(
      settings.samplingOverrides.presence_penalty !== undefined
        ? String(settings.samplingOverrides.presence_penalty)
        : ''
    );
    setRepetitionPenaltyStr(
      settings.samplingOverrides.repetition_penalty !== undefined
        ? String(settings.samplingOverrides.repetition_penalty)
        : ''
    );
    setTestResult(null);
    setMcpError(null);
    setRuntimeError(null);
    setAdapterError(null);
    setSelectedModelPath(settings.managedModelPath);

    getMcpState()
      .then(setMcpState)
      .catch((err) => setMcpError(err instanceof Error ? err.message : String(err)));

    getTrainingStats()
      .then(setTrainingStats)
      .catch(() => setTrainingStats(null));

    getRuntimeStatus()
      .then((rs) => {
        setRuntimeState(rs);
        if (!settings.managedModelPath && rs.models.length > 0) {
          setSelectedModelPath(rs.models[0].path);
        }
      })
      .catch(() => setRuntimeState(null));
  }, [open, settings]);

  if (!open) return null;

  const parseOptNumber = (val: string): number | undefined => {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : undefined;
  };

  const buildSettingsPayload = (): Partial<AppSettings> => {
    const samplingOverrides: AppSettings['samplingOverrides'] = {};
    if (useCustomSampling) {
      const t = parseOptNumber(temperatureStr);
      const tp = parseOptNumber(topPStr);
      const tk = parseOptNumber(topKStr);
      const mp = parseOptNumber(minPStr);
      const pp = parseOptNumber(presencePenaltyStr);
      const rp = parseOptNumber(repetitionPenaltyStr);
      if (t !== undefined) samplingOverrides.temperature = t;
      if (tp !== undefined) samplingOverrides.top_p = tp;
      if (tk !== undefined) samplingOverrides.top_k = tk;
      if (mp !== undefined) samplingOverrides.min_p = mp;
      if (pp !== undefined) samplingOverrides.presence_penalty = pp;
      if (rp !== undefined) samplingOverrides.repetition_penalty = rp;
    }

    const parsedCtx = parseOptNumber(contextLimitStr);

    return {
      endpoint,
      model,
      ...(parsedCtx !== undefined ? { contextLimitTokens: parsedCtx } : {}),
      enableThinking,
      noThinkPrefill,
      theme,
      growthFeedbackMode,
      reflectionDetail,
      useCustomSampling,
      samplingOverrides
    };
  };

  const handleThemeChange = async (nextTheme: 'light' | 'dark-moss') => {
    setTheme(nextTheme);
    try {
      const updated = await updateSettings({ theme: nextTheme });
      onSettingsUpdated(updated);
    } catch {
      // keep optimistic selection if save fails
    }
  };

  const handleGrowthUpdate = async (
    patch: Partial<Pick<AppSettings, 'growthFeedbackMode' | 'reflectionDetail'>>
  ) => {
    if (patch.growthFeedbackMode !== undefined) {
      setGrowthFeedbackMode(patch.growthFeedbackMode);
    }
    if (patch.reflectionDetail !== undefined) {
      setReflectionDetail(patch.reflectionDetail);
    }
    try {
      const updated = await updateSettings(patch);
      onSettingsUpdated(updated);
    } catch {
      // keep optimistic selection if save fails
    }
  };

  const handleNotificationUpdate = async (
    patch: Partial<
      Pick<
        AppSettings,
        'reminderAlertsEnabled' | 'muteReminderSound' | 'notificationSound' | 'notificationVolume'
      >
    >
  ) => {
    if (patch.reminderAlertsEnabled !== undefined) {
      setReminderAlertsEnabled(patch.reminderAlertsEnabled);
    }
    if (patch.muteReminderSound !== undefined) {
      setMuteReminderSound(patch.muteReminderSound);
    }
    if (patch.notificationSound !== undefined) {
      setNotificationSound(patch.notificationSound);
    }
    if (patch.notificationVolume !== undefined) {
      setNotificationVolume(patch.notificationVolume);
    }
    try {
      const updated = await updateSettings(patch);
      onSettingsUpdated(updated);
    } catch {
      // keep optimistic selection if save fails
    }
  };

  const handleDevUpdate = async (
    patch: Partial<Pick<AppSettings, 'devFineTuneCapture' | 'activeLoraAdapter'>>
  ) => {
    if (patch.devFineTuneCapture !== undefined) {
      setDevFineTuneCapture(patch.devFineTuneCapture);
    }
    if (patch.activeLoraAdapter !== undefined) {
      setActiveLoraAdapter(patch.activeLoraAdapter);
    }
    try {
      const updated = await updateSettings(patch);
      onSettingsUpdated(updated);
    } catch {
      // keep optimistic selection if save fails
    }
  };

  const handleRuntimeModeSwitch = async (nextMode: 'external' | 'managed') => {
    setRuntimeError(null);
    setRuntimeBusy(true);
    try {
      const resp = await setRuntimeMode(nextMode);
      onSettingsUpdated(resp.settings);
      const refreshed = await getRuntimeStatus();
      setRuntimeState(refreshed);
      const status = await getLlmStatus();
      onStatusUpdated(status);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRuntimeBusy(false);
    }
  };

  const handleStartManaged = async () => {
    setRuntimeError(null);
    setRuntimeBusy(true);
    try {
      const resp = await startManagedRuntime(selectedModelPath || undefined);
      setEndpoint(resp.settings.endpoint);
      onSettingsUpdated(resp.settings);
      const refreshed = await getRuntimeStatus();
      setRuntimeState(refreshed);
      const status = await getLlmStatus();
      onStatusUpdated(status);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRuntimeBusy(false);
    }
  };

  const handleInstallLlamaServer = async () => {
    setRuntimeError(null);
    setRuntimeBusy(true);
    setLlamaInstallProgress({ active: true, phase: 'start', bytesDone: 0, bytesTotal: 0 });
    try {
      await installLlamaServer({ backend: 'auto' }, (p) => setLlamaInstallProgress(p));
      const refreshed = await getRuntimeStatus();
      setRuntimeState(refreshed);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRuntimeBusy(false);
      setLlamaInstallProgress(null);
    }
  };

  const handleStopManaged = async () => {
    setRuntimeError(null);
    setRuntimeBusy(true);
    try {
      await stopManagedRuntime();
      const refreshed = await getRuntimeStatus();
      setRuntimeState(refreshed);
      const status = await getLlmStatus();
      onStatusUpdated(status);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRuntimeBusy(false);
    }
  };

  const handleAdapterUpload = async (file: File | null) => {
    if (!file) return;
    setAdapterError(null);
    setAdapterUploading(true);
    try {
      await uploadAdapterGguf(file);
      const [refreshed, stats] = await Promise.all([getRuntimeStatus(), getTrainingStats()]);
      setRuntimeState(refreshed);
      setTrainingStats(stats);
      if (refreshed.llamaServer.running) {
        await reloadManagedAdapters();
        const afterReload = await getRuntimeStatus();
        setRuntimeState(afterReload);
      }
    } catch (err) {
      setAdapterError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdapterUploading(false);
    }
  };

  const handleDeleteAdapter = async (adapter: AdapterListItem) => {
    setAdapterError(null);
    try {
      await deleteAdapter(adapter.name);
      if (activeLoraAdapter.toLowerCase() === adapter.name.toLowerCase()) {
        await handleDevUpdate({ activeLoraAdapter: '' });
      }
      const [refreshed, stats] = await Promise.all([getRuntimeStatus(), getTrainingStats()]);
      setRuntimeState(refreshed);
      setTrainingStats(stats);
      if (refreshed.llamaServer.running) {
        await reloadManagedAdapters();
        const afterReload = await getRuntimeStatus();
        setRuntimeState(afterReload);
      }
    } catch (err) {
      setAdapterError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearTraining = async () => {
    if (!confirmClearTraining) {
      setConfirmClearTraining(true);
      return;
    }
    setConfirmClearTraining(false);
    try {
      const res = await clearTrainingData();
      setTrainingStats(res.stats);
    } catch {
      // ignore error
    }
  };

  const handleSaveAndTest = async (testOnly = false) => {
    setSavingSettings(!testOnly);
    setTesting(true);
    setTestResult(null);
    try {
      const updated = await updateSettings(buildSettingsPayload());
      onSettingsUpdated(updated);
      const status = await getLlmStatus();
      onStatusUpdated(status);
      if (status.connected) {
        const modelInfo = status.models.length > 0 ? ` (${status.models.join(', ')})` : '';
        setTestResult(`Connected to ${status.endpoint}${modelInfo}`);
      } else {
        setTestResult(`Not reachable: ${status.error || 'Connection refused'}`);
      }
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
      setTesting(false);
    }
  };

  const updateMcpServers = async (nextServers: McpServerConfig[]) => {
    setMcpBusy(true);
    setMcpError(null);
    try {
      const updated = await saveMcpConfig({ servers: nextServers });
      setMcpState(updated);
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const handleRefreshMcp = async () => {
    setMcpBusy(true);
    setMcpError(null);
    try {
      const updated = await refreshMcp();
      setMcpState(updated);
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const handleToggleServer = (serverId: string, enabled: boolean) => {
    if (!mcpState) return;
    const next = mcpState.config.servers.map((s) => (s.id === serverId ? { ...s, enabled } : s));
    updateMcpServers(next);
  };

  const handleToggleRequireConfirm = (serverId: string, requireConfirm: boolean) => {
    if (!mcpState) return;
    const next = mcpState.config.servers.map((s) =>
      s.id === serverId ? { ...s, requireConfirm } : s
    );
    updateMcpServers(next);
  };

  const handleToggleTool = (serverId: string, toolName: string, checked: boolean) => {
    if (!mcpState) return;
    const next = mcpState.config.servers.map((s) => {
      if (s.id !== serverId) return s;
      return {
        ...s,
        enabledTools: {
          ...s.enabledTools,
          [toolName]: checked
        }
      };
    });
    updateMcpServers(next);
  };

  const handleToggleToolConfirm = (serverId: string, toolName: string, requireConfirm: boolean) => {
    if (!mcpState) return;
    const next = mcpState.config.servers.map((s) => {
      if (s.id !== serverId) return s;
      return {
        ...s,
        toolConfirmOverrides: {
          ...(s.toolConfirmOverrides ?? {}),
          [toolName]: requireConfirm
        }
      };
    });
    updateMcpServers(next);
  };

  const handleRemoveServer = (serverId: string) => {
    if (!mcpState) return;
    const next = mcpState.config.servers.filter((s) => s.id !== serverId);
    updateMcpServers(next);
  };

  const handleAddServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpState) return;
    const cleanName = newName.trim();
    if (!cleanName) return;

    const idBase = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mcp';
    let uniqueId = idBase;
    let suffix = 2;
    while (mcpState.config.servers.some((s) => s.id === uniqueId)) {
      uniqueId = `${idBase}-${suffix++}`;
    }

    const server: McpServerConfig =
      newTransport === 'stdio'
        ? {
            id: uniqueId,
            name: cleanName,
            enabled: true,
            requireConfirm: newRequireConfirm,
            transport: 'stdio',
            command: newCommand.trim(),
            args: newArgs
              .trim()
              .split(/\s+/)
              .filter(Boolean),
            env: parseKeyValueLines(newEnv),
            enabledTools: {},
            toolConfirmOverrides: {}
          }
        : {
            id: uniqueId,
            name: cleanName,
            enabled: true,
            requireConfirm: newRequireConfirm,
            transport: 'http',
            url: newUrl.trim(),
            headers: parseKeyValueLines(newHeaders),
            enabledTools: {},
            toolConfirmOverrides: {}
          };

    await updateMcpServers([...mcpState.config.servers, server]);
    setNewName('');
    setNewCommand('');
    setNewArgs('');
    setNewEnv('');
    setNewUrl('');
    setNewHeaders('');
    setNewRequireConfirm(true);
    setShowAddServer(false);
  };

  return (
    <div className="overlay centered" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <h3>Settings</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <X size={16} />
          </button>
        </div>

        <div className="panel-body">
          {/* Local Model Runtime & Connection */}
          <div className="section-card">
            <div className="section-title-row">
              <h4>Local Runtime</h4>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`pill-btn ${settings.runtimeMode === 'external' ? 'active' : ''}`}
                  onClick={() => void handleRuntimeModeSwitch('external')}
                  disabled={runtimeBusy}
                >
                  External Server
                </button>
                <button
                  type="button"
                  className={`pill-btn ${settings.runtimeMode === 'managed' ? 'active' : ''}`}
                  onClick={() => void handleRuntimeModeSwitch('managed')}
                  disabled={runtimeBusy}
                >
                  Managed llama-server
                </button>
                {onOpenSetupGuide && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={onOpenSetupGuide}
                    disabled={runtimeBusy}
                  >
                    Setup Guide
                  </button>
                )}
              </div>
            </div>

            {runtimeError && (
              <div className="onboarding-error">
                <span>{runtimeError}</span>
              </div>
            )}

            {settings.runtimeMode === 'managed' && runtimeState && (
              <div className="field-group" style={{ marginBottom: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="muted-note">
                    {llamaInstallProgress?.active
                      ? llamaInstallProgress.phase === 'extracting'
                        ? 'Extracting llama-server...'
                        : `Downloading llama-server${
                            llamaInstallProgress.bytesTotal > 0
                              ? ` (${Math.min(100, Math.round((llamaInstallProgress.bytesDone / llamaInstallProgress.bytesTotal) * 100))}%)`
                              : '...'
                          }`
                      : runtimeState.llamaServer.running
                        ? `Running on :${runtimeState.llamaServer.port} (${runtimeState.llamaServer.modelName})`
                        : runtimeState.llamaServer.found
                          ? `Stopped · ready (${runtimeState.llamaServer.backend.recommended.toUpperCase()})`
                          : 'llama-server not installed yet'}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {!runtimeState.llamaServer.found && runtimeState.llamaRelease ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleInstallLlamaServer()}
                        disabled={runtimeBusy}
                      >
                        <Download size={12} />
                        Install llama-server
                      </button>
                    ) : runtimeState.llamaServer.running ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleStopManaged()}
                        disabled={runtimeBusy}
                      >
                        <Square size={12} />
                        Stop
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleStartManaged()}
                        disabled={runtimeBusy || !runtimeState.llamaServer.found}
                      >
                        <Play size={12} />
                        Start
                      </button>
                    )}
                  </div>
                </div>
                {runtimeState.models.length > 0 && (
                  <select
                    className="text-input"
                    value={selectedModelPath}
                    onChange={(e) => setSelectedModelPath(e.target.value)}
                    disabled={runtimeBusy}
                  >
                    {runtimeState.models.map((m) => (
                      <option key={m.path} value={m.path}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            <div className="section-title-row">
              <h4>Local LLM Endpoint</h4>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => setEndpoint('http://127.0.0.1:1234/v1')}
                >
                  LM Studio
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => setEndpoint('http://127.0.0.1:11434/v1')}
                >
                  Ollama
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => setEndpoint('http://127.0.0.1:8080/v1')}
                >
                  llama.cpp
                </button>
              </div>
            </div>

            <div className="grid-2">
              <div className="field-group">
                <label>OpenAI-compatible Base URL</label>
                <input
                  className="text-input"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:1234/v1"
                />
              </div>
              <div className="field-group">
                <label>Model ID</label>
                <input
                  className="text-input"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="MiniCPM5-2B"
                />
              </div>
            </div>

            <div className="field-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <label htmlFor="context-limit-input">Context Budget (tokens)</label>
                <div style={{ display: 'flex', gap: 4 }}>
                  {[8192, 16384, 32768, 131072].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`pill-btn ${Number(contextLimitStr) === preset ? 'active' : ''}`}
                      onClick={() => setContextLimitStr(String(preset))}
                    >
                      {preset === 131072 ? '128k' : `${preset / 1024}k`}
                    </button>
                  ))}
                </div>
              </div>
              <input
                id="context-limit-input"
                className="text-input"
                value={contextLimitStr}
                onChange={(e) => setContextLimitStr(e.target.value)}
                placeholder="8192"
              />
              <span className="muted-note">
                MiniCPM5-2B defaults to 8,192 tokens (supports up to 131,072). Older chat turns
                beyond this budget are automatically trimmed.
              </span>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={enableThinking}
                onChange={(e) => setEnableThinking(e.target.checked)}
              />
              <span>Enable thinking mode by default</span>
            </label>

            <details>
              <summary className="muted-note" style={{ cursor: 'pointer' }}>
                Sampling presets (auto-tuned for MiniCPM5-2B)
              </summary>
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="muted-note">
                  By default, Thinking OFF uses temp 0.7 / top_p 0.80 / top_k 20 / min_p 0.0 /
                  presence_penalty 1.5; Thinking ON uses temp 1.0 / top_p 0.95 / min_p 0.0.
                </p>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={noThinkPrefill}
                    onChange={(e) => setNoThinkPrefill(e.target.checked)}
                  />
                  <span>LM Studio GGUF no-think prefill (skips &lt;think&gt; when Thinking is OFF)</span>
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={useCustomSampling}
                    onChange={(e) => setUseCustomSampling(e.target.checked)}
                  />
                  <span>Override MiniCPM5 sampling parameters</span>
                </label>

                {useCustomSampling && (
                  <div className="grid-2">
                    <div className="field-group">
                      <label>temperature</label>
                      <input
                        className="text-input"
                        value={temperatureStr}
                        onChange={(e) => setTemperatureStr(e.target.value)}
                        placeholder="0.7"
                      />
                    </div>
                    <div className="field-group">
                      <label>top_p</label>
                      <input
                        className="text-input"
                        value={topPStr}
                        onChange={(e) => setTopPStr(e.target.value)}
                        placeholder="0.80"
                      />
                    </div>
                    <div className="field-group">
                      <label>top_k</label>
                      <input
                        className="text-input"
                        value={topKStr}
                        onChange={(e) => setTopKStr(e.target.value)}
                        placeholder="20"
                      />
                    </div>
                    <div className="field-group">
                      <label>min_p</label>
                      <input
                        className="text-input"
                        value={minPStr}
                        onChange={(e) => setMinPStr(e.target.value)}
                        placeholder="0.0"
                      />
                    </div>
                    <div className="field-group">
                      <label>presence_penalty</label>
                      <input
                        className="text-input"
                        value={presencePenaltyStr}
                        onChange={(e) => setPresencePenaltyStr(e.target.value)}
                        placeholder="1.5"
                      />
                    </div>
                    <div className="field-group">
                      <label>repetition_penalty</label>
                      <input
                        className="text-input"
                        value={repetitionPenaltyStr}
                        onChange={(e) => setRepetitionPenaltyStr(e.target.value)}
                        placeholder="1.05"
                      />
                    </div>
                  </div>
                )}
              </div>
            </details>

            {testResult && <p className="muted-note">{testResult}</p>}

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn"
                onClick={() => handleSaveAndTest(true)}
                disabled={testing}
              >
                Test Connection
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => handleSaveAndTest(false)}
                disabled={savingSettings}
              >
                {savingSettings ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </div>

          {/* Appearance */}
          <div className="section-card">
            <div className="section-title-row">
              <h4>Appearance</h4>
            </div>

            <div className="field-group">
              <label>Theme</label>
              <div className="theme-options">
                <button
                  type="button"
                  className={`theme-choice-btn ${theme === 'light' ? 'active' : ''}`}
                  onClick={() => handleThemeChange('light')}
                >
                  <span className="theme-swatch light" />
                  <span>Warm Off-White</span>
                </button>
                <button
                  type="button"
                  className={`theme-choice-btn ${theme === 'dark-moss' ? 'active' : ''}`}
                  onClick={() => handleThemeChange('dark-moss')}
                >
                  <span className="theme-swatch dark-moss" />
                  <span>Dark Moss</span>
                </button>
              </div>
            </div>
          </div>

          {/* Growth & Memory Learning */}
          <div className="section-card">
            <div className="section-title-row">
              <h4>Growth &amp; Learning</h4>
            </div>
            <p className="muted-note">
              Control how Marimo saves learned facts (<code>MEMORY.md</code>) and how you prefer
              to talk (<code>VOICE.md</code>) after conversations.
            </p>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="growth-feedback-select">Learning updates</label>
                <select
                  id="growth-feedback-select"
                  className="text-input"
                  value={growthFeedbackMode}
                  onChange={(e) =>
                    void handleGrowthUpdate({
                      growthFeedbackMode: e.target.value as GrowthFeedbackMode
                    })
                  }
                >
                  <option value="review">Ask before saving (review card)</option>
                  <option value="auto-summary">Auto-save with brief notice + Undo</option>
                  <option value="quiet">Auto-save quietly</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="reflection-detail-select">Reflection detail</label>
                <select
                  id="reflection-detail-select"
                  className="text-input"
                  value={reflectionDetail}
                  onChange={(e) =>
                    void handleGrowthUpdate({
                      reflectionDetail: e.target.value as ReflectionDetailLevel
                    })
                  }
                >
                  <option value="concise">Concise (short bullets)</option>
                  <option value="detailed">Detailed (richer specifics)</option>
                </select>
              </div>
            </div>
          </div>

          {/* Reminder Alerts */}
          <div className="section-card">
            <div className="section-title-row">
              <h4>Reminder Alerts</h4>
              <button
                type="button"
                className="btn"
                disabled={
                  !reminderAlertsEnabled ||
                  muteReminderSound ||
                  notificationSound === 'none' ||
                  notificationVolume <= 0
                }
                onClick={() => void previewReminderSound(notificationSound, notificationVolume)}
              >
                <Volume2 size={13} />
                Preview
              </button>
            </div>

            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={reminderAlertsEnabled}
                  onChange={(e) =>
                    void handleNotificationUpdate({ reminderAlertsEnabled: e.target.checked })
                  }
                />
                <span>Enable reminder alerts</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={muteReminderSound}
                  disabled={!reminderAlertsEnabled}
                  onChange={(e) =>
                    void handleNotificationUpdate({ muteReminderSound: e.target.checked })
                  }
                />
                <span>Mute sound</span>
              </label>
            </div>

            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="reminder-sound-select">Notification sound</label>
                <select
                  id="reminder-sound-select"
                  className="text-input"
                  disabled={!reminderAlertsEnabled || muteReminderSound}
                  value={notificationSound}
                  onChange={(e) =>
                    void handleNotificationUpdate({
                      notificationSound: e.target.value as NotificationSound
                    })
                  }
                >
                  <option value="chime">Gentle chime</option>
                  <option value="bell">Warm bell</option>
                  <option value="soft-ping">Soft ping</option>
                  <option value="none">None (silent)</option>
                </select>
              </div>

              <div className="field-group">
                <label htmlFor="reminder-volume-range">
                  Volume (
                  {!reminderAlertsEnabled
                    ? 'Off'
                    : muteReminderSound || notificationSound === 'none'
                      ? 'Muted'
                      : `${notificationVolume}%`}
                  )
                </label>
                <input
                  id="reminder-volume-range"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  disabled={!reminderAlertsEnabled || muteReminderSound || notificationSound === 'none'}
                  value={notificationVolume}
                  onChange={(e) => {
                    const nextVol = Number(e.target.value);
                    setNotificationVolume(nextVol);
                  }}
                  onMouseUp={(e) =>
                    void handleNotificationUpdate({
                      notificationVolume: Number((e.target as HTMLInputElement).value)
                    })
                  }
                  onTouchEnd={(e) =>
                    void handleNotificationUpdate({
                      notificationVolume: Number((e.target as HTMLInputElement).value)
                    })
                  }
                  onKeyUp={(e) =>
                    void handleNotificationUpdate({
                      notificationVolume: Number((e.target as HTMLInputElement).value)
                    })
                  }
                  style={{ width: '100%', accentColor: 'var(--moss)', marginTop: 6 }}
                />
              </div>
            </div>
          </div>

          {/* MCP Servers & Tool Toggles */}
          <div className="section-card">
            <div className="section-title-row">
              <div>
                <h4>MCP Servers &amp; Tool Filter</h4>
                <p className="muted-note">
                  {mcpState
                    ? `${mcpState.activeToolCount} tools active (${mcpState.builtinToolCount} built-in + ${mcpState.mcpToolCount} MCP)`
                    : 'Loading tools...'}
                </p>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn"
                  onClick={handleRefreshMcp}
                  disabled={mcpBusy}
                  title="Reconnect MCP servers"
                >
                  <RefreshCw size={13} />
                  Refresh
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setShowAddServer((v) => !v)}
                >
                  <Plus size={13} />
                  Add Server
                </button>
              </div>
            </div>

            <p className="muted-note">
              Keeping total active tools under ~10 helps small local models pick accurately.
            </p>

            {mcpError && <div className="inline-error">{mcpError}</div>}

            {showAddServer && (
              <form
                onSubmit={handleAddServer}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  padding: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  background: 'var(--bg)'
                }}
              >
                <div className="grid-2">
                  <div className="field-group">
                    <label>Server Name</label>
                    <input
                      className="text-input"
                      required
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="Filesystem"
                    />
                  </div>
                  <div className="field-group">
                    <label>Transport</label>
                    <select
                      className="text-input"
                      value={newTransport}
                      onChange={(e) =>
                        setNewTransport(e.target.value === 'http' ? 'http' : 'stdio')
                      }
                    >
                      <option value="stdio">Local stdio</option>
                      <option value="http">Streamable HTTP</option>
                    </select>
                  </div>
                </div>

                {newTransport === 'stdio' ? (
                  <>
                    <div className="grid-2">
                      <div className="field-group">
                        <label>Command</label>
                        <input
                          className="text-input"
                          required
                          value={newCommand}
                          onChange={(e) => setNewCommand(e.target.value)}
                          placeholder="npx"
                        />
                      </div>
                      <div className="field-group">
                        <label>Args (space-separated)</label>
                        <input
                          className="text-input"
                          value={newArgs}
                          onChange={(e) => setNewArgs(e.target.value)}
                          placeholder="-y @modelcontextprotocol/server-filesystem /path"
                        />
                      </div>
                    </div>
                    <div className="field-group">
                      <label>Env (optional KEY=VALUE per line)</label>
                      <textarea
                        className="text-input"
                        rows={2}
                        value={newEnv}
                        onChange={(e) => setNewEnv(e.target.value)}
                        placeholder="API_KEY=..."
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="field-group">
                      <label>Streamable HTTP URL</label>
                      <input
                        className="text-input"
                        required
                        value={newUrl}
                        onChange={(e) => setNewUrl(e.target.value)}
                        placeholder="http://127.0.0.1:4000/mcp"
                      />
                    </div>
                    <div className="field-group">
                      <label>Headers (optional Header=Value per line)</label>
                      <textarea
                        className="text-input"
                        rows={2}
                        value={newHeaders}
                        onChange={(e) => setNewHeaders(e.target.value)}
                        placeholder="Authorization=Bearer ..."
                      />
                    </div>
                  </>
                )}

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={newRequireConfirm}
                    onChange={(e) => setNewRequireConfirm(e.target.checked)}
                  />
                  <span>Require confirmation before running tools (recommended)</span>
                </label>

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowAddServer(false)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={mcpBusy}>
                    Save &amp; Connect
                  </button>
                </div>
              </form>
            )}

            {mcpState && mcpState.statuses.length === 0 && !showAddServer && (
              <p className="muted-note">
                No MCP servers configured yet. Built-in companion tools (notes, reminders, search)
                are always available.
              </p>
            )}

            {mcpState?.statuses.map((srv) => (
              <div
                key={srv.id}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  padding: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  background: 'var(--bg)'
                }}
              >
                <div className="section-title-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      className={`status-dot ${
                        !srv.enabled ? '' : srv.connected ? 'connected' : 'disconnected'
                      }`}
                    />
                    <strong>{srv.name}</strong>
                    <span className="muted-note">({srv.transport})</span>
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => handleRemoveServer(srv.id)}
                    title="Remove server"
                    aria-label={`Remove ${srv.name}`}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>

                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={srv.enabled}
                      disabled={mcpBusy}
                      onChange={(e) => handleToggleServer(srv.id, e.target.checked)}
                    />
                    <span>Server enabled</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={srv.requireConfirm}
                      disabled={mcpBusy}
                      onChange={(e) => handleToggleRequireConfirm(srv.id, e.target.checked)}
                    />
                    <span>Require confirm</span>
                  </label>
                </div>

                {srv.error && <div className="inline-error">{srv.error}</div>}

                {srv.enabled && srv.connected && srv.tools.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4 }}>
                    <span className="muted-note">
                      Enabled tools ({srv.tools.filter((t) => t.enabled).length}/{srv.tools.length}):
                    </span>
                    {srv.tools.map((tool) => (
                      <div key={tool.name} className="mcp-tool-row">
                        <label className="checkbox-row" style={{ flex: 1, minWidth: 0 }}>
                          <input
                            type="checkbox"
                            checked={tool.enabled}
                            disabled={mcpBusy}
                            onChange={(e) => handleToggleTool(srv.id, tool.name, e.target.checked)}
                          />
                          <span style={{ minWidth: 0 }}>
                            <code>{tool.name}</code>
                            {tool.description ? ` — ${tool.description}` : ''}
                          </span>
                        </label>
                        {tool.enabled && (
                          <button
                            type="button"
                            className={`mini-action-btn ${tool.requireConfirm ? '' : 'auto-allowed'}`}
                            disabled={mcpBusy}
                            onClick={() =>
                              handleToggleToolConfirm(srv.id, tool.name, !tool.requireConfirm)
                            }
                            title={
                              tool.requireConfirm
                                ? 'Prompts before running. Click to always allow.'
                                : 'Always allowed. Click to require confirmation.'
                            }
                          >
                            {tool.requireConfirm ? 'Ask' : 'Auto-allow'}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {srv.enabled && srv.connected && srv.tools.length === 0 && (
                  <p className="muted-note">Connected, but server reported 0 tools.</p>
                )}
              </div>
            ))}
          </div>

          {/* Development: Fine-Tuning & LoRA Pipeline */}
          <div className="section-card">
            <div className="section-title-row">
              <h4>Development</h4>
              <span className="muted-note">MiniCPM5-2B Fine-Tune Lab</span>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={devFineTuneCapture}
                onChange={(e) => void handleDevUpdate({ devFineTuneCapture: e.target.checked })}
              />
              <span>
                Enable fine-tune dataset capture (adds subtle Feels right / Improve reply actions
                for local SFT &amp; DPO JSONL)
              </span>
            </label>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap'
              }}
            >
              <span className="muted-note">
                {trainingStats
                  ? `Saved locally in data/training/: ${trainingStats.sftCount} SFT · ${trainingStats.dpoCount} DPO pairs`
                  : 'Loading local training dataset counts...'}
              </span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <a
                  className="btn"
                  href={getTrainingExportUrl('sft')}
                  download="my-marimo-sft.jsonl"
                  style={{ textDecoration: 'none' }}
                >
                  <Download size={12} />
                  Export SFT
                </a>
                <a
                  className="btn"
                  href={getTrainingExportUrl('dpo')}
                  download="my-marimo-dpo.jsonl"
                  style={{ textDecoration: 'none' }}
                >
                  <Download size={12} />
                  Export DPO
                </a>
                <button
                  type="button"
                  className={`btn ${confirmClearTraining ? 'btn-danger' : ''}`}
                  onClick={() => void handleClearTraining()}
                  disabled={
                    !trainingStats || (trainingStats.sftCount === 0 && trainingStats.dpoCount === 0)
                  }
                >
                  <Trash2 size={12} />
                  {confirmClearTraining ? 'Confirm clear?' : 'Clear logs'}
                </button>
              </div>
            </div>

            <div className="field-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <label htmlFor="lora-adapter-select">GGUF LoRA Adapter (data/adapters/*.gguf)</label>
                <label className="btn" style={{ cursor: adapterUploading ? 'wait' : 'pointer', fontSize: '0.76rem', padding: '4px 8px' }}>
                  <Upload size={12} />
                  {adapterUploading ? 'Uploading...' : 'Upload .gguf'}
                  <input
                    type="file"
                    accept=".gguf"
                    style={{ display: 'none' }}
                    disabled={adapterUploading}
                    onChange={(e) => {
                      const f = e.target.files?.[0] ?? null;
                      e.target.value = '';
                      void handleAdapterUpload(f);
                    }}
                  />
                </label>
              </div>
              <select
                id="lora-adapter-select"
                className="text-input"
                value={activeLoraAdapter}
                onChange={(e) => void handleDevUpdate({ activeLoraAdapter: e.target.value })}
              >
                <option value="">Base MiniCPM5-2B (no adapter)</option>
                {(runtimeState?.adapters ?? []).map((ad) => (
                  <option key={ad.name} value={ad.name}>
                    {ad.displayName}{ad.preloaded ? ' (loaded)' : ''}
                  </option>
                ))}
                {!runtimeState &&
                  (trainingStats?.adapters ?? []).map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
              </select>
              {adapterError && <div className="onboarding-error"><span>{adapterError}</span></div>}
              {runtimeState && runtimeState.adapters.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {runtimeState.adapters.map((ad) => (
                    <div
                      key={ad.name}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: '0.76rem'
                      }}
                    >
                      <span className="muted-note">
                        <strong>{ad.displayName}</strong> · {ad.name}
                        {ad.aliases.length > 0 ? ` (${ad.aliases.join(', ')})` : ''}
                        {ad.preloaded ? ' · live' : ''}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void handleDeleteAdapter(ad)}
                        title={`Delete ${ad.name}`}
                        aria-label={`Delete ${ad.name}`}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <span className="muted-note">
                Upload or drop a converted <code>.gguf</code> LoRA from{' '}
                <code>convert_lora_to_gguf.py --base openbmb/MiniCPM5-2B</code> into{' '}
                <code>data/adapters/</code>. On <code>llama-server</code>, active adapters route
                per-request while reflection and summaries stay on the base model.
              </span>
              {activeLoraAdapter && settings.runtimeMode === 'external' && (
                <div className="code-box" style={{ marginTop: 4 }}>
                  {`llama-server -hf openbmb/MiniCPM5-2B-GGUF:Q8_0 --lora data/adapters/${activeLoraAdapter} -c 8192 --jinja --min-p 0 --host 127.0.0.1 --port 8080`}
                  <button
                    type="button"
                    className="copy-mini-btn"
                    onClick={async () => {
                      await navigator.clipboard
                        .writeText(
                          `llama-server -hf openbmb/MiniCPM5-2B-GGUF:Q8_0 --lora data/adapters/${activeLoraAdapter} -c 8192 --jinja --min-p 0 --host 127.0.0.1 --port 8080`
                        )
                        .catch(() => undefined);
                      setCopiedLoraCmd(true);
                      setTimeout(() => setCopiedLoraCmd(false), 1800);
                    }}
                    aria-label="Copy llama-server LoRA command"
                    title="Copy llama-server LoRA command"
                  >
                    {copiedLoraCmd ? <Check size={12} /> : <Copy size={12} />}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
