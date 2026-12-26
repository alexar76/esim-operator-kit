# Changelog

## 0.5.2 — 2026-12-26

`@aimarket/esim-rails` 0.5.2 and the storefront: what happens to the money when an answer is lost, and a checker for
sellers who run their own node.

- **A refund no longer gets stuck when the supplier's cancel answer is lost.** The node records that it asked before it asks. If the profile is then found cancelled, the buyer is paid back; before, the next ask got the supplier's "no" and the refund ended as `in_use`.
- **Airalo and eSIM Go: a lost order answer never buys a second eSIM.** Airalo is asked for the order by its description first. eSIM Go cannot be asked, so the order stays `order_unknown` and is not sent again. A paid order is now delivered after a restart too: its eSIM is read from the order.
- **eSIM Access: an order answer without an order number is asked for again,** and a profile query without a number is refused. Without a number the supplier lists the whole account.
- **An authorization valid for more than an hour is refused before anything is bought** (`400 authorization_too_long`): the node holds the bought eSIM until the authorization can no longer pay.
- **A buyer who sent no `X-Esim-Recovery` can collect an eSIM that was not ready** (`503 allocation_pending`) with the same signed payment, as that answer says. Once the payment has settled, the recovery value is still required.
- **Storefront: a TON, Tron or Solana order expires only after a last look at the network shows no payment.** Before, a payment sent in the last minutes of its day, or while the network's API was down, was never found.
- **Storefront: an EVM transfer can be named after its order expired,** and a receipt whose block the node cannot show yet waits instead of passing the age check.
- Reconciliation no longer waits up to 45 seconds for one unfinished eSIM while other orders stand behind it.
- **A refund whose outcome is unknown stays pending.** The refund authorization's nonce is saved before the first request
  that carries it. A refund that certainly was not sent (above a limit, refused by the facilitator) is handed to the
  operator as due; any other failure is `agent_order.refund_pending`: check the refund wallet before paying by hand.
- **Webhooks:** the schema now names `agent_order.refund_due`, `agent_order.refund_pending` and `agent_order.refunded`.
  A repeated request for the same refund state carries the same event ID, so a receiver can drop the copy.
- **New: `esim-rails-check`,** the conformance check as a small archive with no dependencies, for a seller that already has
  its own API (`npm run pack:check` in the kit, `rails/spec/conformance.md`). It is not a separate npm package. The check
  also looks at the advertised refund route and follows the status address in the seller's listing.
- `node.toml` written by the kit carries `representative_queries`, sample requests a hub can search by.
- The example backend and the example webhook relay limit requests per minute; the relay answers 400 to a body that is not
  JSON. `stripTrailingSlashes` is exported. `ws` is pinned to 8.23.0 (GHSA-37g9-w4hg-h9qr
  is fixed there), `express-rate-limit` is a direct dependency.
- The hosted demo links 24 more country pages to their price comparison on modelmarket.dev (India, Saudi Arabia, Pakistan, Rwanda, Bhutan, Timor-Leste, Dominica, Tajikistan, South Africa, Guinea-Bissau, Morocco, French Guiana, Hungary, Malawi, Martinique, Canada, Azerbaijan, Kazakhstan, Mozambique, Hong Kong, Vietnam, Argentina, Peru, China). An operator's own store is unchanged: the links appear only on esim-shop.modelmarket.dev.

## 0.5.1 — 2026-11-18

`@aimarket/esim-rails` 0.5.1: the example buyer in the package (`examples/agent-buy.mjs`). The node is unchanged from
0.5.0.

- **The example buyer compares again after a refused order.** Asked on DEV (2026-11-18): when a buyer gets
  `current_offer` at a higher price, does it take it straight away or go back to the other sellers?
  `examples/agent-buy.mjs` took it straight away (once, within `--max-usd`). Now:
  - a refusal that charged nothing (`409 quote_expired`, `quote_below_cost`, `supplier_*`) does not end the purchase:
    `current_offer` replaces that seller's quote, and a seller that can only say no (`offer_withdrawn`,
    `catalogue_changed: false`) is dropped;
  - it orders the cheapest offer it now knows, within `--max-usd`: the same seller at its new price, or another
    seller whose quote still holds its price, with that seller's `quote_token`. No new quotes are needed. A tie goes to
    the fresher offer; at most four orders in all;
  - it signs no more than the offer it is buying: a seller that issues no quote tokens and asks more at the order than
    it quoted gets no signature, and its asking price is compared like a `current_offer` (`asks_more`);
  - each seller tried gets its own `X-Esim-Recovery` value, so no seller learns the value that recovers another
    seller's order.
