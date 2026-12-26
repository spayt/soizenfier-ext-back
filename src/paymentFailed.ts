import type Stripe from "stripe";
import { escapeHtml } from "./stripePlans";

// Emails sent when a subscription renewal payment fails (invoice.payment_failed).
// Pure functions only: the webhook in index.ts re-reads the invoice and the
// subscription from Stripe, then passes them here.

export type MailLocale = "fr" | "en" | "both";

export type PaymentFailure = {
  invoiceId: string;
  subscriptionId: string;
  /** 1 for the first failed attempt, then 2, 3… for each retry. */
  attempt: number;
  /** Next automatic retry (seconds), or null when Stripe will not retry again. */
  nextAttempt: number | null;
  amountCents: number;
  currency: string;
  customerName: string;
  customerEmail: string;
  planName: string;
  /** Stripe-hosted page where the customer can pay the invoice with another card. */
  payUrl: string | null;
  locale: MailLocale;
  livemode: boolean;
};

const SITE = "https://soizenfier.com";
const TIME_ZONE = "America/Toronto";

export function paymentFailureDetails(
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
): PaymentFailure {
  const locale = subscription.metadata?.locale;
  return {
    invoiceId: invoice.id ?? "",
    subscriptionId: subscription.id,
    attempt: invoice.attempt_count ?? 1,
    nextAttempt: invoice.next_payment_attempt ?? null,
    amountCents: invoice.amount_due ?? 0,
    currency: (invoice.currency ?? "cad").toUpperCase(),
    customerName: (invoice.customer_name ?? "").trim(),
    customerEmail: (invoice.customer_email ?? "").trim(),
    planName: subscription.metadata?.planName || "SoiZenFier",
    payUrl: invoice.hosted_invoice_url ?? null,
    // Subscriptions created before the locale was recorded get both languages.
    locale: locale === "fr" || locale === "en" ? locale : "both",
    livemode: invoice.livemode ?? false,
  };
}

/** What /admin shows about a failed renewal (stored on the subscription). */
export type PaymentFailureRecord = {
  invoiceId: string;
  attempt: number;
  /** Next automatic retry (seconds), or null when there is no retry left. */
  nextAttempt: number | null;
  amount: number;
  currency: string;
  livemode: boolean;
};

/** Retry state of an unpaid, already attempted invoice; undefined otherwise. */
export function paymentFailureRecord(invoice: Stripe.Invoice): PaymentFailureRecord | undefined {
  if (invoice.status !== "open" || !invoice.attempted || !invoice.attempt_count) return undefined;
  return {
    invoiceId: invoice.id ?? "",
    attempt: invoice.attempt_count,
    nextAttempt: invoice.next_payment_attempt ?? null,
    amount: invoice.amount_due ?? 0,
    currency: invoice.currency ?? "cad",
    livemode: invoice.livemode ?? false,
  };
}

/**
 * The customer hears about the first failure and about the last one (no
 * retry left). Retries in between only notify the admin, to avoid one email
 * every few days.
 */
export function shouldEmailCustomer(f: PaymentFailure): boolean {
  return Boolean(f.customerEmail) && (f.attempt <= 1 || f.nextAttempt === null);
}

const money = (f: PaymentFailure, lang: "fr" | "en") =>
  new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA", { style: "currency", currency: f.currency })
    .format(f.amountCents / 100);

const day = (seconds: number, lang: "fr" | "en") =>
  new Date(seconds * 1000).toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", {
    timeZone: TIME_ZONE, weekday: "long", year: "numeric", month: "long", day: "numeric",
  });

const button = (href: string, label: string) =>
  `<a href="${escapeHtml(href)}" style="display:inline-block;background:#0f172a;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:10px;">${escapeHtml(label)}</a>`;

