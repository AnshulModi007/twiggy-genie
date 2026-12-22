import { toast } from 'sonner';
import { BorderBeam } from '@/components/ui/border-beam';
import { Confetti } from '@/components/ui/confetti';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { DishPhoto } from './photos';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { DIET_LABEL, api, eventStream, istTime, rateOrder, rupees, type Cart, type Group, type Order, type OrderStatus, type Preview, type Profile, type TurnStats } from './api';

interface ToolRow {
  id: string;
  name: string;
  args: unknown;
  ok?: boolean;
  ms?: number;
  summary?: string;
}
interface Msg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolRow[];
  mode?: string;
  preview?: Preview;
  order?: Order;
  stats?: TurnStats;
  error?: string;
  pending?: boolean;
  /** Why Genie is waiting right now (rate limit, model switch). */
  status?: string;
}

const uid = () => Math.random().toString(36).slice(2, 10);

/** Used until the server's personalised suggestions arrive. */
function fallbackSuggestions(): string[] {
  const h = new Date().getHours();
  const slot =
    h >= 6 && h < 11
      ? 'Something light for breakfast under ₹200'
      : h >= 11 && h < 16
        ? 'A filling veg lunch under ₹350 in 40 minutes'
        : h >= 16 && h < 19
          ? 'Evening chaat, not too spicy'
          : 'Spicy biryani for two, quick delivery';
  return [slot, 'Order something spicy under ₹300 that arrives in 30 minutes', 'Kuch meetha chahiye, 150 ke andar', 'Where is my order?'];
}

/** Tiny, safe markdown: escape first, then bold and line breaks. */
function renderText(t: string) {
  const esc = t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/^[-*] (.*)$/gm, '• $1').replace(/\n/g, '<br/>');
}

