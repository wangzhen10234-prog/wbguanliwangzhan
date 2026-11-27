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
const MAX_CAMPAIGNS_PER_BATCH = 50;
const AD_REQUEST_INTERVAL_MS = 21_000;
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
  const spend: Record<number, CurrencyAmounts> = {};
  const campaignIds = [...ids].sort((a, b) => a - b);
  const seen = new Set<string>();
  let lastRequestAt = 0;
  for (let index = 0; index < campaignIds.length; index += MAX_CAMPAIGNS_PER_BATCH) {
    const batch = campaignIds.slice(index, index + MAX_CAMPAIGNS_PER_BATCH);
    const params = new URLSearchParams({ beginDate: from, endDate: to, advertIds: batch.join(",") });
    const delay = AD_REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    lastRequestAt = Date.now();
    const result = await readAds<{ rows?: AdRow[] }>(`/api/advert/v4/fullstats?${params}`, token);
    if (!Array.isArray(result.rows)) throw new Error("WB 未返回单品推广费用");
    const batchIds = new Set(batch);
    for (const row of result.rows) {
      if (!Number.isFinite(row.sum)) throw new Error("WB 推广行缺少明确费用");
      if (!row.sum) continue;
      const currency = row.currency?.trim().toUpperCase();
      if (!row.nmId || !Number.isSafeInteger(row.nmId) || !row.advertId || !batchIds.has(row.advertId)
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

  const params = new URL(request.url).searchParams;
  const expectedStoreId = params.get("expectedStoreId");
  if (expectedStoreId && expectedStoreId !== store.id) return json({ error: "当前店铺已切换，请刷新产品详情" }, 409);

  // Use closed WB reporting days. The same nominal order dates are used by the
  // FBS sales and product-analysis pages.
  const wbToday = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  const to = marketShiftDate(wbToday, -1);
  const from = marketShiftDate(to, -29);
  if (params.get("source") === "advertising") {
    try {
      return json({ storeId: store.id, from, to, advertising: await loadAds(store.token, store.id, from, to) });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "广告费用暂不可用" }, 503);
    }
  }
  try {
    const orders = await loadPricingOrderSamples(store.token, store.id, from, to);
    return json({ storeId: store.id, from, to, ...orders, advertising: null, advertisingError: "" } satisfies PricingAdviceData);
  } catch {
    return json({ error: "近期 FBS 订单暂未完整读取，请在销售状况页同步后重试" }, 503);
  }
}
