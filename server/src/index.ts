import cors from 'cors';
import express from 'express';
import {
  deleteChat,
  getChat,
  listChats,
  saveChat,
  searchChats,
  type StoredChatMessage
} from './chats.js';
import {
  loadMcpConfig,
  loadSettings,
  saveMcpConfig,
  saveSettings,
  setMcpToolConfirmOverride,
  type AppSettings,
  type McpConfig
} from './config.js';
import {
  abortChatRun,
  allowToolForRun,
  checkLlmStatus,
  getPendingToolTarget,
  resolveToolConfirmation,
  runChatTurn,
  warmupLlm,
  wrapUpConversation,
  type ChatTurnInput,
  type ClientChatMessage
} from './llm.js';
import { McpManager } from './mcp.js';
import { isAllowedOrigin } from './origin.js';
import {
  buildSystemPrompt,
  clearCompletedReminders,
  ensureDataDir,
  estimateCorePromptTokens,
  getCompanionStats,
  isDefaultSoulContent,
  listMemoryFiles,
  readMemoryFile,
  restoreDefaultSoul,
  setReminderCompleted,
  writeMemoryFile
} from './memory.js';
import {
  buildGroundedGreeting,
  checkDueReminders,
  listDueReminders,
  snoozeReminder
} from './reminders.js';
import {
  applyReflectionSelections,
  generateReflection,
  ReflectionTimeoutError,
  undoReflectionSnapshot
} from './reflection.js';
import {
  formatMcpRoutingSection,
  getActiveTools,
  toOpenAiTools
} from './tools.js';
import {
  cleanupStaleLlamaServer,
  ParentWatchdog
} from './lifecycle.js';
import {
  LlamaServerManager,
  MODEL_PRESETS,
  deleteAdapterFile,
  getRecommendedLlamaRelease,
  listAdaptersWithManifest,
  listLocalModels,
  registerLocalModel,
  runEnvCheck,
  saveAdapterFile,
  updateAdapterMetadata,
  type HardwareBackend,
  type ModelProviderId
} from './runtime.js';
import {
  clearTrainingLogs,
  exportTrainingJsonl,
  getTrainingStats,
  recordDpoExample,
  recordSftExample
} from './training.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3456);