export function Chat({ profile, onCart, onOrder, onGroup }: { profile: Profile; onCart: (c: Cart) => void; onOrder: () => void; onGroup?: (g: Group) => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  // The conversation id is kept per user, so a reload brings the chat back (it is saved on the server).
  const convKey = `twiggy_conv_${profile.user_id}`;
  const [conv, setConv] = useState(() => localStorage.getItem(convKey) ?? uid());
  const [speak, setSpeak] = useState(false);
  const [lang, setLang] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const [listening, setListening] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const [chips, setChips] = useState<string[]>(fallbackSuggestions);
  useEffect(() => {
    api<{ suggestions: string[] }>('/api/suggestions')
      .then((r) => r.suggestions.length && setChips(r.suggestions))
      .catch(() => {});
  }, [msgs.length === 0]);
  useEffect(() => {
    localStorage.setItem(convKey, conv);
    let gone = false;
    api<{ messages: { role: 'user' | 'assistant'; text: string }[] }>(`/api/chat/${conv}`)
      .then(({ messages }) => {
        if (!gone && messages.length) setMsgs((now) => (now.length ? now : messages.map((m) => ({ id: uid(), role: m.role, text: m.text, tools: [] }))));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [conv, convKey]);

  // Braces matter: newer Chromium returns a Promise from scrollIntoView, and React would call it as a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [msgs]);

  const patch = (id: string, f: (m: Msg) => Msg) => setMsgs((all) => all.map((m) => (m.id === id ? f(m) : m)));

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    setInput('');
    setBusy(true);
    const aid = uid();
    setMsgs((m) => [...m, { id: uid(), role: 'user', text: message, tools: [] }, { id: aid, role: 'assistant', text: '', tools: [], pending: true }]);
    let finalText = '';
    try {
      for await (const e of eventStream('/api/chat', { body: { conversation_id: conv, message } })) {
        if (e.type === 'text') {
          finalText += e.delta;
          patch(aid, (m) => ({ ...m, status: undefined, text: m.text + e.delta }));
        } else if (e.type === 'mode') patch(aid, (m) => ({ ...m, mode: e.mode }));
        else if (e.type === 'tool_start') patch(aid, (m) => ({ ...m, status: undefined, tools: [...m.tools, { id: e.id, name: e.name, args: e.args }] }));
        else if (e.type === 'status') patch(aid, (m) => ({ ...m, status: e.message }));
        else if (e.type === 'tool_end') patch(aid, (m) => ({ ...m, tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, ms: e.ms, summary: e.summary } : t)) }));
        else if (e.type === 'cart') onCart(e.cart);
        else if (e.type === 'group') onGroup?.(e.group);
        else if (e.type === 'preview') patch(aid, (m) => ({ ...m, preview: e.preview }));
        else if (e.type === 'order') {
          patch(aid, (m) => ({ ...m, order: e.order }));
          toast.success(e.order.scheduled_for ? 'Order scheduled' : 'Order placed', { description: `${e.order.order_id} · ${rupees(e.order.total)}` });
          onOrder();
        } else if (e.type === 'error') patch(aid, (m) => ({ ...m, error: e.message }));
        else if (e.type === 'done') patch(aid, (m) => ({ ...m, stats: e.stats, pending: false, status: undefined }));
      }
    } catch (err) {
      patch(aid, (m) => ({ ...m, error: (err as Error).message, pending: false }));
    } finally {
      patch(aid, (m) => ({ ...m, pending: false }));
      setBusy(false);
      if (speak && finalText) say(finalText, lang);
    }
  };

  const listen = () => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) return alert('Voice input needs Chrome or Edge.');
    const r = new SR();
    r.lang = lang;
    r.interimResults = true;
    r.onresult = (e: any) => {
      const text = Array.from(e.results as ArrayLike<any>).map((x: any) => x[0].transcript).join(' ');
      setInput(text);
      if (e.results[e.results.length - 1].isFinal) void send(text);
    };
    r.onend = () => setListening(false);
    setListening(true);
    r.start();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(input);
  };
  const reset = () => {
    void api(`/api/chat/${conv}`, { method: 'DELETE' }).catch(() => {});
    setConv(uid());
    setMsgs([]);
  };

  return (
    <section className="chat">
      <div className="log">
        {!msgs.length && (
          <div className="welcome">
            <h2>Hi {profile.name.split(' ')[0]}, what are you in the mood for?</h2>
            <p>Type or speak, in English or Hinglish. Genie checks your diet and allergies on every dish and always asks before ordering.</p>
            <div className="sugg">
              {chips.map((s) => (
                <button key={s} onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
            <Picks onCart={onCart} />
          </div>
        )}
        {msgs.map((m, i) => (m.role === 'user' ? <div key={m.id} className="bubble user">{m.text}</div> : <AssistantMsg key={m.id} m={m} onSend={send} busy={busy} live={i === msgs.length - 1} />))}
        <div ref={bottom} />
      </div>
      <div className="prefs">
        <Pref tip="Checked in code on every dish. Genie cannot add a dish that breaks it.">🥗 {DIET_LABEL[profile.diet]}</Pref>
        {profile.allergens.map((a) => (
          <Pref key={a} no tip={`Dishes with ${a.replace(/_/g, ' ')} are blocked, whatever anyone types.`}>
            🚫 {a.replace(/_/g, ' ')}
          </Pref>
        ))}
        <Pref tip={`Above ${rupees(profile.budget)} Genie asks you twice before ordering, and always above ₹2,000.`}>💰 up to {rupees(profile.budget)}</Pref>
        <Pref tip="Genie only searches restaurants that deliver here.">📍 {profile.city}</Pref>
      </div>
      <form className="composer" onSubmit={submit}>
        <button type="button" className={`icon ${listening ? 'live' : ''}`} onClick={listen} title="Speak" aria-label="Speak">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="9" y="3" width="6" height="11" rx="3" />
            <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
          </svg>
        </button>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder={listening ? 'Listening…' : 'e.g. paneer biryani for two under ₹600'} disabled={busy} />
        <button className="primary" disabled={busy || !input.trim()}>
          Send
        </button>
        <div className="opts">
          <label title="Read replies aloud">
            <input type="checkbox" checked={speak} onChange={(e) => setSpeak(e.target.checked)} /> Speak replies
          </label>
          <select value={lang} onChange={(e) => setLang(e.target.value as 'en-IN' | 'hi-IN')} aria-label="Voice language">
            <option value="en-IN">English (India)</option>
            <option value="hi-IN">Hindi / Hinglish</option>
          </select>
          <button type="button" className="link" onClick={reset}>
            New chat
          </button>
        </div>
      </form>
    </section>
  );
}

interface PickDish {
  id: string;
  name: string;
  price: number;
  veg_type: string;
  eta_minutes: number;
  rating: number;
  restaurant: string;
}

/** "Picks for you": three well-rated dishes that are safe for this user, from different restaurants. */
function Picks({ onCart }: { onCart: (c: Cart) => void }) {
  const [picks, setPicks] = useState<PickDish[]>([]);
  const [added, setAdded] = useState<string>('');
  const [err, setErr] = useState('');
  useEffect(() => {
    api<{ results: { name: string; matching_dishes: Omit<PickDish, 'restaurant'>[] }[] }>('/api/restaurants?min_rating=4.3&max_eta_minutes=45&limit=8')
      .then((r) =>
        setPicks(
          r.results
            .map((x) => [...x.matching_dishes].sort((a, b) => b.rating - a.rating)[0] && { ...[...x.matching_dishes].sort((a, b) => b.rating - a.rating)[0], restaurant: x.name })
            .filter(Boolean)
            .slice(0, 3) as PickDish[],
        ),
      )
      .catch(() => setPicks([]));
  }, []);
  const add = async (d: PickDish, replace = false) => {
    setErr('');
    try {
      onCart(await api<Cart>('/api/cart/items', { body: { dish_id: d.id, replace_cart: replace } }));
      setAdded(d.id);
      toast.success('Added to cart', { description: `${d.name} from ${d.restaurant}` });
    } catch (e) {
      if ((e as { code?: string }).code === 'CART_HAS_OTHER_RESTAURANT' && confirm(`Your cart has another restaurant. Start a new cart from ${d.restaurant}?`)) return add(d, true);
      setErr((e as Error).message);
    }
  };
  if (!picks.length) return null;
  return (
    <div className="picks-for-you">
      <h3>Picks for you</h3>
      <ul>
        {picks.map((d) => (
          <li key={d.id}>
            <DishPhoto name={d.name} size={56} />
            <span className="pk-name">
              <span className="nm-line">
                <span className={`dot ${d.veg_type}`} aria-label={d.veg_type} />
                {d.name}
              </span>
              <small>
                {d.restaurant} · ★ {d.rating} · {d.eta_minutes} min
              </small>
            </span>
            <span className="pk-price">{rupees(d.price)}</span>
            <button className={added === d.id ? 'ghost' : 'primary'} onClick={() => void add(d)} disabled={added === d.id}>
              {added === d.id ? 'Added ✓' : 'Add'}
            </button>
          </li>
        ))}
      </ul>
      {err && <p className="warn">{err}</p>}
    </div>
  );
}

function say(text: string, lang: string) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, '').replace(/₹/g, 'rupees ').replace(/\[[^\]]*\]/g, ''));
  u.lang = lang;
  const v = speechSynthesis.getVoices().find((x) => x.lang === lang);
  if (v) u.voice = v;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

