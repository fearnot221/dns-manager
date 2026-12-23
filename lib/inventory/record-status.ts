import { z } from "zod";

export const recordStatuses = ["IN_USE", "DEPRECATED"] as const;
export type RecordStatus = typeof recordStatuses[number];
export const recordStatusLabels: Record<RecordStatus, string> = { IN_USE: "使用中", DEPRECATED: "棄用" };
export const recordStatusSchema = z.enum(recordStatuses).nullable().optional();
export function currentRecordStatus(status?: string | null) {
  if (status === "RESERVED" || status === "DISABLED") return "DEPRECATED";
  return recordStatuses.find(value => value === status);
}
export function inspectionHistoryLabel(status?: string | null) {
  if (status === "RESERVED") return "保留";
  if (status === "DISABLED") return "停用";
  return recordStatusLabel(status);
}
export function recordStatusLabel(status?: string | null) {
  const current = currentRecordStatus(status);
  return current ? recordStatusLabels[current] : "未設定";
}
export const deprecatedRecordNotice = "設為「棄用」的紀錄，將由機房端於清查後刪除。";
