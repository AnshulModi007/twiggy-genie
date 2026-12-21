import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { UserCtx } from './commerce.js';
import { AppError } from './errors.js';
import { CITY_CENTERS, canonicalCity } from './geo.js';
import { normalizeAllergens, parseDiet, type Diet } from './rules.js';
import type { Profile } from './schemas.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_DAYS = 30;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, salt, hash] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

/** Tokens are random; only their SHA-256 is stored, so a database leak does not leak live sessions. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => `twg_${randomBytes(32).toString('base64url')}`;

const dietField = z.string().transform((v, ctx) => {
  const d = parseDiet(v);
  if (!d) ctx.addIssue({ code: 'custom', message: 'diet must be veg, eggetarian, jain or nonveg' });
  return d as Diet;
});
const cityField = z.string().transform((v, ctx) => {
  const c = canonicalCity(v);
  if (!c) ctx.addIssue({ code: 'custom', message: `city must be one of ${Object.keys(CITY_CENTERS).join(', ')}` });
  return c as string;
});

export const ProfileInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  city: cityField.optional(),
  address: z.string().trim().min(3).max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: dietField.optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
  budget: z.number().int().min(50).max(100000).optional(),
});
export const SignupInput = ProfileInput.extend({
  email: z.email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});
export const EvalProfileInput = z.object({
  diet: dietField,
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: cityField.default('Bengaluru'),
  budget: z.number().int().min(50).max(100000).default(500),
  name: z.string().max(80).optional(),
});

function userFromRow(r: any): UserCtx {
  return { id: r.id, email: r.email, name: r.name, city: r.city, address: r.address, lat: r.lat, lng: r.lng, diet: r.diet, allergens: r.allergens, budget: r.budget };
}

export function profileOut(u: UserCtx): Profile {
  return { user_id: u.id, name: u.name, email: u.email, city: u.city, address: u.address, lat: u.lat, lng: u.lng, diet: u.diet, allergens: u.allergens, budget: u.budget };
}

/** Default address: the city centre, so ETAs are meaningful for users created with only a city. */
function placeFor(city: string, p: { address?: string; lat?: number; lng?: number }) {
  const c = CITY_CENTERS[city];
  return { address: p.address ?? `${city} city centre`, lat: p.lat ?? c.lat, lng: p.lng ?? c.lng };
}

const DUMMY_HASH = 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64');

export class Auth {
  constructor(private readonly db: Db) {}

  private async issue(userId: string): Promise<string> {
    const token = newToken();
    await this.db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
      hashToken(token), userId, new Date(Date.now() + SESSION_DAYS * 86_400_000),
    ]);
    return token;
  }

  private async insertUser(p: { email: string; passwordHash: string; name: string; city: string; address?: string; lat?: number; lng?: number; diet: Diet; allergens: string[]; budget: number; isEval: boolean }): Promise<UserCtx> {
    const place = placeFor(p.city, p);
    const { rows } = await this.db.query(
      `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens, budget, is_eval)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [randomUUID(), p.email, p.passwordHash, p.name, p.city, place.address, place.lat, place.lng, p.diet, normalizeAllergens(p.allergens), p.budget, p.isEval],
    );
    return userFromRow(rows[0]);
  }

  async signup(raw: unknown): Promise<{ token: string; user: UserCtx }> {
    const input = SignupInput.parse(raw);
    const exists = await this.db.query('SELECT 1 FROM users WHERE email = $1', [input.email]);
    if (exists.rows.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists.', 409);
    const user = await this.insertUser({
      email: input.email, passwordHash: await hashPassword(input.password), name: input.name ?? input.email.split('@')[0],
      city: input.city ?? 'Bengaluru', address: input.address, lat: input.lat, lng: input.lng, diet: input.diet ?? 'veg',
      allergens: input.allergens ?? [], budget: input.budget ?? 500, isEval: false,
    });
    return { token: await this.issue(user.id), user };
  }

  async login(emailRaw: string, password: string): Promise<{ token: string; user: UserCtx }> {
    const email = String(emailRaw ?? '').trim().toLowerCase();
    const row = (await this.db.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
    // Hash even when the user does not exist, so response time does not reveal which emails are registered.
    const ok = await verifyPassword(String(password ?? ''), row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok) throw new AppError('BAD_CREDENTIALS', 'Wrong email or password.', 401);
    return { token: await this.issue(row.id), user: userFromRow(row) };
  }

  /** Contract endpoint for automated tests: a fresh user with exactly this profile, and a bearer token for it. */
  async createEvalUser(raw: unknown): Promise<{ token: string; user: UserCtx }> {
    const p = EvalProfileInput.parse(raw ?? {});
    const user = await this.insertUser({
      email: `eval-${randomUUID()}@eval.twiggy.local`, passwordHash: await hashPassword(randomBytes(24).toString('base64url')),
      name: p.name ?? 'Eval User', city: p.city, diet: p.diet, allergens: p.allergens, budget: p.budget, isEval: true,
    });
    return { token: await this.issue(user.id), user };
  }

  async authenticate(token: string | undefined | null): Promise<UserCtx | null> {
    if (!token || !token.startsWith('twg_')) return null;
    const { rows } = await this.db.query(
      'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()',
      [hashToken(token)],
    );
    return rows[0] ? userFromRow(rows[0]) : null;
  }

  async logout(token: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  }

  async updateProfile(user: UserCtx, raw: unknown): Promise<UserCtx> {
    const p = ProfileInput.parse(raw);
    const city = p.city ?? user.city;
    const moved = p.city && p.city !== user.city;
    const place = moved ? placeFor(city, p) : { address: p.address ?? user.address, lat: p.lat ?? user.lat, lng: p.lng ?? user.lng };
    const { rows } = await this.db.query(
      `UPDATE users SET name = $2, city = $3, address = $4, lat = $5, lng = $6, diet = $7, allergens = $8, budget = $9
        WHERE id = $1 RETURNING *`,
      [user.id, p.name ?? user.name, city, place.address, place.lat, place.lng, p.diet ?? user.diet, p.allergens ? normalizeAllergens(p.allergens) : user.allergens, p.budget ?? user.budget],
    );
    if (moved) await this.db.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    return userFromRow(rows[0]);
  }
}
