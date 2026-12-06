import assert from "node:assert/strict";
import test from "node:test";

import Stripe from "stripe";
import { getStripe, getStripeMode, openBillingPortal, stripeConfigured } from "./stripe.ts";

test("portal session creation limits provider wait and returns only the redirect URL", async (t) => {
  const stripe = new Stripe("sk_test_example");
  const create = t.mock.method(stripe.billingPortal.sessions, "create", async () => ({
    id: "bps_example", url: "https://billing.stripe.com/p/session/example",
  }));
  const result = await openBillingPortal(stripe, "cus_example", "https://example.org");
  assert.deepEqual(create.mock.calls[0]!.arguments, [{
    customer: "cus_example",
    return_url: "https://example.org/user-dashboard/settings/manage-subscriptions",
  }, { timeout: 8000, maxNetworkRetries: 0 }]);
  assert.deepEqual(result, { url: "https://billing.stripe.com/p/session/example" });
});

test("Stripe accepts standard and restricted server keys in both modes", () => {
  const original = process.env.STRIPE_SECRET_KEY;
  try {
    for (const prefix of ["rk", "sk"]) {
      for (const mode of ["live", "test"]) {
        process.env.STRIPE_SECRET_KEY = `${prefix}_${mode}_example`;
        assert.equal(getStripeMode(), mode === "live" ? "STRIPE_LIVE" : "STRIPE_TEST");
        assert.equal(stripeConfigured(), true);
        assert.ok(getStripe() instanceof Stripe);
      }
    }
    for (const key of ["pk_live_example", "pk_test_example", "whsec_example", "rk_live_", ""]) {
      process.env.STRIPE_SECRET_KEY = key;
      assert.equal(getStripeMode(), "NOT_CONFIGURED");
      assert.equal(stripeConfigured(), false);
      assert.throws(() => getStripe());
    }
  } finally {
    if (original === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = original;
  }
});
