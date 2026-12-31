import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { NOT_CONFIRMED, rememberEvents } from '../tools/confirm.js';
import type { ToolDefinition, ToolOutcome, ToolRegistry } from '../tools/registry.js';
import { describeToolArgs, describeToolOutcome } from '../observability/describe.js';
import { noopTelemetry, type Telemetry } from '../observability/telemetry.js';
import type { ServerConfirmation } from './confirmation.js';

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

/** Dicas para o cliente MCP saber o que só lê e o que altera. A confirmação não depende delas: quem exige é o servidor. */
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
export function createMcpServer(
  registry: ToolRegistry,
  confirmation: ServerConfirmation,
  telemetry: Telemetry = noopTelemetry,
): McpServer {
  const server = new McpServer({ name: 'secretaria', version: '0.1.0' });
  for (const tool of registry.list()) {
    const guarded = confirmation.question(tool.name, {}) !== null;
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: guarded ? withCode(tool.schema) : tool.schema,
        annotations: ANNOTATIONS[tool.name],
      },
      async (args, extra) => {
        if (!telemetry.enabled) return asToolResult(toPayload(await execute(tool.name, args, extra.signal)));
        const span = telemetry.startTrace('mcp.tool', {
          tool: tool.name,
          args: describeToolArgs((args ?? {}) as Record<string, unknown>, telemetry.content),
        });
        let outcome: ToolOutcome;
        try {
          outcome = await execute(tool.name, args, extra.signal);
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

  async function execute(name: string, input: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const { confirmationCode, ...args } = (input ?? {}) as Record<string, unknown>;
    const question = confirmation.question(name, args);
    if (question !== null) {
      const stop = await confirm(name, args, question, confirmationCode, signal);
      if (stop) return stop;
    }
    const outcome = await registry.execute(name, args);
    if (outcome.ok) rememberEvents(outcome.data, confirmation.events);
    else if (outcome.internal) console.error(`${name} falhou: ${outcome.internal}`);
    return outcome;
  }

  /** null libera a execução. Se o cliente sabe perguntar à pessoa (elicitation), ela responde direto; senão, vale o código. */
  async function confirm(
    name: string,
    args: Record<string, unknown>,
    question: string,
    code: unknown,
    signal: AbortSignal,
  ): Promise<ToolOutcome | null> {
    if (server.server.getClientCapabilities()?.elicitation?.form) {
      return (await askPerson(server, question, signal)) ? null : { ok: false, error: NOT_CONFIRMED };
    }
    const sent = typeof code === 'string' && code.trim() !== '';
    if (sent && confirmation.redeem(code, name, args, question)) return null;
    return { ok: true, data: confirmation.request(name, args, question, sent) };
  }
}

const ASK_TIMEOUT_MS = 5 * 60_000;

async function askPerson(server: McpServer, question: string, signal: AbortSignal): Promise<boolean> {
  try {
    const answer = await server.server.elicitInput(
      {
        message: question,
        requestedSchema: {
          type: 'object',
          properties: { confirmar: { type: 'boolean', title: 'Confirmar', description: 'Marque para executar.' } },
          required: ['confirmar'],
        },
      },
      { signal, timeout: ASK_TIMEOUT_MS },
    );
    // Se o cliente já desistiu da chamada, um "sim" atrasado não pode virar ação.
    return !signal.aborted && answer.action === 'accept' && answer.content?.confirmar === true;
  } catch {
    return false;
  }
}

function withCode(schema: ToolDefinition['schema']) {
  if (!(schema instanceof z.ZodObject)) throw new Error('Ferramenta que altera dados precisa de um esquema de objeto.');
  return schema.extend({
    confirmationCode: z
      .string()
      .max(40)
      .optional()
      .describe(
        'Código devolvido pela primeira chamada. Não envie na primeira. Envie só depois que a pessoa aprovar o preview, com os outros argumentos iguais.',
      ),
  });
}
