import { useTicker } from './motion';
import { toast } from 'sonner';
import { AnimatedShinyText } from '@/components/ui/animated-shiny-text';
import { Marquee } from '@/components/ui/marquee';
import { NumberTicker } from '@/components/ui/number-ticker';
import { PHOTO_SLUGS } from './dishPhotos';
import { DishPhoto } from './photos';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ALLERGENS, CITIES, DIET_LABEL, api, rupees, session, type Cart, type Diet, type Group, type Order, type Preview, type Profile, istTime, rateOrder, type Spending } from './api';
import { Chat } from './Chat';
import { GroupPanel } from './Group';
import { Browse } from './Browse';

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

/** City names people type in addresses, mapped to the cities Twiggy delivers in. */
const CITY_ALIASES: [RegExp, string][] = [
  [/\b(bengaluru|bangalore)\b/i, 'Bengaluru'],
  [/\b(mumbai|bombay|navi mumbai|thane)\b/i, 'Mumbai'],
  [/\b(new delhi|delhi)\b/i, 'Delhi'],
  [/\b(hyderabad|secunderabad)\b/i, 'Hyderabad'],
  [/\b(chennai|madras)\b/i, 'Chennai'],
  [/\b(pune|poona)\b/i, 'Pune'],
];
const BUDGETS = [200, 350, 500, 800, 1200];

