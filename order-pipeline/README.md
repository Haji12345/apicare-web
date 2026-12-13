# ApiCare order pipeline

How an order on apicare.co.in becomes money in the bank, a row in a Google Sheet,
and a confirmation email to the customer. No server to run or pay for.

```
/checkout ──create──▶ Apps Script ──▶ Razorpay order + Sheet row "Awaiting payment"
Razorpay Checkout (UPI / card / netbanking) — customer pays
/checkout ──verify──▶ Apps Script ──▶ signature checked ──▶ row "Paid"
                                                      └──▶ email: customer + you
Every 10 min: catches payments whose browser closed early; unpaid > 48h → "Abandoned";
              tells Google Analytics about each newly paid order (optional, see below)
```

**What gets recorded per order:** order ref, product, size, quantity, total, name,
email, phone, delivery address, mailing address (or "same"), note, Razorpay ids,
paid time, deliver-by date (paid + 14 days), whether the customer email went out,
and a blank **Dispatched** column for you. Three more columns belong to Google
Analytics (see "Google Analytics" below): **GA client id**, **GA session id**
and **GA4 purchase sent**. Add your own columns (courier, tracking no.) to the
right; the script finds columns by name.

The Sheet lives in your Google Drive. To keep a copy on your computer:
**File → Download → Microsoft Excel (.xlsx)**, any time. Razorpay's dashboard
keeps its own record of every payment too.

---

## One-time setup (about 20 minutes)

### 1. Razorpay
1. Finish KYC at https://dashboard.razorpay.com (company PAN, GSTIN, bank account,
   FSSAI). The site's policy pages for their review are live at `/terms`,
   `/privacy-policy`, `/refund-policy`, `/shipping-policy`, plus `/contact`.
2. Stay in **Test Mode** first. Go to **Account & Settings → API Keys → Generate Test Key**.
   Copy the **Key Id** (`rzp_test_…`) and **Key Secret**. The secret is shown only once.

### 2. Google Sheet + script
1. Create a new Google Sheet, e.g. "ApiCare Orders", while signed in to the Google
   account the confirmation emails should come **from**.
2. **Extensions → Apps Script**. Delete the sample code, paste in all of
   [`Code.gs`](Code.gs), and save.
3. **Project Settings** (gear icon):
   - Time zone: `(GMT+05:30) India Standard Time`
   - **Script Properties → Add**:
     | Property | Value |
     |---|---|
     | `RAZORPAY_KEY_ID` | `rzp_test_…` |
     | `RAZORPAY_KEY_SECRET` | the secret |
     | `NOTIFY_EMAIL` | where new-order alerts go, e.g. `hello@apicare.co.in` |
     | `GA4_API_SECRET` | optional; leave it out for now. See "Google Analytics" below |
4. Back in the editor, choose **`setup`** in the function dropdown and press **Run**.
   Google asks for permission (Sheets, send email, external requests, triggers).
   Accept it: it is your own script. You should get an email titled
   "ApiCare order pipeline connected", and the sheet gets an **Orders** tab.

### 3. Publish the script as a Web App
1. **Deploy → New deployment → ⚙ → Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone**
2. Copy the Web App URL (`https://script.google.com/macros/s/…/exec`).
3. Paste it into `src/data/site.js`:
   ```js
   export const shop = {
     checkoutEndpoint: 'https://script.google.com/macros/s/…/exec',
   ```
   Commit and push; GitHub Pages redeploys. The checkout button changes from
   "Place order on WhatsApp" to "Pay ₹…".

> **Changing Code.gs later?** Paste the new code, then **Deploy → Manage
> deployments → ✏ → Version: New version → Deploy**. Editing the old version
> keeps the same URL; creating a brand-new deployment gives a new URL.

### 4. Test, then go live
1. On the site, order one jar. In Razorpay's test checkout use UPI ID
   `success@razorpay`, or a test card from
   https://razorpay.com/docs/payments/payments/test-card-details/.
2. Check: the row turns **Paid**, the customer email arrives, and you get the alert.
3. Close the payment window halfway through once. The row should stay
   "Awaiting payment", and pressing Pay again should reuse the same row.
4. Going live: generate **Live** keys in Razorpay, replace the two `RAZORPAY_*`
   Script Properties, and run `setup` once more. No redeploy needed. Place one real
   ₹650 order, confirm it settles to the bank (T+2), then refund it from the
   Razorpay dashboard.

---

## Changing prices, products or delivery time

Prices are enforced **in the script**, so a visitor cannot edit the price in
their browser. If you change any of these, change both places:

