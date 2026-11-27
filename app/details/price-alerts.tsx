"use client";

import { useEffect, useMemo, useState } from "react";
import {
  collectPriceAlerts, parsePriceBaselines, priceAlertStorageKey, roundPrice, seedPriceBaselines,
  TARGET_PRICE_GAP_CNY, type PriceBaselines, type ProductPriceQuote,
} from "../_lib/product-price-alerts";

const fieldNames = { formula: "表内最终售价", advice: "账单建议售价", estimate: "估算建议售价" };
const showMoney = (value: number) => `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function PriceAlerts({ storeId, quotes, loading, liveUpdated, priceWarning, refreshing, onRefresh, onLocate }: {
  storeId: string;
  quotes: ProductPriceQuote[];
  loading: boolean;
  liveUpdated: string;
  priceWarning: string;
  refreshing: boolean;
  onRefresh: () => void;
  onLocate: (nmId: number) => void;
}) {
  const key = priceAlertStorageKey(storeId);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<"all" | "changes" | "loss">("all");
  const [baseline, setBaseline] = useState<PriceBaselines>({});
  const [storageReady, setStorageReady] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);

  useEffect(() => {
    function reload() {
      try { setBaseline(parsePriceBaselines(window.localStorage.getItem(key))); }
      catch { setBaseline({}); setStorageFailed(true); }
      setStorageReady(true);
    }
    reload();
    function sync(event: StorageEvent) { if (event.key === key) reload(); }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);

  useEffect(() => {
    if (loading || !storageReady) return;
    const next = seedPriceBaselines(baseline, quotes);
    if (next === baseline) return;
    try { window.localStorage.setItem(key, JSON.stringify(next)); }
    catch { setStorageFailed(true); }
    setBaseline(next);
  }, [baseline, key, loading, quotes, storageReady]);

  const alerts = useMemo(() => collectPriceAlerts(quotes, baseline), [quotes, baseline]);
  const changed = alerts.filter((alert) => alert.changes.length);
  const losses = alerts.filter((alert) => alert.loss);
  const visibleAlerts = filter === "changes" ? changed : filter === "loss" ? losses : alerts;
  const emptyMessage = loading ? "正在核对商品资料…" : !quotes.length ? "暂无已匹配且成本完整的商品。"
    : filter === "changes" ? "暂无待查看的计算价变动。" : filter === "loss" ? "暂无低于保本价的商品。" : "暂无异常价格变动。";

  function acknowledge(alert: (typeof alerts)[number]) {
    const id = String(alert.nmId);
    const reviewed = { ...baseline[id] };
    for (const change of alert.changes) reviewed[change.field] = roundPrice(change.after);
    const next = { ...baseline, [id]: reviewed };
    try { window.localStorage.setItem(key, JSON.stringify(next)); }
    catch { setStorageFailed(true); }
    setBaseline(next);
  }

  return (
    <section className="price-alerts" aria-label="异常价格变动提醒">
      <header>
        <button className="price-alerts-toggle" type="button" aria-expanded={open} aria-controls="product-price-alert-list" onClick={() => setOpen(!open)}>
          <strong>异常价格变动提醒</strong>
          <span className={alerts.length ? "has-alerts" : ""} aria-live="polite">{loading ? "核对中" : `${alerts.length} 个商品`}</span>
          <span className="price-alerts-chevron" aria-hidden="true">{open ? "⌃" : "⌄"}</span>
        </button>
        {changed.length > 0 && <small>{changed.length} 个计算价有变化</small>}
      </header>
      {open && <div id="product-price-alert-list" className="price-alerts-body">
        <div className="price-alerts-controls">
          <div>
            <p>计算价变动精确到分。当前在售价低于保本价，或比目标价低至少 ¥{TARGET_PRICE_GAP_CNY} 时也会提醒。</p>
            <p>多规格商品按最低在售价判断。各店的上次价格记录保存在当前浏览器。{liveUpdated && `WB 售价读取于 ${liveUpdated}。`}</p>
            {priceWarning && <p className="price-alerts-warning" role="status">{priceWarning}</p>}
            {storageFailed && <p className="price-alerts-warning">浏览器中的上次核对记录暂不可用。</p>}
          </div>
          <button type="button" className="product-match-button" disabled={loading || refreshing} onClick={onRefresh}>{refreshing ? "正在读取 WB 售价…" : "同步 WB 售价"}</button>
        </div>
        <div className="price-alert-filters" role="group" aria-label="按提醒类型筛选">
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部提醒 {alerts.length}</button>
          <button type="button" aria-pressed={filter === "changes"} onClick={() => setFilter("changes")}>只看计算价变动 {changed.length}</button>
          <button type="button" aria-pressed={filter === "loss"} onClick={() => setFilter("loss")}>低于保本 {losses.length}</button>
        </div>
        {visibleAlerts.length ? <ul className="price-alerts-list">
          {visibleAlerts.map((alert) => <li key={alert.nmId}>
            <div className="price-alert-product">
              <strong>{alert.sellerSku}</strong>
              <small title={alert.name}>WB {alert.nmId}{alert.dirty && " · 有未保存修改"}</small>
              {alert.loss && <span className="price-alert-badge loss">低于保本价</span>}
              {alert.belowTarget && !alert.loss && <span className="price-alert-badge">低于目标价</span>}
            </div>
            <div className="price-alert-values">
              {alert.changes.map((change) => <p key={change.field}><b>{fieldNames[change.field]}</b> {showMoney(change.before)} → {showMoney(change.after)} <span className={change.delta > 0 ? "increase" : "decrease"}>{change.delta > 0 ? "+" : "−"}{showMoney(Math.abs(change.delta))}</span></p>)}
              <p>在售 {alert.live ? showMoney(alert.live.min) + (alert.live.max !== alert.live.min ? `–${showMoney(alert.live.max)}` : "") : "待核对"} · {alert.advice !== null ? "账单建议" : alert.estimate !== null ? "建议（按已填广告率）" : "表内目标"} {showMoney(alert.target)}{alert.belowTarget && alert.gap !== null && ` · 差 ${showMoney(alert.gap)}`}{alert.loss && alert.breakEven !== null && ` · 保本 ${showMoney(alert.breakEven)}`}</p>
            </div>
            <div className="price-alert-actions">
              <button type="button" onClick={() => onLocate(alert.nmId)}>定位商品</button>
              <a href="https://seller.wildberries.cn/discount-and-prices/main-table" target="_blank" rel="noopener noreferrer">打开 WB 改价 ↗</a>
              {!!alert.changes.length && <button type="button" disabled={alert.dirty} title={alert.dirty ? "保存本行后可标记计算价已查看" : undefined} onClick={() => acknowledge(alert)}>价格变动已查看</button>}
            </div>
          </li>)}
        </ul> : <p className="price-alerts-empty">{emptyMessage}</p>}
      </div>}
    </section>
  );
}
