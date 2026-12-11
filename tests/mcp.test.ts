import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McpToolRegistry } from '../src/main/mcp';

describe('MCP tool registry', () => {
  const originalConfig = process.env.OPENCLUELY_MCP_CONFIG;

  afterEach(() => {
    if (originalConfig === undefined) delete process.env.OPENCLUELY_MCP_CONFIG;
    else process.env.OPENCLUELY_MCP_CONFIG = originalConfig;
  });

  it('loads stdio MCP tools from a user-provided config', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opencluely-mcp-'));
    const configPath = path.join(dir, 'mcp.json');
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        mock: {
          type: 'stdio',
          command: process.execPath,
          args: [path.resolve('tests/fixtures/mock-mcp-server.mjs')],
        },
      },
    }));
    process.env.OPENCLUELY_MCP_CONFIG = configPath;

    const registry = new McpToolRegistry();
    const tools = await registry.tools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('mcp__mock__echo');
    const result = await tools[0].execute('test-call', { text: 'hello' }, new AbortController().signal);
    expect(result.content).toEqual([{ type: 'text', text: 'echo:hello' }]);
    await registry.close();
    await rm(dir, { recursive: true, force: true });
  }, 10_000);
});
