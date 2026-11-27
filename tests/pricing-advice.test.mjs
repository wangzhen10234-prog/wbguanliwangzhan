import test from "node:test";
import assert from "node:assert/strict";
import { calculatePricingAdvice, pricingAmountCny, summarizePricingOrders, verifiedPlatformLoss } from "../app/_lib/pricing-advice.ts";

const settings = {
  currentPrice: { min: 96.25, max: 96.25, currency: "CNY", priceCount: 1, convertedToCny: false },
  financeAvailable: true,
  productCost: 30,
  handling: 5,
  lastMile: 15,
  commissionRate: 20,
  activityDiscountRate: 5,
  targetMarginRate: 20,
  configuredAdRate: 4,
  exchangeRate: 10,
};
const example = {
  signed: 838, abnormal: 162, pending: 0, invalid: 0, returnRate: 16.2, billed: 162,
  platformLoss: { CNY: 162 * 18.86 },
};

test("the 8006 example preserves the observed 16.2% and reserves losses only across signed orders", () => {
  const advice = calculatePricingAdvice({ ...settings, sample: example, advertising: { CNY: 838 * 2 } });
  assert.equal(advice.returnCostPerCase.toFixed(2), "23.86");
  assert.equal(advice.returnPerSigned.toFixed(2), "4.61");
  assert.equal(advice.returnRateAtCurrentPrice.max.toFixed(2), "4.79");
  assert.equal(advice.adRateAtCurrentPrice.max.toFixed(2), "2.08");
  assert.equal(advice.adPerSigned, 2);
  assert.equal(advice.suggestedPrice, 102.94);
  assert.ok(advice.suggestedPrice * 0.55 >= 50 + advice.returnPerSigned + 2);
});

test("proven zero ad spend is different from missing spend, and missing return data is never priced as zero", () => {
  const noAds = calculatePricingAdvice({ ...settings, sample: example, advertising: {} });
  const unknownAds = calculatePricingAdvice({ ...settings, sample: example, advertising: null });
  assert.equal(noAds.adPerSigned, 0);
  assert.equal(noAds.usingConfiguredAds, false);
  assert.equal(unknownAds.usingConfiguredAds, true);
  assert.ok(unknownAds.suggestedPrice > noAds.suggestedPrice);
  assert.equal(calculatePricingAdvice({ ...settings, sample: { ...example, billed: 0 }, advertising: {} }).suggestedPrice, null);
  assert.equal(calculatePricingAdvice({ ...settings, sample: example, advertising: {}, financeAvailable: false }).suggestedPrice, null);
  assert.equal(calculatePricingAdvice({ ...settings, sample: example, advertising: {}, targetMarginRate: 80 }).suggestedPrice, null);
  assert.equal(calculatePricingAdvice({ ...settings, sample: { ...example, signed: 0 }, advertising: {} }).suggestedPrice, null);
});

test("only named currencies are converted and variant prices show a range", () => {
  assert.equal(pricingAmountCny({ CNY: 10, RUB: 20 }, 10), 12);
  assert.equal(pricingAmountCny({ RUB: 20 }, 0), null);
  assert.equal(pricingAmountCny({ USD: 20 }, 10), null);
  const advice = calculatePricingAdvice({ ...settings, currentPrice: { ...settings.currentPrice, min: 90, max: 110 }, sample: example, advertising: {} });
  assert.ok(advice.returnRateAtCurrentPrice.min < advice.returnRateAtCurrentPrice.max);
  assert.equal(advice.returnRateAtCurrentPrice.max.toFixed(2), "5.13");
});

test("signed platform netting respects compensation and leaves unpaired sale/refund amounts unpriced", () => {
  const billed = { currency: "CNY", net: -18.86, salesPayout: 70, refundPayout: 70, charges: 20 };
  assert.deepEqual(verifiedPlatformLoss(billed), { CNY: 18.86 });
  assert.deepEqual(verifiedPlatformLoss({ ...billed, net: 3, salesPayout: 0, refundPayout: 0 }), { CNY: -3 });
  assert.equal(verifiedPlatformLoss({ ...billed, salesPayout: 0 }), null);
  assert.equal(verifiedPlatformLoss({ ...billed, refundPayout: 0 }), null);
  assert.equal(verifiedPlatformLoss({ ...billed, currency: "" }), null);
});

test("product samples exclude new-stage cancels and pending orders and retain incomplete billing coverage", () => {
  const order = { nmId: 1, outcome: "success", supplierStatus: "complete", wbStatus: "sold", platformLoss: null };
  const abnormal = { ...order, outcome: "abnormal", wbStatus: "canceled_by_client" };
  const samples = summarizePricingOrders([
    order,
    { ...order, nmId: 2 },
    { ...abnormal, platformLoss: { CNY: 20 } },
    abnormal,
    { ...abnormal, supplierStatus: "new", wbStatus: "declined_by_client" },
    { ...order, outcome: "pending", wbStatus: "waiting" },
  ]);
  assert.deepEqual(samples[1], { signed: 1, abnormal: 2, invalid: 1, pending: 1, returnRate: 2 / 3 * 100, billed: 1, platformLoss: { CNY: 20 } });
  assert.equal(samples[2].returnRate, 0);
});