/** One-tap next steps under the latest reply, chosen from what just happened. Each one is sent as a normal message. */
function followUps(m: Msg): string[] {
  if (m.error) return ['Try that again'];
  if (m.order) return m.order.scheduled_for ? ['Cancel that order', 'How much did I spend this month?'] : ['Where is my order?', 'Cancel that order'];
  if (m.preview && !m.preview.group) return ['Make it two', 'Make it less spicy', 'Add a dessert', 'Show me a cheaper option'];
  if (m.mode === 'clarify' || m.mode === 'reconfirm') return [];
  if (m.tools.some((t) => t.name === 'search_restaurants')) return ['Show me something else', 'Under ₹300', 'Something quicker'];
  return [];
}

function FollowUps({ m, onSend }: { m: Msg; onSend: (t: string) => void }) {
  const list = followUps(m);
  if (!list.length) return null;
  return (
    <div className="followups" aria-label="Suggested replies">
      {list.map((t) => (
        <button key={t} onClick={() => onSend(t)}>
          {t}
        </button>
      ))}
    </div>
  );
}

/** Short label and icon per tool, for the collapsed trace. */
const TOOL_CHIP: Record<string, [string, string]> = {
  search_restaurants: ['🔍', 'search'], get_menu: ['📋', 'menu'], add_to_cart: ['🛒', 'add'], update_cart_item: ['✏️', 'edit'],
  clear_cart: ['🧹', 'clear'], view_cart: ['🛒', 'cart'], preview_order: ['🧾', 'preview'], place_order: ['✅', 'order'],
  track_order: ['📍', 'track'], cancel_order: ['✖️', 'cancel'], reorder: ['🔁', 'reorder'], get_spending: ['💰', 'spending'],
  rate_order: ['👍', 'rate'], create_group_order: ['👥', 'group'], join_group_order: ['👥', 'join'], view_group_order: ['👥', 'group'],
  update_group_item: ['👥', 'add'], preview_group_order: ['🧾', 'preview'], place_group_order: ['✅', 'order'],
};

