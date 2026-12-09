# Working on the agent

`docs/code-map.md` is the path index. Read it first. A test fails if a path in it disappears, so update it in the same PR that moves or deletes a file.

changuito's agent is the part of this repo with the most decisions per line, and
most of those decisions were made by watching it get something wrong. This file
records what changed and why, so the next person to touch it does not undo a fix
that has no visible scar.

Everything the agent is lives under `apps/web/lib/agent`:

| File | Holds |
|---|---|
| `loop.ts` | the tool loop: hops, what reaches the UI, and where the cache breakpoint goes |
| `prompt.ts` | the system prompt, and the per-turn state banner |
| `render-tools.ts` | the tools that draw, and the cache they draw from |
| `turn-store.ts` | where the conversation lives between requests |
| `providers/types.ts` | the one interface a model has to satisfy |
| `providers/anthropic.ts` | the model, and the two knobs that decide what a turn costs |

`apps/web/CLAUDE.md` is not this file's sibling in spirit — it is a one-line
pointer to `AGENTS.md`, which `next dev` writes and re-adds on every run. Leave
both alone; edits there come back.

---

## The shape it started with, and the five things that changed it

### 1. The model was given tools for drawing, not just for shopping

*`47f9704`, refined since.*

The first loop handed MCP results to the UI directly: a `search_products` call
returned twelve items, so the grid showed twelve items. That is the wrong unit.
A search result is data — it is the same twelve whether the model recommends
three of them or none — and *which ones to surface* is a decision. Decisions
have to be calls, or the UI is guessing.

So `render_products` and `render_cart` exist alongside the MCP tools. They never
reach the MCP server; `runRenderTool` handles them in-process and emits a UI
event.

**The rule that makes this safe: render tools take identifiers only.** Never a
price, never a name. The model picks SKUs, and the server looks those up in
`RenderCache` to fill in what they cost. A model that hallucinates a price
cannot get that price onto the screen, because there is no argument for it to
put it in. That matters most directly above a button that spends money.

If you add a render tool, keep the property. The moment an input carries a
value rather than a reference, the grid can be wrong.

A search grid under dual compare is a server pick, not a model call. While
both chains are open, the card shows one available product per type per chain:
the cheapest hit in the best-matching tier. After the shopper chooses a chain,
that chain's card lists several, ranked, best match first. The model does not
choose which row to show. In compare mode
`render_products` is refused by the server for SKUs already on that row
(`RenderCache.compared`). The prompt asks the model not to call it; the
refusal is what keeps the extra grid off.

### 2. The cart draws itself, and §1 does not apply to it

*First the bug: two cart cards in one reply, the first without a link. Then the
opposite bug, which the fix for the first one caused.*

`render_cart` used to be called twice on purpose — once when the basket was
built, once after `get_cart_link` so the card carried the link. Both appended,
so the user read a cart, then the same cart again. It looks like the order went
through twice, which is an alarming thing to show someone mid-payment. So the
prompt and the tool description were tightened to *once*, and `chat-state.ts`
learned to dedupe as well, because a prompt is a request and not a guarantee.

Once cost the shopper the other half. Asked to change something, the model
changed it and then pointed at the card already on screen — the old lines, the
old total, "usá el mismo link". Which was **true**: `handoffUrl` is derived from
the cart id (`?orderFormId=…#/cart`) and does not move when lines change. And
useless, because the products and the amount above the pay button were the ones
from before.

**The cart is not the kind of thing §1 is about.** §1 is a set of twelve search
results and three recommendations — *which* to surface is a decision, so it is a
call. There is exactly one cart, the user built it, and its current contents are
not a choice anybody is making. Making the model ask to show them meant the
screen was right only when it remembered to.

So the basket draws itself. `autoRenderCart` in `render-tools.ts` runs from the
loop after **every** tool, and emits a `cart` event when the basket's
fingerprint has changed since the last card. Four parts hold it up:

- **The tools that change the cart now say so.** `add_to_cart` and
  `update_cart_item` returned text only — no `outputSchema`, no
  `structuredContent` — so `RenderCache.cart` went stale on the one call that
  made it stale, and even an explicit `render_cart` would have drawn the old
  lines. They declare `CartOutput` and return the cart they produced. If you add
  a tool that touches the basket, it reports the basket.