| What | Website | Script (`Code.gs`) |
|---|---|---|
| Prices, sizes, available products | `src/data/honey.js` | `CATALOGUE` |
| Shipping charge, delivery days, max quantity | `shop` in `src/data/site.js` | `CONFIG` |
| Google Analytics measurement id | `analytics.ga4Id` in `src/data/site.js` | `CONFIG.GA4_MEASUREMENT_ID` |

Then run `node order-pipeline/test.mjs`. It fails if the two disagree. Paste the
new `Code.gs` and publish a new version (see above).

## Google Analytics: the script sends each sale

Why: the website used to tell Google Analytics about a sale from the buyer's
browser. A browser that blocks Google, or a tab closed too early, lost the sale
(1 Oct to 10 Dec 2026: 9 real orders in the sheet, 5 in Google Analytics). The
script now sends it instead. It sends only the order ref, amount, honey, jar
size and quantity. Never a name, email, phone or address.

**The switch is one Script Property, `GA4_API_SECRET`.** Set → the script sends
each sale and the website stops sending it. Not set → nothing changes: the
website sends it, as before.

### Switching it on (once)
1. Paste this version of `Code.gs` and publish a new version (see the box in
   step 3 above: **Manage deployments → ✏ → New version**).
2. Choose **`setup`** and press **Run** once. Three columns appear at the right
   of the Orders tab: **GA client id**, **GA session id**, **GA4 purchase sent**.
   Old rows keep blank cells and are never sent. Then open **Triggers** (clock
   icon) and check there is exactly one `reconcilePending` trigger: two would
   send each sale twice.
3. Choose **`ga4Validate`** and press **Run**, then open **Execution log**. It
   sends one made-up sale to Google's checking address and writes nothing to
   the sheet. Expected log: `{"validationMessages": []}`. Anything else in that
   list is a format problem to fix before going on. This works before the
   secret exists, because Google does not check the secret here.
4. Create the secret: **Google Analytics → Admin → Data streams → the web
   stream → Measurement Protocol API secrets → Create**. Copy the value.
5. **Project Settings → Script Properties → Add**: `GA4_API_SECRET` = that value.
   Keep it only there: never in a file, an email or a chat.
6. Place one real order with the Note "tracking check" and watch the row.
   (Do not write the word "test" in the Note: test orders are skipped.)

### Reading the "GA4 purchase sent" column
| Cell | Meaning |
|---|---|
| blank | Not the script's to send: ordered while the switch was off (the website sends it), or from before this change |
| `WHEN PAID` | Ordered, not paid yet. The script sends the sale once it is paid |
| `QUEUED` | Paid. It is sent on the next 10-minute run |
| a time, e.g. `2026-12-14 16:20` | Sent to Google Analytics at that time |
| `FAILED: …` | Google could not be reached. It is tried again every 10 minutes |
| `GAVE UP: …` | Still failing after 72 hours, the latest Google accepts a sale |
| `SKIPPED: test` | A test order (Note contains "test", or a Razorpay test key) |

The two id columns hold the buyer's Google Analytics ids only between the order
and the send, so Google can credit the sale to the visit it came from. They are
blanked once the sale is sent, skipped, given up or abandoned. Who sends a sale
(the script or the website) is fixed when the order is created and noted in the
row, so flipping the switch while someone is paying never counts a sale twice.
A buyer who chose
"Only necessary" on the cookie banner sends no ids: the sale is still counted,
and is linked to no visit.

Google answers "ok" even when the secret is wrong, so a time in the column means
"sent", not "accepted". The real proof is the order showing up in Google
Analytics (Realtime within about 30 minutes; Monetization → Transactions within
48 hours).

### Switching it off (rollback)
Delete the `GA4_API_SECRET` property. No redeploy is needed. The script stops
sending at once, and the website sends the sale from the browser again for
every new order. Rows already marked `WHEN PAID`, `QUEUED` or `FAILED` are
still the script's: they are sent if the property comes back within 72 hours of
the payment. After 72 hours they are marked `GAVE UP` and their ids are blanked.

## WhatsApp messages

Confirmations go by email. Automated WhatsApp messages need the WhatsApp
Business Platform: a Meta-verified business, an approved message template, and
a small per-message fee. It can be added to `settle_()` later. Meanwhile the
owner alert email includes the customer's phone number for a manual WhatsApp.

## Limits worth knowing

- Gmail accounts can send ~100 emails/day from Apps Script (Google Workspace:
  1,500). Each order uses two.
- One product per order. A customer wanting both villages places two orders.
- Gift / bulk / international orders: route through `/contact`.
