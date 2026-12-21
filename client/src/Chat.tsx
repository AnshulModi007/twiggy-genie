import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, eventStream, rupees, type Cart, type Group, type Order, type OrderStatus, type Preview, type Profile, type TurnStats } from './api';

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
          </div>
        )}
        {msgs.map((m, i) => (m.role === 'user' ? <div key={m.id} className="bubble user">{m.text}</div> : <AssistantMsg key={m.id} m={m} onSend={send} busy={busy} live={i === msgs.length - 1} />))}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={submit}>
        <button type="button" className={`icon ${listening ? 'live' : ''}`} onClick={listen} title="Speak" aria-label="Speak">
          🎙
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

function say(text: string, lang: string) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, '').replace(/₹/g, 'rupees ').replace(/\[[^\]]*\]/g, ''));
  u.lang = lang;
  const v = speechSynthesis.getVoices().find((x) => x.lang === lang);
  if (v) u.voice = v;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

function AssistantMsg({ m, onSend, busy, live }: { m: Msg; onSend: (t: string) => void; busy: boolean; live: boolean }) {
  const [open, setOpen] = useState(true);
  const blocked = m.tools.filter((t) => t.ok === false).length;
  return (
    <div className="bubble assistant">
      {m.tools.length > 0 && (
        <div className="trace">
          <button className="trace-head" onClick={() => setOpen(!open)}>
            <span>
              {m.tools.length} tool call{m.tools.length > 1 ? 's' : ''}
              {blocked ? <b className="blocked"> · {blocked} refused by guardrails</b> : ''}
            </span>
            <span>{open ? '−' : '+'}</span>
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
      {m.text ? <div className="text" dangerouslySetInnerHTML={{ __html: renderText(m.text) }} /> : m.pending && !m.status ? <div className="typing">Genie is thinking…</div> : null}
      {m.pending && m.status && <div className="typing wait">{m.status}</div>}
      {m.preview && !m.order && <PreviewCard p={m.preview} onSend={onSend} busy={busy} live={live} />}
      {m.order && <OrderTracker initial={m.order} />}
      {m.error && <p className="error">{m.error}</p>}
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
function PreviewCard({ p, onSend, busy, live }: { p: Preview; onSend: (t: string) => void; busy: boolean; live: boolean }) {
  return (
    <div className="preview">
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
                <span>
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
        Arrives in about {p.eta_minutes} min · to {p.deliver_to}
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
const LABEL: Record<OrderStatus, string> = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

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
      <div className="tr-head">
        <span>
          {o.order_id} · {o.restaurant.name}
        </span>
        <span>{o.status === 'DELIVERED' ? 'Delivered, enjoy!' : o.status === 'CANCELLED' ? 'Cancelled' : `~${o.eta_minutes_remaining} min`}</span>
      </div>
      <ol className="steps">
        {STAGES.map((s, i) => (
          <li key={s} className={o.status === 'CANCELLED' ? 'x' : i <= idx ? 'done' : ''}>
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
      {err && <p className="tr-err">{err}</p>}
    </div>
  );
}
