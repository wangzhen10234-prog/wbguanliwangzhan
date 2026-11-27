import { isUnprocessedClientCancellation, returnRateSummary } from "./sales-financials.ts";
import type { CurrentSellingPrice } from "./current-selling-price.ts";

export type CurrencyAmounts = Record<string, number>;

export type PricingOrder = {
  nmId: number;
  outcome: "success" | "abnormal" | "pending";
  supplierStatus: string;
  wbStatus: string;
  platformLoss: CurrencyAmounts | null;
};

export type PricingSample = {
  signed: number;
  abnormal: number;
  invalid: number;
  pending: number;
  returnRate: number | null;
  billed: number;
  platformLoss: CurrencyAmounts;
};

export type PricingAdviceData = {
  storeId: string;
  from: string;
  to: string;
  ordersAt: string | null;
  financeAt: string | null;
  samples: Record<number, PricingSample>;
  advertising: { syncedAt: string; spend: Record<number, CurrencyAmounts> } | null;
  advertisingError: string;
};

type SettlementEvidence = {
  currency: string;
  net: number;
  salesPayout: number;
  refundPayout: number;
  charges: number;
};

export function verifiedPlatformLoss(evidence: SettlementEvidence | undefined): CurrencyAmounts | null {
  // A debit reversing an earlier sale is not a new loss. Wait for the original
  // credit to be linked before using a refund in the estimate.
  if (!evidence || !evidence.currency || Math.abs(evidence.refundPayout - evidence.salesPayout) > 0.02) return null;
  if (!evidence.charges && !evidence.refundPayout && evidence.net <= 0) return null;
  return { [evidence.currency]: -evidence.net };
}

export function summarizePricingOrders(orders: PricingOrder[]) {
  const samples: Record<number, PricingSample> = {};
  for (const order of orders) {
    if (!(order.nmId > 0)) continue;
    const sample = samples[order.nmId] ??= {
      signed: 0, abnormal: 0, invalid: 0, pending: 0, returnRate: null, billed: 0, platformLoss: {},
    };
    if (order.outcome === "success") sample.signed++;
    else if (order.outcome === "pending") sample.pending++;
    else if (isUnprocessedClientCancellation(order)) sample.invalid++;
    else {
      sample.abnormal++;
      if (!order.platformLoss) continue;
      sample.billed++;
      for (const [currency, amount] of Object.entries(order.platformLoss)) {
        sample.platformLoss[currency] = (sample.platformLoss[currency] ?? 0) + amount;
      }
    }
  }
  for (const sample of Object.values(samples)) {
    const result = returnRateSummary(sample.signed, sample.abnormal, 0);
    sample.returnRate = result.completedForRate ? result.returnRate : null;
  }
  return samples;
}

export function pricingAmountCny(amounts: CurrencyAmounts, exchangeRate: number) {
  let total = 0;
  for (const [currency, amount] of Object.entries(amounts)) {
    if (!Number.isFinite(amount)) return null;
    if (!amount) continue;
    if (currency === "CNY" || currency === "RMB") total += amount;
    else if (currency === "RUB" && Number.isFinite(exchangeRate) && exchangeRate > 0) total += amount / exchangeRate;
    else return null;
  }
  return total;
}

export function calculatePricingAdvice({
  sample, advertising, currentPrice, financeAvailable, productCost, handling, lastMile,
  commissionRate, activityDiscountRate, targetMarginRate, configuredAdRate, exchangeRate,
}: {
  sample: PricingSample | undefined;
  advertising: CurrencyAmounts | null;
  currentPrice: CurrentSellingPrice | null;
  financeAvailable: boolean;
  productCost: number | null;
  handling: number;
  lastMile: number;
  commissionRate: number;
  activityDiscountRate: number;
  targetMarginRate: number;
  configuredAdRate: number;
  exchangeRate: number;
}) {
  const signed = sample?.signed ?? 0;
  const platformLoss = sample ? pricingAmountCny(sample.platformLoss, exchangeRate) : null;
  const convertedAdSpend = advertising ? pricingAmountCny(advertising, exchangeRate) : null;
  const signedAdSpend = convertedAdSpend === null ? null : Math.max(0, convertedAdSpend);
  const adPerSigned = signed && signedAdSpend !== null ? signedAdSpend / signed : null;
  const returnCostPerCase = sample?.billed && platformLoss !== null
    ? Math.max(0, platformLoss / sample.billed + handling)
    : null;
  let returnPerSigned: number | null = null;
  if (signed && sample && financeAvailable) {
    if (sample.abnormal === 0) returnPerSigned = 0;
    else if (returnCostPerCase !== null) returnPerSigned = sample.abnormal / signed * returnCostPerCase;
  }

  function rates(amount: number | null) {
    if (amount === null || currentPrice?.currency !== "CNY" || !(currentPrice.min > 0) || !(currentPrice.max >= currentPrice.min)) return null;
    return { min: amount / currentPrice.max * 100, max: amount / currentPrice.min * 100 };
  }

  const variableRate = commissionRate + activityDiscountRate + (adPerSigned === null ? configuredAdRate : 0);
  const fixedCost = returnPerSigned !== null && productCost !== null && productCost > 0
    ? productCost + handling + lastMile + returnPerSigned + (adPerSigned ?? 0)
    : null;
  const denominator = 1 - (variableRate + targetMarginRate) / 100;
  const suggestedPrice = fixedCost !== null && denominator > 0
    ? Math.ceil(fixedCost / denominator * 100 - 1e-8) / 100
    : null;
  const breakEvenPrice = fixedCost !== null && variableRate < 100 ? fixedCost / (1 - variableRate / 100) : null;

  return {
    returnCostPerCase, returnPerSigned, adSpend: signedAdSpend, adPerSigned,
    returnRateAtCurrentPrice: rates(returnPerSigned), adRateAtCurrentPrice: rates(adPerSigned),
    suggestedPrice, breakEvenPrice, usingConfiguredAds: adPerSigned === null,
  };
}
