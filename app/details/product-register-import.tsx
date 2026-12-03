"use client";

import { useEffect, useRef, useState } from "react";
import type { ImportOptions, ImportPair, ImportPreview, ImportProduct } from "../_lib/product-register-import";

type TargetProduct = ImportProduct & { name: string };
type Choice = { id: string; label: string };

function ImportSkuPicker({ label, query, onQuery, value, onChange, options, disabled }: {
  label: string;
  query: string;
  onQuery: (value: string) => void;
  value: string;
  onChange: (value: string) => void;
  options: Choice[];
  disabled: boolean;
}) {
  const needle = query.trim().toLowerCase();
  const visible = options.filter((option) => option.label.toLowerCase().includes(needle));
  return <fieldset className="product-import-picker" disabled={disabled}>
    <legend>{label}</legend>
    <input type="search" value={query} placeholder="搜索商品编码或 SKU" aria-label={`搜索${label}`} onChange={(event) => {
      onQuery(event.target.value);
      onChange("");
    }} />
    <select size={5} aria-label={`选择${label}`} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="" disabled hidden>选择商品</option>
      {visible.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
    {!visible.length && <small>{needle ? "没有符合搜索条件的商品" : "暂无可选商品"}</small>}
  </fieldset>;
}

export function ProductRegisterImport({ storeId, products, blocked, onImported }: {
  storeId: string;
  products: TargetProduct[];
  blocked: string;
  onImported: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const previewSummary = useRef<HTMLParagraphElement>(null);
  const [options, setOptions] = useState<ImportOptions | null>(null);
  const [sourceQuery, setSourceQuery] = useState("");
  const [targetQuery, setTargetQuery] = useState("");
  const [sourceSku, setSourceSku] = useState("");
  const [targetId, setTargetId] = useState("");
  const [pairs, setPairs] = useState<ImportPair[]>([]);
  const [includePricing, setIncludePricing] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [phase, setPhase] = useState<"sources" | "preview" | "apply" | "idle">("idle");
  const [error, setError] = useState("");
  const busy = phase !== "idle";
  const updateCount = preview?.updates.length ?? 0;
  const alreadyPaired = new Set(pairs.map((pair) => pair.nmId));
  const sourceChoices = (options?.sources ?? []).map((source) => ({
    id: source.sellerSku,
    label: [source.sellerSku, source.internalSku, source.specification].filter(Boolean).join(" · "),
  }));
  const targetChoices = products.filter((product) => !alreadyPaired.has(product.nmId)).map((product) => ({
    id: String(product.nmId),
    label: [product.sellerSku, product.name].filter(Boolean).join(" · "),
  }));

  useEffect(() => {
    if (preview) previewSummary.current?.scrollIntoView({ block: "nearest" });
  }, [preview]);

  async function request<T>(payload: object) {
    const response = await fetch("/api/product-costs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, expectedStoreId: storeId }),
      signal: AbortSignal.timeout(35_000),
    });
    const body = await response.json() as T & { activeStoreId?: string; error?: string };
    if (!response.ok) throw new Error(body.error || "产品资料导入失败");
    if (body.activeStoreId !== storeId) throw new Error("当前店铺已切换，请刷新后重新选择");
    return body;
  }

  function updatePairs(next: ImportPair[]) {
    setPairs(next);
    setPreview(null);
    setError("");
  }

  function addPair() {
    const target = products.find((product) => String(product.nmId) === targetId);
    if (!sourceSku || !target || alreadyPaired.has(target.nmId)) return;
    updatePairs([...pairs, { sourceSellerSku: sourceSku, sellerSku: target.sellerSku, nmId: target.nmId }]);
    setSourceSku("");
    setTargetId("");
    setSourceQuery("");
    setTargetQuery("");
  }

  async function loadSources() {
    setPhase("sources");
    setError("");
    try {
      setOptions(await request<ImportOptions>({ action: "listImportSources" }));
    } catch (reason) {
      setError(reason instanceof Error && reason.name !== "TimeoutError" ? reason.message : "来源 SKU 读取超时，请重试");
    } finally {
      setPhase("idle");
    }
  }

  function open() {
    setOptions(null);
    setSourceQuery("");
    setTargetQuery("");
    setSourceSku("");
    setTargetId("");
    updatePairs([]);
    setIncludePricing(false);
    dialog.current?.showModal();
    void loadSources();
  }

  async function inspectPairs(revision?: string) {
    if (!pairs.length) return;
    setPhase(revision ? "apply" : "preview");
    setPreview(null);
    setError("");
    try {
      const body = await request<ImportPreview & { imported?: number }>({
        action: "importMatchedProducts", pairs, includePricing, revision,
      });
      if (!revision) {
        setPreview(body);
        return;
      }
      dialog.current?.close();
      onImported(`已从 1 号店导入 ${body.imported ?? 0} 个选定商品，${body.unchanged} 个一致，${body.needsReview.length} 个待核对`);
    } catch (reason) {
      setError(reason instanceof Error && reason.name !== "TimeoutError" ? reason.message : "请求超时，请重新预览核对结果");
    } finally {
      setPhase("idle");
    }
  }

  return <>
    <button className="product-match-button" type="button" disabled={Boolean(blocked)} title={blocked || undefined} onClick={open}>从1号店对应填入</button>
    <dialog ref={dialog} className="product-import-dialog" aria-labelledby="product-import-title" onCancel={(event) => {
      if (busy) event.preventDefault();
    }}>
      <header>
        <h2 id="product-import-title">从 1 号店导入产品详情</h2>
        {options && <p className="product-import-target">写入店铺 · <b>{options.targetName}</b></p>}
        <p>分别选中来源 SKU 和目标 SKU，再添加到导入列表。</p>
      </header>
      <div className="product-import-results">
        {busy && <p role="status">{phase === "sources" ? "正在读取 1 号店 SKU…" : phase === "apply" ? "正在写入所选商品…" : "正在核对所选配对…"}</p>}
        {error && <p className="product-import-error" role="alert">{error}</p>}
        {options && <>
          <div className="product-import-pickers">
            <ImportSkuPicker label="1 号店来源 SKU" query={sourceQuery} onQuery={setSourceQuery} value={sourceSku} onChange={setSourceSku} options={sourceChoices} disabled={busy} />
            <ImportSkuPicker label="本店目标 SKU" query={targetQuery} onQuery={setTargetQuery} value={targetId} onChange={setTargetId} options={targetChoices} disabled={busy} />
          </div>
          <div className="product-import-add">
            <label className="product-import-option"><input type="checkbox" checked={includePricing} disabled={busy} onChange={(event) => {
              setIncludePricing(event.target.checked);
              setPreview(null);
              setError("");
            }} />同时导入操作费、佣金、广告、折扣、退损和目标毛利率</label>
            <button type="button" className="product-match-button" disabled={busy || !sourceSku || !targetId} onClick={addPair}>添加配对</button>
          </div>
          <h3 aria-live="polite">已选配对（{pairs.length}）</h3>
          {pairs.length > 0 && <ul className="product-import-pairs">{pairs.map((pair) => <li key={pair.nmId}>
            <b>{pair.sourceSellerSku} → {pair.sellerSku}</b>
            <button type="button" aria-label={`移除 ${pair.sellerSku} 的配对`} disabled={busy} onClick={() => updatePairs(pairs.filter((entry) => entry.nmId !== pair.nmId))}>移除</button>
          </li>)}</ul>}
        </>}
        {preview && <>
          <p ref={previewSummary} role="status"><b>{updateCount} 个待更新</b> · {preview.unchanged} 个一致 · {preview.needsReview.length} 个待核对</p>
          {updateCount > 0 && <details open>
            <summary>所选商品变更明细</summary>
            <ul>{preview.updates.map((row) => <li key={row.nmId}>
              <b>{row.sourceSellerSku} → {row.sellerSku}</b>
              <span>{row.changes.map((change) => `${change.label} ${change.previous ?? "空"} → ${change.next}`).join("、")}</span>
            </li>)}</ul>
          </details>}
          {preview.needsReview.length > 0 && <details open>
            <summary>待核对商品</summary>
            <ul>{preview.needsReview.map((row) => <li key={row.nmId}><b>{row.sellerSku}</b><span>{row.reason}</span></li>)}</ul>
          </details>}
        </>}
      </div>
      <footer>
        <button type="button" className="product-match-button" disabled={busy} onClick={() => dialog.current?.close()}>关闭</button>
        {!options && error && <button type="button" className="sheet-save-button" disabled={busy} onClick={() => void loadSources()}>重新读取 SKU</button>}
        {options && !preview && <button type="button" className="sheet-save-button" disabled={busy || !pairs.length} onClick={() => void inspectPairs()}>预览所选商品</button>}
        {preview && <button type="button" className="sheet-save-button" disabled={busy || !updateCount} onClick={() => void inspectPairs(preview.revision)}>确认导入（{updateCount} 个）</button>}
      </footer>
    </dialog>
  </>;
}
