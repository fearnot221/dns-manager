import { lockDnsZone } from "@/lib/dns/lock";
import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db/client";
import { ApiError } from "@/lib/api/respond";
import { isGlobalAdmin } from "@/lib/auth/owner";
import type { Actor } from "@/lib/dns/types";
import { powerdns } from "@/lib/powerdns/client";
import { zoneCategory } from "@/lib/dns/zone-category";
import { lockActiveUser, lockUnit, requireActiveUnit, requireUnitDatabase } from "@/lib/units/service";
import type { AssignmentInput } from "./assignment-schema";
import { connectionScope, pendingInspectionIds, recordId } from "./service";

/** Transfer ownership only. DNS values and inspection history stay intact. */
export async function assignRecordUnit(actor: Actor, input: AssignmentInput) {
  if (!isGlobalAdmin(actor)) throw new ApiError("只有系統管理員可以指派 DNS 所屬單位。", 403);
  requireUnitDatabase();
  const batch = "records" in input;
  if (batch && input.sourceUnitId === input.unitId) throw new ApiError("請選擇其他目標單位。", 400);
  const versions = new Map((batch ? input.records : [input]).map(r => [r.id, r.expectedUpdatedAt]));
  if (batch && versions.size !== input.records.length) throw new ApiError("請勿重複選取紀錄。", 400);
  try {
    return await db.$transaction(async (tx) => {
      await lockActiveUser(tx, actor.id);
      const source = batch ? input.sourceUnitId : (await tx.dnsRecordMetadata.findUnique({ where: { id: input.id } }))?.unitId;
      for (const id of [...new Set(source ? [source, input.unitId] : [input.unitId])].sort()) await lockUnit(tx, id);
      await requireActiveUnit(tx, input.unitId);
      if (batch) await requireActiveUnit(tx, input.sourceUnitId);
      const unit = await tx.dnsUnit.findUniqueOrThrow({ where: { id: input.unitId }, select: { name: true } });
      const records = batch ? await tx.dnsRecordMetadata.findMany({
        where: { id: { in: [...versions.keys()] }, unitId: input.sourceUnitId },
      }) : [input];
      if (records.length !== versions.size) throw new ApiError("來源單位的 DNS 歸屬已變更，請重新載入。", 409);
      const scope = await connectionScope();
      const zones = [...new Set(records.map(r => r.zoneName))].sort();
      for (const name of zones) {
        if (zoneCategory(name) !== "forward") throw new ApiError("清查指派僅適用於一般網域。", 400);
        if (records.some(r => r.zoneName === name && r.id !== recordId(scope, r))) throw new ApiError("DNS 連線已變更，請重新載入。", 409);
        await lockDnsZone(tx, name, scope);
      }
      const locked = batch ? await pendingInspectionIds(tx, scope, zones) : new Set<string>();
      const assignment = { unitId: input.unitId, applicantUnit: unit.name, updatedBy: actor.email };
      for (const zoneName of zones) {
        const zone = await powerdns.getZone(zoneName);
        for (const record of records.filter(r => r.zoneName === zoneName)) {
          const { id, recordName, recordType, content } = record;
          if (locked.has(id)) throw new ApiError("選取的 DNS 有待審核申請，無法轉移。", 409);
          await tx.$queryRaw`SELECT "id" FROM "DnsRecordMetadata" WHERE "id" = ${id} FOR UPDATE`;
          const current = await tx.dnsRecordMetadata.findUnique({ where: { id } });
          if ((current?.updatedAt.toISOString() ?? null) !== versions.get(id) || current?.unitId !== source) throw new ApiError("歸屬資料已更新，請重新載入後再指派。", 409);
          if (!zone.rrsets.some(rrset => rrset.name === recordName && rrset.type === recordType && rrset.records.some(value => value.content === content))) throw new ApiError("此解析值已不存在，請重新載入。", 409);
          const saved = await tx.dnsRecordMetadata.upsert({ where: { id }, create: { id, zoneName, recordName, recordType, content, ...assignment }, update: { ...assignment, updatedAt: new Date() } });
          await tx.auditLog.create({ data: { dnsScope: scope, userId: actor.id, userEmail: actor.email, zone: zoneName, recordName, recordType, action: "ASSIGN_DNS_UNIT", success: true, oldValue: { recordId: id, content, unitId: current?.unitId ?? null, applicantUnit: current?.applicantUnit ?? "" }, newValue: { recordId: id, content, unitId: saved.unitId, applicantUnit: saved.applicantUnit } } });
        }
      }
      return { success: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && (["P2034", "P2002"].includes(error.code) || error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code)))) throw new ApiError("歸屬資料同時被更新，請重新載入後再指派。", 409);
    throw error;
  }
}
