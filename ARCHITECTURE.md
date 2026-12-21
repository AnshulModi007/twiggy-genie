# Architecture

One Node service holds three pieces: the **Twiggy Commerce API**, the **Twiggy MCP server**, and **Genie** (agent and web app). They share one domain layer, and every rule that matters lives there, so the result is the same whether a request comes from the web app, Claude Desktop, Cursor or a test harness.

```mermaid
flowchart LR
  subgraph Clients
    W[Genie web app<br/>React, SSE]
    CD[Claude Desktop / Cursor /<br/>MCP Inspector / hidden tests]
  end
  subgraph Server[Express service]
    REST[REST API<br/>/api/*]
    CHAT[/api/chat SSE/]
    G[Genie agent loop<br/>policy.ts + genie.ts]
    MCP[/mcp<br/>Streamable HTTP, stateless,<br/>bearer per user/]
    T[MCP tools<br/>mcp/server.ts]
    D[Domain layer<br/>commerce.ts, rules.ts, safety.ts,<br/>lifecycle.ts, auth.ts]
  end
  DB[(Postgres<br/>Neon / Render in prod,<br/>PGlite locally and in tests)]
  LLM[Groq<br/>openai/gpt-oss-120b]

  W --> REST
  W --> CHAT --> G
  G -- MCP client --> T
  G <--> LLM
  CD --> MCP --> T
  REST --> D
  T --> D --> DB
```

Genie does not call the domain layer to act. It is an MCP client of the same tool server Claude Desktop uses, over an in-memory transport (default) or the real `/mcp` HTTP endpoint (`GENIE_MCP_MODE=http`, which is what the eval script uses). It reads the cart directly only to build its prompt.

## Layers

| Layer | Files | Job |
|---|---|---|
| Domain | `src/domain/*` | Catalogue search, ETA, cart, preview/confirmation, orders, lifecycle, diet/allergen rules, injection scrubbing, auth. No HTTP, no LLM. |
| MCP | `src/mcp/server.ts`, `src/mcp/http.ts` | 11 tools with zod input and output schemas. A fresh server is built per request and bound to the authenticated user. |
| Agent | `src/agent/policy.ts`, `genie.ts`, `llm.ts` | Deterministic policy (ask vs act, yes detection, stated constraints), the tool loop, and a small streaming client for any OpenAI-compatible API. |
| HTTP | `src/app.ts` | REST, SSE chat, SSE order tracking, eval token, static web app. |
| Web | `client/src/*` | Chat with streaming text, tool trace, preview card, live tracker and receipt-style cart; voice in and out. |

## Data model

```
users(id, email unique, password_hash scrypt, name, city, address, lat, lng, diet, allergens[], budget, is_eval)
sessions(token_hash sha256 PK, user_id, expires_at)              -- raw tokens are never stored
restaurants(id R001.., name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
dishes(id D0001.., restaurant_id, name, veg_type, jain_friendly, spice_level 0-5, allergens[], price, prep_minutes, rating)
cart_items(user_id, dish_id, restaurant_id, quantity)  PK(user_id, dish_id)   -- one restaurant per cart, enforced in code
confirmations(id cnf_.., user_id, cart_hash, total, needs_reconfirm, reconfirm_reasons[], created_at, expires_at, used_at)
orders(id ORD-.., user_id, restaurant_id, confirmation_id UNIQUE, items jsonb, total, address, prep_minutes, travel_minutes, placed_at, cancelled_at)
```

Every cart, confirmation and order query filters by `user_id`. Asking for another user's order returns "not found", the same answer as a made-up id, so nothing leaks.

## The confirmation id, and why it lives in code

`preview_order` freezes the cart: it stores a random id (96 bits), the user, a SHA-256 of the cart (restaurant, dish ids, quantities, prices, total), whether a second confirmation is needed, and a 10-minute expiry. `place_order` runs in one transaction:

