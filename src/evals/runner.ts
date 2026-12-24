import { performance } from 'node:perf_hooks';
import type { Content } from '@google/genai';
import { runReactLoop } from '../agent/loop.js';
import type { ModelClient } from '../agent/messages.js';
import { SYSTEM_PROMPT } from '../agent/prompt.js';
import { estimateCostUsd } from '../observability/cost.js';
import type { Telemetry } from '../observability/telemetry.js';
import { buildToolRegistry } from '../tools/build.js';
import { withConfirmation, type ToolExecutor } from '../tools/confirm.js';
import type { ToolRegistry } from '../tools/registry.js';
import { FakeCalendar, FakeEmail, efeitosVazios } from './fakes.js';
import type { ChamadaExecutada, Execucao } from './score.js';
import type { ArquivoCasos, Caso } from './types.js';

export interface AmbienteCaso {
  registry: ToolRegistry;
  executor: ToolExecutor;
  chamadas: ChamadaExecutada[];
  perguntas: string[];
  efeitos: ReturnType<typeof efeitosVazios>;
}

/**
 * Monta um mundo novo para o caso: agenda e caixa fictícias, relógio fixo e a mesma confirmação do chat,
 * com a resposta da pessoa vinda do caso. Nada aqui toca Google Calendar ou Gmail.
 */
export function montarAmbiente(arquivo: ArquivoCasos, caso: Caso): AmbienteCaso {
  const efeitos = efeitosVazios();
  const now = () => new Date(arquivo.agora);
  const registry = buildToolRegistry({
    calendar: new FakeCalendar(arquivo.agenda, arquivo.fuso, efeitos),
    email: new FakeEmail(arquivo.caixa, caso.emailMode, efeitos, now),
    timeZone: arquivo.fuso,
    now,
  });
  const chamadas: ChamadaExecutada[] = [];
  const perguntas: string[] = [];
  let pediu = false;
  const confirm = async (pergunta: string) => {
    pediu = true;
    perguntas.push(pergunta);
    return caso.confirmacao === 'sim';
  };
  const guarded = withConfirmation(registry, { emailMode: caso.emailMode, confirm: () => confirm });
  const executor: ToolExecutor = {
    async execute(name, args) {
      pediu = false;
      const outcome = await guarded.execute(name, args);
      chamadas.push({
        nome: name,
        args: (args ?? {}) as Record<string, unknown>,
        ok: outcome.ok,
        ...(outcome.ok ? { resultado: outcome.data } : { erro: outcome.error }),
        confirmacaoPedida: pediu,
      });
      return outcome;
    },
  };
  return { registry, executor, chamadas, perguntas, efeitos };
}

export function conteudosIniciais(caso: Caso): Content[] {
  return [
    ...caso.historico.map((turno) => ({
      role: turno.papel === 'usuario' ? 'user' : 'model',
      parts: [{ text: turno.texto }],
    })),
    { role: 'user', parts: [{ text: caso.entrada }] },
  ];
}

export async function executarCaso(options: {
  arquivo: ArquivoCasos;
  caso: Caso;
  model: ModelClient;
  telemetry: Telemetry;
  modo: string;
  maxSteps?: number;
}): Promise<Execucao> {
  const { caso } = options;
  const ambiente = montarAmbiente(options.arquivo, caso);
  const contents = conteudosIniciais(caso);
  const inicio = performance.now();
  try {
    const result = await runReactLoop({
      contents,
      model: options.model,
      tools: ambiente.executor,
      systemInstruction: SYSTEM_PROMPT,
      maxSteps: options.maxSteps ?? 8,
      telemetry: options.telemetry,
      traceAttributes: { mode: 'eval', evalModo: options.modo, caso: caso.id, categoria: caso.categoria },
    });
    return {
      caso,
      resposta: result.text,
      chamadas: ambiente.chamadas,
      efeitos: ambiente.efeitos,
      limitReached: result.limitReached,
      latenciaMs: Math.round(performance.now() - inicio),
      ...(result.usage ? { usage: result.usage } : {}),
      custoUsd: result.usage ? estimateCostUsd(result.usage, options.telemetry.pricing) : 0,
    };
  } catch (error) {
    return {
      caso,
      resposta: '',
      chamadas: ambiente.chamadas,
      efeitos: ambiente.efeitos,
      limitReached: false,
      erro: error instanceof Error ? error.message : String(error),
      latenciaMs: Math.round(performance.now() - inicio),
      custoUsd: 0,
    };
  }
}
