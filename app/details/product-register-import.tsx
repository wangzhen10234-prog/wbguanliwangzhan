"use client";

import { useRef, useState } from "react";
import type { ImportPreview, ImportProduct } from "../_lib/product-register-import";

export function ProductRegisterImport({ storeId, products, blocked, onImported }: {
  storeId: string;
  products: ImportProduct[];
  blocked: string;
  onImported: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [includePricing, setIncludePricing] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [phase, setPhase] = useState<"preview" | "apply" | "idle">("idle");
  const [error, setError] = useState("");
  const busy = phase !== "idle";
  const updateCount = preview?.updates.length ?? 0;

  async function request(pricing: boolean, revision?: string) {
    setPhase(revision ? "apply" : "preview");
    setPreview(null);
    setError("");
    try {
      const response = await fetch("/api/product-costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "importMatchedProducts", expectedStoreId: storeId,
          products, includePricing: pricing, revision,
        }),
        signal: AbortSignal.timeout(35_000),
      });
      const body = await response.json() as ImportPreview & { imported?: number; error?: string };
      if (!response.ok) throw new Error(body.error || "产品资料导入失败");
      if (body.activeStoreId !== storeId) throw new Error("当前店铺已切换，请刷新后重新预览");
      if (!revision) {
        setPreview(body);
        return;
      }
      dialog.current?.close();
      onImported(`已从 1 号店更新 ${body.imported ?? 0} 个商品，${body.unchanged} 个一致，${body.needsReview.length} 个待核对`);
    } catch (reason) {
      setError(reason instanceof Error && reason.name !== "TimeoutError" ? reason.message : "读取超时，请重新预览核对结果");
    } finally {
      setPhase("idle");
    }
  }

  return <>
    <button className="product-match-button" type="button" disabled={Boolean(blocked)} title={blocked || undefined} onClick={() => {
      dialog.current?.showModal();
      void request(includePricing);
    }}>从1号店对应填入</button>
    <dialog ref={dialog} className="product-import-dialog" aria-labelledby="product-import-title" onCancel={(event) => {
      if (busy) event.preventDefault();
    }}>
      <header>
        <h2 id="product-import-title">从 1 号店导入产品详情</h2>
        {preview && <p className="product-import-target">写入店铺 · <b>{preview.targetName}</b></p>}
        <p>按商品更新分类、内部 SKU、规格、尺寸、重量和供货成本。每家店继续使用自己的卖家商品编号、WB 商品 ID、图片和备注。</p>
        <label className="product-import-option"><input type="checkbox" checked={includePricing} disabled={busy} onChange={(event) => {
          setIncludePricing(event.target.checked);
          void request(event.target.checked);
        }} />同时导入操作费、佣金、广告、折扣、退损和目标毛利率</label>
      </header>
      <div className="product-import-results">
        {busy && <p role="status">{phase === "apply" ? "正在写入本店产品表…" : "正在核对商品和变更字段…"}</p>}
        {error && <p className="product-import-error" role="alert">{error}</p>}
        {preview && <>
          <p role="status"><b>{preview.updates.length} 个待更新</b> · {preview.unchanged} 个一致 · {preview.needsReview.length} 个待核对</p>
          {preview.updates.length > 0 && <details open>
            <summary>本次变更明细</summary>
            <ul>{preview.updates.map((row) => <li key={row.nmId}>
              <b>{row.sellerSku} ← {row.sourceSellerSku}</b>
              <span>{row.changes.map((change) => `${change.label} ${change.previous ?? "空"} → ${change.next}`).join("、")}</span>
            </li>)}</ul>
          </details>}
          {preview.needsReview.length > 0 && <details open={!preview.updates.length}>
            <summary>待核对商品</summary>
            <ul>{preview.needsReview.map((row) => <li key={row.nmId}><b>{row.sellerSku}</b><span>{row.reason}</span></li>)}</ul>
          </details>}
        </>}
      </div>
      <footer>
        <button type="button" className="product-match-button" disabled={busy} onClick={() => dialog.current?.close()}>关闭</button>
        {error ? <button type="button" className="sheet-save-button" disabled={busy} onClick={() => void request(includePricing)}>重新预览</button>
          : <button type="button" className="sheet-save-button" disabled={busy || !updateCount} onClick={() => preview && void request(includePricing, preview.revision)}>确认导入{updateCount > 0 && `（${updateCount} 个）`}</button>}
      </footer>
    </dialog>
  </>;
}
