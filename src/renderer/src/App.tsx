import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Streamdown } from 'streamdown';
import {
  AudioLines,
  Bot,
  Camera,
  Check,
  Copy,
  CornerDownLeft,
  Download,
  Eraser,
  FileText,
  GitPullRequest,
  LayoutGrid,
  ListChecks,
  Mic,
  Search,
  Settings,
  Square,
  X,
} from 'lucide-react';
import type { RootState } from './store';
import { store } from './store';
import {
  addSegment,
  appendPartial,
  clearMeeting,
  patchInsight,
  removeInsightsByType,
  setDefaultRepo,
  setError,
  setListening,
  setPartial,
  setStatus,
  upsertInsight,
} from './store/meetingSlice';
import { detectProactiveTrigger, downsampleFloat32, extractActionItems, float32ToPcm16, transcriptWindow } from '../../shared/proactive';
import type { AgentRequest, InsightCard, TranscriptSegment } from '../../shared/types';

const demoLines = [
  '我们先快速同步一下这周会议助手的进展，重点是实时 transcript 和行动项整理。',
  '之前那个关于 realtime transcription feature 的 PR，QwenLM/qwen-code#19779 现在是什么情况？',
  '如果会议工具要捕获系统音频，macOS 上应该怎么解决权限和 loopback 的问题？',
  '行动项：小明周五前确认 Deepgram 和 OpenAI Realtime 的成本，小红负责整理 demo 脚本。',
  '屏幕上如果突然出现一道算法题，助手应该能直接读题并给出解法。',
  '下一步我们决定先做本地隐私模式，再补 Zoom 和 Meet 的机器人接入。',
];

function nowId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+':\s*Error:\s*/, '');
}

function createCard(type: InsightCard['type'], title: string, sourceText?: string, id = nowId(type)): InsightCard {
  return {
    id,
    type,
    title,
    body: '正在思考…',
    sourceText,
    createdAt: Date.now(),
    status: 'streaming',
  };
}

async function runAgentTask(kind: AgentRequest['kind'], input: string, title: string, imageDataUrl?: string): Promise<void> {
  const state = store.getState().meeting;
  const cardType: InsightCard['type'] = kind === 'ask'
    ? 'answer'
    : kind === 'summary'
      ? 'summary'
      : kind === 'screen'
        ? 'screen-answer'
        : kind;
  if (kind === 'summary' && state.insights.some((card) => card.type === 'summary' && card.status === 'streaming')) return;
  const priorSummary = kind === 'summary'
    ? state.insights.find((card) => card.type === 'summary' && card.status === 'done')?.body
    : undefined;
  if (kind === 'summary') store.dispatch(removeInsightsByType('summary'));
  const card = createCard(cardType, title, input);
  store.dispatch(upsertInsight(card));
  try {
    await window.opencluely.runAgent({
      taskId: card.id,
      kind,
      input,
      transcriptContext: transcriptWindow(state.segments),
      defaultRepo: state.defaultRepo || undefined,
      imageDataUrl,
      priorSummary,
    });
  } catch (error) {
    store.dispatch(patchInsight({ id: card.id, status: 'error', body: errorMessage(error) }));
  }
}

let lastCaptureAt = 0;

async function captureAndAnswer(input: string, beforeStart?: () => void, force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastCaptureAt < 1500) return;
  lastCaptureAt = now;
  beforeStart?.();
  try {
    const capture = await window.opencluely.captureScreen();
    await runAgentTask('screen', input, '屏幕内容解答', capture.dataUrl);
  } catch (error) {
    const card = createCard('screen-answer', '屏幕内容解答', input);
    store.dispatch(upsertInsight(card));
    store.dispatch(patchInsight({ id: card.id, status: 'error', body: errorMessage(error) }));
  }
}

const proactiveCache = new Map<string, number>();

function shouldRunTrigger(type: string, query: string): boolean {
  const key = `${type}:${query.replace(/\s+/g, ' ').slice(0, 120)}`;
  const now = Date.now();
  const previous = proactiveCache.get(key) ?? 0;
  if (now - previous < 5 * 60_000) return false;
  proactiveCache.set(key, now);
  return true;
}

