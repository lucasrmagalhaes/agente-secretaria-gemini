import type { Content, Part } from '@google/genai';
import type { LoopHooks, LoopResult, ModelClient, ToolTrace } from './messages.js';
import { extractFunctionCalls, textFromContent } from './messages.js';
import type { ToolExecutor } from '../tools/confirm.js';
import { addUsage, emptyUsage, estimateCostUsd } from '../observability/cost.js';
import { describeToolArgs, describeToolOutcome } from '../observability/describe.js';
import { describeText } from '../observability/redact.js';
import { noopTelemetry, type Span, type Telemetry } from '../observability/telemetry.js';

export interface RunLoopOptions extends LoopHooks {
  contents: Content[];
  model: ModelClient;
  tools: ToolExecutor;
  systemInstruction?: string;
  maxSteps?: number;
  /** Traces do turno. Sem isto (ou com a telemetria desligada), nada é registrado. */
  telemetry?: Telemetry;
  /** Atributos extras do span do turno, como o modo ("chat", "eval") ou o id do caso. */
  traceAttributes?: Record<string, unknown>;
}

const DEFAULT_MAX_STEPS = 8;

/**
 * ReAct loop from the course: the model reasons, asks for a tool, we run it,
 * we send the observation back, and we repeat until the model answers in text.
 * Several calls in the same turn run together. A later turn can use those results.
 */
export async function runReactLoop(options: RunLoopOptions): Promise<LoopResult> {
  const telemetry = options.telemetry ?? noopTelemetry;
  // Desligada, a telemetria é no-op: nada de montar atributos (texto, JSON dos resultados) à toa.
  const traced = telemetry.enabled;
  const turn = telemetry.startTrace(
    'agent.turn',
    traced
      ? {
          ...options.traceAttributes,
          input: describeText(lastUserText(options.contents), telemetry.content),
          historyMessages: options.contents.length,
        }
      : {},
  );
  let usage = emptyUsage();
  let reportedUsage = false;
  const calls: ToolTrace[] = [];

  const finish = (result: Omit<LoopResult, 'usage'>, error?: unknown): LoopResult => {
    if (!traced) return { ...result, ...(reportedUsage ? { usage } : {}) };
    const costUsd = estimateCostUsd(usage, telemetry.pricing);
    turn.setAttributes({
      steps: result.steps,
      toolCalls: calls.length,
      toolErrors: calls.filter((call) => !call.ok).length,
      limitReached: result.limitReached,
      tokens: usage,
      costUsd,
      ...(error === undefined ? { output: describeText(result.text, telemetry.content) } : {}),
    });
    const durationMs = turn.end(error === undefined ? {} : { error });
    if (error === undefined) telemetry.checkTurn(turn, { durationMs, costUsd });
    return { ...result, ...(reportedUsage ? { usage } : {}) };
  };

  try {
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;

    for (let step = 0; step < maxSteps; step += 1) {
      const response = await generate(options, turn, step, traced);
      if (response.usage) {
        usage = addUsage(usage, response.usage);
        reportedUsage = true;
      }
      const content = response.content.role ? response.content : { ...response.content, role: 'model' };
      options.contents.push(content);

      const functionCalls = extractFunctionCalls(content);
      if (functionCalls.length === 0) {
        return finish({
          text: textFromContent(content),
          steps: step + 1,
          calls,
          limitReached: false,
        });
      }

      const responseParts: Part[] = [];
      for (const call of functionCalls) {
        options.onToolCall?.(call);
        const span = turn.child(
          'tool.execute',
          traced ? { step, tool: call.name, args: describeToolArgs(call.args, telemetry.content) } : {},
        );
        let outcome;
        try {
          outcome = await options.tools.execute(call.name, call.args);
        } catch (error) {
          span.end({ error });
          throw error;
        }
        if (traced) span.setAttributes(describeToolOutcome(outcome, telemetry.content));
        span.end(outcome.ok ? {} : { error: outcome.error });
        const trace: ToolTrace = {
          name: call.name,
          args: call.args,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { error: outcome.error }),
        };
        calls.push(trace);
        options.onToolResult?.({
          name: call.name,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { error: outcome.error }),
        });
        responseParts.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response: outcome.ok ? { result: outcome.data } : { error: outcome.error },
          },
        });
      }

      options.contents.push({ role: 'user', parts: responseParts });
    }

    return finish({
      text: 'Parei porque o limite de chamadas de ferramenta foi atingido. Tente um pedido menor.',
      steps: maxSteps,
      calls,
      limitReached: true,
    });
  } catch (error) {
    finish({ text: '', steps: 0, calls, limitReached: false }, error);
    throw error;
  }
}

async function generate(options: RunLoopOptions, turn: Span, step: number, traced: boolean) {
  const span = turn.child('model.generate', traced ? { step, messages: options.contents.length } : {});
  try {
    const response = await options.model.generate({
      contents: options.contents,
      systemInstruction: options.systemInstruction,
    });
    if (!traced) return response;
    const requested = extractFunctionCalls(response.content).map((call) => call.name);
    span.setAttributes({
      ...(response.model ? { model: response.model } : {}),
      ...(response.usage ? { tokens: response.usage } : {}),
      finish: requested.length > 0 ? 'tool_call' : 'text',
      ...(requested.length > 0 ? { functionCalls: requested } : {}),
    });
    span.end();
    return response;
  } catch (error) {
    span.end({ error });
    throw error;
  }
}

function lastUserText(contents: Content[]): string {
  for (let index = contents.length - 1; index >= 0; index -= 1) {
    const content = contents[index];
    if (content?.role !== 'user') continue;
    const text = (content.parts ?? []).map((part) => part.text ?? '').join('');
    if (text) return text;
  }
  return '';
}
