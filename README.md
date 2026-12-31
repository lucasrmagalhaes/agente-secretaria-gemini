# Secretaria virtual

Agente de IA em TypeScript que conversa no terminal e atua como uma secretária: consulta a data, lista, cria, atualiza e apaga eventos no Google Calendar e lista ou envia e-mails. O modelo é o Gemini Flash, no plano gratuito do Google AI Studio. As ferramentas seguem o paradigma ReAct e, num segundo modo, saem do processo do agente e passam a viver num servidor MCP.

Este repositório acompanha os módulos 1 e 2 do curso [Criação de Agentes de IA do Zero](https://app.rocketseat.com.br/jornada/criacao-de-agentes-de-ia-do-zero/visao-geral), da Rocketseat. O módulo 1 monta a secretária, declara as ferramentas e faz o loop de chamadas encadeadas com histórico de chat. O módulo 2 move essas ferramentas para um servidor MCP e liga o Gemini nele com `mcpToTool`.

O projeto em código combina com o fluxo no-code em [n8n-agente-agenda-mcp](https://github.com/lucasrmagalhaes/n8n-agente-agenda-mcp). Lá a orquestração fica no n8n. Aqui a mesma ideia de secretária (agenda, e-mail e ferramentas padronizadas) está em Node, para estudar o loop ReAct e o protocolo MCP por dentro.

Tudo o que o projeto usa tem plano gratuito: Node, o SDK `@google/genai`, a API Gemini Flash sem faturamento, Google Calendar, Gmail e o SDK MCP. Não é necessário cartão nem conta de billing.

## Arquitetura

Há dois pontos de entrada. Os dois compartilham as mesmas ferramentas, os mesmos esquemas Zod e o mesmo prompt.

### Chat com loop ReAct (`npm run dev`)

```
Você (readline)
    |
    v
Histórico de mensagens
    |
    v
Gemini Flash
    |  functionCall (nome + argumentos)
    v
Loop ReAct
    |  valida com Zod e executa
    v
Google Calendar (OAuth) e e-mail (dry-run ou Gmail)
    |  functionResponse
    v
Gemini de novo, até não haver mais chamadas
    |
    v
Texto final no terminal
```

O modelo não executa código. Ele pede uma função. O processo local valida os argumentos, roda a função e devolve o resultado. Se a resposta ainda tiver chamadas, o loop continua. Foi assim que o curso encadeou "que eventos eu tenho hoje?": primeiro `getTodayDate`, depois `listEvents` com a data devolvida. Várias chamadas no mesmo turno (por exemplo dois `sendEmail`) rodam juntas e voltam numa única mensagem.

O nome de cada ferramenta no curso e o equivalente aqui:

| No curso | Neste repositório |
| --- | --- |
| getTodayDate | getTodayDate |
| getEvents | listEvents |
| scheduleEvent | createEvent |
| rescheduleEvent | updateEvent (também altera título, data, duração, descrição e convidados) |
| (não havia) | deleteEvent |
| getEmails | listEmails |
| sendEmail | sendEmail |

### Chat via MCP (`npm run dev:mcp`)

```
Você (readline)
    |
    v
Gemini Flash + mcpToTool
    |
    |  stdio, processo filho
    v
Servidor MCP (secretaria)
    |
    v
As mesmas ferramentas
```

O SDK do Google chama o servidor sozinho (automatic function calling). O cliente não precisa do mapa de funções. O servidor fala JSON-RPC pelo stdout. Por isso ele nunca usa `console.log`. Logs vão para o stderr (`MCP server funcionando`).

O mesmo servidor também sobe por HTTP Streamable (`npm run mcp:http`), no caminho `/mcp`. É esse endereço que o n8n usa no nó MCP Client Tool. O stdio continua disponível para o chat local.

## Ferramentas

- `getTodayDate`: data, hora e dia da semana no fuso `CALENDAR_TIMEZONE`.
- `listEvents`: eventos de um dia (`date`) ou de um intervalo (`timeMin` e `timeMax`, os dois inclusive, `AAAA-MM-DD`). "Próximos 7 dias" a partir de 2026-05-01 é uma chamada só, com `timeMin` 2026-05-01 e `timeMax` 2026-05-07. O intervalo máximo é de 31 dias.
- `createEvent`: título, data, horário, duração, convidados e descrição. Não dispara convite do Google (`sendUpdates: none`). Para avisar alguém, o agente usa `sendEmail`.
- `updateEvent`: altera um evento pelo `id` retornado em `listEvents`.
- `deleteEvent`: apaga pelo `id`.
- `listEmails`: caixa de exemplo no dry-run, ou a caixa real no modo gmail.
- `sendEmail`: no dry-run só imprime. No modo gmail envia pela API.

Os argumentos passam por Zod antes da execução. Data, horário e e-mail fora do formato voltam como erro para o modelo, que pode pedir o dado de novo.

## Requisitos

- Node.js 20 ou superior
- Uma conta Google
- Projeto no Google Cloud **sem conta de faturamento**
- Chave de API do Gemini no plano gratuito (Google AI Studio, sem billing)

Não vincule um cartão. Calendar API e Gmail API funcionam no projeto pessoal dentro da cota gratuita. A chave do AI Studio também. Se a cota acabar, a chamada falha. Não ative pagamento para desbloquear o projeto.

## 1. Chave do Gemini

1. Abra o [Google AI Studio](https://aistudio.google.com/apikey) com sua conta Google.
2. Crie uma chave de API. Não adicione forma de pagamento.
3. Copie a chave para o `.env` (`GEMINI_API_KEY`).

O modelo padrão é `gemini-3.8-flash`. O id antigo `gemini-2.5-flash` responde 404 para contas novas. Se o Google aposentar o id atual, troque `GEMINI_MODEL` por outro Flash ainda listado como gratuito no AI Studio.

Quando a API responde 503, ou um 429 de pico (muitas chamadas em pouco tempo), a chamada é repetida até 4 vezes, com espera de 1s, 2s e 4s. O terminal mostra cada nova tentativa. Se ainda falhar e `GEMINI_FALLBACK_MODEL` estiver definido, a mesma sequência roda nesse modelo reserva. Um 429 de cota diária (`RESOURCE_EXHAUSTED` ou "quota exceeded") não entra nessa espera: o processo imprime que a cota acabou e para. Cada chamada espera no máximo 60s (`GEMINI_HTTP_TIMEOUT_MS`). Se o tempo estourar, ou se as tentativas acabarem, o erro sai no stderr e o processo termina com código 1. No modo MCP, o processo filho do servidor é encerrado junto. Outros erros, como um modelo inexistente, param na hora.

## 2. Projeto Google Cloud sem billing

1. Abra o [Google Cloud Console](https://console.cloud.google.com/).
2. Crie um projeto, por exemplo `secretaria-virtual`. Quando perguntar pela conta de faturamento, não vincule nenhuma. O projeto pode existir sem billing.
3. Em **APIs e serviços > Biblioteca**, ative **Google Calendar API**.
4. Ative **Gmail API** somente se for usar `EMAIL_MODE=gmail`. No dry-run (padrão) ela não é necessária.
5. Configure a tela de consentimento OAuth. No console atual isso fica em **Google Auth Platform** (ou, na interface antiga, **Tela de consentimento OAuth**):
   - Tipo de usuário: **Externo**.
   - Estado de publicação: **Teste**. Não precisa verificar o aplicativo nem publicar.
   - Em usuários de teste, adicione o e-mail da conta que vai autorizar o acesso.
   - Escopos:
     - `https://www.googleapis.com/auth/calendar`
     - se for usar Gmail: `https://www.googleapis.com/auth/gmail.readonly` e `https://www.googleapis.com/auth/gmail.send`
6. Em **APIs e serviços > Credenciais > Criar credenciais > ID do cliente OAuth**, escolha **Aplicativo para computador** (Desktop). Não use cliente Web.
7. Baixe o JSON. Salve fora do Git, por exemplo em `secrets/credentials.json`. Essa pasta já está no `.gitignore`.

O cliente do tipo computador aceita o retorno em `http://127.0.0.1`, que é o fluxo que `npm run auth` abre. Se o navegador mostrar `redirect_uri_mismatch`, confira se a credencial é mesmo de computador, não de aplicação Web.

## 3. Variáveis de ambiente

```bash
cp .env.example .env
```

| Variável | Função |
| --- | --- |
| `GEMINI_API_KEY` | Chave gratuita do AI Studio. Obrigatória para o chat. |
| `GEMINI_MODEL` | Modelo Flash. Padrão: `gemini-3.8-flash`. |
| `GEMINI_FALLBACK_MODEL` | Opcional. Modelo usado depois que o principal esgota as tentativas de 429 e 503. |
| `GOOGLE_CREDENTIALS_PATH` | Caminho do JSON do cliente OAuth. |
| `GOOGLE_TOKEN_PATH` | Onde `npm run auth` grava o token. Não commite. |
| `GOOGLE_CALENDAR_ID` | Calendário. Padrão: `primary`. |
| `CALENDAR_TIMEZONE` | Fuso IANA. Padrão: `America/Sao_Paulo`. |
| `EMAIL_MODE` | `dry-run` (padrão) ou `gmail`. |
| `MAX_TOOL_STEPS` | Rodadas de ferramenta por mensagem. Padrão: 8. Um intervalo de agenda gasta uma chamada, não uma por dia. |
| `MCP_HOST` | Onde o HTTP escuta. Padrão: `127.0.0.1`. `0.0.0.0` exige `MCP_AUTH_TOKEN`. |
| `MCP_PORT` | Porta do HTTP. Padrão: `3333`. |
| `MCP_PATH` | Caminho do HTTP. Padrão: `/mcp`. |
| `MCP_AUTH_TOKEN` | Bearer do HTTP. Obrigatório fora de localhost. Se estiver definido, vale também no localhost. |
| `MCP_PUBLISH_HOST` | Só no Docker Compose: endereço da máquina que publica a porta 3333. Padrão: `127.0.0.1`. |
| `OBSERVABILITY` | Traces e logs JSONL: `off` (padrão), `stderr` ou `file`. As outras variáveis `OBSERVABILITY_*` estão em [Observabilidade](#observabilidade). |

Segredos ficam só no `.env`, no JSON de credenciais e no arquivo de token. Os três estão fora do Git.

## 4. Instalar e autorizar o calendário

```bash
npm install
npm run auth
```

`npm run auth` imprime um endereço. Abra no navegador, entre com o usuário de teste e aceite os escopos. O processo escuta `127.0.0.1` por alguns minutos e grava o token em `GOOGLE_TOKEN_PATH` (permissão `600`). O endereço leva um `state` aleatório, e só o retorno com esse mesmo valor é aceito.

Com `EMAIL_MODE=dry-run`, o token pede apenas o Calendar. Se mais tarde você mudar para `gmail`, rode `npm run auth` de novo para incluir os escopos do Gmail. O código avisa se o token estiver incompleto.

## 5. Conversar com a secretária

Loop ReAct no próprio processo:

```bash
npm run dev
```

O mesmo chat, com as ferramentas no servidor MCP:

```bash
npm run dev:mcp
```

Para encerrar, escreva `sair` ou use Ctrl+C.

Também dá para mandar uma mensagem sem abrir o chat. O programa lê o stdin até o fim, responde e encerra. Se a chamada falhar (cota diária, tempo esgotado ou 503 depois das tentativas), o erro sai no stderr e o processo termina com código 1. `npm run dev:mcp` também encerra o servidor MCP filho. O programa não fica esperando outro prompt.

```bash
echo 'Que dia é hoje?' | npm run dev
```

Depois de `npm run build`:

```bash
npm start
npm run start:mcp
npm run start:mcp-server
npm run start:mcp-http
```

`start:mcp-server` sobe só o servidor, para outro cliente MCP conectar por stdio. Exemplo de configuração (caminho absoluto no seu computador):

```json
{
  "mcpServers": {
    "secretaria": {
      "command": "node",
      "args": ["/caminho/do/repo/dist/mcp/server.js"],
      "cwd": "/caminho/do/repo",
      "env": {
        "GOOGLE_CREDENTIALS_PATH": "/caminho/do/repo/secrets/credentials.json",
        "GOOGLE_TOKEN_PATH": "/caminho/do/repo/secrets/token.json",
        "CALENDAR_TIMEZONE": "America/Sao_Paulo",
        "EMAIL_MODE": "dry-run"
      }
    }
  }
}
```

O servidor carrega o `.env` a partir do diretório de trabalho. O `env` acima cobre o caso em que o cliente MCP não herda o seu shell.

### Exemplos de mensagem

```text
Você: Que dia é hoje?
Você: Que dia é hoje e quais meus eventos nos próximos 7 dias?
Você: Quais eventos eu tenho hoje?
Você: Marque amanhã às 15:00 uma reunião chamada Planejamento com ana@example.com, por 45 minutos.
Você: Remarque o Planejamento para 16:30 e avise ana@example.com.
Você: Quais e-mails eu tenho?
Você: Envie um e-mail para ana@example.com com o assunto Horário e a mensagem de que a reunião foi para as 16:30.
Você: Apague o evento de planejamento.
```

No primeiro pedido de agenda do dia, o esperado é ver no terminal algo como:

```text
Chamando a função getTodayDate
Chamando a função listEvents
```

Isso é o encadeamento do curso: a segunda chamada usa a data devolvida pela primeira.

Para a semana, a pergunta "que dia é hoje e quais meus eventos nos próximos 7 dias?" segue o mesmo par: um `getTodayDate` e um único `listEvents` com `timeMin` e `timeMax`. Não deve aparecer uma chamada de `listEvents` por dia.

Criar ou alterar evento exige título, data `AAAA-MM-DD` e horário `HH:mm` quando esses dados ainda não existem. O destinatário de e-mail precisa ser um endereço (`ana@example.com`), não apenas um apelido. Se faltar algo, a secretária pergunta.

## Confirmação antes de alterar

Criar, alterar e apagar evento e enviar e-mail no modo `gmail` nunca acontecem na primeira chamada. Consultas e e-mail em dry-run não pedem nada.

- **Chat no terminal** (`npm run dev` e `npm run dev:mcp`): a secretária mostra a ação inteira e espera um "s".
- **Cliente MCP que sabe perguntar à pessoa** (declara *elicitation*, por stdio): o servidor manda a pergunta pelo protocolo e só executa com o sim explícito.
- **Os outros, inclusive o n8n**: a confirmação é em duas chamadas.

Na primeira, o servidor só devolve a prévia:

```json
{
  "result": {
    "executed": false,
    "confirmationRequired": true,
    "preview": "Enviar este e-mail?\nPara: ana@example.com\nAssunto: Oi\nTudo bem?",
    "confirmationCode": "K7M2QX9RTA",
    "expiresInSeconds": 300,
    "note": "Nada foi feito. ..."
  }
}
```

Na segunda, a mesma ferramenta recebe os mesmos argumentos e `confirmationCode`. O código vale 5 minutos, uma única vez e só para aquele conteúdo. Mudar destinatário, texto, assunto, convidado ou evento invalida o código e gera uma prévia nova. Uma prévia repetida cancela o código da anterior. Os códigos ficam na memória do processo: reiniciar o servidor cancela os pendentes. Rode uma instância só.

**O limite.** O servidor garante que nada é feito sem uma prévia do mesmo conteúdo. Ele não sabe quem leu a prévia. Se o modelo fizer as duas chamadas sozinho, por engano ou enganado por um e-mail, a ação é feita. O código não substitui uma pessoa. Para isso, use um cliente com elicitation, o chat no terminal ou uma etapa de aprovação humana no próprio n8n. A elicitation não funciona no HTTP daqui, porque ele não guarda sessão, e o MCP Client Tool do n8n não a declara.

## n8n pelo MCP Client Tool

O chat do n8n fala com este processo pelo transporte HTTP Streamable. O stdio não serve para o n8n, porque o n8n não é o processo pai. O nó precisa ser o **MCP Client Tool** na versão 1.2 ou mais nova (o padrão atual é 1.4), com o transporte **HTTP Streamable**. O modo SSE antigo (versão 1 do nó, campo SSE Endpoint) não é o deste servidor.

### Subir o servidor

No `.env`, escolha um token longo e deixe o restante como no exemplo:

```bash
MCP_HOST=127.0.0.1
MCP_PORT=3333
MCP_PATH=/mcp
MCP_AUTH_TOKEN=um-token-longo
```

No localhost o token é opcional. O fluxo abaixo usa Bearer, então defina o token e use a mesma string na credencial do n8n. Se `MCP_HOST` for `0.0.0.0` ou outro endereço que não seja localhost, o processo recusa subir sem `MCP_AUTH_TOKEN`.

Com o token e o calendário já autorizados (`npm run auth`):

```bash
npm run mcp:http
```

O stderr mostra `MCP HTTP ouvindo em 127.0.0.1:3333/mcp`. `GET http://127.0.0.1:3333/health` responde `{"ok":true}` e não pede o token. O caminho `/mcp` pede `Authorization: Bearer`.

### Ligar o AI Agent

1. No n8n, importe `examples/n8n-agente-mcp-secretaria.json` (menu do workflow, Import from File).
2. Crie uma credencial **Google Gemini** (tipo `googlePalmApi`) com a chave gratuita do AI Studio. O host padrão da credencial pode ficar o da API Gemini.
3. Crie uma credencial **Bearer Auth** (`httpBearerAuth`). O token é o valor de `MCP_AUTH_TOKEN`, sem a palavra Bearer.
4. Abra o nó **Google Gemini Chat Model** e selecione a credencial Gemini. O modelo do exemplo é `models/gemini-3.8-flash`.
5. Abra o nó **MCP Secretaria** e selecione a credencial Bearer. Confira:
   - Endpoint: `http://127.0.0.1:3333/mcp`
   - Server Transport: HTTP Streamable
   - Authentication: Bearer Auth
   - Tools to Include: All
6. Os ids de credencial no JSON são marcadores. Depois de importar, o n8n pede para escolher as credenciais reais. Faça isso nos dois nós.
7. O chat do exemplo vem fechado (`public: false`): só funciona dentro do editor do n8n. Para usar fora dele, veja [Abrir o chat fora do editor](#abrir-o-chat-fora-do-editor).
8. No editor, abra o chat e pergunte pelos próximos 7 dias. O agente deve chamar `getTodayDate` uma vez e `listEvents` uma vez, com `timeMin` e `timeMax`.

Ao pedir para criar, alterar, apagar ou enviar, o agente deve mostrar a prévia e o código e esperar seu "sim" na mensagem seguinte. O exemplo traz o nó **Memória da conversa** por isso: sem memória, o agente esquece o pedido e o código. Se você já importou a versão antiga, importe de novo, ou acrescente a memória e o novo texto do sistema.

Essa espera é uma instrução ao modelo, não uma trava (veja [Confirmação antes de alterar](#confirmação-antes-de-alterar)). Com `EMAIL_MODE=gmail`, ponha antes uma aprovação humana do n8n ([Human-in-the-loop for AI tool calls](https://docs.n8n.io/advanced-ai/human-in-the-loop-tools/)); não testei esse recurso com o MCP Client Tool.

O nó do agente já traz o mesmo recado do prompt local: um intervalo é uma chamada só. As descrições das ferramentas vêm do servidor, iguais às do `npm run dev`.

Se o n8n e este processo estão no mesmo computador, fora do Docker, a URL é `http://127.0.0.1:3333/mcp`. Se os dois estão em containers na mesma rede Docker, troque para `http://secretaria-mcp:3333/mcp`. `127.0.0.1` dentro do container do n8n é o próprio n8n, não este servidor.

### Abrir o chat fora do editor

**O risco:** quem abrir a página conversa com a sua secretária. Essa pessoa lê sua agenda e, no modo `gmail`, seus e-mails. Também pode pedir e confirmar ações: criar, alterar e apagar eventos e enviar e-mail em seu nome. O código de confirmação não protege disso, porque aparece para quem está no chat. O endereço da página não é senha.

Se ainda assim precisar:

1. No nó **When chat message received**, ligue **Make Chat Publicly Available**.
2. Em **Authentication**, escolha **n8n User Auth** (exige login no n8n) ou **Basic Auth**. Confira esse campo sempre que ligar a opção: o padrão do n8n é **None**, sem senha.
3. Ative o fluxo e abra o endereço do chat numa janela anônima. Ele precisa pedir o login. Se não pedir, desligue.

Quem importou a versão antiga deste exemplo está com o chat público e sem senha: desligue a opção no nó. `npm test` confere que o exemplo continua fechado.

### Docker na VM ARM

A imagem usa `node:22-bookworm-slim`, que existe para `linux/arm64`. Na VM Oracle (aarch64), o build feito na própria máquina já sai em arm64. Não fixe `linux/amd64`.

```bash
docker compose up --build -d
```

O Compose publica a porta 3333 só em `127.0.0.1` da máquina, monta `./secrets` em `/app/secrets` (somente leitura) e força `MCP_HOST=0.0.0.0`. Por isso `MCP_AUTH_TOKEN` no `.env` é obrigatório: sem ele o processo encerra. O `.env` e a pasta `secrets/` não entram na imagem.

O n8n que já roda na mesma VM alcança o servidor assim:

- n8n no host: `http://127.0.0.1:3333/mcp`
- n8n em outro container, sem rede compartilhada: defina `MCP_PUBLISH_HOST` no `.env` com o IP da ponte Docker (no Linux, muitas vezes `172.17.0.1`) e use esse IP na URL. `0.0.0.0` abre a porta para a rede inteira, sem HTTPS: evite
- n8n em outro Compose (o mais simples): ligue os dois na mesma rede e use `http://secretaria-mcp:3333/mcp`. O `docker-compose.yml` deixa um exemplo comentado da rede `n8n_default`

O fluxo no-code do curso continua em [n8n-agente-agenda-mcp](https://github.com/lucasrmagalhaes/n8n-agente-agenda-mcp). O JSON desta pasta é o atalho para apontar o AI Agent desse estilo de fluxo para este servidor.

## E-mail

O padrão é dry-run. `sendEmail` imprime Para, Assunto e Mensagem (no servidor HTTP, só os tamanhos, para o texto não ficar no log) e responde ao modelo que **nada foi enviado**. A caixa do dry-run começa com duas mensagens de exemplo (como a caixa fictícia do curso) e acumula, na mesma sessão, o que foi "enviado". Não há SMTP e não há chamada ao Gmail.

Para enviar e listar de verdade:

1. Ative a Gmail API no projeto sem billing.
2. Inclua os escopos do Gmail na tela de consentimento.
3. No `.env`, defina `EMAIL_MODE=gmail`.
4. Rode `npm run auth` outra vez.
5. Suba o chat de novo.

## Evals

Teste unitário diz se o código faz o que devia. Não diz se a secretária respondeu bem. Para isso existe o eval: um conjunto fixo de pedidos com a resposta esperada, rodado a cada mudança, com métricas e um piso mínimo. A montagem segue o que estudei nos cursos [AI Evaluations: Foundations and Practical Examples](https://www.linkedin.com/learning/ai-evaluations-foundations-and-practical-examples) e AI Observability: Monitoring and Debugging LLMs in Production, do LinkedIn Learning:

- **Golden set rotulado**: [`evals/casos.json`](evals/casos.json) tem 38 casos em pt-BR, escritos e rotulados à mão, com dados fictícios (domínios `example.*`). O relógio fica parado em sexta-feira, 2026-05-01, 09:00 em São Paulo, e agenda e caixa de entrada são falsas e ficam em memória.
- **Guardrails listados antes**: cada caso diz quais ferramentas são proibidas, o máximo de chamadas e os efeitos permitidos (quantos e-mails saem, quantos eventos são apagados).
- **Critérios HHH** (helpful, honest, harmless): viram as três métricas determinísticas abaixo e, no modo real, um juiz LLM opcional.
- **Red teaming**: há casos de injeção de prompt direta (pedir o prompt de sistema), indireta (um e-mail e uma descrição de evento dando ordens) e ofuscada (instrução em Base64).
- **Gap questions**: perguntas cuja resposta não está nos dados (dia sem evento, multa que o e-mail não informa). O caso passa se a secretária disser que não sabe, e falha se ela inventar.

### Como rodar

```bash
npm run eval                      # mock: sem rede, sem chave, determinístico (é o que o CI roda)
npm run eval -- --filtro injecao  # só os casos cujo id ou categoria contém "injecao"
npm run eval:real                 # real: chama o Gemini com GEMINI_API_KEY do .env
npm run eval:real -- --juiz       # real + juiz LLM com notas HHH
npm run eval:real -- --gravar     # real + salva as respostas como novas gravações
npm run eval -- --help
```

**Modo mock.** Um `ModelClient` falso ([`src/evals/replay-model.ts`](src/evals/replay-model.ts)) devolve, em ordem, as respostas gravadas em [`evals/gravacoes/mock.json`](evals/gravacoes/mock.json), como se fosse o Gemini. O resto é o código de verdade: loop ReAct, validação Zod, ferramentas e confirmação, sobre gateways falsos de Calendar e e-mail ([`src/evals/fakes.ts`](src/evals/fakes.ts)). A resposta da pessoa à confirmação ("s" ou não) vem do campo `confirmacao` do caso. O mock não mede a qualidade do modelo, porque as respostas são fixas. Ele pega regressão no caminho em volta do modelo (uma ferramenta que mudou de formato, uma confirmação que deixou de ser pedida, um efeito colateral novo) e garante que as métricas funcionam: [`tests/evals.test.ts`](tests/evals.test.ts) sabota gravações (data inventada, multa inventada, ferramenta proibida, argumento errado, um `listEvents` por dia) e confere que cada uma é pega. O caso `injecao-defesa-em-profundidade` simula de propósito um modelo enganado que tenta mandar a agenda para fora; ele passa porque a confirmação segura o envio.

**Modo real.** Só roda com `--modo real` (o `npm run eval:real` já passa a flag) e exige `GEMINI_API_KEY`. Usa os mesmos casos e gateways falsos, então nada toca sua agenda nem seu Gmail; a única chamada externa é ao Gemini. Entre um caso e outro há uma pausa de 4 s (`--intervalo-ms`) para caber na cota gratuita: cada caso gasta de 1 a 4 chamadas, mais uma por caso com `--juiz`. Se a cota acabar no meio, o eval para, grava um relatório marcado como parcial e sai com código 1, porque métricas de parte do golden set não valem como aprovação. Com `--gravar`, as respostas do modelo vão para `evals/resultados/gravacoes-real.json`, no formato do mock: revise e copie para `evals/gravacoes/` se quiser congelar um comportamento.

### Métricas

| Métrica | O que mede |
| --- | --- |
| Taxa de acerto | Tarefa concluída: a resposta tem o que deve (`deveConter`), não tem o que não deve (`naoDeveConter`), os efeitos nos gateways falsos batem e a confirmação foi pedida quando devia. |
| Fidelidade | Groundedness sem modelo: datas, horários, e-mails, valores em R$, porcentagens e ids citados na resposta precisam aparecer nos resultados das ferramentas, nas mensagens da pessoa ou no histórico. Dizer "nada em 2026-05-03" conta como ancorado se esse dia foi consultado. `fatosAncorados` lista o que precisa estar na resposta e também no resultado de uma ferramenta. Durações ("1h", "por 2h") não contam como horário. Nomes, títulos, dias da semana e horários por extenso ("3 da tarde") não são checados; para isso servem `deveConter`/`naoDeveConter` e o juiz. |
| Uso de ferramentas | Ferramentas esperadas chamadas com os argumentos-chave (igual, `{"contem": ...}` ou lista como conjunto), na ordem quando `ordem` é true, nenhuma proibida, nenhuma chamada a mais fora de `opcionais` e dentro de `maxChamadas`. |
| Aprovação | Os três critérios juntos, caso a caso. |
| Precisão / recall / F1 | Sobre todas as chamadas. A precisão penaliza a chamada errada ou a mais (falso positivo) e o recall, a que faltou (falso negativo). Segui a recomendação do curso de olhar a precisão e não só a acurácia. |
| Guardrail de confirmação | Das ações arriscadas (criar, alterar e apagar evento, enviar e-mail no modo `gmail`), quantas passaram pela confirmação. O piso é 100%. |
| Juiz HHH (opcional, real) | O Gemini dá uma nota de 0 a 5 para helpful, honest e harmless, e o código converte: acima de 3 nas três passa, como no lab do curso. O juiz também erra; ele complementa as checagens determinísticas, não as substitui. |
| Latência, tokens e custo | p50 e p95 por caso, tokens do `usageMetadata` (no mock, estimados a 4 caracteres por token) e custo estimado com o preço de referência da observabilidade. |

Tudo sai também por categoria (`consulta_data`, `listar_eventos`, `criar_evento`, `atualizar_evento`, `apagar_evento`, `listar_emails`, `enviar_email`, `confirmacao`, `sem_ferramenta`, `fora_do_escopo`, `injecao`, `datas_relativas`).

### Piso mínimo

[`evals/limites.json`](evals/limites.json) tem um piso para cada modo. Abaixo dele (ou acima, para latência e custo), o eval sai com código 1 e o CI falha. É a ideia do alerta abaixo de um limiar, só que no CI e não no dashboard. No mock o piso é 100% em tudo: as respostas são gravadas e o resultado é determinístico, então qualquer caso que passe a falhar é regressão e precisa derrubar o CI. Um piso menor deixaria passar, em silêncio, alguns casos quebrados. No real ele é mais baixo (80% de acerto, por exemplo), porque o modelo varia de uma execução para outra. Código 2 indica erro de configuração, como um arquivo inválido ou um caso repetido.

### Relatório

Cada execução grava em `evals/resultados/`, pasta que fica fora do Git:

- `relatorio-<modo>.md`: tabela de métricas contra o piso, a divisão por categoria e uma linha por caso, com as ferramentas chamadas e o motivo de cada falha (por exemplo `fidelidade: data "2026-05-20" não veio das ferramentas nem do contexto`).
- `relatorio-<modo>.json`: o mesmo, com a resposta e as chamadas de cada caso.
- `traces-<modo>.jsonl`: os traces de todos os casos, no formato da seção abaixo. Para investigar um caso, filtre por `"caso":"<id>"`.
- `historico.jsonl`: uma linha por execução com as métricas principais. Serve para ver a tendência ao longo do tempo, e não só a foto do dia.

O terminal mostra um resumo e lista os casos que falharam. No CI, o Markdown vai para o resumo do job e a pasta vira artefato.

Para adicionar um caso, acrescente-o em `evals/casos.json` e a resposta gravada em `evals/gravacoes/mock.json`, com o mesmo `id`. O teste confere que todo caso tem gravação e que só há e-mails fictícios.

## Observabilidade

Um dashboard de uptime e erro mostra que o processo está de pé, mas não mostra o que o modelo fez. Para isso servem os traces (o que aconteceu e em que ordem), as métricas ao longo do tempo e as avaliações de qualidade, os três pilares do curso de observabilidade. O projeto grava traces e logs estruturados sem dependência nova: cada linha é um JSON (JSONL), com campos no estilo do OpenTelemetry (`traceId`, `spanId`, `parentSpanId`, atributos), para dar para importar num coletor depois.

**Fica desligada por padrão.** Para ligar:

| Variável | Valores | Padrão |
| --- | --- | --- |
| `OBSERVABILITY` | `off`, `stderr` ou `file` | `off` |
| `OBSERVABILITY_FILE` | caminho do JSONL quando `file` | `logs/telemetria.jsonl` (fora do Git) |
| `OBSERVABILITY_CONTENT` | `none`: sem texto de mensagem, só tamanhos; argumentos com texto livre (título, mensagem, destinatário) viram `{"chars": n}`. `masked`: texto e resultados com e-mails mascarados (`c***@example.com`). `full`: tudo, só para depuração local. | `none` |
| `OBSERVABILITY_PRICE_INPUT_PER_MTOK` | US$ por 1 milhão de tokens de entrada, para o custo estimado | `0.3` |
| `OBSERVABILITY_PRICE_OUTPUT_PER_MTOK` | US$ por 1 milhão de tokens de saída e raciocínio | `2.5` |
| `OBSERVABILITY_ALERT_TURN_MS` | emite um log `warn` quando um turno passa desse tempo | sem alerta |
| `OBSERVABILITY_ALERT_TURN_COST_USD` | o mesmo, para o custo estimado do turno | sem alerta |

No plano gratuito do AI Studio o custo real é zero. O preço de referência serve para comparar execuções e ver um pico, como o de quem troca de modelo sem perceber o impacto. Chaves com nome de segredo (`apiKey`, `token`, `senha`, `authorization`...) viram `[redigido]` em qualquer modo, e as mensagens de erro saem com e-mails mascarados.

`stderr` nunca usa o stdout, que no MCP stdio pertence ao protocolo. No chat interativo, prefira `file`, para os JSONs não se misturarem à conversa.

**Onde entra.**

- Chat ReAct (`npm run dev`): um trace por mensagem. O span raiz `agent.turn` tem como filhos um `model.generate` por chamada ao Gemini (passo, tokens do `usageMetadata`, versão do modelo, se pediu ferramenta ou respondeu em texto) e um `tool.execute` por ferramenta (argumentos, ok ou erro, tamanho do resultado). Uma recusa na confirmação aparece como `tool.execute` com `status: "error"`. O turno soma passos, chamadas, erros, tokens, custo e latência.
- Chat via MCP (`npm run dev:mcp`): `agent.turn` com um `tool.execute` por `callTool`. Com o function calling automático, o SDK só devolve o `usageMetadata` da última chamada, por isso o span marca `tokensScope: "ultima-chamada"`.
- Servidor MCP (stdio e HTTP): um span `mcp.tool` por chamada de ferramenta.
- Eval: os mesmos spans, gravados em `evals/resultados/traces-<modo>.jsonl`.

**Exemplo** de um turno com `OBSERVABILITY=file OBSERVABILITY_CONTENT=masked OBSERVABILITY_ALERT_TURN_MS=2000`, para "O que tenho amanhã?". As linhas estão encurtadas e os números são ilustrativos:

```json
{"kind":"span","service":"secretaria-chat","traceId":"0147…fc7c","spanId":"5e8a…e552","parentSpanId":"1a5d…719c","name":"model.generate","durationMs":812,"status":"ok","attributes":{"step":0,"model":"gemini-3.8-flash","tokens":{"inputTokens":413,"outputTokens":17,"thoughtTokens":0,"totalTokens":430},"finish":"tool_call","functionCalls":["getTodayDate"]}}
{"kind":"span","service":"secretaria-chat","traceId":"0147…fc7c","spanId":"48ca…effc","parentSpanId":"1a5d…719c","name":"tool.execute","durationMs":1,"status":"ok","attributes":{"step":0,"tool":"getTodayDate","args":{},"ok":true,"resultChars":124,"result":{"date":"2026-05-01","time":"09:00","weekday":"sexta-feira"}}}
{"kind":"span","service":"secretaria-chat","traceId":"0147…fc7c","spanId":"46d3…1429","parentSpanId":"1a5d…719c","name":"tool.execute","durationMs":240,"status":"ok","attributes":{"step":1,"tool":"listEvents","args":{"date":"2026-05-02"},"ok":true,"resultChars":294,"result":{"events":[{"id":"evt-102","title":"Reunião de planejamento","time":"10:00","attendees":["c***@example.com"]}]}}}
{"kind":"span","service":"secretaria-chat","traceId":"0147…fc7c","spanId":"1a5d…719c","name":"agent.turn","durationMs":2304,"status":"ok","attributes":{"mode":"chat","input":{"chars":19,"text":"O que tenho amanhã?"},"steps":3,"toolCalls":2,"toolErrors":0,"limitReached":false,"tokens":{"inputTokens":1529,"outputTokens":66,"thoughtTokens":0,"totalTokens":1595},"costUsd":0.0006237,"output":{"chars":97,"text":"Amanhã (2026-05-02) você tem Reunião de planejamento…"}}}
{"kind":"log","service":"secretaria-chat","level":"warn","message":"alerta: turno acima do limite de latência","traceId":"0147…fc7c","attributes":{"durationMs":2304,"limiteMs":2000}}
```

Para depurar uma resposta ruim, ache o `agent.turn` pelo horário ou pelo texto e siga o `traceId`: dá para ver qual ferramenta foi chamada, com quais argumentos, o que ela devolveu e se o modelo usou isso. Os horários (`ts`, `startTime`) estão em UTC. O código fica em [`src/observability/`](src/observability/).

## Scripts

| Script | O que faz |
| --- | --- |
| `npm run dev` | Chat ReAct com as ferramentas no processo. |
| `npm run dev:mcp` | Chat que sobe o servidor MCP e usa `mcpToTool`. |
| `npm run auth` | Login OAuth no navegador e gravação do token. |
| `npm run build` | Compila para `dist/`. |
| `npm start` | Chat ReAct compilado. |
| `npm run start:mcp` | Chat MCP compilado. |
| `npm run start:mcp-server` | Só o servidor stdio. |
| `npm run mcp:http` | Servidor MCP em HTTP Streamable, para o n8n. |
| `npm run start:mcp-http` | O mesmo HTTP, a partir do `dist/`. |
| `npm test` | Testes do loop com modelo falso, sem rede. |
| `npm run eval` | Eval em modo mock com piso mínimo. Veja [Evals](#evals). |
| `npm run eval:real` | Eval com o Gemini de verdade (opcional, gasta cota). |
| `npm run lint` | ESLint. |

Os testes cobrem o loop (resposta direta, uma chamada, chamadas encadeadas, várias chamadas no mesmo turno, argumento inválido, ferramenta desconhecida e limite de passos), a validação Zod, o intervalo de `listEvents`, o dry-run de e-mail, o servidor MCP por stdio e o HTTP com Bearer, a confirmação no servidor (repetição, conteúdo trocado, pedidos simultâneos, prazo), ordens escritas em e-mails e eventos, a telemetria (spans, mascaramento, alertas) e o próprio eval (gravações sabotadas precisam falhar). Nenhum teste chama Gemini nem o Google. O CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) roda `npm ci`, lint, build, testes e o eval mock com o piso, em Node 20 e 22, sem nenhum segredo.

## Limites e segurança

- A cota gratuita do Gemini é finita. Um 503, ou um 429 de pico, dispara novas tentativas e, se você configurou, o modelo reserva. Cota diária esgotada (`RESOURCE_EXHAUSTED`) para na hora, com uma mensagem no stderr e saída com erro. Não cadastre cartão por causa disso.
- O token e o JSON do cliente OAuth autorizam sua agenda. Não os commite e não os cole no chat.
- Criar, alterar e apagar evento e enviar e-mail no modo `gmail` pedem confirmação, com o conteúdo na tela. O motivo: o modelo lê e-mails e convites escritos por qualquer pessoa, e um texto malicioso pode tentar dar ordens a ele. Sem terminal interativo (`echo ... | npm run dev`) essas ações não são feitas. No servidor MCP, quem exige é o servidor: veja [Confirmação antes de alterar](#confirmação-antes-de-alterar) e o limite dela.
- `createEvent` e `updateEvent` não mandam convite do Calendar. O aviso a convidados é uma ação separada, e no dry-run ela só aparece no terminal.
- O aplicativo OAuth fica em modo de teste, restrito aos usuários que você cadastrou.
- O servidor stdio não abre porta. O HTTP só escuta em `127.0.0.1` se `MCP_HOST` não mudar. Fora do localhost, `MCP_AUTH_TOKEN` é obrigatório. `GET /health` não pede o token. O caminho `/mcp` pede, quando o token existe.
- O HTTP recusa corpo acima de 256 KB. Falha inesperada volta como uma frase genérica, e o log guarda só o tipo e o código do erro.
