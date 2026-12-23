import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { ToolRegistry } from '../tools/registry.js';

function asToolResult(payload: unknown) {
  const structured = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

/** Dicas para o cliente MCP saber o que só lê e o que pede confirmação. Quem confirma é ele, não o servidor. */
const ANNOTATIONS: Record<string, ToolAnnotations> = {
  getTodayDate: { readOnlyHint: true, openWorldHint: false },
  listEvents: { readOnlyHint: true },
  listEmails: { readOnlyHint: true },
  createEvent: { readOnlyHint: false, destructiveHint: false },
  updateEvent: { readOnlyHint: false, destructiveHint: true },
  deleteEvent: { readOnlyHint: false, destructiveHint: true },
  sendEmail: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

export function createMcpServer(registry: ToolRegistry): McpServer {
  const server = new McpServer({ name: 'secretaria', version: '0.1.0' });
  for (const tool of registry.list()) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        annotations: ANNOTATIONS[tool.name],
      },
      async (args) => {
        const outcome = await registry.execute(tool.name, args);
        const payload = outcome.ok ? { result: outcome.data } : { error: outcome.error };
        return asToolResult(payload);
      },
    );
  }
  return server;
}
