/**
 * Verifies the failed-renewal email path against the REAL Stripe API in TEST mode.
 *
 *   npm run verify:payment-failed            (from functions/)
 *
 * With a Stripe test clock it creates a monthly subscription paid by
 * pm_card_visa, switches the card to pm_card_chargeCustomerFail and advances
 * the clock past the period end, so the renewal fails exactly like a real
 * declined card. It then re-reads the failed invoice the way the webhook does
 * (pinned API version) and checks:
 *   1. the invoice → subscription link (invoice.parent.subscription_details),
 *   2. the fields the emails rely on: attempt_count, amount_due, currency,
 *      customer_email, customer_name, hosted_invoice_url, next_payment_attempt,
 *   3. the subscription is past_due,
 *   4. both emails build without "Invalid Date", "NaN" or "undefined".
 * Deleting the test clock at the end deletes its customer and subscription.
 *
 * Uses SOIZENFIER_STRIPE_TEST_SECRET_KEY from functions/.env.local and refuses
 * to run with anything other than an sk_test_ key. Nothing is emailed.
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import Stripe from "stripe";
import { invoiceSubscriptionId } from "../src/stripeShapes";
import { STRIPE_API_VERSION } from "../src/utils";
import {
  buildAdminFailureEmail,
  buildCustomerFailureEmail,
  paymentFailureDetails,
  paymentFailureRecord,
  shouldEmailCustomer,
} from "../src/paymentFailed";

type Outcome = "PASS" | "FAIL" | "SKIP";
const results: { outcome: Outcome; message: string }[] = [];
const report = (outcome: Outcome, message: string) => {
  results.push({ outcome, message });
  console.log(`${outcome.padEnd(4)}  ${message}`);
};

function loadTestKey(): string {
  const fromEnv = process.env.SOIZENFIER_STRIPE_TEST_SECRET_KEY;
  if (fromEnv) return fromEnv;
  const envFile = readFileSync(resolve(__dirname, "../.env.local"), "utf8");
  const match = /^SOIZENFIER_STRIPE_TEST_SECRET_KEY=(.+)$/m.exec(envFile);
  return match?.[1].trim().replace(/^["']|["']$/g, "") ?? "";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function advance(stripe: Stripe, clockId: string, to: number) {
  await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: to });
  for (let i = 0; i < 60; i++) {
    const clock = await stripe.testHelpers.testClocks.retrieve(clockId);
    if (clock.status === "ready") return;
    if (clock.status === "internal_failure") throw new Error("test clock internal failure");
    await sleep(2000);
  }
  throw new Error("test clock did not finish advancing");
}

async function main() {
  const key = loadTestKey();
  if (!key.startsWith("sk_test_")) {
    console.error("Refusing to run: SOIZENFIER_STRIPE_TEST_SECRET_KEY must be a Stripe TEST key (sk_test_…).");
    process.exit(2);
  }
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });

  const start = Math.floor(Date.now() / 1000);
  const clock = await stripe.testHelpers.testClocks.create({
    frozen_time: start,
    name: "verify-payment-failed",
  });
  // Subscriptions need an existing product; it is archived at the end.
  const product = await stripe.products.create({
    name: "verify-payment-failed",
    metadata: { createdBy: "verify-payment-failed" },
  });
  try {
    const customer = await stripe.customers.create({
      email: "verify-payment-failed@example.com",
      name: "Verify Payment Failed",
      test_clock: clock.id,
      payment_method: "pm_card_visa",
      invoice_settings: { default_payment_method: "pm_card_visa" },
      metadata: { createdBy: "verify-payment-failed" },
    });
    const sub = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{
        price_data: {
          currency: "cad",
          product: product.id,
          unit_amount: 4950,
          recurring: { interval: "month" },
        },
      }],
      // Same metadata as createCheckoutSession.
      metadata: { firebaseUserId: "verify-script", planName: "Essential Care", locale: "fr" },
    });
    if (sub.status === "active") report("PASS", `subscription ${sub.id} active after the first payment`);
    else report("FAIL", `subscription ${sub.id} is ${sub.status} after the first payment`);

    // Switch to a card that attaches fine but declines every charge.
    const failing = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: customer.id });
    await stripe.customers.update(customer.id, { invoice_settings: { default_payment_method: failing.id } });

    const periodEnd = sub.items.data[0].current_period_end;
    await advance(stripe, clock.id, periodEnd + 2 * 3600);

    const invoices = await stripe.invoices.list({ subscription: sub.id, limit: 5 });
    const failed = invoices.data.find((i) => i.billing_reason === "subscription_cycle");
    if (!failed?.id) {
      throw new Error("no renewal invoice after advancing the clock");
    }
    // Re-read exactly as the webhook does.
    const invoice = await stripe.invoices.retrieve(failed.id);
    const subId = invoiceSubscriptionId(invoice);
    report(subId === sub.id ? "PASS" : "FAIL", `invoice ${invoice.id} → subscription ${subId}`);
    report(invoice.status === "open" && (invoice.attempt_count ?? 0) >= 1 ? "PASS" : "FAIL",
      `invoice status=${invoice.status}, attempt_count=${invoice.attempt_count}`);

    const refreshed = await stripe.subscriptions.retrieve(sub.id);
    report(refreshed.status === "past_due" ? "PASS" : "FAIL", `subscription status after the failure: ${refreshed.status}`);

    const f = paymentFailureDetails(invoice, refreshed);
    report(f.amountCents === 4950 && f.currency === "CAD" ? "PASS" : "FAIL", `amount ${f.amountCents} ${f.currency}`);
    report(f.customerEmail === "verify-payment-failed@example.com" ? "PASS" : "FAIL", `customer_email ${f.customerEmail}`);
    report(f.customerName === "Verify Payment Failed" ? "PASS" : "FAIL", `customer_name ${f.customerName}`);
    report(f.payUrl?.startsWith("https://invoice.stripe.com/") ? "PASS" : "FAIL", `hosted_invoice_url ${f.payUrl}`);
    report(f.locale === "fr" ? "PASS" : "FAIL", `locale from subscription metadata: ${f.locale}`);
    if (f.nextAttempt === null) {
      report("SKIP", "next_payment_attempt is null: retries are off in this account's TEST-mode settings " +
        "(Billing → Revenue recovery → Retries), so the 'last attempt' wording is used");
    } else {
      const hours = ((f.nextAttempt - (periodEnd)) / 3600).toFixed(1);
      report("PASS", `next_payment_attempt ${new Date(f.nextAttempt * 1000).toISOString()} (${hours} h after the period end)`);
    }

    // What /admin shows, from the invoice (webhook) and from the subscription
    // list with its latest invoice expanded (the sync button's backfill path).
    const record = paymentFailureRecord(invoice);
    report(record?.attempt === invoice.attempt_count && record?.nextAttempt === invoice.next_payment_attempt ? "PASS" : "FAIL",
      `admin retry record from the invoice: ${JSON.stringify(record)}`);
    const listed = await stripe.subscriptions.list({
      customer: customer.id, limit: 10, expand: ["data.items.data.price", "data.latest_invoice"],
    });
    const latest = listed.data.find((s) => s.id === sub.id)?.latest_invoice;
    const fromList = latest && typeof latest !== "string" ? paymentFailureRecord(latest) : undefined;
    report(fromList?.invoiceId === invoice.id ? "PASS" : "FAIL",
      `sync path: expanded latest_invoice gives the same record (${typeof latest === "string" ? "not expanded" : fromList?.invoiceId})`);

    const customerMail = buildCustomerFailureEmail(f);
    const adminMail = buildAdminFailureEmail(f);
    const broken = /Invalid Date|NaN|undefined|null/;
    const all = customerMail.subject + customerMail.html + adminMail.subject + adminMail.html;
    report(!broken.test(all) ? "PASS" : "FAIL", `emails build cleanly (customer emailed: ${shouldEmailCustomer(f)})`);
    report(customerMail.html.includes(f.payUrl ?? "§") ? "PASS" : "FAIL", "customer email links to the hosted invoice");
  } finally {
    await stripe.testHelpers.testClocks.del(clock.id);
    await stripe.products.update(product.id, { active: false });
    console.log(`(test clock ${clock.id} deleted with its customer and subscription; product ${product.id} archived)`);
  }

  const failedCount = results.filter((r) => r.outcome === "FAIL").length;
  console.log(`\n${results.length - failedCount} ok, ${failedCount} failed`);
  process.exit(failedCount ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