function handleProactive(text: string): void {
  const trigger = detectProactiveTrigger(text);
  if (!trigger || !shouldRunTrigger(trigger.type, trigger.query)) return;

  if (trigger.type === 'action-item') {
    const actions = extractActionItems(text);
    if (!actions.length) return;
    const card = createCard('action-item', '检测到行动项', text);
    card.body = actions.map((item) => `- ${item}`).join('\n');
    card.status = 'done';
    store.dispatch(upsertInsight(card));
    return;
  }

  if (trigger.type === 'screen-answer') {
    const card = createCard('screen-answer', '检测到屏幕解题需求', trigger.query);
    card.body = '会议中提到了屏幕内容。为保护隐私，OpenCluely 不会自动截屏上传；确认后再捕获当前屏幕并解答。';
    card.status = 'done';
    card.data = { pendingCapture: true, query: trigger.query };
    store.dispatch(upsertInsight(card));
    return;
  }

  if (trigger.type === 'github-pr') {
    void runAgentTask('github-pr', trigger.query, 'PR / Feature 状态速查');
    return;
  }

  void runAgentTask('web-search', trigger.query, '会议问题快速检索');
}

function ingestTranscript(text: string, source: TranscriptSegment['source'], turnOrder?: number): void {
  const clean = text.trim();
  if (!clean) return;
  store.dispatch(addSegment({
    id: nowId('segment'),
    text: clean,
    speaker: source === 'demo' ? 'Demo' : '会议',
    startedAt: Date.now(),
    final: true,
    source,
    turnOrder,
  }));
  handleProactive(clean);
}

type AudioRuntime = {
  streams: MediaStream[];
  context: AudioContext;
  sources: MediaStreamAudioSourceNode[];
  processor: ScriptProcessorNode;
};

function releaseAudioRuntime(runtime: AudioRuntime | null): void {
  if (!runtime) return;
  runtime.processor.disconnect();
  runtime.sources.forEach((source) => source.disconnect());
  runtime.streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
  void runtime.context.close();
}

function isPendingCapture(card: InsightCard): boolean {
  return Boolean(card.data && typeof card.data === 'object' && (card.data as { pendingCapture?: boolean }).pendingCapture);
}

