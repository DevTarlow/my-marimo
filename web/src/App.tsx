import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Brain,
  ChevronDown,
  History,
  ListChecks,
  MessageCircleHeart,
  MessageSquarePlus,
  Minimize2,
  NotebookPen,
  Pin,
  PinOff,
  Settings,
  Sprout,
  Trash2
} from 'lucide-react';
import { ChatWindow, type ToolCallCardItem, type UiMessage } from './components/ChatWindow';
import { MarimoOrb, type MarimoOrbState } from './components/MarimoOrb';
import { MemoryDrawer, todayNotePath } from './components/MemoryDrawer';
import { MiniJarView, getTimeOfDayMood, type TimeOfDayMood } from './components/MiniJarView';
import { OnboardingModal } from './components/OnboardingModal';
import { SettingsModal } from './components/SettingsModal';
import {
  abortChatRun,
  applyReflection,
  completeReminderDirect,
  confirmToolCall,
  deleteChatThread,
  getChat,
  getChats,
  getCompanionStats,
  getDueReminders,
  getGreeting,
  getHealth,
  getLlmStatus,
  getSettings,
  recordDpoFeedback,
  recordSftFeedback,
  reflectChat,
  saveChatThread,
  searchChats,
  snoozeReminderDirect,
  streamChat,
  undoReflection,
  updateSettings,
  warmupLlm,
  type AppSettings,
  type AttachedTextFile,
  type ChatSearchMatch,
  type ChatThreadSummary,
  type CompanionStats,
  type LlmStatus,
  type ReflectionOutcome,
  type ScheduledReminder
} from './lib/api';
import {
  focusDesktopWindow,
  getNotificationPermission,
  listenTauriEvent,
  playReminderChime,
  requestNotificationPermission,
  setDesktopAlwaysOnTop,
  setDesktopMiniJarMode,
  showDueNotifications,
  syncTrayDueCount,
  unlockAudio
} from './lib/alerts';

const CHAT_STORAGE_KEY = 'marimo.chat.history.v1';
const ACTIVE_CHAT_ID_KEY = 'marimo.activeChatId.v1';
const CHAT_MIGRATED_KEY = 'marimo.chat.migrated.v1';
const LAST_ACTIVE_STORAGE_KEY = 'marimo.lastActiveAt.v1';
const IDLE_GAP_MS = 15 * 60 * 1000;
const DUE_POLL_INTERVAL_MS = 30 * 1000;
const DEFAULT_CONTEXT_LIMIT = 8192;
const DEFAULT_PROMPT_OVERHEAD_TOKENS = 450;

const FALLBACK_SETTINGS: AppSettings = {
  runtimeMode: 'external',
  managedModelPath: '',
  onboardingCompleted: false,
  endpoint: 'http://127.0.0.1:8080/v1',
  model: 'MiniCPM5-2B',
  contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
  enableThinking: false,
  noThinkPrefill: false,
  useCustomSampling: false,
  samplingOverrides: {},
  theme: 'light',
  alwaysOnTop: false,
  devFineTuneCapture: false,
  activeLoraAdapter: '',
  growthFeedbackMode: 'review',
  reflectionDetail: 'concise',
  reminderAlertsEnabled: true,
  muteReminderSound: false,
  notificationSound: 'chime',
  notificationVolume: 70
};

function formatReminderAlertMessage(items: ScheduledReminder[]): string {
  if (items.length === 1) {
    return `Reminder due: ${items[0].task} (${items[0].dueLabel}).`;
  }
  const lines = items.map((item) => `- ${item.task} (${item.dueLabel})`);
  return `Reminders due now:\n${lines.join('\n')}`;
}

function makeId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function isRawFetchError(message: string): boolean {
  const lower = message.trim().toLowerCase();
  return (
    lower === 'fetch failed' ||
    lower === 'failed to fetch' ||
    lower.includes('networkerror when attempting to fetch') ||
    lower.includes('load failed')
  );
}

function formatUnreachableMessage(endpoint: string): string {
  return `Could not reach the local LLM server at ${endpoint}. Make sure it is running and check your endpoint in Settings.`;
}