function AssistantMsg({ m, onSend, busy, live }: { m: Msg; onSend: (t: string) => void; busy: boolean; live: boolean }) {
  const [open, setOpen] = useState(false);
  const blocked = m.tools.filter((t) => t.ok === false).length;
  return (
    <div className="bubble assistant">
      {m.tools.length > 0 && (
        <div className="trace">
          <button className="trace-head" onClick={() => setOpen(!open)} aria-expanded={open} title={open ? 'Hide details' : 'Show each tool call'}>
            <span className="chips-row">
              {m.tools.map((t, i) => {
                const [icon, label] = TOOL_CHIP[t.name] ?? ['⚙️', t.name];
                return (
                  <span key={t.id} className="tstep">
                    {i > 0 && <span className="arrow" aria-hidden="true">→</span>}
                    <span className={`tchip ${t.ok === undefined ? 'run' : t.ok ? 'ok' : 'no'}`} title={t.summary ?? t.name}>
                      {t.ok === false ? '🛡' : icon} {t.ok === false ? 'blocked' : label}
                    </span>
                  </span>
                );
              })}
              {blocked ? <b className="blocked">{blocked} refused by guardrails</b> : ''}
            </span>
            <span className="trace-toggle">{open ? 'hide' : 'details'}</span>
          </button>
          {open && (
            <ol>
              {m.tools.map((t) => (
                <li key={t.id} className={t.ok === undefined ? 'run' : t.ok ? 'ok' : 'no'}>
                  <code>{t.name}</code>
                  <span className="args">{argSummary(t.args)}</span>
                  <span className="res">{t.ok === undefined ? '…' : t.summary}</span>
                  {t.ms !== undefined && <span className="ms">{t.ms}ms</span>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {m.mode === 'clarify' && <div className="pill">Asking first: the request was too open</div>}
      {m.text ? <div className="text" dangerouslySetInnerHTML={{ __html: renderText(m.text) }} /> : m.pending && !m.status ? <div className="typing">
          Genie is thinking
          <span className="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div> : null}
      {m.pending && m.status && <div className="typing wait">{m.status}</div>}
      {m.preview && !m.order && <PreviewCard p={m.preview} onSend={onSend} busy={busy} live={live} />}
      {m.order && <OrderTracker initial={m.order} />}
      {m.error && <p className="error">{m.error}</p>}
      {live && !m.pending && !busy && <FollowUps m={m} onSend={onSend} />}
      {m.stats && (
        <div className="stats">
          {m.stats.mode} · {m.stats.tool_calls} tools · {m.stats.llm_calls} LLM calls · {(m.stats.latency_ms / 1000).toFixed(1)}s · ${m.stats.cost_usd.toFixed(5)}
        </div>
      )}
    </div>
  );
}

function argSummary(a: unknown): string {
  if (!a || typeof a !== 'object') return '';
  return Object.entries(a as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('+') : String(v).slice(0, 24)}`)
    .join(' ');
}

/** Only the latest preview can be answered: the server retires a preview as soon as the chat moves on. */
/** A preferences chip with a shadcn/ui tooltip saying what the rule does. */
function Pref({ tip, no, children }: { tip: string; no?: boolean; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={no ? 'no' : undefined} tabIndex={0}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {tip}
      </TooltipContent>
    </Tooltip>
  );
}

function PreviewCard({ p, onSend, busy, live }: { p: Preview; onSend: (t: string) => void; busy: boolean; live: boolean }) {
  return (
    <div className="preview">
      {live && <BorderBeam size={90} duration={5} colorFrom="#e9a21b" colorTo="#1d5c3b" borderWidth={2} />}
      <div className="pv-head">
        <span>{p.group ? `Group order ${p.group.group_id}` : 'Order preview'}</span>
        <span>{p.group?.restaurant.name ?? p.cart?.restaurant?.name}</span>
      </div>
      <ul>
        {p.group
          ? p.group.members
              .filter((m) => m.items.length)
              .flatMap((m) =>
                m.items.map((i) => (
                  <li key={`${m.name}-${i.dish_id}`}>
                    <span>
                      {i.quantity} × {i.name} <small className="for">for {m.is_you ? 'you' : m.name}</small>
                    </span>
                    <span>{rupees(i.line_total)}</span>
                  </li>
                )),
              )
          : p.cart?.items.map((i) => (
              <li key={i.dish_id}>
                <span className="pv-item">
                  <DishPhoto name={i.name} size={36} />
                  {i.quantity} × {i.name}
                </span>
                <span>{rupees(i.line_total)}</span>
              </li>
            ))}
      </ul>
      {p.split && p.split.length > 1 && <div className="pv-meta">Split: {p.split.map((x) => `${x.name} ${rupees(x.amount)}`).join(' · ')}</div>}
      <div className="pv-total">
        <span>Total (free delivery)</span>
        <span>{rupees(p.total)}</span>
      </div>
      <div className="pv-meta">
        {p.deliver_at ? <>Scheduled: arrives {istTime(p.deliver_at)}</> : <>Arrives in about {p.eta_minutes} min</>} · to {p.deliver_to}
      </div>
      {p.requires_reconfirmation && <div className="pv-warn">{p.reconfirmation_reasons.join(' ')} Genie will ask you twice.</div>}
      {!live && <div className="pv-meta">An earlier preview. Ask Genie for a fresh one to order.</div>}
      {live && <div className="pv-actions">
        <button className="primary" disabled={busy} onClick={() => onSend('yes')}>
          Yes, place it
        </button>
        <button className="ghost" disabled={busy} onClick={() => onSend('Not yet, I want to change something')}>
          Change something
        </button>
      </div>}
    </div>
  );
}

const STAGES: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const LABEL: Record<OrderStatus, string> = { SCHEDULED: 'Scheduled', PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

/** Live tracking pushed over SSE (G3). */
function OrderTracker({ initial }: { initial: Order }) {
  const [o, setO] = useState(initial);
  const [cancelling, setCancelling] = useState(false);
  const [err, setErr] = useState('');
  const cancel = async () => {
    if (!confirm(`Cancel ${o.order_id}?`)) return;
    setCancelling(true);
    setErr('');
    try {
      // The REST endpoint returns the order itself.
      setO(await api<Order>(`/api/orders/${o.order_id}/cancel`, { body: { reason: 'Cancelled from the tracker' } }));
      window.dispatchEvent(new Event('twiggy:orders'));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setCancelling(false);
    }
  };
  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      try {
        for await (const next of eventStream(`/api/orders/${initial.order_id}/stream`, { method: 'GET', signal: ac.signal })) {
          setO(next);
          window.dispatchEvent(new Event('twiggy:orders')); // keeps the Recent orders list in step
        }
      } catch {
        /* stream closed */
      }
    })();
    return () => ac.abort();
  }, [initial.order_id]);
  const idx = STAGES.indexOf(o.status as OrderStatus);
  return (
    <div className={`tracker ${o.status}`}>
      {initial.status !== 'DELIVERED' && initial.status !== 'CANCELLED' && Date.now() - new Date(initial.placed_at).getTime() < 15_000 && (
        <Confetti
          className="burst-canvas"
          options={{ particleCount: 90, spread: 75, startVelocity: 32, origin: { y: 0.55 }, colors: ['#e9a21b', '#1d5c3b', '#b83a26', '#f2c14e', '#4f8a5b'], disableForReducedMotion: true }}
        />
      )}
      <div className="tr-head">
        <span>
          {o.order_id} · {o.restaurant.name}
        </span>
        <span>
          {o.status === 'DELIVERED'
            ? 'Delivered, enjoy!'
            : o.status === 'CANCELLED'
              ? 'Cancelled'
              : o.status === 'SCHEDULED' && o.scheduled_for
                ? `Scheduled for ${istTime(o.scheduled_for)}`
                : `~${o.eta_minutes_remaining} min${o.estimated_delivery_at ? ` · arrives ${new Date(o.estimated_delivery_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' })}` : ''}`}
        </span>
      </div>
      <ol className="steps">
        {STAGES.map((s, i) => (
          <li key={s} className={o.status === 'CANCELLED' ? 'x' : i < idx || o.status === 'DELIVERED' ? 'done' : i === idx ? 'done now' : ''}>
            <span />
            {LABEL[s]}
          </li>
        ))}
      </ol>
      {o.cancellable && o.status !== 'CANCELLED' && (
        <button className="tr-cancel" onClick={cancel} disabled={cancelling}>
          {cancelling ? 'Cancelling…' : 'Cancel order'}
        </button>
      )}
      {o.status === 'DELIVERED' && (
        <div className="tr-rate">
          <span>{o.rating ? 'Thanks for rating!' : 'How was it?'}</span>
          {(['up', 'down'] as const).map((r) => (
            <button key={r} className={o.rating === r ? 'on' : ''} aria-label={r === 'up' ? 'Thumbs up' : 'Thumbs down'} onClick={() => rateOrder(o.order_id, r).then(setO, (e) => setErr(e.message))}>
              {r === 'up' ? '👍' : '👎'}
            </button>
          ))}
        </div>
      )}
      {err && <p className="tr-err">{err}</p>}
    </div>
  );
}
