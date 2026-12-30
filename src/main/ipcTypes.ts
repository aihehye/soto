import type {
  AppSettings,
  DockPosition,
  ShortcutsConfig,
  SoundSlot,
} from '../shared/types';

export type HubPage = 'home' | 'dictionary' | 'snippets' | 'regex' | 'settings';
export type SettingsTab = 'general' | 'model' | 'system' | 'cleanup' | 'omarchy';

export interface HistoryListQuery {
  search?: string;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
}

export interface SmokeTestResult {
  ok: boolean;
  latencyMs?: number;
  text?: string;
  error?: string;
}

export interface HudActionPayload {
  type:
    | 'click-toggle'
    | 'cancel'
    | 'stop'
    | 'stop-save-audio'
    | 'open-hub'
    | 'open-shortcuts'
    | 'paste-last'
    | 'paste-last-audio-path'
    | 'set-dock'
    | 'toggle-hide'
    | 'set-mic'
    | 'set-mic-profile'
    | 'set-language'
    | 'undo-learned'
    | 'accept-suggested'
    | 'dismiss-notice'
    | 'pause-notice';
  value?: DockPosition | string | boolean;
}

export interface HudAudioSubmitPayload {
  sessionId: string;
  wavBuffer: Uint8Array;
  opusBuffer?: Uint8Array;
  reusePreflightSeq?: number;
  durationMs: number;
  speechDurationMs: number;
  peakLevel: number;
  deviceLabel?: string;
  error?: string;
}

export interface HudAudioPreflightPayload {
  sessionId: string;
  preflightSeq: number;
  wavBuffer: Uint8Array;
  durationMs: number;
  speechDurationMs: number;
  peakLevel: number;
}

export interface HudCorpusClipPayload {
  sessionId: string;
  opusBuffer: Uint8Array;
}

export type SettingsPatch = Partial<AppSettings>;
export type ShortcutField = keyof ShortcutsConfig;
export type PlaySlot = SoundSlot;