- **The fingerprint is the card, not the total.** `cardPrint` covers the cart id,
  the total, the link and every line's index, sku, quantity, line total and
  availability. A swap for another item at the same price changes the card and
  not the total.
- **Nothing is drawn without a link that opens *this* cart.** `handoffFor`
  records which cartId `handoffUrl` belongs to, at `get_cart_link`, the one
  moment the pairing is known. A card whose only actionable control is missing
  is the first bug again; a link carried onto a different basket opens somebody
  else's. A Coto basket is the exception, and it does not reopen that bug. It
  has no store link. Pay is the gate on the card: `orderable` is true only
  when `RenderCache.cotoPay` is true, a line is available, and the total is
  above zero. That bit is this request's `admitCotoRequest` result, stored as
  an optional `cotoPay` on the turn (not a `v` bump). The client still applies
  its own admission state, so `orderable: true` does not show Pay to an
  account that is not admitted. Pay on any Coto card charges the live basket.
  A read-only chat (past the hour) still offers Pay on a Coto card only when the resume route returns an open order, and that modal resumes the order and never quotes or locks; the agent session is not resumed.
  The gate phrase replaces the generic "cannot be paid yet" line. A Día cart
  without a link still does not draw. The link rule exists because a Día
  card's action is that link. `dualCheckout` is stamped only while no chain
  is chosen, and it is never put on a Coto cart. The newest Coto card shows
  the live basket, so its lines and total match the rail. Older Coto cards
  stay the record of what the basket was then.

  Before the banner and before hop 0, if the cache has no cart and the session
  still has Coto lines or a Día cart id, the loop calls `view_cart` in-process.
  That retrieval emits no trail row. `drawn` is set to the card print so an
  unchanged basket is not drawn again. If `view_cart` fails, the banner says
  `cart unknown` and the model must not claim the cart is empty.
- **`drawn` and `handoffFor` ride in `turn-store.ts` as optional fields**, not a
  `v: 2`. A version bump resets every conversation in flight at deploy time,
  which is a worse trade than one redundant card.

The Día vs Coto card draws itself the same way, for a Día cart only, when
`chat_dual_compare` is on. It is not a model tool. `autoCompare` runs from the
loop after `get_cart_link`, and the prices on the card come from the catalog
lookup, never from a tool argument. A missing config row leaves the card off.

`render_cart` survives for the one job left to it: bringing an *unchanged*
basket back after a question about it. Its description says so, and says never
to answer a change by pointing at a card already on screen. When the description
and the prompt disagree the description wins, so they must not disagree.

`chat-state.ts`'s dedupe is now load-bearing rather than a backstop, because the
automatic render is what mostly draws. Its rule: a `cart` event for a cartId
already shown **in the current turn** replaces that block in place, keeping its
`id` (React keys off it, and a fresh id unmounts and re-animates the card —
which looks exactly like the duplicate it replaced) and never dropping a
`handoffUrl` it already had.

Scoped to the current turn deliberately. A cart shown three messages ago is a
record of what the basket was *then*; merging across turns would rewrite history
the user has already scrolled past. `lib/test/chat-state.test.ts` pins that, and
`lib/test/render-tools.test.ts` pins the automatic render — including the cases
where it must *not* fire.

**Product grids are the other half of the same complaint** and got the opposite
treatment, because §1 does apply to them. The images only ever appeared for the
first search: nothing asked for a `render_products` after a second one, so a
shopper who said "mostrame más" got names in prose and had to ask for the
pictures. The lever there is the prompt and the tool description, since
auto-rendering search results would surface twelve items the model did not
recommend. Both now require a call for **every** search whose results the model
mentions — a later page, another brand, a replacement for something out of
stock.

### 3. The tool trail shows work, not drawing

*Today, same bug.*

`tool_start` / `tool_end` used to fire for every tool. So a failed `render_cart`
— which happens when the model renders before a cart exists, recovers, and
retries half a second later — put a red ✗ **mostrando el carrito** in front of
the user, reporting a failure with no consequence.

Now `loop.ts` traces MCP tools only. The distinction is whether the user is
owed an explanation: an MCP call reaches a supermarket and can take twenty
seconds, so naming it explains the wait and a ✗ explains a gap in the answer. A
render tool only moves data the user is already looking at.

Failed MCP tools stay visible. Do not "clean up" the trail by hiding those.

### 4. Conversation history outlives the process

