import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  normalizeMcpInputSchema,
  toLlmContent,
  validateMcpServerConfig,
} from '@earendil-works/pi-mcp';

type McpConfigFile = {
  mcpServers?: Record<string, unknown>;
};

function interpolateEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? '';
      return process.env[name] ?? '';
    });
  }
  if (Array.isArray(value)) return value.map(interpolateEnv);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, interpolateEnv(item)]));
  }
  return value;
}

function configPath(): string {
  return process.env.OPENCLUELY_MCP_CONFIG ?? path.join(os.homedir(), '.opencluely', 'mcp.json');
}

async function readConfig(): Promise<McpConfigFile | null> {
  try {
    return JSON.parse(await readFile(configPath(), 'utf8')) as McpConfigFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[opencluely] MCP config could not be parsed:', error instanceof Error ? error.message : error);
    }
    return null;
  }
}

export class McpToolRegistry {
  private toolsPromise?: Promise<AgentTool<any>[]>;

  private clients: McpClient[] = [];

  tools(): Promise<AgentTool<any>[]> {
    this.toolsPromise ??= this.loadTools();
    return this.toolsPromise;
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.clients.map((client) => client.close()));
  }

  private async loadTools(): Promise<AgentTool<any>[]> {
    const config = await readConfig();
    const servers = config?.mcpServers ?? {};
    const tools: AgentTool<any>[] = [];
    const taken = new Set<string>();

    await Promise.all(Object.entries(servers).map(async ([serverName, rawEntry]) => {
      const entry = interpolateEnv(rawEntry);
      const validated = validateMcpServerConfig(serverName, entry);
      if (validated.kind === 'invalid') {
        console.warn(`[opencluely] MCP server ${serverName} skipped: ${validated.error}`);
        return;
      }
      if (validated.config.enabled === false) return;

      const client = new McpClient({
        name: 'opencluely',
        version: '0.1.0',
        protocol: validated.config.protocol ?? 'auto',
        requestTimeoutMs: (validated.config.timeout ?? 20) * 1000,
      });

      try {
        if (validated.kind === 'stdio') {
          await client.connect(new StdioTransport({
            command: validated.config.command,
            args: validated.config.args ?? [],
            cwd: validated.config.cwd,
            env: validated.config.env,
            inheritEnv: true,
          }));
        } else {
          await client.connect(new StreamableHttpTransport({
            url: validated.config.url,
            headers: validated.config.headers,
          }));
        }

        const serverTools = await client.listTools();
        let added = 0;
        for (const tool of serverTools) {
          if (!isMcpInputSchemaDeclarable(tool.inputSchema)) continue;
          if (tool.annotations?.readOnlyHint !== true) {
            console.warn(`[opencluely] MCP tool ${serverName}/${tool.name} skipped: automatic meeting agents only expose tools explicitly marked readOnlyHint`);
            continue;
          }
          const baseName = createMcpToolName(serverName, tool.name, (name) => taken.has(name));
          taken.add(baseName);
          tools.push({
            name: baseName,
            label: tool.title ?? tool.name,
            description: `[${serverName}] ${tool.description ?? tool.name}`,
            parameters: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>),
            execute: async (_toolCallId, params, signal) => {
              const result = await client.callTool(tool.name, params as Record<string, unknown>, { signal });
              return {
                content: toLlmContent(result) as any,
                details: { server: serverName, tool: tool.name },
                isError: result.isError === true,
              };
            },
          });
          added += 1;
        }
        if (added > 0) this.clients.push(client);
        else await client.close();
      } catch (error) {
        console.warn(`[opencluely] MCP server ${serverName} unavailable:`, error instanceof Error ? error.message : error);
        await client.close().catch(() => undefined);
      }
    }));

    return tools;
  }
}
