import type { RRSet } from "@/lib/dns/types";
import { rrsetHash } from "@/lib/dns/rrset";

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
  return value;
}
// PostgreSQL JSONB reorders object keys; compare values, not serialization order.
export function unitRRSetHash(value: RRSet | undefined) { return rrsetHash(value ? ordered({ ...value, comments: value.comments ?? [] }) as RRSet : undefined); }

export function replaceUnitValue(before: RRSet, oldContent: string, content: string, ttl = before.ttl): RRSet {
  if (!before.records.some((record) => record.content === oldContent)) throw new Error("原始解析值已不存在。");
  if (oldContent !== content && before.records.some((record) => record.content === content)) throw new Error("新解析值已存在，不能覆蓋其他紀錄。");
  return { ...before, ttl, records: before.records.map((record) => record.content === oldContent ? { ...record, content } : record) };
}
export function unitChangeState(current: RRSet | undefined, before: RRSet, after: RRSet | undefined) {
  if (unitRRSetHash(current) === unitRRSetHash(before)) return "READY";
  if (unitRRSetHash(current) === unitRRSetHash(after)) return "APPLIED";
  return "CONFLICT";
}

// Ignore ordering, TTL and comments only when deleting. Preserve disabled flags.
export function sameDnsValues(a: RRSet, b: RRSet) {
  const values = (set: RRSet) => set.records.map(r => JSON.stringify([r.content, r.disabled])).sort();
  return a.name === b.name && a.type === b.type && JSON.stringify(values(a)) === JSON.stringify(values(b));
}

export function deleteUnitValue(before: RRSet, content: string): RRSet | undefined {
  if (!before.records.some((record) => record.content === content)) throw new Error("原始解析值已不存在。");
  const records = before.records.filter((record) => record.content !== content);
  return records.length ? { ...before, records } : undefined;
}
