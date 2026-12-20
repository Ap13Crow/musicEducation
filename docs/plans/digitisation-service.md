# Library: "Digitise your records" service (cassettes, CDs, vinyl → digital)

## Context
The user wants the Library pillar of mymusic.coach to sell a mail-in archiving service. Customers send cassettes, CDs and vinyl (and 78s); the brand's own lab digitises them, today in Switzerland and soon also in the US. The seller is **mymusic.coach, a brand of Bruneau Music & Media Group LLC (Texas, US)** — except new Swiss orders during the **Swiss pilot** (next section), which **Apollon Care AG** sells and digitises, with mymusic.coach as the storefront.

How it works:
- Anyone, signed in or not, can configure an order in a small web-shop configurator.
- An account is created at checkout.
- The customer picks a courier service. The courier picks the media up at home and brings it to the lab.
- The customer pays everything, including shipping.
- Finished recordings land **privately** in the customer's Library account, in a private folder. The customer may later ask to release a recording to the public Library, but only when copyright allows.

**Decisions taken with the user (2026-12-06)**
- Own lab. Routing to CH or US is invisible to the customer.
- Originals: the customer chooses **return** (paid) or **donate/dispose** (no return fee).
- **Local currency per country:** USD (US), EUR (FR, DE), GBP (UK), CHF (CH). Fixed price lists, no live FX.
- Public release uses the **same rights grant as teacher uploads**: unlimited use for mymusic.coach, and the customer chooses keep-copyright or public domain.
- Shipping: **EasyPost + DHL Express**, with live quotes, automatic pickup booking, labels, customs papers and tracking webhooks. US domestic shipments use UPS/USPS through EasyPost.
  - **Superseded 2026-12-12:** no pickups any more - prepaid drop-off labels per route (see "Drop-off shipping"). Pickup steps in the slice descriptions below apply only to orders placed before.
- Pricing: **premium craft** positioning.
- Delivery: private Library folder **plus** a ZIP download (FLAC/WAV + MP3), an optional **USB stick** and optional **audio CD copies**.
- Storage: **free for the life of the account**.

## Swiss pilot (Apollon Care AG) — decided 2026-12-12

> **Superseded on 2026-12-13 for what customers see and who sells.** Customers see only the brand **MyMusic.Coach**: no seller line, legal note or company name on checkout, the order pages, the e-mails or Stripe's payment page. **Bruneau Music & Media Group LLC (BMMG) is the seller of every order**, the pilot orders included, under its `DIGITISATION_TERMS`; `CH_PILOT_TERMS` is no longer used. The terms state that payments and shipping are currently handled for BMMG by **Apollon Care AG (ACS)** in Switzerland. The code `APOLLON_CH` now means "the pilot channel processed by ACS" (ACS's Stripe account, the Swiss lab, explicit per-market activation). Customs papers still name the lab's legal operator, because carriers and customs require the real shipper.

**Scope.** New orders from the **pilot markets**: Switzerland, plus DE, FR, GB and US once listed. For those, **Apollon Care AG** is the contracting seller and lab operator, and mymusic.coach remains the storefront. **Pilot checkout is admin-only with Stripe test payments in every pilot market, Switzerland included, until a market is explicitly activated for live orders** (see "Seller and live activation"). Nothing else changes:
- The Texas LLC keeps every other order, product and payment flow, including every order that exists today.
- France, Germany, the UK and the US are out of scope for the seller change: they keep the LLC. Shipping for every market changed afterwards to drop-off labels (see "Drop-off shipping" below).

### Seller per order (merchant)
- `DigitisationOrder.merchant` is either `LLC` (the default; every existing order is backfilled by 066) or `APOLLON_CH`.
- `merchantAccountRef` holds Apollon's Stripe account id (`acct_…`). It is required for `APOLLON_CH`, enforced by a check constraint.
- `deliveryMethod` is `DROP_OFF` for every new order (any seller) and `COURIER_PICKUP` on orders placed before drop-off shipping.
- All three are written when the order is created. A database trigger refuses any later change, so checkout, webhook, reconcile and every refund of an order always use the account that took its money.
- Definitions live in `apps/api/src/lib/digitisationMerchants.ts`: legal name, Stripe env names, terms kind and required documents.
- **Routing** (`merchantForNewOrder`):
  - CH + CHF with the pilot on → `APOLLON_CH`.
  - CH with the pilot off → refused ("Orders from Switzerland are not open yet"), admins included. Swiss orders never fall back to the LLC.
  - Every other country → `LLC`, unchanged.
- **Terms.**
  - A new policy kind `CH_PILOT_TERMS` holds Apollon Care AG's contract terms.
  - Swiss orders must accept `CH_PILOT_TERMS` and `USAGE_STORAGE_POLICY`. They are not shown the LLC's `DIGITISATION_TERMS`, `PRICE_POLICY` or `CUSTOMS_NOTICE`.
  - LLC orders never see `CH_PILOT_TERMS`.
- **What the UI gets.** `digitisationCheckout.seller` and `DigitisationOrder.seller` carry: storefront, legal name, country, seller line, delivery method, and the seller's terms (kind, id and version: current at checkout, accepted on an order). The customer e-mails name the seller in the footer.

