import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { eq } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { db } from '../src/common/database.ts';
import { categories, mcpConnections, mcpDrafts, transactions, users, wallets } from '../src/db/schema/index.ts';
import { hashToken } from '../src/modules/mcp/service.ts';
import { generateAccessToken } from '../src/utils/jwt.ts';

const database = new URL(process.env.DATABASE_URL ?? '');
const base = 'http://127.0.0.1:' + (process.env.PORT ?? '5500');
if (process.env.NODE_ENV !== 'test' || process.env.ENABLE_LOCAL_MCP !== 'true'
  || !['127.0.0.1', 'localhost'].includes(database.hostname)
  || database.pathname !== '/g_finance_mcp_test') throw new Error('Use the isolated g_finance_mcp_test database.');

const A = randomUUID(), B = randomUUID();
const W = randomUUID(), foreignWallet = randomUUID(), expense = randomUUID(), income = randomUUID(), foreignCategory = randomUUID();
let connection: string, webA: string, webB: string, token: string, limited: string;
const client = new Client({ name: 'integration-test', version: '1' });
const date = '2026-12-21';
const input = { walletId: W, categoryId: expense, type: 'expense', amount: '35000', transactionDate: date };
const wallet = async () => (await db.select().from(wallets).where(eq(wallets.id, W)))[0]!;

async function authenticate(userId: string, canReadHistory: boolean, canDraft: boolean, expired = false) {
  const value = 'gfm_' + randomBytes(32).toString('hex');
  const [row] = await db.insert(mcpConnections).values({ userId, tokenHash: hashToken(value),
    canReadHistory, canDraft, expiresAt: new Date(Date.now() + (expired ? -1000 : 3600_000)) }).returning();
  return { token: value, id: row!.id };
}

async function call(path: string, bearer: string, body?: object) {
  const res = await fetch(base + '/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const tool = (name: string, body: object, bearer = token) => call('/mcp-tools/' + name, bearer, body);
const review = (id: string, bearer = webA, action?: string) =>
  call('/mcp-drafts/' + id + (action ? '/' + action : ''), bearer, action ? {} : undefined);

async function draft(data: object = input) {
  const r = await tool('draft_transaction', data);
  expect(r.status).toBe(200);
  return r.body.id as string;
}

beforeAll(async () => {
  await db.insert(users).values([A, B].map(id => ({ id, email: id + '@example.test', name: 'Dummy', passwordHash: 'not a login password' })));
  await db.insert(wallets).values([
    { id: W, userId: A, name: 'Test wallet', balance: '100000', balanceBaseline: '100000' },
    { id: foreignWallet, userId: B, name: 'Private wallet' },
  ]);
  await db.insert(categories).values([
    { id: expense, userId: A, name: 'Test expense', type: 'expense' },
    { id: income, userId: A, name: 'Test income', type: 'income' },
    { id: foreignCategory, userId: B, name: 'Private category', type: 'expense' },
  ]);
  ({ token, id: connection } = await authenticate(A, true, true));
  limited = (await authenticate(A, false, false)).token;
  webA = await generateAccessToken({id:A, name:'Dummy', email:A + '@example.test'});
  webB = await generateAccessToken({id:B, name:'Dummy', email:B + '@example.test'});
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/modules/mcp/stdio.ts'],
    env: { G_FINANCE_MCP_TOKEN: token, G_FINANCE_MCP_API: base }, stderr: 'inherit' }));
});

afterAll(async () => {
  await client.close();
  for (const id of [A, B]) {
    await db.delete(transactions).where(eq(transactions.userId, id));
    await db.delete(users).where(eq(users.id, id));
  }
  await db.$client.end();
});

test('MCP stdio lists tools and shows only the connected account wallet and category', async () => {
  expect((await client.listTools()).tools.map((item) => item.name)).toContain('draft_transaction');
  const result = await client.callTool({ name: 'list_wallets', arguments: {} });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual({ wallets: [{ id: W, name: 'Test wallet', currency: 'IDR' }] });
  expect((await tool('list_categories', { type: 'expense' })).body.categories).toEqual([{ id: expense, name: 'Test expense', type: 'expense' }]);
});

test('wrong scopes and credential types cannot read history or write', async () => {
  expect((await tool('list_transactions', { startDate: date, endDate: date }, limited)).status).toBe(403);
  expect((await tool('draft_transaction', input, limited)).status).toBe(403);
  expect((await tool('list_wallets', {}, webA)).status).toBe(401);
  expect((await tool('list_wallets', {}, (await authenticate(A, true, true, true)).token)).status).toBe(401);
});

test('validates inputs and rejects foreign wallet and category', async () => {
  for (const body of [{ ...input, walletId: foreignWallet }, { ...input, categoryId: foreignCategory },
    { ...input, transactionDate: '2026-02-30' }, { ...input, amount: '0' },
    { ...input, type: 'income' }, { ...input, userId: B }]) {
    expect((await tool('draft_transaction', body)).status).toBe(422);
  }
});

