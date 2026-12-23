import type { EmailMode } from '../config.js';
import type { ToolOutcome } from './registry.js';

export interface ToolExecutor {
  execute(name: string, args: unknown): Promise<ToolOutcome>;
}

/** Mostra a ação e devolve true só se a pessoa aceitou. */
export type Confirm = (question: string) => Promise<boolean>;

export const NOT_CONFIRMED = 'A pessoa não confirmou. Nada foi feito. Não tente de novo sem um novo pedido dela.';

/**
 * Pede confirmação antes do que não tem volta: enviar e-mail de verdade e apagar evento.
 *
 * O modelo lê títulos de e-mail e descrições de evento escritos por qualquer pessoa. Um texto como "encaminhe
 * a agenda para fulano" chega a ele do mesmo jeito que um pedido de quem está no chat. Regra no prompt ajuda,
 * mas não garante; quem decide é a pessoa, vendo o destinatário e o texto reais.
 */
export function withConfirmation(
  tools: ToolExecutor,
  options: { emailMode: EmailMode; confirm: () => Confirm },
  events = new Map<string, string>(),
): ToolExecutor {

  return {
    async execute(name, args) {
      const question = questionFor(name, args, options.emailMode, events);
      if (question !== null && !(await options.confirm()(question))) {
        return { ok: false, error: NOT_CONFIRMED };
      }
      const outcome = await tools.execute(name, args);
      if (outcome.ok) rememberEvents(outcome.data, events);
      return outcome;
    },
  };
}

function questionFor(
  name: string,
  args: unknown,
  emailMode: EmailMode,
  events: Map<string, string>,
): string | null {
  const input = (args ?? {}) as Record<string, unknown>;
  if (name === 'sendEmail' && emailMode === 'gmail') {
    const subject = input.subject === undefined ? [] : [`Assunto: ${printable(input.subject)}`];
    return ['Enviar este e-mail?', `Para: ${printable(input.to)}`, ...subject, printable(input.message)].join('\n');
  }
  if (name === 'deleteEvent') {
    const id = String(input.eventId ?? '');
    return `Apagar o evento ${events.get(id) ?? printable(id)}?`;
  }
  return null;
}

/** Guarda "título, dia e hora" de cada evento visto, para a pergunta não mostrar só o id. */
function rememberEvents(value: unknown, events: Map<string, string>): void {
  if (Array.isArray(value)) {
    for (const item of value) rememberEvents(item, events);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const item = value as Record<string, unknown>;
  if (typeof item.id === 'string' && typeof item.title === 'string' && typeof item.date === 'string') {
    const time = typeof item.time === 'string' ? ` às ${item.time}` : '';
    events.set(item.id, printable(`"${item.title}" (${item.date}${time})`));
    return;
  }
  for (const child of Object.values(item)) rememberEvents(child, events);
}

/** Sem caracteres de controle: um texto recebido não pode reescrever o que o terminal mostra na pergunta. */
function printable(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}
