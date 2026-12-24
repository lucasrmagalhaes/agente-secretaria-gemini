import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { ToolOutcome, ToolRegistry } from '../tools/registry.js';
import { describeToolArgs, describeToolOutcome } from '../observability/describe.js';
import { noopTelemetry, type Telemetry } from '../observability/telemetry.js';

function asToolResult(payload: unknown) {
  const structured = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function toPayload(outcome: ToolOutcome) {
  return outcome.ok ? { result: outcome.data } : { error: outcome.error };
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

/** Cada chamada de ferramenta vira um trace "mcp.tool". Os registros vão para o stderr ou arquivo, nunca para o stdout. */
export function createMcpServer(registry: ToolRegistry, telemetry: Telemetry = noopTelemetry): McpServer {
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
        if (!telemetry.enabled) return asToolResult(toPayload(await registry.execute(tool.name, args)));
        const span = telemetry.startTrace('mcp.tool', {
          tool: tool.name,
          args: describeToolArgs((args ?? {}) as Record<string, unknown>, telemetry.content),
        });
        let outcome: ToolOutcome;
        try {
          outcome = await registry.execute(tool.name, args);
        } catch (error) {
          span.end({ error });
          throw error;
        }
        span.setAttributes(describeToolOutcome(outcome, telemetry.content));
        span.end(outcome.ok ? {} : { error: outcome.error });
        return asToolResult(toPayload(outcome));
      },
    );
  }
  return server;
}
