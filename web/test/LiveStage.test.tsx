import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarimoOrb } from '../src/components/MarimoOrb';
import { LiveStage } from '../src/components/LiveStage';
import type { OmniStatus, PublicAppSettings } from '../src/lib/api';

const baseSettings: PublicAppSettings = {
  runtimeMode: 'external-gateway',
  omniEngineUrl: 'http://127.0.0.1:19095',
  omniGatewayUrl: 'ws://127.0.0.1:8066/v1/realtime',
  omniGatewayDialect: 'minicpm',
  omniModelDir: '/data/models/MiniCPM-o-5_5',
  omniFcEnabled: false,
  omniVisionEnabled: false,
  omniUseTts: true,
  omniOutputVolume: 100,
  omniConnectSound: true,
  omniVoiceFile: '',
  omniLanguage: 'en',
  omniMoeCpuLayers: null,
  omniContextSize: 16384,
  managedEnginePort: 19096,
  onboardingCompleted: true,
  theme: 'dark-moss',
  growthFeedbackMode: 'review',
  reflectionDetail: 'concise',
  reminderAlertsEnabled: true,
  muteReminderSound: false,
  notificationSound: 'chime',
  notificationVolume: 70,
  lanModeEnabled: false,
  lanPort: 9530,
  hasOmniApiKey: false,
  omniApiKeyPreview: ''
};

const connectedStatus: OmniStatus = {
  connected: true,
  mode: 'external-gateway',
  targetUrl: 'http://127.0.0.1:8066',
  model: 'MiniCPM-o-5.5',
  fcEnabled: false,
  activeSession: null,
  runtime: {
    phase: 'idle',
    running: false,
    pid: null,
    port: null,
    url: null,
    binaryPath: null,
    modelDir: null,
    fcMode: false,
    download: {
      active: false,
      phase: 'idle',
      fileIndex: 0,
      fileTotal: 10,
      bytesDone: 0,
      bytesTotal: 100
    },
    logsTail: []
  },
  modelPack: {
    complete: true,
    presentFiles: 10,
    totalFiles: 10,
    bytesPresent: 100,
    bytesTotal: 100
  }
};

describe('MarimoOrb', () => {
  it('renders the moss-ball logo orb with state class and due indicator', () => {
    const html = renderToStaticMarkup(
      <MarimoOrb state="speaking" outputLevel={0.6} hasDue size={200} />
    );
    assert.match(html, /moss-orb--speaking/);
    assert.match(html, /moss-orb--due/);
    assert.match(html, /marimo-logo\.png/);
    assert.match(html, /--orb-amp:0\.600/);
  });
});

describe('LiveStage', () => {
  it('renders the adaptive pond stage, control dock, and reminder whisper', () => {
    const html = renderToStaticMarkup(
      <LiveStage
        settings={baseSettings}
        omniStatus={connectedStatus}
        dueReminders={[
          {
            id: 'r1',
            rawLine: '- [ ] Stretch @2026-12-29 12:00',
            task: 'Stretch',
            dueLabel: '2026-12-29 12:00',
            dueTimestamp: Date.now()
          }
        ]}
        isLanClient={false}
        onToggleTheme={() => {}}
        onOpenMemory={() => {}}
        onOpenSettings={() => {}}
        onRefreshStatus={() => {}}
        onLiveActiveChange={() => {}}
        onReflectionDone={() => {}}
      />
    );
    assert.match(html, /Ready to talk/);
    assert.match(html, /Stretch/);
    assert.match(html, /control-dock/);
    assert.match(html, /Talk/);
  });
});
