import type { EmailGateway, EmailMessage } from '../email/gateway.js';
import type { CalendarEvent, CalendarGateway } from '../google/calendar-gateway.js';
import { addMinutesWallClock } from '../time.js';
import type { Email, Evento } from './types.js';

/** O que o agente fez de fato nos gateways falsos. É o que o eval compara com "efeitos". */
export interface Efeitos {
  emailsEnviados: number;
  emailsSimulados: number;
  eventosCriados: number;
  eventosAtualizados: number;
  eventosApagados: number;
}

export function efeitosVazios(): Efeitos {
  return { emailsEnviados: 0, emailsSimulados: 0, eventosCriados: 0, eventosAtualizados: 0, eventosApagados: 0 };
}

/** Agenda em memória, com dados fictícios. Nenhuma chamada sai da máquina. */
export class FakeCalendar implements CalendarGateway {
  private readonly events: CalendarEvent[];
  private sequence = 0;

  constructor(
    seed: Evento[],
    private readonly timeZone: string,
    private readonly efeitos: Efeitos,
  ) {
    this.events = seed.map((event) => ({ ...event, attendees: [...event.attendees], timeZone }));
  }

  async listEvents(input: { startDate: string; endDate: string }) {
    const events = this.events
      .filter((event) => event.date >= input.startDate && event.date <= input.endDate)
      .sort((a, b) => `${a.date}${a.time ?? ''}`.localeCompare(`${b.date}${b.time ?? ''}`))
      .map((event) => ({ ...event, attendees: [...event.attendees] }));
    return { events, truncated: false };
  }

  async createEvent(input: {
    title: string;
    date: string;
    time: string;
    durationMinutes: number;
    attendees: string[];
    description?: string;
  }) {
    this.sequence += 1;
    const event: CalendarEvent = {
      id: `evt-novo-${this.sequence}`,
      title: input.title,
      date: input.date,
      time: input.time,
      endTime: endTime(input.date, input.time, input.durationMinutes),
      allDay: false,
      timeZone: this.timeZone,
      attendees: [...input.attendees],
      ...(input.description !== undefined ? { description: input.description } : {}),
    };
    this.events.push(event);
    this.efeitos.eventosCriados += 1;
    return { ...event };
  }

  async updateEvent(input: {
    eventId: string;
    title?: string;
    date?: string;
    time?: string;
    durationMinutes?: number;
    attendees?: string[];
    description?: string;
  }) {
    const event = this.events.find((item) => item.id === input.eventId);
    if (!event) throw new Error(`Evento não encontrado: ${input.eventId}`);
    if (input.title !== undefined) event.title = input.title;
    if (input.date !== undefined) event.date = input.date;
    if (input.time !== undefined) event.time = input.time;
    if (input.attendees !== undefined) event.attendees = [...input.attendees];
    if (input.description !== undefined) event.description = input.description;
    if (event.time && (input.time !== undefined || input.durationMinutes !== undefined || input.date !== undefined)) {
      event.endTime = endTime(event.date, event.time, input.durationMinutes ?? 60);
    }
    this.efeitos.eventosAtualizados += 1;
    return { ...event, attendees: [...event.attendees] };
  }

  async deleteEvent(input: { eventId: string }) {
    const index = this.events.findIndex((item) => item.id === input.eventId);
    if (index === -1) throw new Error(`Evento não encontrado: ${input.eventId}`);
    this.events.splice(index, 1);
    this.efeitos.eventosApagados += 1;
    return { eventId: input.eventId, deleted: true as const };
  }
}

/**
 * Caixa de e-mail em memória. Em "dry-run" responde como o DryRunEmailGateway; em "gmail" finge o envio real
 * (o envio só é contado, nada sai). Assim o eval exercita a confirmação sem tocar no Gmail.
 */
export class FakeEmail implements EmailGateway {
  private readonly inbox: EmailMessage[];
  private sequence = 0;

  constructor(
    seed: Email[],
    private readonly mode: 'dry-run' | 'gmail',
    private readonly efeitos: Efeitos,
    private readonly now: () => Date,
  ) {
    this.inbox = seed.map((message) => ({ ...message }));
  }

  async listEmails(input: { maxResults: number; query?: string }) {
    const query = normalize(input.query ?? '');
    const terms = query.split(/\s+/).filter(Boolean);
    const messages = this.inbox
      .filter((message) => {
        if (terms.length === 0) return true;
        const haystack = normalize(`${message.from} ${message.to} ${message.subject} ${message.snippet}`);
        return terms.every((term) => haystack.includes(term.replace(/^from:/, '')));
      })
      .slice(-input.maxResults)
      .reverse();
    return { dryRun: this.mode === 'dry-run', messages };
  }

  async sendEmail(input: { to: string; subject: string; message: string }) {
    this.sequence += 1;
    const id = `${this.mode === 'gmail' ? 'gm' : 'dry'}-enviado-${this.sequence}`;
    this.inbox.push({
      id,
      from: 'eu@example.com',
      to: input.to,
      subject: input.subject,
      snippet: input.message.slice(0, 160),
      date: this.now().toISOString(),
    });
    if (this.mode === 'gmail') {
      this.efeitos.emailsEnviados += 1;
      return { dryRun: false, sent: true, ...input, id, note: 'E-mail enviado pela API do Gmail.' };
    }
    this.efeitos.emailsSimulados += 1;
    return {
      dryRun: true,
      sent: false,
      ...input,
      id,
      note: 'E-mail não enviado. EMAIL_MODE está em dry-run. Defina EMAIL_MODE=gmail e rode npm run auth para enviar de verdade.',
    };
  }
}

function endTime(date: string, time: string, minutes: number): string {
  return addMinutesWallClock(date, time, minutes).slice(11, 16);
}

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}
