import WebSocket from 'ws';

export type TranscriptEvent = {
  type: 'delta' | 'partial' | 'final' | 'error' | 'closed';
  text?: string;
  error?: string;
};

type Emit = (event: TranscriptEvent) => void;

type RealtimeServerEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  error?: { message?: string };
};

export class StreamingTranscriptionService {
  private socket?: WebSocket;

  private generation = 0;

  private running = false;

  get isRunning(): boolean {
    return this.running;
  }

  async start(emit: Emit): Promise<void> {
    if (this.running) return;
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('实时转写需要 OPENAI_API_KEY。你仍可使用 Demo 会议或手动输入 transcript。');
    }

    const id = ++this.generation;
    const model = process.env.OPENCLUELY_TRANSCRIPTION_MODEL ?? 'gpt-realtime-whisper';
    const socket = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', [
      'realtime',
      `openai-insecure-api-key.${apiKey}`,
    ]);
    this.socket = socket;
    this.running = true;

    const isCurrent = () => this.generation === id && this.socket === socket;

    socket.on('message', (data) => {
      if (!isCurrent()) return;
      let event: RealtimeServerEvent;
      try {
        event = JSON.parse(data.toString()) as RealtimeServerEvent;
      } catch {
        return;
      }

      if (event.type === 'conversation.item.input_audio_transcription.delta') {
        emit({ type: 'delta', text: event.delta ?? '' });
      }
      if (event.type === 'conversation.item.input_audio_transcription.completed') {
        emit({ type: 'final', text: event.transcript ?? '' });
      }
      if (event.type === 'error') {
        emit({ type: 'error', error: event.error?.message ?? 'OpenAI realtime transcription error' });
      }
    });

    socket.on('close', () => {
      if (!isCurrent()) return;
      this.running = false;
      this.socket = undefined;
      emit({ type: 'closed' });
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (isCurrent()) {
          this.running = false;
          this.socket = undefined;
        }
        reject(error);
      };

      socket.once('open', () => {
        if (settled) return;
        if (!isCurrent()) {
          fail(new Error('Transcription session was replaced'));
          return;
        }
        settled = true;
        socket.send(JSON.stringify({
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                transcription: { model },
                turn_detection: {
                  type: 'server_vad',
                  threshold: 0.5,
                  prefix_padding_ms: 300,
                  silence_duration_ms: 550,
                },
              },
            },
          },
        }));
        resolve();
      });
      socket.once('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
    });
  }

  pushPcm(chunk: Uint8Array): void {
    if (!this.running || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: Buffer.from(chunk).toString('base64'),
    }));
  }

  stop(): void {
    const socket = this.socket;
    this.generation += 1;
    this.running = false;
    this.socket = undefined;
    if (!socket) return;

    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      }
    } catch {
      // Socket is already closing.
    }
    const closer = setTimeout(() => {
      if (socket.readyState !== WebSocket.CLOSED) socket.close();
    }, 700);
    closer.unref();
  }
}
