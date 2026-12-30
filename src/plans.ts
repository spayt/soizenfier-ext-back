/**
 * Tax treatment of a plan's price — an accounting decision, required on
 * every plan (no default):
 * - "exclusive": the price is before tax; Stripe Tax adds the tax at checkout
 *   where SoiZenFier is registered (Canada: GST/HST, Québec: QST), so a
 *   customer elsewhere pays the plan price only.
 * A Stripe price cannot change its tax behaviour: changing this creates new
 * prices on the next "Sync plans" (older ones are archived).
 */
export type PlanTaxBehavior = "exclusive";

// Mirror of lib/pricing.ts monthlyPlans — only plans with syncToStripe !== false.
export const appMonthlyPlans: {
  id: string;
  title: string;
  amountCents: number;
  currency: "cad";
  taxBehavior: PlanTaxBehavior;
}[] = [
  { id: "essential",       title: "Essential Care",       amountCents: 4950,  currency: "cad", taxBehavior: "exclusive" },
  { id: "growth",          title: "Growth Plan",          amountCents: 12450, currency: "cad", taxBehavior: "exclusive" },
  { id: "premium",         title: "Premium Plan",         amountCents: 24950, currency: "cad", taxBehavior: "exclusive" },
  { id: "managed-content", title: "Managed Content Plan", amountCents: 39950, currency: "cad", taxBehavior: "exclusive" },
];
