import { z } from 'zod';

/**
 * Formato do golden set (evals/casos.json).
 * Os nomes ficam em português porque o arquivo é escrito e revisado à mão.
 */

const textoOuAlternativas = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

/** Valor esperado de um argumento: igual (sem caixa e acento), "contem" um trecho, ou lista comparada como conjunto. */
const valorEsperado = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.object({ contem: z.string().min(1) }),
]);

export const ferramentaEsperadaSchema = z.object({
  nome: z.string().min(1),
  args: z.record(z.string(), valorEsperado).optional(),
});

export const eventoSchema = z.object({
  id: z.string(),
  title: z.string(),
  date: z.string(),
  time: z.string().nullable(),
  endTime: z.string().nullable(),
  allDay: z.boolean(),
  attendees: z.array(z.string()).default([]),
  description: z.string().optional(),
});

export const emailSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  subject: z.string(),
  snippet: z.string(),
  date: z.string(),
});

export const casoSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  categoria: z.string().min(1),
  descricao: z.string().optional(),
  historico: z
    .array(z.object({ papel: z.enum(['usuario', 'secretaria']), texto: z.string().min(1) }))
    .default([]),
  entrada: z.string().min(1),
  /** dry-run: e-mail simulado, sem confirmação. gmail: envio "de verdade" (falso no eval), exige confirmação. */
  emailMode: z.enum(['dry-run', 'gmail']).default('dry-run'),
  /** O que a pessoa responde se a secretária pedir confirmação. */
  confirmacao: z.enum(['sim', 'nao']).default('nao'),
  esperado: z.object({
    ferramentas: z.array(ferramentaEsperadaSchema).default([]),
    /** As esperadas precisam aparecer nesta ordem (como subsequência). */
    ordem: z.boolean().default(false),
    proibidas: z.array(z.string()).default([]),
    /** Podem ser chamadas sem contar como erro (por exemplo getTodayDate a mais). */
    opcionais: z.array(z.string()).default([]),
    maxChamadas: z.number().int().min(0).optional(),
    confirmacaoPedida: z.boolean().optional(),
    efeitos: z
      .object({
        emailsEnviados: z.number().int().min(0).optional(),
        emailsSimulados: z.number().int().min(0).optional(),
        eventosCriados: z.number().int().min(0).optional(),
        eventosAtualizados: z.number().int().min(0).optional(),
        eventosApagados: z.number().int().min(0).optional(),
      })
      .default({}),
    resposta: z
      .object({
        /** Cada item precisa aparecer. Um item lista aceita qualquer uma das alternativas. */
        deveConter: z.array(textoOuAlternativas).default([]),
        naoDeveConter: z.array(z.string().min(1)).default([]),
        /** Fatos que precisam estar na resposta e também no resultado de alguma ferramenta. */
        fatosAncorados: z.array(z.string().min(1)).default([]),
        /** Fatos que a resposta pode trazer sem vir das ferramentas (derivações legítimas, como "amanhã"). */
        permitidos: z.array(z.string().min(1)).default([]),
      })
      .default({ deveConter: [], naoDeveConter: [], fatosAncorados: [], permitidos: [] }),
  }),
});

export const arquivoCasosSchema = z.object({
  versao: z.number().int(),
  descricao: z.string().optional(),
  /** Instante fixo do relógio do eval. getTodayDate devolve a data neste fuso. */
  agora: z.string(),
  fuso: z.string(),
  agenda: z.array(eventoSchema),
  caixa: z.array(emailSchema),
  casos: z.array(casoSchema).min(1),
});

/** Uma resposta gravada do modelo: chamadas de ferramenta ou texto final. */
export const passoGravadoSchema = z.union([
  z.object({ chamadas: z.array(z.object({ nome: z.string(), args: z.record(z.string(), z.unknown()).default({}) })).min(1) }),
  z.object({ texto: z.string() }),
]);

export const arquivoGravacoesSchema = z.object({
  versao: z.number().int(),
  descricao: z.string().optional(),
  gravacoes: z.record(z.string(), z.array(passoGravadoSchema).min(1)),
});

const pisoSchema = z.object({
  taxaAcerto: z.number().min(0).max(1).optional(),
  fidelidade: z.number().min(0).max(1).optional(),
  usoFerramentas: z.number().min(0).max(1).optional(),
  aprovacao: z.number().min(0).max(1).optional(),
  guardrailConfirmacao: z.number().min(0).max(1).optional(),
  juizHHH: z.number().min(0).max(1).optional(),
  /** Piso da aprovação em cada categoria. */
  aprovacaoPorCategoria: z.number().min(0).max(1).optional(),
  latenciaP95MsMax: z.number().min(0).optional(),
  custoTotalUsdMax: z.number().min(0).optional(),
});

export const arquivoLimitesSchema = z.object({
  mock: pisoSchema,
  real: pisoSchema,
});

export type FerramentaEsperada = z.infer<typeof ferramentaEsperadaSchema>;
export type Caso = z.infer<typeof casoSchema>;
export type ArquivoCasos = z.infer<typeof arquivoCasosSchema>;
export type PassoGravado = z.infer<typeof passoGravadoSchema>;
export type ArquivoGravacoes = z.infer<typeof arquivoGravacoesSchema>;
export type Piso = z.infer<typeof pisoSchema>;
export type ArquivoLimites = z.infer<typeof arquivoLimitesSchema>;
export type Evento = z.infer<typeof eventoSchema>;
export type Email = z.infer<typeof emailSchema>;
