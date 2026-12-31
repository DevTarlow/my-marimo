// Typed WebSocket client for My Marimo's /ws/omni bridge.
import { getOmniWsUrl } from './api';

export interface ToolConfirmRequest {
  toolCallId: string;
  toolName: string;
  serverName?: string;
  source?: 'builtin' | 'mcp';
  arguments: Record<string, unknown>;
}

export interface PhotoSavedEvent {
  file: string;
  url: string;
  label?: string;
  source: 'fresh' | 'cached';
}

export interface OmniClientCallbacks {
  onSessionCreated?: (info: { sessionId: string; chatId: string; modality: 'audio' | 'omni'; fcEnabled: boolean }) => void;
  onTextDelta?: (text: string, responseId?: string) => void;
  onAudioDelta?: (audioBase64: string, sampleRate?: number) => void;
  onListen?: () => void;
  onResponseDone?: (text: string, responseId?: string) => void;
  onToolConfirmRequest?: (req: ToolConfirmRequest) => void;
  onToolResult?: (info: {
    toolCallId: string;
    toolName: string;
    serverName?: string;
    source?: 'builtin' | 'mcp';
    status: string;
    result: string;
  }) => void;
  onPhotoRequest?: (requestId: string) => void;
  onPhotoSaved?: (info: PhotoSavedEvent) => void;
  onError?: (code: string, message: string) => void;
  onClosed?: (reason: string, chatId?: string) => void;
}

export class OmniRealtimeClient {
  private ws: WebSocket | null = null;
  private ready = false;
  private inputSeq = 0;

  constructor(private readonly callbacks: OmniClientCallbacks) {}

