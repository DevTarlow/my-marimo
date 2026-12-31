import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getDueReminders,
  getLanSession,
  getOmniStatus,
  getSettings,
  updateSettings,
  type OmniStatus,
  type PublicAppSettings,
  type ReflectionOutcome,
  type ScheduledReminder
} from './lib/api';
import { playReminderChime } from './lib/alerts';
import { LiveStage } from './components/LiveStage';
import { MemoryDrawer } from './components/MemoryDrawer';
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
  const liveActiveRef = useRef(false);
  const lastDueCountRef = useRef(0);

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
    lastDueCountRef.current = due.count;
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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
        getDueReminders(true).catch(() => null)
      ]);
      if (omni) setOmniStatus(omni);
      if (due) {
        setDueReminders(due.due);
        if (
          due.count > lastDueCountRef.current &&
          settings?.reminderAlertsEnabled &&
          !settings.muteReminderSound &&
          !liveActiveRef.current
        ) {
          void playReminderChime(settings.notificationSound, settings.notificationVolume);
        }
        lastDueCountRef.current = due.count;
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

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 4200);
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

      {toast && (
        <div className="toast-pill" role="status">
          {toast}
        </div>
      )}
    </>
  );
};

export default App;
