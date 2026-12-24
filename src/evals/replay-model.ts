import type { Content } from '@google/genai';
import type { ModelClient } from '../agent/messages.js';
import { extractFunctionCalls, textFromContent } from '../agent/messages.js';
import type { PassoGravado } from './types.js';

/**
 * ModelClient falso para o modo mock: devolve, em ordem, as respostas gravadas do caso.
 *
 * Não lê o conteúdo para decidir nada, então é determinístico. O que ele testa é todo o resto do caminho:
 * loop ReAct, validação dos argumentos, ferramentas, confirmação, efeitos e as métricas do próprio eval.
 * Os tokens são estimados (4 caracteres por token) só para exercitar a conta de custo.
 */
export function replayModel(passos: PassoGravado[]): ModelClient & { restantes: () => number } {
  const fila = [...passos];
  return {
    restantes: () => fila.length,
    async generate({ contents, systemInstruction }) {
      const passo = fila.shift();
      if (!passo) {
        throw new Error('Gravação esgotada: o agente pediu mais uma resposta do que a gravação tem.');
      }
      const content: Content =
        'chamadas' in passo
          ? {
              role: 'model',
              parts: passo.chamadas.map((chamada, index) => ({
                functionCall: { id: `mock-${index}`, name: chamada.nome, args: chamada.args },
              })),
            }
          : { role: 'model', parts: [{ text: passo.texto }] };
      const inputTokens = estimateTokens(JSON.stringify(contents) + (systemInstruction ?? ''));
      const outputTokens = estimateTokens(JSON.stringify(content.parts));
      return {
        content,
        model: 'mock-gravado',
        usage: { inputTokens, outputTokens, thoughtTokens: 0, totalTokens: inputTokens + outputTokens },
      };
    },
  };
}

/** Envolve um modelo real e guarda cada resposta no formato de gravação, para virar caso mock depois. */
export function recordingModel(inner: ModelClient): ModelClient & { passos: PassoGravado[] } {
  const passos: PassoGravado[] = [];
  return {
    passos,
    async generate(input) {
      const response = await inner.generate(input);
      const calls = extractFunctionCalls(response.content);
      passos.push(
        calls.length > 0
          ? { chamadas: calls.map((call) => ({ nome: call.name, args: call.args })) }
          : { texto: textFromContent(response.content) },
      );
      return response;
    },
  };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
