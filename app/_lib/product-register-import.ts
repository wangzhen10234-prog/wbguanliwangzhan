import type { productCosts } from "../../db/schema";
import { normalizeProductSku, productCostSourceKey } from "./product-cost-aliases.ts";
import { matchesProductDeletion, type ProductDeletionMarker } from "./product-deletions.ts";

type CostRow = typeof productCosts.$inferSelect;
type ImportValue = typeof productCosts.$inferInsert;
export type ImportProduct = { sellerSku: string; nmId: number };
export type ImportChange = { label: string; previous: string | number | null; next: string | number };
export type ImportPreview = {
  activeStoreId: string;
  targetName: string;
  revision: string;
  updates: { sellerSku: string; nmId: number; sourceSellerSku: string; changes: ImportChange[] }[];
  unchanged: number;
  needsReview: { sellerSku: string; nmId: number; reason: string }[];
};

const TEXT_FIELDS = { internalSku: "内部 SKU", category: "产品分类", specification: "规格" } as const;
const SIZE_FIELDS = { lengthCm: "长度", widthCm: "宽度", heightCm: "高度", weightG: "重量" } as const;
const COST_FIELDS = { productCostRub: "产品成本（₽）", exchangeRate: "汇率", productCostCny: "产品成本（¥）" } as const;
const PRICING_FIELDS = {
  handlingFeeCny: "操作费", commissionRate: "平台佣金率", adRate: "广告投流率",
  activityDiscountRate: "活动折扣率", returnLossRate: "退损率", targetMarginRate: "目标毛利率",
} as const;
const NUMERIC_FIELDS = { ...SIZE_FIELDS, ...COST_FIELDS, ...PRICING_FIELDS };
const ALIASES: Record<string, string> = {
  xb: "xzhiwujiab", xw: "xzhiwujiaw",
  yijiab: "yib", yijiabl: "yic", yijiah: "yig",
  "810b": "810h", "603w": "603", "806": "8006", sbd5: "cwljd",
};

function sellerKey(value: string) {
  return normalizeProductSku(value).replace(/^(cl|wz)/, "");
}

