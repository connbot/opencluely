import WebSocket from 'ws';

export type TranscriptEvent = {
  type: 'delta' | 'partial' | 'final' | 'error' | 'closed';
  text?: string;
  error?: string;
  turnOrder?: number;
};

type Emit = (event: TranscriptEvent) => void;

type RealtimeServerEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  audio_end_ms?: number;
  error?: { message?: string };
};

const NO_SERVER_VAD_MODELS = new Set(['gpt-live-transcribe', 'gpt-realtime-whisper']);
const SERVER_VAD_SILENCE_MS = 550;
const PCM16_BYTES_PER_MS_AT_24KHZ = 48;

function realtimeUrl(): string {
  return process.env.OPENCLUELY_REALTIME_URL ?? 'wss://api.openai.com/v1/realtime?intent=transcription';
}

export class StreamingTranscriptionService {
  private socket?: WebSocket;

  private generation = 0;

  private running = false;

  private stopInitiated = false;

  private turnOrder = 0;

  private manualCommitRequired = false;

  private audioMsAppended = 0;

  private audioMsCommitted = 0;

  private readonly orderByItem = new Map<string, number>();

  get isRunning(): boolean {
    return this.running;
  }

  get requiresManualCommit(): boolean {
    return this.manualCommitRequired;
  }

  async start(emit: Emit): Promise<void> {
    if (this.running) return;
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('实时转写需要 OPENAI_API_KEY。你仍可使用 Demo 会议或手动输入 transcript。');
    }

    const id = ++this.generation;
    const model = process.env.OPENCLUELY_TRANSCRIPTION_MODEL ?? 'gpt-4o-transcribe';
    const socket = new WebSocket(realtimeUrl(), [
      'realtime',
      `openai-insecure-api-key.${apiKey}`,
    ]);
    this.socket = socket;
    this.running = true;
    this.stopInitiated = false;
    this.manualCommitRequired = NO_SERVER_VAD_MODELS.has(model);
    this.audioMsAppended = 0;
    this.audioMsCommitted = 0;
    this.orderByItem.clear();

    const isCurrent = () => this.generation === id && this.socket === socket;

    socket.on('message', (data) => {
      if (!isCurrent()) return;
      let event: RealtimeServerEvent;
      try {
        event = JSON.parse(data.toString()) as RealtimeServerEvent;
      } catch {
        return;
      }

      if (event.type === 'input_audio_buffer.speech_stopped' && typeof event.audio_end_ms === 'number') {
        this.audioMsCommitted = Math.max(this.audioMsCommitted, event.audio_end_ms + SERVER_VAD_SILENCE_MS);
      }
      if (event.type === 'input_audio_buffer.committed' && event.item_id) {
        this.turnOrder += 1;
        this.orderByItem.set(event.item_id, this.turnOrder);
      }
      if (event.type === 'conversation.item.input_audio_transcription.delta') {
        emit({ type: 'delta', text: event.delta ?? '' });
      }
      if (event.type === 'conversation.item.input_audio_transcription.completed') {
        const order = event.item_id ? this.orderByItem.get(event.item_id) : undefined;
        emit({ type: 'final', text: event.transcript ?? '', turnOrder: order });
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
      const cleanup = () => {
        clearTimeout(timeout);
        socket.off('message', acceptMessage);
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const fail = (error: Error) => finish(() => {
        if (isCurrent()) {
          this.running = false;
          this.socket = undefined;
          this.generation += 1;
        }
        socket.close();
        reject(error);
      });
      const acceptMessage = (data: WebSocket.RawData) => {
        let event: RealtimeServerEvent;
        try {
          event = JSON.parse(data.toString()) as RealtimeServerEvent;
        } catch {
          return;
        }
        if (event.type === 'session.updated' || event.type === 'transcription_session.updated') {
          finish(resolve);
        }
        if (event.type === 'error') {
          fail(new Error(event.error?.message ?? 'OpenAI realtime transcription error'));
        }
      };
      const timeout = setTimeout(() => {
        fail(new Error('OpenAI realtime transcription session did not acknowledge configuration'));
      }, 8000);
      timeout.unref();

      socket.on('message', acceptMessage);
      socket.once('open', () => {
        if (settled) return;
        if (!isCurrent()) {
          fail(new Error('Transcription session was replaced'));
          return;
        }
        socket.send(JSON.stringify({
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                transcription: { model },
                turn_detection: NO_SERVER_VAD_MODELS.has(model) ? null : {
                  type: 'server_vad',
                  threshold: 0.5,
                  prefix_padding_ms: 300,
                  silence_duration_ms: SERVER_VAD_SILENCE_MS,
                },
              },
            },
          },
        }));
      });
      socket.once('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
      socket.once('close', () => fail(new Error('OpenAI realtime transcription closed before setup completed')));
    });
  }

  pushPcm(chunk: Uint8Array): void {
    if (!this.running || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: Buffer.from(chunk).toString('base64'),
    }));
    this.audioMsAppended += chunk.byteLength / PCM16_BYTES_PER_MS_AT_24KHZ;
  }

  commitAudio(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.audioMsAppended - this.audioMsCommitted < 1) return;
    this.socket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    this.audioMsCommitted = this.audioMsAppended;
  }

  stop(): void {
    if (this.stopInitiated) return;
    this.stopInitiated = true;
    const socket = this.socket;
    this.running = false;
    if (!socket) return;

    try {
      if (socket.readyState === WebSocket.OPEN && this.audioMsAppended - this.audioMsCommitted >= 1) {
        this.commitAudio();
      }
    } catch {
      // Socket is already closing.
    }
    const closer = setTimeout(() => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.generation += 1;
      }
      if (socket.readyState !== WebSocket.CLOSED) socket.close();
    }, 1200);
    closer.unref();
  }
}