  isReady(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(options: {
    mode: 'audio' | 'omni';
    chatId?: string;
    takeover?: boolean;
    useTts?: boolean;
  }): Promise<void> {
    this.disconnect();
    const url = getOmniWsUrl(options);
    const ws = new WebSocket(url);
    this.ws = ws;
    this.inputSeq = 0;

    ws.onmessage = (evt) => this.handleMessage(String(evt.data));
    ws.onclose = () => {
      const wasActive = this.ws === ws;
      this.ready = false;
      if (wasActive) {
        this.ws = null;
        this.callbacks.onClosed?.('socket_closed');
      }
    };

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'session.init',
            payload: {
              mode: 'full_duplex',
              input_mode: options.mode,
              use_tts: options.useTts ?? true
            }
          })
        );
        resolve();
      };
      ws.onerror = () => reject(new Error('Could not open live WebSocket connection to My Marimo server.'));
    });
  }

  appendUnit(input: { audioBase64: string; videoFrameBase64?: string | null; modality: 'audio' | 'omni' }): void {
    if (!this.isReady() || !this.ws) return;
    const inputId = `u_${String(this.inputSeq).padStart(6, '0')}`;
    this.inputSeq += 1;

    const payload: Record<string, unknown> = {
      input_id: inputId,
      audio_base64: input.audioBase64
    };
    if (input.modality === 'omni') {
      if (!input.videoFrameBase64) return; // Omni sessions require exactly 1 frame per unit.
      payload.video_frames = [input.videoFrameBase64];
    }

    this.ws.send(JSON.stringify({ type: 'input.append', input: payload }));
  }

  sendToolConfirm(toolCallId: string, decision: 'allow' | 'always' | 'deny'): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'marimo.tool_confirm',
        tool_call_id: toolCallId,
        decision
      })
    );
  }

  sendPhotoResponse(requestId: string, imageBase64: string | null): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'marimo.photo_response',
        request_id: requestId,
        image_base64: imageBase64
      })
    );
  }

  close(reason = 'client_closed'): void {
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'session.close', reason }));
    } else {
      this.ws.close();
    }
    this.ready = false;
  }

  disconnect(): void {
    const prev = this.ws;
    this.ws = null;
    this.ready = false;
    if (prev && prev.readyState === WebSocket.OPEN) {
      prev.close();
    }
  }

  private handleMessage(raw: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(event.type ?? '');

    if (type === 'session.created' || type === 'initialized') {
      this.ready = true;
      this.callbacks.onSessionCreated?.({
        sessionId: String(event.session_id ?? ''),
        chatId: String(event.chat_id ?? ''),
        modality: event.marimo_modality === 'omni' ? 'omni' : 'audio',
        fcEnabled: Boolean(event.marimo_fc_enabled)
      });
      return;
    }

    if (type === 'response.output.delta') {
      const delta =
        event.delta && typeof event.delta === 'object'
          ? (event.delta as Record<string, unknown>)
          : undefined;
      const kind = String(event.kind ?? delta?.kind ?? '');
      const respId = typeof event.response_id === 'string' ? event.response_id : undefined;

      if (kind === 'text') {
        const text =
          typeof event.text === 'string'
            ? event.text
            : typeof delta?.text === 'string'
              ? delta.text
              : '';
        if (text) this.callbacks.onTextDelta?.(text, respId);
      } else if (kind === 'audio') {
        // llama.cpp-omni emits top-level `event.audio`; other gateways may use `audio_base64` / nested `delta`.
        const audio =
          typeof event.audio === 'string'
            ? event.audio
            : typeof event.audio_base64 === 'string'
              ? event.audio_base64
              : typeof delta?.audio === 'string'
                ? delta.audio
                : typeof delta?.audio_base64 === 'string'
                  ? delta.audio_base64
                  : '';
        const sr =
          typeof event.sample_rate === 'number'
            ? event.sample_rate
            : typeof delta?.sample_rate === 'number'
              ? delta.sample_rate
              : 24_000;
        if (audio) this.callbacks.onAudioDelta?.(audio, sr);
      } else if (kind === 'listen') {
        this.callbacks.onListen?.();
      }
      return;
    }

    if (type === 'response.done') {
      this.callbacks.onResponseDone?.(
        typeof event.text === 'string' ? event.text : '',
        typeof event.response_id === 'string' ? event.response_id : undefined
      );
      return;
    }

    if (type === 'marimo.tool_confirm_request') {
      this.callbacks.onToolConfirmRequest?.({
        toolCallId: String(event.tool_call_id ?? ''),
        toolName: String(event.tool_name ?? ''),
        serverName: typeof event.server_name === 'string' ? event.server_name : undefined,
        source: event.source === 'mcp' ? 'mcp' : 'builtin',
        arguments: (event.arguments as Record<string, unknown>) ?? {}
      });
      return;
    }

    if (type === 'marimo.photo_request') {
      const requestId = String(event.request_id ?? '');
      if (requestId) {
        this.callbacks.onPhotoRequest?.(requestId);
      }
      return;
    }

    if (type === 'marimo.photo_saved') {
      this.callbacks.onPhotoSaved?.({
        file: String(event.file ?? ''),
        url: String(event.url ?? ''),
        label: typeof event.label === 'string' ? event.label : undefined,
        source: event.source === 'cached' ? 'cached' : 'fresh'
      });
      return;
    }

    if (type === 'marimo.tool_result') {
      this.callbacks.onToolResult?.({
        toolCallId: String(event.tool_call_id ?? ''),
        toolName: String(event.tool_name ?? ''),
        serverName: typeof event.server_name === 'string' ? event.server_name : undefined,
        source: event.source === 'mcp' ? 'mcp' : event.source === 'builtin' ? 'builtin' : undefined,
        status: String(event.status ?? ''),
        result: String(event.result ?? '')
      });
      return;
    }

    if (type === 'error') {
      const errObj = (event.error as Record<string, unknown> | undefined) ?? {};
      this.callbacks.onError?.(
        String(errObj.code ?? 'error'),
        String(errObj.message ?? 'Live session error.')
      );
      return;
    }

    if (type === 'session.closed') {
      this.ready = false;
      this.callbacks.onClosed?.(
        String(event.reason ?? 'closed'),
        typeof event.chat_id === 'string' ? event.chat_id : undefined
      );
    }
  }
}
