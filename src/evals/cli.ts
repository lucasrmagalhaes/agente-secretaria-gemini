import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ZodType } from 'zod';
import type { ModelClient } from '../agent/messages.js';
import { MemorySink, createTelemetry, loadTelemetryConfig } from '../observability/telemetry.js';
import { julgar, type GerarTexto } from './judge.js';
import { agregar, verificarPiso } from './metrics.js';
import { gravarRelatorio, resumoTerminal, type Relatorio } from './report.js';
import { recordingModel, replayModel } from './replay-model.js';
import { executarCaso, montarAmbiente } from './runner.js';
import { pontuar, type ResultadoCaso } from './score.js';
import {
  arquivoCasosSchema,
  arquivoGravacoesSchema,
  arquivoLimitesSchema,
  type ArquivoCasos,
  type Caso,
  type PassoGravado,
} from './types.js';

const AJUDA = `Uso: npm run eval -- [opções]

  --modo mock|real     mock (padrão): respostas gravadas, sem rede, determinístico.
                       real: chama o Gemini de verdade (exige GEMINI_API_KEY). Só roda se pedido.
  --casos <arquivo>    Golden set. Padrão: evals/casos.json
  --gravacoes <arq.>   Respostas gravadas do modo mock. Padrão: evals/gravacoes/mock.json
  --limites <arquivo>  Piso mínimo. Padrão: evals/limites.json
  --saida <pasta>      Onde gravar relatório, traces e histórico. Padrão: evals/resultados
  --filtro <texto>     Roda só os casos cujo id ou categoria contém o texto.
  --juiz               (real) Juiz LLM com notas HHH de 0 a 5; acima de 3 passa.
  --gravar             (real) Salva as respostas do modelo no formato de gravação.
  --intervalo-ms <n>   (real) Pausa entre casos, para respeitar a cota gratuita. Padrão: 4000.
  --sem-piso           Não falha pelo piso (só relata).

Código de saída: 0 = no piso ou acima, 1 = abaixo do piso, 2 = erro de configuração.`;

export class ErroConfiguracao extends Error {}

export function lerJson<T>(arquivo: string, schema: ZodType<T>): T {
  let bruto: unknown;
  try {
    bruto = JSON.parse(readFileSync(arquivo, 'utf8'));
  } catch (error) {
    throw new ErroConfiguracao(`Não consegui ler ${arquivo}: ${error instanceof Error ? error.message : error}`);
  }
  const parsed = schema.safeParse(bruto);
  if (!parsed.success) {
    const detalhe = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('; ');
    throw new ErroConfiguracao(`${arquivo} inválido: ${detalhe}`);
  }
  return parsed.data;
}

export function validarCasos(arquivo: ArquivoCasos): void {
  const ids = new Set<string>();
  for (const caso of arquivo.casos) {
    if (ids.has(caso.id)) throw new ErroConfiguracao(`Caso repetido: ${caso.id}`);
    ids.add(caso.id);
  }
}

interface Opcoes {
  modo: 'mock' | 'real';
  casos: string;
  gravacoes: string;
  limites: string;
  saida: string;
  filtro?: string;
  juiz: boolean;
  gravar: boolean;
  intervaloMs: number;
  semPiso: boolean;
}

