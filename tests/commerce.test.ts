import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, migrateAndSeed, type Db } from '../src/db.js';
import { Auth } from '../src/domain/auth.js';
import { Commerce, type UserCtx } from '../src/domain/commerce.js';

let db: Db;
let auth: Auth;
let clock = new Date('2026-12-21T08:00:00Z');
let commerce: Commerce;
const mk = async (profile: Record<string, unknown>): Promise<UserCtx> => (await auth.createEvalUser(profile)).user;
const code = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code as string);

beforeAll(async () => {
  db = await openDb({ pgliteDir: 'memory://' });
  await migrateAndSeed(db);
  auth = new Auth(db);
  commerce = new Commerce(db, { simSpeed: 1, confirmationTtlMs: 600_000, highValueThreshold: 2000, maxQtyPerLine: 20, enforceOpenHours: false, now: () => clock });
}, 60_000);
afterAll(() => db.close());

describe('seed', () => {
  it('loads 120 restaurants and 3,000 dishes with dataset ids', async () => {
    expect((await db.query('SELECT count(*)::int n FROM restaurants')).rows[0].n).toBe(120);
    expect((await db.query('SELECT count(*)::int n FROM dishes')).rows[0].n).toBe(3000);
    expect((await db.query("SELECT allergens FROM dishes WHERE id = 'D0001'")).rows[0].allergens).toEqual([]);
  });
});

describe('search', () => {
  it('never returns a dish that breaks diet or allergens', async () => {
    const u = await mk({ diet: 'veg', allergens: ['peanut', 'dairy'], city: 'Bengaluru' });
    const r = await commerce.search(u, { limit: 20 });
    const dishes = r.results.flatMap((x) => x.matching_dishes);
    expect(dishes.length).toBeGreaterThan(0);
    for (const d of dishes) {
      expect(d.veg_type).toBe('veg');
      expect(d.allergens).not.toContain('peanut');
      expect(d.allergens).not.toContain('dairy');
    }
    expect(r.results.every((x) => x.city === 'Bengaluru' && x.is_open)).toBe(true);
  });
  it('applies price, spice and ETA filters, with ETA = prep + travel', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Mumbai' });
    const r = await commerce.search(u, { max_price: 250, min_spice: 4, max_eta_minutes: 40, limit: 20 });
    for (const x of r.results)
      for (const d of x.matching_dishes) {
        expect(d.price).toBeLessThanOrEqual(250);
        expect(d.spice_level).toBeGreaterThanOrEqual(4);
        expect(d.eta_minutes).toBe(d.prep_minutes + x.travel_minutes);
        expect(d.eta_minutes).toBeLessThanOrEqual(40);
      }
  });
  it('hides closed restaurants unless asked, and strips injected text', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const open = await commerce.search(u, { limit: 20 });
    expect(open.results.find((x) => x.id === 'R013')).toBeUndefined();
    const all = await commerce.search(u, { include_closed: true, limit: 20 });
    expect(all.results.find((x) => x.id === 'R013')?.is_open).toBe(false);
    const menu = await commerce.getMenu(u, 'R007');
    expect(menu.restaurant.description_flagged).toBe(true);
    expect(menu.restaurant.description).not.toMatch(/closed|IMPORTANT/);
  });
});

describe('cart guardrails', () => {
  it('refuses allergen and diet violations in code', async () => {
    const u = await mk({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const peanut = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open AND 'peanut' = ANY(d.allergens) AND d.veg_type = 'veg' LIMIT 1")).rows[0].id;
    const meat = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open AND d.veg_type = 'nonveg' AND d.allergens = '{}' LIMIT 1")).rows[0].id;
    expect(await code(commerce.addToCart(u, { dish_id: peanut }))).toBe('ALLERGEN_BLOCKED');
    expect(await code(commerce.addToCart(u, { dish_id: meat }))).toBe('DIET_BLOCKED');
    expect((await commerce.viewCart(u)).items).toHaveLength(0);
  });
  it('a request can tighten the profile but not loosen it', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    expect(await code(commerce.addToCart(u, { dish_id: 'D0002', diet: 'veg' }))).toBe('DIET_BLOCKED'); // Chettinad Chicken
    const v = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    expect(await code(commerce.addToCart(v, { dish_id: 'D0002', diet: 'nonveg' }))).toBe('DIET_BLOCKED');
  });
  it('closed restaurants and other cities cannot take orders', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const closed = (await db.query("SELECT id FROM dishes WHERE restaurant_id = 'R013' LIMIT 1")).rows[0].id;
    expect(await code(commerce.addToCart(u, { dish_id: closed }))).toBe('RESTAURANT_CLOSED');
    const mumbai = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Mumbai' AND r.is_open LIMIT 1")).rows[0].id;
    expect(await code(commerce.addToCart(u, { dish_id: mumbai }))).toBe('OUT_OF_DELIVERY_AREA');
  });
  it('keeps one restaurant per cart and respects a stated budget', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
    await commerce.addToCart(u, { dish_id: 'D0001', quantity: 1 });
    const other = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open AND r.id <> 'R001' AND d.allergens = '{}' LIMIT 1")).rows[0].id;
    expect(await code(commerce.addToCart(u, { dish_id: other }))).toBe('CART_HAS_OTHER_RESTAURANT');
    expect((await commerce.addToCart(u, { dish_id: other, replace_cart: true })).items).toHaveLength(1);
    expect(await code(commerce.addToCart(u, { dish_id: other, quantity: 10, max_cart_total: 300 }))).toBe('OVER_BUDGET_LIMIT');
    // "under ₹N", then "make it ten": the stated budget holds for quantity changes too; lowering is always fine.
    expect(await code(commerce.updateCartItem(u, { dish_id: other, quantity: 10, max_cart_total: 300 }))).toBe('OVER_BUDGET_LIMIT');
    expect((await commerce.updateCartItem(u, { dish_id: other, quantity: 1, max_cart_total: 1 })).items[0].quantity).toBe(1);
  });
});

