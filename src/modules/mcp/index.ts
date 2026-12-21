import Elysia from 'elysia';
import type { ZodType } from 'zod';
import { authGuard } from '../../common/middleware/auth.ts';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../common/errors.ts';
import { categoryList, draftInput, draftStatus, emptyInput, transactionList, uuid } from './contracts.ts';
import * as service from './service.ts';

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError('Invalid parameters: ' +
    result.error.issues.map((issue) => issue.path.join('.') || 'input').join(', '));
  return result.data;
}

function enabled() {
  // This is the local pilot. Do not expose it as a production or remote OAuth service.
  return process.env.ENABLE_LOCAL_MCP === 'true' && process.env.NODE_ENV !== 'production'
    && ['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST ?? '');
}

function webOrigin() {
  const value = process.env.MCP_WEB_ORIGIN ?? 'http://localhost:3000';
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.href !== url.origin + '/') throw new AppError('Invalid local MCP web origin', 500);
  return url.origin;
}

export const mcpToolModule = new Elysia({ prefix: '/mcp-tools' })
  .onBeforeHandle(() => { if (!enabled()) throw new NotFoundError(); })
  .post('/:tool', async ({ params, headers, body, set }) => {
    set.headers['cache-control'] = 'no-store';
    const connection = await service.connectionFor(headers.authorization);
    switch (params.tool) {
      case 'list_wallets':
        parse(emptyInput, body);
        return { wallets: await service.readWallets(connection.userId) };
      case 'list_categories':
        return { categories: await service.readCategories(connection.userId, parse(categoryList, body).type) };
      case 'list_transactions':
        if (!connection.canReadHistory) throw new ForbiddenError('History permission required');
        return service.readTransactions(connection.userId, parse(transactionList, body));
      case 'draft_transaction':
        if (!connection.canDraft) throw new ForbiddenError('Draft permission required');
        return service.createDraft(connection, parse(draftInput, body), webOrigin());
      case 'get_transaction_status':
        return service.readStatus(connection, parse(draftStatus, body).draftId);
      default:
        throw new NotFoundError('Tool');
    }
  }, { detail: { hide: true } });

export const mcpReviewModule = new Elysia({ prefix: '/mcp-drafts' }).use(authGuard)
  .onBeforeHandle(() => { if (!enabled()) throw new NotFoundError(); })
  .get('/:id', ({ params, userId, set }) => {
    set.headers['cache-control'] = 'no-store';
    return service.readDraft(userId, parse(uuid, params.id));
  })
  .post('/:id/confirm', ({ params, userId }) => service.finishDraft(userId, parse(uuid, params.id), 'save'))
  .post('/:id/cancel', ({ params, userId }) => service.finishDraft(userId, parse(uuid, params.id), 'cancel'));
