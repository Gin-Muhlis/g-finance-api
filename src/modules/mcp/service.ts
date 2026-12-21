import { and, asc, desc, eq, gt, gte, isNull, lte, or, count } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../../common/database.ts';
import { AppError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../../common/errors.ts';
import { categories, mcpConnections, mcpDrafts, transactions, users, wallets } from '../../db/schema/index.ts';
import type { DraftInput } from '../../db/schema/mcp.ts';
import { createTransactionInTransaction, resolveTransactionSelection } from '../transaction/service.ts';
import type { transactionList } from './contracts.ts';
import type { output } from 'zod';

type Connection = typeof mcpConnections.$inferSelect;
type Draft = typeof mcpDrafts.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const minute = 60_000;
const draftLifetime = 24 * 60 * minute;
const draftRateWindow = 15 * minute;

export const hashToken = (secret: string) => createHash('sha256').update(secret).digest('hex');

export async function connectionFor(token: string | undefined, remote = false) {
  if (!token || !/^Bearer gfm_[0-9a-f]{64}$/.test(token)) throw new UnauthorizedError();
  const [connection] = await db.select().from(mcpConnections).where(and(
    eq(mcpConnections.tokenHash, hashToken(token.slice(7))), eq(mcpConnections.remote, remote),
    isNull(mcpConnections.revokedAt), gt(mcpConnections.expiresAt, new Date()),
  )).limit(1);
  if (!connection) throw new UnauthorizedError();
  return connection;
}

export async function readWallets(userId: string) {
  return db.select({ id: wallets.id, name: wallets.name, currency: wallets.currency })
    .from(wallets).where(and(eq(wallets.userId, userId), eq(wallets.isActive, true), isNull(wallets.deletedAt)))
    .orderBy(asc(wallets.name), asc(wallets.id)).limit(100);
}

export async function readCategories(userId: string, type: DraftInput['type']) {
  return db.select({ id: categories.id, name: categories.name, type: categories.type })
    .from(categories).where(and(eq(categories.userId, userId), eq(categories.type, type), isNull(categories.deletedAt)))
    .orderBy(asc(categories.name), asc(categories.id)).limit(100);
}

export async function readTransactions(userId: string, query: output<typeof transactionList>) {
  const ms = Date.parse(query.endDate) - Date.parse(query.startDate);
  if (!Number.isFinite(ms) || ms < 0 || ms >= 90 * 86400_000) {
    throw new ValidationError('Use a date range of 1 to 90 calendar days');
  }
  const rows = await db.select({
    id: transactions.id, type: transactions.type, amount: transactions.amount,
    walletName: transactions.walletName, categoryName: transactions.categoryName,
    transactionDate: transactions.transactionDate, walletId: transactions.walletId,
    fromWalletId: transactions.fromWalletId, toWalletId: transactions.toWalletId,
  }).from(transactions).where(and(
    eq(transactions.userId, userId), gte(transactions.transactionDate, query.startDate),
    lte(transactions.transactionDate, query.endDate),
    query.type ? eq(transactions.type, query.type) : undefined,
    query.walletId ? or(eq(transactions.walletId, query.walletId), eq(transactions.fromWalletId, query.walletId),
      eq(transactions.toWalletId, query.walletId)) : undefined,
    query.categoryId ? eq(transactions.categoryId, query.categoryId) : undefined,
  )).orderBy(desc(transactions.transactionDate), desc(transactions.id)).offset(query.offset).limit(query.limit + 1);
  const next = query.offset + query.limit;
  return { transactions: rows.slice(0, query.limit), nextOffset: rows.length > query.limit && next <= 1000 ? next : null,
    truncated: rows.length > query.limit && next > 1000 };
}

function status(row: Draft, usable: boolean) {
  return {
    id: row.id,
    status: row.transactionId ? 'saved' : row.cancelledAt ? 'cancelled'
      : !usable || row.expiresAt <= new Date() ? 'expired' : 'pending',
    transactionId: row.transactionId,
    expiresAt: row.expiresAt.toISOString(),
  };
}

function detail(row: Draft, usable: boolean) {
  return { ...status(row, usable), ...row.input, walletName: row.walletName,
    currency: row.currency, categoryName: row.categoryName };
}

async function lockConnection(tx: Tx, id: string) {
  const [row] = await tx.select().from(mcpConnections).where(eq(mcpConnections.id, id)).for('update');
  return row;
}

function allowsDraftReview(connection: Connection | undefined): boolean {
  // A signed-in owner may still review a draft after the separate AI token expires.
  // Explicit revocation, unlike normal token expiry, blocks pending drafts.
  return Boolean(connection?.canDraft && !connection.revokedAt);
}

function canDraftNow(connection: Connection | undefined): boolean {
  return Boolean(connection && allowsDraftReview(connection) && connection.expiresAt > new Date());
}

export async function createDraft(connection: Connection, input: DraftInput, webOrigin: string) {
  return db.transaction(async (tx) => {
    const locked = await lockConnection(tx, connection.id);
    if (!canDraftNow(locked)) throw new ForbiddenError('Draft permission required');
    const now = new Date();
    // Derive creation time from the fixed lifetime to keep the existing rate window.
    const rateCutoff = new Date(now.getTime() + draftLifetime - draftRateWindow);
    const [recent] = await tx.select({ total: count() }).from(mcpDrafts).where(and(
      eq(mcpDrafts.connectionId, connection.id), gt(mcpDrafts.expiresAt, rateCutoff)));
    if ((recent?.total ?? 0) >= 20) throw new AppError('Draft limit reached; try again later', 429, 'DRAFT_LIMIT');
    const { wallet, category } = await resolveTransactionSelection(connection.userId, input, tx);
    const [draft] = await tx.insert(mcpDrafts).values({
      userId: connection.userId, connectionId: connection.id, input,
      walletName: wallet.name, currency: wallet.currency, categoryName: category.name,
      expiresAt: new Date(now.getTime() + draftLifetime),
    }).returning();
    return { ...detail(draft!, true), reviewUrl: new URL('/app/mcp-drafts/' + draft!.id, webOrigin).href };
  });
}

export async function readStatus(connection: Connection, id: string) {
  if (!connection.canDraft) throw new ForbiddenError('Draft permission required');
  const [row] = await db.select().from(mcpDrafts).where(and(
    eq(mcpDrafts.id, id), eq(mcpDrafts.userId, connection.userId), eq(mcpDrafts.connectionId, connection.id),
  )).limit(1);
  if (!row) throw new NotFoundError('Draft');
  return status(row, allowsDraftReview(connection));
}

export async function readDraft(userId: string, id: string) {
  const [result] = await db.select({ draft: mcpDrafts, connection: mcpConnections })
    .from(mcpDrafts).innerJoin(mcpConnections, eq(mcpDrafts.connectionId, mcpConnections.id))
    .where(and(eq(mcpDrafts.userId, userId), eq(mcpDrafts.id, id))).limit(1);
  if (!result) throw new NotFoundError('Draft');
  return detail(result.draft, allowsDraftReview(result.connection));
}

export async function finishDraft(userId: string, id: string, action: 'save' | 'cancel') {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(mcpDrafts).where(and(
      eq(mcpDrafts.userId, userId), eq(mcpDrafts.id, id),
    )).for('update');
    if (!row) throw new NotFoundError('Draft');
    if (row.transactionId) {
      if (action === 'cancel') throw new ConflictError('Transaction already saved');
      return status(row, true);
    }
    if (row.cancelledAt) {
      if (action === 'cancel') return status(row, true);
      throw new ConflictError('Draft was cancelled');
    }
    const now = new Date();
    if (action === 'cancel') {
      await tx.update(mcpDrafts).set({ cancelledAt: now }).where(eq(mcpDrafts.id, id));
      return status({ ...row, cancelledAt: now }, true);
    }
    const connection = await lockConnection(tx, row.connectionId);
    if (!allowsDraftReview(connection) || row.expiresAt <= new Date()) {
      throw new ConflictError('Draft expired or connection revoked');
    }
    const transaction = await createTransactionInTransaction(userId, row.input, tx, row);
    await tx.update(mcpDrafts).set({ committedAt: now, transactionId: transaction.id }).where(eq(mcpDrafts.id, id));
    return status({ ...row, transactionId: transaction.id }, true);
  });
}