export default function App() {
  const dispatch = useDispatch();
  const meeting = useSelector((state: RootState) => state.meeting);
  const [question, setQuestion] = useState('');
  const [demoRunning, setDemoRunning] = useState(false);
  const [view, setView] = useState<'copilot' | 'transcript' | 'summary'>('copilot');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [demoConfirmOpen, setDemoConfirmOpen] = useState(false);
  const audioRef = useRef<AudioRuntime | null>(null);
  const demoTimerRef = useRef<number | null>(null);
  const transcriptListRef = useRef<HTMLDivElement | null>(null);
  const lastSummaryCountRef = useRef(0);

  const stopMic = () => {
    releaseAudioRuntime(audioRef.current);
    audioRef.current = null;
    void window.opencluely.stopTranscription();
    dispatch(setListening(false));
  };

  useEffect(() => {
    void window.opencluely.getStatus().then((status) => dispatch(setStatus(status)));
    void window.opencluely.getSettings().then((settings) => dispatch(setDefaultRepo(settings.defaultRepo)));

    const offTranscript = window.opencluely.onTranscriptionEvent((event) => {
      if (event.type === 'delta') dispatch(appendPartial(event.text ?? ''));
      if (event.type === 'partial') dispatch(setPartial(event.text ?? ''));
      if (event.type === 'final') ingestTranscript(event.text ?? '', 'mic', event.turnOrder);
      if (event.type === 'closed') {
        releaseAudioRuntime(audioRef.current);
        audioRef.current = null;
        dispatch(setListening(false));
      }
      if (event.type === 'error') {
        releaseAudioRuntime(audioRef.current);
        audioRef.current = null;
        void window.opencluely.stopTranscription();
        dispatch(setError(event.error));
        dispatch(setListening(false));
      }
    });

    const offAgent = window.opencluely.onAgentEvent((event) => {
      if (event.type === 'delta' && event.text) dispatch(patchInsight({ id: event.taskId, append: event.text }));
      if (event.type === 'started') dispatch(patchInsight({ id: event.taskId, body: '', status: 'streaming' }));
      if (event.type === 'tool') dispatch(patchInsight({ id: event.taskId, body: `正在调用工具：${event.toolName}\n\n`, status: 'streaming' }));
      if (event.type === 'done') dispatch(patchInsight({ id: event.taskId, body: event.text ?? '', status: 'done' }));
      if (event.type === 'error') dispatch(patchInsight({ id: event.taskId, body: event.error ?? 'Agent 运行失败', status: 'error' }));
    });

    const offCapture = window.opencluely.onCaptureShortcut(() => {
      void captureAndAnswer('请解答当前屏幕上的内容', () => setView('copilot'));
    });

    return () => {
      offTranscript();
      offAgent();
      offCapture();
    };
  }, [dispatch]);

  useEffect(() => {
    if (meeting.segments.length > 0 && meeting.segments.length % 5 === 0 && meeting.segments.length !== lastSummaryCountRef.current) {
      lastSummaryCountRef.current = meeting.segments.length;
      void runAgentTask('summary', '自动生成实时会议纪要', '实时会议纪要');
    }
  }, [meeting.segments.length]);

  useEffect(() => {
    const list = transcriptListRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [meeting.segments.length, meeting.partialText]);

  const startMic = async () => {
    let systemStream: MediaStream | null;
    try {
      dispatch(setError(undefined));
      const transcriptionSession = await window.opencluely.startTranscription();

      try {
        systemStream = await navigator.mediaDevices.getDisplayMedia({
          video: { width: 32, height: 32, frameRate: 1 },
          audio: true,
        });
        systemStream.getVideoTracks().forEach((track) => {
          track.enabled = false;
        });
        const hasLiveAudio = systemStream.getAudioTracks().some((track) => track.readyState === 'live');
        if (!hasLiveAudio) {
          systemStream.getTracks().forEach((track) => track.stop());
          systemStream = null;
        }
      } catch {
        systemStream = null;
      }

      let micStream: MediaStream;
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
          video: false,
        });
      } catch (error) {
        systemStream?.getTracks().forEach((track) => track.stop());
        throw error;
      }

      const streams = [systemStream, micStream].filter(Boolean) as MediaStream[];
      const context = new AudioContext();
      const mix = context.createGain();
      const sources = streams.map((stream) => {
        const source = context.createMediaStreamSource(stream);
        source.connect(mix);
        return source;
      });
      const processor = context.createScriptProcessor(4096, 1, 1);
      const silentOutput = context.createGain();
      silentOutput.gain.value = 0;
      let vadSpeechActive = false;
      let vadSilenceSince = 0;
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        if (transcriptionSession.manualCommitRequired) {
          let squareSum = 0;
          for (let index = 0; index < input.length; index += 1) squareSum += input[index] * input[index];
          const rms = Math.sqrt(squareSum / input.length);
          const now = performance.now();
          if (rms > 0.012) {
            vadSpeechActive = true;
            vadSilenceSince = 0;
          } else if (vadSpeechActive) {
            if (!vadSilenceSince) vadSilenceSince = now;
            if (now - vadSilenceSince > 650) {
              vadSpeechActive = false;
              vadSilenceSince = 0;
              void window.opencluely.commitAudio();
            }
          }
        }
        const downsampled = downsampleFloat32(input, context.sampleRate, 24000);
        const pcm = float32ToPcm16(downsampled);
        void window.opencluely.pushAudio(pcm.buffer.slice(0) as ArrayBuffer);
      };
      mix.connect(processor);
      processor.connect(silentOutput);
      silentOutput.connect(context.destination);
      releaseAudioRuntime(audioRef.current);
      audioRef.current = { streams, context, sources, processor };
      dispatch(setListening(true));
      if (!systemStream) dispatch(setError('未能捕获系统音频，已退回“仅麦克风”。macOS 需要在系统选择器中勾选共享音频，并授予屏幕/系统音频权限。'));
    } catch (error) {
      dispatch(setError(errorMessage(error)));
      stopMic();
    }
  };

  const startDemoPlayback = () => {
    proactiveCache.clear();
    dispatch(clearMeeting());
    lastSummaryCountRef.current = 0;
    setView('transcript');
    setDemoRunning(true);
    let index = 0;
    ingestTranscript(demoLines[index], 'demo');
    index += 1;
    demoTimerRef.current = window.setInterval(() => {
      if (index >= demoLines.length) {
        if (demoTimerRef.current) window.clearInterval(demoTimerRef.current);
        demoTimerRef.current = null;
        setDemoRunning(false);
        return;
      }
      const line = demoLines[index];
      index += 1;
      ingestTranscript(line, 'demo');
    }, 3600);
  };

  const toggleDemo = () => {
    if (demoRunning) {
      if (demoTimerRef.current) window.clearInterval(demoTimerRef.current);
      demoTimerRef.current = null;
      setDemoRunning(false);
      return;
    }

    if (meeting.segments.length > 0 || meeting.insights.length > 0) {
      setDemoConfirmOpen(true);
      return;
    }
    startDemoPlayback();
  };

  const submitQuestion = () => {
    const input = question.trim();
    if (!input) return;
    setQuestion('');
    setView('copilot');
    void runAgentTask('ask', input, '秘书回答');
  };

  const clearCurrentMeeting = () => {
    if (demoTimerRef.current) window.clearInterval(demoTimerRef.current);
    demoTimerRef.current = null;
    setDemoRunning(false);
    lastSummaryCountRef.current = 0;
    proactiveCache.clear();
    dispatch(clearMeeting());
    setView('copilot');
  };

  const copyTranscript = async () => {
    const text = meeting.segments.map((segment) => `[${new Date(segment.startedAt).toLocaleTimeString()}] ${segment.speaker}: ${segment.text}`).join('\n');
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const generateSummary = () => {
    setView('summary');
    void runAgentTask('summary', '生成会议纪要', '实时会议纪要');
  };

  const exportMeeting = () => {
    const lines = [
      `# OpenCluely 会议纪要 · ${new Date().toLocaleString()}`,
      '',
      '## Transcript',
      ...meeting.segments.map((segment) => `- [${new Date(segment.startedAt).toLocaleTimeString()}] ${segment.text}`),
      '',
      '## Insights',
      ...meeting.insights.flatMap((card) => [`### ${card.title}`, card.body, '']),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `opencluely-meeting-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const iconFor = (type: string) => {
    if (type === 'github-pr') return <GitPullRequest size={14} />;
    if (type === 'web-search') return <Search size={14} />;
    if (type === 'action-item' || type === 'summary') return <ListChecks size={14} />;
    if (type === 'screen-answer') return <Camera size={14} />;
    return <Bot size={14} />;
  };

  return (
    <div className="app-shell">
      <div className="hud-window">
        <header className="ask-bar">
          <input
            value={question}
            placeholder="Ask or search anything"
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submitQuestion();
            }}
          />
          <button className="return-button" title="提问" onClick={submitQuestion}><CornerDownLeft size={16} /></button>
        </header>

        {meeting.lastError ? (
          <div className="error-banner">
            <span>{meeting.lastError}</span>
            <button title="关闭错误提示" onClick={() => dispatch(setError(undefined))}><X size={13} /></button>
          </div>
        ) : null}

        <main className="conversation-surface">
          {view === 'copilot' ? (
            <div className="answer-feed hud-scroll">
              {meeting.insights.length === 0 ? (
                <div className="empty-copilot">
                  <div className="empty-icon"><Bot size={22} /></div>
                  <h2>Meeting copilot is listening</h2>
                  <p>运行 Demo 或开始监听。PR 状态、解决方案、行动项和屏幕解题会作为连续回答出现在这里。</p>
                </div>
              ) : null}
              {meeting.insights.map((card) => (
                <article className={`answer-turn ${card.status}`} key={card.id}>
                  {card.sourceText ? <div className="query-bubble">{card.sourceText}</div> : null}
                  <div className="answer-meta">
                    <span className="card-icon">{iconFor(card.type)}</span>
                    <b>{card.title}</b>
                    <span>{card.status === 'streaming' ? 'Thinking…' : card.status === 'error' ? 'Error' : 'Done'}</span>
                  </div>
                  <div className="markdown-body">
                    <Streamdown isAnimating={card.status === 'streaming'}>{card.body}</Streamdown>
                  </div>
                  {isPendingCapture(card) ? (
                    <button className="capture-confirm" onClick={() => {
                      const query = (card.data as { query?: string }).query ?? card.sourceText ?? '请解答当前屏幕上的内容';
                      dispatch(patchInsight({ id: card.id, data: {}, status: 'done', body: '已允许截屏；正在生成新的屏幕解答。' }));
                      void captureAndAnswer(query, () => setView('copilot'), true).finally(() => {
                        dispatch(patchInsight({ id: card.id, body: '已允许截屏；处理结果已生成在下方。' }));
                      });
                    }}>
                      <Camera size={14} /> 允许截屏并解答
                    </button>
                  ) : null}
                </article>
              ))}
            </div>
          ) : null}

          {view === 'transcript' ? (
            <div className="meeting-record">
              <header className="record-header">
                <h1>实时会议 Transcript</h1>
                <div className="record-pills">
                  <span>{new Date().toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
                  <span>{meeting.segments.length} segments</span>
                </div>
              </header>
              <div className="record-subhead">
                <span>TRANSCRIPT</span>
                <button className={copied ? 'copied' : ''} onClick={() => void copyTranscript()}>
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy Transcript'}
                </button>
              </div>
              <div className="transcript-lines hud-scroll" ref={transcriptListRef}>
                {meeting.segments.length === 0 ? <div className="empty-transcript">开始监听或运行 Demo，实时文字会出现在这里。</div> : null}
                {meeting.segments.map((segment) => (
                  <div className="transcript-line" key={segment.id}>
                    <time>{new Date(segment.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                    <b>{segment.speaker}</b>
                    <p>{segment.text}</p>
                  </div>
                ))}
                {meeting.partialText ? (
                  <div className="transcript-line partial">
                    <time>Now</time>
                    <b>Live</b>
                    <p>{meeting.partialText}</p>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {view === 'summary' ? (
            <div className="summary-view hud-scroll">
              {meeting.insights.filter((card) => card.type === 'summary').length === 0 ? (
                <div className="empty-copilot">
                  <div className="empty-icon"><FileText size={22} /></div>
                  <h2>还没有会议纪要</h2>
                  <p>点击下方纪要按钮后，会根据当前 transcript 生成重点、决策、行动项和风险。</p>
                </div>
              ) : null}
              {meeting.insights.filter((card) => card.type === 'summary').map((card) => (
                <article className={`answer-turn summary-turn ${card.status}`} key={card.id}>
                  <div className="answer-meta">
                    <span className="card-icon"><ListChecks size={14} /></span>
                    <b>{card.title}</b>
                    <span>{card.status === 'streaming' ? 'Thinking…' : card.status === 'error' ? 'Error' : 'Done'}</span>
                  </div>
                  <div className="markdown-body large">
                    <Streamdown isAnimating={card.status === 'streaming'}>{card.body}</Streamdown>
                  </div>
                </article>
              ))}
            </div>
          ) : null}
        </main>

        {settingsOpen ? <button className="settings-backdrop" aria-label="关闭设置" onClick={() => setSettingsOpen(false)} /> : null}
        {settingsOpen ? (
          <div className="settings-popover">
            <label>
              默认 GitHub 仓库
              <input
                value={meeting.defaultRepo}
                placeholder="owner/repo"
                onChange={(event) => dispatch(setDefaultRepo(event.target.value))}
                onBlur={() => void window.opencluely.setSettings({ defaultRepo: meeting.defaultRepo })}
              />
            </label>
            <p>用于“那个 feature 的 PR 怎么样了”。MCP 可在 `~/.opencluely/mcp.json` 由用户自行接入。</p>
          </div>
        ) : null}

        {demoConfirmOpen ? (
          <div className="modal-backdrop">
            <div className="confirm-dialog">
              <h2>清空当前会议？</h2>
              <p>运行 Demo 会替换当前 transcript 和 insights。请先导出重要会议内容。</p>
              <div className="confirm-actions">
                <button onClick={() => setDemoConfirmOpen(false)}>取消</button>
                <button className="danger" onClick={() => {
                  setDemoConfirmOpen(false);
                  startDemoPlayback();
                }}>清空并运行 Demo</button>
              </div>
            </div>
          </div>
        ) : null}

        <footer className="control-bar">
          <button className="control-logo" title="OpenCluely"><Bot size={17} /></button>
          <div className="control-center">
            <button title="捕获并解答屏幕内容" onClick={() => void captureAndAnswer('请解答当前屏幕上的内容', () => setView('copilot'))}><Camera size={16} /></button>
            <button title="会议上下文设置" className={settingsOpen ? 'active' : ''} onClick={() => setSettingsOpen((open) => !open)}><Settings size={16} /></button>
            <button title={view === 'transcript' ? '显示 Copilot' : '显示 Transcript'} className={view === 'transcript' ? 'active' : ''} onClick={() => setView(view === 'copilot' ? 'transcript' : 'copilot')}><LayoutGrid size={16} /></button>
            <span className="control-divider" />
            <button title={meeting.listening ? '停止监听' : '开始监听'} className={meeting.listening ? 'recording' : ''} onClick={() => (meeting.listening ? stopMic() : void startMic())}>
              <AudioLines size={17} />
            </button>
          </div>
          <div className="control-right">
            <button className="text-control" title="生成会议纪要" onClick={generateSummary}><FileText size={14} /> 纪要</button>
            <button className="text-control" title="运行 Demo 会议" onClick={toggleDemo}>{demoRunning ? <Square size={13} /> : <Mic size={13} />} Demo</button>
            <button title="导出 Markdown" onClick={exportMeeting}><Download size={15} /></button>
            <button title="清空会议" onClick={clearCurrentMeeting}><Eraser size={15} /></button>
            <button title="隐藏窗口" onClick={() => void window.opencluely.hideWindow()}><X size={15} /></button>
          </div>
        </footer>
      </div>
    </div>
  );
}
