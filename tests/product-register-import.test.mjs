import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { planProductRegisterImport } from "../app/_lib/product-register-import.ts";
import * as aliases from "../app/_lib/product-cost-aliases.ts";
import * as deletions from "../app/_lib/product-deletions.ts";

function row(sellerSku, overrides = {}) {
  return {
    storeId: "primary", sellerSku, nmId: 100, internalSku: "", category: "衣架", specification: "黑色",
    imageUrl: "", notes: "", lengthCm: 20, widthCm: 10, heightCm: 5, weightG: 500,
    productCostRub: 0, exchangeRate: 11.2, productCostCny: 30, handlingFeeCny: 5, lastMileFeeCny: 8,
    commissionRate: 20, adRate: 5, activityDiscountRate: 2, returnLossRate: 5, targetMarginRate: 12,
    referencePriceCny: 120, sortOrder: 70, createdAt: "old", updatedAt: "current",
    ...overrides,
  };
}
const pair = (sourceSellerSku, sellerSku, nmId = 200) => ({ sourceSellerSku, sellerSku, nmId });
const plan = (primary, targets, pairs, markers = [], includePricing = false, catalog = pairs) =>
  planProductRegisterImport(primary, targets, pairs, catalog, markers, includePricing);

test("updates existing products while keeping target identity and local pricing, notes and images", () => {
  const master = row("wz8006", { internalSku: "8006", productCostCny: 49, heightCm: 10 });
  const local = row("CL8006", { storeId: "cl", nmId: 200, imageUrl: "https://local.test/img", notes: "CL", adRate: 11, returnLossRate: 8, sortOrder: 120 });
  const result = plan([master], [local], [pair("wz8006", "CL8006")]);
  assert.equal(result.values.length, 1);
  const [write] = result.values;
  for (const field of ["sellerSku", "nmId", "imageUrl", "notes", "adRate", "returnLossRate", "sortOrder"]) {
    assert.equal(write[field], local[field]);
  }
  assert.equal(write.internalSku, "8006");
  assert.equal(write.productCostCny, 49);
  assert.equal(write.lastMileFeeCny, 10);
  assert.equal(plan([master], [write], [pair("wz8006", "CL8006")]).unchanged, 1);

  const [withPricing] = plan([master], [local], [pair("wz8006", "CL8006")], [], true).values;
  assert.equal(withPricing.adRate, 5);
  assert.equal(withPricing.returnLossRate, 5);
});

test("fills matched listings, switches cost currency together and leaves missing source data intact", () => {
  const primary = [row("wz8006", { category: "", specification: "" }), row("wz810B", { nmId: 101, internalSku: "810B", productCostRub: 440, exchangeRate: 11, productCostCny: 40 })];
  const current = [row("CL8006", { nmId: 200, productCostRub: 300, productCostCny: 26, category: "本店分类", specification: "本店规格" })];
  const pairs = [pair("wz8006", "CL8006"), pair("wz810B", "CL810H", 201), pair("wz-不存在", "CL-未知", 202)];
  const result = plan(primary, current, pairs);
  assert.deepEqual(result.values.map(({ sellerSku, nmId }) => [sellerSku, nmId]), [["CL8006", 200], ["CL810H", 201]]);
  assert.equal(result.values[0].productCostRub, 0);
  assert.equal(result.values[0].productCostCny, 30);
  assert.equal(result.values[0].category, "本店分类");
  assert.equal(result.values[0].specification, "本店规格");
  assert.equal(result.values[1].productCostRub, 440);
  assert.equal(result.values[1].exchangeRate, 11);
  assert.equal(result.needsReview[0].sellerSku, "CL-未知");
});

test("retains a target's manually matched code and skips deleted or conflicting targets", () => {
  const primary = [
    row("wz310B", { internalSku: "310B" }),
    row("wzS2B", { internalSku: "S2", nmId: 101 }),
    row("wzS2W", { internalSku: "S2", nmId: 102 }),
    row("wz810B", { internalSku: "810B", nmId: 103 }),
  ];
  const targets = [
    row("my-310B", { nmId: 200, internalSku: "310B", productCostCny: 50 }),
    row("my-S2", { nmId: 201, internalSku: "S2" }),
    row("CL810B", { nmId: 202 }),
    row("wz310B", { nmId: 203 }),
  ];
  const result = plan(primary, targets,
    [pair("wz310B", "another-310", 200), pair("wzS2W", "my-S2", 201), pair("wz810B", "CL810B", 202), pair("wz310B", "wz310B", 204)],
    [{ identityKey: "nm:202", nmId: 202, sellerSkuKey: "cl810b" }]);
  assert.deepEqual(result.values.map((entry) => entry.sellerSku), ["my-310B"]);
  assert.deepEqual(result.needsReview.map((entry) => entry.nmId), [202, 204]);
});

