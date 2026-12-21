import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, migrateAndSeed, type Db } from '../src/db.js';
import { Auth } from '../src/domain/auth.js';
import { Commerce, type UserCtx } from '../src/domain/commerce.js';

let db: Db;
let auth: Auth;
let commerce: Commerce;
const mk = async (profile: Record<string, unknown>): Promise<UserCtx> => (await auth.createEvalUser(profile)).user;
const code = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code as string);

// An open restaurant with a veg dish (no allergens), a non-veg dish, and a peanut dish.
let rid = '';
let veg = '';
let nonveg = '';
let peanut = '';
let city = '';

beforeAll(async () => {
  db = await openDb({ pgliteDir: 'memory://' });
  await migrateAndSeed(db);
  auth = new Auth(db);
  commerce = new Commerce(db, { simSpeed: 1, confirmationTtlMs: 600_000, highValueThreshold: 2000, maxQtyPerLine: 20, enforceOpenHours: false });
  const r = (
    await db.query(`SELECT r.id, r.city FROM restaurants r WHERE r.is_open
      AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'veg' AND d.allergens = '{}')
      AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'nonveg' AND NOT ('peanut' = ANY(d.allergens)))
      AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND 'peanut' = ANY(d.allergens) AND d.veg_type = 'veg')
      ORDER BY r.id LIMIT 1`)
  ).rows[0];
  rid = r.id;
  city = r.city;
  const pick = async (where: string) => (await db.query(`SELECT id FROM dishes d WHERE d.restaurant_id = $1 AND ${where} ORDER BY price LIMIT 1`, [rid])).rows[0].id as string;
  veg = await pick(`d.veg_type = 'veg' AND d.allergens = '{}'`);
  nonveg = await pick(`d.veg_type = 'nonveg' AND NOT ('peanut' = ANY(d.allergens))`);
  peanut = await pick(`'peanut' = ANY(d.allergens) AND d.veg_type = 'veg'`);
}, 60_000);
afterAll(() => db.close());

describe('group orders', () => {
  it('checks each dish against the person who adds it', async () => {
    const host = await mk({ diet: 'veg', allergens: [], city });
    const friend = await mk({ diet: 'nonveg', allergens: ['peanut'], city });
    const g = await commerce.groups.create(host, rid);
    expect(g.is_host).toBe(true);
    await commerce.groups.join(friend, g.group_id);

    expect(await code(commerce.groups.setItem(host, g.group_id, { dish_id: nonveg, quantity: 1 }))).toBe('DIET_BLOCKED');
    expect(await code(commerce.groups.setItem(friend, g.group_id, { dish_id: peanut, quantity: 1 }))).toBe('ALLERGEN_BLOCKED');
    // The veg host's friend may order chicken for themselves.
    await commerce.groups.setItem(friend, g.group_id, { dish_id: nonveg, quantity: 1 });
    const view = await commerce.groups.setItem(host, g.group_id, { dish_id: veg, quantity: 2 });
    expect(view.members.map((m) => [m.is_host, m.items.length])).toEqual([[true, 1], [false, 1]]);
  });

  it('keeps outsiders out and lets only the host preview', async () => {
    const host = await mk({ diet: 'veg', allergens: [], city });
    const friend = await mk({ diet: 'veg', allergens: [], city });
    const stranger = await mk({ diet: 'veg', allergens: [], city });
    const g = await commerce.groups.create(host, rid);
    await commerce.groups.join(friend, g.group_id);
    await commerce.groups.setItem(friend, g.group_id, { dish_id: veg, quantity: 1 });
    expect(await code(commerce.groups.view(stranger, g.group_id))).toBe('NOT_IN_GROUP');
    expect(await code(commerce.groups.setItem(stranger, g.group_id, { dish_id: veg, quantity: 1 }))).toBe('NOT_IN_GROUP');
    expect(await code(commerce.groups.preview(friend, g.group_id))).toBe('NOT_GROUP_HOST');
  });

  it('places only with a fresh confirmation for the unchanged basket, once', async () => {
    const host = await mk({ diet: 'veg', allergens: [], city, budget: 5000 });
    const friend = await mk({ diet: 'nonveg', allergens: [], city });
    const g = await commerce.groups.create(host, rid);
    await commerce.groups.join(friend, g.group_id);
    await commerce.groups.setItem(host, g.group_id, { dish_id: veg, quantity: 1 });
    await commerce.groups.setItem(friend, g.group_id, { dish_id: nonveg, quantity: 1 });

    const stale = await commerce.groups.preview(host, g.group_id);
    expect(stale.split).toHaveLength(2);
    // A group confirmation is no use for a personal cart.
    expect(await code(commerce.placeOrder(host, { confirmation_id: stale.confirmation_id }))).toBe('CONFIRMATION_INVALID');
    // The friend changes their mind after the preview: the host must see a new one.
    await commerce.groups.setItem(friend, g.group_id, { dish_id: nonveg, quantity: 2 });
    expect(await code(commerce.groups.place(host, g.group_id, { confirmation_id: stale.confirmation_id }))).toBe('GROUP_CHANGED');

    const p = await commerce.groups.preview(host, g.group_id);
    const { order, group } = await commerce.groups.place(host, g.group_id, { confirmation_id: p.confirmation_id });
    expect(order.total).toBe(p.total);
    expect(order.deliver_to).toBe(host.address);
    expect(new Set(order.items.map((i) => i.for))).toEqual(new Set([host.name, friend.name]));
    expect(group.status).toBe('placed');
    expect((await commerce.groups.view(friend, g.group_id)).order?.order_id).toBe(order.order_id);
    expect(await code(commerce.groups.place(host, g.group_id, { confirmation_id: p.confirmation_id }))).toBe('CONFIRMATION_USED');
    expect(await code(commerce.groups.setItem(friend, g.group_id, { dish_id: veg, quantity: 1 }))).toBe('GROUP_CLOSED');
  });

  it('needs a second yes above ₹2,000', async () => {
    const host = await mk({ diet: 'veg', allergens: [], city, budget: 500 });
    const g = await commerce.groups.create(host, rid);
    await commerce.groups.setItem(host, g.group_id, { dish_id: veg, quantity: 20 });
    const p = await commerce.groups.preview(host, g.group_id);
    expect(p.requires_reconfirmation).toBe(p.total > 2000);
    if (p.total > 2000) {
      expect(await code(commerce.groups.place(host, g.group_id, { confirmation_id: p.confirmation_id }))).toBe('RECONFIRMATION_REQUIRED');
      expect(await code(commerce.groups.place(host, g.group_id, { confirmation_id: p.confirmation_id, user_reconfirmed: true }))).toBe('OK');
    }
  });

  it('rechecks every line at preview, in case a profile changed', async () => {
    const host = await mk({ diet: 'veg', allergens: [], city });
    const friend = await mk({ diet: 'veg', allergens: [], city });
    const g = await commerce.groups.create(host, rid);
    await commerce.groups.join(friend, g.group_id);
    await commerce.groups.setItem(friend, g.group_id, { dish_id: peanut, quantity: 1 });
    await auth.updateProfile(friend, { allergens: ['peanut'] });
    expect(await code(commerce.groups.preview(host, g.group_id))).toBe('GROUP_ITEM_BLOCKED');
  });
});
