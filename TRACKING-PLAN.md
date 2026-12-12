# ApiCare tracking plan

Owner: ApiCare (apicarebusiness@gmail.com), maintained by Nikhil Pradhan · Property: GA4 `G-V6JJSE8GGH` · Last updated: 12 Dec 2026

This file is the contract between the business questions and the code.
Every event below exists because it answers a question. If an event stops
answering a question someone acts on, remove it.

## 1. Measurement framework

**North star: paid orders.** Goal: 1,000 orders a year. Peak demand is
October to January (Dussehra, Diwali, Christmas, New Year), so monthly
targets are weighted, not 1,000 ÷ 12. *(Year and peak share: to be set.)*

```
Orders = Sessions × Conversion rate

Conversion rate = (product viewers / sessions)        interest
                × (checkout starters / product viewers) intent
                × (forms submitted / checkout starters) checkout form
                × (orders / forms submitted)           payment
```

| Level | KPI | Source of truth | Event(s) |
|---|---|---|---|
| North star | Paid orders (and revenue) | Orders sheet (Razorpay) | `purchase` |
| Driver 1 | Sessions, by channel | GA4 | automatic |
| Driver 2a | Interest rate | GA4 | `view_item` |
| Driver 2b | Intent rate | GA4 | `begin_checkout` |
| Driver 2c | Checkout-form completion | GA4 + Orders sheet | `add_shipping_info` |
| Driver 2d | Payment completion | GA4 + Orders sheet | `add_payment_info`, `purchase`, `payment_window_closed` |

Dimensions to slice by: channel (source / medium), product, jar size,
device, delivery state (Orders sheet only).

Measured baseline, 11 Oct – 7 Nov 2026 (GA4 page views + Orders sheet):
117 users → ≥25 product viewers → 12 reached checkout → 4 submitted the
form → 3 paid. Biggest drop: checkout page → form submitted. Sample is
small and includes internal visits.

## 2. Events

All ecommerce events use GA4's recommended names and an `items` array,
so GA4 builds its purchase-journey reports automatically. Currency is
always `INR`. `item_id` is the honey slug everywhere (e.g. `zitlang-pakyong`).

| Event | Fires when | Key parameters | File |
|---|---|---|---|
| `view_item_list` | /honey loads | `item_list_id`, `items` | `src/pages/honey/index.astro` |
| `view_item` | a product page loads (available products) | `value`, `items` | `src/pages/honey/[slug].astro` |
| `begin_checkout` | /checkout loads | `value`, `items` | `src/pages/checkout.astro` |
| `add_shipping_info` | checkout form passes validation and is sent | `value`, `items`, `shipping_tier` | `src/pages/checkout.astro` |
| `add_payment_info` | Razorpay window opens | `value`, `items`, `payment_type` | `src/pages/checkout.astro` |
| `payment_window_closed` | customer closes Razorpay without paying | `order_ref` | `src/pages/checkout.astro` |
| `purchase` | sent by the order server within 10 minutes of a payment settling (GA4 Measurement Protocol); the browser sends it only while the server switch is off | `transaction_id` = order ref, `value` = server amount, `items` | `order-pipeline/Code.gs` (server); `src/pages/checkout.astro` (browser, while the switch is off) |
| `generate_lead` | contact, newsletter or notify-me form succeeds | `lead_type` | `src/layouts/BaseLayout.astro` |
| `consent_update` | visitor makes a cookie choice | `consent_analytics`, `consent_marketing` | `src/layouts/BaseLayout.astro` (dataLayer only: a GTM trigger that loads Clarity; not sent to GA4) |

Automatic and enhanced-measurement events (`page_view`, `session_start`,
`first_visit`, `user_engagement`, `scroll`, `click`) come from GA4 itself.

Key events in GA4: `purchase` (set). Candidate: `generate_lead`.

### How `purchase` is sent

The switch is one Script Property on the order server, `GA4_API_SECRET`
(see `order-pipeline/README.md`). Each order has exactly one sender. It is
chosen when the order is created, from the switch at that moment, and noted
in the order row, so flipping the switch while someone is paying changes
nothing for that order.

- **Switch on:** the server tells the checkout page it owns the sale
  (`serverPurchase: true`) and notes `WHEN PAID` in the row's "GA4 purchase
  sent" column; the page does not send `purchase` itself. When the payment
  settles the row becomes `QUEUED`. The server's 10-minute run then sends
  `purchase` to GA4 and writes the time in that column. A blocked or closed
  browser can no longer lose an order.
- **Switch off** (property deleted): the browser sends `purchase`, as it
  did before 12 Dec 2026.
- **Link to the visit:** when Google Analytics is running in the buyer's
  browser, the checkout page passes that visit's GA client id and session
  id to the server (`src/lib/ga-ids.js`), so GA4 credits the order to its
  source. Without them the server uses a fresh random id: the order is
  counted and linked to no visit.
- **Never sent:** test orders (the Note contains the word "test", or the
  Razorpay key is a test key) and orders paid before the switch went on.
- **A failed send** is tried again every 10 minutes for 72 hours, which is
  the latest GA4 accepts an event. After that the row says `GAVE UP`.

## 3. Consent (Google Consent Mode v2)

