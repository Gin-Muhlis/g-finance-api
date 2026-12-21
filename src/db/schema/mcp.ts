import { boolean, index, jsonb, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users } from './users.ts';

export interface DraftInput {
  walletId: string;
  categoryId: string;
  type: 'income' | 'expense';
  amount: string;
  transactionDate: string;
  description?: string;
}

export const mcpConnections = pgTable('mcp_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: varchar('label', { length: 60 }).notNull().default('Pilot lokal'),
  remote: boolean('remote').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  canReadHistory: boolean('can_read_history').notNull().default(false),
  canDraft: boolean('can_draft').notNull().default(false),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [index('idx_mcp_connections_user').on(table.userId, table.remote)]);

export const mcpDrafts = pgTable('mcp_drafts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  connectionId: uuid('connection_id').notNull().references(() => mcpConnections.id, { onDelete: 'cascade' }),
  input: jsonb('input').$type<DraftInput>().notNull(),
  walletName: varchar('wallet_name', { length: 255 }).notNull(),
  currency: varchar('currency', { length: 10 }).notNull(),
  categoryName: varchar('category_name', { length: 255 }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  // Retain the original receipt even if the user deletes the ledger entry later.
  transactionId: uuid('transaction_id'),
  committedAt: timestamp('committed_at', { withTimezone: true }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
}, (table) => [
  index('idx_mcp_drafts_expiry').on(table.expiresAt),
  index('idx_mcp_drafts_owner_expiry').on(table.userId, table.expiresAt),
]);
