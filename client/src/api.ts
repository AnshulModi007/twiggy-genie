export type Diet = 'veg' | 'eggetarian' | 'jain' | 'nonveg';
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'] as const;

export interface Profile {
  user_id: string;
  name: string;
  email: string;
  city: string;
  address: string;
  diet: Diet;
  allergens: string[];
  budget: number;
}
export interface CartItem {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  spice_level: number;
  allergens: string[];
}
export interface Cart {
  restaurant: { id: string; name: string; is_open: boolean } | null;
  items: CartItem[];
  item_count: number;
  total: number;
  eta_minutes: number | null;
  warnings: string[];
}
export interface GroupLine {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}
export interface Group {
  group_id: string;
  status: 'open' | 'placed' | 'cancelled';
  is_host: boolean;
  host_name: string;
  restaurant: { id: string; name: string; is_open: boolean };
  members: { name: string; is_host: boolean; is_you: boolean; items: GroupLine[]; subtotal: number }[];
  item_count: number;
  total: number;
  eta_minutes: number | null;
  expires_at: string;
  order: Order | null;
  note: string;
}
export interface MenuDish {
  id: string;
  name: string;
  price: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  spice_level: number;
  safe_for_you: boolean;
}
/** A personal preview has a cart; a group preview has the group and the split per person. */
export interface Preview {
  confirmation_id?: string;
  cart?: Cart;
  group?: Group;
  split?: { name: string; amount: number }[];
  total: number;
  eta_minutes: number;
  deliver_to: string;
  requires_reconfirmation: boolean;
  reconfirmation_reasons: string[];
  expires_at: string;
  deliver_at?: string | null;
}
export type OrderStatus = 'SCHEDULED' | 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
export interface Order {
  order_id: string;
  status: OrderStatus;
  restaurant: { id: string; name: string };
  items: { dish_id: string; name: string; quantity: number; line_total: number; for?: string }[];
  total: number;
  deliver_to: string;
  placed_at: string;
  eta_minutes_remaining: number | null;
  timeline: { status: OrderStatus; at: string; reached: boolean }[];
  cancellable: boolean;
  estimated_delivery_at?: string | null;
  scheduled_for?: string | null;
  rating?: 'up' | 'down' | null;
}
export interface Spending {
  days: number;
  orders: number;
  total: number;
  average_order: number;
  top_restaurant: { name: string; orders: number; total: number } | null;
  favourite_dish: { name: string; times: number } | null;
  by_week: { week_start: string; total: number; orders: number }[];
}
/** "1:00 pm, Wed 23 Dec" in India time. */
export function istTime(iso: string): string {
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', weekday: 'short', day: 'numeric', month: 'short' });
}
/** Thumbs up or down for a delivered order; refreshes the order lists. */
export async function rateOrder(id: string, rating: 'up' | 'down'): Promise<Order> {
  const o = await api<Order>(`/api/orders/${id}/rating`, { body: { rating } });
  window.dispatchEvent(new Event('twiggy:orders'));
  return o;
}
export interface TurnStats {
  mode: string;
  latency_ms: number;
  tool_calls: number;
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

const TOKEN_KEY = 'twiggy_token';
export const session = {
  get token() {
    return localStorage.getItem(TOKEN_KEY);
  },
  set(token: string) {
    localStorage.setItem(TOKEN_KEY, token);
  },
  clear() {
    localStorage.removeItem(TOKEN_KEY);
  },
};

const headers = () => ({ 'content-type': 'application/json', ...(session.token ? { authorization: `Bearer ${session.token}` } : {}) });

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, { method: opts.method ?? (opts.body ? 'POST' : 'GET'), headers: headers(), body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'ERROR', data?.error?.message ?? res.statusText);
  return data as T;
}

/** Read a server-sent event stream from a fetch (so the token stays in a header, not the URL). */
export async function* eventStream(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): AsyncGenerator<any> {
  const res = await fetch(path, { method: init.method ?? 'POST', headers: headers(), body: init.body ? JSON.stringify(init.body) : undefined, signal: init.signal });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => null);
    throw new ApiError(res.status, data?.error?.code ?? 'ERROR', data?.error?.message ?? res.statusText);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = block.split('\n').find((l) => l.startsWith('data: '));
      if (line) yield JSON.parse(line.slice(6));
    }
  }
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
export const DIET_LABEL: Record<Diet, string> = { veg: 'Vegetarian', eggetarian: 'Eggetarian', jain: 'Jain', nonveg: 'Non-veg' };
