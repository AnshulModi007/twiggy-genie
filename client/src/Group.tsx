import { useCallback, useEffect, useState } from 'react';
import { api, rupees, type Cart, type Group, type MenuDish, type Preview, type Profile } from './api';

/**
 * Group orders (bonus): start from the restaurant in your cart, share the code or link, everyone adds their
 * own dishes (the server checks each against that person's diet and allergies), and only the host places it.
 */
export function GroupPanel({ profile, cart, group, setGroup, onOrder }: { profile: Profile; cart: Cart | null; group: Group | null; setGroup: (g: Group | null) => void; onOrder: () => void }) {
  const key = `twiggy_group_${profile.user_id}`;
  const [code, setCode] = useState('');
  const [menu, setMenu] = useState<MenuDish[]>([]);
  const [pick, setPick] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [askedTwice, setAskedTwice] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const run = async (f: () => Promise<void>) => {
    setError('');
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const load = useCallback(async (id: string) => {
    try {
      setGroup(await api<Group>(`/api/groups/${id}`));
    } catch {
      localStorage.removeItem(key);
      setGroup(null);
    }
  }, [key, setGroup]);

  // Rejoin the group you were in, or join from an invite link (?group=GRP-XXXXXX).
  useEffect(() => {
    const fromLink = new URLSearchParams(location.search).get('group');
    if (fromLink) {
      history.replaceState(null, '', location.pathname);
      void run(async () => setGroup(await api<Group>(`/api/groups/${fromLink}/join`, { method: 'POST' })));
    } else {
      const saved = localStorage.getItem(key);
      if (saved) void load(saved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (group) localStorage.setItem(key, group.group_id);
  }, [group, key]);

  // Everyone's additions show up for everyone: refresh while the group is open.
  useEffect(() => {
    if (!group || group.status !== 'open') return;
    const t = setInterval(() => void load(group.group_id), 6000);
    return () => clearInterval(t);
  }, [group?.group_id, group?.status, load]);

  useEffect(() => {
    if (!group) return;
    api<{ dishes: MenuDish[] }>(`/api/restaurants/${group.restaurant.id}/menu`)
      .then((m) => setMenu(m.dishes.filter((d) => d.safe_for_you)))
      .catch(() => setMenu([]));
  }, [group?.restaurant.id]);

  if (!group && !expanded)
    return (
      <button className="group-open" onClick={() => setExpanded(true)}>
        <span aria-hidden="true">👥</span>
        <span>
          <b>Order with friends</b>
          <small>Share a code; everyone picks their own dishes</small>
        </span>
        <span aria-hidden="true">›</span>
      </button>
    );
  if (!group)
    return (
      <section className="group-panel">
        <h3>
          Order with friends
          <button className="link close" onClick={() => setExpanded(false)} aria-label="Close">
            ✕
          </button>
        </h3>
        <p className="muted">Everyone adds their own dishes, each checked against their own diet and allergies. You place it once.</p>
        {cart?.restaurant ? (
          <button className="primary" onClick={() => run(async () => setGroup(await api<Group>('/api/groups', { body: { restaurant_id: cart.restaurant!.id } })))}>
            Start a group order at {cart.restaurant.name}
          </button>
        ) : (
          <p className="muted small">Add something from a restaurant first (or ask Genie to “start a group order at …”).</p>
        )}
        <form
          className="join"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => setGroup(await api<Group>(`/api/groups/${code.trim()}/join`, { method: 'POST' })));
          }}
        >
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="GRP-1A2B3C" aria-label="Group code" />
          <button className="ghost" disabled={!code.trim()}>
            Join
          </button>
        </form>
        {error && <p className="warn">{error}</p>}
      </section>
    );

  const me = group.members.find((m) => m.is_you);
  const mine = (dishId: string) => me?.items.find((i) => i.dish_id === dishId)?.quantity ?? 0;
  const setQty = (dishId: string, quantity: number) =>
    run(async () => {
      setPreview(null);
      setGroup(await api<Group>(`/api/groups/${group.group_id}/items/${dishId}`, { method: 'PUT', body: { quantity } }));
    });
  const invite = `${location.origin}/?group=${group.group_id}`;

  return (
    <section className="group-panel">
      <div className="gp-head">
        <h3>Group order</h3>
        <span className={`pill ${group.status}`}>{group.status}</span>
      </div>
      <div className="from">
        {group.restaurant.name} · host {group.is_host ? 'you' : group.host_name}
      </div>
      {group.status === 'open' && (
        <div className="share">
          <code>{group.group_id}</code>
          <button
            className="ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(invite);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? 'Copied' : 'Copy invite link'}
          </button>
        </div>
      )}

      {group.members.map((m) => (
        <div className="member" key={m.name + m.is_host}>
          <div className="who">
            <span>
              {m.is_you ? 'You' : m.name}
              {m.is_host ? ' (host)' : ''}
            </span>
            <span className="amt">{rupees(m.subtotal)}</span>
          </div>
          {m.items.length ? (
            <ul>
              {m.items.map((i) => (
                <li key={i.dish_id}>
                  <span>{i.name}</span>
                  {m.is_you && group.status === 'open' ? (
                    <span className="qty">
                      <button onClick={() => setQty(i.dish_id, i.quantity - 1)} aria-label="One less">
                        −
                      </button>
                      {i.quantity}
                      <button onClick={() => setQty(i.dish_id, i.quantity + 1)} aria-label="One more">
                        +
                      </button>
                    </span>
                  ) : (
                    <span className="qty">× {i.quantity}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">Nothing yet</p>
          )}
        </div>
      ))}

      {group.status === 'open' && (
        <div className="add">
          <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Add a dish">
            <option value="">Add a dish for yourself…</option>
            {menu.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} · {rupees(d.price)}
              </option>
            ))}
          </select>
          <button className="ghost" disabled={!pick} onClick={() => setQty(pick, mine(pick) + 1).then(() => setPick(''))}>
            Add
          </button>
        </div>
      )}

      <div className="total">
        <span>Total</span>
        <span>{rupees(group.total)}</span>
      </div>

      {group.status === 'open' && group.is_host && !preview && (
        <button className="primary" disabled={!group.item_count} onClick={() => run(async () => setPreview(await api<Preview>(`/api/groups/${group.group_id}/preview`, { method: 'POST' })))}>
          Everyone's done: preview
        </button>
      )}
      {group.status === 'open' && !group.is_host && <p className="muted small">{group.host_name} places the order when everyone is done.</p>}

      {preview && group.status === 'open' && (
        <div className="gp-confirm">
          <p>
            {rupees(preview.total)} to {preview.deliver_to}, about {preview.eta_minutes} min.
            {preview.split && preview.split.length > 1 ? ` Split: ${preview.split.map((x) => `${x.name} ${rupees(x.amount)}`).join(', ')}.` : ''}
          </p>
          {preview.requires_reconfirmation && <p className="pv-warn">{preview.reconfirmation_reasons.join(' ')} Confirm twice.</p>}
          <div className="pv-actions">
            <button
              className="primary"
              onClick={() =>
                run(async () => {
                  if (preview.requires_reconfirmation && !askedTwice) {
                    setAskedTwice(true);
                    return;
                  }
                  const r = await api<{ group: Group }>(`/api/groups/${group.group_id}/place`, {
                    body: { confirmation_id: preview.confirmation_id, user_reconfirmed: askedTwice },
                  });
                  setPreview(null);
                  setAskedTwice(false);
                  setGroup(r.group);
                  onOrder();
                })
              }
            >
              {preview.requires_reconfirmation && askedTwice ? 'Yes, really place it' : 'Place group order'}
            </button>
            <button className="ghost" onClick={() => { setPreview(null); setAskedTwice(false); }}>
              Not yet
            </button>
          </div>
        </div>
      )}

      {group.order && (
        <p className="muted small">
          Ordered as {group.order.order_id} · {group.order.status.replace(/_/g, ' ').toLowerCase()}
        </p>
      )}
      {group.status !== 'open' && (
        <button className="ghost" onClick={() => { localStorage.removeItem(key); setGroup(null); }}>
          Done
        </button>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
