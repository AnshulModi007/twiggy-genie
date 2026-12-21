import { createHash, randomBytes } from 'node:crypto';
import type { Db, Queryable } from '../db.js';
import type { Commerce, CommerceOptions, Tighten, UserCtx } from './commerce.js';
import { AppError } from './errors.js';
import { haversineKm, travelMinutes } from './geo.js';
import { blockReason, normalizeAllergens, parseDiet, stricterDiet, type Diet } from './rules.js';
import type * as S from './schemas.js';

/**
 * Group orders: friends add to one shared basket from one restaurant.
 *
 * The same rails as a personal order, plus two of its own:
 *   - every line is checked against the diet and allergies of the person who added it (a veg host can
 *     have a friend order chicken, but nobody can add what their own profile rules out)
 *   - only the host previews and places it, with a single-use confirmation bound to the exact lines,
 *     a second yes above ₹2,000, and the order goes to the host's address
 */
const GROUP_TTL_MS = 3 * 60 * 60_000;
const MAX_MEMBERS = 12;

interface Line {
  user_id: string;
  member_name: string;
  diet: Diet;
  allergens: string[];
  dish_id: string;
  name: string;
  price: number;
  quantity: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  dish_allergens: string[];
  prep_minutes: number;
}

export class Groups {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly commerce: Commerce,
    private readonly o: CommerceOptions,
  ) {
    this.now = o.now ?? (() => new Date());
  }

  async create(host: UserCtx, restaurantId: string): Promise<S.Group> {
    const r = (await this.db.query('SELECT * FROM restaurants WHERE id = $1', [restaurantId.trim().toUpperCase()])).rows[0];
    if (!r) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id ${restaurantId}.`, 404);
    if (!this.commerce.isOpen(r)) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`, 409);
    if (r.city !== host.city) throw new AppError('WRONG_CITY', `${r.name} is in ${r.city}; your delivery address is in ${host.city}.`, 409);
    const id = `GRP-${randomBytes(3).toString('hex').toUpperCase()}`;
    const now = this.now();
    await this.db.tx(async (q) => {
      await q.query('INSERT INTO group_orders (id, host_id, restaurant_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)', [id, host.id, r.id, now, new Date(now.getTime() + GROUP_TTL_MS)]);
      await q.query('INSERT INTO group_members (group_id, user_id, joined_at) VALUES ($1, $2, $3)', [id, host.id, now]);
    });
    return this.view(host, id);
  }

  async join(user: UserCtx, groupId: string): Promise<S.Group> {
    const g = await this.group(this.db, groupId);
    this.assertOpen(g);
    const members = Number((await this.db.query('SELECT count(*)::int AS n FROM group_members WHERE group_id = $1', [g.id])).rows[0].n);
    const already = (await this.db.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [g.id, user.id])).rows.length > 0;
    if (!already && members >= MAX_MEMBERS) throw new AppError('GROUP_FULL', `A group order holds at most ${MAX_MEMBERS} people.`, 409);
    if (!already) await this.db.query('INSERT INTO group_members (group_id, user_id, joined_at) VALUES ($1, $2, $3)', [g.id, user.id, this.now()]);
    return this.view(user, g.id);
  }

  /** Set how many of a dish YOU want in the group (0 removes it). Checked against your own diet and allergies. */
  async setItem(user: UserCtx, groupId: string, input: { dish_id: string; quantity: number } & Tighten): Promise<S.Group> {
    const qty = input.quantity;
    if (!Number.isInteger(qty) || qty < 0) throw new AppError('BAD_QUANTITY', 'quantity must be a whole number, 0 to remove.', 400);
    if (qty > this.o.maxQtyPerLine) throw new AppError('QUANTITY_LIMIT', `At most ${this.o.maxQtyPerLine} of one dish per person.`, 422);
    await this.db.tx(async (q) => {
      const g = await this.group(q, groupId, true);
      this.assertOpen(g);
      await this.assertMember(q, g.id, user.id);
      const dishId = input.dish_id.trim().toUpperCase();
      if (qty === 0) {
        await q.query('DELETE FROM group_items WHERE group_id = $1 AND user_id = $2 AND dish_id = $3', [g.id, user.id, dishId]);
        return;
      }
      const d = (await q.query('SELECT * FROM dishes WHERE id = $1', [dishId])).rows[0];
      if (!d) throw new AppError('DISH_NOT_FOUND', `No dish with id ${input.dish_id}.`, 404);
      if (d.restaurant_id !== g.restaurant_id) throw new AppError('WRONG_RESTAURANT', `${d.name} is not on this group's menu (${g.restaurant_id}).`, 409);
      const c = { diet: stricterDiet(user.diet, parseDiet(input.diet)), allergens: normalizeAllergens([...user.allergens, ...(input.avoid_allergens ?? [])]) };
      const block = blockReason(c, d);
      if (block)
        throw new AppError(block.kind === 'allergen' ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED', `Not added: ${d.name} ${block.message}. Twiggy will not add it for you.`, 422);
      await q.query(
        `INSERT INTO group_items (group_id, user_id, dish_id, quantity) VALUES ($1, $2, $3, $4)
         ON CONFLICT (group_id, user_id, dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [g.id, user.id, dishId, qty],
      );
    });
    return this.view(user, groupId);
  }

  async view(user: UserCtx, groupId: string, q: Queryable = this.db): Promise<S.Group> {
    const g = await this.group(q, groupId);
    await this.assertMember(q, g.id, user.id);
    const host = (await q.query('SELECT name, lat, lng FROM users WHERE id = $1', [g.host_id])).rows[0];
    const r = (await q.query('SELECT * FROM restaurants WHERE id = $1', [g.restaurant_id])).rows[0];
    const members = (await q.query('SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 ORDER BY m.joined_at', [g.id])).rows;
    const lines = await this.lines(q, g.id);
    const total = lines.reduce((s, l) => s + l.price * l.quantity, 0);
    const order = g.order_id ? (await q.query('SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1', [g.order_id])).rows[0] : null;
    return {
      group_id: g.id,
      status: g.status,
      is_host: g.host_id === user.id,
      host_name: host.name,
      restaurant: { id: r.id, name: r.name, is_open: this.commerce.isOpen(r) },
      members: members.map((m: { id: string; name: string }) => {
        const mine = lines.filter((l) => l.user_id === m.id);
        return {
          name: m.name,
          is_host: m.id === g.host_id,
          is_you: m.id === user.id,
          items: mine.map((l) => ({ dish_id: l.dish_id, name: l.name, quantity: l.quantity, unit_price: l.price, line_total: l.price * l.quantity })),
          subtotal: mine.reduce((s, l) => s + l.price * l.quantity, 0),
        };
      }),
      item_count: lines.reduce((s, l) => s + l.quantity, 0),
      total,
      eta_minutes: lines.length ? Math.max(...lines.map((l) => l.prep_minutes)) + travelMinutes(haversineKm(host.lat, host.lng, r.lat, r.lng)) : null,
      expires_at: new Date(g.expires_at).toISOString(),
      order: order ? this.commerce.orderOut(order) : null,
      note:
        g.status === 'open'
          ? `Friends join with code ${g.id}. Each person adds their own dishes, checked against their own diet and allergies. Only the host (${host.name}) can preview and place it.`
          : `This group order is ${g.status}.`,
    };
  }

  /** Host only. Re-checks every line against its owner's current profile, then issues a single-use confirmation. */
  async preview(host: UserCtx, groupId: string): Promise<S.GroupPreview> {
    const g = await this.group(this.db, groupId);
    this.assertOpen(g);
    if (g.host_id !== host.id) throw new AppError('NOT_GROUP_HOST', 'Only the host can preview and place a group order.', 403);
    const lines = await this.lines(this.db, g.id);
    this.assertOrderable(lines);
    const group = await this.view(host, g.id);
    if (!group.restaurant.is_open) throw new AppError('RESTAURANT_CLOSED', `${group.restaurant.name} is closed right now and cannot take orders.`, 409);
    const reasons: string[] = [];
    if (group.total > this.o.highValueThreshold) reasons.push(`The total ₹${group.total} is above ₹${this.o.highValueThreshold.toLocaleString('en-IN')}.`);
    const id = `cnf_${randomBytes(12).toString('base64url')}`;
    const now = this.now();
    const expires = new Date(now.getTime() + this.o.confirmationTtlMs);
    await this.db.query(
      `INSERT INTO confirmations (id, user_id, cart_hash, total, needs_reconfirm, reconfirm_reasons, created_at, expires_at, group_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, host.id, this.hash(g.restaurant_id, lines), group.total, reasons.length > 0, reasons, now, expires, g.id],
    );
    return {
      confirmation_id: id,
      expires_at: expires.toISOString(),
      expires_in_seconds: Math.round(this.o.confirmationTtlMs / 1000),
      group,
      deliver_to: host.address,
      total: group.total,
      eta_minutes: group.eta_minutes!,
      split: group.members.filter((m) => m.subtotal > 0).map((m) => ({ name: m.name, amount: m.subtotal })),
      requires_reconfirmation: reasons.length > 0,
      reconfirmation_reasons: reasons,
      next_step: reasons.length
        ? 'Show this preview to the host, then ask them to confirm TWICE. Only after the second yes call place_group_order with user_reconfirmed=true.'
        : 'Show this preview to the host. Call place_group_order with this confirmation_id only after the host explicitly says yes.',
    };
  }

  /** The only way a group order is placed: the host's valid, unexpired, unused confirmation for these exact lines. */
  async place(host: UserCtx, groupId: string, input: { confirmation_id: string; user_reconfirmed?: boolean }): Promise<{ order: S.Order; group: S.Group }> {
    const now = this.now();
    return this.db.tx(async (q) => {
      const g = await this.group(q, groupId, true);
      const conf = (await q.query('SELECT * FROM confirmations WHERE id = $1 AND user_id = $2 AND group_id = $3 FOR UPDATE', [String(input.confirmation_id ?? '').trim(), host.id, g.id])).rows[0];
      if (!conf) throw new AppError('CONFIRMATION_INVALID', 'No valid confirmation with that id for this group. Call preview_group_order, show it to the host, and use the id it returns.', 403);
      if (conf.used_at || g.status !== 'open') throw new AppError('CONFIRMATION_USED', 'This group order was already placed or closed.', 409);
      if (new Date(conf.expires_at).getTime() <= now.getTime()) throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Call preview_group_order again and re-confirm with the host.', 410);
      if (conf.needs_reconfirm && !input.user_reconfirmed)
        throw new AppError('RECONFIRMATION_REQUIRED', `${conf.reconfirm_reasons.join(' ')} Ask the host to confirm once more, then call place_group_order with user_reconfirmed=true.`, 428);
      const lines = await this.lines(q, g.id);
      this.assertOrderable(lines);
      if (this.hash(g.restaurant_id, lines) !== conf.cart_hash)
        throw new AppError('GROUP_CHANGED', 'Someone changed the group basket after the preview. Call preview_group_order again and re-confirm with the host.', 409);
      const used = await q.query('UPDATE confirmations SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id', [conf.id, now]);
      if (!used.rows.length) throw new AppError('CONFIRMATION_USED', 'This confirmation id was already used.', 409);

      const r = (await q.query('SELECT * FROM restaurants WHERE id = $1', [g.restaurant_id])).rows[0];
      if (!this.commerce.isOpen(r)) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`, 409);
      const orderId = `ORD-${randomBytes(5).toString('hex').toUpperCase()}`;
      const items = lines.map((l) => ({ dish_id: l.dish_id, name: l.name, quantity: l.quantity, unit_price: l.price, line_total: l.price * l.quantity, for: l.member_name }));
      const total = items.reduce((s, i) => s + i.line_total, 0);
      await q.query(
        `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items, total, address, prep_minutes, travel_minutes, placed_at, group_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11)`,
        [orderId, host.id, r.id, conf.id, JSON.stringify(items), total, host.address, Math.max(...lines.map((l) => l.prep_minutes)), travelMinutes(haversineKm(host.lat, host.lng, r.lat, r.lng)), now, g.id],
      );
      await q.query("UPDATE group_orders SET status = 'placed', order_id = $2 WHERE id = $1", [g.id, orderId]);
      const group = await this.view(host, g.id, q);
      return { order: group.order!, group };
    });
  }

  // ---------- helpers ----------

  private async group(q: Queryable, groupId: string, lock = false) {
    const g = (await q.query(`SELECT * FROM group_orders WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [String(groupId ?? '').trim().toUpperCase()])).rows[0];
    if (!g) throw new AppError('GROUP_NOT_FOUND', `No group order ${groupId}.`, 404);
    return g as { id: string; host_id: string; restaurant_id: string; status: 'open' | 'placed' | 'cancelled'; order_id: string | null; expires_at: string };
  }

  private assertOpen(g: { id: string; status: string; expires_at: string }) {
    if (g.status !== 'open') throw new AppError('GROUP_CLOSED', `Group order ${g.id} is already ${g.status}.`, 409);
    if (new Date(g.expires_at).getTime() <= this.now().getTime()) throw new AppError('GROUP_EXPIRED', `Group order ${g.id} has expired. Start a new one.`, 410);
  }

  private async assertMember(q: Queryable, groupId: string, userId: string) {
    const ok = (await q.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId])).rows.length > 0;
    if (!ok) throw new AppError('NOT_IN_GROUP', `You are not in group order ${groupId}. Join it first with its code.`, 403);
  }

  private async lines(q: Queryable, groupId: string): Promise<Line[]> {
    const { rows } = await q.query(
      `SELECT gi.user_id, u.name AS member_name, u.diet, u.allergens, d.id AS dish_id, d.name, d.price, gi.quantity, d.veg_type, d.jain_friendly,
              d.allergens AS dish_allergens, d.prep_minutes
         FROM group_items gi JOIN users u ON u.id = gi.user_id JOIN dishes d ON d.id = gi.dish_id
        WHERE gi.group_id = $1 ORDER BY gi.added_at, d.id`,
      [groupId],
    );
    return rows as Line[];
  }

  /** Profiles can change after a dish was added: every line is checked again against its owner before ordering. */
  private assertOrderable(lines: Line[]) {
    if (!lines.length) throw new AppError('CART_EMPTY', 'Nobody has added anything to this group order yet.', 409);
    for (const l of lines) {
      const block = blockReason({ diet: l.diet, allergens: l.allergens }, { name: l.name, veg_type: l.veg_type, jain_friendly: l.jain_friendly, allergens: l.dish_allergens });
      if (block) throw new AppError('GROUP_ITEM_BLOCKED', `${l.member_name}'s ${l.name} ${block.message}. They need to remove it first.`, 422);
    }
  }

  private hash(restaurantId: string, lines: Line[]): string {
    const parts = lines.map((l) => `${l.user_id}:${l.dish_id}x${l.quantity}@${l.price}`).sort();
    return createHash('sha256').update(JSON.stringify([restaurantId, parts])).digest('hex');
  }
}
