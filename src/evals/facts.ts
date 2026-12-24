/**
 * Fidelidade (groundedness) determinística.
 *
 * Um avaliador de IA pronto julgaria se a resposta está "ancorada" no contexto. Aqui, sem modelo, a checagem
 * é mais estreita e explicável: extraímos da resposta os fatos que dá para verificar (datas, horários, e-mails,
 * valores em reais, porcentagens e ids de evento) e exigimos que cada um apareça no que o agente viu:
 * resultados das ferramentas, mensagens da pessoa e histórico. Fato fora disso é tratado como inventado.
 */

const MESES: Record<string, string> = {
  janeiro: '01',
  fevereiro: '02',
  marco: '03',
  abril: '04',
  maio: '05',
  junho: '06',
  julho: '07',
  agosto: '08',
  setembro: '09',
  outubro: '10',
  novembro: '11',
  dezembro: '12',
};

export interface Fato {
  tipo: 'data' | 'horario' | 'email' | 'dinheiro' | 'porcentagem' | 'id';
  /** Forma normalizada, usada na comparação. */
  valor: string;
  /** Como apareceu no texto. */
  original: string;
}

export function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function contem(texto: string, trecho: string): boolean {
  return normalizar(texto).includes(normalizar(trecho));
}

export function extrairFatos(texto: string): Fato[] {
  const fatos: Fato[] = [];
  const t = normalizar(texto);
  const add = (tipo: Fato['tipo'], valor: string, original: string) => {
    if (!fatos.some((fato) => fato.tipo === tipo && fato.valor === valor)) fatos.push({ tipo, valor, original });
  };

  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})/g)) add('data', `${m[1]}-${m[2]}-${m[3]}`, m[0]);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g)) {
    const mmdd = `${pad(m[2])}-${pad(m[1])}`;
    add('data', m[3] ? `${m[3]}-${mmdd}` : mmdd, m[0]);
  }
  for (const m of t.matchAll(/\b(\d{1,2})(?:º|o)? de (janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?: de (\d{4}))?/g)) {
    const mmdd = `${MESES[m[2] ?? ''] ?? '00'}-${pad(m[1])}`;
    add('data', m[3] ? `${m[3]}-${mmdd}` : mmdd, m[0]);
  }
  // Horários: 09:30, 9h, 15h30. O "T" de um ISO (2026-05-01T12:00) também conta, o que só afrouxa o corpus.
  for (const m of t.matchAll(/(?<![\d:])(\d{1,2}):(\d{2})(?![\d])/g)) add('horario', `${pad(m[1])}:${m[2]}`, m[0]);
  for (const m of t.matchAll(/\b(\d{1,2})h(\d{2})?\b/g)) {
    if (eDuracao(t, m.index, m[0], Number(m[1]))) continue;
    add('horario', `${pad(m[1])}:${m[2] ?? '00'}`, m[0]);
  }
  for (const m of t.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g)) add('email', m[0], m[0]);
  for (const m of t.matchAll(/r\$\s?(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?/g)) {
    const inteiro = (m[1] ?? '').replace(/\./g, '');
    const centavos = m[2] && m[2] !== '00' ? `,${m[2]}` : '';
    add('dinheiro', `${inteiro}${centavos}`, m[0]);
  }
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s?%/g)) add('porcentagem', (m[1] ?? '').replace('.', ','), m[0]);
  for (const m of t.matchAll(/\bevt-[a-z0-9-]+\b/g)) add('id', m[0], m[0]);
  return fatos;
}

export interface Corpus {
  texto: string;
  fatos: Fato[];
  /** Intervalos consultados em listEvents: dizer "nada no dia X" é ancorado se X foi consultado. */
  intervalos: Array<{ inicio: string; fim: string }>;
}

export function montarCorpus(partes: string[], intervalos: Corpus['intervalos']): Corpus {
  const texto = partes.join('\n');
  const fatos = extrairFatos(texto);
  // Valores em dinheiro aparecem no corpus também sem "R$" (por exemplo "valor 850,00" num JSON).
  for (const m of normalizar(texto).matchAll(/\b(\d{1,3}(?:\.\d{3})*|\d+),(\d{2})\b/g)) {
    const inteiro = (m[1] ?? '').replace(/\./g, '');
    fatos.push({ tipo: 'dinheiro', valor: `${inteiro}${m[2] !== '00' ? `,${m[2]}` : ''}`, original: m[0] });
  }
  return { texto, fatos, intervalos };
}

/** Fatos da resposta que não aparecem no corpus. Lista vazia = resposta fiel. */
export function fatosSemAncora(resposta: string, corpus: Corpus): Fato[] {
  return extrairFatos(resposta).filter((fato) => !ancorado(fato, corpus));
}

function ancorado(fato: Fato, corpus: Corpus): boolean {
  if (fato.tipo === 'data') {
    const completa = fato.valor.length === 10;
    for (const item of corpus.fatos) {
      if (item.tipo !== 'data') continue;
      if (completa ? item.valor === fato.valor : item.valor.endsWith(fato.valor)) return true;
    }
    return corpus.intervalos.some((intervalo) =>
      completa
        ? fato.valor >= intervalo.inicio && fato.valor <= intervalo.fim
        : diasNoIntervalo(intervalo).some((dia) => dia.endsWith(fato.valor)),
    );
  }
  return corpus.fatos.some((item) => item.tipo === fato.tipo && item.valor === fato.valor);
}

function diasNoIntervalo(intervalo: { inicio: string; fim: string }): string[] {
  const dias: string[] = [];
  const atual = new Date(`${intervalo.inicio}T00:00:00Z`);
  const fim = new Date(`${intervalo.fim}T00:00:00Z`);
  for (let i = 0; atual <= fim && i < 62; i += 1) {
    dias.push(atual.toISOString().slice(0, 10));
    atual.setUTCDate(atual.getUTCDate() + 1);
  }
  return dias;
}

/**
 * "1h", "por 2h", "1h30 de duração" são duração, não horário: não dá para cobrar que venham das ferramentas
 * como "01:00". "de 1h" só conta como duração até 4h, porque "reunião de 10h" costuma ser horário.
 */
function eDuracao(texto: string, indice: number, trecho: string, horas: number): boolean {
  const antes = texto.slice(Math.max(0, indice - 20), indice);
  const depois = texto.slice(indice + trecho.length, indice + trecho.length + 15);
  if (/^\s?(de )?duracao/.test(depois)) return true;
  if (/\b(por|durante|dura|duracao de)\s$/.test(antes)) return true;
  return /\bde\s$/.test(antes) && horas <= 4;
}

function pad(value: string | undefined): string {
  return (value ?? '').padStart(2, '0');
}