*`c88332d`.*

History used to be a module-scope `Map`. On one developer's machine that is
correct and free. On a serverless host it is not: module scope is a cache, not a database,
and a cold start, a deploy or a scale-out mid-basket wipes it. The symptom was
the agent re-asking a question the user had already answered while the page
still showed every bubble — the user sees continuity the server does not have,
which is the worst shape a bug can take.

`turn-store.ts` puts it in the Postgres `kv` table (`lib/kv.ts`) keyed by
session, with a one hour TTL, and **falls back to the in-process Map when there
is no `DATABASE_URL`** so a fresh clone still runs. It used to be Redis; Redis
left with the move to Workers and this file stayed on its Map, so every isolate
had its own history. The backend is picked on each call, not at import: on the
Worker `DATABASE_URL` is set per request.

Three things to know before editing it:

- **`RenderCache.products` is a `Map`, and `JSON.stringify` renders a Map as
  `{}`** — silently, no error. `encodeTurn` / `decodeTurn` convert explicitly in
  both directions. Never replace them with a spread.
- **Failures degrade, they do not throw.** A read that fails starts a fresh
  turn; a write that fails logs and leaves the old value to expire. Losing
  history is survivable; a 500 in the middle of a shop is not.
- **The write happens only after a clean return.** A turn that threw mid-hop can
  leave an assistant `tool_use` with no matching `tool_result`, and the API
  rejects that pairing on the *next* request — so the failure would surface one
  message later, on a turn that did nothing wrong.

Note the split with `lib/mcp/session.ts`, which solves the same problem the
opposite way: MCP state rides in a **snapshot the browser holds and sends back**,
because it is a postal code and a cart id — things the user already has. History
is the conversation itself and grows every hop, so it goes server-side.

**A reload starts a new chat, and the old one is still there.** The rule that
got us here was: persisting the session id *without* rehydrating the transcript
is worse than either end state — an empty page backed by a server that
remembers — so do both halves or neither. Both halves are now done.
`chat-store.ts` holds the blocks and the session id in localStorage, the rail
lists them, and `use-chat.ts`'s `resume` puts one back with `seedIds` so the
restored blocks do not collide with new ones. A chat the server can no longer
continue comes back **read-only** rather than pretending, which is what
`isResumable` is for. Do not re-add the id to storage on its own.

`HumanGate` can unmount the chat pane under a live `ShopProvider`. A pane that
mounts empty while `activeChatId` is set reopens that chat through `openChat`,
never `resume` on its own.

**Three stores hold a conversation, and they are not redundant.** The `kv`
table (`turn-store.ts`) is the working store the hop loop reads up to twelve times a
turn, at a one hour TTL. localStorage (`chat-store.ts`) is what the shopper
sees. Postgres (`chat-archive.ts` → the `chat` table) is the record: it outlives
the TTL, survives a cleared browser, and is what an order is joined back to.

The archive is one write per turn, in the same place and under the same rule as
the `kv` one — **only after a clean return** — and it matters more there: a
transcript archived with an assistant `tool_use` that has no matching
`tool_result` is a permanent copy of a pairing the API rejects. It is also
**only for a signed-in wallet**. `chat.address` is `not null` and that is the
enforcement rather than an oversight: a transcript is a list of what somebody
bought and usually carries their postal code, so moving it from an hour in a
cache to durable storage is a real change in exposure. Reads are narrowed the
same way, in the `WHERE` clause — a chat id is a UUID, not a capability.

### 5. There was a local model, and taking it out is the fix

*It ran on a Mac at home over a Cloudflare Tunnel, per hop, with the hosted
model catching whatever the machine could not take. It is gone. What follows is
the part worth keeping in mind, because the shape of it caused an outage.*

`loop.ts` used to hold `new Anthropic()` and a model name, then it held a
choice: `selectBrains()` picked between a local provider and the hosted one,
per hop, behind four gates — a `/api/tags` probe, a Redis circuit breaker, a
Redis lane lease, and a first-byte deadline. `providers/wire.ts` translated
Anthropic's message shape out to OpenAI's and back, purely, so a turn could
start on the laptop and finish on Sonnet without `turn.messages` ever leaving
Anthropic's shape.

