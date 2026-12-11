export type ProactiveTrigger =
  | { type: 'github-pr'; query: string; reason: string }
  | { type: 'web-search'; query: string; reason: string }
  | { type: 'screen-answer'; query: string; reason: string }
  | { type: 'action-item'; query: string; reason: string };

const PR_SUBJECT_RE = /(\bpr\b|pull request|pull-request|github|分支|合并|评审|review)/i;
const PR_STATUS_RE = /(什么情况|什么状态|状态|进展|怎么样|合并了吗|上线了吗|review|status|progress|\?|？)/i;
const QUESTION_RE = /(如何|怎么|为什么|报错|错误|问题|解决方案|how|why|error|issue|fix|solution|\?|？)/i;
const SCREEN_RE = /(屏幕上|这个题|这道题|帮我解|解题|看一下屏幕|what is on.?screen|solve this|this question)/i;
const ACTION_RE = /(行动项\s*[:：]|action item|todo|to-do|follow ?up|接下来|下次|负责|owner|deadline|截止|纪要)/i;

export function detectProactiveTrigger(text: string): ProactiveTrigger | null {
  const clean = text.trim();
  if (!clean) return null;

  if (SCREEN_RE.test(clean)) {
    return { type: 'screen-answer', query: clean, reason: '会议中提到了屏幕内容或题目' };
  }

  if (PR_SUBJECT_RE.test(clean) && PR_STATUS_RE.test(clean)) {
    return { type: 'github-pr', query: clean, reason: '会议中询问了 PR / feature 进展' };
  }

  if (ACTION_RE.test(clean)) {
    return { type: 'action-item', query: clean, reason: '会议中出现行动项或跟进事项' };
  }

  if (QUESTION_RE.test(clean) && clean.length >= 12) {
    return { type: 'web-search', query: clean, reason: '会议中出现可检索的问题' };
  }

  return null;
}

function isDeadlineContinuation(text: string): boolean {
  return text.length <= 80
    && /(截止|期限|时间|deadline|due\b|by\s|before\s)/i.test(text);
}

export function extractActionItems(text: string): string[] {
  const parts = text
    .split(/[\n。；;？?！!]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const actionParts: string[] = [];
  const consumed = new Set<number>();
  parts.forEach((part, index) => {
    if (consumed.has(index)) return;
    if (!ACTION_RE.test(part) && !/^(我|你|他|她|我们|张三|李四|王五|[A-Z][a-z]+)\s*(会|来|负责)/.test(part)) return;
    const next = parts[index + 1];
    if (next && isDeadlineContinuation(next)) {
      consumed.add(index + 1);
      actionParts.push(`${part}；${next}`);
    } else {
      actionParts.push(part);
    }
  });
  const keyFor = (part: string) => part.toLowerCase().replace(/[\s,，.。!！?？;；:：-]/g, '');
  const deduped: string[] = [];
  for (const part of actionParts) {
    const key = keyFor(part);
    if (deduped.some((item) => keyFor(item) === key)) continue;
    const prefixIndex = deduped.findIndex((item) => key.startsWith(keyFor(item)));
    if (prefixIndex >= 0) {
      deduped[prefixIndex] = part;
      continue;
    }
    if (deduped.some((item) => keyFor(item).startsWith(key))) continue;
    deduped.push(part);
  }
  return deduped.slice(0, 8);
}

export function heuristicSummary(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/^\s*#{1,6}\s*/, '').replace(/^\s*[-*•]\s+/, '').replace(/\s+/g, ' ').trim())
    .filter((line) => line && !/^(重点|决策|行动项|风险\/?未决问题|summary|action items?|decisions?|risks?)$/i.test(line));
  const normalized = lines.join('\n');
  if (!normalized) return '还没有足够的会议内容。';
  const deduped = new Map<string, string>();
  for (const line of lines) {
    for (const sentence of line.split(/(?<=[。！？.!?])\s*/).map((part) => part.trim()).filter(Boolean)) {
      const key = sentence.toLowerCase().replace(/[\s,，.。!！?？;；:：-]/g, '');
      if (deduped.has(key)) deduped.delete(key);
      deduped.set(key, sentence);
    }
  }
  const sentences = [...deduped.values()];
  const keySentences = sentences
    .filter((s) => /(决定|重点|关键|目标|风险|阻塞|上线|发布|PR|feature|行动项|下一步)/i.test(s))
    .slice(0, 5);
  const selected = (keySentences.length ? keySentences : sentences.slice(-3)).slice(0, 5);
  const actions = extractActionItems(normalized);
  return [
    '### 重点',
    ...selected.map((s) => `- ${s}`),
    actions.length ? '\n### 行动项' : '',
    ...actions.map((s) => `- ${s}`),
  ].filter(Boolean).join('\n');
}

export function transcriptWindow<T extends { text: string; startedAt: number }>(segments: T[], maxChars = 6000): string {
  const out: string[] = [];
  let total = 0;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const line = segments[i].text.trim();
    if (!line) continue;
    const remaining = maxChars - total;
    if (remaining <= 0) break;
    if (line.length > remaining) {
      if (out.length === 0) out.unshift(line.slice(-remaining));
      break;
    }
    total += line.length;
    out.unshift(line);
  }
  return out.join('\n');
}

export function downsampleFloat32(input: Float32Array, inputRate: number, outputRate = 24000): Float32Array {
  if (inputRate === outputRate) return input;
  const ratio = inputRate / outputRate;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += input[j];
      count += 1;
    }
    output[i] = count ? sum / count : input[Math.min(start, input.length - 1)] ?? 0;
  }
  return output;
}

export function float32ToPcm16(input: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}
