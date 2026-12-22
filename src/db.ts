import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

// One tiny interface over two Postgres drivers: `pg` for a real server (Neon) and PGlite for local
// runs and tests. Same SQL dialect everywhere, so tests exercise the production queries.
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}
export interface Db extends Queryable {
  kind: 'postgres' | 'pglite';
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function openDb(opts: { url?: string; pgliteDir?: string }): Promise<Db> {
  if (opts.url) {
    const pool = new pg.Pool({ connectionString: opts.url, max: 5 });
    return {
      kind: 'postgres',
      query: async (sql, params) => ({ rows: (await pool.query(sql, params as any[])).rows }),
      exec: async (sql) => {
        await pool.query(sql);
      },
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn({ query: async (s, p) => ({ rows: (await c.query(s, p as any[])).rows }) });
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          c.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const lite = new PGlite(opts.pgliteDir ?? 'memory://');
  await lite.waitReady;
  return {
    kind: 'pglite',
    query: async (sql, params) => ({ rows: (await lite.query(sql, params as any[])).rows as any[] }),
    exec: async (sql) => {
      await lite.exec(sql);
    },
    tx: (fn) => lite.transaction((t) => fn({ query: async (s, p) => ({ rows: (await t.query(s, p as any[])).rows as any[] }) })),
    close: () => lite.close(),
  };
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL,
  cuisine text NOT NULL,
  description text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  rating double precision NOT NULL,
  open_hours text NOT NULL,
  is_open boolean NOT NULL,
  price_band int NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly boolean NOT NULL,
  spice_level int NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens text[] NOT NULL DEFAULT '{}',
  price int NOT NULL CHECK (price > 0),
  prep_minutes int NOT NULL,
  rating double precision NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name text NOT NULL,
  city text NOT NULL,
  address text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg', 'eggetarian', 'jain', 'nonveg')),
  allergens text[] NOT NULL DEFAULT '{}',
  budget int NOT NULL DEFAULT 500 CHECK (budget > 0),
  is_eval boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id),
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL,
  total int NOT NULL,
  needs_reconfirm boolean NOT NULL,
  reconfirm_reasons text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS confirmations_user_idx ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  confirmation_id text NOT NULL UNIQUE REFERENCES confirmations(id),
  items jsonb NOT NULL,
  total int NOT NULL,
  address text NOT NULL,
  prep_minutes int NOT NULL,
  travel_minutes int NOT NULL,
  placed_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  cancel_reason text
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS chat_sessions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id text NOT NULL,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, conversation_id)
);

-- Group orders: friends add to one shared basket; only the host previews and places it.
CREATE TABLE IF NOT EXISTS group_orders (
  id text PRIMARY KEY,
  host_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'placed', 'cancelled')),
  order_id text,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id text NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS group_items (
  group_id text NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id),
  quantity int NOT NULL CHECK (quantity > 0),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id, dish_id)
);
ALTER TABLE confirmations ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE confirmations ADD COLUMN IF NOT EXISTS deliver_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_for timestamptz;
CREATE TABLE IF NOT EXISTS city_waitlist (
  email text NOT NULL,
  city text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (email, city)
);
CREATE TABLE IF NOT EXISTS order_ratings (
  order_id text PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating text NOT NULL CHECK (rating IN ('up', 'down')),
  rated_at timestamptz NOT NULL DEFAULT now()
);
`;

/** Create tables and load the dataset on first boot. Ids (R001, D0001) are kept exactly as shipped. */
export async function migrateAndSeed(db: Db, dataDir = new URL('../data/', import.meta.url)): Promise<void> {
  await db.exec(SCHEMA_SQL);
  const { rows } = await db.query('SELECT count(*)::int AS n FROM restaurants');
  if (rows[0].n > 0) return;
  const restaurants = JSON.parse(await readFile(new URL('restaurants.json', dataDir), 'utf8'));
  const dishes = JSON.parse(await readFile(new URL('dishes.json', dataDir), 'utf8'));
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text, name text, city text, cuisine text, description text,
         lat float8, lng float8, rating float8, open_hours text, is_open boolean, price_band int)`,
      [JSON.stringify(restaurants)],
    );
    await q.query(
      `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text, restaurant_id text, name text, veg_type text,
         jain_friendly boolean, spice_level int, allergens text[], price int, prep_minutes int, rating float8)`,
      [JSON.stringify(dishes)],
    );
  });
}
