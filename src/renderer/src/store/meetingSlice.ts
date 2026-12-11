import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { AppStatus, InsightCard, TranscriptSegment } from '../../../shared/types';

export type MeetingState = {
  segments: TranscriptSegment[];
  partialText: string;
  listening: boolean;
  insights: InsightCard[];
  defaultRepo: string;
  modelLabel: string;
  modelAvailable: boolean;
  platform: string;
  lastError?: string;
};

function isPendingCapture(card: InsightCard): boolean {
  return Boolean(card.data && typeof card.data === 'object' && (card.data as { pendingCapture?: boolean }).pendingCapture);
}

function prioritizeInsights(cards: InsightCard[]): InsightCard[] {
  const pending = cards.filter(isPendingCapture);
  const rest = cards.filter((card) => !isPendingCapture(card));
  return [...pending, ...rest];
}

const initialState: MeetingState = {
  segments: [],
  partialText: '',
  listening: false,
  insights: [],
  defaultRepo: '',
  modelLabel: '加载中',
  modelAvailable: false,
  platform: 'unknown',
};

export const meetingSlice = createSlice({
  name: 'meeting',
  initialState,
  reducers: {
    setStatus(state, action: PayloadAction<AppStatus>) {
      state.listening = action.payload.transcription === 'listening';
      state.modelAvailable = action.payload.modelAvailable;
      state.modelLabel = action.payload.modelLabel;
      state.platform = action.payload.platform;
    },
    setListening(state, action: PayloadAction<boolean>) {
      state.listening = action.payload;
    },
    setDefaultRepo(state, action: PayloadAction<string>) {
      state.defaultRepo = action.payload;
    },
    setError(state, action: PayloadAction<string | undefined>) {
      state.lastError = action.payload;
    },
    addSegment(state, action: PayloadAction<TranscriptSegment>) {
      if (action.payload.turnOrder === undefined) {
        state.segments.push(action.payload);
      } else {
        const insertAt = state.segments.findIndex((segment) => segment.turnOrder !== undefined && segment.turnOrder > action.payload.turnOrder!);
        if (insertAt >= 0) state.segments.splice(insertAt, 0, action.payload);
        else state.segments.push(action.payload);
      }
      state.partialText = '';
    },
    setPartial(state, action: PayloadAction<string>) {
      state.partialText = action.payload;
    },
    appendPartial(state, action: PayloadAction<string>) {
      state.partialText += action.payload;
    },
    upsertInsight(state, action: PayloadAction<InsightCard>) {
      const index = state.insights.findIndex((card) => card.id === action.payload.id);
      if (index >= 0) state.insights[index] = action.payload;
      else state.insights.unshift(action.payload);
      state.insights = prioritizeInsights(state.insights);
    },
    patchInsight(state, action: PayloadAction<{ id: string; body?: string; status?: InsightCard['status']; append?: string; data?: unknown }>) {
      const card = state.insights.find((item) => item.id === action.payload.id);
      if (!card) return;
      if (action.payload.append) card.body += action.payload.append;
      if (action.payload.body !== undefined) card.body = action.payload.body;
      if (action.payload.status) card.status = action.payload.status;
      if (action.payload.data !== undefined) card.data = action.payload.data;
      state.insights = prioritizeInsights(state.insights);
    },
    removeInsightsByType(state, action: PayloadAction<InsightCard['type']>) {
      state.insights = state.insights.filter((card) => card.type !== action.payload);
    },
    clearMeeting(state) {
      state.segments = [];
      state.partialText = '';
      state.insights = [];
      state.lastError = undefined;
    },
  },
});

export const {
  setStatus,
  setListening,
  setDefaultRepo,
  setError,
  addSegment,
  setPartial,
  appendPartial,
  upsertInsight,
  patchInsight,
  removeInsightsByType,
  clearMeeting,
} = meetingSlice.actions;

export default meetingSlice.reducer;
