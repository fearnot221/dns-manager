import { zoneCategory } from "@/lib/dns/zone-category";
import { maxTransferRecords } from "./assignment-schema";
import { currentRecordStatus, recordStatuses, recordStatusLabel, type RecordStatus } from "./record-status";
import { matchesDnsRecord } from "@/lib/dns/search";
import type { InventoryRecord } from "./types";

export type RecordStatusFilter = RecordStatus | "ALL" | "UNSET";
export const statusFilterOptions = [
  { value: "ALL", label: "全部狀態" },
  { value: "UNSET", label: recordStatusLabel(null) },
  ...recordStatuses.map(value => ({ value, label: recordStatusLabel(value) })),
];
export function matchesRecordStatus(status: string | null | undefined, filter: RecordStatusFilter) {
  return filter === "ALL" || (currentRecordStatus(status) ?? "UNSET") === filter;
}
export type InventoryGroup = "applicantName" | "applicantUnit" | "purpose" | "zoneName";
export type InventoryFilter = "all" | "unassigned" | "unreviewed" | "reviewed" | "missing";

/** View-only filtering; callers supply records already authorized by the server. */
export function groupInventory(records: InventoryRecord[], group: InventoryGroup, status: InventoryFilter, query: string, recordStatus: RecordStatusFilter = "ALL") {
  const groups = new Map<string, InventoryRecord[]>();
  for (const record of records) {
    const owner = record.ownership;
    if (!matchesRecordStatus(owner.recordStatus, recordStatus)) continue;
    if (status === "unassigned" && owner.unitId) continue;
    if (status === "unreviewed" && owner.inspections.length) continue;
    if (status === "reviewed" && !owner.inspections.length) continue;
    if (status === "missing" && [owner.applicantName, owner.applicantUnit, owner.purpose].every((value) => value.trim())) continue;
    if (!matchesDnsRecord(query, record.recordName, record.zoneName, [record.zoneName, record.recordType, record.content, owner.applicantName, owner.applicantEmail, owner.applicantUnit, owner.applicantExtension, owner.purpose, recordStatusLabel(owner.recordStatus)])) continue;
    const key = (group === "zoneName" ? record.zoneName : owner[group]).trim() || "尚未填寫";
    const bucket = groups.get(key);
    if (bucket) bucket.push(record); else groups.set(key, [record]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, "zh-TW", { numeric: true }));
}

/** Keep the primary departments first; other domain tabs retain alphabetical order. */
export function compareInventoryDomains(a: string, b: string) {
  const priority = (name: string) => {
    const domain = name.toLowerCase().replace(/\.$/, "");
    if (domain === "ee.ncu.edu.tw") return 0;
    if (domain === "ce.ncu.edu.tw") return 1;
    return 2;
  };
  return priority(a) - priority(b) || a.localeCompare(b);
}

export function transferSelection<T extends { id: string; zoneName: string; inspectionLocked: boolean }>(visible: T[], selected: T[]) {
  const selectedIds = new Set(selected.map(record => record.id));
  const eligible = visible.filter(record => !record.inspectionLocked && zoneCategory(record.zoneName) === "forward");
  const remaining = eligible.filter(record => !selectedIds.has(record.id));
  const allSelected = eligible.length > 0 && !remaining.length;
  const exceedsLimit = selected.length + remaining.length > maxTransferRecords;
  const canToggle = eligible.length > 0 && !exceedsLimit;
  function toggle() {
    if (!canToggle) return selected;
    if (!allSelected) return [...selected, ...remaining];
    const ids = new Set(eligible.map(record => record.id));
    return selected.filter(record => !ids.has(record.id));
  }
  return { selectedIds, allSelected, partial: !allSelected && remaining.length < eligible.length, exceedsLimit, canToggle, toggle };
}
