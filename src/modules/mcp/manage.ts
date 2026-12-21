import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../common/database.ts';
import { mcpConnections, users } from '../../db/schema/index.ts';
import { hashToken } from './service.ts';
import { uuid } from './contracts.ts';

if (process.env.NODE_ENV === 'production' || process.env.ENABLE_LOCAL_MCP !== 'true') {
  throw new Error('Enable the local MCP pilot in a non-production environment.');
}
const dbUrl = new URL(process.env.DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(dbUrl.hostname)) {
  throw new Error('MCP pilot credentials must use a loopback database.');
}

const [action, value, ...flags] = Bun.argv.slice(2);
if (action === 'issue' && value && flags.every((flag) => ['--history', '--draft'].includes(flag))) {
  const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, value)).limit(1);
  if (!owner) throw new Error('Account not found.');
  const token = 'gfm_' + randomBytes(32).toString('hex');
  const [connection] = await db.insert(mcpConnections).values({
    userId: owner.id, tokenHash: hashToken(token),
    canReadHistory: flags.includes('--history'), canDraft: flags.includes('--draft'),
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
  }).returning({ id: mcpConnections.id });
  console.error('Connection ID:', connection!.id, '(expires in 24 hours). Keep the token private.');
  console.log(token);
} else if (action === 'revoke' && uuid.safeParse(value).success && flags.length === 0) {
  const [connection] = await db.update(mcpConnections).set({ revokedAt: new Date() })
    .where(eq(mcpConnections.id, value!)).returning({ id: mcpConnections.id });
  if (!connection) throw new Error('Connection not found.');
  console.log('Connection revoked:', connection.id);
} else {
  throw new Error('Usage: bun run mcp:manage issue <email> [--history] [--draft] | revoke <connection-id>');
}
await db.$client.end();