1. `SELECT … FOR UPDATE` the confirmation **for this user** (another user's id looks like no id at all);
2. reject if used, expired, or `needs_reconfirm` without `user_reconfirmed=true`;
3. recompute the cart hash; reject `CART_CHANGED` if anything moved since the preview;
4. re-check that the restaurant is open and every item is still safe for the profile;
5. mark the id used (`UPDATE … WHERE used_at IS NULL RETURNING`, so two parallel calls cannot both win), insert the order, empty the cart.

A prompt can be ignored, jailbroken or confused by injected menu text. A database row cannot. Because the rule sits in the tool, it holds for every MCP client, including ones we don't control. The id also ties the yes to **exactly what the user saw**: if the cart changes, the old yes is void.

Genie adds a second layer: the model **never sees `place_order`**. Only a code path runs it, and only when the latest user message is a plain yes (`isAffirmative`: "yes", "haan", "go ahead"; hedged replies like "yes but make it two" don't count) to a live preview. For totals above ₹2,000 or above the profile budget, that code path asks again, word for word, before it orders. Over MCP, the server asks the human through MCP elicitation if the client supports it; otherwise it requires `user_reconfirmed=true`.

## How Genie decides to ask or act

`needsClarification()` in `src/agent/policy.ts` is a pure function:

- **Act** if the message names a dish, cuisine, meal, diet, attribute ("spicy", "light"), restaurant, budget, allergen, or an order action ("track", "cancel").
- **Act** if there is context it can refer to: items in the cart or earlier turns ("make it two" after ordering a dosa).
- **Ask** otherwise ("something nice", or "make it two" in a fresh chat). That turn runs with **no tools** and an instruction to ask exactly one question with 2-3 concrete options for the time of day.

When it acts, the model chooses freely between dishes but cannot skip grounding: if the message named food, the first step is `tool_choice: required`. If the exact dish doesn't exist, the prompt tells it to build the closest match and say so, because the preview and the yes gate make acting cheap to undo. Asking is reserved for when there is nothing to go on.

## Guardrails, layer by layer

| Threat | Where it is stopped |
|---|---|
| Dish with the user's allergen | `blockReason()` in `add_to_cart`, again in `preview_order` and `place_order`; search never returns it |
| Diet broken (veg/eggetarian/Jain/non-veg) | Same. Requests can only **tighten** the diet (`stricterDiet`), never loosen it |
| Allergen or diet said in chat but not in the profile ("no peanuts", "I'm vegetarian") | `mergeConstraints()` extracts it in code; Genie merges it into every search/menu/add call, and the model cannot remove it |
| Over budget | Stated budget ("under ₹300") becomes `max_cart_total` on `add_to_cart` (server refuses). Above ₹2,000 or the profile budget: second confirmation in code |
| Order without consent | Confirmation id flow above; `place_order` hidden from the model in Genie |
| Prompt injection in restaurant data | `sanitizeUntrustedText()` drops instruction-like sentences before any tool returns them and flags the restaurant; the address comes only from the profile (no tool accepts one); the system prompt marks all third-party text as data |
| Closed restaurant | `is_open=false` refuses cart adds, previews and orders (`ENFORCE_OPEN_HOURS=true` also applies `open_hours`, in IST) |
| Cross-user access | Per-request MCP server bound to one user; every query is user-scoped |
| Token theft from the DB | Only SHA-256 of session tokens is stored; passwords use scrypt |

## ETA and lifecycle

`ETA = prep_minutes + travel`, with `travel = ceil(haversine_km × 1.3 road factor / 25 km/h × 60) + 5 min handoff`. A cart's ETA uses its slowest dish.

The simulator is a pure function of `placed_at` and the clock: ACCEPTED at +1 min, PREPARING at +2, OUT_FOR_DELIVERY when prep finishes, DELIVERED at prep + travel (exactly the quoted ETA). `SIM_SPEED` (default 10×) compresses time for demos. With no background worker, status survives restarts and works on serverless hosts. Orders can be cancelled until they are out for delivery. Live tracking is an SSE stream that pushes each status change.

## Trade-offs

- **Stateless MCP.** No sessions to store or leak, and any instance can serve any request. The cost is that server-initiated notifications only work within a request (fine for elicitation, not for push).
- **Genie sessions in memory.** Conversation state is a bounded in-memory map, and cart and orders live in Postgres. A restart loses chat context but never a cart, preview or order.
- **PGlite for dev and tests.** It is real Postgres compiled to WASM, so tests run the production SQL with nothing to install.
- **The model sees compact tool output.** Search and menu results go to the model as column arrays (about 3× fewer tokens), and the UI gets the full typed objects.