test('draft cannot be confirmed by MCP or another account; concurrent confirmation is idempotent', async () => {
  const proposed = await client.callTool({ name: 'draft_transaction', arguments: input });
  expect(proposed.isError).not.toBe(true);
  const summary = proposed.structuredContent as { id: string; reviewUrl: string };
  const id = summary.id;
  expect(summary.reviewUrl).toBe('http://localhost:3000/app/mcp-drafts/' + id);
  expect((await wallet()).balance).toBe('100000.00');
  expect((await db.select().from(transactions).where(eq(transactions.userId, A))).length).toBe(0);
  expect((await review(id, webB)).status).toBe(404);
  expect((await review(id, webB, 'confirm')).status).toBe(404);
  expect((await review(id, token, 'confirm')).status).toBe(401);
  expect((await tool('get_transaction_status', { draftId: id }, (await authenticate(B, true, true)).token)).status).toBe(404);
  const [first, retry] = await Promise.all([review(id, webA, 'confirm'), review(id, webA, 'confirm')]);
  expect(first.status).toBe(200);
  expect(retry.body.transactionId).toBe(first.body.transactionId);
  expect(first.body.status).toBe('saved');
  expect((await wallet()).balance).toBe('65000.00');
  expect((await db.select().from(transactions).where(eq(transactions.userId, A))).length).toBe(1);
  expect((await tool('get_transaction_status', { draftId: id })).body.status).toBe('saved');
});

test('income appears in paginated history, cancellation and expiry do not affect the ledger', async () => {
  const received = await draft({ ...input, categoryId: income, type: 'income', amount: '5000.50' });
  expect((await review(received, webA, 'confirm')).status).toBe(200);
  expect((await wallet()).balance).toBe('70000.50');
  const cancelled = await draft();
  expect((await review(cancelled, webA, 'cancel')).body.status).toBe('cancelled');
  expect((await review(cancelled, webA, 'confirm')).status).toBe(409);
  const expired = await draft();
  await db.update(mcpDrafts).set({ expiresAt: new Date(0) }).where(eq(mcpDrafts.id, expired));
  expect((await review(expired, webA, 'confirm')).status).toBe(409);
  expect((await wallet()).balance).toBe('70000.50');
  const page = await tool('list_transactions', { startDate: date, endDate: date, limit: 1 });
  expect((page.body.transactions as unknown[]).length).toBe(1);
  expect(page.body.nextOffset).toBe(1);
  expect((await tool('list_transactions', { startDate: '2026-01-01', endDate: date })).status).toBe(422);
});

test('disabled wallet and revoked connection stop an existing draft', async () => {
  const id = await draft();
  await db.update(wallets).set({ isActive: false }).where(eq(wallets.id, W));
  expect((await review(id, webA, 'confirm')).status).toBe(422);
  await db.update(wallets).set({ isActive: true }).where(eq(wallets.id, W));
  await db.update(mcpConnections).set({ revokedAt: new Date() }).where(eq(mcpConnections.id, connection));
  expect((await tool('list_wallets', {})).status).toBe(401);
  expect((await review(id, webA, 'confirm')).status).toBe(409);
  expect((await wallet()).balance).toBe('70000.50');
});

test('24-hour draft outlives token expiry and older drafts do not consume the short rate window', async () => {
  const owner = await authenticate(A, false, true);
  const issuedAt = Date.now();
  const first = await tool('draft_transaction', { ...input, amount: '1000' }, owner.token);
  expect(first.status).toBe(200);
  const id = first.body.id as string;
  const ttlMs = Date.parse(first.body.expiresAt as string) - issuedAt;
  expect(ttlMs).toBeGreaterThanOrEqual(24 * 60 * 60_000);
  expect(ttlMs).toBeLessThan(24 * 60 * 60_000 + 10_000);

  // Seed enough still-valid, earlier drafts to exceed the limit if it used the whole day.
  const [row] = await db.select().from(mcpDrafts).where(eq(mcpDrafts.id, id));
  await db.insert(mcpDrafts).values(Array.from({ length: 20 }, () => ({
    userId: A, connectionId: owner.id, input: row!.input, walletName: row!.walletName,
    categoryName: row!.categoryName, currency: row!.currency,
    expiresAt: new Date(issuedAt + 8 * 60 * 60_000),
  })));
  expect((await tool('draft_transaction', input, owner.token)).status).toBe(200);

  await db.insert(mcpDrafts).values(Array.from({ length: 18 }, () => ({
    userId: A, connectionId: owner.id, input: row!.input, walletName: row!.walletName,
    categoryName: row!.categoryName, currency: row!.currency, expiresAt: row!.expiresAt,
  })));
  expect((await tool('draft_transaction', input, owner.token)).status).toBe(429);

  // Test review when the draft is already hours old and the separate AI token is expired.
  await db.update(mcpDrafts).set({ expiresAt: new Date(issuedAt + 8 * 60 * 60_000) }).where(eq(mcpDrafts.id, id));
  await db.update(mcpConnections).set({ expiresAt: new Date(0) }).where(eq(mcpConnections.id, owner.id));
  expect((await tool('list_wallets', {}, owner.token)).status).toBe(401);
  expect((await review(id)).body.status).toBe('pending');
  const before = Number((await wallet()).balance);
  expect((await review(id, webA, 'confirm')).body.status).toBe('saved');
  expect(Number((await wallet()).balance)).toBe(before - 1000);
});