export function planProductRegisterImport(
  primary: CostRow[],
  target: CostRow[],
  products: ImportProduct[],
  targetDeletions: ProductDeletionMarker[],
  includePricing: boolean,
) {
  const values: ImportValue[] = [];
  const updates: ImportPreview["updates"] = [];
  const needsReview: ImportPreview["needsReview"] = [];
  const targetVersions: Array<string | null> = [];
  const listedCodes = new Set(products.map((product) => normalizeProductSku(product.sellerSku)));
  let unchanged = 0;
  for (const product of products) {
    const skuKey = normalizeProductSku(product.sellerSku);
    const bySku = target.filter((row) => normalizeProductSku(row.sellerSku) === skuKey);
    const byId = target.filter((row) => row.nmId === product.nmId);
    const existing = bySku[0] || byId[0];
    if ([product, ...(existing ? [existing] : [])].some((entry) => matchesProductDeletion({ sku: entry.sellerSku, nmId: entry.nmId }, targetDeletions))) {
      needsReview.push({ ...product, reason: "本店商品已在产品详情中隐藏" });
      continue;
    }
    if (bySku.length > 1 || byId.length > 1 || (existing?.nmId && existing.nmId !== product.nmId) ||
        (bySku[0] && byId[0] && bySku[0] !== byId[0]) ||
        (!bySku.length && existing && listedCodes.has(normalizeProductSku(existing.sellerSku)))) {
      needsReview.push({ ...product, reason: "本店编号与 WB 商品 ID 对应冲突" });
      continue;
    }
    const key = sellerKey(product.sellerSku);
    const alias = ALIASES[key] ?? key;
    const sameCode = primary.filter((row) => normalizeProductSku(row.sellerSku) === skuKey);
    const sameModel = primary.filter((row) => key && sellerKey(row.sellerSku) === key);
    const sameAlias = primary.filter((row) => alias && sellerKey(row.sellerSku) === alias);
    const parentKey = productCostSourceKey(`wz${alias}`);
    const parent = parentKey !== `wz${alias}` ? primary.filter((row) => normalizeProductSku(row.sellerSku) === parentKey || sellerKey(row.sellerSku) === parentKey.replace(/^wz/, "")) : [];
    const internalKey = normalizeProductSku(existing?.internalSku || "");
    const byInternal = primary.filter((row) => internalKey && normalizeProductSku(row.internalSku) === internalKey);
    const candidates = [sameCode, sameModel, sameAlias, parent, byInternal].find((rows) => rows.length) ?? [];
    const primaryRow = candidates[0];
    if (!primaryRow || candidates.length > 1) {
      needsReview.push({ ...product, reason: primaryRow ? "1 号店有多个候选商品" : "1 号店暂无对应商品" });
      continue;
    }
    // An internal SKU alone may be shared by packs or colors. A known seller code
    // can update old specs, but a manual fallback must not cross a known variant.
    if (candidates === byInternal && existing?.specification && primaryRow.specification &&
        normalizeProductSku(existing.specification) !== normalizeProductSku(primaryRow.specification)) {
      needsReview.push({ ...product, reason: "内部 SKU 相同，规格不同" });
      continue;
    }

    const value: ImportValue = { ...existing, sellerSku: existing?.sellerSku || product.sellerSku, nmId: product.nmId };
    const changes: ImportChange[] = [];
    let sourceHasDetails = false;
    for (const field of Object.keys(TEXT_FIELDS) as (keyof typeof TEXT_FIELDS)[]) {
      const next = primaryRow[field];
      if (!next.trim()) continue;
      sourceHasDetails = true;
      if (next === existing?.[field]) continue;
      value[field] = next;
      changes.push({ label: TEXT_FIELDS[field], previous: existing?.[field] || null, next });
    }
    const hasCost = primaryRow.productCostRub > 0 ? primaryRow.exchangeRate > 0 : primaryRow.productCostCny > 0;
    for (const field of Object.keys(NUMERIC_FIELDS) as (keyof typeof NUMERIC_FIELDS)[]) {
      const next = primaryRow[field];
      if ((field in SIZE_FIELDS && next <= 0) || (field in COST_FIELDS && !hasCost) || (field in PRICING_FIELDS && !includePricing)) continue;
      if (!(field in PRICING_FIELDS) || (next > 0 && field !== "targetMarginRate")) sourceHasDetails = true;
      if (next === existing?.[field]) continue;
      value[field] = next;
      changes.push({ label: NUMERIC_FIELDS[field], previous: existing?.[field] ?? null, next });
    }
    if (!sourceHasDetails) {
      needsReview.push({ ...product, reason: "1 号店对应商品尚无可导入资料" });
      continue;
    }
    if (includePricing && primaryRow.commissionRate + primaryRow.adRate + primaryRow.activityDiscountRate + primaryRow.returnLossRate + primaryRow.targetMarginRate >= 100) {
      needsReview.push({ ...product, reason: "1 号店定价费率合计须小于 100%" });
      continue;
    }
    if (!changes.length) {
      unchanged++;
      continue;
    }
    const length = value.lengthCm || 0;
    const width = value.widthCm || 0;
    const height = value.heightCm || 0;
    const lastMile = length * width * height / 500 + 6;
    const denominator = 1 - ((value.commissionRate || 0) + (value.adRate || 0) + (value.activityDiscountRate || 0) + (value.returnLossRate || 0) + (value.targetMarginRate ?? 10)) / 100;
    const rub = value.productCostRub || 0;
    const exchange = value.exchangeRate || 0;
    const cny = rub > 0 && exchange > 0 ? rub / exchange : value.productCostCny || 0;
    if (!existing || length !== existing.lengthCm || width !== existing.widthCm || height !== existing.heightCm) {
      value.lastMileFeeCny = Math.round(lastMile * 10_000) / 10_000;
    }
    value.referencePriceCny = denominator > 0 && !(rub > 0 && exchange <= 0)
      ? Math.round((cny + (value.handlingFeeCny || 0) + lastMile) / denominator / 0.7 * 10_000) / 10_000
      : 0;
    values.push(value);
    targetVersions.push(existing?.updatedAt ?? null);
    updates.push({ ...product, sourceSellerSku: primaryRow.sellerSku, changes });
  }
  return { values, updates, unchanged, needsReview, targetVersions };
}