- Defaults run before any tag loads (`BaseLayout.astro`).
- EEA, UK, Switzerland: all four signals `denied` until the visitor accepts.
- Elsewhere: `analytics_storage` granted, advertising signals denied.
- Banner (`src/components/ConsentBanner.astro`): "Accept" and "Only
  necessary" carry equal weight; "Cookie settings" in the footer reopens it.
- Microsoft Clarity loads only after the visitor accepts analytics.
- Choice stored in `localStorage` key `apicare_consent_v1`.
- Mode: **advanced**. GA4 tags load before the visitor chooses. Where
  analytics is denied they send cookieless pings (`gcs=G100` in the hit),
  so no cookie is set but GA4 still receives the page view. Checked live
  on 25 Nov 2026 from Belgium.
- Open decision: switch to **basic** mode (GA4 tags wait for consent).
  Google models the missing users only once a property has at least 1,000
  events a day with analytics denied and 1,000 daily users who accept,
  each for at least 7 days (GA4 help, "Behavioral modeling for consent
  mode"). This site had 117 users in four weeks, so the pings give little
  benefit here, while Google says they still carry IP address and user
  agent. If the mode
  changes, update the analytics line in the privacy policy too.
- **Orders are counted whatever the cookie choice.** The server sends
  `purchase` for every paid order. For a buyer who chose "Only necessary"
  (or whose browser has no GA cookie) the checkout page passes no ids, so
  the sale is counted with a random id and is not linked to their visit.
  Decided by the owner on 12 Dec 2026; the privacy policy says so. The
  server always sends `ad_user_data` and `ad_personalization` as denied.

## 4. Governance rules

1. **No personal data in analytics.** Never send names, emails, phones or
   addresses to GA4 or Clarity. GA4 joins to the Orders sheet on
   `transaction_id` only. The server's `purchase` carries only the order
   ref, amount, honey, jar size and quantity. The GA client id and session
   id are kept in the Orders sheet only until the purchase is sent, then
   blanked (also when the order is abandoned or given up).
2. **The Orders sheet is the source of truth for orders and revenue.**
   GA4 is for behaviour and funnels.
3. **Reconcile weekly**: paid orders in the sheet vs `purchase` in GA4.
   With the server switch on they should match. Every real Paid row should
   show a time in "GA4 purchase sent"; look into any `FAILED`, `GAVE UP` or
   `SKIPPED` (a real order whose Note has the word "test" is skipped too).
   With the switch off, expect GA4 to be lower (ad blockers, closed tabs).
4. **Test orders are marked** in the sheet's Note column with the word
   "test" and excluded. The server does not send them to GA4.
5. **Internal traffic** is filtered with GA4's internal-traffic data filter.
6. New events are added here first, then in code.

## 5. Tag delivery

Google Tag Manager container `GTM-53BPRNMB` has been live since 8 Nov 2026
(`analytics.gtmId` in `src/data/site.js`). Published version 2 holds:

| Tag | Type | Fires on |
|---|---|---|
| Google tag `G-V6JJSE8GGH` | Google tag | Initialization |
| GA4 ecommerce event | GA4 event; name = `{{Event}}`, ecommerce read from the dataLayer | `view_item_list`, `view_item`, `begin_checkout`, `add_shipping_info`, `add_payment_info`, `purchase` |
| GA4 lead | GA4 event `generate_lead`, parameter `lead_type` | `generate_lead` |
| GA4 payment closed | GA4 event `payment_window_closed`, parameter `order_ref` | `payment_window_closed` |
| Clarity | Custom HTML, needs `analytics_storage` consent | `gtm.js`, `consent_update` |

The hard-coded GA4 path in `BaseLayout.astro` stays as a fallback for
when `gtmId` is empty.

While the server switch is on, the checkout page pushes no `purchase` to
the dataLayer, so the "GA4 ecommerce event" tag never sees one. `purchase`
reaches GA4 from the order server instead, not through Tag Manager. The
tag's `purchase` trigger stays in place for when the switch is off.

## 6. Known gaps

- **Missed orders (fix built 12 Dec 2026, not switched on yet).** From
  1 Oct to 10 Dec 2026 the Orders sheet had 9 real paid orders and GA4
  showed 5. `purchase` was sent only by the buyer's browser, so a blocked
  or silent browser lost the order. Fix: the order server sends `purchase`
  (section 2, "How `purchase` is sent"). Switched on: *(date to be added)*.
  Orders missed before the switch are not sent later; the Orders sheet
  stays the record for them.
- What the fix does not cover: visitors whose browsers block Google stay
  invisible as visitors (only their orders are counted); orders counted
  without ids show no source in GA4; and if a send succeeds but writing
  the sheet cell fails, the next run sends again (rare; it would show as a
  doubled order in the weekly check).
- No raw-data warehouse yet. Next: GA4 → BigQuery export.
- To check in GA4 Admin: `lead_type` and `order_ref` registered as
  event-scoped custom dimensions (otherwise they don't show in reports);
  event data retention set to 14 months (the most a standard property allows); the
  internal-traffic data filter set to Active, not Testing (hits already
  carry `tt=internal` from the owner's network).
- `add_payment_info` fires each time the Razorpay window opens, so a
  customer who retries counts more than once. Funnel reports by users are
  unaffected.
