export type TranscriptSegment = {
  id: string;
  text: string;
  speaker: string;
  startedAt: number;
  final: boolean;
  source: 'mic' | 'system' | 'demo' | 'manual';
  turnOrder?: number;
};

export type InsightType = 'summary' | 'action-item' | 'github-pr' | 'web-search' | 'screen-answer' | 'answer' | 'error';

export type InsightCard = {
  id: string;
  type: InsightType;
  title: string;
  body: string;
  sourceText?: string;
  createdAt: number;
  status: 'streaming' | 'done' | 'error';
  data?: unknown;
};

export type AgentEventPayload = {
  taskId: string;
  type: 'started' | 'delta' | 'tool' | 'done' | 'error';
  text?: string;
  toolName?: string;
  error?: string;
};

export type AgentRequest = {
  taskId: string;
  kind: 'ask' | 'summary' | 'screen' | 'github-pr' | 'web-search';
  input: string;
  transcriptContext: string;
  defaultRepo?: string;
  imageDataUrl?: string;
  priorSummary?: string;
};

export type CaptureResult = {
  dataUrl: string;
  width: number;
  height: number;
  displayId?: string;
};

export type AppStatus = {
  transcription: 'idle' | 'listening' | 'error';
  modelAvailable: boolean;
  modelLabel: string;
  platform: string;
};