- `rails/test/agent-buy.test.js` runs the example against two kit nodes behind a test hub: it moves to the other seller
  when the refused seller's new price is above that seller's quote, stays when the kept price is still the cheapest,
  signs nothing for a seller asking more than its quote, pays a lone seller's new price within the cap, and stops at the
  cap. The node is unchanged. Kit tests 80/80.
- Agent guide (en, es, fr, ru, zh): "A refused order and the other sellers"; the `--max-usd` row.

## 0.5.0 — 2026-11-17

`@aimarket/esim-rails` 0.5.0. Builds on 0.4.0 below (published 2026-11-03). The kit's reference node has run this code
since 2026-11-17 ~19:17Z (modelmarket.dev/providers/esim, demo mode).

- **A quoted price is kept, and a changed one comes back as a fresh quote, not a dead end.** Asked on DEV
  (2026-11-17) what the kit does when an offer goes stale between the quote and the payment.
  - Every offer in `esim.quote@v1` carries `quote_token` and `price_valid_until` (`QUOTE_TTL_SECONDS`, default
    600; `0` issues none). The token is an HMAC over the offer, the price and the end of validity, under a key
    derived from the status secret: no quote is stored, and a changed token is a `400 bad_quote_token`.
  - An order that sends the token pays at most the quoted price while it is valid, even if the wholesale price
    rose since, and never below the current wholesale cost. A lower price is always paid as it is now.
  - When the price rose and the quote expired, or the cost rose above the quoted price, the order is refused
    before any payment with `409 quote_expired` or `409 quote_below_cost` and `current_offer`: the offer as it
    is now, with a fresh token.
  - When the wholesaler refuses an order (`409 supplier_<code>`), the node reads its catalogue again at once
    (until now the old one answered for up to 15 minutes, so a new quote could be refused again) and answers
    with `current_offer` (the buyer's token keeps its price when the new cost allows it), `offer_withdrawn`, or
    `catalogue_changed: false`.
  - The x402 terms ask exactly the price decided for the request. Refunds pay back the price paid.
  - `examples/agent-buy.mjs` sends the token and takes the fresh offer once within `--max-usd`; `esim-rails
    check` checks the validity and that a changed token is refused. Offer schema: two optional fields. Tests:
    `test/quote.test.js`, and `test/agent-buy.test.js` runs the example with its x402 client against a node.
- **Try the kit before a server exists.** `./onboard.sh --try` runs the storefront and the seller node
  on your own computer (`docker-compose.try.yml`): http://localhost:9495 and http://localhost:9490, a
  made-up catalogue (`SUPPLIER=sample`, 49 plans with ids `SAMPLE-…` and invented costs), demo mode, no
  keys, nothing announced to a hub, nothing written to `.env`, `secrets/` or `data/`. It ends with
  `esim-rails check` against that node. `./onboard.sh --try --down` stops it. Before this, the first
  step needed a server, a domain with an A record, free ports 80/443 and a wholesale account.
- `SUPPLIER=sample` refuses to start unless `DEMO_MODE=1`, and its `order()` is a plain "no".
- The storefront banner says "made-up sample plans and prices" with the sample catalogue instead of
  "Prices are live" (five languages).

## 0.4.0 — 2026-11-03

`@aimarket/esim-rails` 0.4.0. Builds on 0.3.0 below (published 2026-10-15).

- **One purchase per paid order.** The node writes a durable `procurement_pending` record
  before it orders from the wholesaler, with the same supplier transaction id. If the
  supplier's answer is lost, reconciliation completes that order instead of placing a
  second one, and a supplier refusal is recorded as `rejected`, so the reservation is
  released without a cancellation call.
- Cancellation emits `agent_order.cancelled` only when the wholesaler confirmed the
  release.
- Webhook schema: new events `order.procurement_pending`, `order.settlement_pending` and
  `order.payment_failed`.
- **Payments on Zod 4.** `@x402/core`, `@x402/evm` and `@x402/extensions` are patched
  builds (`2.28.0+aimarket.zod4.1`, sources in `rails/vendor/`), and the CDP facilitator
  client is `@aimarket/x402-cdp` in place of `@coinbase/cdp-sdk`. They are not on the npm
  registry, so the package bundles them with their dependencies: about 13 MB packed, against
  30 KB for 0.3.0. `@x402/svm` (Solana) is no longer a dependency.

## 0.3.0 — 2026-10-15

- **Payment safety audit (2026-10-15):** EVM claims require the sending wallet's signature bound to the order and transaction; no exchange withdrawals for this method. Payment references are consumed once, recent Tron amounts remain reserved, and storefront mutations are serialized. Signed payments are tied to the order nonce and validity window.
- **Automatic payment reconciliation:** persist Base USDC authorization terms and scan checkpoints before settlement. A non-overlapping worker runs at startup and every 30 seconds, checks finalized authorization/transfer evidence, unlocks paid deliveries or cancels proven unpaid orders, and resumes across restarts. RPC errors remain pending; never submit a second charge. Storefront waiting pages poll automatically. Older orders without checkpoints and uncertain refund transfers require operator review.
- **Uncertain settlement:** profiles are retained as `settlement_pending`, with repeat charges blocked. Agent delivery events follow confirmed settlement; an exact retry can recover a settled delivery. SDK integrators must wire `onSettled` as well as `onSettleFailure`. Automatic refunds require a durable `budgetStore`; reservations and caps survive restart.
- **Onboarding:** read-only `--check`, preserve hub mode on rerun, wire Airalo/eSIM Go/HTTP secrets, fix SDK initialization order, publish only quote capabilities through hubs, save complete agent deliveries in private output files, and retain access across Stripe redirects. Guides describe five audience-specific paths in all five languages.
- JSON read errors fail closed; transient write failures no longer poison the write queue. `@x402/fetch` is a runtime dependency for the shipped agent example. See `SECURITY.md` (audit section) for validation and remaining operational limitations.

- **Your own price list** (`PRICES_FILE`, CSV or JSON, `config/prices.example.csv`): fixed prices per plan or per country and size, a margin per country, region or global plans, plans turned off; the most specific line wins and the margin formula prices the rest. A fixed price below the wholesale cost falls back to the formula; a list with a mistake stops the start with its line number. Spreadsheet exports (semicolons, decimal commas) read. `esim-rails prices <file>` checks a list offline; `scripts/catalog.mjs` now works with every supplier and shows what each line priced.
- **Refunds to agents**: `POST /refund` with the eSIM's number and status token cancels an unused eSIM at the wholesaler and pays the price back to the address that paid, once, capped (`REFUND_MAX_USD`, `REFUND_DAILY_MAX_USD`). Automatic with an opt-in refund wallet (`REFUND_KEY_FILE`): the node signs an EIP-3009 transfer and the x402 facilitator settles it, so the wallet needs no ETH; otherwise recorded as due (`agent_order.refund_due`). Webhooks `agent_order.refunded` / `agent_order.refund_due`.
- **The first real case** (`docs/<lang>/cases.md`, the new "Cases" page of /kit, five languages): ARGUS, a personal AI agent, bought a Turkey eSIM for 0.31 USDC on a seller node, delivered it to its owner's Telegram, and got the money back 34 minutes later; both transactions on Base, no ETH spent by the agent or the seller.
- `scripts/fund-agent.mjs`: send USDC from a wallet you hold to an agent's wallet for a test purchase.
- **Case 2** on the same page: ARGUS found the seller through the modelmarket.dev hub (search, then `esim.quote@v1` through the hub), bought from our public node at its own `/order` and got the refund; the node sold for a 52-minute window (06:56:55–07:48:33 UTC, 15 October 2026) and was switched back to demo right after. The node is now named by its mode, so an agent is not misled by "demo" in the name of a node that sells; `rails/deploy.sh` can open such a window (`ESIM_NODE_DEMO=0`, `ESIM_NODE_REFUND_DIR`, `ESIM_NODE_MARGIN_PCT`).
- **Onboarding in one command: `./onboard.sh`.** It asks only for what is missing (domain, store name, offer id, the wholesaler's keys typed in hidden), sets folders and owners, starts store, seller node and HTTPS in demo mode, checks the seller node, writes `node.toml`, starts the federation node, runs the admission check, and asks before knocking on modelmarket.dev. Safe to run again; `--check` changes nothing. On a server whose ports 80/443 are taken by nginx it puts the kit behind it (services on `127.0.0.1`, the site and a certbot certificate, after asking); any other web server gets the routes printed.
- **Your own hub** (`./onboard.sh --hub`, `docs/<lang>/own-hub.md`): a whole aimarket hub on your domain instead of the federation node, in the compose profile `hub`. It lists your offers itself, gives agents your own search and MCP address, and federates with the other hubs; the signing key moves between node and hub both ways, so hubs that pinned your domain keep trusting it. Tested end to end as a third-party operator: a fresh server behind its own nginx, admitted by modelmarket.dev, quotes routed through the federation, drawn on the Alien Monitor; then removed.
- The node image installs `aimarket-hub` 3.15.27, which publishes the provider key, so buyers' signed receipts count for every operator.
- **Signed delivery and refund receipts**: every delivered order answers with a receipt signed by the node's provider key (payer, `pay_to`, the payment's EIP-3009 nonce, the offer), and every refund paid back with one of its own; neither holds a secret of the eSIM. `node.toml` (`scripts/node-toml.mjs`) now carries the node's `provider_pubkey`, so a hub ties the receipts to the listing and shows buyers' confirmed deliveries on it (`deliveries_30d`). The federation node needs `aimarket-hub` 3.15.27 to publish the key.
- **`examples/agent-buy.mjs` buys the way any outside agent would**: `--hub` finds sellers through a hub and skips demo ones, `--key-file` reads the agent's key (never printed), `--max-usd` caps a payment, `--refund` gets the money back, and the seller's receipts go to the hub unless `--no-share`. The old form, a seller URL and a country, still works.
- **Case 3**: two buyers, Claude Code in a terminal and ARGUS in Telegram, bought and got refunds from our public node during a 9-minute selling window (09:38:59–09:48:22 UTC, 15 October 2026); the hub counted 2 confirmed deliveries by 2 distinct buyers and 2 refunds. Four transactions on Base; the node is back in demo.
- `scripts/fund-agent.mjs` reads the transfer's receipt from Base's own RPC (`BASE_RPC` to change it): another public endpoint refused that call and the script ended in a stack trace after the transfer was sent.
- **The catalogue survives the supplier**: the store and the node remember the last catalogue (`catalog-snapshot.json` in their data folders) and serve it when the supplier does not answer: for up to six hours when selling, for as long as needed in demo mode, so a demo outlives its wholesale account. The node's `/healthz` says where the catalogue comes from (`catalog.source`: `live` or `snapshot`, and its time).
- **One default margin**: 100 % with at least $1.00, everywhere. `.env.example` and the guides already said so, but the code used 20 % and $0.30 when `MARGIN_PCT` was unset — so the demo showed prices no operator would get out of the box.
- Refined storefront and operator landing with warm light and evergreen dark palettes, a travel-card hero and responsive typography.
- Accessible theme controls in five languages; saved preferences apply before paint and override the system. Documentation diagrams follow the selected theme.
- Fixed country-search form navigation and hidden plan cards; English country names also work in translated storefronts.
- Fixed narrow-screen overflow in the landing diagram; landing content remains readable if its module cannot load.
- Local preview scripts now report binding failures instead of announcing a server that did not start.
- Added five browser-script regression tests for themes and country search.

## 0.2.0 — 2026-10-14

Onboarding for existing operators.

- **SDK `@aimarket/esim-rails`**: a neutral supplier interface (`catalog`, `order`, `profiles`, `cancel`, `balance`) under the storefront and the seller node.
- **Ready suppliers**: eSIM Access (live-tested), Airalo Partner API and eSIM Go (built to their published APIs), and the HTTP supplier for an operator's own system in any language (`rails/spec/supplier-http.md`, reference backend in `rails/examples/operator-backend.mjs`).
- **Webhooks** for the operator's systems: `order.*` and `agent_order.*`, HMAC-signed with a timestamp, retried; a Telegram/Slack relay and a Google Sheets receiver in `rails/examples/`.
- **The contract as JSON Schemas** (`rails/spec/esim-v1/`) and a conformance check, `esim-rails check <node URL>`.
- **CORS** on the seller node's free routes, so a web page can ask for live quotes.
- **Docs in five languages**: onboarding and use cases, integrations, SDK reference, operator guide, agent guide; rendered with diagrams at esim.modelmarket.dev/kit.
- **Landing** with the coverage globe at esim.modelmarket.dev (and GitHub Pages); the example shop moves to esim-shop.modelmarket.dev, the guides stay at esim.modelmarket.dev/kit.
- A live test order against eSIM Access: bought, read and cancelled; the same payment twice found the same profile.

## 0.1.0 — 2026-10-14

- The storefront: a page per country in five languages; USDC and USDT on seven EVM networks, USDT on Tron, USDC on Solana, USDT and TON on TON, cards through Stripe.
- The seller node for agents: `esim.quote` and `esim.status` signed, `esim.order` over x402.
- `docker compose` with Caddy, the federation node, demo mode.
