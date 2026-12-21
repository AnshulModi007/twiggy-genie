import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router, type Request, type Response } from 'express';
import type { Auth } from '../domain/auth.js';
import type { Commerce } from '../domain/commerce.js';
import { createTwiggyMcpServer } from './server.js';

export function bearer(req: Request): string | null {
  const h = req.headers.authorization ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

/**
 * Remote MCP over Streamable HTTP, stateless: every POST carries the user's bearer token, and we build
 * a server bound to that user for just this request. No session state to leak between users.
 */
export function mcpRouter(auth: Auth, commerce: Commerce): Router {
  const router = Router();

  router.post('/mcp', async (req: Request, res: Response) => {
    const user = await auth.authenticate(bearer(req));
    if (!user) {
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="twiggy", error="invalid_token", error_description="Get a token from POST /api/eval/token or by logging in"')
        .json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: send Authorization: Bearer <token>' }, id: null });
      return;
    }
    const server = createTwiggyMcpServer(commerce, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp] request failed', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST' }, id: null });
  };
  router.get('/mcp', notAllowed);
  router.delete('/mcp', notAllowed);
  return router;
}
