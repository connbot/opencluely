import { streamTranscription } from 'ai';
import { openai } from '@ai-sdk/openai';

export type TranscriptEvent = {
  type: 'delta' | 'partial' | 'final' | 'error' | 'closed';
  text?: string;
  error?: string;
};

type Emit = (event: TranscriptEvent) => void;

export class StreamingTranscriptionService {
  private controller?: ReadableStreamDefaultController<Uint8Array>;

  private abortController?: AbortController;

  private running = false;

  get isRunning(): boolean {
    return this.running;
  }

  async start(emit: Emit): Promise<void> {
    if (this.running) return;
    if (!process.env.OPENAI_API_KEY) {
      throw new Error('实时转写需要 OPENAI_API_KEY。你仍可使用 Demo 会议或手动输入 transcript。');
    }

    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const audio = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
    });
    this.controller = controller;
    this.abortController = new AbortController();
    this.running = true;

    const result = streamTranscription({
      model: openai.transcription(process.env.OPENCLUELY_TRANSCRIPTION_MODEL ?? 'gpt-realtime-whisper'),
      audio,
      inputAudioFormat: { type: 'audio/pcm', rate: 24000 },
      abortSignal: this.abortController.signal,
    });

    void (async () => {
      try {
        for await (const part of result.fullStream) {
          if (part.type === 'transcript-delta') emit({ type: 'delta', text: part.delta });
          if (part.type === 'transcript-partial') emit({ type: 'partial', text: part.text });
          if (part.type === 'transcript-final') emit({ type: 'final', text: part.text });
          if (part.type === 'error') emit({ type: 'error', error: part.error instanceof Error ? part.error.message : String(part.error) });
        }
        emit({ type: 'closed' });
      } catch (error) {
        emit({ type: 'error', error: error instanceof Error ? error.message : String(error) });
      } finally {
        this.running = false;
        this.controller = undefined;
        this.abortController = undefined;
      }
    })();
  }

  pushPcm(chunk: Uint8Array): void {
    if (!this.running || !this.controller) return;
    try {
      this.controller.enqueue(chunk);
    } catch {
      this.running = false;
    }
  }

  stop(): void {
    if (!this.running) return;
    try {
      this.controller?.close();
    } catch {
      // Already closed.
    }
    this.running = false;
    setTimeout(() => this.abortController?.abort(), 1500);
  }
}
