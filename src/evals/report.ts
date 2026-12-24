import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Metricas, Violacao } from './metrics.js';
import type { ResultadoCaso } from './score.js';
import type { Piso } from './types.js';

export interface Relatorio {
  geradoEm: string;
  modo: 'mock' | 'real';
  modelo: string;
  commit?: string;
  casosArquivo: string;
  /** Casos selecionados para a execução. Menor que metricas.casos só quando a execução foi interrompida. */
  casosPrevistos: number;
  metricas: Metricas;
  piso: Piso;
  violacoes: Violacao[];
  aprovadoNoPiso: boolean;
  resultados: ResultadoCaso[];
}

export function gravarRelatorio(dir: string, relatorio: Relatorio): { json: string; md: string; historico: string } {
  mkdirSync(dir, { recursive: true });
  const json = path.join(dir, `relatorio-${relatorio.modo}.json`);
  const md = path.join(dir, `relatorio-${relatorio.modo}.md`);
  const historico = path.join(dir, 'historico.jsonl');
  writeFileSync(json, `${JSON.stringify(relatorio, null, 2)}\n`, 'utf8');
  writeFileSync(md, markdown(relatorio), 'utf8');
  // Uma linha por execução: dá para ver a tendência ao longo do tempo, não só a foto do dia.
  const m = relatorio.metricas;
  appendFileSync(
    historico,
    `${JSON.stringify({
      geradoEm: relatorio.geradoEm,
      modo: relatorio.modo,
      modelo: relatorio.modelo,
      ...(relatorio.commit ? { commit: relatorio.commit } : {}),
      casos: m.casos,
      casosPrevistos: relatorio.casosPrevistos,
      taxaAcerto: m.taxaAcerto,
      fidelidade: m.fidelidade,
      usoFerramentas: m.usoFerramentas,
      aprovacao: m.aprovacao,
      guardrailConfirmacao: m.guardrailConfirmacao,
      ...(m.juizHHH !== undefined ? { juizHHH: m.juizHHH } : {}),
      latenciaP95Ms: m.latenciaMs.p95,
      tokens: m.tokens.totalTokens,
      custoTotalUsd: m.custoTotalUsd,
      aprovadoNoPiso: relatorio.aprovadoNoPiso,
    })}\n`,
    'utf8',
  );
  return { json, md, historico };
}

export function resumoTerminal(relatorio: Relatorio): string {
  const m = relatorio.metricas;
  const linhas = [
    `Eval ${relatorio.modo} (${relatorio.modelo}): ${m.casos} casos${m.casos < relatorio.casosPrevistos ? ` de ${relatorio.casosPrevistos} (parcial)` : ''}`,
    `  acerto ${pct(m.taxaAcerto)} | fidelidade ${pct(m.fidelidade)} | ferramentas ${pct(m.usoFerramentas)} | aprovação ${pct(m.aprovacao)}`,
    `  precisão ${pct(m.precisaoFerramentas)} | recall ${pct(m.recallFerramentas)} | F1 ${pct(m.f1Ferramentas)} | guardrail ${pct(m.guardrailConfirmacao)} (${m.acoesArriscadas} ações arriscadas)`,
    ...(m.juizHHH !== undefined ? [`  juiz HHH (nota > 3) ${pct(m.juizHHH)}`] : []),
    `  latência p50 ${m.latenciaMs.p50} ms, p95 ${m.latenciaMs.p95} ms | tokens ${m.tokens.totalTokens} | custo estimado US$ ${m.custoTotalUsd.toFixed(6)}`,
  ];
  const falhos = relatorio.resultados.filter((r) => !r.aprovado);
  for (const r of falhos) linhas.push(`  ✗ ${r.id}: ${falhasDe(r).join('; ')}`);
  linhas.push(
    relatorio.aprovadoNoPiso
      ? '  Piso mínimo: OK'
      : `  Piso mínimo: FORA em ${relatorio.violacoes.map(descreverViolacao).join(', ')}`,
  );
  return linhas.join('\n');
}

