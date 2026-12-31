import { ToolError } from '../errors.js';

/** Traduz uma falha do Google para um texto nosso. O que não é conhecido vira o texto padrão, sem detalhe interno. */
export function googleErrorMessage(error: unknown, fallback: string, notFound = fallback): string {
  if (error instanceof ToolError) return error.message;
  if (typeof error !== 'object' || error === null) return fallback;
  const candidate = error as { code?: number | string; response?: { status?: number } };
  const status = candidate.response?.status ?? Number(candidate.code);
  if (status === 404) return notFound;
  if (status === 401 || status === 403) return 'O Google recusou o acesso. Rode npm run auth novamente.';
  if (status === 400) return `${fallback} O Google recusou os dados enviados.`;
  if (status === 429) return `${fallback} O Google limitou as chamadas. Tente mais tarde.`;
  return fallback;
}
