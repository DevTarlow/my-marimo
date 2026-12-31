import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  applyReflection,
  getDueReminders,
  getLanSession,
  getOmniStatus,
  getSettings,
  undoReflection,
  updateSettings,
  type OmniStatus,
  type PublicAppSettings,
  type ReflectionOutcome,
  type ScheduledReminder
} from './lib/api';
import { playReminderChime, showBrowserReminderNotification, unlockAudio } from './lib/alerts';
import { LiveStage } from './components/LiveStage';
import { MemoryDrawer } from './components/MemoryDrawer';
import { ModalDialog } from './components/ModalDialog';
import { OnboardingModal } from './components/OnboardingModal';
import { PairingScreen } from './components/PairingScreen';
import { SettingsModal } from './components/SettingsModal';

export const App: React.FC = () => {
  const [settings, setSettings] = useState<PublicAppSettings | null>(null);
  const [omniStatus, setOmniStatus] = useState<OmniStatus | null>(null);
  const [dueReminders, setDueReminders] = useState<ScheduledReminder[]>([]);
  const [isLanClient, setIsLanClient] = useState(false);
  const [needsPairing, setNeedsPairing] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryInitialPath, setMemoryInitialPath] = useState('MEMORY.md');
  const [memoryRefreshKey, setMemoryRefreshKey] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [toast, setToast] = useState<string>('');
  const [undoSnapshot, setUndoSnapshot] = useState<{
    previousMemoryContent?: string;
    previousVoiceContent?: string;
  } | null>(null);
  const [pendingReflection, setPendingReflection] = useState<ReflectionOutcome | null>(null);
  const [selectedFacts, setSelectedFacts] = useState<Record<string, boolean>>({});
  const [selectedCues, setSelectedCues] = useState<Record<string, boolean>>({});
  const [applyingReflection, setApplyingReflection] = useState(false);
  const liveActiveRef = useRef(false);
  const toastTimerRef = useRef<number | null>(null);

  const loadAll = useCallback(async () => {
    const lanSession = await getLanSession().catch(() => ({ isLan: false, paired: true }));
    setIsLanClient(lanSession.isLan);
    if (lanSession.isLan && !lanSession.paired) {
      setNeedsPairing(true);
      return;
    }
    setNeedsPairing(false);

    const [st, omni, due] = await Promise.all([
      getSettings().catch(() => null),
      getOmniStatus().catch(() => null),
      getDueReminders(true).catch(() => ({ due: [], count: 0 }))
    ]);
    if (st) {
      setSettings(st);
      if (!st.onboardingCompleted && !lanSession.isLan) {
        setOnboardingOpen(true);
      }
    }
    if (omni) setOmniStatus(omni);
    setDueReminders(due.due);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Unlock Web Audio on first user interaction so reminder chimes work even before starting a call.
  useEffect(() => {
    const onFirstGesture = () => {
      void unlockAudio();
    };
    window.addEventListener('pointerdown', onFirstGesture, { once: true, passive: true });
    window.addEventListener('keydown', onFirstGesture, { once: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('keydown', onFirstGesture);
    };
  }, []);

  useEffect(() => {
    const theme = settings?.theme ?? 'light';
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('marimo-theme', theme);
    } catch {
      // ignore storage errors
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', theme === 'dark-moss' ? '#0d1611' : '#f2f5ee');
    }
  }, [settings?.theme]);

  // Light polling for omni health & due reminders (pauses when tab/PWA is hidden;
  // skips /api/omni/status during active live calls since the WebSocket reports disconnects).
  useEffect(() => {
    if (needsPairing) return;
    const pollOnce = async () => {
      const [omni, due] = await Promise.all([
        liveActiveRef.current ? Promise.resolve(null) : getOmniStatus().catch(() => null),
        getDueReminders(false).catch(() => null)
      ]);
      if (omni) setOmniStatus(omni);
      if (due) {
        setDueReminders(due.due);
        const newlyDue = Array.isArray(due.newlyDue) ? due.newlyDue : [];
        if (newlyDue.length > 0 && settings?.reminderAlertsEnabled && !liveActiveRef.current) {
          for (const item of newlyDue) {
            showBrowserReminderNotification(item);
          }
          if (!settings.muteReminderSound) {
            void playReminderChime(settings.notificationSound, settings.notificationVolume);
          }
        }
      }
    };

    let timer: number | null = null;
    const start = () => {
      if (timer !== null) return;
      timer = window.setInterval(() => void pollOnce(), 20_000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void pollOnce();
        start();
      }
    };

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [needsPairing, settings?.muteReminderSound, settings?.notificationSound, settings?.notificationVolume, settings?.reminderAlertsEnabled]);

  const showToast = (
    msg: string,
    options: { undo?: { previousMemoryContent?: string; previousVoiceContent?: string }; durationMs?: number } = {}
  ) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(msg);
    setUndoSnapshot(options.undo ?? null);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((cur) => (cur === msg ? '' : cur));
      setUndoSnapshot(null);
    }, options.durationMs ?? (options.undo ? 7500 : 4200));
  };

  const handleToggleTheme = async () => {
    if (!settings) return;
    const nextTheme = settings.theme === 'dark-moss' ? 'light' : 'dark-moss';
    try {
      const updated = await updateSettings({ theme: nextTheme });
      setSettings(updated);
    } catch {
      setSettings({ ...settings, theme: nextTheme });
    }
  };

  const handleReflectionDone = (outcome: ReflectionOutcome) => {
    setMemoryRefreshKey((k) => k + 1);
    const hasProposals =
      outcome.proposedMemoryFacts.length > 0 || outcome.proposedVoiceCues.length > 0;

    if (outcome.mode === 'review' && hasProposals) {
      setSelectedFacts(Object.fromEntries(outcome.proposedMemoryFacts.map((f) => [f, true])));
      setSelectedCues(Object.fromEntries(outcome.proposedVoiceCues.map((c) => [c, true])));
      setPendingReflection(outcome);
      return;
    }

    if (
      outcome.mode === 'auto-summary' &&
      (outcome.appliedMemoryFacts.length > 0 || outcome.appliedVoiceCues.length > 0)
    ) {
      const total = outcome.appliedMemoryFacts.length + outcome.appliedVoiceCues.length;
      showToast(`Saved reflection & ${total} memory ${total === 1 ? 'update' : 'updates'}.`, {
        undo: {
          previousMemoryContent: outcome.previousMemoryContent,
          previousVoiceContent: outcome.previousVoiceContent
        }
      });
      return;
    }

    if (outcome.usedFallback) {
      showToast(outcome.fallbackReason || 'Saved compact summary to today’s note.');
    } else {
      showToast(
        outcome.dailyNoteFile
          ? `Reflection saved to ${outcome.dailyNoteFile}.`
          : 'Reflection complete.'
      );
    }
  };

  const handleApplyPendingReflection = async () => {
    if (!pendingReflection || applyingReflection) return;
    const facts = pendingReflection.proposedMemoryFacts.filter((f) => selectedFacts[f]);
    const cues = pendingReflection.proposedVoiceCues.filter((c) => selectedCues[c]);
    if (facts.length === 0 && cues.length === 0) {
      setPendingReflection(null);
      showToast(
        pendingReflection.dailyNoteFile
          ? `Summary saved to ${pendingReflection.dailyNoteFile}.`
          : 'Reflection summary saved.'
      );
      return;
    }
    setApplyingReflection(true);
    try {
      const applied = await applyReflection(facts, cues);
      setMemoryRefreshKey((k) => k + 1);
      setPendingReflection(null);
      const total = applied.appliedMemoryFacts.length + applied.appliedVoiceCues.length;
      showToast(`Saved ${total} ${total === 1 ? 'update' : 'updates'} to memory.`, {
        undo: {
          previousMemoryContent: applied.previousMemoryContent,
          previousVoiceContent: applied.previousVoiceContent
        }
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not apply memory updates.');
    } finally {
      setApplyingReflection(false);
    }
  };

  const handleUndoReflection = async () => {
    if (!undoSnapshot) return;
    const snap = undoSnapshot;
    setUndoSnapshot(null);
    try {
      await undoReflection(snap.previousMemoryContent, snap.previousVoiceContent);
      setMemoryRefreshKey((k) => k + 1);
      showToast('Reverted memory updates.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not undo memory updates.');
    }
  };

  const refreshDueReminders = () => {
    void getDueReminders(true)
      .then((res) => setDueReminders(res.due))
      .catch(() => {});
  };

  if (needsPairing) {
    return <PairingScreen onPaired={() => void loadAll()} />;
  }

  if (!settings) {
    return (
      <div className="pond-shell loading-shell">
        <div className="pond-caustics" aria-hidden="true" />
        <p className="muted-text">Waking My Marimo…</p>
      </div>
    );
  }

  return (
    <>
      <LiveStage
        settings={settings}
        omniStatus={omniStatus}
        dueReminders={dueReminders}
        isLanClient={isLanClient}
        onToggleTheme={() => void handleToggleTheme()}
        onOpenMemory={(file = 'MEMORY.md') => {
          setMemoryInitialPath(file);
          setMemoryOpen(true);
        }}
        onOpenSettings={() => setSettingsOpen(true)}
        onRefreshStatus={() => void getOmniStatus().then(setOmniStatus).catch(() => {})}
        onRefreshReminders={refreshDueReminders}
        onLiveActiveChange={(active) => {
          liveActiveRef.current = active;
        }}
        onReflectionDone={handleReflectionDone}
      />

      <MemoryDrawer
        open={memoryOpen}
        initialPath={memoryInitialPath}
        refreshKey={memoryRefreshKey}
        onClose={() => setMemoryOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        isLanClient={isLanClient}
        settings={settings}
        omniStatus={omniStatus}
        onSettingsChange={setSettings}
        onRefreshStatus={() => void getOmniStatus().then(setOmniStatus).catch(() => {})}
        onClose={() => setSettingsOpen(false)}
      />

      <OnboardingModal
        open={onboardingOpen}
        settings={settings}
        onComplete={(next) => {
          setSettings(next);
          setOnboardingOpen(false);
          void getOmniStatus().then(setOmniStatus).catch(() => {});
        }}
        onClose={() => setOnboardingOpen(false)}
      />

      <ModalDialog
        open={Boolean(pendingReflection)}
        onClose={() => setPendingReflection(null)}
        ariaLabelledBy="reflection-review-title"
        className="modal-dialog-panel"
      >
        {pendingReflection && (
          <div className="modal-card help-card">
            <div className="modal-header">
              <div>
                <h2 id="reflection-review-title">Review memory updates</h2>
                {pendingReflection.dailyNoteFile && (
                  <p className="muted-text">Summary saved to {pendingReflection.dailyNoteFile}</p>
                )}
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPendingReflection(null)}
                aria-label="Close review"
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              {pendingReflection.proposedMemoryFacts.length > 0 && (
                <div className="field-stack">
                  <strong className="field-label">Pinned Facts (MEMORY.md)</strong>
                  <div className="reflection-check-list">
                    {pendingReflection.proposedMemoryFacts.map((fact) => (
                      <label key={fact} className="reflection-check-row">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedFacts[fact])}
                          onChange={(e) =>
                            setSelectedFacts((prev) => ({ ...prev, [fact]: e.target.checked }))
                          }
                        />
                        <span>{fact}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {pendingReflection.proposedVoiceCues.length > 0 && (
                <div className="field-stack">
                  <strong className="field-label">Voice Style (VOICE.md)</strong>
                  <div className="reflection-check-list">
                    {pendingReflection.proposedVoiceCues.map((cue) => (
                      <label key={cue} className="reflection-check-row">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedCues[cue])}
                          onChange={(e) =>
                            setSelectedCues((prev) => ({ ...prev, [cue]: e.target.checked }))
                          }
                        />
                        <span>{cue}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setPendingReflection(null)}
                disabled={applyingReflection}
              >
                Skip
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleApplyPendingReflection()}
                disabled={applyingReflection}
              >
                {applyingReflection ? 'Saving…' : 'Save selected'}
              </button>
            </div>
          </div>
        )}
      </ModalDialog>

      {toast && (
        <div className="toast-pill" role="status">
          <span>{toast}</span>
          {undoSnapshot && (
            <button
              type="button"
              className="toast-pill__action"
              onClick={() => void handleUndoReflection()}
            >
              Undo
            </button>
          )}
        </div>
      )}
    </>
  );
};

export default App;
