function origin(value: string | undefined, localOnly: boolean) {
  try {
    const url = new URL(value ?? '');
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.href !== url.origin + '/' || url.username || url.password) return;
    if (localOnly ? local && ['http:', 'https:'].includes(url.protocol)
      : url.protocol === 'https:' || (process.env.NODE_ENV !== 'production' && local && url.protocol === 'http:')) {
      return url.origin;
    }
  } catch { /* Invalid or missing config leaves the feature disabled. */ }
}

export function localMcp() {
  return process.env.ENABLE_LOCAL_MCP === 'true' && process.env.NODE_ENV !== 'production'
    && ['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST ?? '')
    ? origin(process.env.MCP_WEB_ORIGIN ?? 'http://localhost:3000', true) : undefined;
}

export function remoteMcp() {
  if (process.env.ENABLE_REMOTE_MCP !== 'true') return;
  const publicOrigin = origin(process.env.MCP_PUBLIC_ORIGIN, false);
  const webOrigin = origin(process.env.MCP_REMOTE_WEB_ORIGIN, false);
  if (publicOrigin && webOrigin) return { endpoint: publicOrigin + '/mcp', webOrigin };
}
