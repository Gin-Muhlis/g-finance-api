import Elysia from 'elysia';
import { z } from 'zod';
import { authGuard } from '../../common/middleware/auth.ts';
import { NotFoundError, ValidationError } from '../../common/errors.ts';
import { remoteMcp } from './config.ts';
import { uuid } from './contracts.ts';
import * as service from './service.ts';

const createInput = z.strictObject({
  label: z.string().trim().min(1).max(60),
  canReadHistory: z.boolean().default(false),
  canDraft: z.boolean().default(false),
});

export const mcpSettingsModule = new Elysia({ prefix: '/mcp-settings' }).use(authGuard)
  .onBeforeHandle(({ set }) => { set.headers['cache-control'] = 'no-store'; })
  .get('/', async ({ userId }) => ({
    endpoint: remoteMcp()?.endpoint ?? null,
    connections: await service.listRemoteConnections(userId),
  }))
  .post('/connections', async ({ body, userId, set }) => {
    if (!remoteMcp()) throw new NotFoundError('Remote MCP');
    const data = createInput.safeParse(body);
    if (!data.success) throw new ValidationError('Invalid connection name or permissions');
    const connection = await service.issueRemoteConnection(userId, data.data);
    set.status = 201;
    return connection;
  })
  .post('/connections/:id/revoke', ({ userId, params }) => {
    const data = uuid.safeParse(params.id);
    if (!data.success) throw new NotFoundError('Connection');
    return service.revokeRemoteConnection(userId, data.data);
  })
  .get('/drafts', ({ userId }) => service.listPendingDrafts(userId));
