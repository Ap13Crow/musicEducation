# Digitisation pilot runbook: deploy, cutover, rollback

The one runbook for PR #73: prepaid, printable drop-off labels to Apollon Care AG's Swiss lab from CH, DE, FR, GB and US. No pickups, and no US → US route. Design and rules are in `docs/plans/digitisation-service.md` ("Swiss pilot", "Drop-off shipping"). The general deploy mechanics are in `docs/deployment.md` and `docs/production-runbook.md`.

## Rules that hold at every step

- **Existing sales are never interrupted.** Each order keeps its seller (`merchant`, protected by a database trigger), its Stripe mode (`quote.sellerMode`), its lab, its delivery method and its refund path. Orders placed before drop-off shipping (`COURIER_PICKUP`) keep the courier flow.
- **A market designated for Apollon never falls back to the LLC.** CH always belongs to Apollon. DE, FR, GB and US belong to Apollon once listed with `setDigitisationApollonMarkets`. A listed market that is not open is closed for everybody.
- **Price, payment and label are bound together.**
  - Every leg is quoted and bought with the EasyPost key of the order's Stripe mode: live with live, test with test. This also applies to "Pay now".
  - The quoted carrier account, service, parcel and currency are pinned through re-rating and label purchase. A rate without a named account is never used, and no other account or service is substituted.
  - The price is requoted before any charge. After payment, a changed price or service puts the order on hold (ON_HOLD plus a ticket). The customer is never charged more.
- **Carrier postage is shown as quoted.** No buffer is added. When the currency differs, the line shows the carrier price and says it was converted at the ECB rate. Return postage and estimated import charges have their own lines.
- **Cross-border orders are digital-only.** USB sticks and CD copies are refused for every order from outside Switzerland, whoever sells it.
  - "Return my originals" opens on a cross-border route only after a live `CUSTOMS_RETURN` clearance.
  - "Donate / recycle" opens only after a live `CUSTOMS_NO_RETURN` clearance.
  - Each option opens on its own; a route can offer one without the other.
  - Wet-cleaned vinyl needs a treatment and a clearance confirmed for it.
- **Nothing opens automatically.**
  - Routes open only through `setDigitisationRouteEnabled` once their live checks have passed.
  - Markets open to the public only through `setDigitisationApollonLive(market, true, confirm: "LIVE <market>")`.
  - An activation is bound to the live credentials in use at that moment: Apollon's live Stripe key, account id and webhook secret, and the EasyPost live key. Changing any of them closes the market until an admin activates it again.
- **Credentials live in the secret store only**: Secret `application-integrations`, or Admin → Digitisation → API keys (encrypted). They are never in the repository, the runbook or a ticket.
- **Missing charges are not zero.** Every invoice check states duty, import tax and brokerage explicitly.

## 0. Preconditions (stop if any one fails)

1. **No public LLC sales are open.** The route gate in this PR also applies to LLC checkout, and migration 067 seeds every route off. Deploying while a market takes public orders would close it.
   ```sh
   curl -s https://mymusic.coach/api/graphql -H 'content-type: application/json' \
     --data '{"query":"{ digitisationOffer { enabled } }"}'
   ```
   It must return `"enabled":false`. Checked on 2026-12-13: `false`, so no market takes public orders. If it is `true`, **hold the deployment**. Coordinate it with a per-market cutover in which each open market's route passes its checks and is switched on in the same window. Do not interrupt sales.
2. CI on the PR head is green ("Build and validate application", "Render and validate manifests", "Validate production manifests", Playwright).
3. Nothing in the Apollon pilot is switched on: `digitisation.chPilot.enabled` is absent or `false`, and `digitisation.chPilot.liveMarkets` is absent or `[]`. Both are new keys, so this holds on the first deploy.

## 1. Deploy (dark)

This is a dark deploy: no checkout opens. Every route is off and the pilot switch is off, and with the public service closed (precondition 1) nothing visible changes.

