import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipcChannels';
import type {
  AudioDeviceOption,
  DockPosition,
  HudPayload,
  MicProfile,
  SoundSlot,
} from '../shared/types';

export type HudActionType =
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

export interface HudActionPayload {
  type: HudActionType;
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

export interface RecordCommandPayload {
  action: 'start' | 'stop' | 'cancel';
  sessionId: string;
  deviceId?: string;
  micProfile?: MicProfile;
  whisperMode?: boolean;
  skipPreflight?: boolean;
}

export interface HudPlaySoundPayload {
  slot: SoundSlot;
  dataUrl: string;
}

function subscribe<T>(channel: string, handler: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => {
    handler(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

export const sotoHudApi = {
  getState: (): Promise<HudPayload> => ipcRenderer.invoke(IPC.HUD_GET_STATE),
  sendAction: (action: HudActionPayload): Promise<void> =>
    ipcRenderer.invoke(IPC.HUD_ACTION, action),
  submitAudio: (payload: HudAudioSubmitPayload): Promise<void> =>
    ipcRenderer.invoke(IPC.HUD_AUDIO_SUBMIT, payload),
  submitPreflight: (payload: HudAudioPreflightPayload): void =>
    ipcRenderer.send(IPC.HUD_AUDIO_PREFLIGHT, payload),
  invalidatePreflight: (sessionId: string): void =>
    ipcRenderer.send(IPC.HUD_AUDIO_PREFLIGHT_INVALIDATE, sessionId),
  submitCorpusClip: (payload: HudCorpusClipPayload): Promise<void> =>
    ipcRenderer.invoke(IPC.HUD_CORPUS_CLIP, payload),
  mouseEnter: (): Promise<void> => ipcRenderer.invoke(IPC.HUD_MOUSE_ENTER),
  mouseLeave: (): Promise<void> => ipcRenderer.invoke(IPC.HUD_MOUSE_LEAVE),
  openContextMenu: (): Promise<void> => ipcRenderer.invoke(IPC.HUD_CONTEXT_MENU),
  setAudioDevices: (devices: AudioDeviceOption[]): Promise<void> =>
    ipcRenderer.invoke(IPC.AUDIO_DEVICES_SET, devices),

  onHudState: (cb: (payload: HudPayload) => void): (() => void) =>
    subscribe<HudPayload>(IPC.EVENT_HUD_STATE, cb),
  onRecordCmd: (cb: (cmd: RecordCommandPayload) => void): (() => void) =>
    subscribe<RecordCommandPayload>(IPC.EVENT_RECORD_CMD, cb),
  onPlaySound: (cb: (payload: HudPlaySoundPayload) => void): (() => void) =>
    subscribe<HudPlaySoundPayload>(IPC.EVENT_PLAY_SOUND, cb),
};

export type SotoHudApi = typeof sotoHudApi;

declare global {
  interface Window {
    sotoHud: SotoHudApi;
  }
}

contextBridge.exposeInMainWorld('sotoHud', sotoHudApi);
