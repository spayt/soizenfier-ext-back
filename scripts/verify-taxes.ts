/**
 * Verifies the taxes on care plans against the REAL Stripe API in TEST mode.
 *
 *   npm run verify:taxes            (from functions/)
 *
 * 1. Stripe Tax is active, with a head office and Canadian registrations
 *    (without a head office Stripe refuses every Checkout with automatic_tax).
 * 2. A Checkout Session built with createCheckoutSession's subscription
 *    parameters (automatic_tax, required billing address, customer_update,
 *    tax-exclusive price) is accepted. It is expired right away.
 * 3. A real monthly subscription (pm_card_visa, Essential Care amount,
 *    tax-exclusive price, automatic_tax) per customer address: the first
 *    invoice adds the expected tax — Québec GST + QST, Ontario HST, Alberta
 *    GST only, none outside Canada — and the subscription keeps
 *    automatic_tax for the renewals.
 * Customers, subscriptions and the product are cleaned up at the end.
 *
 * Uses SOIZENFIER_STRIPE_TEST_SECRET_KEY from functions/.env.local and refuses
 * to run with anything other than an sk_test_ key.
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import Stripe from "stripe";
import { appMonthlyPlans } from "../src/plans";
import { STRIPE_API_VERSION } from "../src/utils";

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

const plan = appMonthlyPlans.find((p) => p.id === "essential")!;

// Expected tax on the plan amount, per address (rates in force in 2026).
const cases: { label: string; address: Stripe.AddressParam; rates: number[] }[] = [
  { label: "Québec (GST 5% + QST 9.975%)", address: { line1: "419 rue Lessard", city: "Drummondville", state: "QC", postal_code: "J2A 2C8", country: "CA" }, rates: [0.05, 0.09975] },
  { label: "Ontario (HST 13%)", address: { line1: "100 Queen St W", city: "Toronto", state: "ON", postal_code: "M5H 2N2", country: "CA" }, rates: [0.13] },
  { label: "Alberta (GST 5%)", address: { line1: "800 Macleod Trail SE", city: "Calgary", state: "AB", postal_code: "T2G 2M3", country: "CA" }, rates: [0.05] },
  { label: "France (not registered: no tax)", address: { line1: "1 rue de Rivoli", city: "Paris", postal_code: "75001", country: "FR" }, rates: [] },
];

async function main() {
  const key = loadTestKey();
  if (!key.startsWith("sk_test_")) {
    console.error("Refusing to run: SOIZENFIER_STRIPE_TEST_SECRET_KEY must be a Stripe TEST key (sk_test_…).");
    process.exit(2);
  }
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });

  // 1. Account settings
  const settings = await stripe.tax.settings.retrieve();
  report(settings.status === "active" && settings.head_office ? "PASS" : "FAIL",
    `Stripe Tax ${settings.status}, head office ${settings.head_office?.address?.city ?? "MISSING"} ${settings.head_office?.address?.state ?? ""}`);
  const registrations = (await stripe.tax.registrations.list({ status: "active", limit: 50 })).data
    .filter((r) => r.country === "CA")
    .map((r) => r.country_options.ca?.type === "province_standard" ? `CA-${r.country_options.ca.province_standard?.province}` : `CA (${r.country_options.ca?.type})`);
  report(registrations.length ? "PASS" : "FAIL", `active Canadian registrations: ${registrations.join(", ") || "none"}`);

  const product = await stripe.products.create({ name: "verify-taxes", metadata: { createdBy: "verify-taxes" } });
  const customers: string[] = [];
  try {
    const price = await stripe.prices.create({
      product: product.id,
      unit_amount: plan.amountCents,
      currency: plan.currency,
      recurring: { interval: "month" },
      tax_behavior: plan.taxBehavior,
    });

    // 2. Checkout accepts the exact subscription parameters of createCheckoutSession.
    const checkoutCustomer = await stripe.customers.create({ email: "verify-taxes@example.com", metadata: { createdBy: "verify-taxes" } });
    customers.push(checkoutCustomer.id);
    const session = await stripe.checkout.sessions.create({
      customer: checkoutCustomer.id,
      allowed_payment_method_types: ["card"],
      line_items: [{ price: price.id, quantity: 1 }],
      mode: "subscription",
      automatic_tax: { enabled: true },
      billing_address_collection: "required",
      customer_update: { address: "auto", name: "auto" },
      subscription_data: { metadata: { firebaseUserId: "verify-taxes", planName: plan.title, app: "soizenfier-web", locale: "fr" } },
      success_url: "https://soizenfier.com/verify-taxes/success",
      cancel_url: "https://soizenfier.com/verify-taxes/cancel",
      locale: "fr",
    });
    report(session.automatic_tax?.enabled ? "PASS" : "FAIL",
      `Checkout accepts the subscription parameters (automatic_tax ${session.automatic_tax?.enabled}, subtotal ${session.amount_subtotal})`);
    await stripe.checkout.sessions.expire(session.id);

    // 3. Real tax per address on the first invoice.
    for (const c of cases) {
      const customer = await stripe.customers.create({
        email: "verify-taxes@example.com",
        address: c.address,
        payment_method: "pm_card_visa",
        invoice_settings: { default_payment_method: "pm_card_visa" },
        metadata: { createdBy: "verify-taxes" },
      });
      customers.push(customer.id);
      const sub = await stripe.subscriptions.create({
        customer: customer.id,
        items: [{ price: price.id }],
        automatic_tax: { enabled: true },
        expand: ["latest_invoice"],
      });
      const invoice = sub.latest_invoice as Stripe.Invoice;
      const tax = (invoice.total_taxes ?? []).reduce((sum, t) => sum + t.amount, 0);
      const expected = c.rates.reduce((sum, r) => sum + Math.round(plan.amountCents * r), 0);
      // Stripe rounds each tax line; allow one cent per line.
      const ok = Math.abs(tax - expected) <= c.rates.length && invoice.subtotal === plan.amountCents &&
        invoice.total === plan.amountCents + tax && invoice.status === "paid";
      report(ok ? "PASS" : "FAIL",
        `${c.label}: subtotal ${invoice.subtotal}, tax ${tax} (expected ≈ ${expected}), total ${invoice.total}, ${invoice.status}`);
      report(sub.automatic_tax?.enabled ? "PASS" : "FAIL", `${c.label}: renewals keep automatic_tax`);
      await stripe.subscriptions.cancel(sub.id);
    }
  } finally {
    for (const id of customers) await stripe.customers.del(id);
    await stripe.products.update(product.id, { active: false });
    console.log(`(${customers.length} test customers deleted, product ${product.id} archived)`);
  }

  const failed = results.filter((r) => r.outcome === "FAIL").length;
  console.log(`\n${results.length - failed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
