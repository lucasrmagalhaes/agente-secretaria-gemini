import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { Content } from '@google/genai';
import { mcpToTool } from '@google/genai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadConfig, requireGeminiApiKey, type EmailMode } from '../config.js';
import { ReportedChatError, runChat } from '../agent/chat.js';
import { armForcedExit, writeFailure } from '../agent/failure.js';
import { createGeminiClient, generateContentWithRetry } from '../agent/gemini.js';
import { recordModelTurn, textFromContent } from '../agent/messages.js';
import { SYSTEM_PROMPT } from '../agent/prompt.js';
import { withConfirmation, type Confirm } from '../tools/confirm.js';
import { estimateCostUsd, usageFromGemini } from '../observability/cost.js';
import { describeToolArgs } from '../observability/describe.js';
import { describeText, maskEmails } from '../observability/redact.js';
import { telemetryFromEnv, type Span, type Telemetry } from '../observability/telemetry.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function mcpServerLaunch(): { command: string; args: string[] } {
  const fromEnv = process.env.MCP_SERVER_PATH?.trim();
  if (fromEnv) {
    return { command: process.execPath, args: [path.resolve(fromEnv)] };
  }

  const runningFromDist = here.includes(`${path.sep}dist${path.sep}`);
  if (runningFromDist) {
    return { command: process.execPath, args: [path.resolve(here, 'server.js')] };
  }

  return {
    command: process.execPath,
    args: ['--import', 'tsx', path.resolve(here, 'server.ts')],
  };
}

export function childEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function main(): Promise<void> {
  dotenv.config();
  const config = loadConfig();
  const apiKey = requireGeminiApiKey(config);
  const launch = mcpServerLaunch();
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    cwd: process.cwd(),
    env: childEnv(),
    stderr: 'inherit',
  });
  const client = new Client({ name: 'secretaria-client', version: '1.0.0' });
  await client.connect(transport);

  const telemetry = telemetryFromEnv('secretaria-mcp-client');
  let confirm: Confirm = async () => false;
  let turn: Span | undefined;
  confirmToolCalls(client, { emailMode: config.emailMode, confirm: () => confirm, telemetry, turn: () => turn });

  const ai = createGeminiClient(apiKey);
  const contents: Content[] = [];
  console.log('Ferramentas carregadas do servidor MCP local.');

  try {
    await runChat({
      contents,
      respond: async (ui) => {
        confirm = ui.confirm;
        turn = telemetry.startTrace(
          'agent.turn',
          telemetry.enabled
            ? {
                mode: 'mcp',
                model: config.model,
                input: describeText(textFromContent(contents.at(-1)), telemetry.content),
                historyMessages: contents.length,
              }
            : {},
        );
        try {
          const text = await respondOnce();
          turn.end();
          return text;
        } catch (error) {
          turn.end({ error });
          throw error;
        }
      },
    });

    async function respondOnce(): Promise<string> {
      const response = await generateContentWithRetry(ai, {
        model: config.model,
        ...(config.fallbackModel ? { fallbackModel: config.fallbackModel } : {}),
        contents,
        config: {
          systemInstruction: SYSTEM_PROMPT,
          tools: [mcpToTool(client)],
          automaticFunctionCalling: { maximumRemoteCalls: config.maxToolSteps },
        },
      });
      recordModelTurn(contents, {
        history: response.automaticFunctionCallingHistory,
        modelContent: response.candidates?.[0]?.content,
      });
      // Com o function calling automático, o SDK só devolve o usageMetadata da última chamada.
      const usage = usageFromGemini(response.usageMetadata);
      const limitReached = Boolean(response.functionCalls && response.functionCalls.length > 0);
      const text = limitReached
        ? 'Parei porque o limite de chamadas de ferramenta foi atingido. Tente um pedido menor.'
        : textFromContent(response.candidates?.[0]?.content) || 'Não consegui formular uma resposta.';
      if (telemetry.enabled) turn?.setAttributes({
        ...(response.modelVersion ? { modelVersion: response.modelVersion } : {}),
        ...(usage ? { tokens: usage, tokensScope: 'ultima-chamada', costUsd: estimateCostUsd(usage, telemetry.pricing) } : {}),
        limitReached,
        output: describeText(text, telemetry.content),
      });
      return text;
    }
  } catch (error) {
    armForcedExit(1);
    throw error;
  } finally {
    const childPid = transport.pid;
    await client.close().catch(() => undefined);
    stopChild(childPid);
  }
}

/** O mcpToTool chama as ferramentas sozinho, por client.callTool. É ali que a confirmação precisa entrar. */
export function confirmToolCalls(
  client: Pick<Client, 'callTool'>,
  options: { emailMode: EmailMode; confirm: () => Confirm; telemetry?: Telemetry; turn?: () => Span | undefined },
): void {
  const callTool = client.callTool.bind(client);
  const seen = new Map<string, string>();
  client.callTool = async (params, ...rest) => {
    const parent = options.turn?.();
    const span =
      parent && options.telemetry?.enabled
        ? parent.child('tool.execute', {
            tool: params.name,
            args: describeToolArgs((params.arguments ?? {}) as Record<string, unknown>, options.telemetry.content),
          })
        : undefined;
    try {
      const value = await guardedCall(params, rest);
      const refused = (value as { structuredContent?: { error?: unknown } }).structuredContent?.error;
      span?.end(typeof refused === 'string' && refused ? { error: refused } : {});
      return value;
    } catch (error) {
      span?.end({ error: maskEmails(error instanceof Error ? error.message : String(error)) });
      throw error;
    }
  };

  async function guardedCall(
    params: Parameters<Client['callTool']>[0],
    rest: Parameters<Client['callTool']> extends [unknown, ...infer R] ? R : never,
  ): Promise<Awaited<ReturnType<Client['callTool']>>> {
    let result: Awaited<ReturnType<Client['callTool']>> | undefined;
    let accepted = false;
    // O código é entre este programa e o servidor. O que o modelo escrever nesse campo é descartado.
    const { confirmationCode: _ignored, ...args } = (params.arguments ?? {}) as Record<string, unknown>;
    const clean = { ...params, arguments: args };
    const guarded = withConfirmation(
      {
        execute: async () => {
          result = await callTool(clean, ...rest);
          const code = accepted ? confirmationCodeOf(result) : undefined;
          if (code) result = await callTool({ ...clean, arguments: { ...args, confirmationCode: code } }, ...rest);
          return { ok: true, data: result };
        },
      },
      {
        emailMode: options.emailMode,
        confirm: () => async (question) => (accepted = await options.confirm()(question)),
      },
      seen,
    );
    const outcome = await guarded.execute(params.name, args);
    if (result) return result;
    const text = JSON.stringify({ error: outcome.ok ? '' : outcome.error });
    return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) as Record<string, unknown> };
  }
}

function confirmationCodeOf(result: unknown): string | undefined {
  const structured = (result as { structuredContent?: { result?: { confirmationCode?: unknown } } }).structuredContent;
  const code = structured?.result?.confirmationCode;
  return typeof code === 'string' ? code : undefined;
}

function stopChild(pid: number | null): void {
  if (pid === null) return;
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The child already exited.
  }
}

const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((error: unknown) => {
    armForcedExit(1);
    if (!(error instanceof ReportedChatError)) {
      writeFailure(error instanceof Error ? error.message : 'Falha ao consultar o modelo.');
    }
    process.exit(1);
  });
}