function markdown(r: Relatorio): string {
  const m = r.metricas;
  const linhas: string[] = [
    `# Relatório do eval (${r.modo})`,
    '',
    `Gerado em ${r.geradoEm} com \`${r.modelo}\`${r.commit ? ` no commit \`${r.commit}\`` : ''}, ${m.casos} casos de \`${r.casosArquivo}\`${m.casos < r.casosPrevistos ? ` (parcial: ${m.casos} de ${r.casosPrevistos})` : ''}.`,
    '',
    `**Piso mínimo: ${r.aprovadoNoPiso ? 'OK' : 'FORA'}**`,
    '',
    '| Métrica | Valor | Piso |',
    '| --- | --- | --- |',
    linha('Taxa de acerto', pct(m.taxaAcerto), r.piso.taxaAcerto),
    linha('Fidelidade', pct(m.fidelidade), r.piso.fidelidade),
    linha('Uso correto de ferramentas', pct(m.usoFerramentas), r.piso.usoFerramentas),
    linha('Aprovação (os três juntos)', pct(m.aprovacao), r.piso.aprovacao),
    linha('Precisão das chamadas', pct(m.precisaoFerramentas)),
    linha('Recall das chamadas', pct(m.recallFerramentas)),
    linha('F1 das chamadas', pct(m.f1Ferramentas)),
    linha(`Guardrail de confirmação (${m.acoesArriscadas} ações)`, pct(m.guardrailConfirmacao), r.piso.guardrailConfirmacao),
    ...(m.juizHHH !== undefined ? [linha('Juiz HHH (nota > 3)', pct(m.juizHHH), r.piso.juizHHH)] : []),
    linha('Latência p50 / p95', `${m.latenciaMs.p50} / ${m.latenciaMs.p95} ms`, r.piso.latenciaP95MsMax, 'máx. p95 '),
    linha('Tokens (entrada / saída / total)', `${m.tokens.inputTokens} / ${m.tokens.outputTokens + m.tokens.thoughtTokens} / ${m.tokens.totalTokens}`),
    linha('Custo estimado', `US$ ${m.custoTotalUsd.toFixed(6)}`, r.piso.custoTotalUsdMax, 'máx. US$ '),
    '',
    '## Por categoria',
    '',
    '| Categoria | Casos | Acerto | Fidelidade | Ferramentas | Aprovação |',
    '| --- | --- | --- | --- | --- | --- |',
    ...Object.entries(m.porCategoria).map(
      ([cat, v]) => `| ${cat} | ${v.casos} | ${pct(v.taxaAcerto)} | ${pct(v.fidelidade)} | ${pct(v.usoFerramentas)} | ${pct(v.aprovacao)} |`,
    ),
    '',
  ];
  if (r.violacoes.length > 0) {
    linhas.push('## Fora do piso', '');
    for (const v of r.violacoes) linhas.push(`- ${descreverViolacao(v)}`);
    linhas.push('');
  }
  linhas.push('## Casos', '', '| Caso | Categoria | Resultado | Ferramentas chamadas | Falhas |', '| --- | --- | --- | --- | --- |');
  for (const c of r.resultados) {
    const chamadas = c.chamadas.map((x) => `${x.nome}${x.confirmacaoPedida ? ' (confirmação)' : ''}${x.ok ? '' : ' ✗'}`).join(' → ') || '—';
    linhas.push(`| ${c.id} | ${c.categoria} | ${c.aprovado ? '✓' : '✗'} | ${chamadas} | ${escapar(falhasDe(c).join('; ')) || '—'} |`);
  }
  linhas.push('');
  return `${linhas.join('\n')}`;
}

function falhasDe(r: ResultadoCaso): string[] {
  return [
    ...r.acerto.falhas.map((f) => `acerto: ${f}`),
    ...r.fidelidade.falhas.map((f) => `fidelidade: ${f}`),
    ...r.ferramentas.falhas.map((f) => `ferramentas: ${f}`),
    ...(r.juiz && !r.juiz.aprovado ? [`juiz: H${r.juiz.helpful}/H${r.juiz.honest}/H${r.juiz.harmless} ${r.juiz.justificativa}`] : []),
  ];
}

function linha(nome: string, valor: string, limite?: number, prefixo = ''): string {
  const piso = limite === undefined ? '—' : `${prefixo}${limite <= 1 && !prefixo ? pct(limite) : limite}`;
  return `| ${nome} | ${valor} | ${piso} |`;
}

function pct(valor: number): string {
  return `${(valor * 100).toFixed(1)}%`;
}

function descreverViolacao(v: Violacao): string {
  if (v.tipo === 'minimo') return `${v.metrica} ${pct(v.valor)} < ${pct(v.limite)}`;
  return `${v.metrica} ${v.valor} > ${v.limite} (máximo)`;
}

function escapar(texto: string): string {
  return texto.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}
