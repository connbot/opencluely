type GithubPrResult = {
  title: string;
  url: string;
  state: string;
  draft?: boolean;
  merged: boolean;
  author?: string;
  updatedAt?: string;
  body?: string;
  repo?: string;
  number?: number;
};

function githubHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'opencluely-meeting-agent',
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

function extractRepo(text: string, defaultRepo?: string): string | undefined {
  const explicit = text.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:#\d+)?\b/);
  return explicit?.[1] ?? defaultRepo;
}

function extractNumber(text: string): number | undefined {
  const match = text.match(/#(\d+)\b/) ?? text.match(/\b(?:pr|pull request|编号|number)\s*(\d+)\b/i);
  return match ? Number(match[1]) : undefined;
}

function formatPr(pr: GithubPrResult): string {
  const state = pr.merged ? '已合并' : pr.draft ? '草稿' : pr.state === 'open' ? '打开中' : '已关闭';
  return [
    `### ${pr.title}`,
    `- 仓库：${pr.repo ?? '未知'}`,
    `- PR：#${pr.number ?? '?'} · ${state}`,
    `- 作者：${pr.author ?? '未知'}`,
    `- 最近更新：${pr.updatedAt ? new Date(pr.updatedAt).toLocaleString() : '未知'}`,
    `- 链接：${pr.url}`,
    pr.body ? `\n${pr.body.slice(0, 700)}` : '',
  ].filter(Boolean).join('\n');
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function lookupGithubPrFromHtml(repo: string, number: number): Promise<string> {
  const url = `https://github.com/${repo}/pull/${number}`;
  const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 opencluely-meeting-agent' } });
  if (!response.ok) throw new Error(`GitHub API/HTML ${response.status}: 无法读取 ${repo}#${number}`);
  const html = await response.text();
  const titleMatch = html.match(/<title>(.*?)<\/title>/s);
  const rawTitle = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]) : `PR #${number}`;
  const title = rawTitle.replace(/ · Pull Request #\d+ · .* · GitHub$/, '');
  const author = rawTitle.match(/ by ([^·]+) · Pull Request/)?.[1]?.trim();
  const state = (html.match(/"state"\s*:\s*"(OPEN|CLOSED|MERGED)"/)?.[1] ?? 'unknown').toLowerCase();
  return formatPr({
    title,
    url,
    state,
    draft: false,
    merged: state === 'merged',
    author,
    updatedAt: undefined,
    body: 'GitHub API 未认证额度已用尽，以上是通过公开页面得到的简要状态。配置 GITHUB_TOKEN 可获取完整更新时间、正文和 CI 状态。',
    repo,
    number,
  });
}

export async function lookupGithubPr(query: string, defaultRepo?: string): Promise<string> {
  const repo = extractRepo(query, defaultRepo);
  const number = extractNumber(query);

  if (repo && number) {
    const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { headers: githubHeaders() });
    if (response.status === 403 || response.status === 429) {
      return lookupGithubPrFromHtml(repo, number);
    }
    if (!response.ok) throw new Error(`GitHub API ${response.status}: 无法读取 ${repo}#${number}`);
    const pr = await response.json();
    return formatPr({
      title: pr.title,
      url: pr.html_url,
      state: pr.state,
      draft: pr.draft,
      merged: Boolean(pr.merged_at),
      author: pr.user?.login,
      updatedAt: pr.updated_at,
      body: pr.body,
      repo,
      number,
    });
  }

  const cleaned = query
    .replace(/(之前|那个|关于|现在|是什么|什么情况|状态|进展|怎么样|please|tell me|about|the)/gi, ' ')
    .replace(/[?？。！!]/g, ' ')
    .trim();
  const terms = cleaned.split(/\s+/).filter((word) => word.length >= 2).slice(0, 5).join(' ');
  if (!repo) {
    return '我已经识别出这是 PR 状态问题，但还不知道要查哪个仓库。请在右侧设置默认 GitHub 仓库（`owner/repo`），或在问题里直接说 `owner/repo#123`。';
  }
  if (!terms) {
    return `我还没有识别出具体 feature 或 PR 编号。会在默认仓库 \`${repo}\` 中查询；请补充更具体的名称。`;
  }

  const q = [terms, `repo:${repo}`, 'type:pr'].filter(Boolean).join(' ');
  const response = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=3`, { headers: githubHeaders() });
  if (response.status === 403 || response.status === 429) {
    return `GitHub 未认证 API 当前被限流，无法按 feature 搜索。两个解决办法：\n- 在环境变量中配置 \`GITHUB_TOKEN\`\n- 或直接在会议/输入里说出 PR 编号，例如 \`${repo}#123\``;
  }
  if (!response.ok) throw new Error(`GitHub search API ${response.status}`);
  const result = await response.json();
  const items = result.items ?? [];
  if (!items.length) {
    return `没有找到相关 PR。搜索条件：\`${q}\`。你可以补充仓库名（例如 \`owner/repo\`）或 PR 编号。`;
  }
  return items.map((item: any) => {
    const repoName = item.repository_url?.split('/repos/')[1] ?? repo;
    return `- [${item.title}](${item.html_url}) · ${repoName} · ${item.state} · 更新于 ${new Date(item.updated_at).toLocaleDateString()}`;
  }).join('\n');
}

type BraveResult = {
  web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
};

export async function searchWeb(query: string): Promise<string> {
  if (process.env.BRAVE_SEARCH_API_KEY) {
    const response = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': process.env.BRAVE_SEARCH_API_KEY },
    });
    if (!response.ok) throw new Error(`Brave Search API ${response.status}`);
    const data = (await response.json()) as BraveResult;
    const rows = data.web?.results?.slice(0, 5) ?? [];
    if (rows.length) {
      return rows.map((row, index) => `${index + 1}. [${row.title ?? row.url}](${row.url})\n   ${row.description ?? ''}`).join('\n');
    }
  }

  const response = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`);
  if (!response.ok) throw new Error(`DuckDuckGo API ${response.status}`);
  const data = await response.json();
  const lines: string[] = [];
  if (data.AbstractText) lines.push(data.AbstractText);
  if (data.AbstractURL) lines.push(`来源：${data.AbstractURL}`);
  const related = (data.RelatedTopics ?? [])
    .flatMap((topic: any) => (topic.Topics ? topic.Topics : [topic]))
    .filter((topic: any) => topic.Text && topic.FirstURL)
    .slice(0, 4);
  for (const topic of related) lines.push(`- [${topic.Text}](${topic.FirstURL})`);
  return lines.length
    ? lines.join('\n')
    : '公开即时搜索没有找到足够结果。配置 `BRAVE_SEARCH_API_KEY` 可获得更稳定的网页搜索。';
}
