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
export interface Preview {
  cart: Cart;
  total: number;
  eta_minutes: number;
  deliver_to: string;
  requires_reconfirmation: boolean;
  reconfirmation_reasons: string[];
  expires_at: string;
}
export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
export interface Order {
  order_id: string;
  status: OrderStatus;
  restaurant: { id: string; name: string };
  items: { dish_id: string; name: string; quantity: number; line_total: number }[];
  total: number;
  deliver_to: string;
  placed_at: string;
  eta_minutes_remaining: number | null;
  timeline: { status: OrderStatus; at: string; reached: boolean }[];
  cancellable: boolean;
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
