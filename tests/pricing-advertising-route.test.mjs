import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { marketShiftDate } from "../app/_lib/market-period.ts";

const compiled = ts.transpileModule(readFileSync(new URL("../app/api/wb/pricing-advice/route.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("pricing advertising reads every batch and never reports a partial total as zero", async () => {
  const calls = [];
  const values = new Map();
  const modules = {
    "cloudflare:workers": { env: {} },
    "../../../_lib/market-period": { marketShiftDate },
    "../../../_lib/server-storefront": { async resolveWbStore() { return { id: "test", token: "fixture" }; }, scopedStoreKey(id, key) { return id + key; } },
    "../../../_lib/server-persistence": {
      async readSyncSnapshot(key) { return values.get(key) ?? null; },
      async writeSyncSnapshot(key, payload, updatedAt) { values.set(key, { payload, updatedAt }); },
    },
    "../dashboard/route": { async loadPricingOrderSamples() { return { samples: {}, financeAt: null, ordersAt: null }; } },
  };
  let fail = true;
  const context = { exports: {}, require: (id) => modules[id], URL, URLSearchParams, Response, AbortSignal,
    setTimeout(fn) { fn(); },
    async fetch(address) {
      const url = new URL(address);
      if (url.pathname.endsWith("/count")) return Response.json({ adverts: [{
        status: 7, count: 53, advert_list: Array.from({ length: 53 }, (_, index) => ({ advertId: index + 1 })),
      }] });
      const ids = url.searchParams.get("advertIds").split(",").map(Number);
      calls.push(ids);
      if (fail && ids.includes(53)) return Response.json({}, { status: 429 });
      return Response.json({ rows: ids.map((advertId) => ({
        advertId, nmId: 8006, date: url.searchParams.get("endDate"), currency: "CNY", conversionType: "direct", placement: "search", sum: 2,
      })) });
    },
  };
  runInNewContext(compiled, context);
  for (const query of ["expectedStoreId=other", "expectedStoreId=other&source=advertising"]) {
    const mismatched = await context.exports.GET(new Request(`https://example.test/api/wb/pricing-advice?${query}`));
    assert.equal(mismatched.status, 409);
  }
  assert.equal(calls.length, 0);
  const request = new Request("https://example.test/api/wb/pricing-advice?source=advertising&expectedStoreId=test");
  const unavailable = await context.exports.GET(request);
  assert.equal(unavailable.status, 503);
  assert.equal(values.size, 0);
  fail = false;
  const response = await context.exports.GET(request);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.storeId, "test");
  assert.equal(result.advertising.spend[8006].CNY, 106);
  assert.deepEqual(calls.map((ids) => ids.length), [50, 3, 50, 3]);
  assert.equal(values.size, 1);
});
