import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_PRICING, type Pricing } from './cost.js';
import { maskEmails, type ContentMode } from './redact.js';

/**
 * Traces e logs estruturados, sem dependência externa.
 *
 * Cada linha é um JSON (JSONL). Um trace é um turno do chat: o span raiz "agent.turn" tem como filhos
 * as chamadas ao modelo ("model.generate") e às ferramentas ("tool.execute"). O formato segue a ideia
 * do OpenTelemetry (traceId, spanId, parentSpanId, atributos), para dar para importar depois se precisar.
 *
 * Desligado por padrão. Quando desligado, o tracer é um no-op e nada é escrito.
 */

export type TelemetryTarget = 'off' | 'stderr' | 'file';
export type LogLevel = 'info' | 'warn' | 'error';

export interface TelemetryConfig {
  target: TelemetryTarget;
  file: string;
  content: ContentMode;
  pricing: Pricing;
  alerts: { maxTurnMs?: number; maxTurnCostUsd?: number };
  service: string;
}

export interface SpanRecord {
  kind: 'span';
  ts: string;
  service: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTime: string;
  durationMs: number;
  status: 'ok' | 'error';
  error?: string;
  attributes: Record<string, unknown>;
}

export interface LogRecord {
  kind: 'log';
  ts: string;
  service: string;
  level: LogLevel;
  message: string;
  traceId?: string;
  spanId?: string;
  attributes?: Record<string, unknown>;
}

export type TelemetryRecord = SpanRecord | LogRecord;

export interface TelemetrySink {
  write(record: TelemetryRecord): void;
}

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  setAttributes(attributes: Record<string, unknown>): void;
  child(name: string, attributes?: Record<string, unknown>): Span;
  /** Fecha o span. Com error, o status vira "error". Devolve a duração em ms. */
  end(options?: { error?: unknown }): number;
}

export interface Telemetry {
  readonly enabled: boolean;
  readonly content: ContentMode;
  readonly pricing: Pricing;
  startTrace(name: string, attributes?: Record<string, unknown>): Span;
  log(level: LogLevel, message: string, attributes?: Record<string, unknown>, span?: Span): void;
  /** Emite um log "warn" de alerta se o turno passou de algum limite configurado. */
  checkTurn(span: Span, measured: { durationMs: number; costUsd: number }): void;
}

export interface TelemetryOptions {
  sink?: TelemetrySink;
  clock?: () => number;
  ids?: () => string;
}

const DEFAULT_FILE = path.join('logs', 'telemetria.jsonl');

export function loadTelemetryConfig(env: NodeJS.ProcessEnv = process.env, service = 'secretaria'): TelemetryConfig {
  return {
    target: parseTarget(env.OBSERVABILITY),
    file: env.OBSERVABILITY_FILE?.trim() || DEFAULT_FILE,
    content: parseContent(env.OBSERVABILITY_CONTENT),
    pricing: {
      inputPerMTok: readNumber(env.OBSERVABILITY_PRICE_INPUT_PER_MTOK) ?? DEFAULT_PRICING.inputPerMTok,
      outputPerMTok: readNumber(env.OBSERVABILITY_PRICE_OUTPUT_PER_MTOK) ?? DEFAULT_PRICING.outputPerMTok,
    },
    alerts: {
      ...optional('maxTurnMs', readNumber(env.OBSERVABILITY_ALERT_TURN_MS)),
      ...optional('maxTurnCostUsd', readNumber(env.OBSERVABILITY_ALERT_TURN_COST_USD)),
    },
    service,
  };
}

/** stderr: o stdout pode pertencer ao protocolo MCP, então nunca é usado. */
export const stderrSink: TelemetrySink = {
  write(record) {
    try {
      writeSync(2, `${JSON.stringify(record)}\n`);
    } catch {
      // Telemetria nunca derruba a aplicação.
    }
  },
};

export function fileSink(file: string): TelemetrySink {
  let ready = false;
  return {
    write(record) {
      try {
        if (!ready) {
          mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
          ready = true;
        }
        appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      } catch {
        // Telemetria nunca derruba a aplicação.
      }
    },
  };
}

