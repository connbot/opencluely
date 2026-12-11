# OpenCluely

**Open-source proactive meeting copilot**：实时监听会议、整理 transcript、提炼重点/行动项，并在会议中主动查 PR、搜方案、解答屏幕内容。

OpenCluely 不是 Cluely 的简单复刻，也不是面试作弊工具；目标是把 Cluely 的“隐藏式问答助手”升级成**会议秘书 / proactive agent**。

## 当前 MVP 能力

- **实时会议监听**：Electron 桌面应用，捕获麦克风；在支持的平台通过 Electron/Chromium loopback 同时捕获系统音频。
- **实时 transcript**：通过 OpenAI Realtime transcription websocket 持续转写；默认模型用 server VAD，手动 commit 模型会由客户端静音检测自动切分语音。
- **会议纪要**：自动/手动生成重点、决策、行动项、风险和未决问题。
- **Proactive insights**：从 transcript 中识别会议意图，无需用户显式提问：
  - “之前那个关于 xxx feature 的 PR 现在是什么情况？” → 自动查 GitHub PR 状态。
  - “这个问题应该怎么解决？” → 自动公开搜索并整理方案。
  - “屏幕上这道题怎么解？” → 先出现隐私确认卡，用户点击允许后才截屏并用视觉模型解答。
  - “行动项：……” → 自动提取 owner / deadline 线索。
- **会议内问答**：底部输入框可直接问“刚才提到的方案有什么风险？”。
- **Markdown 导出**：导出 transcript + insights，便于发到 Slack/Notion/Linear。
- **本地降级模式**：没有 LLM key 时仍可使用 Demo、规则摘要、GitHub PR 查询和公开搜索。

## 技术栈

- **Desktop**: Electron + electron-vite
- **UI**: React + Redux Toolkit + Streamdown
- **Agent brain**: [`@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi) / Pi agent
- **LLM abstraction**: `@earendil-works/pi-ai`（当前支持 OpenAI / Anthropic）
- **Realtime transcription**: OpenAI Realtime websocket（PCM16 + server VAD / client VAD commit）
- **Tools**: GitHub REST API、Brave Search API（可选）、DuckDuckGo instant answers（降级）、用户自定义 MCP servers

## Quick start

要求 Node.js 22.19+。

```bash
git clone https://github.com/connbot/opencluely.git
cd opencluely
npm install
cp .env.example .env
# 编辑 .env，至少配置 OPENAI_API_KEY 才能实时转写/完整 agent
npm run dev
```

无 API key 也可以运行：

```bash
npm run dev
# 点击 “Demo 会议”
```

## 配置

见 [.env.example](.env.example)。

最重要的变量：

```bash
OPENAI_API_KEY=sk-...
GITHUB_TOKEN=ghp_...           # 可选但强烈推荐；公开 GitHub API 未认证额度很低
BRAVE_SEARCH_API_KEY=...       # 可选；没有时使用 DuckDuckGo instant answers
```

应用内右侧可设置默认 GitHub 仓库，例如：

```text
owner/repo
```

之后会议里说“那个 feature 的 PR 怎么样了”会优先在这个仓库内查找。若直接说出 `owner/repo#123`，会使用公开页面/API 精确查询。

## 使用方式

1. 点击 **开始监听**。
2. macOS 第一次会请求麦克风、屏幕录制/系统音频权限；系统音频需要在分享选择器中启用音频共享。
3. 会议过程中悬浮助手上方会自动出现 proactive cards。
4. 点击 **屏幕解题** 或按 `Cmd/Ctrl+Shift+S` 解答当前屏幕内容。
5. 点击 **生成纪要** 获取当前会议纪要。
6. 点击 **导出** 下载 Markdown。

快捷键：

| 功能 | 快捷键 |
| --- | --- |
| 显示/隐藏 OpenCluely | `Cmd/Ctrl+Shift+Space` |
| 屏幕解题 | `Cmd/Ctrl+Shift+S` |

## MCP 扩展接入

OpenCluely 内置 GitHub PR 查询和公开搜索工具，也预留了标准 MCP 接入层。MCP 不由项目预配置；用户把需要的服务写到本地配置后，pi agent 会把这些工具一起纳入会议秘书能力。

默认配置路径：

```bash
mkdir -p ~/.opencluely
cp mcp.example.json ~/.opencluely/mcp.json
```

编辑 `~/.opencluely/mcp.json`，把需要的 server 的 `enabled` 改成 `true` 并填入自己的 command/url/env。配置使用常见的 `mcpServers` 格式，支持 stdio 与 Streamable HTTP；`${ENV_VAR}` 会从本机环境变量展开，不需要把密钥写进仓库。也可以用 `OPENCLUELY_MCP_CONFIG=/path/to/mcp.json` 指定其他配置文件。

安全边界：会议语音可能包含提示注入，因此自动会议 agent 只会接入 MCP 工具中显式标记 `annotations.readOnlyHint: true` 的只读工具；写入、删除、执行类等工具会被跳过。后续如果需要写操作，应先加显式人工确认流，而不是让会议内容直接触发。

## 架构

```text
麦克风 + 系统 loopback
        │
        ▼
Renderer audio graph (PCM16 downsample)
        │ IPC
        ▼
Main process ── realtime transcription websocket ── transcript events
        │
        ▼
Redux meeting state ── proactive trigger detector
        │
        ▼
Pi agent core ── tools: GitHub PR / Web search / MCP / screen vision
        │
        ▼
Streaming insight cards + meeting summary/action items
```

关键目录：

```text
src/main/       Electron main process, transcription, pi agent, tools
src/preload/    contextBridge IPC API
src/renderer/   React + Redux meeting UI
src/shared/     trigger detection, audio conversion, shared types
tests/          Vitest unit tests
```

## 为什么不是直接 fork 现有 OpenCluely？

现有 [TechyCSR/OpenCluely](https://github.com/TechyCSR/OpenCluely) 很优秀，但重点是 Windows、隐身 overlay、面试/编程题辅助；本项目重点是跨平台会议秘书：

| 维度 | TechyCSR/OpenCluely | 本项目 |
| --- | --- | --- |
| 核心场景 | 面试/编程题/屏幕问答 | 实时会议 + proactive secretary |
| 技术栈 | Tauri/Rust/Svelte | Electron/React/Redux/Pi agent |
| 音频 | Windows 双声道 + Whisper.cpp | Electron loopback + streaming transcription API |
| 主动性 | 用户触发为主 | transcript 意图驱动，自动调用工具 |
| 会议产物 | chat/code sidebar | transcript、纪要、行动项、Markdown export |

## Roadmap

- [ ] Deepgram / AssemblyAI / Groq Whisper / local whisper.cpp transcription providers
- [ ] 真正的 speaker diarization（谁说了什么）
- [ ] 屏幕内容持续 watcher + OCR/vision 变化检测，而不是只靠口头触发/手动按钮
- [ ] Zoom / Google Meet / Teams bot joining modes
- [ ] Linear/Jira/Notion/Slack action-item sync
- [ ] Meeting memory：同项目多次会议之间的决策和未决问题追踪
- [ ] Local-first mode：Ollama / LM Studio + local STT
- [ ] 打包发布 macOS / Windows / Linux installers

## Ethics / privacy

OpenCluely 用于会议效率和个人生产力。请在录音、转写、截屏前遵守当地法律、公司政策和会议参与者的知情同意要求。不要把别人的隐私、代码或机密信息发送给未经授权的第三方模型/搜索服务。

## License

MIT