function customerBlock(f: PaymentFailure, lang: "fr" | "en") {
  const fr = lang === "fr";
  const name = f.customerName ? `${fr ? "Bonjour" : "Hello"} ${escapeHtml(f.customerName)},` : fr ? "Bonjour," : "Hello,";
  const what = fr
    ? `Le paiement de <strong>${money(f, lang)}</strong> pour votre abonnement <strong>${escapeHtml(f.planName)}</strong> n'a pas pu être prélevé sur votre carte.`
    : `We couldn't charge your card <strong>${money(f, lang)}</strong> for your <strong>${escapeHtml(f.planName)}</strong> subscription.`;
  const next = f.nextAttempt !== null
    ? (fr
        ? `Nous réessaierons automatiquement le <strong>${day(f.nextAttempt, lang)}</strong>. Si votre carte est approvisionnée d'ici là, vous n'avez rien à faire.`
        : `We'll try again automatically on <strong>${day(f.nextAttempt, lang)}</strong>. If your card has funds by then, there's nothing to do.`)
    : (fr
        ? "C'était la dernière tentative automatique. Pour garder votre abonnement actif, réglez la facture avec une autre carte."
        : "This was the last automatic attempt. To keep your subscription active, pay the invoice with another card.");
  const pay = f.payUrl ? button(f.payUrl, fr ? "Régler la facture" : "Pay the invoice") : "";
  const card = fr
    ? `Pour changer la carte utilisée chaque mois : <a href="${SITE}/fr/profile" style="color:#0f172a;">votre profil SoiZenFier</a>, puis « Gérer l'abonnement et le paiement ».`
    : `To change the card used every month: <a href="${SITE}/en/profile" style="color:#0f172a;">your SoiZenFier profile</a>, then "Manage Subscription & Payment".`;
  const help = fr ? "Une question ? Répondez simplement à ce courriel." : "Questions? Just reply to this email.";

  return `
          <td style="padding:28px 36px;font-size:15px;line-height:1.6;color:#334155;" lang="${lang}">
            <p style="margin:0 0 14px;">${name}</p>
            <p style="margin:0 0 14px;">${what}</p>
            <p style="margin:0 0 22px;">${next}</p>
            ${pay ? `<p style="margin:0 0 22px;">${pay}</p>` : ""}
            <p style="margin:0 0 8px;font-size:13px;color:#64748b;">${card}</p>
            <p style="margin:0;font-size:13px;color:#64748b;">${help}</p>
          </td>`;
}

function layout(title: string, rows: string[], lang: string) {
  return `<!DOCTYPE html>
<html lang="${lang}">
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:40px 16px;">
    <tr><td align="center">
      <table width="540" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
        <tr>
          <td style="background:#0f172a;padding:22px 36px;">
            <p style="margin:0;font-size:16px;font-weight:800;color:#ffffff;">SoiZenFier Technologies</p>
            <p style="margin:4px 0 0;font-size:13px;color:#cbd5e1;">${escapeHtml(title)}</p>
          </td>
        </tr>
        ${rows.map((r) => `<tr>${r}</tr>`).join('\n        <tr><td style="border-top:1px solid #e2e8f0;"></td></tr>\n        ')}
        <tr>
          <td style="background:#f8fafc;padding:14px 36px;border-top:1px solid #e2e8f0;">
            <p style="margin:0;font-size:12px;color:#64748b;">© ${new Date().getFullYear()} SoiZenFier Technologies Inc.</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export function buildCustomerFailureEmail(f: PaymentFailure): { subject: string; html: string } {
  const subjects = {
    fr: "Votre paiement SoiZenFier n'a pas abouti",
    en: "Your SoiZenFier payment didn't go through",
  };
  if (f.locale === "both") {
    return {
      subject: `${subjects.fr} / ${subjects.en}`,
      html: layout("Paiement non abouti · Payment failed", [customerBlock(f, "fr"), customerBlock(f, "en")], "fr"),
    };
  }
  const lang = f.locale;
  return {
    subject: subjects[lang],
    html: layout(lang === "fr" ? "Paiement non abouti" : "Payment failed", [customerBlock(f, lang)], lang),
  };
}

export function buildAdminFailureEmail(f: PaymentFailure): { subject: string; html: string } {
  const who = f.customerName || f.customerEmail || "Customer";
  const dashboard = `https://dashboard.stripe.com/${f.livemode ? "" : "test/"}invoices/${encodeURIComponent(f.invoiceId)}`;
  const next = f.nextAttempt !== null
    ? `Next automatic retry: ${day(f.nextAttempt, "en")}`
    : "No retry left: this was the final attempt.";
  const customerMailed = shouldEmailCustomer(f)
    ? `The customer was emailed (${f.locale === "both" ? "French and English" : f.locale === "fr" ? "French" : "English"}).`
    : f.customerEmail
      ? "The customer was not emailed for this retry (only the first and the last failures are sent)."
      : "No customer email on the invoice: the customer was not emailed.";
  const row = (label: string, value: string) =>
    `<p style="margin:0 0 10px;"><span style="color:#64748b;">${label}:</span> ${value}</p>`;
  const body = `
          <td style="padding:28px 36px;font-size:14px;line-height:1.6;color:#334155;">
            ${row("Customer", `${escapeHtml(who)}${f.customerEmail ? ` &lt;${escapeHtml(f.customerEmail)}&gt;` : ""}`)}
            ${row("Plan", escapeHtml(f.planName))}
            ${row("Amount", money(f, "en"))}
            ${row("Attempt", String(f.attempt))}
            <p style="margin:0 0 10px;">${escapeHtml(next)}</p>
            <p style="margin:0 0 18px;">${escapeHtml(customerMailed)}</p>
            <p style="margin:0;">${button(dashboard, "Open the invoice in Stripe")}</p>
          </td>`;
  return {
    subject: `Payment failed — ${f.planName} (${who}) — attempt ${f.attempt}`,
    html: layout("Subscription payment failed", [body], "en"),
  };
}
