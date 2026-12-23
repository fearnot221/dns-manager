"use client";
import { InspectionStatusField } from "./inspection-status-field";
import { inspectionHistoryLabel } from "@/lib/inventory/record-status";
import { ContactPicker } from "@/components/units/contact-picker";
import { useFormDraft, type FormDrafts } from "@/lib/client/form-draft";
import { useResource } from "@/lib/client/use-resource";
import { Select } from "@/components/ui/select";
import { ResourceError } from "@/components/ui/resource-error";
import { PersonName } from "@/components/ui/person-name";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { apiRequest, jsonRequest } from "@/lib/client/api";
import type { InventoryRecord } from "@/lib/inventory/types";
import { inspectionEventLabel } from "@/lib/inspection-events/model";

export function OwnershipDialog({ drafts, record, inspection = false, canDeleteInspections = false, onClose, onSaved }: { drafts?: FormDrafts; record: InventoryRecord; inspection?: boolean; systemAdmin?: boolean; canDeleteInspections?: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const [pending, setPending] = useState(false); const [error, setError] = useState(""); const sending = useRef(false);
  const errorId = useId();
  const owner = record.ownership;
  const draftKey = JSON.stringify([owner.id, owner.updatedAt, record.zoneName, record.recordName, record.recordType, record.content]);
  const { attachForm, onChange: captureDraft, clear: clearDraft } = useFormDraft(drafts, draftKey);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  async function removeInspection(id: string) {
    if (sending.current || !canDeleteInspections || !window.confirm("確定刪除此筆清查紀錄？")) return;
    sending.current = true; setPending(true); setError("");
    try {
      await apiRequest(`/api/inventory/inspections/${encodeURIComponent(id)}`, jsonRequest("DELETE", { recordId: owner.id, expectedUpdatedAt: owner.updatedAt }));
      toast.success("已刪除清查紀錄"); await onSaved();
    } catch (error) { setError(error instanceof Error ? error.message : "刪除失敗，請重試。"); }
    finally { sending.current = false; setPending(false); }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (sending.current) return; sending.current = true; setPending(true); setError("");
    const data = new FormData(event.currentTarget);
    const inspecting = inspection && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "inspect-and-metadata";
    try {
      await apiRequest("/api/inventory", jsonRequest("PUT", { id: owner.id, zoneName: record.zoneName, recordName: record.recordName, recordType: record.recordType, content: record.content, expectedUpdatedAt: owner.updatedAt, mode: inspecting ? "inspect-and-metadata" : "metadata", ...(inspecting ? { recordStatus: data.get("recordStatus") || null } : {}), note: inspecting ? data.get("note") : "", applicantName: data.get("applicantName"), applicantEmail: data.get("applicantEmail"), applicantUnit: data.get("applicantUnit"), applicantExtension: data.get("applicantExtension"), purpose: data.get("purpose") }));
      clearDraft();
      toast.success(inspecting ? "已儲存歸屬資料並新增清查紀錄。" : "已儲存歸屬資料，DNS 解析內容未變更。"); await onSaved();
    } catch (error) { setError(error instanceof Error ? error.message : "儲存失敗，請重試。"); }
    finally { sending.current = false; setPending(false); }
  }
  if (owner.inspectionLocked) return <Dialog title="清查與歸屬資料" description="此解析值有待審核申請，審核結束前僅供查看。" onClose={onClose}>
    <div className="modal-body">
      <div className="review-record"><strong>{record.recordName}</strong><span>{record.recordType} · {record.zoneName}</span><code>{record.content}</code></div>
      <p>所屬單位：{owner.unitName || owner.applicantUnit || "尚未指派"}</p>
      <p>聯絡人：{[owner.applicantName, owner.applicantEmail, owner.applicantExtension].filter(Boolean).join(" · ") || "—"}</p>
      <p>用途：{owner.purpose || "—"}</p>
      <InspectionHistory record={record} />
    </div>
  </Dialog>;
  return <Dialog title={inspection ? "DNS 清查" : "DNS 歸屬資料"} pending={pending} onClose={onClose}>
    <form ref={attachForm} onChange={captureDraft} onSubmit={submit} aria-describedby={error ? errorId : undefined}><fieldset disabled={pending} className="dialog-fields"><div className="modal-body">
      <div className="review-record"><strong>{record.recordName}</strong><span>{record.recordType} · {record.zoneName}</span><code>{record.content}</code></div>
      {inspection && <div><p className="description">所屬單位：{owner.unitId ? owner.unitName || owner.applicantUnit : "尚未指派"}</p></div>}
      <h3>歸屬資料</h3>
      <ContactPicker />
      <div className="field-grid four"><label>申請人姓名<input name="applicantName" defaultValue={owner.applicantName} maxLength={100} /></label><label>申請人電子郵件<input name="applicantEmail" type="email" defaultValue={owner.applicantEmail} /></label><label>申請單位<input name="applicantUnit" defaultValue={owner.applicantUnit} maxLength={200} /></label><label>單位分機<input name="applicantExtension" defaultValue={owner.applicantExtension} maxLength={30} /></label></div>
      <label>用途<textarea name="purpose" defaultValue={owner.purpose} maxLength={1000} rows={3} /></label>
      {owner.updatedAt && <p className="description">最近更新：{new Date(owner.updatedAt).toLocaleString("zh-TW")} · {owner.updatedByName || (owner.updatedBy.endsWith("@accounts.invalid") ? "未提供姓名" : owner.updatedBy)}</p>}
      {inspection && <>
        <h3>記錄清查</h3>
        <InspectionStatusField status={owner.recordStatus} drafts={drafts} draftKey={draftKey} />
        <label>清查備註<textarea name="note" maxLength={2000} placeholder="例如：已與使用單位確認，服務持續使用中。" rows={3} /></label>
      </>}
      <InspectionHistory record={record} onDelete={canDeleteInspections ? removeInspection : undefined} />
      {error && <div id={errorId} ref={errorRef} tabIndex={-1} className="form-error" role="alert">{error}</div>}
    </div><div className="modal-foot"><button type="button" className="button" onClick={onClose}>取消</button><button type="submit" name="action" value="metadata" className={inspection ? "button" : "button primary"}>{pending ? "處理中…" : "儲存歸屬資料"}</button>{inspection && <button type="submit" name="action" value="inspect-and-metadata" className="button primary">{pending ? "處理中…" : "儲存並記錄清查"}</button>}</div></fieldset></form></Dialog>;
}

function InspectionHistory({ record, onDelete }: { record: InventoryRecord; onDelete?: (id: string) => Promise<void> }) {
  return (<section className="inspection-history"><h3>歷次清查 <span>（{record.ownership.inspections.length}）</span></h3>{record.ownership.inspections.length ? <ol>{record.ownership.inspections.map((item) => <li key={item.id}><strong>{new Date(item.inspectedAt).toLocaleString("zh-TW")}</strong><PersonName name={item.inspectorName} email={item.inspectorEmail} studentId={item.inspectorStudentId} /><p>{inspectionEventLabel(item)}</p><p>狀態：{inspectionHistoryLabel(item.recordStatus)}</p><p>{item.note || "未填備註"}</p>{onDelete && <button type="button" className="button danger" aria-label={`刪除 ${new Date(item.inspectedAt).toLocaleString("zh-TW")} 的清查紀錄`} onClick={() => void onDelete(item.id)}>刪除</button>}</li>)}</ol> : <p className="description">尚無清查紀錄。</p>}</section>);
}

export function UnitAssignmentDialog({ record, onClose, onSaved }: { record: InventoryRecord; onClose: () => void; onSaved: () => Promise<void> }) {
  const resource = useResource<{ units: { id: string; name: string; status: string }[] }>("/api/units");
  const units = (resource.data?.units ?? []).filter((unit) => unit.status === "APPROVED");
  const [unitId, setUnitId] = useState(record.ownership.unitId ?? "");
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const helpId = useId();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const selected = units.find((unit) => unit.id === unitId);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  return <Dialog title="指派單位" pending={pending} onClose={onClose}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (sending.current || !selected || resource.loading || resource.error) return;
      sending.current = true; setPending(true); setError("");
      try {
        await apiRequest("/api/inventory/assignment", jsonRequest("PUT", { id: record.ownership.id, zoneName: record.zoneName, recordName: record.recordName, recordType: record.recordType, content: record.content, expectedUpdatedAt: record.ownership.updatedAt, unitId }));
        toast.success(`已指派給「${selected.name}」`);
        await onSaved();
      } catch (caught) { setError(caught instanceof Error ? caught.message : "指派失敗，請重新嘗試。"); }
      finally { sending.current = false; setPending(false); }
    }}><fieldset className="dialog-fields" disabled={pending}><div className="modal-body">
      <div className="review-record"><strong>{record.recordName}</strong><span>{record.recordType} · {record.zoneName}</span><code>{record.content}</code></div>
      <p className="description">目前所屬單位：{record.ownership.unitId ? record.ownership.unitName || record.ownership.applicantUnit : "尚未指派"}</p>
      {resource.loading ? <p role="status">正在載入可指派的單位…</p> : resource.error ? <ResourceError message={resource.error} retry={resource.reload} /> : units.length ? <label>指派給單位<Select aria-label="指派給單位" required value={unitId} onChange={setUnitId} aria-invalid={!!error} aria-describedby={`${helpId}${error ? ` ${errorId}` : ""}`} options={[{ value: "", label: "請選擇單位", disabled: true }, ...units.map((unit) => ({ value: unit.id, label: unit.name }))]} /></label> : <p role="status">目前沒有已啟用的單位，請先至「單位管理」建立單位。</p>}
      <p id={helpId} className="field-help">{record.ownership.unitId && unitId && record.ownership.unitId !== unitId ? "改派後，原單位將無法存取此紀錄，其待審變更申請也無法再核准。" : unitId && unitId === record.ownership.unitId ? "此筆 DNS 已屬於選取的單位，無須再次指派。" : ""}</p>
      {error && <p id={errorId} ref={errorRef} tabIndex={-1} className="form-error" role="alert">{error}</p>}
    </div><div className="modal-foot"><button type="button" className="button" onClick={onClose}>取消</button><button type="submit" className="button primary" disabled={pending || resource.loading || !!resource.error || !selected || unitId === record.ownership.unitId}>{pending ? "指派中…" : "確認指派單位"}</button></div></fieldset></form>
  </Dialog>;
}
