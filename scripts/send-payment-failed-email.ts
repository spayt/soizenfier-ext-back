/**
 * Sends (by hand) the customer email for a failed subscription payment —
 * the same email the webhook sends — for a failure that happened before the
 * webhook handled it, or when an email must be resent.
 *
 *   SK=<live key> npx tsx scripts/send-payment-failed-email.ts <invoice id> --preview <file.html>
 *   SK=<live key> npx tsx scripts/send-payment-failed-email.ts <invoice id> --send
 *
 * --preview writes the email HTML to a file and prints the recipient and the
 * subject; nothing is sent. --send sends it with SendGrid (key from the SG
 * environment variable, else functions/.env.local), with a blind copy to
 * admin@soizenfier.com.
 * The Stripe key comes from the SK environment variable and is never printed.
 */
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import Stripe from "stripe";
import sgMail from "@sendgrid/mail";
import { invoiceSubscriptionId } from "../src/stripeShapes";
import { STRIPE_API_VERSION } from "../src/utils";
import { buildCustomerFailureEmail, paymentFailureDetails } from "../src/paymentFailed";

function sendGridKey(): string {
  // SG: the production key (Secret Manager); otherwise functions/.env.local.
  if (process.env.SG) return process.env.SG;
  const envFile = readFileSync(resolve(__dirname, "../.env.local"), "utf8");
  const match = /^SOIZENFIER_SENDGRID_API_KEY=(.+)$/m.exec(envFile);
  return match?.[1].trim().replace(/^["']|["']$/g, "") ?? "";
}

async function main() {
  const [invoiceId, mode, previewPath] = process.argv.slice(2);
  if (!invoiceId?.startsWith("in_") || (mode !== "--send" && !(mode === "--preview" && previewPath))) {
    console.error("Usage: send-payment-failed-email.ts <invoice id> (--preview <file.html> | --send)");
    process.exit(2);
  }
  const key = process.env.SK ?? "";
  if (!/^(sk|rk)_(live|test)_/.test(key)) {
    console.error("Set SK to a Stripe secret key.");
    process.exit(2);
  }
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });

  const invoice = await stripe.invoices.retrieve(invoiceId);
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) throw new Error(`${invoiceId} is not a subscription invoice`);
  if (invoice.status !== "open") throw new Error(`${invoiceId} is ${invoice.status}, not open: nothing to ask the customer`);
  const subscription = await stripe.subscriptions.retrieve(subId);
  const failure = paymentFailureDetails(invoice, subscription);
  if (!failure.customerEmail) throw new Error(`${invoiceId} has no customer email`);
  const mail = buildCustomerFailureEmail(failure);

  console.log(`mode:        ${invoice.livemode ? "LIVE" : "test"}`);
  console.log(`to:          ${failure.customerName || "(no name)"} <${failure.customerEmail}>`);
  console.log(`subject:     ${mail.subject}`);
  console.log(`plan:        ${failure.planName}, ${failure.amountCents / 100} ${failure.currency}, attempt ${failure.attempt}`);
  console.log(`next retry:  ${failure.nextAttempt ? new Date(failure.nextAttempt * 1000).toISOString() : "none"}`);
  console.log(`language:    ${failure.locale}`);
  console.log(`pay link:    ${failure.payUrl ? "yes" : "no"}`);

  if (mode === "--preview") {
    writeFileSync(previewPath, mail.html);
    console.log(`preview:     ${previewPath} (nothing sent)`);
    return;
  }

  const sgKey = sendGridKey();
  if (!sgKey) throw new Error("SOIZENFIER_SENDGRID_API_KEY missing from functions/.env.local");
  sgMail.setApiKey(sgKey);
  const admin = { email: "admin@soizenfier.com", name: "SoiZenFier Technologies Inc." };
  const [response] = await sgMail.send({
    to: { email: failure.customerEmail, name: failure.customerName || "" },
    bcc: admin,
    from: { email: "noreply@soizenfier.com", name: "SoiZenFier Technologies Inc." },
    replyTo: admin,
    subject: mail.subject,
    html: mail.html,
  });
  console.log(`sent:        SendGrid status ${response.statusCode}`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