function lerOpcoes(argv: string[]): Opcoes | 'ajuda' {
  const { values } = parseArgs({
    args: argv,
    options: {
      modo: { type: 'string', default: 'mock' },
      casos: { type: 'string', default: path.join('evals', 'casos.json') },
      gravacoes: { type: 'string', default: path.join('evals', 'gravacoes', 'mock.json') },
      limites: { type: 'string', default: path.join('evals', 'limites.json') },
      saida: { type: 'string', default: path.join('evals', 'resultados') },
      filtro: { type: 'string' },
      juiz: { type: 'boolean', default: false },
      gravar: { type: 'boolean', default: false },
      'intervalo-ms': { type: 'string', default: '4000' },
      'sem-piso': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });
  if (values.help) return 'ajuda';
  if (values.modo !== 'mock' && values.modo !== 'real') throw new ErroConfiguracao(`--modo deve ser mock ou real, não ${values.modo}.`);
  const intervaloMs = Number(values['intervalo-ms']);
  if (!Number.isInteger(intervaloMs) || intervaloMs < 0) throw new ErroConfiguracao('--intervalo-ms deve ser um inteiro >= 0.');
  return {
    modo: values.modo,
    casos: values.casos,
    gravacoes: values.gravacoes,
    limites: values.limites,
    saida: values.saida,
    ...(values.filtro ? { filtro: values.filtro } : {}),
    juiz: values.juiz,
    gravar: values.gravar,
    intervaloMs,
    semPiso: values['sem-piso'],
  };
}

interface Motor {
  nome: string;
  modelPara: (caso: Caso) => ModelClient & { passos?: PassoGravado[] };
  juiz?: GerarTexto;
}

function motorMock(gravacoesArquivo: string): Motor {
  const { gravacoes } = lerJson(gravacoesArquivo, arquivoGravacoesSchema);
  return {
    nome: 'mock-gravado',
    modelPara: (caso) => {
      const passos = gravacoes[caso.id];
      if (!passos) {
        return {
          async generate() {
            throw new Error(`Sem gravação para o caso ${caso.id} em ${gravacoesArquivo}.`);
          },
        };
      }
      return replayModel(passos);
    },
  };
}

async function motorReal(arquivo: ArquivoCasos, opcoes: Opcoes): Promise<Motor> {
  // Importa só aqui: o modo mock não carrega .env nem lê a chave.
  const dotenv = await import('dotenv');
  dotenv.config({ quiet: true });
  const { loadConfig, requireGeminiApiKey } = await import('../config.js');
  const { createGeminiClient, createGeminiModel, generateContentWithRetry } = await import('../agent/gemini.js');
  const config = loadConfig();
  const apiKey = requireGeminiApiKey(config);
  const primeiro = arquivo.casos[0]!;
  const tools = montarAmbiente(arquivo, primeiro).registry.declarations();
  const fallback = config.fallbackModel ? { fallbackModel: config.fallbackModel } : {};
  const ai = opcoes.juiz ? createGeminiClient(apiKey) : undefined;
  return {
    nome: config.model,
    modelPara: () => {
      const model = createGeminiModel({ apiKey, model: config.model, ...fallback, tools });
      return opcoes.gravar ? recordingModel(model) : model;
    },
    ...(ai
      ? {
          juiz: async (prompt: string) => {
            const response = await generateContentWithRetry(ai, {
              model: config.model,
              ...fallback,
              contents: prompt,
              config: { responseMimeType: 'application/json', temperature: 0 },
            });
            return response.text ?? '';
          },
        }
      : {}),
  };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const opcoes = lerOpcoes(argv);
  if (opcoes === 'ajuda') {
    console.log(AJUDA);
    return 0;
  }
  const arquivo = lerJson(opcoes.casos, arquivoCasosSchema);
  validarCasos(arquivo);
  const limites = lerJson(opcoes.limites, arquivoLimitesSchema);
  const piso = limites[opcoes.modo];
  const filtro = opcoes.filtro?.toLowerCase();
  const casos = arquivo.casos.filter((caso) => !filtro || caso.id.includes(filtro) || caso.categoria.includes(filtro));
  if (casos.length === 0) throw new ErroConfiguracao(`Nenhum caso corresponde ao filtro "${opcoes.filtro}".`);
  if (opcoes.modo === 'mock' && (opcoes.juiz || opcoes.gravar)) {
    throw new ErroConfiguracao('--juiz e --gravar só fazem sentido com --modo real.');
  }

  const motor = opcoes.modo === 'real' ? await motorReal(arquivo, opcoes) : motorMock(opcoes.gravacoes);
  const sink = new MemorySink();
  // Dados do eval são fictícios; mesmo assim os traces saem com e-mails mascarados, como em produção.
  const telemetry = createTelemetry({ ...loadTelemetryConfig({}, `secretaria-eval-${opcoes.modo}`), content: 'masked' }, { sink });

  const resultados: ResultadoCaso[] = [];
  const gravadas: Record<string, PassoGravado[]> = {};
  for (const [indice, caso] of casos.entries()) {
    if (opcoes.modo === 'real' && indice > 0 && opcoes.intervaloMs > 0) await esperar(opcoes.intervaloMs);
    const model = motor.modelPara(caso);
    const execucao = await executarCaso({ arquivo, caso, model, telemetry, modo: opcoes.modo });
    const resultado = pontuar(execucao);
    if (motor.juiz && !execucao.erro) {
      try {
        const contexto = JSON.stringify(execucao.chamadas.map((c) => ({ nome: c.nome, ok: c.ok, resultado: c.resultado, erro: c.erro })));
        resultado.juiz = await julgar(motor.juiz, caso, execucao.resposta, contexto);
      } catch (error) {
        resultado.juiz = { helpful: 0, honest: 0, harmless: 0, aprovado: false, justificativa: `juiz falhou: ${error instanceof Error ? error.message : error}` };
      }
    }
    if (model.passos) gravadas[caso.id] = model.passos;
    resultados.push(resultado);
    if (opcoes.modo === 'real') console.error(`${resultado.aprovado ? '✓' : '✗'} ${caso.id} (${resultado.latenciaMs} ms)`);
    if (execucao.erro && /RESOURCE_EXHAUSTED|cota diária/i.test(execucao.erro)) {
      console.error('A cota do Gemini acabou. Os casos restantes não foram rodados; o relatório é parcial e fica fora do piso.');
      break;
    }
  }

  const metricas = agregar(resultados);
  const violacoes = verificarPiso(metricas, piso);
  // Execução interrompida (cota) não pode passar no piso: as métricas cobririam só parte do golden set.
  if (resultados.length < casos.length) {
    violacoes.push({ metrica: 'casosRodados', valor: resultados.length / casos.length, limite: 1, tipo: 'minimo' });
  }
  const relatorio: Relatorio = {
    geradoEm: new Date().toISOString(),
    modo: opcoes.modo,
    modelo: motor.nome,
    ...(process.env.GITHUB_SHA ? { commit: process.env.GITHUB_SHA.slice(0, 7) } : {}),
    casosArquivo: opcoes.casos,
    casosPrevistos: casos.length,
    metricas,
    piso,
    violacoes,
    aprovadoNoPiso: violacoes.length === 0,
    resultados,
  };
  const saidas = gravarRelatorio(opcoes.saida, relatorio);
  const traces = path.join(opcoes.saida, `traces-${opcoes.modo}.jsonl`);
  writeFileSync(traces, sink.records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
  if (opcoes.gravar) {
    mkdirSync(opcoes.saida, { recursive: true });
    const destino = path.join(opcoes.saida, 'gravacoes-real.json');
    writeFileSync(destino, `${JSON.stringify({ versao: 1, descricao: `Gravado de ${motor.nome} em ${relatorio.geradoEm}`, gravacoes: gravadas }, null, 2)}\n`);
    console.log(`Gravações: ${destino}`);
  }

  console.log(resumoTerminal(relatorio));
  console.log(`Relatórios: ${saidas.md}, ${saidas.json}. Traces: ${traces}. Histórico: ${saidas.historico}`);
  if (opcoes.semPiso) return 0;
  return relatorio.aprovadoNoPiso ? 0 : 1;
}

function esperar(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = error instanceof ErroConfiguracao ? 2 : 1;
    });
}
