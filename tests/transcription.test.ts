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

describe('StreamingTranscriptionService', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  const originalUrl = process.env.OPENCLUELY_REALTIME_URL;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.OPENCLUELY_REALTIME_URL;
    else process.env.OPENCLUELY_REALTIME_URL = originalUrl;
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
    const finalEvent = new Promise<TranscriptEvent>((resolve) => {
      const wait = setInterval(() => {
        const event = events.find((item) => item.type === 'final');
        if (event) {
          clearInterval(wait);
          resolve(event);
        }
      }, 5);
    });
    const service = new StreamingTranscriptionService();
    await service.start((event) => events.push(event));

    const socket = mock.sockets[0];
    socket.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'item-1' }));
    service.stop();
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (mock.messages.some((message) => message.type === 'input_audio_buffer.commit')) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    socket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: '最后一句话' }));

    await expect(finalEvent).resolves.toMatchObject({ type: 'final', text: '最后一句话', turnOrder: 1 });
    await mock.close();
  });
});
