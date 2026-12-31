/** Erro com texto escrito por nós, seguro para mostrar ao modelo e a um cliente remoto. Os outros viram uma frase genérica. */
export class ToolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolError';
  }
}

/** Tipo e código do erro, para o log. A mensagem fica de fora: ela pode citar caminho, destinatário ou texto de e-mail. */
export function describeInternalError(error: unknown): string {
  const source = error instanceof ToolError && error.cause !== undefined ? error.cause : error;
  if (typeof source !== 'object' || source === null) return 'erro desconhecido';
  const { code, response } = source as { code?: unknown; response?: { status?: unknown } };
  const detail = [response?.status, code].find((value) => /^[A-Za-z0-9_]{1,40}$/.test(String(value ?? '')));
  const name = source instanceof Error ? source.constructor.name : 'erro';
  return detail === undefined ? name : `${name} ${String(detail)}`;
}
