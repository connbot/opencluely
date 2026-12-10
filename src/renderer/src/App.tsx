import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Streamdown } from 'streamdown';
import {
  Activity,
  Bot,
  Camera,
  Download,
  Eraser,
  GitPullRequest,
  ListChecks,
  Mic,
  MicOff,
  Play,
  Search,
  Send,
  Settings,
  Square,
} from 'lucide-react';
import type { RootState } from './store';
import { store } from './store';
import {
  addSegment,
  appendPartial,
  clearMeeting,
  patchInsight,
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

function createCard(type: InsightCard['type'], title: string, sourceText?: string): InsightCard {
  return {
    id: nowId(type),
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
    });
  } catch (error) {
    store.dispatch(patchInsight({ id: card.id, status: 'error', body: error instanceof Error ? error.message : String(error) }));
  }
}

async function captureAndAnswer(input: string): Promise<void> {
  try {
    const capture = await window.opencluely.captureScreen();
    await runAgentTask('screen', input, '屏幕内容解答', capture.dataUrl);
  } catch (error) {
    const card = createCard('screen-answer', '屏幕内容解答', input);
    store.dispatch(upsertInsight(card));
    store.dispatch(patchInsight({ id: card.id, status: 'error', body: error instanceof Error ? error.message : String(error) }));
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
    void captureAndAnswer(trigger.query);
    return;
  }

  if (trigger.type === 'github-pr') {
    void runAgentTask('github-pr', trigger.query, 'PR / Feature 状态速查');
    return;
  }

  void runAgentTask('web-search', trigger.query, '会议问题快速检索');
}

function ingestTranscript(text: string, source: TranscriptSegment['source']): void {
  const clean = text.trim();
  if (!clean) return;
  store.dispatch(addSegment({
    id: nowId('segment'),
    text: clean,
    speaker: source === 'demo' ? 'Demo' : '会议',
    startedAt: Date.now(),
    final: true,
    source,
  }));
  handleProactive(clean);
}

type AudioRuntime = {
  streams: MediaStream[];
  context: AudioContext;
  sources: MediaStreamAudioSourceNode[];
  processor: ScriptProcessorNode;
};

