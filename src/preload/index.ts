import { contextBridge, ipcRenderer } from 'electron';
import type { AgentRequest, AppStatus, CaptureResult } from '../shared/types';

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = {
  getStatus: (): Promise<AppStatus> => ipcRenderer.invoke('app:status'),
  hideWindow: (): Promise<void> => ipcRenderer.invoke('app:hide'),
  getSettings: (): Promise<{ defaultRepo: string }> => ipcRenderer.invoke('settings:get'),
  setSettings: (settings: { defaultRepo?: string }): Promise<{ defaultRepo: string }> => ipcRenderer.invoke('settings:set', settings),
  startTranscription: (): Promise<{ manualCommitRequired: boolean }> => ipcRenderer.invoke('transcription:start'),
  pushAudio: (chunk: ArrayBuffer): Promise<{ ok: boolean }> => ipcRenderer.invoke('transcription:push', chunk),
  commitAudio: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('transcription:commit'),
  stopTranscription: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('transcription:stop'),
  captureScreen: (): Promise<CaptureResult> => ipcRenderer.invoke('screen:capture'),
  runAgent: (request: AgentRequest): Promise<string> => ipcRenderer.invoke('agent:run', request),
  onTranscriptionEvent: (callback: (payload: any) => void) => subscribe('transcription:event', callback),
  onAgentEvent: (callback: (payload: any) => void) => subscribe('agent:event', callback),
  onCaptureShortcut: (callback: () => void) => subscribe('shortcut:capture-screen', callback),
};

export type OpenCluelyApi = typeof api;

contextBridge.exposeInMainWorld('opencluely', api);
