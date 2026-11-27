import { env } from "cloudflare:workers";
import { resolveWbStore, scopedStoreKey } from "../../../_lib/server-storefront";
import { readSyncSnapshot, writeSyncSnapshot } from "../../../_lib/server-persistence";
import { marketShiftDate } from "../../../_lib/market-period";
import type { CurrencyAmounts, PricingAdviceData } from "../../../_lib/pricing-advice";
import { loadPricingOrderSamples } from "../dashboard/route";

type AdData = NonNullable<PricingAdviceData["advertising"]>;
type AdGroup = { status?: number; count?: number; advert_list?: { advertId?: number }[] };
type AdRow = { advertId?: number; nmId?: number; date?: string; currency?: string; sum?: number; placement?: string; conversionType?: string };
const AD_CACHE_MS = 2 * 60 * 60_000;
const pendingAds = new Map<string, Promise<AdData>>();

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function readAds<T>(path: string, token: string) {
  const response = await fetch(`https://advert-api.wildberries.cn${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 401 || response.status === 403) throw new Error("WB 推广接口权限不足");
  if (response.status === 429) throw new Error("WB 推广接口限流");
  if (!response.ok) throw new Error("WB 推广接口未返回有效数据");
  return await response.json() as T;
}

async function readSpend(token: string, from: string, to: string): Promise<AdData> {
  const list = await readAds<{ adverts?: AdGroup[]; all?: number }>("/adv/v1/promotion/count", token);
  if (!Array.isArray(list.adverts) && list.all !== 0) throw new Error("WB 推广活动列表不完整");
  const groups = list.adverts ?? [];
  const eligible = groups.filter((group) => [7, 9, 11].includes(Number(group.status)));
  const ids = new Set<number>();
  for (const group of eligible) {
    const campaigns = group.advert_list ?? [];
    if (Number(group.count ?? campaigns.length) !== campaigns.length) throw new Error("WB 推广活动列表不完整");
    for (const campaign of campaigns) {
      if (!campaign.advertId || !Number.isSafeInteger(campaign.advertId)) throw new Error("WB 推广活动缺少编号");
      ids.add(campaign.advertId);
    }
  }
  // WB does not expose fullstats for campaigns being deleted. Their spend
  // cannot be silently treated as zero. Keep the configured rate in that case.
  if (groups.some((group) => Number(group.status) === -1 && (group.count || group.advert_list?.length))) {
    throw new Error("有删除中的推广活动，广告支出暂无法完整核对");
  }
  if (ids.size > 50) throw new Error("活动超过 WB 单次 50 个的读取上限，无法核对完整广告费");
  const spend: Record<number, CurrencyAmounts> = {};
  if (ids.size) {
    const params = new URLSearchParams({ beginDate: from, endDate: to });
    for (const id of ids) params.append("advertIds", String(id));
    const result = await readAds<{ rows?: AdRow[] }>(`/api/advert/v4/fullstats?${params}`, token);
    if (!Array.isArray(result.rows)) throw new Error("WB 未返回单品推广费用");
    const seen = new Set<string>();
    for (const row of result.rows) {
      if (!Number.isFinite(row.sum)) throw new Error("WB 推广行缺少明确费用");
      if (!row.sum) continue;
      const currency = row.currency?.trim().toUpperCase();
      if (!row.nmId || !Number.isSafeInteger(row.nmId) || !row.advertId || !ids.has(row.advertId)
        || !currency || !/^[A-Z]{3}$/.test(currency) || !row.date || row.date < from || row.date > to
        || row.conversionType !== "direct") {
        throw new Error("部分广告费用无法核对到具体商品、日期或币种");
      }
      const key = JSON.stringify([row.advertId, row.nmId, row.date, row.placement, row.conversionType, currency]);
      if (seen.has(key)) throw new Error("WB 返回重复的广告费用明细");
      seen.add(key);
      const item = spend[row.nmId] ??= {};
      item[currency] = (item[currency] ?? 0) + row.sum;
    }
  }
  return { syncedAt: new Date().toISOString(), spend };
}

function loadAds(token: string, storeId: string, from: string, to: string) {
  const key = scopedStoreKey(storeId, `pricing-ads-v1:${from}:${to}`);
  const existing = pendingAds.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const cached = await readSyncSnapshot(key).catch(() => null);
    if (cached && Date.now() - Date.parse(cached.updatedAt) < AD_CACHE_MS) return JSON.parse(cached.payload) as AdData;
    const result = await readSpend(token, from, to);
    await writeSyncSnapshot(key, JSON.stringify(result), result.syncedAt).catch(() => {});
    return result;
  })().finally(() => pendingAds.delete(key));
  pendingAds.set(key, pending);
  return pending;
}

export async function GET(request: Request) {
  const store = await resolveWbStore(request, env);
  if (!store.token) return json({ error: "当前店铺未配置 WB API" }, 503);

  // Use closed WB reporting days. The same nominal order dates are used by the
  // FBS sales and product-analysis pages.
  const wbToday = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  const to = marketShiftDate(wbToday, -1);
  const from = marketShiftDate(to, -29);
  const [orders, ads] = await Promise.allSettled([
    loadPricingOrderSamples(store.token, store.id, from, to),
    loadAds(store.token, store.id, from, to),
  ]);
  if (orders.status === "rejected") return json({ error: "近期 FBS 订单暂未完整读取，请在销售状况页同步后重试" }, 503);
  return json({
    from, to, ...orders.value,
    advertising: ads.status === "fulfilled" ? ads.value : null,
    advertisingError: ads.status === "rejected" ? String(ads.reason?.message || "广告费用暂不可用") : "",
  } satisfies PricingAdviceData);
}