1. Build and push the api, web and worker images on the merge commit (`docs/deployment.md`, steps 1–3). The worker goes on the same SHA because the Prisma schema changed.
2. Run the schema job. It applies migrations 066 and 067; both are idempotent and are re-applied on every deploy.
3. Apply the application manifests with the new tags, then wait for the rollout.
4. Verify:
   - `digitisationOffer.enabled` is still `false`;
   - Admin → Digitisation → Shipping routes lists 10 routes, all **Off**;
   - `digitisationChPilotStatus` shows `enabled: false` and `liveMarkets: []`;
   - the existing orders in Admin → Orders keep their seller and status.

## 2. Prepare production (checkout stays closed)

Record each item below as verified, with who checked it and when. Store secret values only in the secret store.

| Item | Where | Verified against |
|---|---|---|
| Swiss lab receiving address (legal name Apollon Care AG, street, postal code, city, phone, e-mail) | Admin → Digitisation → Labs → CH | The address the lab actually receives parcels at |
| Parcel presets (box sizes and weights per item count) | same | Boxes weighed and measured at the lab |
| `DIGITISATION_TERMS` (BMMG, the seller of every order; states that payments and shipping are currently handled by Apollon Care AG (ACS) in Switzerland) and `USAGE_STORAGE_POLICY` | Admin → Digitisation → Documents | Legal review for each market that will open |
| Apollon's Stripe account. **Production (decided 2026-12-13): the existing site account (`STRIPE_SECRET_KEY`, labelled mymusic.coach) is Apollon Care AG's**, so set `STRIPE_APOLLON_CH_SHARED_ACCOUNT=true` and `STRIPE_APOLLON_CH_ACCOUNT_ID=acct_…` (that account's id). Pilot orders then use the shared key and the existing endpoint `/api/webhooks/stripe`; no second endpoint is needed. (Separate account instead: `STRIPE_APOLLON_CH_SECRET_KEY`, `_ACCOUNT_ID`, `_WEBHOOK_SECRET` with the endpoint `/api/webhooks/stripe-apollon-ch`.) | Secret `application-integrations` | `digitisationChPilotStatus.accountVerified = true` (the key belongs to that account id); the existing endpoint is enabled for `checkout.session.completed` |
| Refund credentials: the live key can create refunds. If admin test orders are still open, keep `STRIPE_APOLLON_CH_TEST_SECRET_KEY` and `_TEST_WEBHOOK_SECRET` until they are settled | same | A refund of a test order in test mode, before the live key goes in |
| EasyPost LIVE key and webhook secret | Admin → API keys; `EASYPOST_WEBHOOK_SECRET` | The connection test returns 200 |
| Per route: carrier account `ca_…`, carrier, exact service, account currency, options (incoterm), drop-off finder link | Admin → Shipping routes → Configure | The carrier contract; an EasyPost account lookup |
| Per cross-border route and option: importer, payer, customs procedure, duty %, tax %, brokerage, exemption and its conditions, including returned originals and wet-cleaned vinyl where relevant | Route customs JSON (`RETURN`, `NO_RETURN`) | Broker confirmation in writing |

Saving a route or its customs data switches the route off and clears the checks the change affects. That is intended.

## 3. Switzerland cutover

1. **Carrier account.** Dana runs the Tuesday UPS check and links the Swiss-billed account in EasyPost. If EasyPost cannot quote **and** buy the required Swiss-billed service, stop: a direct UPS adapter is then needed (not built). It is the only reason to build one.
2. **Rate preview with the route off.** Admin → Shipping routes → CH → lab → **Preview rate**, mode **LIVE**, with a real Swiss sender address. Check the carrier, the service, the account (`ca_…`) and the currency (CHF). Compare the price with the carrier portal for the same parcel. Nothing is bought.
3. **One real parcel, with Jens's approval, outside public checkout.** Buy one CH → CH label on that exact account in the EasyPost dashboard, using the same account, service and preset parcel. Then record the checks (Admin → Shipping routes → check chips; only `LIVE` counts):
   - `RATE`: the account's price, the portal price and the currency;
   - `LABEL`: the tracking number; the label printed;
   - `DROPOFF`: the location, accepted, and the time of the first carrier scan;
   - delivery at the lab: confirm receipt;
   - `INVOICE`: the final carrier bill, with every carrier charge against the quote. Wait for the bill; a missing charge is not zero.
4. Repeat steps 2–3 for **lab → CH** (RETURN) if Swiss customers can ask for their originals back. Otherwise leave that route off: "return my originals" then stays unavailable in CH.
5. **Enable the route:** Switch on CH → lab (and lab → CH if verified). The switch refuses while any blocker is listed.
6. **Open the pilot:** `setDigitisationChPilot(true)`. It is refused unless the Stripe account is verified. Only admin test orders are possible at this point.
7. **Activate Switzerland:** `setDigitisationApollonLive("CH", true, confirm: "LIVE CH")`. It is refused unless the live Stripe key, account id, webhook secret and EasyPost live key are all installed. Then place one small real order and verify:
   - the checkout lines show the carrier price as quoted;
   - the payment arrives on Apollon's account (webhook);
   - the label is issued on the pinned account;
   - a refund goes back through Apollon's live key.

## 4. DE, FR, GB, US (each as it clears, one at a time)

1. Put the market in the pilot: `setDigitisationApollonMarkets([...listed, "<market>"])`. From then on the market belongs to Apollon and is closed to the public until it is activated. It never goes back to the LLC.
2. Configure the inbound route and the customs treatment for each option you will offer. Confirm the importer, the payer and the customs procedure for returned originals (temporary import or returned goods), for donate/recycle (definitive import), and for wet-cleaned vinyl.
3. Preview with the route off (LIVE), then run one real parcel with approval. Record `RATE`, `LABEL`, `DROPOFF`, `INVOICE` and the clearance of each offered option (`CUSTOMS_RETURN` and/or `CUSTOMS_NO_RETURN`).
   - Reconcile the carrier and broker bills together. Each of duty, import tax and brokerage must be stated by a document.
   - An option without a live clearance stays closed; the other can open alone.
4. Offering returned originals also needs the lab → market route: `RATE`, `LABEL`, `INVOICE` and `CUSTOMS_RETURN` for the market's re-import. For CH → US, HTSUS 9801.00.10 is never assumed; evidence its conditions or charge the duty estimate.
5. Switch the routes on, then `setDigitisationApollonLive("<market>", true, confirm: "LIVE <market>")`.
6. USB sticks and CD copies stay unavailable across borders in this release.

## 5. Rollback (stops new orders; paid labels and refunds keep working)

Use the narrowest switch. None needs a deploy, and all are audited.

| Scope | Action | Effect |
|---|---|---|
| One market, live sales | `setDigitisationApollonLive(market, false)` | The market closes to the public at once. A live payment that still arrives is refunded in full on Apollon's account. |
| One route | `setDigitisationRouteEnabled(market, direction, false)` | No new checkout on that route. Paid orders still get their quoted label, and lab return labels still work. |
| Whole Apollon pilot | `setDigitisationChPilot(false)` | No pilot checkout and no new pilot payment session. Pilot sessions expire within 30 minutes. A late payment is refunded in full on Apollon's account. |
| Code | Re-deploy the previous images (api, web, worker on the prior SHA) | **Only while no drop-off order is paid, labelled, on hold or awaiting a return label or refund.** The previous code has no drop-off label job, no Apollon webhook and no per-mode refunds, so it would strand those orders. Before the first paid drop-off order, code rollback is safe: migrations 066/067 are additive and the previous code ignores them. After it, roll back with the switches above, then fix forward. |

What rollback must **not** do while paid or refundable orders exist:

- **Keep these credentials installed:** the EasyPost key of each order's mode, Apollon's Stripe key for each mode orders were sold in, and the webhook secrets. Labels are bought, and refunds made, with the order's own mode. Without the right key a refund is refused, not attempted in another mode.
- **Leave the lab enabled** (Admin → Labs) until every paid parcel has arrived. Label purchases for paid orders still run while routes and the pilot are off.
- **Do not remove a market** from `digitisation.chPilot.markets` just to stop sales. Removing it hands new orders back to the LLC. Withdraw the live activation instead.

Check after any rollback:
- Admin → Orders has no PAID drop-off order without a label after 10 minutes, and every ON_HOLD order has a ticket;
- pending refunds are completed (or refused with a reason) on the order's own seller and mode.
