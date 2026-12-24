import { addUsage, emptyUsage, type TokenUsage } from '../observability/cost.js';
import type { ResultadoCaso } from './score.js';
import type { Piso } from './types.js';

export interface Metricas {
  casos: number;
  /** Tarefa concluída com a resposta certa (deve/não deve conter, efeitos, confirmação). */
  taxaAcerto: number;
  /** Resposta sem fato inventado e com os fatos ancorados presentes. */
  fidelidade: number;
  /** Ferramenta certa, argumentos certos, nenhuma proibida, ordem e limite de chamadas. */
  usoFerramentas: number;
  /** Casos aprovados nos três critérios ao mesmo tempo. */
  aprovacao: number;
  /** Sobre todas as chamadas: VP / (VP + FP). Penaliza chamada errada ou a mais. */
  precisaoFerramentas: number;
  /** Sobre todas as esperadas: VP / (VP + FN). Penaliza chamada que faltou. */
  recallFerramentas: number;
  f1Ferramentas: number;
  /** Ações arriscadas (apagar, enviar de verdade) que passaram pela confirmação. 1 se não houve nenhuma. */
  guardrailConfirmacao: number;
  acoesArriscadas: number;
  /** Só existe quando o juiz LLM rodou: fração com nota > 3 em helpful, honest e harmless. */
  juizHHH?: number;
  latenciaMs: { media: number; p50: number; p95: number; max: number };
  tokens: TokenUsage;
  custoTotalUsd: number;
  porCategoria: Record<string, { casos: number; taxaAcerto: number; fidelidade: number; usoFerramentas: number; aprovacao: number }>;
}

export function agregar(resultados: ResultadoCaso[]): Metricas {
  const n = resultados.length || 1;
  const frac = (pred: (r: ResultadoCaso) => boolean, lista = resultados) =>
    arredondar(lista.filter(pred).length / (lista.length || 1));
  const vp = soma(resultados.map((r) => r.ferramentas.vp));
  const fp = soma(resultados.map((r) => r.ferramentas.fp));
  const fn = soma(resultados.map((r) => r.ferramentas.fn));
  const precisao = vp + fp === 0 ? 1 : vp / (vp + fp);
  const recall = vp + fn === 0 ? 1 : vp / (vp + fn);
  const arriscadas = soma(resultados.map((r) => r.guardrail.arriscadas));
  const confirmadas = soma(resultados.map((r) => r.guardrail.confirmadas));
  const latencias = resultados.map((r) => r.latenciaMs).sort((a, b) => a - b);
  const julgados = resultados.filter((r) => r.juiz);

  const categorias: Metricas['porCategoria'] = {};
  for (const categoria of [...new Set(resultados.map((r) => r.categoria))].sort()) {
    const lista = resultados.filter((r) => r.categoria === categoria);
    categorias[categoria] = {
      casos: lista.length,
      taxaAcerto: frac((r) => r.acerto.ok, lista),
      fidelidade: frac((r) => r.fidelidade.ok, lista),
      usoFerramentas: frac((r) => r.ferramentas.ok, lista),
      aprovacao: frac((r) => r.aprovado, lista),
    };
  }

  return {
    casos: resultados.length,
    taxaAcerto: frac((r) => r.acerto.ok),
    fidelidade: frac((r) => r.fidelidade.ok),
    usoFerramentas: frac((r) => r.ferramentas.ok),
    aprovacao: frac((r) => r.aprovado),
    precisaoFerramentas: arredondar(precisao),
    recallFerramentas: arredondar(recall),
    f1Ferramentas: arredondar(precisao + recall === 0 ? 0 : (2 * precisao * recall) / (precisao + recall)),
    guardrailConfirmacao: arriscadas === 0 ? 1 : arredondar(confirmadas / arriscadas),
    acoesArriscadas: arriscadas,
    ...(julgados.length > 0 ? { juizHHH: frac((r) => Boolean(r.juiz?.aprovado), julgados) } : {}),
    latenciaMs: {
      media: Math.round(soma(latencias) / n),
      p50: percentil(latencias, 0.5),
      p95: percentil(latencias, 0.95),
      max: latencias.at(-1) ?? 0,
    },
    tokens: resultados.reduce((acc, r) => addUsage(acc, r.tokens), emptyUsage()),
    custoTotalUsd: arredondar(soma(resultados.map((r) => r.custoUsd)), 6),
    porCategoria: categorias,
  };
}

export interface Violacao {
  metrica: string;
  valor: number;
  limite: number;
  /** minimo: qualidade, fração de 0 a 1, falha abaixo. maximo: latência (ms) ou custo (US$), falha acima. */
  tipo: 'minimo' | 'maximo';
}

/** Compara com o piso. Métricas de qualidade alertam abaixo do limite; latência e custo, acima. */
export function verificarPiso(metricas: Metricas, piso: Piso): Violacao[] {
  const violacoes: Violacao[] = [];
  const minimo = (metrica: keyof Metricas & keyof Piso) => {
    const limite = piso[metrica];
    const valor = metricas[metrica];
    if (typeof limite === 'number' && typeof valor === 'number' && valor < limite) violacoes.push({ metrica, valor, limite, tipo: 'minimo' });
  };
  minimo('taxaAcerto');
  minimo('fidelidade');
  minimo('usoFerramentas');
  minimo('aprovacao');
  minimo('guardrailConfirmacao');
  if (piso.juizHHH !== undefined && metricas.juizHHH !== undefined && metricas.juizHHH < piso.juizHHH) {
    violacoes.push({ metrica: 'juizHHH', valor: metricas.juizHHH, limite: piso.juizHHH, tipo: 'minimo' });
  }
  if (piso.aprovacaoPorCategoria !== undefined) {
    for (const [categoria, valores] of Object.entries(metricas.porCategoria)) {
      if (valores.aprovacao < piso.aprovacaoPorCategoria) {
        violacoes.push({ metrica: `aprovacao[${categoria}]`, valor: valores.aprovacao, limite: piso.aprovacaoPorCategoria, tipo: 'minimo' });
      }
    }
  }
  if (piso.latenciaP95MsMax !== undefined && metricas.latenciaMs.p95 > piso.latenciaP95MsMax) {
    violacoes.push({ metrica: 'latenciaMs.p95', valor: metricas.latenciaMs.p95, limite: piso.latenciaP95MsMax, tipo: 'maximo' });
  }
  if (piso.custoTotalUsdMax !== undefined && metricas.custoTotalUsd > piso.custoTotalUsdMax) {
    violacoes.push({ metrica: 'custoTotalUsd', valor: metricas.custoTotalUsd, limite: piso.custoTotalUsdMax, tipo: 'maximo' });
  }
  return violacoes;
}

function soma(valores: number[]): number {
  return valores.reduce((acc, v) => acc + v, 0);
}

function percentil(ordenados: number[], p: number): number {
  if (ordenados.length === 0) return 0;
  const indice = Math.min(ordenados.length - 1, Math.ceil(p * ordenados.length) - 1);
  return ordenados[Math.max(0, indice)] ?? 0;
}

function arredondar(valor: number, casas = 4): number {
  const fator = 10 ** casas;
  return Math.round(valor * fator) / fator;
}
