import type { ToolOutcome } from '../tools/registry.js';
import { maskEmails, redact, truncate, type ContentMode } from './redact.js';

/** Argumentos que não carregam texto pessoal: aparecem mesmo no modo "none". */
const SAFE_ARG_KEYS = new Set(['date', 'time', 'timeMin', 'timeMax', 'eventId', 'maxResults', 'durationMinutes']);

/**
 * Argumentos de ferramenta no trace.
 * none: datas, horários e ids aparecem; textos livres (título, mensagem, destinatário) viram só tamanho.
 * masked/full: tudo aparece, com e-mails mascarados em masked.
 */
export function describeToolArgs(args: Record<string, unknown>, mode: ContentMode): Record<string, unknown> {
  if (mode !== 'none') return redact(args, mode) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (SAFE_ARG_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number')) {
      out[key] = typeof value === 'string' ? truncate(value, 80) : value;
    } else if (typeof value === 'string') {
      out[key] = { chars: value.length };
    } else if (Array.isArray(value)) {
      out[key] = { items: value.length };
    } else {
      out[key] = { type: typeof value };
    }
  }
  return out;
}

/** Resultado da ferramenta no trace: sempre o tamanho; o conteúdo só fora do modo none. */
export function describeToolOutcome(outcome: ToolOutcome, mode: ContentMode): Record<string, unknown> {
  if (!outcome.ok) return { ok: false, error: truncate(maskEmails(outcome.error), 300) };
  const json = safeJson(outcome.data);
  return {
    ok: true,
    resultChars: json.length,
    ...(mode === 'none' ? {} : { result: redact(outcome.data, mode) }),
  };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}
