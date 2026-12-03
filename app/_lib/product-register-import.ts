import type { productCosts } from "../../db/schema";
import { normalizeProductSku } from "./product-cost-aliases.ts";
import { matchesProductDeletion, type ProductDeletionMarker } from "./product-deletions.ts";

type CostRow = typeof productCosts.$inferSelect;
type ImportValue = typeof productCosts.$inferInsert;
export type ImportProduct = { sellerSku: string; nmId: number };
export type ImportPair = ImportProduct & { sourceSellerSku: string };
export type ImportSource = Pick<CostRow, "sellerSku" | "internalSku" | "specification">;
export type ImportOptions = { activeStoreId: string; targetName: string; sources: ImportSource[] };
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
export function planProductRegisterImport(
  primary: CostRow[],
  target: CostRow[],
  pairs: ImportPair[],
  listedProducts: ImportProduct[],
  targetDeletions: ProductDeletionMarker[],
  includePricing: boolean,
) {
  const values: ImportValue[] = [];
  const updates: ImportPreview["updates"] = [];
  const needsReview: ImportPreview["needsReview"] = [];
  const targetVersions: Array<string | null> = [];
  const listedCodes = new Map<string, number>();
  for (const product of listedProducts) {
    const key = normalizeProductSku(product.sellerSku);
    listedCodes.set(key, (listedCodes.get(key) ?? 0) + 1);
  }
  const listedById = new Map(listedProducts.map((product) => [product.nmId, product.sellerSku]));
  const sourcesBySku = new Map(primary.map((row) => [row.sellerSku, row]));
  let unchanged = 0;
  for (const pair of pairs) {
    const { sourceSellerSku, ...product } = pair;
    if (listedById.get(product.nmId) !== product.sellerSku) {
      needsReview.push({ ...product, reason: "本店 WB 商品编号已变更，请重新选择" });
      continue;
    }
    const skuKey = normalizeProductSku(product.sellerSku);
    const bySku = target.filter((row) => normalizeProductSku(row.sellerSku) === skuKey);
    const byId = target.filter((row) => row.nmId === product.nmId);
    const existing = bySku[0] || byId[0];
    if ([product, ...(existing ? [existing] : [])].some((entry) => matchesProductDeletion({ sku: entry.sellerSku, nmId: entry.nmId }, targetDeletions))) {
      needsReview.push({ ...product, reason: "本店商品已在产品详情中隐藏" });
      continue;
    }
    if (listedCodes.get(skuKey) !== 1 || bySku.length > 1 || byId.length > 1 || (existing?.nmId && existing.nmId !== product.nmId) ||
        (bySku[0] && byId[0] && bySku[0] !== byId[0]) ||
        (!bySku.length && existing && listedCodes.has(normalizeProductSku(existing.sellerSku)))) {
      needsReview.push({ ...product, reason: "本店编号与 WB 商品 ID 对应冲突" });
      continue;
    }
    const primaryRow = sourcesBySku.get(sourceSellerSku);
    if (!primaryRow) {
      needsReview.push({ ...product, reason: "所选 1 号店商品已不存在，请重新选择" });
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
