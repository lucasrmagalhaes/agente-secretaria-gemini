import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitForAuthCode } from '../src/google/auth.js';

const STATE = 'state-deste-pedido';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** GET no retorno local, sem conexão reaproveitada. Repete enquanto o servidor ainda não escuta. */
async function callback(port: number, query: string, path = `/?${query}`): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await new Promise<number>((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        });
        request.on('error', reject);
      });
    } catch (error) {
      if (attempt >= 40) throw error;
      await sleep(25);
    }
  }
}

/** Timers que ainda seguram o processo aberto. */
const pendingTimers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

// Fica em primeiro: a contagem de timers ativos precisa começar sem sobra de outro teste.
test('depois do retorno nao sobra timer segurando o processo aberto', async () => {
  const port = await freePort();
  const before = pendingTimers();
  const pending = waitForAuthCode(port, STATE);
  assert.equal(await callback(port, `code=codigo-do-pedido&state=${STATE}`), 200);
  await pending;
  await sleep(400);
  assert.equal(pendingTimers(), before);
});

test('retorno sem o state do pedido nao conclui nem derruba a autorizacao', async () => {
  const port = await freePort();
  let settled = false;
  const pending = waitForAuthCode(port, STATE, 5000);
  pending.then(
    () => (settled = true),
    () => (settled = true),
  );

  assert.equal(await callback(port, 'code=codigo-de-fora'), 400);
  assert.equal(await callback(port, 'code=codigo-de-fora&state=outro-state'), 400);
  assert.equal(await callback(port, 'error=access_denied'), 400);
  assert.equal(await callback(port, 'error=access_denied&state=outro-state'), 400);
  await sleep(50);
  assert.equal(settled, false);

  assert.equal(await callback(port, `code=codigo-do-pedido&state=${STATE}`), 200);
  assert.equal(await pending, 'codigo-do-pedido');
});

test('caminho que nao forma URL recebe 400 e a espera continua', async () => {
  const port = await freePort();
  const pending = waitForAuthCode(port, STATE, 5000);
  assert.equal(await callback(port, '', '//'), 400);
  assert.equal(await callback(port, `code=codigo-do-pedido&state=${STATE}`), 200);
  assert.equal(await pending, 'codigo-do-pedido');
});

test('conexao aberta e calada nao segura o processo depois do login', async () => {
  const port = await freePort();
  const pending = waitForAuthCode(port, STATE, 5000);
  assert.equal(await callback(port, 'code=codigo-de-fora'), 400);
  const idle = net.connect(port, '127.0.0.1');
  idle.on('error', () => undefined);
  await new Promise((resolve) => idle.once('connect', resolve));
  const closed = new Promise((resolve) => idle.once('close', () => resolve('fechada')));
  assert.equal(await callback(port, `code=codigo-do-pedido&state=${STATE}`), 200);
  await pending;
  assert.equal(await Promise.race([closed, sleep(2000, 'aberta')]), 'fechada');
  idle.destroy();
});

test('recusa que traz o state do pedido encerra a espera com erro', async () => {
  const port = await freePort();
  const pending = waitForAuthCode(port, STATE, 5000);
  const refused = assert.rejects(pending, /Autorizacao recusada: access_denied/);
  assert.equal(await callback(port, `error=access_denied&state=${STATE}`), 400);
  await refused;
});

test('sem retorno, a espera termina pelo tempo limite', async () => {
  const port = await freePort();
  await assert.rejects(waitForAuthCode(port, STATE, 60), /Tempo esgotado/);
});