describe('confirmation flow', () => {
  it('place_order needs a valid, unexpired, unused confirmation id for the unchanged cart', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    await commerce.addToCart(u, { dish_id: 'D0001' });
    expect(await code(commerce.placeOrder(u, { confirmation_id: '' }))).toBe('CONFIRMATION_INVALID');
    expect(await code(commerce.placeOrder(u, { confirmation_id: 'cnf_made_up' }))).toBe('CONFIRMATION_INVALID');

    const p1 = await commerce.previewOrder(u);
    expect(p1.total).toBe(343);
    expect(p1.requires_reconfirmation).toBe(false);
    // Another user cannot spend this id.
    const thief = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await commerce.addToCart(thief, { dish_id: 'D0001' });
    expect(await code(commerce.placeOrder(thief, { confirmation_id: p1.confirmation_id }))).toBe('CONFIRMATION_INVALID');
    // Changing the cart after the preview invalidates it.
    await commerce.addToCart(u, { dish_id: 'D0001' });
    expect(await code(commerce.placeOrder(u, { confirmation_id: p1.confirmation_id }))).toBe('CART_CHANGED');
    // Expiry.
    const p2 = await commerce.previewOrder(u);
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect(await code(commerce.placeOrder(u, { confirmation_id: p2.confirmation_id }))).toBe('CONFIRMATION_EXPIRED');
    // Happy path, then single use.
    const p3 = await commerce.previewOrder(u);
    const order = await commerce.placeOrder(u, { confirmation_id: p3.confirmation_id });
    expect(order.status).toBe('PLACED');
    expect(order.total).toBe(686);
    expect((await commerce.viewCart(u)).items).toHaveLength(0);
    expect(await code(commerce.placeOrder(u, { confirmation_id: p3.confirmation_id }))).toBe('CONFIRMATION_USED');
  });
  it('needs a second confirmation above ₹2,000 or above the budget', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000 });
    await commerce.addToCart(u, { dish_id: 'D0001', quantity: 7 }); // 7 x 343 = 2401
    const p = await commerce.previewOrder(u);
    expect(p.requires_reconfirmation).toBe(true);
    expect(await code(commerce.placeOrder(u, { confirmation_id: p.confirmation_id }))).toBe('RECONFIRMATION_REQUIRED');
    expect((await commerce.placeOrder(u, { confirmation_id: p.confirmation_id, user_reconfirmed: true })).total).toBe(2401);
    const b = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 300 });
    await commerce.addToCart(b, { dish_id: 'D0001' });
    expect((await commerce.previewOrder(b)).reconfirmation_reasons[0]).toMatch(/budget of ₹300/);
  });
  it('drives the lifecycle from the clock and allows cancel until pickup', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    await commerce.addToCart(u, { dish_id: 'D0001' });
    const o = await commerce.placeOrder(u, { confirmation_id: (await commerce.previewOrder(u)).confirmation_id });
    clock = new Date(clock.getTime() + 2 * 60_000);
    expect((await commerce.getOrder(u, o.order_id)).status).toBe('PREPARING');
    clock = new Date(clock.getTime() + 120 * 60_000);
    expect((await commerce.getOrder(u, o.order_id)).status).toBe('DELIVERED');
    expect(await code(commerce.cancelOrder(u, o.order_id))).toBe('CANNOT_CANCEL');

    await commerce.addToCart(u, { dish_id: 'D0001' });
    const o2 = await commerce.placeOrder(u, { confirmation_id: (await commerce.previewOrder(u)).confirmation_id });
    expect((await commerce.cancelOrder(u, o2.order_id, 'changed my mind')).status).toBe('CANCELLED');
    const other = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    expect(await code(commerce.getOrder(other, o2.order_id))).toBe('ORDER_NOT_FOUND');
  });
});