It was good machinery and it was solving the wrong problem. The local model was
**slower** than the thing it was standing in for, hop after hop, and what it
saved was an API bill that was never the constraint. So: `provider.ts`,
`providers/ollama.ts`, `providers/wire.ts` and `providers/gate.ts` are deleted,
along with their tests, and `loop.ts` calls `anthropicProvider()` directly.

**How it broke, which is the part to remember.** `AGENT_PROVIDER=ollama` meant
*strict local, never fall back*. That was deliberate and it was the only way to
answer "is the machine really being used?", because `auto` succeeds either way
by design. But it made two variables that had to agree — the provider name and
the URL — and they were set in different moments, so removing `OLLAMA_URL` from
the deployment's environment while the provider name stayed behind asked for a
model that could not be reached and forbade the only fallback. Every turn died
at the first hop, in
Spanish, saying the local model was unavailable. A working deployment turned
off by deleting a variable that was no longer used.

The general lesson is not "strict modes are bad" — it is that a strict mode
keyed off a *second* variable can outlive the thing it is strict about. If you
add a mode like it, derive it from the resource, not from a name for the
resource.

**The `Provider` interface stays**, with `kind` narrowed to one value. It costs
one indirection and it is where the model, the thinking budget and the effort
level live, which is worth having in a file that is not the loop.

**Two things survived the removal and should not be undone:**

- **`status: 'fallback'` is still in the protocol** and `turn-progress.ts`
  still has copy for it. Nothing emits it. Removing a variant from the wire
  protocol means a browser holding an old bundle meets a server that no longer
  speaks its language, and the stage costs one unreachable branch.
- **`errorCode()` in `lib/analytics.ts` still maps the two local-model
  sentences** to `local_model`. Nothing produces them either. It is a
  classifier over strings that may still be sitting in an analytics backlog,
  and a row that classifies nothing is cheaper than a row that is missing.

### 5b. What a turn costs, and the breakpoint that moves

*The speed work that came with the removal.*

The system block carried `cache_control` and the messages did not. That is
fine for one hop and wrong for twelve: a basket appends an assistant turn and a
block of tool results per hop, and search results are the largest thing in the
request by hop three. Hop nine was paying full price — and full latency — for
everything hops one through eight had already said.

`cacheable()` in `loop.ts` marks the last content block of the last message,
and the mark moves forward each hop, so each hop's prefix is the block the
previous hop just wrote. Three details hold it up:

- **A shallow copy, never a mutation of `turn.messages`.** Two reasons, and
  both bite. The stored transcript stays free of request-shaping detail that
  `turn-store.ts`'s codec would otherwise have to carry (§4). And a mutation
  leaves last hop's breakpoint in place as well as this one's — four per
  request is the API's ceiling, and a twelve-hop turn would sail past it.
- **User messages only.** Before a hop the last message is the shopper's text
  or a block of tool results, both of which take `cache_control`. The exception
  is `pause_turn`, which loops with an assistant message last, and a thinking
  block cannot be marked.
- **Under the minimum cacheable length it is a silent no-op**, not an error.

The other knob is `AGENT_EFFORT`, defaulting to `low` where it used to be
`medium`. Adaptive thinking runs before *every* tool call, so a second of extra
deliberation per hop is twelve seconds of "Buscando…"; each hop is a small,
well-posed step with the tool schemas in front of it. It is env-overridable
because that is a claim worth being able to test rather than argue about.
`AGENT_USAGE=1` prints `cache_read` and `cache_write` per hop, which is how you
check any of this rather than assuming it.

### 6. The wait says what it is waiting for

*QA on production: a guest sat on "Buscando…" for ~35s and got "No se
envió"; a signed-in shopper waited 38–60s with nothing but Parar on screen.*

Two problems with one cause: before the first model output, the browser had
no evidence the server was doing anything. A local hop can reason for half a
minute without a text delta, and the first byte of the body was the 15s
heartbeat. So the UI could not tell a slow turn from a dead one, and when the
stream did die it blamed the user's message.

Now there is a `status` event, and it never creates a block:

