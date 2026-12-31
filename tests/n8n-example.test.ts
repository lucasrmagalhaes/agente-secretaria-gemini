import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

interface Node {
  type: string;
  parameters: Record<string, unknown>;
}
interface Workflow {
  active: boolean;
  nodes: Node[];
}

const example = JSON.parse(
  fs.readFileSync(new URL('../examples/n8n-agente-mcp-secretaria.json', import.meta.url), 'utf8'),
) as Workflow;

const CHAT = '@n8n/n8n-nodes-langchain.chatTrigger';
const MCP_CLIENT = '@n8n/n8n-nodes-langchain.mcpClientTool';

/** O que deixaria o exemplo aberto a quem não tem senha. Só aceita valor literal: expressão do n8n conta como aberta. */
function openings(workflow: Workflow): string[] {
  const found: string[] = [];
  if (workflow.active !== false) found.push('fluxo ativo');
  for (const { type, parameters } of workflow.nodes) {
    if (type === CHAT) {
      if (parameters.public !== false) found.push('chat público');
      if (parameters.authentication !== 'n8nUserAuth') found.push('chat sem login');
    } else if (type === MCP_CLIENT) {
      if (parameters.authentication !== 'bearerAuth') found.push('servidor sem token');
      if (!String(parameters.endpointUrl).startsWith('http://127.0.0.1:')) found.push('servidor fora da máquina');
    } else if (/webhook|trigger/i.test(type)) {
      found.push(`outra entrada: ${type}`);
    }
  }
  return found;
}

test('exemplo do n8n vem fechado: chat so no editor, servidor com token e nenhuma outra entrada', () => {
  assert.ok(example.nodes.some((node) => node.type === CHAT));
  assert.ok(example.nodes.some((node) => node.type === MCP_CLIENT));
  assert.deepEqual(openings(example), []);
});

test('a conferencia do exemplo acusa cada abertura', () => {
  const changed = (type: string, parameters: Record<string, unknown>): Workflow => ({
    ...example,
    nodes: example.nodes.map((node) =>
      node.type === type ? { ...node, parameters: { ...node.parameters, ...parameters } } : node,
    ),
  });
  assert.deepEqual(openings(changed(CHAT, { public: true })), ['chat público']);
  assert.deepEqual(openings(changed(CHAT, { public: '={{ true }}' })), ['chat público']);
  assert.deepEqual(openings(changed(CHAT, { authentication: 'none' })), ['chat sem login']);
  assert.deepEqual(openings(changed(MCP_CLIENT, { authentication: 'none' })), ['servidor sem token']);
  assert.deepEqual(openings({ ...example, active: true }), ['fluxo ativo']);
  const webhook = { type: 'n8n-nodes-base.webhook', parameters: {} };
  assert.deepEqual(openings({ ...example, nodes: [...example.nodes, webhook] }), ['outra entrada: n8n-nodes-base.webhook']);
});