function ProfileFields({ value, onChange }: { value: Partial<Profile>; onChange: (p: Partial<Profile>) => void }) {
  const toggle = (a: string) => onChange({ ...value, allergens: value.allergens?.includes(a) ? value.allergens.filter((x) => x !== a) : [...(value.allergens ?? []), a] });
  const [cities, setCities] = useState<{ city: string; restaurants: number }[]>(CITIES.map((city) => ({ city, restaurants: 0 })));
  const [other, setOther] = useState(false);
  const [custom, setCustom] = useState(() => value.budget != null && !BUDGETS.includes(value.budget));
  useEffect(() => {
    api<{ cities: { city: string; restaurants: number }[] }>('/api/cities').then((r) => r.cities.length && setCities(r.cities), () => {});
  }, []);
  // "HSR Layout, Bangalore" picks Bengaluru, so the city is one less thing to fill in.
  const onAddress = (address: string) => {
    const hit = CITY_ALIASES.find(([re]) => re.test(address));
    onChange({ ...value, address, ...(hit ? { city: hit[1] } : {}) });
    if (hit) setOther(false);
  };
  return (
    <>
      <label>
        Delivery address
        <input value={value.address ?? ''} placeholder="Flat, street, area, city" onChange={(e) => onAddress(e.target.value)} />
      </label>
      <fieldset>
        <legend>City</legend>
        <div className="city-grid">
          {cities.map((c) => (
            <button type="button" key={c.city} className={!other && value.city === c.city ? 'on' : ''} onClick={() => { setOther(false); onChange({ ...value, city: c.city }); }}>
              <b>{c.city}</b>
              {c.restaurants > 0 && <small>{c.restaurants} restaurants</small>}
            </button>
          ))}
          <button type="button" className={other ? 'on other' : 'other'} onClick={() => { setOther(true); onChange({ ...value, city: '' }); }}>
            <b>Other city…</b>
            <small>Get notified</small>
          </button>
        </div>
        {other && <Waitlist />}
      </fieldset>
      <fieldset>
        <legend>Usual spend per order</legend>
        <div className="chips budget">
          {BUDGETS.map((b) => (
            <button type="button" key={b} className={!custom && value.budget === b ? 'on' : ''} onClick={() => { setCustom(false); onChange({ ...value, budget: b }); }}>
              {rupees(b)}
            </button>
          ))}
          <button type="button" className={custom ? 'on' : ''} onClick={() => setCustom(true)}>
            Custom
          </button>
          {custom && (
            <input type="number" min={50} max={100000} step={50} aria-label="Custom amount in rupees" value={value.budget ?? 500} onChange={(e) => onChange({ ...value, budget: Number(e.target.value) })} />
          )}
        </div>
        <small className="hint">Genie asks you twice before any order above this, and always above ₹2,000.</small>
      </fieldset>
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

/** Not a signup: there are no restaurants there yet, so we only take an email to say when there are. */
function Waitlist() {
  const [city, setCity] = useState('');
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const join = async () => {
    setErr('');
    try {
      setMsg((await api<{ message: string }>('/api/waitlist', { body: { city, email } })).message);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  if (msg) return <p className="waitlist done">{msg}</p>;
  return (
    <div className="waitlist">
      <p>Twiggy delivers in these six cities for now. Tell us yours and we'll let you know when we arrive.</p>
      <div className="row2">
        <input placeholder="Your city" value={city} onChange={(e) => setCity(e.target.value)} aria-label="Your city" />
        <input placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email for the waitlist" />
      </div>
      <button type="button" className="ghost" disabled={!city.trim() || !email.trim()} onClick={() => void join()}>
        Notify me
      </button>
      {err && <p className="warn">{err}</p>}
    </div>
  );
}

const COLLAGE = ['masala-dosa', 'butter-chicken', 'pani-puri', 'gulab-jamun', 'hyderabadi-chicken-biryani', 'pav-bhaji', 'chole-bhature', 'medu-vada', 'paneer-butter-masala'];

/** Two rows of dish photos drifting in opposite directions (Magic UI Marquee): the first screen should look like a food app. */
function Collage() {
  const pics = [...COLLAGE, ...[...PHOTO_SLUGS].filter((s) => !COLLAGE.includes(s))].filter((s) => PHOTO_SLUGS.has(s)).slice(0, 16);
  if (!pics.length) return null;
  const row = (list: string[]) => list.map((s) => <img key={s} src={`/dishes/${s}.jpg`} alt="" loading="lazy" />);
  return (
    <div className="collage-marquee" aria-hidden="true">
      <Marquee pauseOnHover className="[--duration:38s] [--gap:12px] p-1">
        {row(pics.slice(0, 8))}
      </Marquee>
      <Marquee reverse pauseOnHover className="[--duration:42s] [--gap:12px] p-1">
        {row(pics.slice(8))}
      </Marquee>
    </div>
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
        <div className="hero-pill">
          <AnimatedShinyText className="mx-0 max-w-none">✨ Diet-safe ordering, in English or Hinglish</AnimatedShinyText>
        </div>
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
        <Collage />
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
        <button className="primary" disabled={busy || (mode === 'signup' && !form.city)}>
          {busy ? 'One moment…' : mode === 'signup' ? 'Create account' : 'Log in'}
        </button>
        {mode === 'signup' && !form.city && <p className="hint">Pick one of the six cities to create an account.</p>}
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
  const [group, setGroup] = useState<Group | null>(null);
  const [view, setView] = useState<'chat' | 'browse'>('chat');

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
        <nav className="views" aria-label="View">
          <button className={view === 'chat' ? 'on' : ''} onClick={() => setView('chat')}>
            Ask Genie
          </button>
          <button className={view === 'browse' ? 'on' : ''} onClick={() => setView('browse')}>
            Browse
          </button>
        </nav>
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
        <button className="ghost cart-toggle" onClick={() => setCartOpen(!cartOpen)} aria-expanded={cartOpen}>
          Cart {cart?.item_count ? <span className="badge" key={cart.item_count}>{cart.item_count}</span> : null}
        </button>
      </header>
      <div className="main">
        <div className="pane">
          <div hidden={view !== 'chat'} className="pane-inner">
            <Chat profile={profile} onCart={setCart} onOrder={() => void refresh()} onGroup={setGroup} />
          </div>
          {view === 'browse' && <Browse profile={profile} cart={cart} onCart={setCart} />}
        </div>
        {cartOpen && <div className="backdrop" onClick={() => setCartOpen(false)} />}
        {view === 'browse' && !cartOpen && !!cart?.item_count && (
          <button className="cart-bar" onClick={() => setCartOpen(true)}>
            <span>
              <b>
                {cart.item_count} item{cart.item_count > 1 ? 's' : ''} · {rupees(cart.total)}
              </b>
              <small>from {cart.restaurant?.name}</small>
            </span>
            <span className="cb-go">View cart ›</span>
          </button>
        )}
        <aside className={`side ${cartOpen ? 'open' : ''}`}>
          <button className="sheet-handle" onClick={() => setCartOpen(false)} aria-label="Close cart">
            <span />
          </button>
          <Receipt cart={cart} onQty={changeQty} onOrdered={() => void refresh()} onBrowse={() => { setView('browse'); setCartOpen(false); }} />
          <GroupPanel profile={profile} cart={cart} group={group} setGroup={setGroup} onOrder={() => void refresh()} />
          <OrdersList orders={orders} onCart={(c) => { setCart(c); setCartOpen(true); }} />
          <SpendingCard orders={orders} />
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

/** Checkout without the chat: the same preview, the same yes (twice above ₹2,000), the same server checks. */
function Checkout({ onOrdered }: { onOrdered: () => void }) {
  const [p, setP] = useState<Preview | null>(null);
  const [twice, setTwice] = useState(false);
  const [msg, setMsg] = useState('');
  const [later, setLater] = useState(false);
  const [when, setWhen] = useState('');
  const run = async (f: () => Promise<void>) => {
    setMsg('');
    try {
      await f();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  if (!p)
    return (
      <>
        <label className="later">
          <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} /> Deliver later
          {later && <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="Delivery time" />}
        </label>
        <button
          className="primary block"
          onClick={() =>
            run(async () => {
              if (later && !when) throw new Error('Pick a delivery time, or untick "Deliver later".');
              setP(await api<Preview>('/api/orders/preview', { body: later ? { deliver_at: new Date(when).toISOString() } : {} }));
            })
          }
        >
          Review &amp; place
        </button>
        {msg && <p className="warn">{msg}</p>}
      </>
    );
  return (
    <div className="gp-confirm">
      <p>
        {rupees(p.total)} to {p.deliver_to}, {p.deliver_at ? `arriving ${istTime(p.deliver_at)}` : `about ${p.eta_minutes} min`}.
      </p>
      {p.requires_reconfirmation && <p className="pv-warn">{p.reconfirmation_reasons.join(' ')} Confirm twice.</p>}
      <div className="pv-actions">
        <button
          className="primary"
          onClick={() =>
            run(async () => {
              if (p.requires_reconfirmation && !twice) return setTwice(true);
              const o = await api<Order>('/api/orders', { body: { confirmation_id: p.confirmation_id, user_reconfirmed: twice } });
              setP(null);
              setTwice(false);
              setMsg(o.scheduled_for ? `Scheduled ${o.order_id} for ${istTime(o.scheduled_for)}.` : `Placed ${o.order_id}. Track it under Recent orders.`);
              toast.success(o.scheduled_for ? 'Order scheduled' : 'Order placed', { description: `${o.order_id} · ${rupees(o.total)}` });
              setLater(false);
              setWhen('');
              onOrdered();
            })
          }
        >
          {p.requires_reconfirmation && twice ? 'Yes, really place it' : 'Place order'}
        </button>
        <button className="ghost" onClick={() => { setP(null); setTwice(false); }}>
          Not yet
        </button>
      </div>
      {msg && <p className="warn">{msg}</p>}
    </div>
  );
}

function Receipt({ cart, onQty, onOrdered, onBrowse }: { cart: Cart | null; onQty: (id: string, q: number) => void; onOrdered: () => void; onBrowse?: () => void }) {
  const total = useTicker(cart?.total ?? 0);
  if (!cart || !cart.items.length)
    return (
      <section className="receipt empty">
        <div className="empty-icon" aria-hidden="true">🧺</div>
        <h3>Your cart is empty</h3>
        <p>Ask Genie for something, or pick it yourself. It lands here, live.</p>
        {onBrowse && (
          <button className="ghost" onClick={onBrowse}>
            Browse restaurants
          </button>
        )}
      </section>
    );
  return (
    <section className="receipt">
      <h3>Your cart</h3>
      <div className="from">{cart.restaurant?.name}</div>
      <ul>
        {cart.items.map((i) => (
          <li key={i.dish_id}>
            <DishPhoto name={i.name} size={40} />
            <span className="nm">
              <span className="nm-line">
                <span className={`dot ${i.veg_type}`} title={i.veg_type} />
                {i.name}
              </span>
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
        <span className="ticker">{rupees(total)}</span>
      </div>
      <div className="meta">Free delivery · about {cart.eta_minutes} min</div>
      {cart.warnings.map((w) => (
        <p className="warn" key={w}>
          {w}
        </p>
      ))}
      <Checkout key={cart.total + ':' + cart.item_count} onOrdered={onOrdered} />
      <p className="hint">Or ask Genie to “place the order”.</p>
    </section>
  );
}

const STATUS_LABEL: Record<string, string> = { SCHEDULED: 'Scheduled', PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

function OrdersList({ orders, onCart }: { orders: Order[]; onCart: (c: Cart) => void }) {
  const [err, setErr] = useState('');
  if (!orders.length) return null;
  const again = async (id: string) => {
    setErr('');
    try {
      const r = await api<{ cart: Cart; skipped: { name: string; reason: string }[] }>(`/api/orders/${id}/reorder`, { method: 'POST' });
      onCart(r.cart);
      if (r.skipped.length) setErr(`Skipped: ${r.skipped.map((s) => s.reason).join(' ')}`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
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
              {o.status === 'SCHEDULED' && o.scheduled_for && <small className="when">Arrives {istTime(o.scheduled_for)}</small>}
            </span>
            <span className="ord-right">
              <span className={`status ${o.status}`}>{STATUS_LABEL[o.status]}</span>
              <span className="ord-actions">
                {o.status === 'DELIVERED' &&
                  (['up', 'down'] as const).map((r) => (
                    <button key={r} className={`thumb ${o.rating === r ? 'on' : ''}`} aria-label={r === 'up' ? 'Thumbs up' : 'Thumbs down'} onClick={() => rateOrder(o.order_id, r).catch((e) => setErr(e.message))}>
                      {r === 'up' ? '👍' : '👎'}
                    </button>
                  ))}
                <button className="link" onClick={() => void again(o.order_id)}>
                  Order again
                </button>
              </span>
            </span>
          </li>
        ))}
      </ul>
      {err && <p className="warn">{err}</p>}
    </section>
  );
}

/** Last 30 days at a glance; refetched whenever the order list changes. */
function SpendingCard({ orders }: { orders: Order[] }) {
  const [s, setS] = useState<Spending | null>(null);
  const key = orders.map((o) => o.order_id + o.status).join();
  useEffect(() => {
    api<Spending>('/api/insights/spending?days=30').then(setS, () => setS(null));
  }, [key]);
  if (!s || !s.orders) return null;
  const max = Math.max(...s.by_week.map((w) => w.total), 1);
  return (
    <section className="spend">
      <h3>Last 30 days</h3>
      <p className="spend-total">
        ₹<NumberTicker value={s.total} className="spend-num" /> <small>on {s.orders} order{s.orders === 1 ? '' : 's'} · avg {rupees(s.average_order)}</small>
      </p>
      {s.by_week.length > 1 && (
        <ul className="weeks" aria-label="Spending by week">
          {s.by_week.map((w) => (
            <li key={w.week_start} title={`Week of ${w.week_start}: ${rupees(w.total)}`}>
              <span style={{ height: `${Math.max(6, (w.total / max) * 100)}%` }} />
            </li>
          ))}
        </ul>
      )}
      {s.top_restaurant && (
        <p className="muted small">
          Most from {s.top_restaurant.name} ({s.top_restaurant.orders}×){s.favourite_dish ? ` · favourite: ${s.favourite_dish.name}` : ''}
        </p>
      )}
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
          <button className="primary" disabled={!form.city}>Save</button>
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
