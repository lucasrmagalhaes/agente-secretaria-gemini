export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens de raciocínio (thoughtsTokenCount). O Gemini cobra como saída. */
  thoughtTokens: number;
  totalTokens: number;
}

export interface Pricing {
  /** Dólares por 1 milhão de tokens de entrada. */
  inputPerMTok: number;
  /** Dólares por 1 milhão de tokens de saída (inclui raciocínio). */
  outputPerMTok: number;
}

/**
 * Preço de referência de um modelo Flash pago, só para estimar.
 * No plano gratuito do AI Studio o custo real é zero; o número serve para comparar execuções e ver picos.
 * Ajuste por OBSERVABILITY_PRICE_INPUT_PER_MTOK e OBSERVABILITY_PRICE_OUTPUT_PER_MTOK.
 */
export const DEFAULT_PRICING: Pricing = { inputPerMTok: 0.3, outputPerMTok: 2.5 };

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0 };
}

export function addUsage(a: TokenUsage, b: TokenUsage | undefined): TokenUsage {
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thoughtTokens: a.thoughtTokens + b.thoughtTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** Converte o usageMetadata do Gemini. Campos ausentes viram zero. */
export function usageFromGemini(metadata: unknown): TokenUsage | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const record = metadata as Record<string, unknown>;
  const num = (key: string) => (typeof record[key] === 'number' ? (record[key] as number) : 0);
  const inputTokens = num('promptTokenCount');
  const outputTokens = num('candidatesTokenCount');
  const thoughtTokens = num('thoughtsTokenCount');
  const totalTokens = num('totalTokenCount') || inputTokens + outputTokens + thoughtTokens;
  return { inputTokens, outputTokens, thoughtTokens, totalTokens };
}

export function estimateCostUsd(usage: TokenUsage, pricing: Pricing = DEFAULT_PRICING): number {
  const cost =
    (usage.inputTokens * pricing.inputPerMTok + (usage.outputTokens + usage.thoughtTokens) * pricing.outputPerMTok) /
    1_000_000;
  return Math.round(cost * 1e8) / 1e8;
}
