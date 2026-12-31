import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BookOpen,
  Camera,
  Captions,
  HelpCircle,
  History,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  Moon,
  Phone,
  PhoneOff,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Sun,
  SwitchCamera,
  Wrench,
  X
} from 'lucide-react';
import {
  completeReminder,
  deleteChat,
  forceCloseOmniSession,
  getChat,
  listChats,
  reflectChat,
  searchChats,
  sendTextChat,
  snoozeReminder,
  type ChatThreadSummary,
  type OmniStatus,
  type PublicAppSettings,
  type ReflectionOutcome,
  type ScheduledReminder,
  type StoredChatMessage,
  type StoredToolCall
} from '../lib/api';
import { playConnectChime, playReminderChime, unlockAudio } from '../lib/alerts';
import { OmniAudioCapture, OmniAudioPlayer } from '../lib/omniAudio';
import { OmniRealtimeClient, type PhotoSavedEvent, type ToolConfirmRequest } from '../lib/omniClient';
import { OmniVideoCapture, type CameraFacing, type VisionSource } from '../lib/omniVideo';
import { MarimoOrb, type MarimoOrbState } from './MarimoOrb';
import { ModalDialog } from './ModalDialog';
import { SessionsDrawer } from './SessionsDrawer';

interface LiveStageProps {
  settings: PublicAppSettings;
  omniStatus: OmniStatus | null;
  dueReminders: ScheduledReminder[];
  isLanClient: boolean;
  onToggleTheme: () => void;
  onOpenMemory: (path?: string) => void;
  onOpenSettings: () => void;
  onRefreshStatus: () => void;
  onRefreshReminders?: () => void;
  onLiveActiveChange: (active: boolean) => void;
  onReflectionDone: (outcome: ReflectionOutcome) => void;
}

const CAPTION_HOLD_MS = 12_000;
const CAPTION_JOIN_WINDOW_MS = 3_500;
const CAPTION_JOIN_MAX_CHARS = 420;

type CaptionPhase = 'streaming' | 'recent' | 'dimmed';

