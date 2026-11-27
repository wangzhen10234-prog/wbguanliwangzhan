import assert from "node:assert/strict";
import test from "node:test";
import { collectPriceAlerts, parsePriceBaselines, priceAlertStorageKey, seedPriceBaselines } from "../app/_lib/product-price-alerts.ts";

const original = { nmId: 8006, sellerSku: "wz8006", name: "Product", formula: 92, advice: null, estimate: null, live: null, breakEven: 75, dirty: false };

test("initial observations form a baseline and later cents-level changes remain until reviewed", () => {
  const baseline = seedPriceBaselines({}, [original]);
  assert.deepEqual(baseline, { 8006: { formula: 92 } });
  const changed = { ...original, formula: 92.009, dirty: true };
  assert.deepEqual(collectPriceAlerts([changed], baseline)[0].changes, [{ field: "formula", before: 92, after: 92.01, delta: 0.01 }]);
  assert.deepEqual(collectPriceAlerts([{ ...changed, formula: 92.001 }], baseline), []);
  assert.equal(seedPriceBaselines(baseline, [changed]), baseline);
  assert.deepEqual(collectPriceAlerts([changed], { 8006: { formula: 92.01 } }), []);
});

test("preferred advice has its own baseline and an unavailable reload does not erase it", () => {
  const initial = seedPriceBaselines({}, [{ ...original, advice: 116.40 }]);
  assert.equal(seedPriceBaselines(initial, [original]), initial);
  assert.deepEqual(collectPriceAlerts([{ ...original, estimate: 90 }], initial), []);
  const changed = { ...original, advice: 112, breakEven: 95 };
  assert.deepEqual(collectPriceAlerts([changed], initial)[0].changes, [{ field: "advice", before: 116.40, after: 112, delta: -4.40 }]);
});

test("live shortages use the cheapest available variant, and stale missing prices produce no live alert", () => {
  const quote = { ...original, advice: 116.4, breakEven: 102, live: { min: 96.25, max: 118 } };
  const alerts = collectPriceAlerts([quote], {});
  assert.equal(alerts[0].target, 116.4);
  assert.equal(alerts[0].gap, 20.15);
  assert.equal(alerts[0].loss, true);
  assert.equal(collectPriceAlerts([{ ...quote, live: null }], {}).length, 0);
  assert.equal(collectPriceAlerts([{ ...quote, live: { min: 115.41, max: 118 } }], {}).length, 0);
});

test("identical WB codes use different browser records for different stores", () => {
  assert.notEqual(priceAlertStorageKey("primary"), priceAlertStorageKey("cl"));
  assert.notEqual(priceAlertStorageKey("cl"), priceAlertStorageKey("store_3"));
  assert.deepEqual(parsePriceBaselines('{"8006":{"formula":90,"advice":"98"},"other":{"formula":70}}'), { 8006: { formula: 90 } });
  assert.deepEqual(parsePriceBaselines("[]"), {});
});