- **`received`** is the first byte of the body, written before the MCP boot
  and the model. It is also what `failTurn` reads: a turn that failed with
  nothing on screen *after* `received` is `dropped` ("Se cortó antes de
  responder"), not `network` ("No se envió"). The retry control is the same
  — history is still only written on a clean return — but the copy is true.
- **`thinking`** at the top of every hop, with its index. Hop 0 is reading
  the user; later hops are reading tool results. The model's reasoning
  stream is not shown in the thread. `onThinking` is a no-op. The `thinking`
  event stays in the protocol so an old bundle still parses.
- **`fallback`** is in the protocol and emitted by nothing, since §5. Left
  there deliberately: an old bundle meeting a new server is the reason wire
  protocols shrink slowly.

`lib/turn-progress.ts` turns that, plus pending tools and the clock, into the
line under the composer. **Nothing in it is estimated.** Every stage is
something that happened, and the reassurance copy keys off elapsed time,
which is also something that happened. Do not add a progress bar: the server
does not know how many hops a basket will take, so a bar would be a promise
it cannot keep.

The failure detail (`El servidor respondió 504.`, `Se cortó la conexión…`)
is now printed under an undelivered bubble. It used to be discarded, which is
why the QA report could say *that* it failed and not *how*.

### 7. The first question is not a model call

*Same QA pass. Reproduced on production as a guest: the starter chip took
41.7s to come back with "¿cuál es tu código postal?", and the basket after it
178s, on the local model.*

The prompt requires a store and a postal code before anything else, so the
first reply to a starter chip is always the same question — and on a local
model it cost a full hop of prompt evaluation over twelve tool schemas.
`agent/early-ask.ts` answers it in-process when **all three** hold: it is the
first message of the conversation, no location is set, and nothing in the
text looks like a postal code. The question and the user's message go into
`turn.messages` like any other exchange, so the next hop reads the original
request, the question, and the answer in order.

Keep it that narrow. A follow-up ("no sé", "¿qué es un CPA?") deserves a
model; a false negative on the postal-code regex only means the model gets
the message, which is what used to happen to every message.

---

## 8. A search can ask both chains, and a Coto basket draws without a link

When `chat_dual_compare` is on, `retailer_search.enabled.coto` is true, and the
session retailer is Día, `search_products` also queries the Coto catalog
in-process, in parallel with the Día call, with a 10s cap, until the shopper
picks a chain. After that, a search queries only the chosen chain. A Coto
search does not call Día and gets no trail row (§3). The Coto lookup on a
dual search is not an MCP call and gets no trail row either. The shopper
picks the chain with `choose_retailer`. The model cannot `add_to_cart` before
that choice, and it cannot pick the cheaper chain: the chosen store has to be
named in the shopper's message or in the assistant question just before it.

`choose_retailer` only records the chain. It does not put lines in the basket,
and `autoRenderCart` draws nothing until there are lines (a Día card also
needs `get_cart_link`). The click "Seguir en Día" is the sentence "Quiero
seguir en Día." It calls `choose_retailer` and does not `add_to_cart`. Later
searches query that chain only. "Armar carrito" in a section is "Armá el
carrito de Día …" (or Coto). That sentence calls `choose_retailer` if the
order is not already that chain, then `add_to_cart` and `get_cart_link` in
the same turn. The loop records that chain before hop 0 when chain choice is
on, the order is not already it, and the other basket has no lines — the same
`choose_retailer` a card click uses, and for Coto the same freeze. A basket
on the other chain is left for the switch confirm. A `choose_retailer` for
the chain the order already is returns success and does not write again. In
one hop, `choose_retailer` runs before `add_to_cart`; the results go back in
the model's order. A chain-less Armar ask still records nothing. The prompt,
the tool description and the tool result say the same thing. Stopping after `choose_retailer` on an Armar turn leaves the
compare card on screen and no cart. While both chains are open, the search
card shows one product per type per chain, the cheapest in the best-matching
tier, picked on the server (`pickDia` / `pickCoto`). After a chain is chosen,
that chain's card lists up to six, ranked by type score. Within one score,
ids not yet in `RenderCache.shown` come before ones already shown, then
price. A precise ask still leads with the best match after it has been drawn.
A typed set that is empty tries a short wider pass, in-process under the row
already open, before the card says the type is missing. Hits remembered on
the turn that score for the query join that pass; the note marks them `seen`. A type that matches a cart line is
`inCart` and is not "no está". After "Quiero seguir en {store}.", the composer
offers Armar and says she can keep typing. Armar adds the pick, one per type.
`pairDia` / `pairCoto` stay the item the fee gap
was computed on. They are not what Armar adds when they differ from the pick.
The gap and the 20% fee are drawn on the close table, after a cart exists.

A build-cart turn is `buildCartMessage` or the Spanish or English Armar ask. On that turn `search_products` still runs, and the cache writes and the note stay, but the search is quiet: no `search_compare` card is emitted, and `render_products` is refused. Día regions are asked with the four-digit core of the postal code. A region whose sellers list is empty is not a delivery region: `resolveLocation` stores no `regionId`, sets `undeliverable`, and search returns no products. A missing region id, or a failed regions call, still uses national defaults.

A Coto basket is lines held on the session snapshot (`order`, `coto`) and
priced from `CotoCatalog.getProduct` on every read. The id is a stable
`coto-<uuid>`. Oracle ATG and the store link are not implemented. An admitted
account pays from the rail and from every Coto card; the card pays the live
basket, and the gate phrase is what shows when it cannot. `orderable` follows
`RenderCache.cotoPay`. `getAdapter('coto')` still throws. `autoCompare` stays
Día-only.

`render_missing` takes a query and a retailer, and only when that query was
searched this turn on that store and came back with no available hit.

A card click is a server cart write (`POST /api/cart/add`). The body carries
`chain` and `id`. The server prices the line from the turn cache and ignores
any price, name, or quantity. The click names the chain: when the order is
unset and dual compare is on, the route calls `choose_retailer` before
`add_to_cart`. A basket with lines on the other chain is refused until the
shopper confirms the existing switch dialog. The cart card then draws through
`autoRenderCart`, under the same fingerprint rules as a model add.

---

## Things that are the way they are on purpose

- **`MAX_HOPS = 12`.** A basket takes a handful of searches. Past this the model
  is stuck, not working, and the user gets a plain message saying so.
- **`claude-sonnet-5`** is the model, overridable with `AGENT_MODEL`.
  Haiku 4.5 runs — the loop switches to a fixed thinking budget for it,
  because adaptive thinking and the effort control are Claude 5 features and
  Haiku rejects the request outright — but in the one run measured here it
  stopped after the product search without building the cart. Swapping the
  model is not a one-line change; the request shape follows.
- **The system prompt is `SERVER_INSTRUCTIONS` from the MCP package, then ours,
  cached** — and it is only the *first* of two breakpoints; see §5b. The server is the authority on how to drive the server; a
  paraphrase would drift. Per-turn state goes in the *user* message via
  `stateBanner`, not the system prompt — anything that changes in the system
  prompt invalidates the cache for the whole conversation.
- **The loop is written against `messages.stream()`, not the tool runner.**
  Every tool call here has a visible consequence, and owning the loop means
  owning where those are emitted.
- **`chat-state.ts` is pure and framework-free**, so the ordering rules are
  testable without a browser. The hard part is ordering: a grid arrives
  mid-sentence, and appending it at the end of the turn makes the sentence that
  introduced it read as its caption.

## Before you commit

```
npm test                        # 869: mcp 221 · trust 1 · web 647
npm run typecheck -w @changuito/web
npm run build
```

Two constraints that bite in this repo specifically:

- **`target: ES2022`** in `apps/web/tsconfig.json`. `findLastIndex` and friends
  are ES2023 and will not typecheck — `chat-state.ts` has a hand-written
  `lastIndexWhere` for exactly this reason.
- **`--experimental-strip-types` erases types; it does not compile.** Two
  separate consequences, and both have bitten here:

  *It cannot resolve extensionless imports.* A test that imports a module which
  imports `'../mcp/bridge'` fails at load. This is why `turn-store.ts` depends
  on `loop.ts` with `import type` only — type imports are erased, so they cost
  nothing at runtime — and why `lib/units.ts` has no imports at all while
  `deposit-watch.ts` spells its own as `'./units.ts'`. A package import
  resolves fine; a relative one does not.

  *It rejects any syntax that emits code.* A parameter property —
  `constructor(readonly stage: string)` — is a field assignment in disguise, so
  strip-only mode refuses the file with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`.
  A class that needs a field declares it and assigns it in the body instead.
  The same goes for `enum` and namespaces. If a test dies at load with that
  code, this is why.

**A test may be deleted or changed when the PR says which one and why.**
Deleting or weakening a test on money, auth or security needs the person's
approval (`Blocked: approval`).

While building, run only the tests of the package being changed
(`npm test -w <package>`); the full suite runs in the gate.
  
