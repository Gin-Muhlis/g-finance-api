import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { db } from '../src/common/database.ts';
import { mcpConnections, transactions, users, wallets, categories } from '../src/db/schema/index.ts';
import { eq } from 'drizzle-orm';
import { randomUUID, randomBytes } from 'node:crypto';
import { generateAccessToken } from '../src/utils/jwt.ts';
import { hashToken } from '../src/modules/mcp/service.ts';

const database = new URL(process.env.DATABASE_URL ?? '');
const api = 'http://127.0.0.1:' + (process.env.PORT ?? '5500');
const endpoint = new URL('/mcp', api);
const webOrigin = 'http://localhost:3000';
if (process.env.NODE_ENV !== 'test' || process.env.ENABLE_REMOTE_MCP !== 'true'
  || !['127.0.0.1', 'localhost'].includes(database.hostname)
  || database.pathname !== '/g_finance_mcp_test') throw new Error('Use the isolated g_finance_mcp_test database.');

const a = randomUUID(), b = randomUUID(), walletId = randomUUID(), categoryId = randomUUID();
const input = { walletId, categoryId, type: 'expense', amount: '35000', transactionDate: '2026-12-21' };
let jwtA: string, jwtB: string, local: string;
const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
async function rest(path: string, token: string, data?: unknown) {
  const response = await fetch(api + '/api' + path, { method: data === undefined ? 'GET' : 'POST',
    headers: { ...auth(token), 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: response.status, headers: response.headers, data: await response.json() as any };
}
async function issue(canReadHistory = false, canDraft = false, jwt = jwtA) {
  return rest('/mcp-settings/connections', jwt, { label: 'Dummy Claude', canReadHistory, canDraft });
}
async function mcp(token: string) {
  const client = new Client({ name: 'g-finance-remote-integration', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: auth(token) } }));
  return client;
}
const posted = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' };
beforeAll(async () => {
  await db.insert(users).values([a, b].map(id => ({ id, name: 'Dummy', email: id + '@example.test', passwordHash: 'not used' })));
  await db.insert(wallets).values([{ id: walletId, userId: a, name: 'Dummy wallet', balance: '100000', balanceBaseline: '100000' }, { userId: b, name: 'Other wallet' }]);
  await db.insert(categories).values({ id: categoryId, userId: a, name: 'Food', type: 'expense' });
  jwtA = await generateAccessToken({ id: a, email: a + '@example.test', name: 'Dummy' });
  jwtB = await generateAccessToken({ id: b, email: b + '@example.test', name: 'Other' });
  local = 'gfm_' + randomBytes(32).toString('hex');
  await db.insert(mcpConnections).values({ userId: a, tokenHash: hashToken(local), expiresAt: new Date(Date.now() + 3600_000) });
});
afterAll(async () => {
  for (const id of [a, b]) {
    await db.delete(transactions).where(eq(transactions.userId, id));
    await db.delete(users).where(eq(users.id, id));
  }
  await db.$client.end();
});

test('remote MCP rejects missing credentials, browser JWT, local token and untrusted origins', async () => {
  for (const token of ['', jwtA, local]) {
    const response = await fetch(endpoint, { ...posted, headers: { ...posted.headers, ...auth(token) } });
    expect(response.status).toBe(401);
  }
  const response = await fetch(endpoint, { ...posted, headers: { ...posted.headers, Origin: 'https://untrusted.example' } });
  expect(response.status).toBe(403);
  expect((await fetch(endpoint)).status).toBe(405);
});

test('owner mints a scoped token once, GET never returns credentials, other account cannot revoke', async () => {
  const credential = await issue();
  expect(credential.status).toBe(201);
  expect(credential.headers.get('cache-control')).toBe('no-store');
  expect(credential.data.token).toMatch(/^gfm_/);
  const config = await rest('/mcp-settings', jwtA);
  expect(config.data.endpoint).toBe(endpoint.href);
  expect(JSON.stringify(config.data)).not.toContain(credential.data.token);
  expect(config.data.connections[0].tokenHash).toBeUndefined();
  expect((await rest('/mcp-settings', jwtB)).data.connections).toEqual([]);
  expect((await rest('/mcp-settings/connections/' + credential.data.id + '/revoke', jwtB, {})).status).toBe(404);
  const client = await mcp(credential.data.token);
  try {
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(['list_wallets', 'list_categories']);
    const result = await client.callTool({ name: 'list_wallets', arguments: {} });
    expect(result.structuredContent).toEqual({ wallets: [{ id: walletId, name: 'Dummy wallet', currency: 'IDR' }] });
    expect((await rest('/mcp-tools/list_wallets', credential.data.token, {})).status).toBe(401);
    const large = await fetch(endpoint, { ...posted, headers: { ...posted.headers, ...auth(credential.data.token) },
      body: JSON.stringify({ data: 'x'.repeat(25 * 1024) }) });
    expect(large.status).toBe(413);
  } finally { await client.close(); }
});

test('remote draft appears only in owner inbox and requires owner confirmation; revoke blocks new requests and pending drafts', async () => {
  const credential = await issue(true, true);
  const { token, id: connectionId } = credential.data;
  const client = await mcp(token);
  try {
    const toolNames = (await client.listTools()).tools.map(t => t.name);
    expect(toolNames).toContain('draft_transaction');
    expect(toolNames).toContain('list_transactions');
    expect(toolNames).not.toContain('confirm_transaction');
    const first = await client.callTool({ name: 'draft_transaction', arguments: input });
    expect(first.isError).not.toBe(true);
    const draft = first.structuredContent as { id: string; reviewUrl: string };
    expect(draft.reviewUrl).toBe(webOrigin + '/app/mcp-drafts/' + draft.id);
    expect((await rest('/mcp-settings/drafts', jwtA)).data.drafts[0].id).toBe(draft.id);
    expect((await rest('/mcp-settings/drafts', jwtB)).data.drafts).toEqual([]);
    expect((await rest('/mcp-drafts/' + draft.id + '/confirm', token, {})).status).toBe(401);
    expect((await rest('/mcp-drafts/' + draft.id + '/confirm', jwtB, {})).status).toBe(404);
    expect((await rest('/mcp-drafts/' + draft.id + '/confirm', jwtA, {})).data.status).toBe('saved');
    const tx = await db.select().from(transactions).where(eq(transactions.userId, a));
    expect(tx).toHaveLength(1);
    expect(tx[0]!.amount).toBe('35000.00');
    const second = await client.callTool({ name: 'draft_transaction', arguments: input });
    const pendingId = (second.structuredContent as { id: string }).id;
    expect((await rest('/mcp-settings/connections/' + connectionId + '/revoke', jwtA, {})).status).toBe(200);
    expect((await rest('/mcp-drafts/' + pendingId + '/confirm', jwtA, {})).status).toBe(409);
    expect((await rest('/mcp-settings/drafts', jwtA)).data.drafts).toEqual([]);
    expect((await fetch(endpoint, { ...posted, headers: { ...posted.headers, ...auth(token) } })).status).toBe(401);
  } finally { await client.close(); }
});
