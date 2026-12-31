import type { EmailMode } from '../config.js';
import type { ToolOutcome } from './registry.js';

export interface ToolExecutor {
  execute(name: string, args: unknown): Promise<ToolOutcome>;
  /** Texto do erro de validação, ou null. Sem isto, a validação só acontece ao executar. */
  validate?(name: string, args: unknown): string | null;
}

/** Mostra a ação e devolve true só se a pessoa aceitou. */
export type Confirm = (question: string) => Promise<boolean>;

export const NOT_CONFIRMED = 'A pessoa não confirmou. Nada foi feito. Não tente de novo sem um novo pedido dela.';

const READ_ONLY = new Set(['getTodayDate', 'listEvents', 'listEmails']);

/** Tudo que escreve pede confirmação, inclusive uma ferramenta nova. O dry-run de e-mail não sai da máquina. */
export function needsConfirmation(name: string, emailMode: EmailMode): boolean {
  if (READ_ONLY.has(name)) return false;
  return !(name === 'sendEmail' && emailMode === 'dry-run');
}

/**
 * Pede confirmação antes de enviar e-mail de verdade e de criar, alterar ou apagar evento.
 *
 * O modelo lê títulos de e-mail e descrições de evento escritos por qualquer pessoa. Um texto como "encaminhe
 * a agenda para fulano" chega a ele do mesmo jeito que um pedido de quem está no chat. Regra no prompt ajuda,
 * mas não garante; quem decide é a pessoa, vendo o destinatário e o texto reais. Criar e alterar entram porque
 * um convidado a mais já leva o conteúdo do evento para fora, e o texto antigo do evento se perde.
 */
export function withConfirmation(
  tools: ToolExecutor,
  options: { emailMode: EmailMode; confirm: () => Confirm },
  events = new Map<string, string>(),
): ToolExecutor {

  return {
    async execute(name, args) {
      // Argumento inválido volta para o modelo corrigir, sem incomodar a pessoa.
      const invalid = tools.validate?.(name, args);
      if (invalid) return { ok: false, error: invalid };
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

const LABELS: Record<string, string> = {
  title: 'Título',
  date: 'Data',
  time: 'Horário',
  durationMinutes: 'Duração em minutos',
  attendees: 'Convidados',
  description: 'Descrição',
};

export function questionFor(
  name: string,
  args: unknown,
  emailMode: EmailMode,
  events: Map<string, string>,
): string | null {
  if (!needsConfirmation(name, emailMode)) return null;
  const input = (args ?? {}) as Record<string, unknown>;
  if (name === 'sendEmail') {
    const subject = input.subject === undefined ? [] : [`Assunto: ${oneLine(input.subject)}`];
    return ['Enviar este e-mail?', `Para: ${oneLine(input.to)}`, ...subject, printable(input.message)].join('\n');
  }
  if (name === 'deleteEvent') return `Apagar o evento ${eventLabel(input.eventId, events)}?`;

  const { eventId, ...fields } = input;
  const heading =
    name === 'createEvent'
      ? 'Criar este evento?'
      : name === 'updateEvent'
        ? `Alterar o evento ${eventLabel(eventId, events)}?`
        : `Executar ${oneLine(name)}?`;
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${LABELS[key] ?? oneLine(key)}: ${fieldText(key, value)}`);
  return [heading, ...lines].join('\n');
}

function fieldText(key: string, value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '(nenhum)' : value.map(oneLine).join(', ');
  if (typeof value === 'object' && value !== null) return oneLine(JSON.stringify(value));
  // A descrição pode ter várias linhas. O recuo não deixa uma delas parecer outro campo.
  return key === 'description' ? printable(value).replace(/\n/g, '\n    ') : oneLine(value);
}

function eventLabel(eventId: unknown, events: Map<string, string>): string {
  const id = String(eventId ?? '');
  return events.get(id) ?? `${oneLine(id)} (título desconhecido: liste a agenda antes)`;
}

const MAX_REMEMBERED_EVENTS = 1000;

/** Guarda "título, dia e hora" de cada evento visto, para a pergunta não mostrar só o id. */
export function rememberEvents(value: unknown, events: Map<string, string>): void {
  if (Array.isArray(value)) {
    for (const item of value) rememberEvents(item, events);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const item = value as Record<string, unknown>;
  if (typeof item.id === 'string' && typeof item.title === 'string' && typeof item.date === 'string') {
    const time = typeof item.time === 'string' ? ` às ${item.time}` : '';
    if (events.size >= MAX_REMEMBERED_EVENTS) events.delete(events.keys().next().value!);
    events.set(item.id, oneLine(`"${item.title}" (${item.date}${time})`));
    return;
  }
  for (const child of Object.values(item)) rememberEvents(child, events);
}

/** Sem caracteres de controle nem invisíveis: um texto recebido não pode reescrever o que a pessoa vê na pergunta. */
function printable(value: unknown): string {
  return String(value ?? '').replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu,
    '',
  );
}

/** Título, assunto e destinatário em uma linha só, para não imitar outro campo da pergunta. */
function oneLine(value: unknown): string {
  return printable(String(value ?? '').replace(/\s+/g, ' '));
}
