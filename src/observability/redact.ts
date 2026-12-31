/**
 * Mascaramento de dados antes de ir para log ou trace.
 *
 * Logs costumam sair da máquina (arquivo copiado, coletor, print colado em issue). Por isso o padrão é
 * não registrar o texto das mensagens e mascarar e-mails nos argumentos das ferramentas.
 */

/** none: só tamanhos e nomes. masked: texto com e-mails mascarados. full: texto como veio (só para depuração local). */
export type ContentMode = 'none' | 'masked' | 'full';

const EMAIL_PATTERN = /([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const SECRET_KEY = /(api[_-]?key|token|secret|senha|password|authorization|credential|cookie|confirmationCode)/i;
const MAX_STRING = 300;

/** camila@example.com -> c***@example.com. O domínio fica, porque ajuda a depurar e raramente identifica a pessoa. */
export function maskEmails(text: string): string {
  return text.replace(EMAIL_PATTERN, (_match, first: string, _rest: string, domain: string) => `${first}***@${domain}`);
}

export function truncate(text: string, max = MAX_STRING): string {
  return text.length > max ? `${text.slice(0, max)}…(+${text.length - max})` : text;
}

/**
 * Copia o valor trocando segredos por "[redigido]" e, fora do modo full, mascarando e-mails.
 * Chaves com nome de segredo (token, apiKey, senha...) nunca passam, em nenhum modo.
 */
export function redact(value: unknown, mode: ContentMode, depth = 0): unknown {
  if (depth > 6) return '[profundo]';
  if (typeof value === 'string') {
    const text = mode === 'full' ? value : maskEmails(value);
    return truncate(text);
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => redact(item, mode, depth + 1));
    if (value.length > 20) items.push(`…(+${value.length - 20})`);
    return items;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? '[redigido]' : redact(child, mode, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Como um texto livre (pergunta, resposta) entra no trace.
 * No modo none só o tamanho é registrado.
 */
export function describeText(text: string, mode: ContentMode): Record<string, unknown> {
  if (mode === 'none') return { chars: text.length };
  return { chars: text.length, text: mode === 'full' ? truncate(text, 2000) : truncate(maskEmails(text), 2000) };
}
