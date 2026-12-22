import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Genie } from './agent/genie.js';
import { suggestionsFor } from './agent/policy.js';
import { profileOut, type Auth } from './domain/auth.js';
import type { Commerce, UserCtx } from './domain/commerce.js';
import { AppError } from './domain/errors.js';
import { bearer, mcpRouter } from './mcp/http.js';

export interface AppDeps {
  auth: Auth;
  commerce: Commerce;
  genie?: Genie;
  evalTokenEnabled: boolean;
}

type Authed = Request & { user: UserCtx; token: string };

/** Fixed-window limiter per IP for the endpoints that create users or check passwords. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down.' } });
      return;
    }
    if (hits.size > 10_000) hits.clear();
    next();
  };
}

const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
const bool = (v: unknown) => (v === undefined ? undefined : v === 'true' || v === '1');

export function createApp(deps: AppDeps) {
  const { auth, commerce, genie } = deps;
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  const requireUser = async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    const user = await auth.authenticate(token);
    if (!user) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Log in, or send Authorization: Bearer <token>.' } });
      return;
    }
    (req as Authed).user = user;
    (req as Authed).token = token!;
    next();
  };
  const u = (req: Request) => (req as Authed).user;

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // ---------- auth and profile (M1) ----------
  const authLimit = rateLimit(30, 60_000);
  app.post('/api/auth/signup', authLimit, async (req, res) => {
    const { token, user } = await auth.signup(req.body);
    res.status(201).json({ token, profile: profileOut(user) });
  });
  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { token, user } = await auth.login(req.body?.email, req.body?.password);
    res.json({ token, profile: profileOut(user) });
  });
  app.post('/api/auth/logout', requireUser, async (req, res) => {
    await auth.logout((req as Authed).token);
    res.status(204).end();
  });
  app.get('/api/me', requireUser, (req, res) => {
    res.json(profileOut(u(req)));
  });
  app.patch('/api/me', requireUser, async (req, res) => {
    res.json(profileOut(await auth.updateProfile(u(req), req.body)));
  });

  // Contract for the automated tests: fresh user with this profile -> bearer token usable at /mcp.
  // Cities Twiggy delivers in, with how many restaurants each has (the signup page shows them as cards).
  app.get('/api/cities', async (_req, res) => {
    res.json({ cities: await commerce.cities() });
  });
  // "My city isn't listed": a notify-me list, not an account. No restaurants there means no signup there.
  app.post('/api/waitlist', authLimit, async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const city = String(req.body?.city ?? '').trim().slice(0, 60);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new AppError('BAD_EMAIL', 'Enter a valid email.', 400);
    if (city.length < 2) throw new AppError('BAD_CITY', 'Tell us which city.', 400);
    await commerce.joinWaitlist(email, city);
    res.json({ ok: true, message: `Thanks! We'll email ${email} when Twiggy starts delivering in ${city}.` });
  });
  app.post('/api/eval/token', rateLimit(120, 60_000), async (req, res) => {
    if (!deps.evalTokenEnabled) {
      res.status(404).json({ error: { code: 'DISABLED', message: 'Eval tokens are disabled.' } });
      return;
    }
    const { token } = await auth.createEvalUser(req.body);
    res.status(201).json({ token });
  });

  // ---------- catalogue (M2) ----------
  app.get('/api/restaurants', requireUser, async (req, res) => {
    const q = req.query as Record<string, string>;
    res.json(
      await commerce.search(u(req), {
        query: q.query || q.q, cuisine: q.cuisine, city: q.city, veg_only: bool(q.veg_only), max_price: num(q.max_price),
        min_rating: num(q.min_rating), max_eta_minutes: num(q.max_eta_minutes), min_spice: num(q.min_spice), max_spice: num(q.max_spice),
        include_closed: bool(q.include_closed), limit: num(q.limit),
      }),
    );
  });
  app.get('/api/restaurants/:id/menu', requireUser, async (req, res) => {
    res.json(await commerce.getMenu(u(req), String(req.params.id)));
  });

  // ---------- cart ----------
  app.get('/api/cart', requireUser, async (req, res) => {
    res.json(await commerce.viewCart(u(req)));
  });
  app.post('/api/cart/items', requireUser, async (req, res) => {
    const body = z.object({ dish_id: z.string(), quantity: z.number().int().min(1).max(20).optional(), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(await commerce.addToCart(u(req), body));
  });
  app.patch('/api/cart/items/:dishId', requireUser, async (req, res) => {
    const body = z.object({ quantity: z.number().int().min(0).max(20) }).parse(req.body);
    res.json(await commerce.updateCartItem(u(req), { dish_id: String(req.params.dishId), quantity: body.quantity }));
  });
  app.delete('/api/cart', requireUser, async (req, res) => {
    res.json(await commerce.clearCart(u(req)));
  });

  // ---------- orders ----------
  app.post('/api/orders/preview', requireUser, async (req, res) => {
    res.json(await commerce.previewOrder(u(req), { deliver_at: typeof req.body?.deliver_at === 'string' ? req.body.deliver_at : undefined }));
  });
  app.post('/api/orders', requireUser, async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), user_reconfirmed: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await commerce.placeOrder(u(req), body));
  });
  app.get('/api/orders', requireUser, async (req, res) => {
    res.json(await commerce.listOrders(u(req), 20));
  });
  app.get('/api/orders/:id', requireUser, async (req, res) => {
    res.json(await commerce.getOrder(u(req), String(req.params.id)));
  });
  app.post('/api/orders/:id/reorder', requireUser, async (req, res) => {
    res.json(await commerce.reorder(u(req), String(req.params.id)));
  });
  app.get('/api/suggestions', requireUser, async (req, res) => {
    const user = u(req);
    const [usuals, recent] = await Promise.all([commerce.usuals(user), commerce.listOrders(user, 3)]);
    const active = recent.some((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
    res.json({ suggestions: suggestionsFor(user, usuals, active) });
  });
  app.post('/api/orders/:id/rating', requireUser, async (req, res) => {
    res.json(await commerce.rateOrder(u(req), String(req.params.id), req.body?.rating));
  });
  app.get('/api/insights/spending', requireUser, async (req, res) => {
    res.json(await commerce.spending(u(req), Number(req.query.days ?? 30) || 30));
  });
  app.post('/api/orders/:id/cancel', requireUser, async (req, res) => {
    res.json(await commerce.cancelOrder(u(req), String(req.params.id), req.body?.reason));
  });

  // Live tracking (G3): server-sent events, one per status change, until delivered or cancelled.
  app.get('/api/orders/:id/stream', requireUser, async (req, res) => {
    const user = u(req);
    const id = String(req.params.id);
    let order = await commerce.getOrder(user, id);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = () => res.write(`data: ${JSON.stringify(order)}\n\n`);
    send();
    let last = order.status;
    const timer = setInterval(async () => {
      try {
        order = await commerce.getOrder(user, id);
        if (order.status !== last) {
          last = order.status;
          send();
        } else res.write(': keep-alive\n\n');
        if (order.status === 'DELIVERED' || order.status === 'CANCELLED') stop();
      } catch {
        stop();
      }
    }, 2000);
    const stop = () => {
      clearInterval(timer);
      res.end();
    };
    req.on('close', () => clearInterval(timer));
  });

  // ---------- group orders (bonus) ----------
  const groupId = (req: Request) => String(req.params.groupId).slice(0, 40);
  app.post('/api/groups', requireUser, async (req, res) => {
    const body = z.object({ restaurant_id: z.string().min(1).max(20) }).parse(req.body);
    res.status(201).json(await commerce.groups.create(u(req), body.restaurant_id));
  });
  app.get('/api/groups/:groupId', requireUser, async (req, res) => {
    res.json(await commerce.groups.view(u(req), groupId(req)));
  });
  app.post('/api/groups/:groupId/join', requireUser, async (req, res) => {
    res.json(await commerce.groups.join(u(req), groupId(req)));
  });
  app.put('/api/groups/:groupId/items/:dishId', requireUser, async (req, res) => {
    const body = z.object({ quantity: z.number().int().min(0).max(20) }).parse(req.body);
    res.json(await commerce.groups.setItem(u(req), groupId(req), { dish_id: String(req.params.dishId).slice(0, 20), quantity: body.quantity }));
  });
  app.post('/api/groups/:groupId/preview', requireUser, async (req, res) => {
    res.json(await commerce.groups.preview(u(req), groupId(req)));
  });
  app.post('/api/groups/:groupId/place', requireUser, async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), user_reconfirmed: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await commerce.groups.place(u(req), groupId(req), body));
  });

  // ---------- Genie chat (M4, G1): streamed as server-sent events ----------
  app.post('/api/chat', requireUser, async (req, res) => {
    if (!genie) {
      res.status(503).json({ error: { code: 'NO_LLM', message: 'Genie needs an LLM key (GROQ_API_KEY).' } });
      return;
    }
    const body = z.object({ conversation_id: z.string().min(1).max(100), message: z.string().min(1).max(2000) }).parse(req.body);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    await genie.turn({
      user: u(req),
      token: (req as Authed).token,
      conversationId: body.conversation_id,
      text: body.message,
      emit: (e) => res.write(`data: ${JSON.stringify(e)}\n\n`),
    });
    res.end();
  });
  app.get('/api/chat/:conversationId', requireUser, async (req, res) => {
    res.json({ messages: genie ? await genie.history(u(req).id, String(req.params.conversationId).slice(0, 100)) : [] });
  });
  app.delete('/api/chat/:conversationId', requireUser, async (req, res) => {
    await genie?.reset(u(req).id, String(req.params.conversationId).slice(0, 100));
    res.status(204).end();
  });

  // ---------- MCP (M3) ----------
  app.use(mcpRouter(auth, commerce));

  // ---------- Genie web app ----------
  const dist = fileURLToPath(new URL('../client/dist/', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: 'index.html', maxAge: '1h' }));
    app.get(/^\/(?!api|mcp|health).*/, (_req, res) => res.sendFile('index.html', { root: dist }));
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return void res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: 'BAD_INPUT', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') } });
    if ((err as { type?: string })?.type === 'entity.parse.failed') return void res.status(400).json({ error: { code: 'BAD_JSON', message: 'Body is not valid JSON.' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error.' } });
  });

  return app;
}