### Launch switch (and rollback)
- The switch is AdminSetting **`digitisation.chPilot.enabled`**. It is off unless set to `"true"`.
- Admins set it with `setDigitisationChPilot(enabled)`. Every change is audited.
- **Turning it on** is refused unless Apollon's Stripe key is set and differs from the shared key, and `accounts.retrieveCurrent()` returns `STRIPE_APOLLON_CH_ACCOUNT_ID`.
- Opening the pilot switch alone takes no public order: see "Seller and live activation".
- **Rollback** is `setDigitisationChPilot(enabled: false)`, or `updateAdminSetting(key: "digitisation.chPilot.enabled", value: "false")` — or, per market, `setDigitisationApollonLive(market, false)`. No deploy is needed. From that moment:
  - no Swiss checkout and no new Stripe session ("Pay now" is refused too);
  - pilot sessions expire after 30 minutes (Stripe's minimum), so the payment window closes quickly;
  - a payment that still arrives for a pending pilot order is **refunded in full** on Apollon's account, and the order becomes REFUNDED;
  - existing Swiss orders keep their seller. Their lab work, cancellations and refunds continue on Apollon's account.
- `digitisationChPilotStatus` (admin) shows the switch, the Stripe configuration, the key mode, account verification, the webhook, whether the CH → CH routes are on, and `pickupEnabled: false`.
- Swiss checkout needs both switches: the pilot (seller) and the CH routes (shipping, below).

### Seller and live activation — decided 2026-12-12
- **Who sells depends on settings only, never on the installed Stripe key.** Switzerland and every market in AdminSetting **`digitisation.chPilot.markets`** (set with `setDigitisationApollonMarkets([...])`, audited) are sold by Apollon. A pilot market never falls back to the LLC; removing it from the list is the explicit way back (it also withdraws its live activation). All other countries: the LLC, as before.
- **Whether an Apollon order can be taken** (`merchantForNewOrder`):
  - **LIVE**, for everybody: the pilot is on, the market is in AdminSetting **`digitisation.chPilot.liveMarkets`** and Apollon's live key is installed;
  - **TEST**, admins only: the pilot is on and Apollon's key is a TEST key — Stripe test payments, nothing is charged (checkout says "Test order");
  - otherwise **closed for everybody** ("Orders from … are not open yet"): installing the live key opens nothing.
- **Explicit activation:** `setDigitisationApollonLive(market, live: true, confirm: "LIVE <market>")` (audited). Refused unless the pilot is on, the market is a pilot market, Apollon's **live** key is installed and verified against `STRIPE_APOLLON_CH_ACCOUNT_ID`, and the live webhook secret and EasyPost live key are installed. The activation records a hash of those live credentials (AdminSetting `digitisation.chPilot.liveCredentials`, never a key): **changing any of them closes the market until it is activated again** — credentials never open anything by themselves (`apollonActiveLiveMarkets`; the pilot status lists such markets). Before activating a market outside Switzerland: legal review of `CH_PILOT_TERMS` for its consumers (withdrawal rights, consumer law, VAT/sales-tax registration). `live: false` always works: the market closes to the public at once; a live payment still arriving is refunded in full on Apollon's account.
- **Each order keeps its mode** (`quote.sellerMode`): a test order is never paid with the live key, nor a live order with the test key. Orders and refunds always stay with their seller (database trigger, merchant of the order) **and their mode**: every refund (cancellation, support refund, late-payment refund), session look-up and expiry uses the seller's key for the order's mode (`stripeForOrder`), and the webhook accepts the seller's active, test and live endpoint secrets, then checks the session against the order's mode.
- **Digital-only across borders:** new orders from outside Switzerland, **whoever sells them**, cannot include a USB stick or CD copies (new goods exported with the originals - customs treatment and charges not confirmed); the configurator hides them and the server refuses them. Returning originals on cleared return routes stays possible. Orders already placed are delivered as sold.

### Payments (Apollon's Stripe account)
- **Production, decided 2026-12-13:** the site's existing Stripe account (`STRIPE_SECRET_KEY`, labelled mymusic.coach, used for subscriptions) belongs to Apollon Care AG; the LLC is not founded yet and has no account. With `STRIPE_APOLLON_CH_SHARED_ACCOUNT=true` pilot orders use that key, its webhook secret and its endpoint `/webhooks/stripe` (Apollon sessions there are checked as Apollon's: merchant, account id, mode), and `/webhooks/stripe-apollon-ch` is not registered. `STRIPE_APOLLON_CH_ACCOUNT_ID` stays required and the shared key must belong to it. The separate-account set-up below remains supported for a later split.
- The shared `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are untouched. The pilot uses its own `STRIPE_APOLLON_CH_*` values, and a pilot key equal to the shared key counts as "not configured".
- **Checkout session.** It is created on Apollon's account with `metadata.merchant = APOLLON_CH`, plus `type`, `refId`, `orderNumber` and `userId`.
- **Webhook.** Apollon's events go to **`/api/webhooks/stripe-apollon-ch`** (web proxy → API `/webhooks/stripe-apollon-ch`) and are signed with Apollon's endpoint secret.
- **Checks before anything is recorded** (`checkDigitisationSession`):
  - the endpoint's merchant equals the order's merchant equals `metadata.merchant`;
  - `refId`, `orderNumber` and `userId` match the order;
  - the order's `merchantAccountRef` equals the configured account;
  - the event is not from a Connect account (`event.account`);
  - the key mode (test/live) matches `session.livemode`.
- **Refusals.** A Swiss session arriving on the LLC endpoint (`/webhooks/stripe`) is refused, and so is an LLC session on the Apollon endpoint. Refusals are logged as errors.
- **Amount and currency.** A mismatch puts the order ON_HOLD (as before).
- **Duplicates.** The Payment row is unique on `(provider, providerRef)`, and the status moves only out of PENDING_PAYMENT. A replayed event or a success-page reconcile changes nothing.
- **Reconcile** (`reconcileDigitisationPayment`) asks the account of the order the session was created for.
- **Refunds** always use the order's merchant: customer cancellation, a late payment after cancellation, a payment during a closed pilot, and support refunds.

### Shipping in the pilot
Swiss orders ship like every other new order: a quoted, prepaid drop-off label on the CH → CH route, bought on Apollon's carrier account (see "Drop-off shipping"). The earlier manual Swiss Post label step (admin-attached PDF, fixed prices in `digitisation.chPilot.shipping`) is removed; it was never deployed.

### Lab workflow (slice 5, minimal server side, admin, any order)
- `receiveDigitisationParcel(number, itemCount, note)` checks the parcel in: the item count (a difference is told to the customer), an internal condition note, status RECEIVED and the "parcel received" e-mail.
- `advanceDigitisationOrder(number, IN_PROGRESS | QUALITY_CHECK | FILES_READY)`: the files cannot be marked ready before a recording is attached. FILES_READY sends the "recordings ready" e-mail.
- `addDigitisationRecording(number, { title, composer, performers, date, tracks })`:
  - The lab uploads with purpose `LIBRARY_RECORDING`, using the ingest shared with teacher uploads (`ingestUploadedTracks`).
  - Each transfer becomes a **PRIVATE** Library item owned by the customer, with `LibraryItem.digitisationOrderId` set and no public rights grant.
  - Playback uses slice 1's signed media links: owner and admins only.
- **ZIP.** `DigitisationOrder.zipUrl` is a signed 6-hour link that only the owner (and admins) receive, from FILES_READY onwards. It streams every file of the order's private items as one stored ZIP64 archive (`lib/zipStream.ts`, no new dependency).
  - Web proxy: `/api/digitisation/*`, which also makes the published policy PDF links work; they returned the Next.js 404 before.
  - Not built yet: rebuilding as FLAC/WAV + MP3 sets, and a 30-day ZIP object.

### Settings Apollon Care AG must supply (none are in the repository)
| Setting | Where | What |
|---|---|---|
| `STRIPE_APOLLON_CH_SECRET_KEY` | Secret `application-integrations` | Apollon's own Stripe secret or restricted key. Use test (`sk_test_`/`rk_test_`) first, then live. Restricted-key permissions needed: Checkout Sessions write, Refunds write, Account read. |
| `STRIPE_APOLLON_CH_ACCOUNT_ID` | same | Apollon's Stripe account id (`acct_…`); the key must belong to it. |
| `STRIPE_APOLLON_CH_WEBHOOK_SECRET` | same | Signing secret of an endpoint in **Apollon's** Stripe account: URL `https://mymusic.coach/api/webhooks/stripe-apollon-ch`, event `checkout.session.completed`. |
| `STRIPE_APOLLON_CH_TEST_SECRET_KEY`, `STRIPE_APOLLON_CH_TEST_WEBHOOK_SECRET` | same, optional | Apollon's **test** key and test-endpoint secret, kept besides the active ones once the live key is installed: test orders are refunded, and late test payments verified and refunded, in test mode. Remove them once every test order is settled. A key in the wrong mode, or one of the LLC's, is never used. (`…_LIVE_SECRET_KEY` / `…_LIVE_WEBHOOK_SECRET` likewise, if the test key is reinstalled while live orders exist.) Without the right key a refund is refused - never attempted in the other mode. |
| Stripe account settings | Apollon's Stripe dashboard | CHF enabled; statement descriptor and public business name (e.g. "Apollon Care AG / mymusic.coach"); Swiss VAT number if applicable. |
| CH lab | Admin > Digitisation > Labs | `enabled`; Apollon Care AG legal name, lab street, postal code, city, phone and e-mail (receiving address on the labels). |
| `CH_PILOT_TERMS` | Admin > Digitisation > Documents | Apollon Care AG's contract terms (seller, liability, withdrawal, storage, originals), after legal review. Publish it and check `USAGE_STORAGE_POLICY`. |
| CH → CH carrier | see "Drop-off shipping" | The carrier account and service of the CH routes. |

### Tested (no live secrets, charges, labels or bookings)
- `apps/api/src/__tests__/digitisationChPilot.test.ts` (pure): routing, keys, session checks, drop-off totals, signed links, ZIP structure and CRC, e-mail footer.
- `apps/api/src/__tests__/digitisationChPilot.db.test.ts`: against PostgreSQL with every migration, Stripe and EasyPost as fakes, and webhooks carrying real Stripe and EasyPost signatures. It runs only with `TEST_DATABASE_URL`.
- Recipe:
  1. Start `postgres:17.10-alpine3.23`.
  2. Apply `deploy/database/identity/*.sql` in kustomization order.
  3. Run the API builder image with `openssl` installed and `TEST_DATABASE_URL` set, then `npx jest digitisationChPilot`.


## Drop-off shipping (all new orders) — decided 2026-12-12

**No pickup.** New orders get no pickup day, no pickup booking, no pickup fee and no pickup e-mail. After verified payment the customer gets a **prepaid label**, prints it, sticks it on the box and hands the parcel in at an eligible carrier location. Orders placed before (`deliveryMethod = COURIER_PICKUP`) keep their courier flow unchanged (`lib/digitisationShippingService.ts`); the merchant/payment set-up is unchanged.

### Routes (`DigitisationRoute`, migration 067, `lib/digitisationRoutes.ts`)
- One row per **market** (customer country) and **direction**: `INBOUND` customer → lab, `RETURN` lab → customer. Seeded **off**, all five pilot markets to **Apollon's Swiss lab**: CH ↔ CH lab, and US/DE/FR/GB ↔ CH lab (cross-border). The return leg is optional per order (only when the customer asks for the originals back).
- Each route names: `provider` (EASYPOST; a direct UPS adapter only where EasyPost cannot rate *and* buy the exact Swiss-billed import service, not built), `carrierAccountIds` (EasyPost `carrier_accounts` filter), the exact `carrier` + `service`, `rateCurrency` (what the account bills in), `providerOptions` (e.g. `{"incoterm":"DAP"}`), and for inbound the drop-off finder link (`dropOff.url`, `{postalCode}` / `{country}` / `{city}` placeholders).
- **Each customs case is an option of its own, closed until confirmed.** Returning originals does not by itself qualify them for temporary importation (nor for duty-free re-entry): "return my originals" opens only once `CUSTOMS_RETURN` passed live, "donate / recycle" only once `CUSTOMS_NO_RETURN` did. An inbound route opens when at least one case is confirmed; a return route needs its `CUSTOMS_RETURN`. **Wet-cleaned records** (`VINYL_LP`, `VINYL_SINGLE`): the return option opens for an order containing them only when the treatment says `"wetCleaned": true` **and** its clearance was made with wet-cleaned records in the parcel (cleaning may count as processing, or as "improved in condition" for HTSUS 9801.00.10). Admins placing a test order (Stripe test payment, EasyPost test key) may skip the clearance.
- Cross-border routes (every route but CH ↔ CH, **US included**) need a **customs treatment per case**, set in `customs` (JSON): `RETURN` (the originals come back) and, on inbound routes, `NO_RETURN` (donated or recycled: a definitive import, not a temporary one). Each states `procedure`, `payer` (`CUSTOMER_AT_CHECKOUT`, `CUSTOMER_ON_DELIVERY`, `LAB`), `dutyPercent`, `taxPercent`, `brokerageCents` and its `currency` — **all explicitly**: a charge the carrier's rate response does not name is not zero, and saving a treatment without it is refused. No duty and no tax also needs the `exemption` relied on and its `conditions`. Swiss guidance: temporary importation / inward processing (https://www.bazg.admin.ch/en/inward-processing-traffic-temporary-importation).
- The customs declaration names the case and procedure ("to be returned" / "not to be returned (donated or recycled)"; return legs are `returned_goods`), and the quote identity includes the case, so a quote for returned originals cannot be used for kept ones.
- **CH → US return: duty-free re-entry is not assumed**, least of all for wet-cleaned records. HTSUS 9801.00.10 applies only to goods returned within 3 years of export, not advanced in value or improved in condition abroad, with the 19 CFR 10.1 declarations, at CBP's discretion (CBP HQ H350673, 2025-10-09, https://rulings.cbp.gov/ruling/H350673). Open point: whether lab work such as wet cleaning of vinyl counts as "improved in condition" — the US return treatment must be settled with a customs broker and evidenced in its CUSTOMS_RETURN check; if the claim fails, the duty estimate must cover it.
- **Go-live gate.** `setDigitisationRouteEnabled(on)` is refused while `routeBlockers` lists anything. Checks are recorded with `recordDigitisationRouteCheck`; the outcome is computed from the evidence, and only `mode: LIVE` counts:
  - `RATE` — the account's price for a real parcel, **in the expected currency**, within 1% of the carrier portal;
  - `LABEL` — a live label printed and scannable;
  - `DROPOFF` (inbound) — a drop-off point accepted it **and** the carrier scanned it;
  - `INVOICE` — the final documents, **required** and reconciled together: the carrier's invoice (`TRANSPORT`, `FUEL`, `SURCHARGE`, `OTHER` together ≤ the quote, in the account's currency) and, when customs is billed separately, the broker's (`DUTY`, `IMPORT_TAX`, `BROKERAGE` only). Customs charges are listed apart with the document stating them; on a cross-border route each must be stated by some document (0 only if a document says so), and a charge billed by both carrier and broker is flagged;
  - `CUSTOMS_RETURN`, `CUSTOMS_NO_RETURN` (cross-border; a return route only has `CUSTOMS_RETURN`) — a real clearance of a test parcel under that case's treatment: entry number, evidence, same procedure and payer, duty/tax/brokerage all stated and within the estimate for its declared value, the conditions of any exemption shown to be met. Verified separately: one case never stands in for the other.
- Changing account, service, currency, options or lab **switches the route off and clears its checks** (they prove one configuration); changing a customs treatment switches it off and clears the customs and invoice checks. A failed required check switches it off. Everything is audited (`digitisation.routes`).
- **Rollback:** `setDigitisationRouteEnabled(market, direction, false)` — new checkouts stop at once; orders already paid still get their quoted label. Admin UI: Admin → Digitisation → Shipping routes.
- Admins may try a configured route that is not on yet only on a **test order** (Stripe test payment, so its legs are quoted with the EasyPost TEST key; checkout shows "Admin test").
- **Admin rate preview** (`previewDigitisationRouteQuote(..., mode: LIVE|TEST)`, Admin → Shipping routes → Preview rate) works while the route is off: the price, currency and carrier account the chosen key returns. Nothing is bought.

### Quote before charging (`lib/digitisationDropOff.ts quoteRoute`)
- Inputs: the packed box (lab parcel presets: dimensions and weight), the real customer and lab addresses, the declared value (required for cross-border: it goes on the customs declaration), the route's account and service.
- Saved as `DigitisationRateQuote`: provider, route, **EasyPost mode**, carrier account, service, EasyPost shipment/rate id, carrier amount + currency (`rawCents`/`rawCurrency`), checkout amount + currency, parcel, drop-off info and expiry (2 h).
- **Carrier postage as quoted, no buffer.** The checkout amount is the carrier's amount; only when the order currency differs is it converted at the ECB rate, and the line says so ("carrier price CHF 12.40 converted at the ECB rate"). The price list's `shippingBufferPercent` applies only to the flat estimate shown before an address is quoted (labelled "estimate"); no order is placed on an estimate.
- **One mode per order.** The legs are quoted with the EasyPost key of the Stripe mode the order is paid in (live with live, test with test); order creation, "Pay now" and label purchase refuse a leg in another mode.
- Only the exact route service on a route account is used; other rates (even cheaper carriers) are ignored. A rate that names no carrier account is never attributed to one, and the quote keeps the account EasyPost named. A rate in another currency than the route's is refused.
- Inbound and return are separate checkout lines (`SHIPPING_INBOUND`, `SHIPPING_RETURN`). Import charges come from the treatment of the parcel's case (inbound: returned or kept; return: returned) and are split: duty + import tax (`IMPORT_CHARGES`, `IMPORT_CHARGES_RETURN`) and brokerage (`IMPORT_BROKERAGE`, `IMPORT_BROKERAGE_RETURN`) when the customer pays at checkout, or shown as "not included" with both parts when paid on delivery. A cross-border leg without a treatment blocks checkout ("not set up"), it is never charged as zero.
- **Requote:** the order is refused if address, parcel, declared value, currency, route account or service changed since the quote, or if fewer than 31 minutes are left. A quote serves one order only (`usedAt`): its EasyPost shipment can be bought once. The Stripe session closes when the quote expires (pilot: 30 minutes). A later "Pay now" requotes in the order's mode; unless it is the same account, service, currency and parcel at no higher price, payment is refused and the customer orders again (nothing charged).

### After payment: one label (`issueInboundLabel`, job `runDropOffLabels` every 2 minutes and right after payment)
- Orders are leased per attempt (no double purchase across pods); the label is bought on the **quoted EasyPost shipment**.
- `purchaseRequestedAt` is written before buying. After a timeout the next attempt **looks the shipment up first**; EasyPost also refuses a second purchase of the same shipment.
- **Agreed terms:** the quoted carrier, service and **carrier account** (pinned: re-rating never moves to another account of the route; a quote without an account is never bought), the quoted parcel (the same EasyPost shipment; a return label's freshly packed parcel must equal the quoted one), same currency, same mode as the payment, price ≤ quote (or an admin-approved higher cost). A stale quote is re-rated first. Otherwise the order goes **ON_HOLD** with a ticket ("you will not be charged anything more"); no other carrier is substituted. Admin: `retryDigitisationShipping(number, approvedCostCents)` — the lab pays the difference.
- The order page shows the printable label, tracking, the drop-off finder and the customs forms EasyPost returns (e.g. commercial invoice). Status **LABEL_READY** until the first carrier scan (EasyPost `pre_transit` keeps it there), then IN_TRANSIT → RECEIVED.
- **Return:** `buyDigitisationReturnLabel(number, approvedCostCents)` buys lab → customer separately when the originals are ready, only for `originalsChoice = RETURN`, on the quoted service and account, in the order's mode, under the same price rule.

### Settings to supply per route (none are in the repository)
| Route | Account (EasyPost `ca_…`) | Service | Currency | Drop-off finder | Customs / import |
|---|---|---|---|---|---|
| CH → CH lab, CH lab → CH | Apollon Care AG's carrier account connected in EasyPost (Swiss Post, if EasyPost supports it for this contract; otherwise the carrier Apollon contracts) | exact EasyPost service name | CHF | the carrier's location finder | — |
| US → CH lab, CH lab → US (optional return) | Swiss-billed import account (e.g. UPS / DHL Express import via EasyPost) | exact international service | CHF (or the account's) | carrier finder for US drop-off | inbound: Swiss treatment for RETURN and NO_RETURN; return: US re-entry (9801.00.10 only with its conditions evidenced, else duty) |
| DE → CH lab, CH lab → DE | Swiss-billed import account (e.g. UPS / DHL Express import via EasyPost) | exact service | CHF (or the account's) | carrier finder | inbound: RETURN and NO_RETURN; return: EU re-import (e.g. returned goods relief, VAT on the service value) |
| FR → CH lab, CH lab → FR | as DE | | | | as DE |
| GB → CH lab, CH lab → GB | as DE | | | | inbound as DE; return: UK re-import (returned goods relief) |

Plus: the EasyPost LIVE key (Admin → API keys) and webhook; the lab parcel presets (box sizes and weights) and lab addresses.

### Status of the five routes (PR #73, 2026-12-13)
Deploy, cutover and rollback: **`docs/digitisation-pilot-runbook.md`** (the one runbook).
All five are **off** and unverified. Covered with fixtures only (fake EasyPost, fake Stripe, real database): CH → CH end to end; DE → CH and US → CH with customs forms, separate duty/tax and brokerage lines, and both customs cases (returned vs kept: different declaration, procedure and charges); US closed until a treatment is set, each customs option (return / donate-recycle) opening on its own live clearance; the optional CH → US return refused without the 9801.00.10 conditions or with duty above the estimate; FR/GB configured for admin trials but off. Apollon as seller for DE, FR, GB and US as admin test orders (terms, Stripe session in EUR/GBP/USD, webhook, refunds). Per route, still to do live with separate authorization: account rate vs carrier portal, correct checkout amount, printable label, drop-off scan, final invoice reconciliation, and a customs clearance per case.

## Own shipping (customer's own carrier) — decided 2026-12-20

The customer can buy the service without our labels: at checkout each leg is
chosen separately (`inboundShipping` / `returnShipping`: `LABEL` | `OWN`).

- **To us, own carrier** → `deliveryMethod = OWN_CARRIER` (migration 074).
  No quote, no shipping or import line, no customs declaration. After payment
  the order goes straight to `AWAITING_PARCEL` (no label job) and the
  `OWN_CARRIER_CONFIRMED` mail carries the lab address with the order number;
  the order page shows it (`sendTo`) and prints it on the packing slip.
  Carrier and tracking are optional (`reportDigitisationShipment` →
  `IN_TRANSIT`); the lab checks the parcel in from `AWAITING_PARCEL` too.
  Risk until arrival is the customer's (terms §6, §7).
- **Back, own label** → `returnMethod = OWN_LABEL`. At `FILES_READY` the
  customer is asked (`RETURN_LABEL_NEEDED` event + mail) to upload a prepaid
  label (`uploadDigitisationReturnLabel`, a SUPPORT_ATTACHMENT upload stored
  in the Library store, served signed at
  `/digitisation/orders/:number/return-label`). The lab prints it and marks
  the hand-over (`handOverDigitisationReturn` → `COMPLETED`). No label of
  ours is bought (`issueReturnLabel` refuses). 90 days without a label after
  the request: originals may be recycled (terms §8).
- **Markets:** a leg on the customer's carrier needs no verified route, so it
  opens markets whose route is not checked yet; the market still needs sales
  activation. Cross-border: the customer is the shipper and pays duties (DDP),
  and the order stays digital-only.
- **Insurance** covers only legs on our labels; with no such leg it is refused.
- `deliveryMethod` and `returnMethod` are fixed with the order (trigger).
- Legal: DIGITISATION_TERMS v3 and USAGE_STORAGE_POLICY v3
  (ops repo `legal/terms-v3.md`, `legal/usage-storage-policy-v3.md`).

## What exists and will be reused
- **Library items:** `LibraryItem` with `source: UPLOAD` and `uploadedById`; content-addressed Garage store `storeLibraryObject` (`apps/api/src/lib/libraryMediaStore.ts`).
- **Upload path:** `createLibraryRecording` (`apps/api/src/lib/libraryRecordings.ts:185`), with `probeAudio`, `cleanLabels` and the existing `RIGHTS_GRANT` / `RIGHTS_GRANT_VERSION`.
- **Audio restorer:** runs `UPLOAD` items first and picks MODERN or HISTORIC by year (`lib/audioRestoration.ts:67`, `pendingWhere` at :202).
- **Folders:** `LibraryFolder` / `LibraryFolderItem` (nested, owner-scoped) and the sidebar (`components/library/LibrarySidebar.tsx`, `LibraryView` type at :12).
- **Page header:** `PillarHeader` on `/library` (`app/library/page.tsx:151`).
- **Checkout:**
  - `CheckoutOrder` / `CheckoutOrderItem` (optional teacher, `metadata` JSON, status machine) and the Stripe Checkout Session pattern (`resolvers/payments.ts:493`).
  - Webhook dispatch on `metadata.type` (`handleStripeWebhook` :240), idempotency via `(provider, providerRef)`, and `claimConfirmationEmail`.
  - Refund helpers (`resolvers/bookings.ts`, `resolvers/commerce.ts`).
- **Sign-in at checkout:** `signIn('keycloak', { callbackUrl }, { prompt: 'create' })`, as in `Navbar.tsx:80` and `book/[teacherProfileId]`. Keycloak registration and email verification are already on in prod.
- **Email:** `enqueueMail` (`lib/mailOutbox.ts:39`) plus the worker `mail-dispatch`; templates in `lib/emails.ts`.
- **Admin:**
  - Tab pattern in `app/admin/page.tsx`: the `Tab` union at :18, `TABS` at :1104, render at :1219, badges at :1122.
  - Settings card pattern: `MembershipPricesCard` (:812).
  - Structured postal address fields exist on `TeacherApplication` (`schema.prisma:355`) and its validation in `applyForTeacher`.
- **Copyright cutoff:** AdminSetting `library.historicRecordingsCutoffYear` (1925).

## Gaps found
1. The Library has **no private items**. `hiddenAt` is only admin moderation, and media routes in `apps/api/src/index.ts` (about :341–540) are public and keyed by item id. `thumbnail` and `qr` don't even check `hiddenAt`.
2. There is no tax handling, no customer address or phone model, and no i18n or currency selection.
3. Uploads are capped at 150 MB per file. A 24-bit/96 kHz FLAC of one LP is about 1 GB.
4. Terms and privacy pages are placeholders.

---

## Pricing strategy (premium craft): starting price list, editable by admin

Positioning: above mass services like Southtree and Legacybox ($15–30 per item), which don't do vinyl or offer engineer quality. Below Swiss studio per-minute pricing (Enter.ch, about CHF 2/min, roughly CHF 140 per tape).

What every item includes:
- A 24-bit/96 kHz archival master.
- Wet cleaning for vinyl.
- Track splitting with names.
- MP3 + FLAC delivery.
- The automatic Mild/Medium/Strong noise-reduction versions in the player.

| SKU (per item, both sides) | USD | EUR | GBP | CHF |
|---|---|---|---|---|
| Cassette (up to 2×45 min) | 36 | 34 | 29 | 34 |
| Long cassette (up to 2×60 min) surcharge | +10 | +9 | +8 | +9 |
| Vinyl LP 12" | 36 | 34 | 29 | 34 |
| Vinyl single / EP 7"–10" | 18 | 17 | 15 | 17 |
| 78 rpm shellac (stylus matched) | 30 | 28 | 24 | 28 |
| Audio CD (secure lossless rip + tags) | 9 | 9 | 8 | 9 |
| **Add-on:** hand restoration (de-click, de-hiss, de-crackle in RX/Logic), per item | +14 | +13 | +11 | +13 |
| **Add-on:** engineer remaster in Logic Pro (EQ, level, dynamics, album flow), per item | +49 | +45 | +39 | +45 |
| Custom work by quote | 95/h | 89/h | 79/h | 89/h |
| USB stick 64 GB (all files) | 19 | 18 | 15 | 18 |
| Audio CD copy, per disc | 9 | 9 | 8 | 9 |
| Order handling (care, packing check, condition report) | 15 | 14 | 12 | 14 |

Rules:
- Volume discount on service lines: −10% from 10 items, −15% from 25 items, −20% from 50 items.
- Shipping is a pass-through of the quoted carrier rate on the market's route, with no buffer (decided 2026-12-13; a later price rise after payment is held for review and paid by the lab, never charged to the customer). It is shown separately for the label to the lab and the return; estimated import charges are separate lines.
- Optional insurance is based on the declared value (EasyPost insurance). The terms say plainly that sentimental value can't be insured.
- **Donate/dispose** removes the return shipment.
- Prices live in a DB table so the admin can change them without a deploy. The quote is computed on the server and snapshotted onto the order, like `lib/pricing.ts`.

## Shipping and routing
- **Routing:** lab = US when `digitisation.lab.US.enabled` is set and the customer is in the US; otherwise CH. FR, DE, UK and CH always go to CH.
- **EasyPost (REST via fetch, small client `apps/api/src/lib/shipping/easypost.ts`):**
  - Key `EASYPOST_API_KEY` (plus a test key) in the `application-integrations` Secret.
  - The lab's DHL Express import account is connected in EasyPost.
  - Lab addresses are stored in AdminSetting JSON `digitisation.lab.<CH|US>`.
- **At checkout:** `digitisationShippingRates(input)` creates EasyPost shipments for the inbound leg (customer → lab) and the return leg (lab → customer, skipped for donate/dispose). It uses a parcel size estimated from item counts. It returns DHL Express, plus UPS/USPS for US domestic. Rate ids are snapshotted.
- **After payment** (worker job `digitisation-shipping`, retried):
  - Buy the inbound label and **book a pickup** in the customer's chosen date window.
  - Customs items use HS 8523.29 (tapes), 8523.49 (CDs) or 8523.80 (vinyl/78), at a low used-media value. The description reads "used personal sound recordings sent for digitisation, to be returned".
  - Paperless trade is used.
- **Return leg:** bought when the lab marks the order "ready to return". The commercial invoice states the service value.
- **Tracking:** webhook `POST /webhooks/easypost` with HMAC check updates the Shipment and moves the order status forward.
- **Customs notice:** checkout tells EU and UK customers that import VAT plus a carrier fee on the service value is due when the parcel comes back.

## Copyright rule for public release (`apps/api/src/lib/digitisationRights.ts`, pure, unit-tested)
A release is possible only if **one** of these holds:
- **(a)** The customer declares it is their own recording (home or band tape) and that they hold all rights, including the composition (or the music is traditional or public domain).
- **(b)** Both of these are true:
  - The recording was first published in or before `min(currentYear − 101, cutoff setting)`. This is US-safe (Music Modernization Act: 2026 → 1925) and also covers the EU/UK/CH 70-year phonogram rule.
  - Every composer died at least 71 years ago, or the work is traditional.

Every release goes through **admin moderation** before it becomes public. The customer accepts the existing `RIGHTS_GRANT` (new version string) and picks keep-copyright or public domain, the same as `createLibraryRecording`. Commercial CDs (post-1982) can only pass rule (a). The UI explains why a release is disabled.

Private items need no rights grant. They store a separate `DIGITISATION_SERVICE_TERMS` acceptance: the customer keeps all rights, and mymusic.coach only processes and stores the files to provide the service.

---

## Data model: one migration `deploy/database/identity/06x_digitisation.sql` (idempotent) + Prisma
- **`LibraryItem`:**
  - New `visibility LibraryVisibility @default(PUBLIC)`, with values PUBLIC | PRIVATE | RELEASE_PENDING.
  - New `digitisationOrderId String?`.
  - Owner stays `uploadedById`.
- **`DigitisationOrder`:**
  - Identity: `number` (MMC-D-YYYY-NNNN), `userId`, `lab` CH|US, `country`, `currency`.
  - `status`: PENDING_PAYMENT → PAID → PICKUP_BOOKED → IN_TRANSIT → RECEIVED → IN_PROGRESS → QUALITY_CHECK → FILES_READY → RETURN_SHIPPED → COMPLETED, plus ON_HOLD, CANCELLED, REFUNDED.
  - Originals: `originalsChoice` RETURN | DONATE | DISPOSE.
  - Addresses: `pickupAddress` and `returnAddress` (JSON validated by a shared `PostalAddress` zod schema, phone required for couriers), `pickupWindow`.
  - Money and links: `declaredValue`, `insured`, `quote` (JSON snapshot of lines, discounts, shipping, totals), `checkoutOrderId`.
  - Notes: `customerNotes`, `labNotes`.
  - Timestamps per stage.
- **`DigitisationOrderLine`:** sku, quantity, add-ons, unit amounts (snapshot).
- **`DigitisationPiece`:** one row per physical item, created when the lab receives the parcel. It holds label, condition notes and photos, and links to the resulting library items.
- **`DigitisationShipment`:** direction INBOUND | RETURN, carrier, service, EasyPost shipment / rate / pickup ids, tracking code, label URL, status, amount, events JSON.
- **`DigitisationPrice`:** `(currency, sku)` → amount, `active`, belonging to a `DigitisationPriceVersion`. Orders reference that version.
- **`DigitisationLab`:** code, enabled, address, contacts, routing countries, pickup days, parcel presets.
- **`IntegrationCredential`:** provider, mode, encrypted secret, last4, webhook secret, lastTestedAt.
- **`PolicyDocument`:** kind, version, format, body or file sha256, effectiveAt, publishedAt. The order stores the accepted version ids.
- **`OrderEvent`:** append-only, customerVisible.
- **`SupportTicket`, `TicketMessage`, `TicketEvent`:** append-only audit.
- **`AdminAuditLog`:** records settings changes.
- **Enum additions:**
  - `CheckoutOrderItemType` gets DIGITISATION.
  - `MailOutboxKind` gets DIGITISATION_CONFIRMED, PICKUP_BOOKED, RECEIVED, FILES_READY, RETURN_SHIPPED, ORIGINALS_DONATED, RELEASE_DECIDED, TICKET_UPDATE and TICKET_STAFF_ALERT.

**Slice order:** 1 → 2 → 5b settings (prices, labs and policies are needed before checkout) → 3 → 4 → 5 → 5c support → 6 → 7. Hard rule: no paid order goes live before the support tickets (5c) and the timeline are deployed.

---

## Implementation slices (one commit + deploy each, screenshots before visual deploys)

### Slice 1: Private library items (the foundation)
- **One access helper**, `apps/api/src/lib/libraryVisibility.ts`, provides:
  - `visibleItemWhere(user)` for Prisma: `hiddenAt null AND (visibility = PUBLIC OR uploadedById = user.id OR admin)`.
  - `visibleItemSql(user)` for raw SQL.
- **Apply it everywhere** (list from exploration):
  - Search: `librarySearch.ts` :345 and its suggestion lexicon at :137, which stays public-only.
  - `resolvers/library.ts`: `libraryItems`, `libraryItem`, `libraryPermalink`, `sameWork`.
  - Folders: `resolvers/libraryFolders.ts`. A private item is never exposed through a public folder.
  - Recommendations, `libraryWorkLinks` (public only), teaching and event recordings, engagement, `recordingDetails`, admin counts.
- **Media routes** in `index.ts` (files, tracks, restored levels, score, pdf, pages.json, thumbnail, qr):
  - Private items need an HMAC-signed `?exp&sig` URL.
  - GraphQL file-URL fields sign the URL only for the owner or an admin. This is needed because `<audio>` requests carry no token.
  - Unsigned requests for private items get 404.
- **Web:**
  - `l/[shortId]` and `library/[id]` forward the session token to `serverGraphql`.
  - New sidebar view `{ kind: 'myRecordings' }`, "My recordings (private)", with a per-order subfolder grouping.
  - A "Private" badge on cards and the item page.
  - Share and QR are hidden for private items.
- **Restorer:** `pendingWhere` ignores visibility, so private transfers still get noise-reduction versions.

### Slice 2: Price list, quote and configurator (anonymous)
- **API:**
  - `DigitisationPrice` seeded with the table above.
  - `lib/digitisationPricing.ts` (pure, integer cents): lines, add-ons, volume discount, handling.
  - Public query `digitisationQuote(country, lines, originalsChoice, addOns)`.
  - Admin `digitisationPrices` / `updateDigitisationPrice`.
- **Web `/library/digitise`:**
  - Hero and how-it-works in 4 steps.
  - Country selector, which sets the currency.
  - Per media type: a quantity stepper plus add-on toggles.
  - Return / donate / dispose choice, USB/CD add-ons, and a live price summary (debounced quote).
  - Packing and FAQ section.
  - The draft is saved in localStorage `mmc-digitise-draft` so it survives the Keycloak round trip.
- **Entry points:** a CTA in the `/library` `PillarHeader` ("Digitise your cassettes, CDs & vinyl"), and a card on `/dashboard`.
- **Admin:** a price editor card (pattern: `MembershipPricesCard`).
- **Layout:** follows the standard, `mx-auto box-content max-w-6xl px-6`, rem sizes only.

### Slice 3: Checkout, account, payment, customer order pages
- **Step 2, `/library/digitise/checkout`:**
  - If signed out: "Create account" (`prompt: 'create'`) or "Sign in", with `callbackUrl` back to checkout.
  - Pickup address with phone, return address (same or different), pickup date window, declared value with an insurance toggle.
  - Acceptance of the service terms.
- **API:**
  - `createDigitisationOrder` re-quotes on the server and creates the order + lines + a PENDING `CheckoutOrder` in one transaction.
  - It opens a Stripe Checkout Session (`metadata.type = 'digitisation'`, currency of the order, line items: service, add-ons, shipping in/out, insurance).
  - New webhook branch: PAID → enqueue confirmation mail and the shipping job.
  - `reconcile…` is extended for `/payment/success`.
  - Cancellation before pickup gives a full refund (reusing the refund helper).
- **Web:**
  - `/library/digitise/orders` and `/orders/[number]`: status timeline, pickup info, printable packing slip (order number + item list to put in the box), and tracking links.
- **Emails:** confirmation, plus one per stage (outbox kinds above).

### Slice 4: EasyPost + DHL Express
- Rates are wired into checkout step 2: choose a service per leg, and the price shows in the summary.
- Worker job buys the inbound label, books the pickup and emails the label and instructions.
- Webhook route with HMAC drives shipment status and order transitions (PICKUP_BOOKED → IN_TRANSIT → RECEIVED once delivered).
- Return-label purchase is triggered from admin.
- Insurance on the declared value.
- Tests use EasyPost test mode.

### Slice 5: Lab workflow (admin tab "Digitisation")
- **Order list:** filter by status and lab, with badge counts.
- **Order detail:**
  - Receive: confirm count, add a condition note and photo per piece, ON_HOLD with a customer message if anything doesn't match.
  - Then: start → upload transfers per piece → quality check → files ready.
- **Lab upload:** a new purpose `DIGITISATION_MASTER` with a **2 GB** limit (streamed PUT; API and ingress limits checked).
  - Accepts FLAC/WAV up to 24-bit/96 kHz, plus per-track splits.
  - Calls a refactored core of `createLibraryRecording` with `owner = customer`, `visibility = PRIVATE`, `digitisationOrderId`, and the year/date from labels (which drives the restorer profile).
  - Each item is filed into the customer's folder "Digitised recordings / <order number>".
- **ZIP delivery:** worker job `digitisation-zip` streams masters + MP3s from Garage into a ZIP object. The download link is signed and expires; the ZIP is kept 30 days and rebuilt on request.
- **USB/CD add-ons and originals:** a fulfilment checklist. "Ready to return" buys the return label. Donate/dispose records the decision with a date.

### Slice 5b: Admin back office "Digitisation settings" (all fine-tuning without a deploy)
New admin area `/admin/digitisation`, a sub-navigation inside the admin page with these sections:
- **Prices:** an editable grid of SKU × currency (USD/EUR/GBP/CHF) with active/inactive per SKU. Also editable: volume-discount tiers, handling fee, shipping buffer %, insurance rate.
  - Every change creates a new `DigitisationPriceVersion` with author and timestamp. Orders snapshot the version id, so old orders never change.
  - "Preview quote" box to check a basket before publishing.
- **Labs and delivery:**
  - Per lab (CH, US): enabled, legal name, address, phone, email, opening days for pickups and deliveries, and which countries route there.
  - Parcel presets (box sizes and weights per media count), allowed carriers and services per leg, and the default pickup window.
- **Logistics API keys:** per provider (EasyPost live/test; later direct DHL, UPS or Swiss Post).
  - Keys are stored **encrypted** in the DB (`IntegrationCredential`, AES-256-GCM, master key `SETTINGS_ENCRYPTION_KEY` in the k8s Secret). They are never sent back to the browser; only the last 4 characters show.
  - Buttons: "Test connection", live/test mode switch, and the webhook secret.
  - The code reads the DB key first and falls back to the env var.
- **Policies and documents:** upload or edit versioned documents in Markdown or PDF: digitisation terms, price policy, usage and storage policy, packing guide, customs notice and donation/disposal policy.
  - Each version has an effective date.
  - The configurator and checkout show the current versions. The order stores exactly which versions the customer accepted.
  - Versions are published from a draft, with a diff view of the previous version.
- **Copyright and release settings:** cutoff year, composer death offset, commercial-CD cutoff, and whether moderation is required.
- **Email templates:** subject and intro text per order and ticket notification (EN). Placeholders are checked before saving.
- Every settings change is written to `AdminAuditLog` (who, what, before/after).

### Slice 5c: Support tickets (Jira-like, on the site) and the full customer timeline
- **`OrderEvent`:** an append-only timeline per order and the single source of truth for "what happened".
  - It records every status change, shipment scan, lab note marked customer-visible, file delivery, return or donation decision, refund and ticket link.
  - Each event is flagged `customerVisible`. Customer-visible events trigger an email through the outbox, so the customer is informed from payment → pickup → received → in progress → files ready → return shipped / donated / disposed → completed.
  - Rows are never deleted or edited; corrections are new events.
- **`SupportTicket`:**
  - Number `MMC-S-YYYY-NNNN` and type: DELIVERY, QUALITY, ORIGINALS (return/donation), BILLING, ACCOUNT, OTHER.
  - Status: NEW → OPEN → WAITING_CUSTOMER / WAITING_CARRIER / WAITING_LAB → RESOLVED → CLOSED (customer can reopen within 30 days).
  - Priority, assignee (admin), and links to order / piece / shipment / library item.
  - SLA timestamps (first response, last customer message) and resolution code (refund, redo transfer, re-ship, carrier claim, no action).
- **`TicketMessage`:** author (customer / staff / system), body, attachments (photos, PDFs via the existing signed upload, 20 MB), and `internal` for staff-only notes.
- **`TicketEvent`:** an append-only audit of every field change. Nothing is ever lost.
- **Customer side:**
  - `/support`: list of my tickets plus "New request". It can be opened from the order page ("Problem with delivery / quality / my originals"), with the order and piece pre-filled.
  - `/support/[number]`: the thread with status, a reply box and attachments.
  - Email on every staff reply or status change, with a link back to the ticket. Replies happen on the site; no inbound email parsing in v1.
  - Signed-out visitors can open a ticket with email + order number. A verification link is mailed, and the ticket is attached to the account on sign-in.
- **Admin side**, tab "Support":
  - A queue with filters (status, type, priority, assignee, lab, overdue SLA) and badge count.
  - Ticket detail with the linked order timeline side by side.
  - Quick actions: request info, open a carrier claim (records the EasyPost/DHL claim reference), schedule a redo of a transfer (creates a lab task on the order), refund (partial/full via the existing Stripe refund helper), re-ship originals (buys a new return label).
  - Canned replies are editable in settings.
- **Automation:**
  - The worker sends a reminder to staff when the first-response SLA (1 business day) is exceeded.
  - A ticket goes WAITING_CUSTOMER → RESOLVED after 14 days of silence, with a warning mail at 10 days.
  - A carrier exception webhook (lost or damaged parcel) opens a DELIVERY ticket automatically.

### Slice 6: Release to public
- On a private item: "Request public release", with the eligibility check (`digitisationRights.ts`), the RIGHTS_GRANT checkbox and keep-copyright / public-domain choice. The item moves to RELEASE_PENDING.
- Admin moderation list: approve sets PUBLIC (runs `relinkLibraryWorksSoon`); reject sends a reason. Email to the customer either way.

### Slice 7: Ops and legal (partly needs the user)
- **Swiss pilot:** see "Swiss pilot (Apollon Care AG)" above. Legal review of `CH_PILOT_TERMS`, and of which documents the LLC and Apollon each publish, is needed before the switch goes on in live mode.
- **Storage:**
  - Estimate: about 1 GB per LP or tape master, plus derivatives.
  - `lvextend /data` into the 554 G of free space and raise the Garage capacity (`deploy/platform/library-storage/configmap.yaml`, today 350G) and its layout.
  - **Off-site backup of customer masters is mandatory** because of the lifetime promise. This is the open item from 2026-11-22.
- **Legal pages:** `/terms/digitisation` (seller LLC, liability and insurance limits, sentimental value, rights, storage promise, donation/disposal consent, cancellation) and a privacy update (addresses and phone shared with the carrier). These need legal review.
- **Tax:** a Stripe Tax switch (`automatic_tax`) behind AdminSetting, once the LLC's VAT/sales-tax position (CH/EU/UK/US) is clarified with an advisor. It stays off until then.
- **US lab:** enable with a feature flag once the lab exists.

## Prerequisites from the user
1. EasyPost account (owned by the LLC) and API keys.
2. DHL Express account(s) for the CH lab, with import pickup, connected in EasyPost.
3. The lab's postal address and phone.
4. The Stripe account accepting USD/EUR/GBP/CHF.
5. Tax advice for VAT and sales tax.
6. Approval to extend `/data` and the Garage capacity.
7. An off-site backup target.
8. Legal text review.

Slices 1–3 can be built and tested without items 1–2 (shipping is then a placeholder of fixed test rates in test mode only).

## Verification
- **Unit tests (jest, api):**
  - Pricing: currencies, discounts, cents rounding, snapshot.
  - Copyright eligibility: own recording, 1925 vs 1926, composer death year.
  - Order state transitions.
  - Visibility helper.
  - EasyPost and Stripe webhook handlers with fixtures.
  - Signed media URLs: expiry and tampering.
  - Credential encryption round trip; the key is never present in a GraphQL response.
  - Price versioning: an old order keeps its prices after an edit.
  - Ticket state machine, SLA and auto-resolve timers.
  - OrderEvent produces the right emails, and timeline events are append-only.
  - A ticket can't be read by another user.
- **Integration:** apply all migrations to a scratch `postgres:17.x` container and run the dist code in the builder image (existing pattern). Seed one private item and assert search, folder, permalink and media access for anonymous / other user / owner / admin. Add private-item probes to `/root/musicedu-ops/authz.py`.
- **End to end on a local preview** (web image on port 3999 against the local API):
  - Stripe test mode checkout.
  - EasyPost test key: rates, label and pickup in test mode, simulated tracking webhook.
  - Run the lab flow in admin through to a private item playing in the customer's sidebar view, then the ZIP download.
- **Screenshots** (Playwright image, desktop 1512 and phone 390) of the configurator, checkout and order page, shown to the user **before** each visual deploy (reviewer rule).
- **After each deploy:** the live chunk contains the new strings, the API logs show no errors, and the scratchpad `rollout.sh` is used as usual.
