import { Agent, type AgentTool, type AgentEvent } from '@earendil-works/pi-agent-core';
import { createModels, type ImageContent, type Model } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { heuristicSummary } from '../shared/proactive';
import type { AgentEventPayload, AgentRequest } from '../shared/types';
import { McpToolRegistry } from './mcp';
import { lookupGithubPr, searchWeb } from './tools';

const SYSTEM_PROMPT = `You are OpenCluely, a proactive meeting secretary.
Your job is to help during live meetings without derailing the conversation.
- Answer in the same language as the user/transcript, defaulting to concise Chinese when mixed.
- Be concrete, fast, and factual. Separate verified facts from inference.
- For meeting summaries, produce: 重点、决策、行动项（owner/deadline if present）、风险/未决问题.
- For PR status questions, use the GitHub tool and answer in at most 6 bullets.
- For technical/product questions, use web search when current or external facts matter.
- For screen questions, inspect the image and give the answer first, then a short explanation.
- Never invent links, PR numbers, owners, deadlines, or citations.`;

type Emit = (event: AgentEventPayload) => void;

type ModelSetup = {
  models: ReturnType<typeof createModels>;
  model: Model<any>;
  label: string;
};

function selectModel(): ModelSetup | null {
  const models = createModels();
  if (process.env.OPENAI_API_KEY) {
    models.setProvider(openaiProvider());
    const id = process.env.OPENCLUELY_OPENAI_MODEL ?? 'gpt-5-mini';
    const model = models.getModel('openai', id);
    if (model) return { models, model, label: `OpenAI ${id}` };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    models.setProvider(anthropicProvider());
    const id = process.env.OPENCLUELY_ANTHROPIC_MODEL ?? 'claude-sonnet-4-6';
    const model = models.getModel('anthropic', id);
    if (model) return { models, model, label: `Anthropic ${id}` };
  }
  return null;
}

function githubTool(defaultRepo?: string): AgentTool<any> {
  return {
    name: 'lookup_github_pr',
    label: 'Lookup GitHub PR',
    description: 'Look up current status of a GitHub pull request by owner/repo#number, PR number, or feature text',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The user question or PR identifier, e.g. owner/repo#123 or feature name' },
      },
      required: ['query'],
    },
    execute: async (_id, params) => {
      const markdown = await lookupGithubPr(String(params.query), defaultRepo ?? process.env.GITHUB_REPOSITORY);
      return { content: [{ type: 'text', text: markdown }], details: { markdown } };
    },
  };
}

function webSearchTool(): AgentTool<any> {
  return {
    name: 'search_web',
    label: 'Search Web',
    description: 'Search the public web for current technical/product facts and solutions',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
      },
      required: ['query'],
    },
    execute: async (_id, params) => {
      const markdown = await searchWeb(String(params.query));
      return { content: [{ type: 'text', text: markdown }], details: { markdown } };
    },
  };
}

function buildPrompt(request: AgentRequest): string {
  const context = request.transcriptContext.trim() || '(no transcript yet)';
  if (request.kind === 'summary') {
    const prior = request.priorSummary?.trim();
    const carryForward = prior
      ? `\n\n此前会议纪要（请保留仍然有效的早期重点、决策、行动项和风险，并与新增 transcript 合并去重）：\n${prior}\n`
      : '';
    return `请基于以下会议材料做实时会议纪要。保持精炼，明确行动项；不要因为 transcript 截断而丢掉此前纪要中仍然有效的信息。${carryForward}\n\n新增/近期 Transcript:\n${context}`;
  }
  if (request.kind === 'screen') {
    return `会议中需要理解/解答屏幕内容。用户请求：${request.input}\n\n最近会议上下文：\n${context}\n\n请阅读图片中的题目或内容，先给答案，再给简短解释。`;
  }
  if (request.kind === 'github-pr') {
    return `会议中有人问 PR/feature 状态：${request.input}\n\n请调用 GitHub 工具查询，并用会议中可直接口头汇报的形式回答。最近上下文：\n${context}`;
  }
  if (request.kind === 'web-search') {
    return `会议中出现一个需要快速查证/解决的问题：${request.input}\n\n请必要时调用搜索工具，给出可执行方案。最近上下文：\n${context}`;
  }
  return `用户直接向会议秘书提问：${request.input}\n\n最近会议上下文：\n${context}`;
}

function extractAssistantText(message: any): string {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');
}

export class MeetingAgentService {
  readonly modelLabel: string;

  readonly modelAvailable: boolean;

  private readonly setup: ModelSetup | null;

  private readonly mcpTools = new McpToolRegistry();

  constructor() {
    this.setup = selectModel();
    this.modelAvailable = Boolean(this.setup);
    this.modelLabel = this.setup?.label ?? '未配置模型（使用本地规则/工具模式）';
  }

  async run(request: AgentRequest, emit: Emit): Promise<string> {
    emit({ taskId: request.taskId, type: 'started' });

    if (!this.setup) {
      const fallback = await this.runFallback(request);
      emit({ taskId: request.taskId, type: 'delta', text: fallback });
      emit({ taskId: request.taskId, type: 'done', text: fallback });
      return fallback;
    }

    const externalTools = await this.mcpTools.tools();
    const agent = new Agent({
      initialState: {
        systemPrompt: SYSTEM_PROMPT,
        model: this.setup.model,
        tools: [githubTool(request.defaultRepo), webSearchTool(), ...externalTools],
      },
      streamFn: this.setup.models.streamSimple.bind(this.setup.models),
      sessionId: `opencluely-${Date.now()}`,
      identity: { attribution: { name: 'opencluely', url: 'https://github.com/connbot/opencluely' } },
    });

    let finalText = '';
    agent.subscribe((event: AgentEvent) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        emit({ taskId: request.taskId, type: 'delta', text: event.assistantMessageEvent.delta });
      }
      if (event.type === 'tool_execution_start') {
        emit({ taskId: request.taskId, type: 'tool', toolName: event.toolName });
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        finalText = extractAssistantText(event.message) || finalText;
      }
    });

    try {
      const images: ImageContent[] | undefined = request.imageDataUrl
        ? [{ type: 'image', data: request.imageDataUrl.split(',')[1] ?? request.imageDataUrl, mimeType: 'image/png' }]
        : undefined;
      await agent.prompt(buildPrompt(request), images);
      const text = finalText || '我没有得到模型输出。';
      emit({ taskId: request.taskId, type: 'done', text });
      return text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ taskId: request.taskId, type: 'error', error: message });
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.mcpTools.close();
  }

  private async runFallback(request: AgentRequest): Promise<string> {
    if (request.kind === 'github-pr') return lookupGithubPr(request.input, request.defaultRepo);
    if (request.kind === 'web-search') return searchWeb(request.input);
    if (request.kind === 'summary') {
      const source = request.priorSummary ? `${request.priorSummary}\n${request.transcriptContext}` : request.transcriptContext;
      return heuristicSummary(source);
    }
    if (request.kind === 'screen') {
      return '屏幕已捕获，但未配置视觉模型，所以我还不能读题。设置 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY` 后可直接解答屏幕内容。';
    }
    return '当前未配置 LLM API key。我仍可进行本地规则摘要、GitHub PR 查询和公开搜索；配置 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY` 后会启用完整 pi agent。';
  }
}