export default function App() {
  const dispatch = useDispatch();
  const meeting = useSelector((state: RootState) => state.meeting);
  const [question, setQuestion] = useState('');
  const [demoRunning, setDemoRunning] = useState(false);
  const audioRef = useRef<AudioRuntime | null>(null);
  const demoTimerRef = useRef<number | null>(null);
  const handledRef = useRef(new Set<string>());
  const lastSummaryCountRef = useRef(0);

  useEffect(() => {
    void window.opencluely.getStatus().then((status) => dispatch(setStatus(status)));
    void window.opencluely.getSettings().then((settings) => dispatch(setDefaultRepo(settings.defaultRepo)));

    const offTranscript = window.opencluely.onTranscriptionEvent((event) => {
      if (event.type === 'delta') dispatch(appendPartial(event.text ?? ''));
      if (event.type === 'partial') dispatch(setPartial(event.text ?? ''));
      if (event.type === 'final') ingestTranscript(event.text ?? '', 'mic');
      if (event.type === 'closed') dispatch(setListening(false));
      if (event.type === 'error') {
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
      void captureAndAnswer('请解答当前屏幕上的内容');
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

  const stopMic = () => {
    const runtime = audioRef.current;
    if (runtime) {
      runtime.processor.disconnect();
      runtime.sources.forEach((source) => source.disconnect());
      runtime.streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
      void runtime.context.close();
      audioRef.current = null;
    }
    void window.opencluely.stopTranscription();
    dispatch(setListening(false));
  };

  const startMic = async () => {
    try {
      dispatch(setError(undefined));
      await window.opencluely.startTranscription();

      let systemStream: MediaStream | null = null;
      try {
        systemStream = await navigator.mediaDevices.getDisplayMedia({
          video: { width: 32, height: 32, frameRate: 1 },
          audio: true,
        });
        systemStream.getVideoTracks().forEach((track) => {
          track.enabled = false;
        });
        if (!systemStream.getAudioTracks().length) {
          systemStream.getTracks().forEach((track) => track.stop());
          systemStream = null;
        }
      } catch {
        systemStream = null;
      }

      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false,
      });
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
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const downsampled = downsampleFloat32(input, context.sampleRate, 24000);
        const pcm = float32ToPcm16(downsampled);
        void window.opencluely.pushAudio(pcm.buffer.slice(0) as ArrayBuffer);
      };
      mix.connect(processor);
      processor.connect(silentOutput);
      silentOutput.connect(context.destination);
      audioRef.current = { streams, context, sources, processor };
      dispatch(setListening(true));
      if (!systemStream) dispatch(setError('未能捕获系统音频，已退回“仅麦克风”。macOS 需要在系统选择器中勾选共享音频，并授予屏幕/系统音频权限。'));
    } catch (error) {
      dispatch(setError(error instanceof Error ? error.message : String(error)));
      stopMic();
    }
  };

  const toggleDemo = () => {
    if (demoRunning) {
      if (demoTimerRef.current) window.clearInterval(demoTimerRef.current);
      demoTimerRef.current = null;
      setDemoRunning(false);
      return;
    }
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
      const key = line.slice(0, 48);
      if (!handledRef.current.has(key)) {
        handledRef.current.add(key);
        ingestTranscript(line, 'demo');
      }
    }, 3600);
  };

  const submitQuestion = () => {
    const input = question.trim();
    if (!input) return;
    setQuestion('');
    void runAgentTask('ask', input, '秘书回答');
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
    if (type === 'github-pr') return <GitPullRequest size={16} />;
    if (type === 'web-search') return <Search size={16} />;
    if (type === 'action-item' || type === 'summary') return <ListChecks size={16} />;
    return <Bot size={16} />;
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <div className="brand"><Activity size={20} /> OpenCluely</div>
          <div className="subtitle">Proactive meeting secretary · {meeting.modelLabel}</div>
        </div>
        <div className="toolbar">
          <button className={meeting.listening ? 'danger' : 'primary'} onClick={() => (meeting.listening ? stopMic() : void startMic())}>
            {meeting.listening ? <MicOff size={16} /> : <Mic size={16} />}
            {meeting.listening ? '停止监听' : '开始监听'}
          </button>
          <button onClick={toggleDemo} className={demoRunning ? 'active' : ''}>
            {demoRunning ? <Square size={16} /> : <Play size={16} />}
            {demoRunning ? '停止 Demo' : 'Demo 会议'}
          </button>
          <button onClick={() => void captureAndAnswer('请解答当前屏幕上的内容')}>
            <Camera size={16} /> 屏幕解题
          </button>
          <button onClick={() => void runAgentTask('summary', '生成会议纪要', '实时会议纪要')}>
            <ListChecks size={16} /> 生成纪要
          </button>
          <button onClick={exportMeeting}>
            <Download size={16} /> 导出
          </button>
          <button className="ghost" onClick={() => dispatch(clearMeeting())}>
            <Eraser size={16} /> 清空
          </button>
        </div>
      </header>

      {meeting.lastError ? <div className="error-banner">{meeting.lastError}</div> : null}

      <main className="workspace">
        <section className="transcript-panel">
          <div className="panel-title">
            <Mic size={17} /> 实时 Transcript
            <span>{meeting.segments.length} 条</span>
          </div>
          <div className="transcript-list">
            {meeting.segments.length === 0 ? (
              <div className="empty-state">
                <h3>像秘书一样参加会议</h3>
                <p>开始监听或运行 Demo 会议。OpenCluely 会实时整理 transcript、摘要、行动项，并主动查 PR、搜方案、解屏幕题。</p>
              </div>
            ) : null}
            {meeting.segments.map((segment) => (
              <div className="segment" key={segment.id}>
                <div className="segment-meta">
                  <b>{segment.speaker}</b>
                  <span>{new Date(segment.startedAt).toLocaleTimeString()}</span>
                </div>
                <p>{segment.text}</p>
              </div>
            ))}
            {meeting.partialText ? <div className="segment partial"><p>{meeting.partialText}</p></div> : null}
          </div>
          <div className="ask-row">
            <input
              value={question}
              placeholder="直接问会议秘书，例如：刚才提到的方案有什么风险？"
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submitQuestion();
              }}
            />
            <button className="primary" onClick={submitQuestion}><Send size={16} /> 提问</button>
          </div>
        </section>

        <aside className="insight-panel">
          <div className="settings-card">
            <div className="panel-title"><Settings size={16} /> 会议上下文</div>
            <label>
              默认 GitHub 仓库
              <input
                value={meeting.defaultRepo}
                placeholder="owner/repo，例如 connbot/opencluely"
                onChange={(event) => dispatch(setDefaultRepo(event.target.value))}
                onBlur={() => void window.opencluely.setSettings({ defaultRepo: meeting.defaultRepo })}
              />
            </label>
            <p>设置后，会议里说“那个 feature 的 PR 怎么样了”会自动在这个仓库里查。</p>
          </div>

          <div className="panel-title"><Bot size={17} /> Proactive Insights</div>
          <div className="insight-list">
            {meeting.insights.length === 0 ? <div className="empty-small">暂无非介入式建议。检测到 PR 问题、技术问题或行动项时会自动出现。</div> : null}
            {meeting.insights.map((card) => (
              <article className={`insight-card ${card.status}`} key={card.id}>
                <header>{iconFor(card.type)} <b>{card.title}</b><span>{card.status === 'streaming' ? '进行中' : card.status === 'error' ? '失败' : '完成'}</span></header>
                {card.sourceText ? <div className="source">触发：{card.sourceText}</div> : null}
                <div className="markdown-body">
                  <Streamdown isAnimating={card.status === 'streaming'}>{card.body}</Streamdown>
                </div>
              </article>
            ))}
          </div>
        </aside>
      </main>
    </div>
  );
}
