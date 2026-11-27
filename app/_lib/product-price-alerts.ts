const PRICE_FIELDS = ["formula", "advice", "estimate"] as const;
export type PriceBaseline = Partial<Record<typeof PRICE_FIELDS[number], number>>;
export type PriceBaselines = Record<string, PriceBaseline>;

export type ProductPriceQuote = {
  nmId: number;
  sellerSku: string;
  name: string;
  formula: number;
  advice: number | null;
  estimate: number | null;
  breakEven: number | null;
  live: { min: number; max: number } | null;
  dirty: boolean;
};

export const TARGET_PRICE_GAP_CNY = 1;

export function priceAlertStorageKey(storeId: string) {
  return `wb-insight:price-alerts:v1:${encodeURIComponent(storeId)}`;
}

export function roundPrice(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function parsePriceBaselines(raw: string | null): PriceBaselines {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const baselines: PriceBaselines = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!/^\d+$/.test(key) || !value || typeof value !== "object") continue;
    const price: PriceBaseline = {};
    for (const field of PRICE_FIELDS) {
      if (typeof value[field] === "number" && Number.isFinite(value[field]) && value[field] > 0) price[field] = value[field];
    }
    baselines[key] = price;
  }
  return baselines;
}

export function seedPriceBaselines(previous: PriceBaselines, quotes: ProductPriceQuote[]) {
  let next = previous;
  for (const quote of quotes) {
    if (quote.dirty) continue;
    const key = String(quote.nmId);
    const known = next[key] ?? {};
    const additions: PriceBaseline = {};
    for (const field of PRICE_FIELDS) {
      const price = quote[field];
      if (known[field] === undefined && price !== null) additions[field] = roundPrice(price);
    }
    if (!Object.keys(additions).length) continue;
    if (next === previous) next = { ...previous };
    next[key] = { ...known, ...additions };
  }
  return next;
}

export function collectPriceAlerts(quotes: ProductPriceQuote[], baselines: PriceBaselines) {
  return quotes.flatMap((quote) => {
    const prior = baselines[quote.nmId];
    const changes = PRICE_FIELDS.flatMap((field) => {
      const before = prior?.[field];
      const price = quote[field];
      if (price === null || before === undefined) return [];
      const after = roundPrice(price);
      return before === after ? [] : [{ field, before, after, delta: roundPrice(after - before) }];
    });
    const target = quote.advice ?? quote.estimate ?? quote.formula;
    const gap = quote.live ? roundPrice(target - quote.live.min) : null;
    const loss = quote.live !== null && quote.breakEven !== null && roundPrice(quote.breakEven - quote.live.min) >= 0.01;
    const belowTarget = gap !== null && gap >= TARGET_PRICE_GAP_CNY;
    if (!changes.length && !loss && !belowTarget) return [];
    return [{ ...quote, changes, target, gap, loss, belowTarget }];
  }).sort((left, right) => Number(right.loss) - Number(left.loss)
    || Number(Boolean(right.changes.length)) - Number(Boolean(left.changes.length))
    || (right.gap ?? 0) - (left.gap ?? 0)
    || left.sellerSku.localeCompare(right.sellerSku, "zh-CN"));
}
