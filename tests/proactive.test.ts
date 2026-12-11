import { describe, expect, it } from 'vitest';
import {
  detectProactiveTrigger,
  downsampleFloat32,
  extractActionItems,
  float32ToPcm16,
  heuristicSummary,
  transcriptWindow,
} from '../src/shared/proactive';

describe('detectProactiveTrigger', () => {
  it('detects the user PR status scenario', () => {
    expect(detectProactiveTrigger('之前那个关于 realtime transcription feature 的 PR 现在是什么情况？')?.type).toBe('github-pr');
  });

  it('detects a meeting problem worth searching', () => {
    expect(detectProactiveTrigger('macOS 上应该如何解决系统音频 loopback 权限问题？')?.type).toBe('web-search');
  });

  it('does not treat ordinary progress narration as a question', () => {
    expect(detectProactiveTrigger('我们先快速同步一下这周会议助手的进展，重点是实时 transcript 和行动项整理。')).toBeNull();
  });

  it('detects explicit screen-solving requests before generic questions', () => {
    expect(detectProactiveTrigger('屏幕上这道题怎么解？')?.type).toBe('screen-answer');
  });

  it('detects action items', () => {
    expect(detectProactiveTrigger('行动项：小明周五前确认成本')?.type).toBe('action-item');
  });
  it('keeps the tail when one transcript segment exceeds the context window', () => {
    const long = `prefix-${'x'.repeat(7000)}-suffix`;
    const window = transcriptWindow([{ text: long, startedAt: 1 }], 6000);
    expect(window.length).toBeLessThanOrEqual(6000);
    expect(window.endsWith('-suffix')).toBe(true);
  });

});

describe('meeting extraction helpers', () => {
  it('extracts action lines', () => {
    expect(extractActionItems('行动项：小明周五前确认成本。小红负责整理 demo。')).toHaveLength(2);
    expect(extractActionItems('问题怎么解决？ 行动项：小明周五前确认成本。')[0]).toContain('行动项');
  });

  it('keeps a deadline that arrives as the next transcript segment with its action item', () => {
    expect(extractActionItems('行动项：小明确认成本\n时间定在下周五')).toEqual(['行动项：小明确认成本；时间定在下周五']);
  });

  it('does not attach an independent dated task or announcement to the previous action item', () => {
    expect(extractActionItems('行动项：小明确认成本\n小红负责周五前提交预算')).toEqual(['行动项：小明确认成本', '小红负责周五前提交预算']);
  });

  it('replaces a carried-forward task with its newly dated version instead of duplicating it', () => {
    const first = heuristicSummary('行动项：小明确认成本。');
    const items = extractActionItems(`${first}\n行动项：小明确认成本\n时间定在下周五`);
    expect(items).toEqual(['行动项：小明确认成本；时间定在下周五']);
  });

  it('creates a heuristic summary with action items', () => {
    const summary = heuristicSummary('我们决定先做隐私模式。行动项：小明周五前确认成本。下一步接 Zoom。');
    expect(summary).toContain('### 重点');
    expect(summary).toContain('### 行动项');
  });

  it('dedupes carried-forward notes so new decisions remain in refreshed summaries', () => {
    const first = heuristicSummary('我们决定先做隐私模式。行动项：小明周五前确认成本。下一步接 Zoom。');
    const refreshed = heuristicSummary(`${first}\n我们决定先做隐私模式。行动项：小明周五前确认成本。下一步接 Zoom。最后决定周五发布。`);
    expect(refreshed).toContain('最后决定周五发布');
    expect(refreshed.match(/我们决定先做隐私模式/g)).toHaveLength(1);
    expect(refreshed.match(/行动项：小明周五前确认成本/g)?.length).toBeLessThanOrEqual(2);
  });

  it('keeps a repeated correction at its latest position in recency fallback summaries', () => {
    const summary = heuristicSummary('可以采用方案 A。话题一。话题二。话题三。可以采用方案 A。');
    expect(summary).toContain('可以采用方案 A');
  });

  it('keeps the latest transcript within a character budget', () => {
    const segments = [1, 2, 3].map((index) => ({ text: `line-${index}`, startedAt: index }));
    expect(transcriptWindow(segments, 9)).toBe('line-3');
  });
  it('keeps the tail when one transcript segment exceeds the context window', () => {
    const long = `prefix-${'x'.repeat(7000)}-suffix`;
    const window = transcriptWindow([{ text: long, startedAt: 1 }], 6000);
    expect(window.length).toBeLessThanOrEqual(6000);
    expect(window.endsWith('-suffix')).toBe(true);
  });

});

describe('audio conversion', () => {
  it('downsamples by the expected ratio', () => {
    const input = new Float32Array(480).fill(0.5);
    expect(downsampleFloat32(input, 48000, 24000)).toHaveLength(240);
  });

  it('converts float samples to little-endian pcm16', () => {
    const pcm = float32ToPcm16(new Float32Array([0, 1, -1]));
    expect(pcm).toHaveLength(6);
    expect(new DataView(pcm.buffer).getInt16(0, true)).toBe(0);
    expect(new DataView(pcm.buffer).getInt16(2, true)).toBeGreaterThan(32000);
    expect(new DataView(pcm.buffer).getInt16(4, true)).toBeLessThan(-32000);
  });
  it('keeps the tail when one transcript segment exceeds the context window', () => {
    const long = `prefix-${'x'.repeat(7000)}-suffix`;
    const window = transcriptWindow([{ text: long, startedAt: 1 }], 6000);
    expect(window.length).toBeLessThanOrEqual(6000);
    expect(window.endsWith('-suffix')).toBe(true);
  });

});