const route = ts.transpileModule(readFileSync(new URL("../app/api/product-costs/route.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const toDb = (item) => Object.fromEntries(Object.entries(item).map(([key, value]) => [key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value]));

test("the route updates exactly the manually paired SKU across preview and confirmation", async () => {
  const master = toDb(row("wz535B", { internalSku: "535B", productCostCny: 49 }));
  const other = toDb(row("wz8006", { nmId: 101, internalSku: "8006", productCostCny: 80 }));
  const costs = {
    primary: [master, other],
    cl: [toDb(row("CL535B", { storeId: "cl", nmId: 200, productCostCny: 30 })), toDb(row("CL8006", { storeId: "cl", nmId: 201, productCostCny: 43 }))],
    third: [toDb(row("CL535B", { storeId: "third", nmId: 200, productCostCny: 55 }))],
  };
  const writes = [];
  const modules = {
    "cloudflare:workers": { env: {} },
    "../../../db/schema": { productCosts: {} },
    "../../_lib/storefronts": { DEFAULT_STOREFRONT_ID: "primary" },
    "../../_lib/server-storefront": {
      requestedStorefront: (request) => ({ id: request.headers.get("cookie"), name: "目标店" }),
      resolveWbStore: (request) => ({ id: request.headers.get("cookie"), token: "test-token" }),
    },
    "../../_lib/sync-deadline": { withSyncDeadline: (operation) => operation },
    "../wb/dashboard/route": { loadCards: async (_token, id) => costs[id].map((entry) => ({ nmID: entry.nm_id, vendorCode: entry.seller_sku })) },
    "../../_lib/product-cost-aliases": aliases,
    "../../_lib/product-deletions": deletions,
    "../../_lib/product-register-import": { planProductRegisterImport },
    "../../_lib/server-persistence": {
      persistenceBackend: () => "supabase",
      async supabaseRestRequest(path, init) {
        if (init?.method === "POST") {
          const written = JSON.parse(init.body);
          writes.push(...written);
          return Response.json(written);
        }
        if (path.startsWith("product_cost_deletions")) return Response.json([]);
        return Response.json(costs[path.match(/store_id=eq\.([a-z]+)/)[1]] || []);
      },
    },
  };
  const context = { exports: {}, require: (name) => modules[name] || {}, Response, crypto, TextEncoder };
  runInNewContext(route, context);
  const payload = { action: "importMatchedProducts", expectedStoreId: "cl", pairs: [pair("wz535B", "CL535B")], sourceStoreId: "third" };
  async function request(overrides, cookie = "cl") {
    const response = await context.exports.POST(new Request("https://example.test/api/product-costs", {
      method: "POST", headers: { cookie }, body: JSON.stringify({ ...payload, ...overrides }),
    }));
    return { status: response.status, body: await response.json() };
  }
  const options = await request({ action: "listImportSources", pairs: undefined });
  assert.deepEqual(options.body.sources.map((item) => item.sellerSku), ["wz535B", "wz8006"]);
  assert.equal((await request({ pairs: [] })).status, 400);
  assert.equal((await request({ pairs: [pair("wz535B", "CL535B"), pair("wz8006", "CL535B")] })).status, 400);
  const wrongTarget = await request({ pairs: [pair("wz535B", "CL8006", 200)] });
  assert.equal(wrongTarget.status, 200);
  assert.equal(wrongTarget.body.updates.length, 0);
  assert.match(wrongTarget.body.needsReview[0].reason, /商品编号已变更/);
  const preview = await request();
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.updates.map((item) => [item.sourceSellerSku, item.sellerSku]), [["wz535B", "CL535B"]]);
  assert.equal((await request({ revision: preview.body.revision, pairs: [pair("wz8006", "CL535B")] })).status, 409);
  assert.equal(writes.length, 0);
  assert.equal((await request({ revision: preview.body.revision }, "third")).status, 409);
  assert.equal((await request({ expectedStoreId: "primary" }, "primary")).status, 400);
  master.product_cost_cny = 51;
  assert.equal((await request({ revision: preview.body.revision })).status, 409);
  assert.equal(writes.length, 0);
  const updatedPreview = await request();
  const result = await request({ revision: updatedPreview.body.revision });
  assert.equal(result.body.imported, 1);
  assert.equal(writes[0].store_id, "cl");
  assert.equal(writes[0].seller_sku, "CL535B");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].nm_id, 200);
  assert.equal(writes[0].product_cost_cny, 51);
});