const connectionFields = {
  id: mcpConnections.id, label: mcpConnections.label, createdAt: mcpConnections.createdAt,
  canReadHistory: mcpConnections.canReadHistory, canDraft: mcpConnections.canDraft,
  expiresAt: mcpConnections.expiresAt, revokedAt: mcpConnections.revokedAt,
};
export async function listRemoteConnections(userId: string) {
  return db.select(connectionFields).from(mcpConnections)
    .where(and(eq(mcpConnections.userId, userId), eq(mcpConnections.remote, true)))
    .orderBy(desc(mcpConnections.createdAt)).limit(50);
}

export async function issueRemoteConnection(userId: string, input: {
  label: string; canReadHistory: boolean; canDraft: boolean;
}) {
  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    if (!owner) throw new UnauthorizedError();
    const now = new Date();
    const ownerRemote = and(eq(mcpConnections.userId, userId), eq(mcpConnections.remote, true));
    const [active] = await tx.select({ total: count() }).from(mcpConnections).where(and(
      ownerRemote, isNull(mcpConnections.revokedAt), gt(mcpConnections.expiresAt, now)));
    if ((active?.total ?? 0) >= 5) throw new ConflictError('Maksimal 5 koneksi aktif. Cabut salah satu sebelum membuat yang baru.');
    const [recent] = await tx.select({ total: count() }).from(mcpConnections).where(and(
      ownerRemote, gt(mcpConnections.createdAt, new Date(now.getTime() - 60 * minute))));
    if ((recent?.total ?? 0) >= 10) throw new AppError('Batas pembuatan token tercapai. Coba lagi nanti.', 429);
    const token = 'gfm_' + randomBytes(32).toString('hex');
    const [connection] = await tx.insert(mcpConnections).values({
      ...input, userId, remote: true, tokenHash: hashToken(token),
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * minute),
    }).returning(connectionFields);
    return { ...connection!, token };
  });
}