function loadSavedMessages(): UiMessage[] {
  try {
    const raw = localStorage.getItem(CHAT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (m): m is UiMessage =>
          Boolean(m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant'))
      )
      .map((m) => ({
        ...m,
        content: typeof m.content === 'string' ? m.content : '',
        toolCalls: Array.isArray(m.toolCalls)
          ? m.toolCalls.map((tc) =>
              tc.status === 'pending_confirm' || tc.status === 'running'
                ? { ...tc, status: 'error' as const, result: 'Interrupted before completion.' }
                : tc
            )
          : undefined
      }))
      .filter(
        (m) =>
          m.role === 'user' ||
          m.content.length > 0 ||
          (m.thinking && m.thinking.trim().length > 0) ||
          (m.toolCalls && m.toolCalls.length > 0)
      );
  } catch {
    return [];
  }
}

export const App: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [llmStatus, setLlmStatus] = useState<LlmStatus | null>(null);
  const [checkingConnection, setCheckingConnection] = useState(false);

  const [messages, setMessages] = useState<UiMessage[]>(loadSavedMessages);
  const [activeChatId, setActiveChatId] = useState<string>(() => {
    try {
      return localStorage.getItem(ACTIVE_CHAT_ID_KEY) || makeId();
    } catch {
      return makeId();
    }
  });
  const [chatList, setChatList] = useState<ChatThreadSummary[]>([]);
  const [threadsMenuOpen, setThreadsMenuOpen] = useState(false);
  const [threadFilter, setThreadFilter] = useState('');
  const [threadSearchResults, setThreadSearchResults] = useState<ChatSearchMatch[]>([]);
  const [threadSearching, setThreadSearching] = useState(false);
  const [reflectionProposal, setReflectionProposal] = useState<ReflectionOutcome | null>(null);
  const [reflectionUndo, setReflectionUndo] = useState<{
    previousMemoryContent?: string;
    previousVoiceContent?: string;
  } | null>(null);

  const [attachedFile, setAttachedFile] = useState<AttachedTextFile | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isReadingOrTool, setIsReadingOrTool] = useState(false);
  const [isWrappingUp, setIsWrappingUp] = useState(false);
  const [chatNotice, setChatNotice] = useState<string | null>(null);
  const [promptOverheadTokens, setPromptOverheadTokens] = useState(DEFAULT_PROMPT_OVERHEAD_TOKENS);
  const [corePromptTokens, setCorePromptTokens] = useState<number | null>(null);
  const [memoryRefreshKey, setMemoryRefreshKey] = useState(0);

  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryMenuOpen, setMemoryMenuOpen] = useState(false);
  const [memoryInitialPath, setMemoryInitialPath] = useState('MEMORY.md');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [orbSettled, setOrbSettled] = useState(false);
  const [miniJarMode, setMiniJarMode] = useState(false);
  const [companionStats, setCompanionStats] = useState<CompanionStats | null>(null);
  const [timeOfDay, setTimeOfDay] = useState<TimeOfDayMood>(() => getTimeOfDayMood());
  const [dueReminders, setDueReminders] = useState<ScheduledReminder[]>([]);
  const [greeting, setGreeting] = useState<string | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | 'unsupported'
  >(getNotificationPermission);

  const abortRef = useRef<AbortController | null>(null);
  const currentRunIdRef = useRef<string | null>(null);
  const settledTimerRef = useRef<number | null>(null);
  const promptedAlertsRef = useRef(false);
  const pollingDueRef = useRef(false);
  const notifiedInSessionRef = useRef<Set<string>>(new Set());
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const settingsLoadedRef = useRef(false);
  const memoryMenuRef = useRef<HTMLDivElement | null>(null);
  const threadsMenuRef = useRef<HTMLDivElement | null>(null);
  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;
  const chatsBootstrappedRef = useRef(false);

  const triggerSettledOrb = useCallback(() => {
    setOrbSettled(true);
    if (settledTimerRef.current !== null) {
      window.clearTimeout(settledTimerRef.current);
    }
    settledTimerRef.current = window.setTimeout(() => {
      setOrbSettled(false);
      settledTimerRef.current = null;
    }, 1400);
  }, []);

  const ensureAlertPermissionsFromGesture = useCallback(async (askNotification: boolean) => {
    await unlockAudio();
    if (askNotification && getNotificationPermission() === 'default') {
      const nextPerm = await requestNotificationPermission();
      setNotificationPermission(nextPerm);
    } else {
      setNotificationPermission(getNotificationPermission());
    }
  }, []);

  const pollDueReminders = useCallback(async () => {
    if (!settingsRef.current.reminderAlertsEnabled) {
      setDueReminders([]);
      syncTrayDueCount(0);
      return;
    }
    if (pollingDueRef.current) return;
    pollingDueRef.current = true;
    try {
      const resp = await getDueReminders();
      if (!settingsRef.current.reminderAlertsEnabled) {
        setDueReminders([]);
        syncTrayDueCount(0);
        return;
      }
      setDueReminders(resp.due);
      syncTrayDueCount(resp.due.length);
      const freshItems = resp.newlyDue.filter((item) => !notifiedInSessionRef.current.has(item.id));
      const activeIds = new Set(resp.due.map((d) => d.id));
      for (const id of notifiedInSessionRef.current) {
        if (!activeIds.has(id)) {
          notifiedInSessionRef.current.delete(id);
        }
      }
      if (freshItems.length > 0) {
        for (const item of freshItems) {
          notifiedInSessionRef.current.add(item.id);
        }
        const currentSettings = settingsRef.current;
        if (!currentSettings.muteReminderSound) {
          void playReminderChime(
            currentSettings.notificationSound,
            currentSettings.notificationVolume
          );
        }
        showDueNotifications(freshItems, () => {
          focusDesktopWindow();
        });
        const alertMsg: UiMessage = {
          id: makeId(),
          role: 'assistant',
          content: formatReminderAlertMessage(freshItems)
        };
        setMessages((prev) => [...prev, alertMsg]);
      }
    } catch {
      // ignore if backend is unavailable
    } finally {
      pollingDueRef.current = false;
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const [health, stats] = await Promise.all([
        getHealth(),
        getCompanionStats().catch(() => null)
      ]);
      if (typeof health.promptOverheadTokens === 'number' && health.promptOverheadTokens > 0) {
        setPromptOverheadTokens(health.promptOverheadTokens);
      }
      if (typeof health.corePromptTokens === 'number') {
        setCorePromptTokens(health.corePromptTokens);
      }
      if (stats) {
        setCompanionStats(stats);
      }
    } catch {
      // ignore if server unavailable
    }
  }, []);

  const refreshConnection = useCallback(async () => {
    setCheckingConnection(true);
    try {
      const status = await getLlmStatus();
      setLlmStatus(status);
    } catch (err) {
      setLlmStatus({
        connected: false,
        endpoint: settings.endpoint,
        model: settings.model,
        models: [],
        error: err instanceof Error ? err.message : 'Backend unavailable'
      });
    } finally {
      setCheckingConnection(false);
    }
  }, [settings.endpoint, settings.model]);

  const refreshChatList = useCallback(async () => {
    try {
      const resp = await getChats();
      setChatList(resp.chats);
      return resp.chats;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    if (!threadsMenuOpen) return;
    const query = threadFilter.trim();
    if (!query) {
      setThreadSearchResults([]);
      setThreadSearching(false);
      return;
    }

    let cancelled = false;
    setThreadSearching(true);
    setThreadSearchResults([]);
    const timer = window.setTimeout(() => {
      void searchChats(query)
        .then((resp) => {
          if (!cancelled) {
            setThreadSearchResults(resp.matches);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setThreadSearchResults([]);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setThreadSearching(false);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [threadFilter, threadsMenuOpen]);

  useEffect(() => {
    getSettings()
      .then((loaded) => {
        settingsLoadedRef.current = true;
        settingsRef.current = loaded;
        setSettings(loaded);
        if (loaded.alwaysOnTop) {
          setDesktopAlwaysOnTop(true);
        }
        if (loaded.reminderAlertsEnabled) {
          void pollDueReminders();
        }
        return getLlmStatus();
      })
      .then((status) => {
        setLlmStatus(status);
        if (!settingsRef.current.onboardingCompleted && !status.connected) {
          setOnboardingOpen(true);
        } else if (
          !status.connected &&
          settingsRef.current.runtimeMode === 'managed' &&
          settingsRef.current.managedModelPath
        ) {
          // Managed llama-server boots asynchronously (~2-6s); poll briefly so UI connects automatically.
          let attempts = 0;
          const retryBoot = () => {
            attempts += 1;
            window.setTimeout(() => {
              void getLlmStatus()
                .then((next) => {
                  setLlmStatus(next);
                  if (!next.connected && attempts < 6) {
                    retryBoot();
                  }
                })
                .catch(() => {
                  if (attempts < 6) retryBoot();
                });
            }, 2000);
          };
          retryBoot();
        }
      })
      .catch(() => {
        refreshConnection();
      });
    refreshHealth();

    // Bootstrap persistent chat threads and migrate legacy localStorage history once.
    void (async () => {
      try {
        const listResp = await getChats();
        const existingChats = listResp.chats;
        setChatList(existingChats);

        const migrated = localStorage.getItem(CHAT_MIGRATED_KEY) === '1';
        const localMessages = loadSavedMessages();
        const currentId = activeChatIdRef.current;

        if (!migrated && localMessages.length > 0 && !existingChats.some((c) => c.id === currentId)) {
          await saveChatThread(currentId, { messages: localMessages });
          localStorage.setItem(CHAT_MIGRATED_KEY, '1');
          localStorage.setItem(ACTIVE_CHAT_ID_KEY, currentId);
          await refreshChatList();
        } else if (existingChats.some((c) => c.id === currentId)) {
          const loaded = await getChat(currentId);
          if (loaded?.chat?.messages) {
            setMessages(loaded.chat.messages);
          }
          localStorage.setItem(CHAT_MIGRATED_KEY, '1');
        } else if (localMessages.length === 0 && existingChats.length > 0) {
          const latest = existingChats[0];
          const loaded = await getChat(latest.id);
          if (loaded?.chat) {
            setActiveChatId(loaded.chat.id);
            setMessages(loaded.chat.messages);
            localStorage.setItem(ACTIVE_CHAT_ID_KEY, loaded.chat.id);
          }
          localStorage.setItem(CHAT_MIGRATED_KEY, '1');
        } else {
          localStorage.setItem(CHAT_MIGRATED_KEY, '1');
        }
      } catch {
        // backend unavailable; localStorage fallback remains active
      } finally {
        chatsBootstrappedRef.current = true;
      }
    })();

    const now = Date.now();
    let shouldCheckGreeting = messages.length === 0;
    try {
      const prevRaw = localStorage.getItem(LAST_ACTIVE_STORAGE_KEY);
      if (prevRaw) {
        const prevTs = Number(prevRaw);
        if (Number.isFinite(prevTs) && now - prevTs >= IDLE_GAP_MS) {
          shouldCheckGreeting = true;
        }
      } else {
        shouldCheckGreeting = true;
      }
      localStorage.setItem(LAST_ACTIVE_STORAGE_KEY, String(now));
    } catch {
      // ignore storage errors
    }

    if (shouldCheckGreeting) {
      getGreeting()
        .then((resp) => {
          if (resp.greeting) {
            setGreeting(resp.greeting);
          }
        })
        .catch(() => {
          // ignore if backend unavailable
        });
    }
  }, []);

  useEffect(() => {
    const handleFocus = () => {
      void refreshConnection();
      if (settingsRef.current.reminderAlertsEnabled) {
        void pollDueReminders();
      }
      try {
        localStorage.setItem(LAST_ACTIVE_STORAGE_KEY, String(Date.now()));
      } catch {
        // ignore storage errors
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        try {
          localStorage.setItem(LAST_ACTIVE_STORAGE_KEY, String(Date.now()));
        } catch {
          // ignore
        }
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshConnection, pollDueReminders]);

  useEffect(() => {
    if (!settings.reminderAlertsEnabled) {
      setDueReminders([]);
      syncTrayDueCount(0);
      return;
    }

    if (settingsLoadedRef.current) {
      void pollDueReminders();
    }

    const intervalId = window.setInterval(() => {
      void pollDueReminders();
    }, DUE_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [settings.reminderAlertsEnabled, pollDueReminders]);

  useEffect(() => {
    try {
      localStorage.setItem(ACTIVE_CHAT_ID_KEY, activeChatId);
    } catch {
      // ignore storage errors
    }
  }, [activeChatId]);

  useEffect(() => {
    try {
      if (messages.length === 0) {
        localStorage.removeItem(CHAT_STORAGE_KEY);
      } else {
        localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(messages));
      }
    } catch {
      // ignore quota/storage errors
    }

    if (!chatsBootstrappedRef.current || isStreaming || messages.length === 0) {
      return;
    }

    const timer = window.setTimeout(() => {
      void saveChatThread(activeChatIdRef.current, { messages })
        .then(() => refreshChatList())
        .catch(() => {
          // ignore offline persistence failures
        });
    }, 350);

    return () => window.clearTimeout(timer);
  }, [messages, isStreaming, refreshChatList]);

  useEffect(() => {
    if (!memoryMenuOpen && !threadsMenuOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (memoryMenuRef.current && !memoryMenuRef.current.contains(e.target as Node)) {
        setMemoryMenuOpen(false);
      }
      if (threadsMenuRef.current && !threadsMenuRef.current.contains(e.target as Node)) {
        setThreadsMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMemoryMenuOpen(false);
        setThreadsMenuOpen(false);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [memoryMenuOpen, threadsMenuOpen]);

  useEffect(() => {
    document.documentElement.setAttribute(
      'data-theme',
      settings.theme === 'dark-moss' ? 'dark-moss' : 'light'
    );
  }, [settings.theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-mini-jar', miniJarMode ? 'true' : 'false');
    return () => {
      document.documentElement.removeAttribute('data-mini-jar');
    };
  }, [miniJarMode]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setTimeOfDay(getTimeOfDayMood());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenTauriEvent('marimo://toggle-mini-jar', () => {
      setMiniJarMode((prev) => {
        const next = !prev;
        setDesktopMiniJarMode(next, settingsRef.current.alwaysOnTop);
        if (!next) {
          void warmupLlm().catch(() => {});
        }
        return next;
      });
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleToggleAlwaysOnTop = async () => {
    const nextVal = !settings.alwaysOnTop;
    setSettings((prev) => ({ ...prev, alwaysOnTop: nextVal }));
    setDesktopAlwaysOnTop(nextVal);
    try {
      const saved = await updateSettings({ alwaysOnTop: nextVal });
      setSettings(saved);
    } catch {
      // keep optimistic UI state if offline
    }
  };

  const handleToggleMiniJar = (next: boolean) => {
    setMemoryMenuOpen(false);
    setThreadsMenuOpen(false);
    setMiniJarMode(next);
    setDesktopMiniJarMode(next, settingsRef.current.alwaysOnTop);
  };

  const handleToggleThinking = async () => {
    const nextVal = !settings.enableThinking;
    setSettings((prev) => ({ ...prev, enableThinking: nextVal }));
    try {
      const saved = await updateSettings({ enableThinking: nextVal });
      setSettings(saved);
    } catch {
      // keep optimistic UI state if offline
    }
  };

  const handleApplyPreset = async (endpoint: string) => {
    setCheckingConnection(true);
    try {
      const saved = await updateSettings({ endpoint });
      setSettings(saved);
      const status = await getLlmStatus();
      setLlmStatus(status);
    } finally {
      setCheckingConnection(false);
    }
  };

  const handleSendMessage = async (text: string) => {
    const shouldAskNotifications = !promptedAlertsRef.current;
    promptedAlertsRef.current = true;
    void ensureAlertPermissionsFromGesture(shouldAskNotifications);
    setGreeting(null);

    try {
      localStorage.setItem(LAST_ACTIVE_STORAGE_KEY, String(Date.now()));
    } catch {
      // ignore
    }

    const userMsg: UiMessage = {
      id: makeId(),
      role: 'user',
      content: text,
      attachmentName: attachedFile?.name
    };
    const assistantId = makeId();
    const assistantPlaceholder: UiMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      thinking: '',
      toolCalls: []
    };

    const nextHistory = [...messages, userMsg];
    const attachmentToSend = attachedFile;

    setMessages([...nextHistory, assistantPlaceholder]);
    setAttachedFile(null);
    setChatNotice(null);
    setIsStreaming(true);
    setIsReadingOrTool(Boolean(attachmentToSend));

    const controller = new AbortController();
    abortRef.current = controller;
    currentRunIdRef.current = null;

    const patchAssistant = (updater: (msg: UiMessage) => UiMessage) => {
      setMessages((prev) => prev.map((m) => (m.id === assistantId ? updater(m) : m)));
    };

    try {
      await streamChat(
        {
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          attachment: attachmentToSend,
          enableThinking: settings.enableThinking
        },
        (event) => {
          switch (event.type) {
            case 'run_started':
              currentRunIdRef.current = event.data.runId;
              if (event.data.trimmedCount && event.data.trimmedCount > 0) {
                setChatNotice(
                  `Trimmed ${event.data.trimmedCount} older message${event.data.trimmedCount === 1 ? '' : 's'} to fit the ${settings.contextLimitTokens} context budget.`
                );
              }
              break;

            case 'thinking':
              setIsReadingOrTool(false);
              patchAssistant((m) => ({
                ...m,
                thinking: (m.thinking ?? '') + event.data.text
              }));
              break;

            case 'token':
              setIsReadingOrTool(false);
              patchAssistant((m) => ({
                ...m,
                content: m.content + event.data.text
              }));
              break;

            case 'tool_confirm_required': {
              setIsReadingOrTool(true);
              const item: ToolCallCardItem = {
                toolCallId: event.data.toolCallId,
                runId: event.data.runId,
                toolName: event.data.toolName,
                serverName: event.data.serverName,
                source: 'mcp',
                arguments: event.data.arguments,
                status: 'pending_confirm'
              };
              patchAssistant((m) => ({
                ...m,
                toolCalls: [...(m.toolCalls ?? []), item]
              }));
              break;
            }

            case 'tool_start': {
              setIsReadingOrTool(true);
              patchAssistant((m) => {
                const existing = m.toolCalls ?? [];
                const idx = existing.findIndex((t) => t.toolCallId === event.data.toolCallId);
                if (idx >= 0) {
                  const updated = [...existing];
                  updated[idx] = { ...updated[idx], status: 'running' };
                  return { ...m, toolCalls: updated };
                }
                return {
                  ...m,
                  toolCalls: [
                    ...existing,
                    {
                      toolCallId: event.data.toolCallId,
                      toolName: event.data.toolName,
                      serverName: event.data.serverName,
                      source: event.data.source,
                      arguments: event.data.arguments,
                      status: 'running'
                    }
                  ]
                };
              });
              break;
            }

            case 'tool_result': {
              setIsReadingOrTool(false);
              const writtenFile = event.data.writtenFile;
              if (event.data.status === 'completed') {
                setMemoryRefreshKey((k) => k + 1);
                refreshHealth();
                if (writtenFile) {
                  triggerSettledOrb();
                  if (writtenFile === 'REMINDERS.md') {
                    void pollDueReminders();
                  }
                }
              }
              patchAssistant((m) => {
                const existing = m.toolCalls ?? [];
                const idx = existing.findIndex((t) => t.toolCallId === event.data.toolCallId);
                const nextSavedFiles =
                  event.data.status === 'completed' && writtenFile
                    ? m.savedFiles?.includes(writtenFile)
                      ? m.savedFiles
                      : [...(m.savedFiles ?? []), writtenFile]
                    : m.savedFiles;

                if (idx >= 0) {
                  const updated = [...existing];
                  updated[idx] = {
                    ...updated[idx],
                    status: event.data.status,
                    result: event.data.result
                  };
                  return { ...m, toolCalls: updated, savedFiles: nextSavedFiles };
                }
                return {
                  ...m,
                  savedFiles: nextSavedFiles,
                  toolCalls: [
                    ...existing,
                    {
                      toolCallId: event.data.toolCallId,
                      toolName: event.data.toolName,
                      serverName: event.data.serverName,
                      arguments: {},
                      status: event.data.status,
                      result: event.data.result
                    }
                  ]
                };
              });
              break;
            }

            case 'error': {
              setIsReadingOrTool(false);
              const rawMsg = event.data.message || 'Unknown error';
              const unreachable = event.data.code === 'llm_unreachable' || isRawFetchError(rawMsg);
              const targetEndpoint = event.data.endpoint ?? settings.endpoint;
              const displayMsg = isRawFetchError(rawMsg)
                ? formatUnreachableMessage(targetEndpoint)
                : rawMsg;

              if (unreachable) {
                setLlmStatus((prev) => ({
                  connected: false,
                  endpoint: targetEndpoint,
                  model: prev?.model ?? settings.model,
                  models: [],
                  error: displayMsg
                }));
              }

              patchAssistant((m) => ({
                ...m,
                content: unreachable
                  ? m.content
                    ? `${m.content}\n\n${displayMsg}`
                    : displayMsg
                  : m.content
                    ? `${m.content}\n\n[Error: ${displayMsg}]`
                    : `Error: ${displayMsg}`
              }));
              break;
            }

            case 'done':
              setIsReadingOrTool(false);
              break;
          }
        },
        controller.signal
      );
    } catch (err) {
      if (!controller.signal.aborted) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const unreachable = isRawFetchError(rawMsg);
        const displayMsg = unreachable ? formatUnreachableMessage(settings.endpoint) : rawMsg;
        if (unreachable) {
          setLlmStatus((prev) => ({
            connected: false,
            endpoint: settings.endpoint,
            model: prev?.model ?? settings.model,
            models: [],
            error: displayMsg
          }));
        }
        patchAssistant((m) => ({
          ...m,
          content: unreachable
            ? m.content
              ? `${m.content}\n\n${displayMsg}`
              : displayMsg
            : m.content
              ? `${m.content}\n\n[Error: ${displayMsg}]`
              : `Error: ${displayMsg}`
        }));
        refreshConnection();
      }
    } finally {
      if (controller.signal.aborted) {
        setMessages((prev) =>
          prev
            .map((m) => {
              if (m.id !== assistantId) return m;
              const updatedTools = m.toolCalls?.map((tc) =>
                tc.status === 'pending_confirm' || tc.status === 'running'
                  ? { ...tc, status: 'error' as const, result: 'Stopped by user.' }
                  : tc
              );
              return { ...m, toolCalls: updatedTools };
            })
            .filter(
              (m) =>
                m.id !== assistantId ||
                m.content.length > 0 ||
                (m.thinking && m.thinking.trim().length > 0) ||
                (m.toolCalls && m.toolCalls.length > 0)
            )
        );
      }
      abortRef.current = null;
      currentRunIdRef.current = null;
      setIsStreaming(false);
      setIsReadingOrTool(false);
    }
  };

  const handleStopStreaming = () => {
    const runId = currentRunIdRef.current;
    abortRef.current?.abort();
    if (runId) {
      void abortChatRun(runId);
    }
  };

  const handleNewChat = () => {
    if (isStreaming) return;
    setThreadsMenuOpen(false);
    setActiveChatId(makeId());
    setMessages([]);
    setAttachedFile(null);
    setChatNotice(null);
    setReflectionProposal(null);
    setReflectionUndo(null);
  };

  const handleSelectChat = async (chatId: string) => {
    if (isStreaming) return;
    setThreadsMenuOpen(false);
    try {
      const resp = await getChat(chatId);
      setActiveChatId(resp.chat.id);
      setMessages(resp.chat.messages);
      setAttachedFile(null);
      setChatNotice(null);
      setReflectionProposal(null);
      setReflectionUndo(null);
    } catch {
      // ignore load error
    }
  };

  const handleDeleteChat = async (chatId: string) => {
    if (isStreaming) return;
    try {
      await deleteChatThread(chatId);
      const updated = await refreshChatList();
      if (chatId === activeChatId) {
        if (updated.length > 0) {
          await handleSelectChat(updated[0].id);
        } else {
          handleNewChat();
        }
      }
    } catch {
      // ignore delete error
    }
  };

  const handleWrapUpChat = async () => {
    if (isStreaming || isWrappingUp || messages.length === 0) return;
    setIsWrappingUp(true);
    setChatNotice(null);
    setReflectionUndo(null);
    try {
      await saveChatThread(activeChatId, { messages }).catch(() => undefined);
      const outcome = await reflectChat(
        messages.map((m) => ({ role: m.role, content: m.content })),
        activeChatId
      );
      setMemoryRefreshKey((k) => k + 1);
      refreshHealth();
      triggerSettledOrb();
      void refreshChatList();

      const hasProposals =
        outcome.proposedMemoryFacts.length > 0 || outcome.proposedVoiceCues.length > 0;

      if (outcome.mode === 'review' && hasProposals) {
        setReflectionProposal(outcome);
        setChatNotice(
          outcome.dailyNoteFile
            ? `Saved daily note to ${outcome.dailyNoteFile}. Review what Marimo noticed below.`
            : 'Review what Marimo noticed below.'
        );
      } else {
        setReflectionProposal(null);
        const totalLearned =
          outcome.appliedMemoryFacts.length + outcome.appliedVoiceCues.length;
        if (outcome.mode === 'auto-summary' && totalLearned > 0) {
          setReflectionUndo({
            previousMemoryContent: outcome.previousMemoryContent,
            previousVoiceContent: outcome.previousVoiceContent
          });
          setChatNotice(
            `Saved reflection${outcome.dailyNoteFile ? ` to ${outcome.dailyNoteFile}` : ''} and learned ${totalLearned} update${totalLearned === 1 ? '' : 's'}.`
          );
        } else if (outcome.mode !== 'quiet') {
          setChatNotice(
            outcome.dailyNoteFile
              ? `Saved reflection to ${outcome.dailyNoteFile}`
              : 'Reflection saved.'
          );
          setTimeout(() => setChatNotice(null), 4500);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatNotice(`Reflection failed: ${msg}`);
    } finally {
      setIsWrappingUp(false);
    }
  };

  const handleApplyReflection = async (memoryFacts: string[], voiceCues: string[]) => {
    try {
      const applied = await applyReflection(memoryFacts, voiceCues);
      setReflectionProposal(null);
      setMemoryRefreshKey((k) => k + 1);
      refreshHealth();
      triggerSettledOrb();
      const total = applied.appliedMemoryFacts.length + applied.appliedVoiceCues.length;
      if (total > 0) {
        setReflectionUndo({
          previousMemoryContent: applied.previousMemoryContent,
          previousVoiceContent: applied.previousVoiceContent
        });
        setChatNotice(`Saved ${total} learned update${total === 1 ? '' : 's'}.`);
      } else {
        setChatNotice('Kept daily note only.');
        setTimeout(() => setChatNotice(null), 3500);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatNotice(`Reflection failed: ${msg}`);
    }
  };

  const handleUndoReflection = async () => {
    if (!reflectionUndo) return;
    try {
      await undoReflection(
        reflectionUndo.previousMemoryContent,
        reflectionUndo.previousVoiceContent
      );
      setReflectionUndo(null);
      setMemoryRefreshKey((k) => k + 1);
      refreshHealth();
      setChatNotice('Undid learned memory/voice updates.');
      setTimeout(() => setChatNotice(null), 3500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatNotice(`Reflection failed: ${msg}`);
    }
  };

  const handleMarkSftGood = async (msgIndex: number) => {
    const slice = messages
      .slice(0, msgIndex + 1)
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
    try {
      const res = await recordSftFeedback(slice);
      setChatNotice(`Saved SFT example (${res.stats.sftCount} total).`);
      setTimeout(() => setChatNotice(null), 3000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatNotice(`Capture failed: ${msg}`);
    }
  };

  const handleSaveDpoCorrection = async (msgIndex: number, chosenText: string) => {
    const targetMsg = messages[msgIndex];
    if (!targetMsg || targetMsg.role !== 'assistant') return;

    const contextBefore = messages
      .slice(0, msgIndex)
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));

    if (contextBefore.length === 0 || contextBefore[contextBefore.length - 1].role !== 'user') {
      setChatNotice('DPO capture needs a preceding user message.');
      return;
    }

    try {
      const res = await recordDpoFeedback(contextBefore, chosenText, targetMsg.content);
      await recordSftFeedback([...contextBefore, { role: 'assistant', content: chosenText }]).catch(
        () => undefined
      );
      setChatNotice(`Saved DPO preference pair (${res.stats.dpoCount} total).`);
      setTimeout(() => setChatNotice(null), 3500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setChatNotice(`Capture failed: ${msg}`);
    }
  };

  const handleOpenMemoryAt = (filePath: string) => {
    setMemoryMenuOpen(false);
    setMemoryInitialPath(filePath);
    setMemoryOpen(true);
  };

  const handleCompleteDueReminder = async (reminder: ScheduledReminder) => {
    void ensureAlertPermissionsFromGesture(false);
    await completeReminderDirect(reminder.rawLine);
    setMemoryRefreshKey((k) => k + 1);
    triggerSettledOrb();
    await pollDueReminders();
  };

  const handleSnoozeDueReminder = async (reminder: ScheduledReminder) => {
    void ensureAlertPermissionsFromGesture(false);
    await snoozeReminderDirect(reminder.rawLine, 15);
    setMemoryRefreshKey((k) => k + 1);
    triggerSettledOrb();
    await pollDueReminders();
  };

  const handleEnableAlerts = async () => {
    await ensureAlertPermissionsFromGesture(true);
  };

  const handleConfirmTool = async (
    runId: string,
    toolCallId: string,
    approved: boolean,
    alwaysAllow = false
  ) => {
    try {
      await confirmToolCall(runId, toolCallId, approved, alwaysAllow);
    } catch {
      // stream may have closed
    }
  };

  const estimatedContextTokens = useMemo(() => {
    const chatChars = messages.reduce((sum, m) => sum + m.content.length + 24, 0);
    const attachmentChars = attachedFile ? attachedFile.content.length : 0;
    return promptOverheadTokens + Math.ceil((chatChars + attachmentChars) / 4);
  }, [messages, attachedFile, promptOverheadTokens]);

  const orbState: MarimoOrbState = isReadingOrTool || attachedFile
    ? 'reading'
    : isStreaming
      ? 'thinking'
      : orbSettled
        ? 'settled'
        : llmStatus !== null && !llmStatus.connected
          ? 'sleepy'
          : 'idle';

  const statusDotClass =
    llmStatus === null ? '' : llmStatus.connected ? 'connected' : 'disconnected';

  const milestoneSuffix = companionStats
    ? companionStats.daysActive > 0
      ? `Day ${companionStats.daysActive} · ${companionStats.totalNotes} notes · ${companionStats.memoryFactsCount} pinned`
      : `${companionStats.memoryFactsCount} pinned`
    : undefined;

  if (miniJarMode) {
    return (
      <MiniJarView
        orbState={orbState}
        dueCount={dueReminders.length}
        connected={llmStatus === null ? true : llmStatus.connected}
        stats={companionStats}
        timeOfDay={timeOfDay}
        onExpand={() => {
          handleToggleMiniJar(false);
          void warmupLlm().catch(() => {});
        }}
      />
    );
  }

  return (
    <div className={`app-shell time-${timeOfDay}`}>
      <header className="topbar">
        <div className="brand">
          <MarimoOrb
            state={orbState}
            hasDue={dueReminders.length > 0}
            size={38}
            titleSuffix={milestoneSuffix}
          />
          <div className="brand-meta">
            <div className="brand-title-row">
              <span className="brand-title">My Marimo</span>
              <span
                className={`status-dot ${statusDotClass}`}
                title={
                  llmStatus?.connected
                    ? `Connected: ${llmStatus.endpoint}`
                    : `Disconnected: ${llmStatus?.error ?? 'checking...'}`
                }
              />
            </div>
            <span className="brand-sub">{settings.model}</span>
          </div>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className={`pill-btn ${settings.enableThinking ? 'active' : ''}`}
            onClick={handleToggleThinking}
            title="Toggle MiniCPM5 thinking mode"
          >
            <Brain size={13} />
            Thinking
          </button>

          <div className="memory-menu-wrap" ref={memoryMenuRef}>
            <button
              type="button"
              className={`pill-btn ${memoryOpen || memoryMenuOpen ? 'active' : ''}`}
              onClick={() => setMemoryMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={memoryMenuOpen}
              title="Open Soul, Memory, Reminders, or Notes"
            >
              <BookOpen size={13} />
              Memory
              {dueReminders.length > 0 && <span className="menu-due-dot" aria-hidden="true" />}
              <ChevronDown size={12} />
            </button>

            {memoryMenuOpen && (
              <div className="memory-menu" role="menu" aria-label="Memory sections">
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={() => handleOpenMemoryAt('SOUL.md')}
                >
                  <Sprout size={14} />
                  <span>Soul</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={() => handleOpenMemoryAt('MEMORY.md')}
                >
                  <BookOpen size={14} />
                  <span>Memory</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={() => handleOpenMemoryAt('VOICE.md')}
                >
                  <MessageCircleHeart size={14} />
                  <span>How we talk</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={() => handleOpenMemoryAt('REMINDERS.md')}
                >
                  <ListChecks size={14} />
                  <span>Reminders</span>
                  {dueReminders.length > 0 && (
                    <span className="memory-menu-badge">{dueReminders.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={() => handleOpenMemoryAt(todayNotePath())}
                >
                  <NotebookPen size={14} />
                  <span>Today&apos;s notes</span>
                </button>
              </div>
            )}
          </div>

          <div className="memory-menu-wrap" ref={threadsMenuRef}>
            <button
              type="button"
              className={`icon-btn ${threadsMenuOpen ? 'active' : ''}`}
              onClick={() => {
                setMemoryMenuOpen(false);
                const next = !threadsMenuOpen;
                setThreadsMenuOpen(next);
                if (next) {
                  setThreadFilter('');
                  setThreadSearchResults([]);
                }
                void refreshChatList();
              }}
              aria-haspopup="menu"
              aria-expanded={threadsMenuOpen}
              title="Conversations"
              aria-label="Conversations"
            >
              <History size={15} />
            </button>

            {threadsMenuOpen && (
              <div className="memory-menu threads-menu" role="menu" aria-label="Conversations">
                <button
                  type="button"
                  role="menuitem"
                  className="memory-menu-item"
                  onClick={handleNewChat}
                  disabled={isStreaming}
                >
                  <MessageSquarePlus size={14} />
                  <span>New conversation</span>
                </button>
                <div className="thread-search-wrap">
                  <input
                    type="search"
                    className="thread-search-input"
                    placeholder="Filter conversations..."
                    aria-label="Filter conversations"
                    value={threadFilter}
                    onChange={(e) => setThreadFilter(e.target.value)}
                  />
                </div>
                {threadFilter.trim() ? (
                  threadSearching ? (
                    <div className="thread-menu-empty">Searching...</div>
                  ) : threadSearchResults.length > 0 ? (
                    threadSearchResults.map((match, idx) => (
                      <button
                        key={`${match.chatId}-${idx}`}
                        type="button"
                        role="menuitem"
                        className="thread-search-result"
                        onClick={() => void handleSelectChat(match.chatId)}
                        disabled={isStreaming}
                        title={match.title}
                      >
                        <span className="thread-menu-title">{match.title}</span>
                        <span className="thread-search-snippet">
                          {match.role === 'user' ? 'You' : 'Marimo'}: {match.snippet}
                        </span>
                      </button>
                    ))
                  ) : (
                    <div className="thread-menu-empty">No matching messages.</div>
                  )
                ) : (
                  <>
                    {chatList.length > 0 && <div className="menu-divider" />}
                    {chatList.map((thread) => (
                      <div
                        key={thread.id}
                        className={`thread-menu-row ${thread.id === activeChatId ? 'active' : ''}`}
                      >
                        <button
                          type="button"
                          className="thread-menu-select"
                          onClick={() => void handleSelectChat(thread.id)}
                          disabled={isStreaming}
                          title={thread.preview || thread.title}
                        >
                          <span className="thread-menu-title">{thread.title}</span>
                          <span className="thread-menu-meta">{thread.messageCount} msgs</span>
                        </button>
                        <button
                          type="button"
                          className="thread-menu-delete"
                          onClick={() => void handleDeleteChat(thread.id)}
                          disabled={isStreaming}
                          aria-label={`Delete ${thread.title}`}
                          title="Delete thread"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                    {chatList.length === 0 && (
                      <div className="thread-menu-empty">No conversations yet.</div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className={`icon-btn ${settings.alwaysOnTop ? 'active' : ''}`}
            onClick={() => void handleToggleAlwaysOnTop()}
            title={settings.alwaysOnTop ? 'Unpin from top' : 'Pin always on top'}
            aria-label={settings.alwaysOnTop ? 'Unpin from top' : 'Pin always on top'}
          >
            {settings.alwaysOnTop ? <Pin size={14} /> : <PinOff size={14} />}
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => handleToggleMiniJar(true)}
            title="Float as Mini Marimo Jar"
            aria-label="Float as Mini Marimo Jar"
          >
            <Minimize2 size={14} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setSettingsOpen(true)}
            title="Settings"
            aria-label="Open settings"
          >
            <Settings size={15} />
          </button>
        </div>
      </header>

      <ChatWindow
        messages={messages}
        isStreaming={isStreaming}
        isWrappingUp={isWrappingUp}
        chatNotice={chatNotice}
        greeting={greeting}
        dueReminders={dueReminders}
        notificationPermission={notificationPermission}
        estimatedContextTokens={estimatedContextTokens}
        contextLimitTokens={settings.contextLimitTokens || DEFAULT_CONTEXT_LIMIT}
        corePromptTokens={corePromptTokens ?? undefined}
        llmStatus={llmStatus}
        checkingConnection={checkingConnection}
        attachedFile={attachedFile}
        onAttachFile={setAttachedFile}
        onSendMessage={handleSendMessage}
        onResendMessage={handleSendMessage}
        onStopStreaming={handleStopStreaming}
        onNewChat={handleNewChat}
        onWrapUpChat={handleWrapUpChat}
        onConfirmTool={handleConfirmTool}
        onApplyPreset={handleApplyPreset}
        onRetryConnection={refreshConnection}
        onOpenMemory={handleOpenMemoryAt}
        onCompleteDueReminder={handleCompleteDueReminder}
        onSnoozeDueReminder={handleSnoozeDueReminder}
        onEnableAlerts={handleEnableAlerts}
        onDismissGreeting={() => setGreeting(null)}
        reflectionProposal={reflectionProposal}
        onApplyReflection={handleApplyReflection}
        onDismissReflection={() => setReflectionProposal(null)}
        canUndoReflection={Boolean(reflectionUndo)}
        onUndoReflection={handleUndoReflection}
        devFineTuneCapture={settings.devFineTuneCapture}
        onMarkSftGood={handleMarkSftGood}
        onSaveDpoCorrection={handleSaveDpoCorrection}
      />

      <MemoryDrawer
        open={memoryOpen}
        initialPath={memoryInitialPath}
        refreshKey={memoryRefreshKey}
        onClose={() => {
          setMemoryOpen(false);
          refreshHealth();
          void pollDueReminders();
        }}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        onClose={() => {
          setSettingsOpen(false);
          refreshHealth();
        }}
        onSettingsUpdated={setSettings}
        onStatusUpdated={setLlmStatus}
        onOpenSetupGuide={() => {
          setSettingsOpen(false);
          setOnboardingOpen(true);
        }}
      />

      {onboardingOpen && (
        <OnboardingModal
          onClose={() => setOnboardingOpen(false)}
          onFinished={(nextSettings) => {
            setSettings(nextSettings);
            setOnboardingOpen(false);
            void refreshConnection();
            refreshHealth();
          }}
        />
      )}
    </div>
  );
};