const app = express();
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    res.status(403).json({ error: 'Origin not allowed.' });
    return;
  }
  next();
});
app.use(
  cors({
    origin: (origin, callback) => {
      callback(null, !origin || isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'X-Adapter-Filename',
      'X-Adapter-Display-Name',
      'X-Adapter-Aliases'
    ]
  })
);
app.use(express.json({ limit: '2mb' }));

const mcpManager = new McpManager();
const llamaManager = new LlamaServerManager();

app.get('/api/health', async (_req, res) => {
  const mcpConfig = await loadMcpConfig();
  const activeTools = getActiveTools(mcpManager, mcpConfig);
  const mcpSection = formatMcpRoutingSection(activeTools, mcpManager.getStatuses(mcpConfig));
  const systemPrompt = await buildSystemPrompt({ mcpSection });
  const corePromptTokens = await estimateCorePromptTokens();
  const toolsChars =
    activeTools.length > 0 ? JSON.stringify(toOpenAiTools(activeTools)).length : 0;
  res.json({
    ok: true,
    service: 'my-marimo',
    activeToolCount: activeTools.length,
    builtinToolCount: activeTools.filter((t) => t.source === 'builtin').length,
    mcpToolCount: activeTools.filter((t) => t.source === 'mcp').length,
    promptOverheadTokens: Math.ceil((systemPrompt.length + toolsChars) / 4),
    corePromptTokens
  });
});

app.get('/api/llm/status', async (_req, res) => {
  const settings = await loadSettings();
  const status = await checkLlmStatus(settings);
  res.json(status);
});

app.post('/api/warmup', async (req, res) => {
  const settings = await loadSettings();
  const force = req.body && (req.body as { force?: unknown }).force === true;
  const result = await warmupLlm(settings, { force });
  res.json(result);
});

// ── Managed llama-server runtime, onboarding, and adapter routes ───────────

app.get('/api/runtime/env-check', async (_req, res) => {
  try {
    const result = await runEnvCheck();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/runtime/status', async (_req, res) => {
  try {
    const settings = await loadSettings();
    const llamaServer = llamaManager.getStatus();
    const [models, adapters] = await Promise.all([
      listLocalModels(),
      listAdaptersWithManifest(llamaServer.loadedAdapters)
    ]);
    res.json({
      mode: settings.runtimeMode,
      managedModelPath: settings.managedModelPath,
      onboardingCompleted: settings.onboardingCompleted,
      presets: MODEL_PRESETS,
      llamaServer,
      llamaRelease: getRecommendedLlamaRelease(),
      llamaInstall: llamaManager.getLlamaInstallProgress(),
      models,
      adapters,
      download: llamaManager.getDownloadProgress()
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/mode', async (req, res) => {
  try {
    const { mode, endpoint } = (req.body ?? {}) as { mode?: string; endpoint?: string };
    if (mode !== 'managed' && mode !== 'external') {
      res.status(400).json({ error: '"mode" must be "managed" or "external".' });
      return;
    }
    const patch: Partial<AppSettings> = { runtimeMode: mode };
    if (typeof endpoint === 'string' && endpoint.trim()) {
      patch.endpoint = endpoint.trim();
    }
    if (mode === 'external') {
      await llamaManager.stop();
    }
    const saved = await saveSettings(patch);
    res.json({ ok: true, settings: saved, llamaServer: llamaManager.getStatus() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/start', async (req, res) => {
  try {
    const { modelPath } = (req.body ?? {}) as { modelPath?: string };
    const settings = await loadSettings();
    const status = await llamaManager.start(settings, modelPath);
    const updated = await saveSettings({
      runtimeMode: 'managed',
      managedModelPath: status.modelPath ?? settings.managedModelPath,
      endpoint: status.endpoint ?? settings.endpoint,
      ...(status.modelName ? { model: status.modelName.replace(/\.gguf$/i, '') } : {})
    });
    void warmupLlm(updated, { force: true }).catch(() => {});
    res.json({ ok: true, settings: updated, llamaServer: status });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/stop', async (_req, res) => {
  try {
    await llamaManager.stop();
    res.json({ ok: true, llamaServer: llamaManager.getStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/models/register', async (req, res) => {
  try {
    const { path: modelPath } = (req.body ?? {}) as { path?: string };
    const entry = await registerLocalModel(typeof modelPath === 'string' ? modelPath : '');
    const saved = await saveSettings({ managedModelPath: entry.path });
    res.json({ ok: true, model: entry, settings: saved });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/models/download', async (req, res) => {
  const { presetId, provider, url, filename } = (req.body ?? {}) as {
    presetId?: string;
    provider?: ModelProviderId;
    url?: string;
    filename?: string;
  };
  const safeProvider: ModelProviderId = provider === 'modelscope' ? 'modelscope' : 'huggingface';
  const preset = presetId ? MODEL_PRESETS.find((p) => p.id === presetId) : MODEL_PRESETS[0];
  const resolvedUrl =
    typeof url === 'string' && url.trim() ? url.trim() : preset?.urls[safeProvider];
  const resolvedFilename =
    typeof filename === 'string' && filename.trim() ? filename.trim() : preset?.filename;

  if (!resolvedUrl || !resolvedFilename) {
    res.status(400).json({ error: 'Valid presetId or custom url + filename is required.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const savedPath = await llamaManager.startDownload({
      url: resolvedUrl,
      filename: resolvedFilename,
      provider: safeProvider,
      onProgress: (progress) => sendEvent('progress', progress)
    });
    await saveSettings({ managedModelPath: savedPath });
    sendEvent('done', { ok: true, path: savedPath });
  } catch (err) {
    sendEvent('error', { message: err instanceof Error ? err.message : String(err) });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/runtime/models/download/cancel', (_req, res) => {
  const cancelled = llamaManager.cancelDownload();
  res.json({ ok: true, cancelled });
});

app.post('/api/runtime/llama/install', async (req, res) => {
  const { backend, tag } = (req.body ?? {}) as {
    backend?: HardwareBackend | 'auto';
    tag?: string;
  };
  const safeBackend: HardwareBackend | 'auto' =
    backend === 'cpu' || backend === 'vulkan' || backend === 'metal' || backend === 'cuda'
      ? backend
      : 'auto';

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const installedPath = await llamaManager.installLlamaServer({
      backend: safeBackend,
      tag: typeof tag === 'string' && tag.trim() ? tag.trim() : undefined,
      onProgress: (progress) => sendEvent('progress', progress)
    });
    sendEvent('done', { ok: true, path: installedPath, llamaServer: llamaManager.getStatus() });
  } catch (err) {
    sendEvent('error', { message: err instanceof Error ? err.message : String(err) });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/runtime/llama/install/cancel', (_req, res) => {
  const cancelled = llamaManager.cancelLlamaInstall();
  res.json({ ok: true, cancelled });
});

app.post('/api/runtime/adapters/reload', async (_req, res) => {
  try {
    const current = llamaManager.getStatus();
    if (!current.running) {
      res.json({ ok: true, reloaded: false, llamaServer: current });
      return;
    }
    const settings = await loadSettings();
    const restarted = await llamaManager.start(settings, current.modelPath ?? undefined);
    res.json({ ok: true, reloaded: true, llamaServer: restarted });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/onboarding/complete', async (_req, res) => {
  try {
    const saved = await saveSettings({ onboardingCompleted: true });
    res.json({ ok: true, settings: saved });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runtime/onboarding/reset', async (_req, res) => {
  try {
    const saved = await saveSettings({ onboardingCompleted: false });
    res.json({ ok: true, settings: saved });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/adapters', async (_req, res) => {
  try {
    const adapters = await listAdaptersWithManifest(llamaManager.getLoadedAdapters());
    const settings = await loadSettings();
    res.json({ adapters, activeLoraAdapter: settings.activeLoraAdapter });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post(
  '/api/adapters/upload',
  express.raw({ type: 'application/octet-stream', limit: '256mb' }),
  async (req, res) => {
    try {
      const rawName = String(req.headers['x-adapter-filename'] ?? '').trim();
      const displayName = String(req.headers['x-adapter-display-name'] ?? '').trim();
      const aliasesHeader = String(req.headers['x-adapter-aliases'] ?? '').trim();
      const aliases = aliasesHeader
        ? aliasesHeader
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean)
        : [];
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const adapter = await saveAdapterFile({
        filename: rawName,
        buffer,
        displayName,
        aliases
      });
      res.json({ ok: true, adapter });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }
);

app.put('/api/adapters/:name', async (req, res) => {
  try {
    const { displayName, aliases } = (req.body ?? {}) as {
      displayName?: string;
      aliases?: string[];
    };
    const updated = await updateAdapterMetadata(req.params.name, { displayName, aliases });
    res.json({ ok: true, entry: updated });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/adapters/:name', async (req, res) => {
  try {
    const deleted = await deleteAdapterFile(req.params.name);
    const settings = await loadSettings();
    if (settings.activeLoraAdapter.toLowerCase() === req.params.name.toLowerCase()) {
      await saveSettings({ activeLoraAdapter: '' });
    }
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/settings', async (_req, res) => {
  const settings = await loadSettings();
  res.json(settings);
});

app.put('/api/settings', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Partial<AppSettings>;
    const saved = await saveSettings(body);
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/memory', async (_req, res) => {
  try {
    const files = await listMemoryFiles();
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/memory/file', async (req, res) => {
  try {
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    const content = await readMemoryFile(filePath);
    res.json({
      path: filePath,
      content,
      ...(filePath.trim() === 'SOUL.md' ? { isDefault: isDefaultSoulContent(content) } : {})
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/memory/file', async (req, res) => {
  try {
    const { path: filePath, content } = (req.body ?? {}) as { path?: string; content?: string };
    if (typeof filePath !== 'string' || typeof content !== 'string') {
      res.status(400).json({ error: 'Both "path" and "content" strings are required.' });
      return;
    }
    await writeMemoryFile(filePath, content);
    res.json({
      ok: true,
      path: filePath,
      ...(filePath.trim() === 'SOUL.md' ? { isDefault: isDefaultSoulContent(content) } : {})
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/soul/restore-default', async (_req, res) => {
  try {
    const result = await restoreDefaultSoul();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/clear-completed', async (_req, res) => {
  try {
    const result = await clearCompletedReminders();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/reminders/due', async (req, res) => {
  try {
    const peek = req.query.peek === '1' || req.query.peek === 'true';
    if (peek) {
      const { due } = await listDueReminders();
      res.json({ due, newlyDue: [] });
      return;
    }
    const result = await checkDueReminders();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/complete', async (req, res) => {
  try {
    const { query } = (req.body ?? {}) as { query?: string };
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: '"query" string is required.' });
      return;
    }
    const result = await setReminderCompleted(query.trim(), true);
    res.json({ ok: result.status === 'updated' || result.status === 'unchanged', ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reminders/snooze', async (req, res) => {
  try {
    const { query, minutes } = (req.body ?? {}) as { query?: string; minutes?: number };
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: '"query" string is required.' });
      return;
    }
    const snoozeMinutes =
      typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : 15;
    const result = await snoozeReminder(query.trim(), snoozeMinutes);
    res.json({ ok: result.status === 'snoozed', ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/greeting', async (_req, res) => {
  try {
    const result = await buildGroundedGreeting();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/companion/stats', async (_req, res) => {
  try {
    const stats = await getCompanionStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/mcp', async (_req, res) => {
  const config = await loadMcpConfig();
  const statuses = mcpManager.getStatuses(config);
  const activeTools = getActiveTools(mcpManager, config);
  res.json({
    config,
    statuses,
    activeToolCount: activeTools.length,
    builtinToolCount: activeTools.filter((t) => t.source === 'builtin').length,
    mcpToolCount: activeTools.filter((t) => t.source === 'mcp').length
  });
});

app.put('/api/mcp', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Partial<McpConfig>;
    const saved = await saveMcpConfig(body);
    await mcpManager.sync(saved);
    const statuses = mcpManager.getStatuses(saved);
    const activeTools = getActiveTools(mcpManager, saved);
    res.json({
      config: saved,
      statuses,
      activeToolCount: activeTools.length,
      builtinToolCount: activeTools.filter((t) => t.source === 'builtin').length,
      mcpToolCount: activeTools.filter((t) => t.source === 'mcp').length
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/mcp/refresh', async (_req, res) => {
  const config = await loadMcpConfig();
  await mcpManager.sync(config, true);
  const statuses = mcpManager.getStatuses(config);
  const activeTools = getActiveTools(mcpManager, config);
  res.json({
    config,
    statuses,
    activeToolCount: activeTools.length,
    builtinToolCount: activeTools.filter((t) => t.source === 'builtin').length,
    mcpToolCount: activeTools.filter((t) => t.source === 'mcp').length
  });
});

app.post('/api/chat', async (req, res) => {
  const input = (req.body ?? {}) as ChatTurnInput;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const abortController = new AbortController();
  const abortIfOpen = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  req.on('aborted', abortIfOpen);
  res.on('close', abortIfOpen);

  try {
    const [settings, mcpConfig] = await Promise.all([loadSettings(), loadMcpConfig()]);
    await runChatTurn(input, settings, mcpManager, mcpConfig, res, abortController);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.writableEnded) {
      res.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
      res.write(`event: done\ndata: ${JSON.stringify({ runId: 'error' })}\n\n`);
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/chat/abort', (req, res) => {
  const { runId } = (req.body ?? {}) as { runId?: string };
  if (typeof runId !== 'string' || !runId.trim()) {
    res.status(400).json({ error: 'runId is required.' });
    return;
  }
  const aborted = abortChatRun(runId);
  res.json({ ok: true, aborted });
});

app.post('/api/chat/confirm', async (req, res) => {
  const { runId, toolCallId, approved, alwaysAllow } = (req.body ?? {}) as {
    runId?: string;
    toolCallId?: string;
    approved?: boolean;
    alwaysAllow?: boolean;
  };
  if (typeof runId !== 'string' || typeof toolCallId !== 'string' || typeof approved !== 'boolean') {
    res.status(400).json({ error: 'runId, toolCallId, and approved (boolean) are required.' });
    return;
  }

  const target = getPendingToolTarget(runId, toolCallId);
  if (!target) {
    res.status(404).json({ error: 'No matching pending tool confirmation.' });
    return;
  }

  if (approved && alwaysAllow && target.serverId) {
    try {
      const updatedConfig = await setMcpToolConfirmOverride(
        target.serverId,
        target.originalToolName,
        false
      );
      mcpManager.updateConfig(updatedConfig);
      allowToolForRun(runId, target.serverId, target.originalToolName);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }

  const { found } = resolveToolConfirmation(runId, toolCallId, approved);
  if (!found) {
    res.status(404).json({ error: 'No matching pending tool confirmation.' });
    return;
  }

  res.json({ ok: true });
});

app.post('/api/chat/wrap-up', async (req, res) => {
  try {
    const { messages } = (req.body ?? {}) as { messages?: ClientChatMessage[] };
    const settings = await loadSettings();
    const saved = await wrapUpConversation(messages ?? [], settings);
    res.json({ ok: true, ...saved });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/chats', async (_req, res) => {
  try {
    const chats = await listChats();
    res.json({ chats });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/chats/search', async (req, res) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const matches = await searchChats(query);
    res.json({ matches });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/chats/:id', async (req, res) => {
  try {
    const chat = await getChat(req.params.id);
    if (!chat) {
      res.status(404).json({ error: 'Chat not found.' });
      return;
    }
    res.json({ chat });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/chats/:id', async (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      title?: string;
      createdAt?: string;
      reflectedAt?: string;
      messages?: StoredChatMessage[];
    };
    const chat = await saveChat({
      id: req.params.id,
      title: body.title,
      createdAt: body.createdAt,
      reflectedAt: body.reflectedAt,
      messages: body.messages ?? []
    });
    res.json({ ok: true, chat });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/chats/:id', async (req, res) => {
  try {
    const deleted = await deleteChat(req.params.id);
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/chat/reflect', async (req, res) => {
  const abortController = new AbortController();
  const abortIfClosed = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  req.on('aborted', abortIfClosed);
  res.on('close', abortIfClosed);
  try {
    const { messages, chatId } = (req.body ?? {}) as {
      messages?: ClientChatMessage[];
      chatId?: string;
    };
    const settings = await loadSettings();
    const outcome = await generateReflection(
      messages ?? [],
      settings,
      abortController.signal
    );
    if (chatId) {
      const existing = await getChat(chatId).catch(() => null);
      if (existing) {
        await saveChat({
          ...existing,
          reflectedAt: new Date().toISOString()
        });
      }
    }
    if (res.writableEnded || res.destroyed) return;
    res.json({ ok: true, ...outcome });
  } catch (err) {
    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }
    if (err instanceof ReflectionTimeoutError) {
      res.status(504).json({ error: err.message, retryable: true });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  } finally {
    req.off('aborted', abortIfClosed);
    res.off('close', abortIfClosed);
  }
});

app.post('/api/reflection/apply', async (req, res) => {
  try {
    const { memoryFacts, voiceCues } = (req.body ?? {}) as {
      memoryFacts?: string[];
      voiceCues?: string[];
    };
    const applied = await applyReflectionSelections({ memoryFacts, voiceCues });
    res.json({ ok: true, ...applied });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/reflection/undo', async (req, res) => {
  try {
    const { previousMemoryContent, previousVoiceContent } = (req.body ?? {}) as {
      previousMemoryContent?: string;
      previousVoiceContent?: string;
    };
    await undoReflectionSnapshot({ previousMemoryContent, previousVoiceContent });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/training/stats', async (_req, res) => {
  try {
    const stats = await getTrainingStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/training/sft', async (req, res) => {
  try {
    const { messages } = (req.body ?? {}) as { messages?: ClientChatMessage[] };
    const saved = await recordSftExample(messages ?? []);
    const stats = await getTrainingStats();
    res.json({ ok: true, id: saved.id, stats });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/training/dpo', async (req, res) => {
  try {
    const { messages, chosen, rejected } = (req.body ?? {}) as {
      messages?: ClientChatMessage[];
      chosen?: string;
      rejected?: string;
    };
    const saved = await recordDpoExample({
      messages: messages ?? [],
      chosen: chosen ?? '',
      rejected: rejected ?? ''
    });
    const stats = await getTrainingStats();
    res.json({ ok: true, id: saved.id, stats });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/training/export', async (req, res) => {
  try {
    const format = req.query.format === 'dpo' ? 'dpo' : 'sft';
    const jsonl = await exportTrainingJsonl(format);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="my-marimo-${format}.jsonl"`
    );
    res.send(jsonl);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/training', async (_req, res) => {
  try {
    await clearTrainingLogs();
    const stats = await getTrainingStats();
    res.json({ ok: true, stats });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

async function start(): Promise<void> {
  await ensureDataDir();
  const [settings, mcpConfig] = await Promise.all([loadSettings(), loadMcpConfig()]);

  const server = app.listen(PORT, HOST, () => {
    console.log(`My Marimo server listening on http://${HOST}:${PORT}`);
  });

  // Reap any orphaned llama-server left over from a previous crashed run.
  void cleanupStaleLlamaServer()
    .then(async (res) => {
      if (res.reaped && res.pid) {
        console.log(`[runtime] Reaped stale llama-server pid=${res.pid}`);
      }
      if (settings.runtimeMode === 'managed' && settings.managedModelPath) {
        try {
          const status = await llamaManager.start(settings);
          if (status.endpoint && status.endpoint !== settings.endpoint) {
            await saveSettings({ endpoint: status.endpoint });
          }
          console.log(`[runtime] Managed llama-server ready at ${status.endpoint}`);
        } catch (err) {
          console.error('[runtime] Managed llama-server auto-start failed:', err);
        }
      }
    })
    .catch((err) => {
      console.error('[runtime] Stale llama-server cleanup failed:', err);
    });

  // Sync enabled MCP servers in background so HTTP readiness is immediate.
  mcpManager.sync(mcpConfig).catch((err) => {
    console.error('Initial MCP sync failed:', err);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    watchdog.stop();
    await Promise.allSettled([llamaManager.stop(), mcpManager.disconnectAll()]);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  const parentPid = Number(process.env.MARIMO_PARENT_PID);
  const watchdog = new ParentWatchdog(parentPid, () => {
    console.warn(`[lifecycle] Parent pid=${parentPid} exited; shutting down.`);
    void shutdown();
  });
  watchdog.start();

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

start().catch((err) => {
  console.error('Failed to start My Marimo server:', err);
  process.exit(1);
});
