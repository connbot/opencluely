import 'dotenv/config';
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen, session, shell } from 'electron';
import Store from 'electron-store';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MeetingAgentService } from './agent';
import { StreamingTranscriptionService } from './transcription';
import type { AgentRequest, AppStatus, CaptureResult } from '../shared/types';

const mainDir = path.dirname(fileURLToPath(import.meta.url));
const store = new Store<{ defaultRepo: string }>({ defaults: { defaultRepo: '' } });
const agent = new MeetingAgentService();
const transcription = new StreamingTranscriptionService();

app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride,PulseaudioLoopbackForScreenShare');

let mainWindow: BrowserWindow | null = null;

function preloadPath(): string {
  const mjs = path.join(mainDir, '../preload/index.mjs');
  if (existsSync(mjs)) return mjs;
  return path.join(mainDir, '../preload/index.js');
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 720,
    height: 460,
    minWidth: 560,
    minHeight: 360,
    show: false,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(mainDir, '../renderer/index.html'));
  }
}

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

async function captureScreen(): Promise<CaptureResult> {
  const display = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.min(1920, display.size.width), height: Math.min(1200, display.size.height) },
  });
  const source = sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('无法捕获屏幕。请确认 macOS 屏幕录制权限已授予。');
  const size = source.thumbnail.getSize();
  return {
    dataUrl: source.thumbnail.toDataURL(),
    width: size.width,
    height: size.height,
    displayId: source.display_id,
  };
}

function registerIpc(): void {
  ipcMain.handle('app:hide', () => {
    mainWindow?.hide();
  });

  ipcMain.handle('app:status', (): AppStatus => ({
    transcription: transcription.isRunning ? 'listening' : 'idle',
    modelAvailable: agent.modelAvailable,
    modelLabel: agent.modelLabel,
    platform: process.platform,
  }));

  ipcMain.handle('settings:get', () => ({ defaultRepo: store.get('defaultRepo') }));
  ipcMain.handle('settings:set', (_event, settings: { defaultRepo?: string }) => {
    store.set('defaultRepo', settings.defaultRepo ?? '');
    return { defaultRepo: store.get('defaultRepo') };
  });

  ipcMain.handle('transcription:start', async () => {
    await transcription.start((event) => send('transcription:event', event));
    return { manualCommitRequired: transcription.requiresManualCommit };
  });
  ipcMain.handle('transcription:push', (_event, chunk: ArrayBuffer) => {
    transcription.pushPcm(new Uint8Array(chunk));
    return { ok: true };
  });
  ipcMain.handle('transcription:commit', () => {
    transcription.commitAudio();
    return { ok: true };
  });
  ipcMain.handle('transcription:stop', () => {
    transcription.stop();
    return { ok: true };
  });

  ipcMain.handle('screen:capture', async () => captureScreen());

  ipcMain.handle('agent:run', async (_event, request: AgentRequest) => {
    return agent.run(request, (payload) => send('agent:event', payload));
  });
}

function registerShortcuts(): void {
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    if (!mainWindow) return createWindow();
    if (mainWindow.isVisible()) mainWindow.hide();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    send('shortcut:capture-screen', {});
  });
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(['media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return ['media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission);
  });

  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    void desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (sources[0]) callback({ video: sources[0], audio: 'loopback' });
      else callback(null);
    }, () => callback(null));
  }, { useSystemPicker: true });

  registerIpc();
  createWindow();
  registerShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else {
      mainWindow?.show();
      mainWindow?.focus();
    }
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  transcription.stop();
  void agent.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
