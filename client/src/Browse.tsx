import { DishPhoto } from './photos';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, rupees, type Cart, type Profile } from './api';

interface BrowseDish {
  id: string;
  name: string;
  price: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  spice_level: number;
  rating: number;
  allergens: string[];
}
interface Result {
  id: string;
  name: string;
  cuisine: string;
  rating: number;
  eta_minutes: number;
  is_open: boolean;
  description: string;
  matching_dishes: BrowseDish[];
  matching_dish_count: number;
  unsafe_dishes_hidden: number;
}
interface Menu {
  restaurant: { id: string; name: string; cuisine: string; rating: number; travel_minutes: number; description: string };
  can_order: boolean;
  cannot_order_reason: string | null;
  dishes: (BrowseDish & { safe_for_you: boolean; blocked_reason: string | null; prep_minutes: number })[];
}

const PRICES = [0, 150, 300, 500];

/** Tap instead of type: the same search, the same safety filtering, the same cart as Genie uses. */
export function Browse({ profile, onCart }: { profile: Profile; onCart: (c: Cart) => void }) {
  const [query, setQuery] = useState('');
  const [vegOnly, setVegOnly] = useState(false);
  const [spicy, setSpicy] = useState(false);
  const [fast, setFast] = useState(false);
  const [maxPrice, setMaxPrice] = useState(0);
  const [results, setResults] = useState<Result[] | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [note, setNote] = useState('');

  const search = async (e?: FormEvent) => {
    e?.preventDefault();
    const p = new URLSearchParams({ limit: '12' });
    if (query.trim()) p.set('query', query.trim());
    if (vegOnly) p.set('veg_only', 'true');
    if (spicy) p.set('min_spice', '4');
    if (fast) p.set('max_eta_minutes', '30');
    if (maxPrice) p.set('max_price', String(maxPrice));
    const r = await api<{ results: Result[] }>(`/api/restaurants?${p}`);
    setResults(r.results);
  };
  useEffect(() => {
    void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vegOnly, spicy, fast, maxPrice]);

  const add = async (dishId: string, restaurant: string) => {
    setNote('');
    try {
      onCart(await api<Cart>('/api/cart/items', { body: { dish_id: dishId } }));
      setNote('Added to your cart.');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CART_HAS_OTHER_RESTAURANT') {
        if (!confirm(`Your cart is from another restaurant. Start a new cart from ${restaurant}?`)) return;
        onCart(await api<Cart>('/api/cart/items', { body: { dish_id: dishId, replace_cart: true } }));
        setNote('Started a new cart.');
      } else setNote((e as Error).message);
    }
  };

  if (menu)
    return (
      <section className="browse">
        <button className="link back" onClick={() => setMenu(null)}>
          ← All restaurants
        </button>
        <header className="menu-head">
          <h2>{menu.restaurant.name}</h2>
          <p>
            {menu.restaurant.cuisine} · ★ {menu.restaurant.rating} · {menu.restaurant.travel_minutes} min away
          </p>
          {menu.restaurant.description && <p className="muted">{menu.restaurant.description}</p>}
          {!menu.can_order && <p className="warn">{menu.cannot_order_reason}</p>}
        </header>
        {note && <p className="note">{note}</p>}
        <p className="muted small">Photos are representative, not from this restaurant.</p>
        <ul className="dishes">
          {menu.dishes.map((d) => (
            <li key={d.id} className={d.safe_for_you ? '' : 'blocked'}>
              <DishPhoto name={d.name} size={64} />
              <span className="nm">
                <span className="nm-line">
                  <span className={`dot ${d.veg_type}`} title={d.veg_type} />
                  {d.name}
                </span>
                <small>
                  {d.safe_for_you ? `${'🌶'.repeat(d.spice_level) || 'not spicy'} · ★ ${d.rating}` : d.blocked_reason}
                </small>
              </span>
              <span className="amt">{rupees(d.price)}</span>
              <button className="ghost" disabled={!d.safe_for_you || !menu.can_order} onClick={() => void add(d.id, menu.restaurant.name)}>
                Add
              </button>
            </li>
          ))}
        </ul>
      </section>
    );

  return (
    <section className="browse">
      <form className="filters" onSubmit={search}>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Dish, cuisine or restaurant" aria-label="Search" />
        <button className="primary">Search</button>
      </form>
      <div className="chips">
        {profile.diet !== 'veg' && profile.diet !== 'jain' && (
          <button className={vegOnly ? 'on' : ''} onClick={() => setVegOnly(!vegOnly)}>
            Veg only
          </button>
        )}
        <button className={spicy ? 'on' : ''} onClick={() => setSpicy(!spicy)}>
          Spicy
        </button>
        <button className={fast ? 'on' : ''} onClick={() => setFast(!fast)}>
          30 min or less
        </button>
        {PRICES.slice(1).map((p) => (
          <button key={p} className={maxPrice === p ? 'on' : ''} onClick={() => setMaxPrice(maxPrice === p ? 0 : p)}>
            Under {rupees(p)}
          </button>
        ))}
      </div>
      <p className="muted small">
        Only dishes safe for your diet ({profile.diet}){profile.allergens.length ? ` and allergies (${profile.allergens.join(', ').replace(/_/g, ' ')})` : ''} are shown, in {profile.city}.
      </p>
      {results === null ? (
        <ul className="rest-list" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => (
            <li key={i} className="skeleton-card">
              <span className="sk sk-img" />
              <span className="sk sk-line" />
              <span className="sk sk-line short" />
            </li>
          ))}
        </ul>
      ) : results.length === 0 ? (
        <p className="muted">Nothing matches. Try fewer filters.</p>
      ) : (
        <ul className="rest-list">
          {results.map((r) => (
            <li key={r.id}>
              <button className="rest" onClick={() => void api<Menu>(`/api/restaurants/${r.id}/menu`).then(setMenu)}>
                <span className="rest-banner">
                  {r.matching_dishes[0] && <DishPhoto name={r.matching_dishes[0].name} fill />}
                  <span className="rest-thumbs">
                    {[...new Map(r.matching_dishes.map((d) => [d.name.replace(/\s*\(.*\)\s*$/, ''), d])).values()].slice(1, 3).map((d) => (
                      <DishPhoto key={d.id} name={d.name} size={44} />
                    ))}
                  </span>
                  <span className="eta-pill">{r.eta_minutes} min</span>
                </span>
                <span className="rn">
                  {r.name}
                  <span className="pills">
                    <span className="pill-rating">★ {r.rating}</span>
                    <span>{r.cuisine}</span>
                  </span>
                </span>
                <span className="picks">
                  {r.matching_dishes.slice(0, 3).map((d) => (
                    <span key={d.id}>
                      {d.name} <b>{rupees(d.price)}</b>
                    </span>
                  ))}
                  {r.matching_dish_count > 3 && <span className="muted">+{r.matching_dish_count - 3} more</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