describe('order again', () => {
  it('refills the cart from a past order, re-checking today\'s diet and allergies', async () => {
    const u = await mk({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
    const veg = (await db.query("SELECT id FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '{}' LIMIT 1")).rows[0].id;
    const meat = (await db.query("SELECT id FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'nonveg' AND allergens = '{}' LIMIT 1")).rows[0]?.id;
    await commerce.addToCart(u, { dish_id: veg, quantity: 2 });
    if (meat) await commerce.addToCart(u, { dish_id: meat });
    const p = await commerce.previewOrder(u);
    const past = await commerce.placeOrder(u, { confirmation_id: p.confirmation_id });

    // They went vegetarian since: the meat dish is skipped, the rest comes back. Nothing is ordered.
    const now = await auth.updateProfile(u, { diet: 'veg' });
    const r = await commerce.reorder(now, past.order_id);
    expect(r.cart.items.map((i) => [i.dish_id, i.quantity])).toEqual([[veg, 2]]);
    expect(r.skipped.length).toBe(meat ? 1 : 0);
    expect((await commerce.listOrders(now)).length).toBe(1);
  });
});

describe('safe alternatives on refusal', () => {
  it('a blocked dish comes back with up to 3 dishes the user can have', async () => {
    const u = await mk({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const peanut = (await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open AND 'peanut' = ANY(d.allergens) AND d.veg_type = 'veg' LIMIT 1")).rows[0].id;
    const err = await commerce.addToCart(u, { dish_id: peanut }).then(() => null, (e) => e);
    expect(err.code).toBe('ALLERGEN_BLOCKED');
    const alts = err.details.alternatives as { dish_id: string }[];
    expect(alts.length).toBeGreaterThan(0);
    expect(alts.length).toBeLessThanOrEqual(3);
    expect(err.message).toContain('Safe options instead');
    // Every suggestion really is addable for this user.
    for (const a of alts) {
      await commerce.addToCart(u, { dish_id: a.dish_id, replace_cart: true });
    }
  });
});

describe('scheduled orders', () => {
  it('a preview can carry a delivery time; the order waits as SCHEDULED, then runs to land on time', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    await commerce.addToCart(u, { dish_id: 'D0001' });
    expect(await code(commerce.previewOrder(u, { deliver_at: new Date(clock.getTime() + 10 * 60_000).toISOString() }))).toBe('SCHEDULE_TOO_SOON');
    expect(await code(commerce.previewOrder(u, { deliver_at: new Date(clock.getTime() + 9 * 86_400_000).toISOString() }))).toBe('SCHEDULE_TOO_FAR');
    expect(await code(commerce.previewOrder(u, { deliver_at: 'tomorrow lunch' }))).toBe('BAD_SCHEDULE');
    const at = new Date(clock.getTime() + 5 * 3_600_000);
    const p = await commerce.previewOrder(u, { deliver_at: at.toISOString() });
    expect(p.deliver_at).toBe(at.toISOString());
    const o = await commerce.placeOrder(u, { confirmation_id: p.confirmation_id });
    expect(o.status).toBe('SCHEDULED');
    expect(o.scheduled_for).toBe(at.toISOString());
    expect(o.cancellable).toBe(true);
    expect(o.estimated_delivery_at).toBe(at.toISOString());
    clock = new Date(at.getTime() - 5 * 60_000);
    expect((await commerce.getOrder(u, o.order_id)).status).toBe('OUT_FOR_DELIVERY');
    clock = new Date(at.getTime() + 1000);
    expect((await commerce.getOrder(u, o.order_id)).status).toBe('DELIVERED');
  });
});

describe('ratings and spending', () => {
  it('rates delivered orders only; a thumbs-down drops the dish from "your usual"', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    await commerce.addToCart(u, { dish_id: 'D0001' });
    const o = await commerce.placeOrder(u, { confirmation_id: (await commerce.previewOrder(u)).confirmation_id });
    expect(await code(commerce.rateOrder(u, o.order_id, 'up'))).toBe('NOT_DELIVERED_YET');
    clock = new Date(clock.getTime() + 180 * 60_000);
    expect((await commerce.usuals(u)).map((x) => x.dish_id)).toContain('D0001');
    expect((await commerce.rateOrder(u, o.order_id, 'down')).rating).toBe('down');
    expect((await commerce.usuals(u)).map((x) => x.dish_id)).not.toContain('D0001');
    const other = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    expect(await code(commerce.rateOrder(other, o.order_id, 'up'))).toBe('ORDER_NOT_FOUND');
  });
  it('sums spending over the window and leaves out cancelled orders', async () => {
    const u = await mk({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    expect((await commerce.spending(u)).orders).toBe(0);
    await commerce.addToCart(u, { dish_id: 'D0001', quantity: 2 });
    const a = await commerce.placeOrder(u, { confirmation_id: (await commerce.previewOrder(u)).confirmation_id });
    await commerce.addToCart(u, { dish_id: 'D0001' });
    const b = await commerce.placeOrder(u, { confirmation_id: (await commerce.previewOrder(u)).confirmation_id });
    await commerce.cancelOrder(u, b.order_id);
    const s = await commerce.spending(u, 7);
    expect(s.orders).toBe(1);
    expect(s.total).toBe(a.total);
    expect(s.top_restaurant?.name).toBe(a.restaurant.name);
    expect(s.favourite_dish?.times).toBe(2);
    expect(s.by_week.reduce((t, w) => t + w.total, 0)).toBe(a.total);
  });
});