function joinCaptionSegments(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  if (/\s$/.test(prev) || /^[\s,.;:!?'"’”)\]]/.test(next)) {
    return `${prev}${next}`;
  }
  return `${prev} ${next}`;
}

export const LiveStage: React.FC<LiveStageProps> = ({
  settings,
  omniStatus,
  dueReminders,
  isLanClient,
  onToggleTheme,
  onOpenMemory,
  onOpenSettings,
  onRefreshStatus,
  onRefreshReminders,
  onLiveActiveChange,
  onReflectionDone
}) => {
  const [liveState, setLiveState] = useState<'idle' | 'connecting' | 'active'>('idle');
  const [switchingVision, setSwitchingVision] = useState(false);
  const [muted, setMuted] = useState(false);
  const [visionSource, setVisionSource] = useState<VisionSource>('off');
  const [videoStream, setVideoStream] = useState<MediaStream | null>(null);
  const [facing, setFacing] = useState<CameraFacing>('user');
  const [showCaptions, setShowCaptions] = useState(true);
  const [captionText, setCaptionText] = useState('');
  const [captionPhase, setCaptionPhase] = useState<CaptionPhase>('recent');
  const [captionTurnKey, setCaptionTurnKey] = useState(0);
  const [captionOverflowTop, setCaptionOverflowTop] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [reconnectNotice, setReconnectNotice] = useState('');
  const [busyConflict, setBusyConflict] = useState(false);
  const [toolConfirm, setToolConfirm] = useState<ToolConfirmRequest | null>(null);
  const [savedPhotoToast, setSavedPhotoToast] = useState<PhotoSavedEvent | null>(null);
  const [toolToast, setToolToast] = useState<{
    toolName: string;
    serverName?: string;
    status: string;
    result?: string;
  } | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [sendingText, setSendingText] = useState(false);

  const [activeChatId, setActiveChatId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<StoredChatMessage[]>([]);
  const [sessions, setSessions] = useState<ChatThreadSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [reflecting, setReflecting] = useState(false);

  const clientRef = useRef<OmniRealtimeClient | null>(null);
  const micRef = useRef<OmniAudioCapture | null>(null);
  const playerRef = useRef<OmniAudioPlayer | null>(null);
  const videoRef = useRef<OmniVideoCapture | null>(null);
  const previewElRef = useRef<HTMLVideoElement | null>(null);
  const visionPopoverRef = useRef<HTMLDivElement | null>(null);
  const activeModalityRef = useRef<'audio' | 'omni'>('audio');
  const draftAssistantRef = useRef('');
  const joinedPrefixRef = useRef('');
  const lastCompletedTextRef = useRef('');
  const lastTurnCompletedAtRef = useRef(0);
  const captionHoldTimerRef = useRef<number | null>(null);
  const photoToastTimerRef = useRef<number | null>(null);
  const photoToastAtRef = useRef(0);
  const toolToastTimerRef = useRef<number | null>(null);
  const pendingToolCallsRef = useRef<StoredToolCall[]>([]);
  const captionScrollRef = useRef<HTMLDivElement | null>(null);
  const isSpeakingRef = useRef(false);
  const suppressConnectChimeRef = useRef(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const clearCaptionHoldTimer = () => {
    if (captionHoldTimerRef.current !== null) {
      window.clearTimeout(captionHoldTimerRef.current);
      captionHoldTimerRef.current = null;
    }
  };

  const scheduleCaptionDim = () => {
    clearCaptionHoldTimer();
    setCaptionPhase('recent');
    captionHoldTimerRef.current = window.setTimeout(() => {
      captionHoldTimerRef.current = null;
      setCaptionPhase('dimmed');
    }, CAPTION_HOLD_MS);
  };

  const updateCaptionOverflow = () => {
    const el = captionScrollRef.current;
    setCaptionOverflowTop(Boolean(el && el.scrollTop > 4));
  };

  const refreshSessions = async (query = searchQuery) => {
    try {
      if (query.trim()) {
        const res = await searchChats(query.trim());
        const unique = new Map<string, ChatThreadSummary>();
        for (const m of res.matches) {
          if (!unique.has(m.chatId)) {
            unique.set(m.chatId, {
              id: m.chatId,
              title: m.title,
              createdAt: m.updatedAt,
              updatedAt: m.updatedAt,
              messageCount: 1,
              preview: m.snippet
            });
          }
        }
        setSessions(Array.from(unique.values()));
      } else {
        const res = await listChats();
        setSessions(res.chats);
      }
    } catch {
      // ignore offline
    }
  };

  useEffect(() => {
    void refreshSessions('');
    return () => {
      clearCaptionHoldTimer();
      if (photoToastTimerRef.current !== null) {
        window.clearTimeout(photoToastTimerRef.current);
      }
      if (toolToastTimerRef.current !== null) {
        window.clearTimeout(toolToastTimerRef.current);
      }
      stopAllMedia();
      clientRef.current?.disconnect();
    };
  }, []);

  useEffect(() => {
    isSpeakingRef.current = isSpeaking;
    if (isSpeaking) {
      clearCaptionHoldTimer();
      if (captionText) setCaptionPhase('streaming');
    } else if (captionText && !draftAssistantRef.current) {
      scheduleCaptionDim();
    }
  }, [isSpeaking]);

  useEffect(() => {
    const el = captionScrollRef.current;
    if (!el) {
      setCaptionOverflowTop(false);
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 48 || captionPhase === 'streaming') {
      el.scrollTop = el.scrollHeight;
    }
    updateCaptionOverflow();
  }, [captionText, showCaptions, composerOpen, captionTurnKey]);

  useEffect(() => {
    onLiveActiveChange(liveState === 'active' || liveState === 'connecting');
  }, [liveState, onLiveActiveChange]);

  useEffect(() => {
    const el = previewElRef.current;
    if (!el) return;
    el.srcObject = videoStream;
    if (videoStream) {
      void el.play().catch(() => {});
    }
  }, [videoStream, visionSource]);

  useEffect(() => {
    playerRef.current?.setVolume((settings.omniOutputVolume ?? 100) / 100);
  }, [settings.omniOutputVolume]);

  // Desktop keyboard shortcuts: M to mute/unmute during a call, / to open typed chat, Esc to close typed sheet.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const isEditing = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
      );
      if (e.key === 'Escape' && composerOpen && !isEditing) {
        setComposerOpen(false);
        return;
      }
      if (isEditing) return;
      if ((e.key === 'm' || e.key === 'M') && liveState === 'active') {
        e.preventDefault();
        setMuted((prev) => {
          const next = !prev;
          micRef.current?.setMuted(next);
          return next;
        });
      } else if (e.key === '/' && !composerOpen && !historyOpen && !helpOpen) {
        e.preventDefault();
        setComposerOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [composerOpen, helpOpen, historyOpen, liveState]);

  const stopVideoOnly = () => {
    videoRef.current?.stop();
    videoRef.current = null;
    setVideoStream(null);
    if (previewElRef.current) {
      previewElRef.current.srcObject = null;
    }
  };

  const stopAllMedia = (options: { keepVideo?: boolean } = {}) => {
    micRef.current?.stop();
    micRef.current = null;
    if (!options.keepVideo) {
      stopVideoOnly();
    }
    playerRef.current?.destroy();
    playerRef.current = null;
    setInputLevel(0);
    setOutputLevel(0);
    setIsSpeaking(false);
    setIsThinking(false);
  };

  const endCall = (
    reason = 'client_closed',
    options: { keepVideo?: boolean; keepMute?: boolean } = {}
  ) => {
    setReconnectNotice('');
    clientRef.current?.close(reason);
    clientRef.current = null;
    stopAllMedia({ keepVideo: options.keepVideo });
    setLiveState('idle');
    if (!options.keepMute) {
      setMuted(false);
    }
    if (!options.keepVideo) {
      setVisionSource('off');
    }
    setToolConfirm(null);
    pendingToolCallsRef.current = [];
    draftAssistantRef.current = '';
    joinedPrefixRef.current = '';
    if (captionText.trim()) {
      scheduleCaptionDim();
    }
    void refreshSessions();
    onRefreshStatus();
  };

  const acquireVideo = async (
    source: VisionSource,
    nextFacing: CameraFacing
  ): Promise<MediaStream | null> => {
    stopVideoOnly();
    if (source === 'off') {
      setVisionSource('off');
      return null;
    }
    const videoCap = new OmniVideoCapture();
    const stream = await videoCap.start(source, {
      facing: nextFacing,
      onEnded: () => {
        // User stopped screen share or camera disconnected externally.
        stopVideoOnly();
        setVisionSource('off');
        if (activeModalityRef.current === 'omni') {
          activeModalityRef.current = 'audio';
          endCall('video_ended');
        }
      }
    });
    videoRef.current = videoCap;
    setVisionSource(source);
    setVideoStream(stream);
    return stream;
  };

  const startCall = async (
    options: { takeover?: boolean; forceVision?: VisionSource; reuseExistingVideo?: boolean } = {}
  ) => {
    setStatusError('');
    setReconnectNotice('');
    setBusyConflict(false);
    setLiveState('connecting');
    clearCaptionHoldTimer();
    setCaptionText('');
    setCaptionPhase('streaming');
    setCaptionTurnKey((k) => k + 1);
    draftAssistantRef.current = '';
    joinedPrefixRef.current = '';
    lastCompletedTextRef.current = '';
    lastTurnCompletedAtRef.current = 0;

    // Synchronously unlock Web Audio inside the user's tap/click gesture for iOS Safari & Android Chrome.
    const player = new OmniAudioPlayer(
      (rms) => {
        setOutputLevel(rms);
        setIsSpeaking(rms > 0.04);
      },
      (settings.omniOutputVolume ?? 100) / 100
    );
    player.prime();
    playerRef.current = player;
    if (settingsRef.current.omniConnectSound ?? true) {
      void unlockAudio();
    }

    const desiredVision: VisionSource =
      options.forceVision ??
      (visionSource !== 'off' ? visionSource : settings.omniVisionEnabled ? 'camera' : 'off');
    const modality: 'audio' | 'omni' = desiredVision === 'off' ? 'audio' : 'omni';
    activeModalityRef.current = modality;

    const client = new OmniRealtimeClient({
      onSessionCreated: ({ chatId }) => {
        if (chatId) setActiveChatId(chatId);
        setLiveState('active');
        setSwitchingVision(false);
        setIsThinking(false);
        const silentRestart = suppressConnectChimeRef.current;
        suppressConnectChimeRef.current = false;
        if (!silentRestart && (settingsRef.current.omniConnectSound ?? true)) {
          void playConnectChime(settingsRef.current.omniOutputVolume ?? 100);
        }
      },
      onTextDelta: (text) => {
        clearCaptionHoldTimer();
        setCaptionPhase('streaming');
        if (!draftAssistantRef.current) {
          const prev = lastCompletedTextRef.current;
          const withinJoinWindow =
            Boolean(prev) &&
            Date.now() - lastTurnCompletedAtRef.current < CAPTION_JOIN_WINDOW_MS &&
            prev.length + text.length + 1 <= CAPTION_JOIN_MAX_CHARS;

          if (withinJoinWindow) {
            joinedPrefixRef.current = prev;
            draftAssistantRef.current = joinCaptionSegments(prev, text);
          } else {
            joinedPrefixRef.current = '';
            draftAssistantRef.current = text;
            if (prev) setCaptionTurnKey((k) => k + 1);
          }
          lastCompletedTextRef.current = '';
          lastTurnCompletedAtRef.current = 0;
        } else {
          draftAssistantRef.current += text;
        }
        setCaptionText(draftAssistantRef.current);
        setIsThinking(false);
      },
      onAudioDelta: (audioB64, sampleRate) => {
        player.enqueueBase64Pcm(audioB64, sampleRate ?? 24_000);
        setIsThinking(false);
      },
      onListen: () => {
        // Turn boundary: let any already-scheduled TTS finish playing cleanly (do NOT flush!).
        player.endTurn();
        setIsSpeaking(false);
      },
      onResponseDone: (finalText) => {
        player.endTurn();
        const trimmedFinal = finalText.trim();
        const prefix = joinedPrefixRef.current;
        const rawDraft = draftAssistantRef.current;
        const turnOnly = (
          trimmedFinal ||
          (prefix && rawDraft.startsWith(prefix) ? rawDraft.slice(prefix.length) : rawDraft)
        ).trim();
        const displayText = prefix
          ? joinCaptionSegments(prefix, turnOnly).trim()
          : (trimmedFinal || rawDraft).trim();

        if (displayText) {
          setCaptionText(displayText);
          lastCompletedTextRef.current = displayText;
          lastTurnCompletedAtRef.current = Date.now();
        }
        if (turnOnly || pendingToolCallsRef.current.length > 0) {
          const turnTools =
            pendingToolCallsRef.current.length > 0
              ? pendingToolCallsRef.current.splice(0)
              : undefined;
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              content: turnOnly,
              ...(turnTools ? { toolCalls: turnTools } : {})
            }
          ]);
        }
        draftAssistantRef.current = '';
        joinedPrefixRef.current = '';
        if (displayText) {
          if (isSpeakingRef.current) {
            clearCaptionHoldTimer();
            setCaptionPhase('streaming');
          } else {
            scheduleCaptionDim();
          }
        }
      },
      onToolConfirmRequest: (req) => {
        setToolConfirm(req);
        void playReminderChime('soft-ping', 55);
      },
      onPhotoRequest: (requestId) => {
        const snapshot = videoRef.current?.captureSnapshot() ?? null;
        client.sendPhotoResponse(requestId, snapshot);
      },
      onPhotoSaved: (info) => {
        photoToastAtRef.current = Date.now();
        if (toolToastTimerRef.current !== null) {
          window.clearTimeout(toolToastTimerRef.current);
          toolToastTimerRef.current = null;
        }
        setToolToast(null);
        setSavedPhotoToast(info);
        if (photoToastTimerRef.current !== null) {
          window.clearTimeout(photoToastTimerRef.current);
        }
        photoToastTimerRef.current = window.setTimeout(() => {
          photoToastTimerRef.current = null;
          setSavedPhotoToast(null);
        }, 4500);
      },
      onToolResult: (info) => {
        setToolConfirm((cur) => (cur && cur.toolCallId === info.toolCallId ? null : cur));
        const normalizedStatus: StoredToolCall['status'] =
          info.status === 'denied' ? 'denied' : info.status === 'error' ? 'error' : 'completed';
        pendingToolCallsRef.current.push({
          toolCallId: info.toolCallId,
          toolName: info.toolName,
          ...(info.serverName ? { serverName: info.serverName } : {}),
          ...(info.source ? { source: info.source } : {}),
          arguments: {},
          status: normalizedStatus,
          result: info.result.length > 500 ? `${info.result.slice(0, 497)}...` : info.result
        });

        // Keep the richer thumbnail toast when take_photo just saved a frame.
        if (
          info.toolName === 'take_photo' &&
          normalizedStatus === 'completed' &&
          Date.now() - photoToastAtRef.current < 2000
        ) {
          return;
        }

        if (photoToastTimerRef.current !== null) {
          window.clearTimeout(photoToastTimerRef.current);
          photoToastTimerRef.current = null;
        }
        setSavedPhotoToast(null);
        setToolToast({
          toolName: info.toolName,
          serverName: info.serverName,
          status: normalizedStatus,
          result: info.result
        });
        if (toolToastTimerRef.current !== null) {
          window.clearTimeout(toolToastTimerRef.current);
        }
        toolToastTimerRef.current = window.setTimeout(() => {
          toolToastTimerRef.current = null;
          setToolToast(null);
        }, 4500);
      },
      onError: (code, msg) => {
        if (code === 'session_busy') {
          setBusyConflict(true);
        } else {
          setStatusError(msg);
        }
        stopAllMedia();
        setLiveState('idle');
        setMuted(false);
      },
      onClosed: (reason, chatId) => {
        stopAllMedia();
        setLiveState('idle');
        setMuted(false);
        if (chatId) setActiveChatId(chatId);
        if (
          reason === 'backend_disconnected' ||
          reason === 'socket_closed' ||
          reason === 'backend_unreachable' ||
          reason === 'backend_init_timeout'
        ) {
          setReconnectNotice('Live connection dropped.');
        }
        void refreshSessions();
        onRefreshStatus();
      }
    });
    clientRef.current = client;

    try {
      if (desiredVision !== 'off' && (!options.reuseExistingVideo || !videoRef.current)) {
        await acquireVideo(desiredVision, facing);
      }

      const mic = new OmniAudioCapture({
        onUnit: (audioBase64) => {
          const frame =
            activeModalityRef.current === 'omni'
              ? (videoRef.current?.captureFrame() ?? null)
              : null;
          client.appendUnit({
            audioBase64,
            videoFrameBase64: frame,
            modality: activeModalityRef.current
          });
        },
        onLevel: (rms) => setInputLevel(rms)
      });
      mic.setMuted(muted);
      await mic.start();
      micRef.current = mic;

      await client.connect({
        mode: modality,
        chatId: activeChatId,
        takeover: options.takeover,
        useTts: settings.omniUseTts ?? true
      });
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not start live conversation.');
      client.disconnect();
      clientRef.current = null;
      stopAllMedia();
      setLiveState('idle');
      setSwitchingVision(false);
      suppressConnectChimeRef.current = false;
    }
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    micRef.current?.setMuted(next);
  };

  const switchVision = async (nextSource: VisionSource, nextFacing = facing) => {
    const pop = visionPopoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    try {
      pop?.hidePopover?.();
    } catch {
      // ignore if already closed
    }
    setStatusError('');
    setFacing(nextFacing);

    // Call getUserMedia / getDisplayMedia directly inside the click/tap gesture (no setTimeout!)
    // so mobile Safari and Chrome show the camera permission prompt reliably.
    try {
      await acquireVideo(nextSource, nextFacing);
    } catch (err) {
      setStatusError(
        err instanceof Error
          ? err.message
          : 'Camera permission was denied or unavailable. Check browser site permissions.'
      );
      setVisionSource('off');
      setVideoStream(null);
      return;
    }

    if (liveState === 'active') {
      // Restart the session cleanly with the already-approved video stream (keeps gesture valid).
      setSwitchingVision(true);
      suppressConnectChimeRef.current = true;
      endCall('switch_vision', { keepVideo: nextSource !== 'off', keepMute: true });
      void startCall({ forceVision: nextSource, reuseExistingVideo: nextSource !== 'off' });
    }
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draftText.trim();
    if (!text || sendingText) return;
    setDraftText('');
    setStatusError('');
    setSendingText(true);
    const nextMsgs: StoredChatMessage[] = [
      ...messages,
      { id: `u-${Date.now()}`, role: 'user', content: text }
    ];
    setMessages(nextMsgs);
    setIsThinking(true);
    try {
      const res = await sendTextChat({
        chatId: activeChatId,
        messages: nextMsgs.map((m) => ({ role: m.role, content: m.content }))
      });
      setActiveChatId(res.chat.id);
      setMessages(res.chat.messages);
      if (Array.isArray(res.usedTools) && res.usedTools.length > 0) {
        const lastTool = res.usedTools[res.usedTools.length - 1]!;
        setToolToast({
          toolName:
            res.usedTools.length === 1
              ? lastTool.name
              : res.usedTools.map((t) => t.name).join(', '),
          serverName: res.usedTools.length === 1 ? lastTool.serverName : undefined,
          status: 'completed'
        });
        if (toolToastTimerRef.current !== null) {
          window.clearTimeout(toolToastTimerRef.current);
        }
        toolToastTimerRef.current = window.setTimeout(() => {
          toolToastTimerRef.current = null;
          setToolToast(null);
        }, 4500);
      }
      clearCaptionHoldTimer();
      lastCompletedTextRef.current = '';
      lastTurnCompletedAtRef.current = 0;
      joinedPrefixRef.current = '';
      setCaptionText(res.reply);
      setCaptionTurnKey((k) => k + 1);
      scheduleCaptionDim();
      void refreshSessions();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not send message.');
    } finally {
      setSendingText(false);
      setIsThinking(false);
    }
  };

  const handleOpenSession = async (id: string) => {
    try {
      const chat = await getChat(id);
      setActiveChatId(chat.id);
      setMessages(chat.messages);
      const last = chat.messages[chat.messages.length - 1];
      clearCaptionHoldTimer();
      lastCompletedTextRef.current = '';
      lastTurnCompletedAtRef.current = 0;
      joinedPrefixRef.current = '';
      setCaptionText(last?.content ?? '');
      setCaptionPhase('recent');
      setComposerOpen(true);
      setHistoryOpen(false);
    } catch {
      // ignore
    }
  };

  const handleNewSession = () => {
    if (liveState === 'active') endCall('new_chat');
    clearCaptionHoldTimer();
    lastCompletedTextRef.current = '';
    lastTurnCompletedAtRef.current = 0;
    joinedPrefixRef.current = '';
    setActiveChatId(undefined);
    setMessages([]);
    pendingToolCallsRef.current = [];
    setCaptionText('');
    setCaptionPhase('recent');
    setStatusError('');
    setHistoryOpen(false);
  };

  const handleReflect = async () => {
    if (messages.length === 0 || reflecting) return;
    setReflecting(true);
    try {
      const outcome = await reflectChat({
        chatId: activeChatId,
        messages: messages.map((m) => ({ role: m.role, content: m.content }))
      });
      onReflectionDone(outcome);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not reflect on this session.');
    } finally {
      setReflecting(false);
    }
  };

  const connected = Boolean(omniStatus?.connected);
  const orbState: MarimoOrbState =
    liveState === 'connecting'
      ? 'connecting'
      : isThinking
        ? 'thinking'
        : isSpeaking
          ? 'speaking'
          : liveState === 'active'
            ? muted
              ? 'muted'
              : 'listening'
            : connected
              ? 'idle'
              : 'sleepy';

  const statusHeadline: React.ReactNode =
    switchingVision
      ? 'Switching camera…'
      : liveState === 'connecting'
        ? 'Connecting…'
      : isSpeaking
        ? 'Speaking'
        : isThinking
          ? (
              <span className="thinking-label">
                Thinking
                <span className="thinking-dots" aria-hidden="true">
                  <span>.</span>
                  <span>.</span>
                  <span>.</span>
                </span>
              </span>
            )
          : liveState === 'active'
            ? muted
              ? 'Mic muted'
              : 'Listening'
            : connected
              ? 'Ready to talk'
              : 'Not connected yet';

  return (
    <div className={`pond-shell${liveState === 'active' || liveState === 'connecting' ? ' is-live' : ''}`}>
      <div className="pond-caustics" aria-hidden="true" />

      {/* Top edge bar */}
      <header className="top-bar">
        <div className="brand-pill">
          <span className={`conn-dot${connected ? ' is-on' : ''}`} aria-hidden="true" />
          <strong>My Marimo</strong>
        </div>

        <div className="top-actions">
          <button
            type="button"
            className="icon-pill"
            aria-expanded={historyOpen}
            aria-controls="sessions-drawer"
            onClick={() => {
              setHistoryOpen((v) => !v);
              void refreshSessions();
            }}
            aria-label="Sessions"
            title="Sessions & history"
          >
            <History size={17} />
          </button>
          <button
            type="button"
            className="icon-pill"
            onClick={() => onOpenMemory('MEMORY.md')}
            aria-label="Memory"
            title="Memory & notes"
          >
            <BookOpen size={17} />
          </button>
          <button
            type="button"
            className="icon-pill"
            onClick={onToggleTheme}
            aria-label="Switch theme"
            title={settings.theme === 'dark-moss' ? 'Switch to Light Moss' : 'Switch to Dark Moss'}
          >
            {settings.theme === 'dark-moss' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button
            type="button"
            className="icon-pill"
            onClick={() => setHelpOpen(true)}
            aria-label="Help"
            title="Tips & shortcuts"
          >
            <HelpCircle size={17} />
          </button>
          <button
            type="button"
            className="icon-pill"
            onClick={onOpenSettings}
            aria-label="Settings"
            title="Settings"
          >
            <Settings size={17} />
          </button>
        </div>
      </header>

      {/* Main adaptive open-pond centerpiece */}
      {savedPhotoToast && (
        <div className="toast-pill photo-toast" role="status" aria-live="polite">
          <img
            src={savedPhotoToast.url}
            alt={savedPhotoToast.label ? `Saved photo: ${savedPhotoToast.label}` : 'Saved photo'}
            className="photo-toast__thumb"
          />
          <span>
            Saved <code>{savedPhotoToast.file}</code>
          </span>
        </div>
      )}
      {!savedPhotoToast && toolToast && (
        <div
          className={`toast-pill tool-toast${toolToast.status === 'error' ? ' is-error' : ''}${toolToast.status === 'denied' ? ' is-denied' : ''}`}
          role="status"
          aria-live="polite"
          title={toolToast.result}
        >
          <Wrench size={14} aria-hidden="true" />
          <span>
            {toolToast.status === 'error'
              ? 'Tool failed: '
              : toolToast.status === 'denied'
                ? 'Tool declined: '
                : 'Used '}
            <code>{toolToast.toolName}</code>
            {toolToast.serverName ? ` (${toolToast.serverName})` : ''}
          </span>
        </div>
      )}
      <main className={`pond-stage${composerOpen ? ' has-drawer' : ''}${dueReminders.length > 0 ? ' has-whisper' : ''}`}>
        {dueReminders.length > 0 && (
          <div className="whisper-pill" role="region" aria-label="Due reminders">
            <button
              type="button"
              className="whisper-pill__main"
              onClick={() => onOpenMemory('REMINDERS.md')}
            >
              <Bell size={14} aria-hidden="true" />
              <span>
                {dueReminders.length === 1
                  ? dueReminders[0]!.task
                  : `${dueReminders.length} reminders due`}
              </span>
            </button>
            {dueReminders.length === 1 && (
              <div className="whisper-pill__actions">
                <button
                  type="button"
                  className="whisper-pill__action"
                  onClick={async () => {
                    await completeReminder(dueReminders[0]!.task).catch(() => {});
                    onRefreshReminders?.();
                  }}
                >
                  Done
                </button>
                <button
                  type="button"
                  className="whisper-pill__action"
                  onClick={async () => {
                    await snoozeReminder(dueReminders[0]!.rawLine, 15).catch(() => {});
                    onRefreshReminders?.();
                  }}
                >
                  +15m
                </button>
              </div>
            )}
          </div>
        )}

        <div className="presence-wrap">
          <div className="orb-area">
            <div className="orb-anchor">
              <MarimoOrb
                state={orbState}
                inputLevel={inputLevel}
                outputLevel={outputLevel}
                hasDue={dueReminders.length > 0}
                size={composerOpen ? 148 : 216}
                onClick={() => {
                  if (liveState === 'idle') {
                    if (connected) void startCall();
                    else onOpenSettings();
                  } else if (liveState === 'active') {
                    handleToggleMute();
                  }
                }}
              />
            </div>
            <div className="presence-meta">
              <h1>{statusHeadline}</h1>
              <p className="presence-sub">
                {liveState === 'active'
                  ? muted
                    ? 'Tap the moss ball or mic button to unmute.'
                    : 'Speak naturally anytime — interrupt whenever you like.'
                  : connected
                    ? 'Tap the moss ball or press Talk to start a conversation.'
                    : omniStatus?.error || 'Connect your AI engine in Settings to start talking.'}
              </p>
            </div>
            {showCaptions && captionText && !composerOpen && (
              <div
                key={captionTurnKey}
                className={`speech-bubble speech-bubble--${captionPhase}${captionOverflowTop ? ' has-overflow-top' : ''}`}
                role="status"
                aria-live="polite"
              >
                <svg
                  className="speech-bubble__tail"
                  width="22"
                  height="12"
                  viewBox="0 0 22 12"
                  aria-hidden="true"
                >
                  <path
                    className="speech-bubble__tail-fill"
                    d="M0 0 H22 L13.8 9.2 Q11 12 8.2 9.2 Z"
                  />
                  <path
                    className="speech-bubble__tail-stroke"
                    d="M1 0 L8.2 9.2 Q11 12 13.8 9.2 L21 0"
                    fill="none"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                </svg>
                <div
                  ref={captionScrollRef}
                  className="speech-bubble__scroll"
                  onScroll={updateCaptionOverflow}
                >
                  <p>{captionText}</p>
                </div>
              </div>
            )}
          </div>

          {visionSource !== 'off' && (
            <div className="vision-pip">
              <video
                ref={previewElRef}
                autoPlay
                playsInline
                muted
                style={{ transform: visionSource === 'camera' && facing === 'user' ? 'scaleX(-1)' : 'none' }}
              />
              <div className="vision-pip__bar">
                <span>{visionSource === 'screen' ? 'Screen' : facing === 'environment' ? 'Rear cam' : 'Front cam'}</span>
                {visionSource === 'camera' && (
                  <button
                    type="button"
                    className="pip-btn"
                    onClick={() => void switchVision('camera', facing === 'user' ? 'environment' : 'user')}
                    aria-label="Flip camera"
                  >
                    <SwitchCamera size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="pip-btn"
                  onClick={() => void switchVision('off')}
                  aria-label="Turn off vision"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        {busyConflict && (
          <div className="inline-alert">
            <span>A live session is already active on another tab or device.</span>
            <div className="inline-row">
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => void startCall({ takeover: true })}
              >
                Take over here
              </button>
              {!isLanClient && (
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={async () => {
                    await forceCloseOmniSession();
                    setBusyConflict(false);
                    onRefreshStatus();
                  }}
                >
                  End other session
                </button>
              )}
            </div>
          </div>
        )}

        {reconnectNotice && liveState === 'idle' && !busyConflict && (
          <div className="inline-alert" role="status">
            <span>{reconnectNotice}</span>
            <div className="inline-row">
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => void startCall()}
              >
                Reconnect
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setReconnectNotice('')}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {statusError && (
          <div className="inline-alert is-error" role="alert">
            <span>{statusError}</span>
            <button type="button" className="btn-ghost btn-sm" onClick={() => setStatusError('')}>
              Dismiss
            </button>
          </div>
        )}

        {toolConfirm && (
          <div className="tool-confirm-card">
            <div className="tool-confirm-head">
              <strong>Allow tool: {toolConfirm.toolName}</strong>
              {toolConfirm.serverName && <span className="muted-text">{toolConfirm.serverName}</span>}
            </div>
            <pre className="tool-args">{JSON.stringify(toolConfirm.arguments, null, 2)}</pre>
            <div className="inline-row">
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => {
                  clientRef.current?.sendToolConfirm(toolConfirm.toolCallId, 'allow');
                  setToolConfirm(null);
                }}
              >
                Allow
              </button>
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={() => {
                  clientRef.current?.sendToolConfirm(toolConfirm.toolCallId, 'always');
                  setToolConfirm(null);
                }}
              >
                Always allow
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  clientRef.current?.sendToolConfirm(toolConfirm.toolCallId, 'deny');
                  setToolConfirm(null);
                }}
              >
                Deny
              </button>
            </div>
          </div>
        )}

        {/* Transcript / typed drawer (expands gracefully when Type is toggled) */}
        {composerOpen && (
          <section className="transcript-sheet" aria-label="Conversation transcript">
            <div className="transcript-head">
              <span>{activeChatId ? 'Active session' : 'New thread'}</span>
              <div className="inline-row">
                {messages.length > 0 && (
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={handleReflect}
                    disabled={reflecting}
                  >
                    <Sparkles size={14} /> {reflecting ? 'Saving…' : 'Reflect & save'}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setComposerOpen(false)}
                  aria-label="Hide transcript"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="transcript-list">
              {messages.length === 0 ? (
                <p className="muted-text empty-note">
                  Type a message below or tap Talk. Conversations stay saved on this device.
                </p>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className={`msg-bubble msg-bubble--${m.role}`}>
                    <span className="msg-role">{m.role === 'user' ? 'You' : 'Marimo'}</span>
                    {m.toolCalls && m.toolCalls.length > 0 && (
                      <div className="msg-tool-list" aria-label="Tools used">
                        {m.toolCalls.map((tc) => (
                          <span
                            key={tc.toolCallId}
                            className={`msg-tool-chip${tc.status === 'error' ? ' is-error' : ''}${tc.status === 'denied' ? ' is-denied' : ''}`}
                            title={tc.result}
                          >
                            <Wrench size={11} aria-hidden="true" />
                            <span>
                              {tc.toolName}
                              {tc.serverName ? ` (${tc.serverName})` : ''}
                              {tc.status === 'error' ? ' · failed' : tc.status === 'denied' ? ' · declined' : ''}
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                    {m.content && <p>{m.content}</p>}
                  </div>
                ))
              )}
            </div>

            <form className="composer-form" onSubmit={handleSendText}>
              <input
                className="composer-input"
                aria-label="Message Marimo"
                placeholder={
                  liveState === 'active'
                    ? 'End the voice call to type a message'
                    : 'Message Marimo…'
                }
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                disabled={liveState === 'active' || sendingText}
              />
              <button
                type="submit"
                className="icon-pill is-primary"
                disabled={!draftText.trim() || liveState === 'active' || sendingText}
                aria-label="Send message"
              >
                <Send size={16} />
              </button>
            </form>
          </section>
        )}
      </main>

      {/* Bottom floating moss-glass control dock */}
      <footer className="dock-wrap">
        <div className="control-dock">
          <button
            type="button"
            className={`dock-btn${showCaptions ? ' is-active' : ''}`}
            onClick={() => setShowCaptions((v) => !v)}
            aria-label="Toggle live captions"
            aria-pressed={showCaptions}
            title="Live captions"
          >
            <Captions size={19} />
          </button>

          <div className="dock-popover-anchor">
            <button
              type="button"
              className={`dock-btn${visionSource !== 'off' ? ' is-active' : ''}`}
              aria-label="Camera and screen options"
              title="Camera / screen"
              popoverTarget="vision-action-panel"
            >
              {visionSource === 'screen' ? <MonitorUp size={19} /> : <Camera size={19} />}
            </button>
            <div
              ref={visionPopoverRef}
              id="vision-action-panel"
              className="dock-popover"
              popover="auto"
            >
              <button type="button" onClick={() => void switchVision('off')}>
                Off
              </button>
              <button type="button" onClick={() => void switchVision('camera', 'user')}>
                <Camera size={15} aria-hidden="true" /> Front camera
              </button>
              <button type="button" onClick={() => void switchVision('camera', 'environment')}>
                <SwitchCamera size={15} aria-hidden="true" /> Rear camera
              </button>
              <button type="button" onClick={() => void switchVision('screen')}>
                <MonitorUp size={15} aria-hidden="true" /> Share screen
              </button>
            </div>
          </div>

          {liveState === 'active' || liveState === 'connecting' ? (
            <button
              type="button"
              className="dock-primary is-end"
              onClick={() => endCall('user_ended')}
            >
              <PhoneOff size={18} />
              <span>End</span>
            </button>
          ) : connected ? (
            <button
              type="button"
              className="dock-primary"
              onClick={() => void startCall()}
            >
              <Phone size={18} />
              <span>Talk</span>
            </button>
          ) : (
            <button
              type="button"
              className="dock-primary"
              onClick={onOpenSettings}
            >
              <Settings size={18} />
              <span>Connect</span>
            </button>
          )}

          <button
            type="button"
            className={`dock-btn${muted ? ' is-muted' : ''}`}
            onClick={handleToggleMute}
            aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            aria-pressed={muted}
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <MicOff size={19} /> : <Mic size={19} />}
          </button>

          <button
            type="button"
            className={`dock-btn${composerOpen ? ' is-active' : ''}`}
            onClick={() => setComposerOpen((v) => !v)}
            aria-label="Toggle typed chat and transcript"
            aria-pressed={composerOpen}
            title="Type / Transcript"
          >
            <MessageSquare size={19} />
          </button>
        </div>
      </footer>

      {/* On-demand Sessions / History scroll-snap swipe drawer */}
      <SessionsDrawer
        open={historyOpen}
        sessions={sessions}
        activeChatId={activeChatId}
        searchQuery={searchQuery}
        onSearchChange={(q) => {
          setSearchQuery(q);
          void refreshSessions(q);
        }}
        onNewSession={handleNewSession}
        onOpenSession={(id) => void handleOpenSession(id)}
        onDeleteSession={async (id) => {
          await deleteChat(id);
          if (id === activeChatId) handleNewSession();
          void refreshSessions();
        }}
        onClose={() => setHistoryOpen(false)}
      />

      {/* Help modal */}
      <ModalDialog
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        ariaLabelledBy="help-dialog-title"
        className="modal-dialog-panel"
      >
        <div className="modal-card help-card">
          <div className="modal-header">
            <h2 id="help-dialog-title">Using My Marimo</h2>
            <button type="button" className="icon-btn" onClick={() => setHelpOpen(false)} aria-label="Close help">
              <X size={18} />
            </button>
          </div>
          <div className="modal-body">
            <ul className="help-list">
              <li><strong>Natural conversation:</strong> Speak anytime while Marimo is listening or wrapping up a reply.</li>
              <li><strong>Vision:</strong> Turn on your front or rear camera, or share your screen so Marimo can see what you are looking at.</li>
              <li><strong>Phone access:</strong> Enable <strong>Settings → Phone Access</strong> on your computer to open My Marimo over Wi-Fi on your phone.</li>
              <li><strong>Memory:</strong> Edit your personality, pinned facts, voice style, reminders, and saved photos anytime in the Memory drawer.</li>
              <li><strong>Shortcuts:</strong> Press <kbd>M</kbd> to mute/unmute during a live call, <kbd>/</kbd> to open typed chat, and <kbd>Esc</kbd> to close it.</li>
              <li><strong>One live call at a time:</strong> Local engines support one active voice session at a time. Use <em>Take over here</em> if you switch devices.</li>
            </ul>
            <button type="button" className="btn-secondary" onClick={onRefreshStatus}>
              <RefreshCw size={14} aria-hidden="true" /> Recheck connection
            </button>
          </div>
        </div>
      </ModalDialog>
    </div>
  );
};