export async function revokeRemoteConnection(userId: string, id: string) {
  const owner = and(eq(mcpConnections.id, id), eq(mcpConnections.userId, userId), eq(mcpConnections.remote, true));
  const [updated] = await db.update(mcpConnections).set({ revokedAt: new Date() })
    .where(and(owner, isNull(mcpConnections.revokedAt))).returning(connectionFields);
  if (updated) return updated;
  const [existing] = await db.select(connectionFields).from(mcpConnections).where(owner).limit(1);
  if (!existing) throw new NotFoundError('Connection');
  return existing;
}

export async function listPendingDrafts(userId: string) {
  const rows = await db.select({ draft: mcpDrafts })
    .from(mcpDrafts).innerJoin(mcpConnections, eq(mcpDrafts.connectionId, mcpConnections.id))
    .where(and(eq(mcpDrafts.userId, userId), isNull(mcpDrafts.transactionId), isNull(mcpDrafts.cancelledAt),
      gt(mcpDrafts.expiresAt, new Date()), isNull(mcpConnections.revokedAt), eq(mcpConnections.canDraft, true)))
    .orderBy(desc(mcpDrafts.expiresAt), desc(mcpDrafts.id)).limit(101);
  return { drafts: rows.slice(0, 100).map(({ draft }) => ({
    id: draft.id, type: draft.input.type, amount: draft.input.amount, transactionDate: draft.input.transactionDate,
    currency: draft.currency, walletName: draft.walletName, categoryName: draft.categoryName,
    expiresAt: draft.expiresAt.toISOString(),
  })), truncated: rows.length > 100 };
}
