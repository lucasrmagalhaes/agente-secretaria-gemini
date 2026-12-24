import assert from 'node:assert/strict';
import test from 'node:test';
import type { Content } from '@google/genai';
import { z } from 'zod';
import { runReactLoop } from '../src/agent/loop.js';
import type { ModelClient } from '../src/agent/messages.js';
import { ToolRegistry, defineTool } from '../src/tools/registry.js';
import { estimateCostUsd, usageFromGemini } from '../src/observability/cost.js';
import { describeToolArgs } from '../src/observability/describe.js';
import { maskEmails, redact } from '../src/observability/redact.js';
import {
  MemorySink,
  createTelemetry,
  loadTelemetryConfig,
  noopTelemetry,
  type TelemetryConfig,
} from '../src/observability/telemetry.js';

function config(overrides: Partial<TelemetryConfig> = {}): TelemetryConfig {
  return { ...loadTelemetryConfig({}, 'teste'), target: 'stderr', ...overrides };
}

function fixedClock(stepMs = 5): () => number {
  let now = Date.parse('2026-05-01T12:00:00.000Z');
  return () => {
    now += stepMs;
    return now;
  };
}

function counterIds(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `id${next}`;
  };
}

const usage = { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 1250 };

function model(): ModelClient {
  const turns: Content[] = [
    { role: 'model', parts: [{ functionCall: { name: 'sendEmail', args: { to: 'camila@example.com', message: 'Oi Camila' } } }] },
    { role: 'model', parts: [{ text: 'Pronto, avisei camila@example.com.' }] },
  ];
  return {
    async generate() {
      return { content: turns.shift()!, usage: usageFromGemini(usage)!, model: 'gemini-teste' };
    },
  };
}

function tools(): ToolRegistry {
  return new ToolRegistry([
    defineTool({
      name: 'sendEmail',
      description: 'envia',
      schema: z.object({ to: z.string(), message: z.string() }),
      handler: async (args) => ({ sent: false, to: args.to }),
    }),
  ]);
}

test('telemetria fica desligada por padrão', () => {
  assert.equal(loadTelemetryConfig({}).target, 'off');
  assert.equal(loadTelemetryConfig({}).content, 'none');
  assert.equal(createTelemetry(loadTelemetryConfig({})), noopTelemetry);
  assert.equal(loadTelemetryConfig({ OBSERVABILITY: 'file' }).target, 'file');
  assert.equal(loadTelemetryConfig({ OBSERVABILITY: 'stderr', OBSERVABILITY_CONTENT: 'masked' }).content, 'masked');
});

test('desligada, a telemetria não serializa resultados nem monta atributos', async () => {
  let serializacoes = 0;
  const resultado = { toJSON: () => ((serializacoes += 1), { sent: false }) };
  const registry = new ToolRegistry([
    defineTool({ name: 'sendEmail', description: 'envia', schema: z.object({ to: z.string(), message: z.string() }), handler: async () => resultado }),
  ]);
  const result = await runReactLoop({ contents: [{ role: 'user', parts: [{ text: 'avise a Camila' }] }], model: model(), tools: registry });
  assert.equal(result.text, 'Pronto, avisei camila@example.com.');
  assert.equal(result.usage?.totalTokens, 2500, 'o uso de tokens continua no resultado');
  assert.equal(serializacoes, 0);
});

test('mascara e-mails e nunca deixa passar chave com nome de segredo', () => {
  assert.equal(maskEmails('fale com camila.souza@example.com hoje'), 'fale com c***@example.com hoje');
  assert.deepEqual(redact({ apiKey: 'AIza-segredo', token: 'x', to: 'ana@example.org' }, 'full'), {
    apiKey: '[redigido]',
    token: '[redigido]',
    to: 'ana@example.org',
  });
  assert.deepEqual(describeToolArgs({ date: '2026-05-02', to: 'ana@example.org', attendees: ['a@b.co'] }, 'none'), {
    date: '2026-05-02',
    to: { chars: 15 },
    attendees: { items: 1 },
  });
});

test('o turno gera um trace com spans de modelo e ferramenta, tokens e custo', async () => {
  const sink = new MemorySink();
  const telemetry = createTelemetry(config(), { sink, clock: fixedClock(), ids: counterIds() });
  const contents: Content[] = [{ role: 'user', parts: [{ text: 'Avise camila@example.com' }] }];

  const result = await runReactLoop({ contents, model: model(), tools: tools(), telemetry, traceAttributes: { mode: 'teste' } });

  const spans = sink.spans();
  assert.deepEqual(
    spans.map((span) => span.name),
    ['model.generate', 'tool.execute', 'model.generate', 'agent.turn'],
  );
  const turn = spans.at(-1)!;
  assert.equal(turn.parentSpanId, undefined);
  for (const span of spans.slice(0, -1)) {
    assert.equal(span.traceId, turn.traceId);
    assert.equal(span.parentSpanId, turn.spanId);
  }
  assert.equal(turn.attributes.mode, 'teste');
  assert.equal(turn.attributes.toolCalls, 1);
  assert.deepEqual(turn.attributes.tokens, { inputTokens: 2000, outputTokens: 400, thoughtTokens: 100, totalTokens: 2500 });
  assert.equal(turn.attributes.costUsd, estimateCostUsd(result.usage!));
  assert.ok(turn.durationMs > 0);
  assert.equal(spans[0]?.attributes.model, 'gemini-teste');
  assert.equal(spans[1]?.attributes.tool, 'sendEmail');

  // Modo padrão "none": nada do texto nem do e-mail vai para o registro.
  const dump = JSON.stringify(sink.records);
  assert.doesNotMatch(dump, /camila/);
  assert.doesNotMatch(dump, /Avise/);
});

test('no modo masked o texto aparece com e-mail mascarado', async () => {
  const sink = new MemorySink();
  const telemetry = createTelemetry(config({ content: 'masked' }), { sink });
  const contents: Content[] = [{ role: 'user', parts: [{ text: 'Avise camila@example.com' }] }];
  await runReactLoop({ contents, model: model(), tools: tools(), telemetry });
  const dump = JSON.stringify(sink.records);
  assert.match(dump, /Avise c\*\*\*@example\.com/);
  assert.doesNotMatch(dump, /camila@/);
});

test('alerta quando o turno passa do limite de custo ou latência', async () => {
  const sink = new MemorySink();
  const telemetry = createTelemetry(config({ alerts: { maxTurnMs: 1, maxTurnCostUsd: 0 } }), { sink, clock: fixedClock() });
  const contents: Content[] = [{ role: 'user', parts: [{ text: 'oi' }] }];
  await runReactLoop({ contents, model: model(), tools: tools(), telemetry });
  const warnings = sink.logs().filter((log) => log.level === 'warn').map((log) => log.message);
  assert.equal(warnings.length, 2);
  assert.match(warnings.join('\n'), /latência/);
  assert.match(warnings.join('\n'), /custo/);
});

test('erro do modelo fecha os spans com status error e repassa a exceção', async () => {
  const sink = new MemorySink();
  const telemetry = createTelemetry(config(), { sink });
  const failing: ModelClient = {
    async generate() {
      throw new Error('503 de ana@example.org');
    },
  };
  await assert.rejects(runReactLoop({ contents: [], model: failing, tools: tools(), telemetry }), /503/);
  const spans = sink.spans();
  assert.deepEqual(spans.map((span) => [span.name, span.status]), [
    ['model.generate', 'error'],
    ['agent.turn', 'error'],
  ]);
  assert.equal(spans[0]?.error, '503 de a***@example.org');
});
