import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { StreamingTranscriptionService, type TranscriptEvent } from '../src/main/transcription';

type MockRealtimeServer = {
  server: WebSocketServer;
  sockets: WebSocket[];
  messages: any[];
  close: () => Promise<void>;
};

async function mockRealtimeServer(): Promise<MockRealtimeServer> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const sockets: WebSocket[] = [];
  const messages: any[] = [];
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      messages.push(message);
      if (message.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: message.session }));
      }
    });
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return {
    server,
    sockets,
    messages,
    close: async () => {
      sockets.forEach((socket) => socket.close());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const wait = setInterval(() => {
      if (condition()) {
        clearInterval(wait);
        resolve();
      } else if (Date.now() - startedAt > 2000) {
        clearInterval(wait);
        reject(new Error('timed out waiting for condition'));
      }
    }, 5);
  });
}

describe('StreamingTranscriptionService', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  const originalUrl = process.env.OPENCLUELY_REALTIME_URL;
  const originalModel = process.env.OPENCLUELY_TRANSCRIPTION_MODEL;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.OPENCLUELY_REALTIME_URL;
    else process.env.OPENCLUELY_REALTIME_URL = originalUrl;
    if (originalModel === undefined) delete process.env.OPENCLUELY_TRANSCRIPTION_MODEL;
    else process.env.OPENCLUELY_TRANSCRIPTION_MODEL = originalModel;
  });

  it('waits for the transcription session to accept server_vad configuration', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;

    const service = new StreamingTranscriptionService();
    await service.start(() => undefined);

    const update = mock.messages.find((message) => message.type === 'session.update');
    expect(update.session.audio.input.transcription.model).toBe('gpt-4o-transcribe');
    expect(update.session.audio.input.turn_detection.type).toBe('server_vad');
    expect(service.isRunning).toBe(true);
    service.stop();
    await mock.close();
  });

  it('keeps the final utterance emitted after stop commits the audio buffer', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;

    const events: TranscriptEvent[] = [];
    const service = new StreamingTranscriptionService();
    await service.start((event) => events.push(event));

    const socket = mock.sockets[0];
    service.pushPcm(new Uint8Array(48 * 20));
    service.stop();
    await waitFor(() => mock.messages.some((message) => message.type === 'input_audio_buffer.commit'));
    socket.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item-1' }));
    socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: '最后一句话' }));

    await waitFor(() => events.some((event) => event.type === 'final'));
    expect(events.find((event) => event.type === 'final')).toMatchObject({ type: 'final', text: '最后一句话', turnOrder: 1 });
    await mock.close();
  });

  it('keeps turn order monotonic when recording restarts without clearing the transcript', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;

    const events: TranscriptEvent[] = [];
    const service = new StreamingTranscriptionService();
    await service.start((event) => events.push(event));
    mock.sockets[0].send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item-1' }));
    mock.sockets[0].close();
    await waitFor(() => !service.isRunning);

    await service.start((event) => events.push(event));
    const socket = mock.sockets[1];
    socket.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item-2' }));
    socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-2', transcript: '重启后的第一句话' }));

    await waitFor(() => events.some((event) => event.type === 'final'));
    expect(events.find((event) => event.type === 'final')).toMatchObject({ turnOrder: 2 });
    service.stop();
    await mock.close();
  });



  it('does not let a delayed server-VAD acknowledgement erase newer speech', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;

    const service = new StreamingTranscriptionService();
    await service.start(() => undefined);
    service.pushPcm(new Uint8Array(48 * 700));
    service.pushPcm(new Uint8Array(48 * 100));
    mock.sockets[0].send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'item-1', audio_end_ms: 100 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.stop();

    await waitFor(() => mock.messages.some((message) => message.type === 'input_audio_buffer.commit'));
    expect(mock.messages.filter((message) => message.type === 'input_audio_buffer.commit')).toHaveLength(1);
    await mock.close();
  });

  it('does not flush an empty buffer after server VAD already committed the speech', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;

    const service = new StreamingTranscriptionService();
    await service.start(() => undefined);
    service.pushPcm(new Uint8Array(48 * 600));
    mock.sockets[0].send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'item-1', audio_end_ms: 50 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(mock.messages.some((message) => message.type === 'input_audio_buffer.commit')).toBe(false);
    await mock.close();
  });

  it('uses manual commit mode for realtime models that do not support server_vad', async () => {
    const mock = await mockRealtimeServer();
    const address = mock.server.address() as AddressInfo;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENCLUELY_REALTIME_URL = `ws://127.0.0.1:${address.port}`;
    process.env.OPENCLUELY_TRANSCRIPTION_MODEL = 'gpt-realtime-whisper';

    const service = new StreamingTranscriptionService();
    try {
      await service.start(() => undefined);
      const update = mock.messages.find((message) => message.type === 'session.update');
      expect(update.session.audio.input.turn_detection).toBeNull();
      expect(service.requiresManualCommit).toBe(true);
    } finally {
      service.stop();
      await mock.close();
    }
  });
});
