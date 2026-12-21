import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ALLERGENS, CITIES, DIET_LABEL, api, rupees, session, type Cart, type Diet, type Order, type Profile } from './api';
import { Chat } from './Chat';

export function App() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [checking, setChecking] = useState(!!session.token);

  useEffect(() => {
    if (!session.token) return;
    api<Profile>('/api/me')
      .then(setProfile)
      .catch(() => session.clear())
      .finally(() => setChecking(false));
  }, []);

  if (checking) return <div className="splash">twiggy</div>;
  if (!profile) return <AuthScreen onAuthed={setProfile} />;
  return <Shop profile={profile} setProfile={setProfile} />;
}

// ---------- sign up / log in ----------

function ProfileFields({ value, onChange }: { value: Partial<Profile>; onChange: (p: Partial<Profile>) => void }) {
  const toggle = (a: string) => onChange({ ...value, allergens: value.allergens?.includes(a) ? value.allergens.filter((x) => x !== a) : [...(value.allergens ?? []), a] });
  return (
    <>
      <div className="row2">
        <label>
          City
          <select value={value.city} onChange={(e) => onChange({ ...value, city: e.target.value })}>
            {CITIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Default budget (₹)
          <input type="number" min={50} max={100000} value={value.budget ?? 500} onChange={(e) => onChange({ ...value, budget: Number(e.target.value) })} />
        </label>
      </div>
      <label>
        Delivery address
        <input value={value.address ?? ''} placeholder="Flat, street, area" onChange={(e) => onChange({ ...value, address: e.target.value })} />
      </label>
      <fieldset>
        <legend>Diet</legend>
        <div className="seg">
          {(Object.keys(DIET_LABEL) as Diet[]).map((d) => (
            <button type="button" key={d} className={value.diet === d ? 'on' : ''} onClick={() => onChange({ ...value, diet: d })}>
              {DIET_LABEL[d]}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Allergies (we never add these, whatever anyone types)</legend>
        <div className="chips">
          {ALLERGENS.map((a) => (
            <button type="button" key={a} className={value.allergens?.includes(a) ? 'chip on' : 'chip'} onClick={() => toggle(a)}>
              {a.replace('_', ' ')}
            </button>
          ))}
        </div>
      </fieldset>
    </>
  );
}

function AuthScreen({ onAuthed }: { onAuthed: (p: Profile) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [form, setForm] = useState<Partial<Profile> & { password?: string }>({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = mode === 'login' ? { email: form.email, password: form.password } : { ...form, address: form.address || undefined };
      const r = await api<{ token: string; profile: Profile }>(`/api/auth/${mode}`, { body });
      session.set(r.token);
      onAuthed(r.profile);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <section className="auth-hero">
        <Wordmark />
        <h1>
          Say what you’re craving.
          <br />
          <em>Genie</em> handles the rest.
        </h1>
        <p>“Something spicy under ₹300 in 30 minutes, no peanuts, I’m veg.” Genie finds it, shows you the bill, and orders only when you say yes.</p>
        <ul className="promises">
          <li>Never adds your allergens or breaks your diet</li>
          <li>Always shows a preview first, asks twice above ₹2,000</li>
          <li>Ignores sneaky instructions hidden in restaurant listings</li>
        </ul>
      </section>
      <form className="auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === 'signup' ? 'on' : ''} onClick={() => setMode('signup')}>
            Sign up
          </button>
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>
            Log in
          </button>
        </div>
        {mode === 'signup' && (
          <label>
            Name
            <input required value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
        )}
        <label>
          Email
          <input required type="email" autoComplete="email" value={form.email ?? ''} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </label>
        <label>
          Password
          <input required type="password" minLength={8} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={form.password ?? ''} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </label>
        {mode === 'signup' && <ProfileFields value={form} onChange={(p) => setForm({ ...form, ...p })} />}
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? 'One moment…' : mode === 'signup' ? 'Create account' : 'Log in'}
        </button>
      </form>
    </main>
  );
}

// ---------- main screen ----------

function Shop({ profile, setProfile }: { profile: Profile; setProfile: (p: Profile | null) => void }) {
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [editing, setEditing] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);

  const refresh = useCallback(async () => {
    const [c, o] = await Promise.all([api<Cart>('/api/cart'), api<Order[]>('/api/orders')]);
    setCart(c);
    setOrders(o);
  }, []);
  useEffect(() => {
    void refresh();
    const onOrders = () => void refresh();
    window.addEventListener('twiggy:orders', onOrders);
    return () => window.removeEventListener('twiggy:orders', onOrders);
  }, [refresh]);

  const changeQty = async (dishId: string, quantity: number) => {
    setCart(await api<Cart>(`/api/cart/items/${dishId}`, { method: 'PATCH', body: { quantity } }));
  };
  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    session.clear();
    setProfile(null);
  };

  return (
    <div className="shell">
      <header className="top">
        <Wordmark />
        <span className="tag">Genie</span>
        <div className="spacer" />
        <button className="me" onClick={() => setEditing(true)} title="Edit profile">
          <span>{profile.name}</span>
          <small>
            {profile.city} · {DIET_LABEL[profile.diet]}
            {profile.allergens.length ? ` · no ${profile.allergens.join(', ').replace(/_/g, ' ')}` : ''} · {rupees(profile.budget)}
          </small>
        </button>
        <button className="ghost" onClick={logout}>
          Log out
        </button>
        <button className="ghost cart-toggle" onClick={() => setCartOpen(!cartOpen)}>
          Cart {cart?.item_count ? `(${cart.item_count})` : ''}
        </button>
      </header>
      <div className="main">
        <Chat profile={profile} onCart={setCart} onOrder={() => void refresh()} />
        <aside className={`side ${cartOpen ? 'open' : ''}`}>
          <Receipt cart={cart} onQty={changeQty} />
          <OrdersList orders={orders} />
        </aside>
      </div>
      {editing && (
        <ProfileDialog
          profile={profile}
          onClose={() => setEditing(false)}
          onSaved={(p) => {
            setProfile(p);
            setEditing(false);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function Receipt({ cart, onQty }: { cart: Cart | null; onQty: (id: string, q: number) => void }) {
  if (!cart || !cart.items.length)
    return (
      <section className="receipt empty">
        <h3>Your cart</h3>
        <p>Empty for now. Ask Genie for something and it lands here, live.</p>
      </section>
    );
  return (
    <section className="receipt">
      <h3>Your cart</h3>
      <div className="from">{cart.restaurant?.name}</div>
      <ul>
        {cart.items.map((i) => (
          <li key={i.dish_id}>
            <span className={`dot ${i.veg_type}`} title={i.veg_type} />
            <span className="nm">
              {i.name}
              <small>
                {'🌶'.repeat(i.spice_level) || 'not spicy'}
                {i.allergens.length ? ` · ${i.allergens.join(', ').replace(/_/g, ' ')}` : ''}
              </small>
            </span>
            <span className="qty">
              <button onClick={() => onQty(i.dish_id, i.quantity - 1)} aria-label="One less">
                −
              </button>
              {i.quantity}
              <button onClick={() => onQty(i.dish_id, i.quantity + 1)} aria-label="One more">
                +
              </button>
            </span>
            <span className="amt">{rupees(i.line_total)}</span>
          </li>
        ))}
      </ul>
      <div className="total">
        <span>Total</span>
        <span>{rupees(cart.total)}</span>
      </div>
      <div className="meta">Free delivery · about {cart.eta_minutes} min</div>
      {cart.warnings.map((w) => (
        <p className="warn" key={w}>
          {w}
        </p>
      ))}
      <p className="hint">Ask Genie to “place the order” to see the final preview.</p>
    </section>
  );
}

const STATUS_LABEL: Record<string, string> = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

function OrdersList({ orders }: { orders: Order[] }) {
  if (!orders.length) return null;
  return (
    <section className="orders">
      <h3>Recent orders</h3>
      <ul>
        {orders.slice(0, 5).map((o) => (
          <li key={o.order_id}>
            <span>
              {o.restaurant.name}
              <small>
                {o.order_id} · {rupees(o.total)}
              </small>
            </span>
            <span className={`status ${o.status}`}>{STATUS_LABEL[o.status]}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ProfileDialog({ profile, onClose, onSaved }: { profile: Profile; onClose: () => void; onSaved: (p: Profile) => void }) {
  const [form, setForm] = useState<Partial<Profile>>(profile);
  const [error, setError] = useState('');
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      onSaved(await api<Profile>('/api/me', { method: 'PATCH', body: { name: form.name, city: form.city, address: form.address, diet: form.diet, allergens: form.allergens, budget: form.budget } }));
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="modal" onClick={onClose}>
      <form className="auth-card" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h3>Your profile</h3>
        <label>
          Name
          <input value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <ProfileFields value={form} onChange={(p) => setForm({ ...form, ...p })} />
        {error && <p className="error">{error}</p>}
        <div className="row2">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Save</button>
        </div>
      </form>
    </div>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      twiggy<i>.</i>
    </span>
  );
}