export class MemorySink implements TelemetrySink {
  readonly records: TelemetryRecord[] = [];
  write(record: TelemetryRecord): void {
    this.records.push(record);
  }
  spans(): SpanRecord[] {
    return this.records.filter((record): record is SpanRecord => record.kind === 'span');
  }
  logs(): LogRecord[] {
    return this.records.filter((record): record is LogRecord => record.kind === 'log');
  }
}

export function createTelemetry(config: TelemetryConfig, options: TelemetryOptions = {}): Telemetry {
  const sink = options.sink ?? sinkFor(config);
  if (!sink) return noopTelemetry;
  const clock = options.clock ?? Date.now;
  const ids = options.ids ?? (() => randomBytes(8).toString('hex'));
  const stamp = () => new Date(clock()).toISOString();

  const makeSpan = (name: string, traceId: string, parentSpanId: string | undefined, initial: Record<string, unknown>): Span => {
    const spanId = ids();
    const start = clock();
    const attributes: Record<string, unknown> = { ...initial };
    let ended = false;
    let duration = 0;
    const span: Span = {
      traceId,
      spanId,
      setAttributes(more) {
        Object.assign(attributes, more);
      },
      child(childName, childAttributes = {}) {
        return makeSpan(childName, traceId, spanId, childAttributes);
      },
      end(endOptions = {}) {
        if (ended) return duration;
        ended = true;
        duration = Math.max(0, clock() - start);
        const failed = endOptions.error !== undefined;
        sink.write({
          kind: 'span',
          ts: stamp(),
          service: config.service,
          traceId,
          spanId,
          ...(parentSpanId ? { parentSpanId } : {}),
          name,
          startTime: new Date(start).toISOString(),
          durationMs: duration,
          status: failed ? 'error' : 'ok',
          ...(failed ? { error: errorMessage(endOptions.error) } : {}),
          attributes,
        });
        return duration;
      },
    };
    return span;
  };

  const telemetry: Telemetry = {
    enabled: true,
    content: config.content,
    pricing: config.pricing,
    startTrace(name, attributes = {}) {
      return makeSpan(name, `${ids()}${ids()}`, undefined, attributes);
    },
    log(level, message, attributes, span) {
      sink.write({
        kind: 'log',
        ts: stamp(),
        service: config.service,
        level,
        message,
        ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
        ...(attributes ? { attributes } : {}),
      });
    },
    checkTurn(span, measured) {
      const { maxTurnMs, maxTurnCostUsd } = config.alerts;
      if (maxTurnMs !== undefined && measured.durationMs > maxTurnMs) {
        telemetry.log('warn', 'alerta: turno acima do limite de latência', { durationMs: measured.durationMs, limiteMs: maxTurnMs }, span);
      }
      if (maxTurnCostUsd !== undefined && measured.costUsd > maxTurnCostUsd) {
        telemetry.log('warn', 'alerta: turno acima do limite de custo', { costUsd: measured.costUsd, limiteUsd: maxTurnCostUsd }, span);
      }
    },
  };
  return telemetry;
}

const noopSpan: Span = {
  traceId: '',
  spanId: '',
  setAttributes() {},
  child() {
    return noopSpan;
  },
  end() {
    return 0;
  },
};

export const noopTelemetry: Telemetry = {
  enabled: false,
  content: 'none',
  pricing: DEFAULT_PRICING,
  startTrace() {
    return noopSpan;
  },
  log() {},
  checkTurn() {},
};

/** Atalho para os pontos de entrada: lê o ambiente e monta a telemetria (ou o no-op). */
export function telemetryFromEnv(service: string, env: NodeJS.ProcessEnv = process.env): Telemetry {
  return createTelemetry(loadTelemetryConfig(env, service));
}

function sinkFor(config: TelemetryConfig): TelemetrySink | undefined {
  if (config.target === 'stderr') return stderrSink;
  if (config.target === 'file') return fileSink(config.file);
  return undefined;
}

function parseTarget(value: string | undefined): TelemetryTarget {
  const raw = value?.trim().toLowerCase();
  if (raw === 'stderr' || raw === 'on' || raw === '1' || raw === 'true') return 'stderr';
  if (raw === 'file' || raw === 'arquivo') return 'file';
  return 'off';
}

function parseContent(value: string | undefined): ContentMode {
  const raw = value?.trim().toLowerCase();
  if (raw === 'masked' || raw === 'full') return raw;
  return 'none';
}

function readNumber(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function optional<K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return maskEmails(message).slice(0, 500);
}
