import { defaultMailConfig } from "@/lib/mail/model";
import { mailSettingsKey } from "@/lib/mail/settings";
import * as auditService from "@/lib/audit/service";
import { DELETE as deleteDnsZone } from "@/app/api/zones/[zone]/route";
import { prepareApplication } from "@/lib/requests/application";
import { PUT as saveOwnership } from "@/app/api/inventory/route";
import { createDataAccount } from "@/lib/users/create";
import { spawnSync } from "node:child_process";
import { changeInspectionEvent } from "@/lib/inspection-events/service";
import { taipeiDate } from "@/lib/inspection-events/model";
import { GET as contactOptions } from "@/app/api/users/contacts/route";
import { POST as createAccount } from "@/app/api/users/route";
import { syncDnsHistory } from "@/lib/dns/history-sync";
import { GET as dnsHistory } from "@/app/api/dns-history/route";
import { POST as createDnsRecord, PATCH as updateDnsRecord, DELETE as deleteDnsRecord } from "@/app/api/zones/[zone]/records/route";
import { PowerDNSError } from "@/lib/powerdns/errors";
import { lockDnsZone } from "@/lib/dns/lock";
/** Opt-in: UNIT_TEST_DATABASE_URL must point at a disposable local dns_units_test DB. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/session", () => ({ requireActor: vi.fn(), AuthError: class extends Error {} }));
vi.mock("@/lib/db/client", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { db: new PrismaClient({ datasourceUrl: process.env.UNIT_TEST_DATABASE_URL || "postgresql://unused@127.0.0.1:1/unused" }) };
});
vi.mock("@/lib/powerdns/settings", () => ({ connectionEnvironment: async () => ({ PDNS_MOCK: "true" }) }));
vi.mock("@/lib/powerdns/client", () => ({ powerdns: { getZone: vi.fn(), replaceRRSet: vi.fn(), deleteRRSet: vi.fn(), deleteZone: vi.fn() } }));
import { requireActor } from "@/lib/auth/session";
import { PATCH as patchUser } from "@/app/api/users/[id]/route";
import { manageAllowlist } from "@/lib/units/allowlist";
import { enrollAllowlistedUser } from "@/lib/units/enroll";
import { deleteInspection } from "@/lib/inventory/inspections";
import { assignRecordUnit } from "@/lib/inventory/assignment";
import { describeRecords, saveInventory } from "@/lib/inventory/service";
import { memberWorkspaces } from "@/lib/units/workspace";
import { db } from "@/lib/db/client";
import { powerdns } from "@/lib/powerdns/client";
import { addUnitMember, createUnit as createUnitService, listUnits, manageUnit, unitAccess, assignUnitManager, editUnit, updateUnitProfile } from "@/lib/units/service";
import { inspectUnitRecord, requestUnitChange, unitDetail } from "@/lib/units/records";
import { hashPassword } from "@/lib/auth/password";
import { saveDeletionPassword, assertDeletionPassword, deletionProtectionStatus } from "@/lib/security/deletion-protection";
import { reviewUnitRequest } from "@/lib/units/review";
import { saveApplication } from "@/lib/requests/save-application";
import { recordId } from "@/lib/inventory/service";
import type { Actor, Zone } from "@/lib/dns/types";
import { rrsetHash } from "@/lib/dns/rrset";
import { removeUser } from "@/lib/users/remove";
import { assertApplicationPolicy, saveApplicationPolicy, readApplicationPolicy } from "@/lib/requests/policy";

const createUnit = (...args: Parameters<typeof createUnitService>) => {
  args[5] ??= { location: "E1-213", extension: "1234", advisor: "" };
  return createUnitService(...args);
};
const url = process.env.UNIT_TEST_DATABASE_URL;
let zone: Zone;
let creator: Actor, viewer: Actor, editor: Actor, outsider: Actor, admin: Actor;
let unitId: string;
const httpRequest = () => new Request("http://localhost/api/dns-requests", { method: "POST" });
async function account(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${crypto.randomUUID()}@unit-test.invalid`, globalRole: role, studentId: crypto.randomUUID() } });
  return { id: user.id, studentId: user.studentId, email: user.email, globalRole: role, zoneRoles: {} };
}
async function sourceRecord() {
  const source = { zoneName: zone.name, recordName: `${unitId}.example.com.`, recordType: "A", content: "192.0.2.1" };
  const id = recordId("local-mock", source);
  await db.dnsRecordMetadata.upsert({ where: { id }, create: { ...source, id, unitId, updatedBy: admin.email }, update: { unitId } });
  zone.rrsets = [{ name: source.recordName, type: "A", ttl: 300, records: [{ content: source.content, disabled: false }, { content: "192.0.2.99", disabled: false }], comments: [{ content: "preserve" }] }];
  return { id, expectedHash: rrsetHash(zone.rrsets[0]) };
}
async function removeMembers(id = unitId, actor = admin) {
  const members = await db.unitMember.findMany({ where: { unitId: id } });
  for (const member of members) await manageUnit(actor, id, { action: "member", userId: member.userId, role: null });
}
const changeInput = (source: { id: string; expectedHash: string }) => ({ recordId: source.id, expectedHash: source.expectedHash, content: "192.0.2.10", purpose: "服務搬遷" });

describe.skipIf(!url)("units with real PostgreSQL and isolated fake PowerDNS", () => {
  beforeAll(async () => {
    const target = new URL(url!);
    if (!["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/dns_units_test") throw new Error("Use a disposable localhost dns_units_test database only");
    vi.stubEnv("DATABASE_URL", url!);
    await db.systemSetting.upsert({ where: { key: "dns-deletion-protection" }, create: { key: "dns-deletion-protection", value: { passwordHash: await hashPassword("test-delete-password") } }, update: { value: { passwordHash: await hashPassword("test-delete-password") } } });
  });
  afterAll(async () => { await db.$disconnect(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.clearAllMocks();
    await db.systemSetting.deleteMany({ where: { key: "dns-application-policy" } });
    zone = { id: "example.com.", name: "example.com.", kind: "Native", serial: 1, dnssec: false, rrsets: [] };
    vi.mocked(powerdns.getZone).mockImplementation(async () => structuredClone(zone));
    vi.mocked(powerdns.replaceRRSet).mockImplementation(async (_name, rrset) => { zone.rrsets = [structuredClone(rrset)]; });
    vi.mocked(powerdns.deleteRRSet).mockImplementation(async (_zone, name, type) => { zone.rrsets = zone.rrsets.filter((r) => r.name !== name || r.type !== type); });
    [creator, viewer, editor, outsider, admin] = await Promise.all([account(), account(), account(), account(), account("ADMIN")]);
    const created = await createUnit(admin, `test-${crypto.randomUUID()}`, creator.studentId!);
    unitId = created.unit.id;
    await manageAllowlist(creator, unitId, viewer.studentId!);
    await manageAllowlist(creator, unitId, editor.studentId!);
    await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: "EDITOR" });
  });
  it("stores unit profiles, limits edits to managers, and audits changes", async () => {
    const profile = { location: "E1-213", extension: "01234", advisor: "王老師" };
    const created = await createUnit(admin, `profile-${crypto.randomUUID()}`, creator.studentId!, "", "電機系／系辦", profile);
    expect(created.unit).toMatchObject(profile);
    const id = created.unit.id;
    await manageAllowlist(creator, id, editor.studentId!);
    for (const actor of [editor, outsider]) await expect(updateUnitProfile(actor, id, profile)).rejects.toMatchObject({ status: 403 });
    await updateUnitProfile(creator, id, { ...profile, location: "E1-214" });
    expect((await unitDetail(creator, id, "manage")).unit).toMatchObject({ ...profile, location: "E1-214" });
    expect((await listUnits(editor)).find((unit) => unit.id === id)).toMatchObject({ extension: "01234" });
    expect(await db.auditLog.findFirst({ where: { action: "UPDATE_DNS_UNIT_PROFILE", userId: creator.id } })).toMatchObject({ oldValue: expect.objectContaining(profile), newValue: expect.objectContaining({ ...profile, location: "E1-214" }) });
    await expect(updateUnitProfile(admin, id, { location: "", extension: "", advisor: "" })).rejects.toThrow();
    await updateUnitProfile(admin, id, profile);
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(updateUnitProfile(admin, id, profile)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: creator.id }, data: { disabled: true } });
    await expect(updateUnitProfile(creator, id, profile)).rejects.toMatchObject({ status: 403 });
  });

  it("atomically edits identity and required profile fields while preserving manager permissions", async () => {
    const source = await sourceRecord();
    const profile = { name: `renamed-${unitId}`, department: "通訊系／資通組", location: "E1-214", extension: "01234", advisor: "王老師" };
    const before = await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } });
    const history = await db.dnsRecordRequest.create({ data: { userId: editor.id, unitId, applicantUnit: before.name, zoneName: zone.name, recordName: "history.example.com.", recordType: "A", content: "192.0.2.55", ttl: 300 } });
    for (const identity of [{ name: profile.name }, { department: profile.department }]) await expect(updateUnitProfile(creator, unitId, { location: profile.location, extension: profile.extension, advisor: profile.advisor, ...identity })).rejects.toMatchObject({ status: 403 });
    expect(await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).toEqual(before);
    await updateUnitProfile(admin, unitId, profile);
    expect(await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).toMatchObject(profile);
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ applicantUnit: profile.name });
    expect(await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: history.id } })).toMatchObject({ applicantUnit: before.name });
    const other = await createUnit(admin, `other-${unitId}`);
    await expect(updateUnitProfile(admin, unitId, { ...profile, name: other.unit.name, location: "不得部分更新" })).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).toMatchObject(profile);
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
    await updateUnitProfile(admin, unitId, { ...profile, location: "E1-215" });
    expect(await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).toMatchObject({ location: "E1-215" });
    await expect(updateUnitProfile(creator, unitId, { location: "E1-216", extension: "01234", advisor: "" })).rejects.toMatchObject({ status: 403 });
    await expect(createUnitService(admin, `invalid-${unitId}`)).rejects.toThrow();
    await expect(updateUnitProfile(admin, unitId, { location: "  ", extension: "", advisor: "" })).rejects.toThrow();
  });

  it("lets unit managers edit optional notes without clearing notes omitted by older clients", async () => {
    const profile = { location: "E1-213", extension: "1234", advisor: "" };
    await updateUnitProfile(creator, unitId, { ...profile, note: "  聯絡時間與用途  " });
    expect((await unitDetail(creator, unitId, "manage")).unit.note).toBe("聯絡時間與用途");
    await updateUnitProfile(admin, unitId, profile);
    expect((await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).note).toBe("聯絡時間與用途");
    await updateUnitProfile(creator, unitId, { ...profile, note: "" });
    expect((await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).note).toBe("");
    expect(await db.auditLog.findFirst({ where: { action: "UPDATE_DNS_UNIT_PROFILE", userId: creator.id, newValue: { path: ["note"], equals: "" } } })).toMatchObject({ oldValue: expect.objectContaining({ note: "聯絡時間與用途" }), newValue: expect.objectContaining({ note: "" }) });
  });

  async function claimInput() {
    const source = await sourceRecord();
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId: null } });
    const input = prepareApplication({ operation: "CLAIM", unitId, applicantName: "歸屬申請人", applicantEmail: "contact@example.com", applicantUnit: "不信任的名稱", applicantExtension: "1234", records: [{ zoneName: zone.name, name: zone.rrsets[0].name, type: "A", content: "192.0.2.1", ttl: 60, purpose: "實驗室網站", notes: "已確認仍在使用" }] }, [zone.name]);
    return { source, input };
  }
  async function submitClaim() {
    const { source, input } = await claimInput();
    const result = await saveApplication(editor, input, httpRequest());
    const item = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: result.applicationId } });
    return { source, input, item };
  }
  it("locks an untracked value during a claim and unlocks it on cancellation", async () => {
    const { source, input } = await claimInput();
    await db.dnsRecordMetadata.delete({ where: { id: source.id } });
    const result = await saveApplication(editor, input, httpRequest());
    const [record] = await describeRecords(admin, zone.name, zone.rrsets);
    expect(record.ownership.inspectionLocked).toBe(true);
    const form = { ...record, ...record.ownership, expectedUpdatedAt: null, mode: "metadata" as const, note: "" };
    await expect(saveInventory(admin, form)).rejects.toThrow("待審核");
    await db.dnsRecordRequest.updateMany({ where: { applicationId: result.applicationId }, data: { status: "CANCELLED" } });
    await saveInventory(admin, form);
  });
  it("approves ownership atomically with inspection history, preserving all live DNS values", async () => {
    const { source, item } = await submitClaim();
    const before = structuredClone(zone);
    expect(item).toMatchObject({ operation: "CLAIM", status: "PENDING", ttl: 300 });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
    const saved = await reviewUnitRequest(admin, item.id, "APPROVE", "確認歸屬");
    expect(saved.status).toBe("APPROVED");
    const detail = await unitDetail(editor, unitId);
    expect(detail.records[0]).toMatchObject({ id: source.id, applicantName: "歸屬申請人", applicantEmail: "contact@example.com", purpose: "實驗室網站" });
    expect(detail.records[0].inspections).toHaveLength(1);
    expect(detail.records[0].inspections[0].note).toContain(item.id);
    expect(detail.records[0].inspections[0].note).toContain("確認歸屬");
    expect(zone).toEqual(before);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    await expect(reviewUnitRequest(admin, item.id, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(1);
    expect(await db.auditLog.findFirst({ where: { action: "ASSIGN_DNS_UNIT", newValue: { path: ["requestId"], equals: item.id } } })).not.toBeNull();
  });
  it("creates metadata for an untracked value", async () => {
    const { source, input } = await claimInput();
    await db.dnsRecordMetadata.delete({ where: { id: source.id } });
    const result = await saveApplication(editor, input, httpRequest());
    const item = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: result.applicationId } });
    await reviewUnitRequest(admin, item.id, "APPROVE");
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(1);
  });
  it("preserves earlier inspections and snapshots the current status when a tracked value is claimed", async () => {
    const { source, input } = await claimInput();
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { recordStatus: "RESERVED" } });
    const history = await db.dnsInspection.create({ data: { recordId: source.id, inspectorId: admin.id, inspectorEmail: admin.email, inspectorName: "原清查人", note: "既有清查" } });
    const result = await saveApplication(editor, input, httpRequest());
    const item = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: result.applicationId } });
    await reviewUnitRequest(admin, item.id, "APPROVE");
    const inspections = await db.dnsInspection.findMany({ where: { recordId: source.id } });
    expect(inspections).toHaveLength(2);
    expect(inspections).toEqual(expect.arrayContaining([expect.objectContaining({ id: history.id, note: "既有清查" }), expect.objectContaining({ eventClassified: true, recordStatus: "RESERVED" })]));
  });
  it("serializes competing ownership approvals without replacing the winning unit", async () => {
    const { source, input, item } = await submitClaim();
    const second = await createUnit(admin, `claim-${crypto.randomUUID()}`, creator.studentId!);
    const result = await saveApplication(creator, { ...input, unitId: second.unit.id }, httpRequest());
    const other = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: result.applicationId } });
    const results = await Promise.allSettled([reviewUnitRequest(admin, item.id, "APPROVE"), reviewUnitRequest(admin, other.id, "APPROVE")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const winner = (await db.dnsRecordRequest.findMany({ where: { id: { in: [item.id, other.id] }, status: "APPROVED" } }))[0];
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(winner.unitId);
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(1);
    const losingId = winner.id === item.id ? other.id : item.id;
    await expect(reviewUnitRequest(admin, losingId, "APPROVE")).rejects.toMatchObject({ status: 409 });
  });
  it("allows rejection of claims for existing DNS without assigning ownership or recording inspection", async () => {
    const { source, item } = await submitClaim();
    expect((await reviewUnitRequest(admin, item.id, "REJECT", "資料不足")).status).toBe("REJECTED");
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(0);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("requires actual membership even for administrators and permits enrolled admins to apply", async () => {
    const { input } = await claimInput();
    await expect(saveApplication(admin, input, httpRequest())).rejects.toMatchObject({ status: 403 });
    await manageAllowlist(creator, unitId, admin.studentId!);
    expect((await listUnits(admin)).find(u => u.id === unitId)?.canApply).toBe(true);
    await expect(saveApplication(admin, input, httpRequest())).resolves.toMatchObject({ count: 1 });
    const createInput = { ...input, operation: "CREATE" as const, records: [{ ...input.records[0], content: "192.0.2.50" }] };
    await expect(saveApplication(admin, createInput, httpRequest())).resolves.toMatchObject({ count: 1 });
  });
  it("rejects outsiders, duplicate claims, missing values and already assigned values", async () => {
    const { source, input } = await claimInput();
    await expect(saveApplication(outsider, input, httpRequest())).rejects.toMatchObject({ status: 403 });
    await expect(saveApplication(editor, { ...input, records: [{ ...input.records[0], content: "192.0.2.250" }] }, httpRequest())).rejects.toMatchObject({ status: 409 });
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId } });
    await expect(saveApplication(editor, input, httpRequest())).rejects.toMatchObject({ status: 409 });
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId: null } });
    await saveApplication(editor, input, httpRequest());
    await expect(saveApplication(editor, input, httpRequest())).rejects.toMatchObject({ status: 409 });
  });
  it.each(["missing", "metadata", "ownership", "membership", "disabled", "scope"])("blocks stale claim approval after %s changes", async (change) => {
    const { source, item } = await submitClaim();
    if (change === "missing") zone.rrsets = [];
    if (change === "metadata") await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { purpose: "已更新", updatedAt: new Date(Date.now() + 1000) } });
    if (change === "ownership") await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId } });
    if (change === "membership") await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: null });
    if (change === "disabled") await db.user.update({ where: { id: editor.id }, data: { disabled: true } });
    if (change === "scope") await db.dnsRecordRequest.update({ where: { id: item.id }, data: { connectionScope: "another-server" } });
    await expect(reviewUnitRequest(admin, item.id, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: item.id } })).status).toBe("PENDING");
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(0);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });
  it("prevents unit administrators and delegated zone administrators from reviewing ownership claims", async () => {
    const { item } = await submitClaim();
    await expect(reviewUnitRequest(creator, item.id, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await expect(reviewUnitRequest({ ...outsider, zoneRoles: { [zone.name]: "ADMIN" } }, item.id, "APPROVE")).rejects.toMatchObject({ status: 403 });
  });
  it("persists unit notes and exposes saved ownership and assignment in DNS history", async () => {
    const created = await createUnit(admin, `notes-${crypto.randomUUID()}`, undefined, "單位測試備註");
    expect((await unitDetail(admin, created.unit.id, "manage")).unit.note).toBe("單位測試備註");
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "CREATE_DNS_UNIT", newValue: { path: ["id"], equals: created.unit.id } } })).newValue).toMatchObject({ note: "單位測試備註" });
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    vi.mocked(requireActor).mockResolvedValue(admin);
    const response = await saveOwnership(new Request("http://localhost/api/inventory", { method: "PUT", headers: { Origin: "http://localhost", "Content-Type": "application/json" }, body: JSON.stringify({ id: before.id, zoneName: before.zoneName, recordName: before.recordName, recordType: before.recordType, content: before.content, expectedUpdatedAt: before.updatedAt.toISOString(), mode: "metadata", applicantName: "更新聯絡人", purpose: "更新用途" }) }));
    expect(response.status).toBe(200);
    const saved = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    await assignRecordUnit(admin, { ...saved, expectedUpdatedAt: saved.updatedAt.toISOString(), unitId: created.unit.id });
    const history = await (await dnsHistory(new Request(`http://localhost/api/dns-history?zone=${zone.name}&name=${before.recordName}&type=A`))).json();
    expect(history.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: "OWNERSHIP", ownership: expect.objectContaining({ after: expect.objectContaining({ applicantName: "更新聯絡人" }) }) }),
      expect.objectContaining({ operation: "ASSIGNMENT", legacyScope: false, ownership: expect.objectContaining({ after: expect.objectContaining({ unitId: created.unit.id }) }) }),
    ]));
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(0);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("creates non-login data accounts, scopes contact options and rejects activation and admin grants", async () => {
    vi.mocked(requireActor).mockResolvedValue(admin);
    const input = { name: "資料聯絡人", email: "contact@example.com", unitId, note: "填入用" };
    const response = await createAccount(new Request("http://localhost/api/users", { method: "POST", headers: { Origin: "http://localhost" }, body: JSON.stringify(input) }));
    expect(response.status).toBe(201);
    const { user } = await response.json();
    expect(user).toMatchObject({ dataOnly: true, email: input.email, disabled: true, globalRole: "USER" });
    expect(user.passwordHash).toBeUndefined();
    const stored = await db.user.findUniqueOrThrow({ where: { id: user.id }, include: { accounts: true } });
    expect(stored).toMatchObject({ passwordHash: null, disabled: true, accounts: [], studentId: null });
    for (const body of [{ disabled: false }, { globalRole: "ADMIN" }]) {
      expect((await patchUser(new Request("http://localhost/api/users/" + user.id, { method: "PATCH", headers: { Origin: "http://localhost" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: user.id }) })).status).toBe(409);
    }
    vi.mocked(requireActor).mockResolvedValue(editor);
    expect((await (await contactOptions()).json()).contacts).toContainEqual(expect.objectContaining({ id: user.id, name: input.name, email: input.email }));
    vi.mocked(requireActor).mockResolvedValue(outsider);
    expect((await (await contactOptions()).json()).contacts).not.toContainEqual(expect.objectContaining({ id: user.id }));
    await expect(createDataAccount(editor, input)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(createDataAccount(admin, input)).rejects.toMatchObject({ status: 403 });
  });
  it("deduplicates concurrent PowerDNS synchronization and retains the initial snapshot after updates", async () => {
    await sourceRecord();
    await Promise.all([syncDnsHistory(zone.name, "local-mock", zone.rrsets), syncDnsHistory(zone.name, "local-mock", zone.rrsets)]);
    const where = { zone: zone.name, recordName: zone.rrsets[0].name, action: "SYNC_RECORD" };
    expect(await db.auditLog.count({ where })).toBe(1);
    const first = await db.auditLog.findFirstOrThrow({ where });
    zone.rrsets[0].ttl = 600;
    await syncDnsHistory(zone.name, "local-mock", zone.rrsets);
    expect(await db.auditLog.findFirstOrThrow({ where })).toEqual(first);
  });
  it("retains durable DNS history through create, update, deletion and recreation", async () => {
    vi.mocked(requireActor).mockResolvedValue(admin);
    const name = `${unitId}.example.com.`;
    const ctx = { params: Promise.resolve({ zone: zone.name }) };
    const mutate = (method: string, body: unknown) => new Request("http://localhost/api/zones/example.com./records", { method, headers: { Origin: "http://localhost", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const created = await createDnsRecord(mutate("POST", { name, type: "A", content: "192.0.2.1", ttl: 300 }), ctx);
    expect(created.status).toBe(200);
    const updated = await updateDnsRecord(mutate("PATCH", { name, type: "A", contents: ["192.0.2.2"], ttl: 600, expectedHash: (await created.json()).hash, deletionPassword: "test-delete-password" }), ctx);
    expect(updated.status).toBe(200);
    const deleted = await deleteDnsRecord(mutate("DELETE", { name, type: "A", expectedHash: (await updated.json()).hash, deletionPassword: "test-delete-password" }), ctx);
    expect(deleted.status).toBe(200);
    const historyRequest = () => dnsHistory(new Request(`http://localhost/api/dns-history?zone=${zone.name}&name=${name}&type=A`));
    const removedHistory = await (await historyRequest()).json();
    expect(removedHistory.total).toBe(4);
    expect(removedHistory.events[0]).toMatchObject({ operation: "DELETE", after: null, legacyScope: false });
    expect((await createDnsRecord(mutate("POST", { name, type: "A", content: "192.0.2.3", ttl: 300 }), ctx)).status).toBe(200);
    const history = await (await historyRequest()).json();
    expect(history.total).toBe(5);
    expect(history.events.map((event: { operation: string }) => event.operation)).toEqual(["CREATE", "DELETE", "UPDATE", "CREATE", "SYNC"]);
    vi.mocked(requireActor).mockResolvedValue(outsider);
    expect((await historyRequest()).status).toBe(404);
  });
  it("includes approved unit changes with their PowerDNS connection scope", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    vi.mocked(requireActor).mockResolvedValue(admin);
    const response = await dnsHistory(new Request(`http://localhost/api/dns-history?zone=${zone.name}&name=${unitId}.example.com.&type=A`));
    const history = await response.json();
    expect(history.total).toBe(2);
    expect(history.events[0]).toMatchObject({ operation: "UPDATE", legacyScope: false, before: { records: expect.arrayContaining([{ content: "192.0.2.1", disabled: false }]) }, after: { records: expect.arrayContaining([{ content: "192.0.2.10", disabled: false }]) } });
  });
  it("requires a fresh deletion password for approvals and persists throttling across rollbacks", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: source.expectedHash, purpose: "退役" });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE")).rejects.toMatchObject({ status: 403 });
    for (let i = 0; i < 5; i++) await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "wrong-password")).rejects.toMatchObject({ status: 403 });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 429 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("PENDING");
    await reviewUnitRequest(admin, pending.id, "REJECT");
  });
  it("serializes concurrent password changes and shares persistent attempt limits", async () => {
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    const status = await deletionProtectionStatus();
    const input = { password: "test-delete-password", confirmation: "test-delete-password", expectedUpdatedAt: status.updatedAt };
    const results = await Promise.allSettled([saveDeletionPassword(owner, input), saveDeletionPassword(owner, input)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    const failures = await Promise.allSettled(Array.from({ length: 7 }, () => assertDeletionPassword(admin, "incorrect")));
    expect(failures.filter((result) => result.status === "rejected" && result.reason.status === 403)).toHaveLength(5);
    expect(failures.filter((result) => result.status === "rejected" && result.reason.status === 429)).toHaveLength(2);
    const stored = await db.systemSetting.findUniqueOrThrow({ where: { key: "dns-deletion-protection" } });
    expect(JSON.stringify(stored.value)).not.toContain("test-delete-password");
  });
  it("renames units and current ownership while preserving requests and enforcing unique names", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    const original = await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } });
    await editUnit(admin, unitId, { action: "rename", name: " Renamed-" + unitId + " " });
    expect((await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } })).name).toBe("Renamed-" + unitId);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).applicantUnit).toBe("Renamed-" + unitId);
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).applicantUnit).toBe(original.applicantUnit);
    const other = await createUnit(admin, "Other-" + unitId, creator.studentId!);
    await expect(editUnit(admin, unitId, { action: "rename", name: other.unit.name })).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it.each([false, true])("blocks deletion with members, including disabled accounts (%s)", async (disabled) => {
    if (disabled) await db.user.updateMany({ where: { id: { in: [creator.id, viewer.id, editor.id] } }, data: { disabled: true } });
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toThrow("仍有 3 位成員");
    expect(await db.unitMember.count({ where: { unitId } })).toBe(3);
    expect(await db.unitAllowlist.count({ where: { unitId } })).toBe(3);
    expect(await db.auditLog.count({ where: { action: "DELETE_DNS_UNIT", userId: admin.id } })).toBe(0);
  });
  it.each(["member", "allowlist"])("only current system admins can remove the last manager through %s", async (method) => {
    const remove = (actor: Actor) => method === "member"
      ? manageUnit(actor, unitId, { action: "member", userId: creator.id, role: null })
      : manageAllowlist(actor, unitId, creator.studentId!, true);
    await expect(remove(creator)).rejects.toMatchObject({ status: 409 });
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(remove(admin)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "ADMIN" } });
    await remove(admin);
    expect(await db.unitMember.count({ where: { unitId, role: "ADMIN" } })).toBe(0);
    expect(await db.unitAllowlist.count({ where: { unitId, userId: creator.id } })).toBe(0);
    await enrollAllowlistedUser(creator.id);
    expect(await db.unitMember.count({ where: { unitId, userId: creator.id } })).toBe(0);
    await assignUnitManager(admin, unitId, editor.studentId!);
    expect(await unitAccess(editor, unitId, "manage")).toBe("ADMIN");
  });
  it.each([undefined, "   "])("creates an empty unit and later assigns a manager (%s)", async (studentId) => {
    const name = "empty-" + crypto.randomUUID();
    const created = await createUnit(admin, name, studentId);
    expect(await db.unitMember.count({ where: { unitId: created.unit.id } })).toBe(0);
    expect(await db.unitAllowlist.count({ where: { unitId: created.unit.id } })).toBe(0);
    await assignUnitManager(admin, created.unit.id, creator.studentId!);
    expect(await unitAccess(creator, created.unit.id, "manage")).toBe("ADMIN");
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(createUnit(admin, name + "-revoked")).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "ADMIN", disabled: true } });
    await expect(createUnit(admin, name + "-disabled")).rejects.toMatchObject({ status: 403 });
  });
  it("deletes an unused unit after removing memberships, retaining users and audit", async () => {
    await removeMembers();
    await editUnit(admin, unitId, { action: "delete" });
    expect(await db.dnsUnit.findUnique({ where: { id: unitId } })).toBeNull();
    expect(await db.unitMember.count({ where: { unitId } })).toBe(0);
    expect(await db.unitAllowlist.count({ where: { unitId } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: creator.id } })).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "DELETE_DNS_UNIT", userId: admin.id } })).toBe(1);
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toMatchObject({ status: 404 });
    expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });
  it("blocks live DNS but retains closed requests when deleting an empty unit", async () => {
    const source = await sourceRecord();
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toMatchObject({ status: 409 });
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, pending.id, "REJECT");
    expect(await db.unitMember.count({ where: { unitId } })).toBe(3);
    await removeMembers();
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toThrow("仍有 DNS 解析值");
    zone.rrsets = [];
    await editUnit(admin, unitId, { action: "delete" });
    expect(await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ unitId: null, status: "REJECTED" });
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ unitId: null });
  });
  it("deletes a unit after a direct DNS deletion, retaining record inspections and retired task snapshots", async () => {
    const source = await sourceRecord();
    const inspected = await inspectUnitRecord(viewer, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "歷史清查" });
    const unit = await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } });
    const snapshot = { unitId, unitName: "historical-name", content: "192.0.2.1" };
    const tasks = await Promise.all(["PENDING", "COMPLETED", "CANCELLED"].map((status) => db.inspectionTask.create({ data: { recordId: source.id, unitId, createdBy: admin.id, status, snapshot } })));
    vi.mocked(requireActor).mockResolvedValue(admin);
    const response = await deleteDnsRecord(new Request("http://localhost/api/zones/example.com/records", { method: "DELETE", headers: { Origin: "http://localhost" }, body: JSON.stringify({ name: zone.rrsets[0].name, type: "A", content: "192.0.2.1", expectedHash: source.expectedHash, deletionPassword: "test-delete-password" }) }), { params: Promise.resolve({ zone: zone.name }) });
    expect(response.status).toBe(200);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
    vi.mocked(powerdns.replaceRRSet).mockClear();
    await removeMembers();
    await editUnit(admin, unitId, { action: "delete" });
    expect(await db.dnsUnit.findUnique({ where: { id: unitId } })).toBeNull();
    expect(await db.dnsInspection.findUniqueOrThrow({ where: { id: inspected.id } })).toMatchObject({ recordId: source.id, note: "歷史清查" });
    for (const task of tasks) expect(await db.inspectionTask.findUniqueOrThrow({ where: { id: task.id } })).toEqual({ ...task, unitId: null, archivedUnitId: unitId, archivedUnitName: unit.name });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: "DELETE_DNS_UNIT", userId: admin.id } })).toMatchObject({ oldValue: { id: unitId, recordIds: [], inspectionTaskIds: expect.arrayContaining(tasks.map((task) => task.id)) } });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });
  it("keeps exactly one live or archived inspection recipient and requires an archived name", async () => {
    const source = await sourceRecord();
    const base = { recordId: source.id, createdBy: admin.id, status: "PENDING", snapshot: {} };
    for (const invalid of [{}, { unitId, userId: viewer.id }, { unitId, archivedUnitId: unitId, archivedUnitName: "歷史單位" }, { archivedUnitId: unitId }]) {
      await expect(db.inspectionTask.create({ data: { ...base, ...invalid } })).rejects.toThrow();
    }
    const userTask = await db.inspectionTask.create({ data: { ...base, userId: viewer.id } });
    const archivedTask = await db.inspectionTask.create({ data: { ...base, archivedUnitId: unitId, archivedUnitName: "歷史單位" } });
    expect(userTask.userId).toBe(viewer.id);
    expect(archivedTask).toMatchObject({ userId: null, unitId: null, archivedUnitId: unitId });
  });
  it("deletes a unit after an approved last-value deletion and preserves the approved application", async () => {
    const source = await sourceRecord();
    zone.rrsets[0].records.pop();
    const pending = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: rrsetHash(zone.rrsets[0]), purpose: "退役" });
    const before = await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } });
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    await removeMembers();
    await editUnit(admin, unitId, { action: "delete" });
    const after = await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } });
    expect(after).toMatchObject({ status: "APPROVED", unitId: null, applicantUnit: before.applicantUnit, expectedRRSet: before.expectedRRSet, sourceRecordId: source.id });
    expect(await db.dnsUnit.findUnique({ where: { id: unitId } })).toBeNull();
  });
  it("blocks pending applications even after their DNS value is removed", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    zone.rrsets = [];
    await removeMembers();
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toThrow("待審核申請");
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).unitId).toBe(unitId);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
    expect(await db.unitMember.count({ where: { unitId } })).toBe(0);
  });
  it.each(["offline", "scope", "disabled-live"])("fails closed for %s DNS without unlinking history", async (scenario) => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, pending.id, "REJECT");
    if (scenario === "offline") vi.mocked(powerdns.getZone).mockRejectedValueOnce(new PowerDNSError("offline", 503));
    if (scenario === "scope") await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { id: "other-scope-" + source.id } });
    if (scenario === "disabled-live") zone.rrsets[0].records[0].disabled = true;
    await removeMembers();
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toMatchObject({ status: scenario === "offline" ? 503 : 409 });
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).unitId).toBe(unitId);
    expect(await db.dnsRecordMetadata.count({ where: { unitId } })).toBe(1);
    expect(await db.unitMember.count({ where: { unitId } })).toBe(0);
  });
  it("allows a confirmed deleted Zone and fills missing historical unit names", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, pending.id, "REJECT");
    const unit = await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } });
    await db.dnsRecordRequest.update({ where: { id: pending.id }, data: { applicantUnit: null } });
    vi.mocked(powerdns.getZone).mockRejectedValueOnce(new PowerDNSError("Zone not found", 404));
    await removeMembers();
    await editUnit(admin, unitId, { action: "delete" });
    expect(await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ unitId: null, applicantUnit: unit.name });
  });
  it("does not detach DNS ownership while another application writer holds the zone lock", async () => {
    const source = await sourceRecord();
    zone.rrsets = [];
    await removeMembers();
    let release!: () => void, acquired!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const writer = db.$transaction(async (tx) => { await lockDnsZone(tx, zone.name, "local-mock"); acquired(); await gate; });
    await ready;
    try { await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toMatchObject({ status: 409 }); }
    finally { release(); await writer; }
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
    await editUnit(admin, unitId, { action: "delete" });
  });
  it("lets the verified Logto owner manage units with a stored USER role", async () => {
    await db.user.update({ where: { id: outsider.id }, data: { logtoName: "115502532" } });
    await db.account.create({ data: { userId: outsider.id, type: "oauth", provider: "logto", providerAccountId: crypto.randomUUID() } });
    const owner: Actor = { ...outsider, globalRole: "SUPER_ADMIN", portalIdentifier: "115502532" };
    await editUnit(owner, unitId, { action: "rename", name: "Owner-" + unitId });
    const created = await createUnit(owner, "Owner-created-" + unitId, creator.studentId!);
    await assignUnitManager(owner, created.unit.id, editor.studentId!);
    await removeMembers(created.unit.id, owner);
    await editUnit(owner, created.unit.id, { action: "delete" });
    expect(await db.dnsUnit.findUnique({ where: { id: created.unit.id } })).toBeNull();
    await db.user.update({ where: { id: owner.id }, data: { disabled: true } });
    await expect(editUnit(owner, unitId, { action: "delete" })).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: owner.id }, data: { disabled: false } });
    await db.account.deleteMany({ where: { userId: owner.id } });
    await expect(editUnit(owner, unitId, { action: "delete" })).rejects.toMatchObject({ status: 403 });
    await expect(createUnit(owner, "Forbidden-" + unitId, creator.studentId!)).rejects.toMatchObject({ status: 403 });
    expect(await db.dnsUnit.findUnique({ where: { id: unitId } })).not.toBeNull();
  });
  it("rejects unit managers, zone admins, disabled and revoked system admins for unit edits", async () => {
    for (const actor of [creator, { ...outsider, zoneRoles: { "example.com.": "ADMIN" as const } }]) {
      for (const input of [{ action: "delete" as const }, { action: "rename" as const, name: "Forbidden" }]) await expect(editUnit(actor, unitId, input)).rejects.toMatchObject({ status: 403 });
    }
    await db.user.update({ where: { id: admin.id }, data: { disabled: true } });
    await expect(editUnit(admin, unitId, { action: "delete" })).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: admin.id }, data: { disabled: false, globalRole: "USER" } });
    await expect(editUnit(admin, unitId, { action: "rename", name: "Forbidden" })).rejects.toMatchObject({ status: 403 });
  });
  it("lets a system admin update another admin role while protecting the verified owner", async () => {
    vi.mocked(requireActor).mockResolvedValue(admin);
    const patch = (id: string, body: unknown) => patchUser(new Request("http://localhost/api/users/" + id, { method: "PATCH", headers: { Origin: "http://localhost" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
    expect((await patch(outsider.id, { globalRole: "ADMIN" })).status).toBe(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: outsider.id } })).globalRole).toBe("ADMIN");
    expect((await patch(outsider.id, { globalRole: "USER" })).status).toBe(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: outsider.id } })).globalRole).toBe("USER");
    await db.user.update({ where: { id: outsider.id }, data: { globalRole: "SUPER_ADMIN", logtoName: "115502532" } });
    await db.account.create({ data: { userId: outsider.id, type: "oauth", provider: "logto", providerAccountId: crypto.randomUUID() } });
    for (const input of [{ globalRole: "USER" }, { disabled: true }]) expect((await patch(outsider.id, input)).status).toBe(403);
    expect((await db.user.findUniqueOrThrow({ where: { id: outsider.id } })).globalRole).toBe("SUPER_ADMIN");
    expect((await patch(viewer.id, { globalRole: "SUPER_ADMIN" })).status).toBe(400);
  });
  it.each(["2.0.192.in-addr.arpa.", "8.b.d.0.1.0.0.2.ip6.arpa."])("persists reverse inspection history in PostgreSQL: %s", async (zoneName) => {
    const identity = { zoneName, recordName: `${crypto.randomUUID()}.${zoneName}`, recordType: "PTR", content: "host.example.com." };
    zone = { ...zone, name: zoneName, rrsets: [{ name: identity.recordName, type: "PTR", ttl: 300, records: [{ content: identity.content, disabled: false }] }] };
    const id = recordId("local-mock", identity);
    await saveInventory(admin, { ...identity, id, expectedUpdatedAt: null, mode: "inspect-and-metadata", applicantName: "反解管理人", applicantEmail: "", applicantUnit: "", applicantExtension: "", purpose: "反解", note: "確認" });
    const saved = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id }, include: { inspections: true } });
    expect(saved).toMatchObject({ ...identity, applicantName: "反解管理人", purpose: "反解" });
    expect(saved.inspections).toHaveLength(1); expect(saved.inspections[0]).toMatchObject({ note: "確認", inspectorId: admin.id });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("atomically saves ownership and inspection while preserving the assigned unit and existing history", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const old = await db.dnsInspection.create({ data: { recordId: source.id, inspectorId: admin.id, inspectorName: "Admin", inspectorEmail: admin.email, note: "previous" } });
    const input = { ...before, mode: "inspect-and-metadata" as const, expectedUpdatedAt: before.updatedAt.toISOString(), applicantName: "Updated", purpose: "updated purpose", note: "confirmed" };
    await saveInventory(admin, input);
    const after = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    expect(after).toMatchObject({ unitId, applicantName: "Updated", purpose: "updated purpose", content: before.content });
    expect(after.inspections).toHaveLength(2);
    expect(after.inspections).toEqual(expect.arrayContaining([expect.objectContaining({ id: old.id }), expect.objectContaining({ note: "confirmed", inspectorId: admin.id })]));
    await expect(saveInventory(admin, { ...input, purpose: "stale" })).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(2);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).purpose).toBe("updated purpose");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("deletes only the selected inspection and audits its snapshot without changing DNS or ownership", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const data = { recordId: source.id, inspectorId: admin.id, inspectorName: "Admin", inspectorEmail: admin.email, note: "original" };
    const first = await db.dnsInspection.create({ data });
    const second = await db.dnsInspection.create({ data });
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    const input = { recordId: source.id, expectedUpdatedAt: before.updatedAt.toISOString() };
    for (const actor of [admin, creator, viewer, { ...owner, portalIdentifier: null }, { ...outsider, zoneRoles: { [zone.name]: "ADMIN" as const } }]) await expect(deleteInspection(actor, first.id, input)).rejects.toMatchObject({ status: 403 });
    await expect(deleteInspection(owner, first.id, { ...input, recordId: "f".repeat(64) })).rejects.toMatchObject({ status: 404 });
    await expect(deleteInspection(owner, first.id, { ...input, expectedUpdatedAt: "2000-01-01T00:00:00.000Z" })).rejects.toMatchObject({ status: 409 });
    await deleteInspection(owner, first.id, input);
    const after = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    expect(after).toMatchObject({ unitId: before.unitId, content: before.content, purpose: before.purpose });
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(after.inspections.map((item) => item.id)).toEqual([second.id]);
    expect(await db.auditLog.findFirst({ where: { action: "DELETE_DNS_INSPECTION", userId: admin.id } })).toMatchObject({ oldValue: { id: first.id, note: "original" }, success: true });
    await expect(deleteInspection(owner, first.id, input)).rejects.toMatchObject({ status: 404 });
    await expect(deleteInspection(owner, second.id, input)).rejects.toMatchObject({ status: 409 });
    expect(powerdns.getZone).not.toHaveBeenCalled(); expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("rejects deletion by disabled owners and serializes duplicate deletions", async () => {
    const source = await sourceRecord();
    const record = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const inspection = await db.dnsInspection.create({ data: { recordId: source.id, inspectorId: admin.id, inspectorName: "Admin", inspectorEmail: admin.email, note: "" } });
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    const input = { recordId: source.id, expectedUpdatedAt: record.updatedAt.toISOString() };
    await db.user.update({ where: { id: admin.id }, data: { disabled: true } });
    await expect(deleteInspection(owner, inspection.id, input)).rejects.toMatchObject({ status: 403 });
    expect(await db.dnsInspection.count({ where: { id: inspection.id } })).toBe(1);
    await db.user.update({ where: { id: admin.id }, data: { disabled: false } });
    const results = await Promise.allSettled([deleteInspection(owner, inspection.id, input), deleteInspection(owner, inspection.id, input)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.auditLog.count({ where: { action: "DELETE_DNS_INSPECTION", userId: admin.id } })).toBe(1);
  });
  it("uses actual memberships for workspaces and restricts management data without calling DNS", async () => {
    expect((await memberWorkspaces(creator)).map((unit) => unit.id)).toEqual([unitId]);
    expect(await memberWorkspaces(admin)).toEqual([]);
    expect(await memberWorkspaces(outsider)).toEqual([]);
    await sourceRecord();
    await expect(unitDetail(viewer, unitId, "manage")).rejects.toMatchObject({ status: 403 });
    await expect(unitDetail(editor, unitId, "manage")).rejects.toMatchObject({ status: 403 });
    expect((await unitDetail(creator, unitId, "manage")).members).toHaveLength(3);
    expect((await unitDetail(admin, unitId, "manage")).allowlist).toHaveLength(3);
    expect(powerdns.getZone).toHaveBeenCalledWith(zone.name);
    expect((await unitDetail(admin, unitId, "manage")).records.map((record) => record.content)).toEqual(["192.0.2.1"]);
    vi.mocked(powerdns.getZone).mockRejectedValueOnce(new Error("offline"));
    const unavailable = await unitDetail(admin, unitId, "manage");
    expect(unavailable.members).toHaveLength(3); expect(unavailable.recordsError).toContain("暫時無法取得");
  });
  it("transfers selected DNS values atomically with source, version and pending checks", async () => {
    const source = await sourceRecord();
    const second = { zoneName: zone.name, recordName: zone.rrsets[0].name, recordType: "A", content: "192.0.2.99" };
    await db.dnsRecordMetadata.create({ data: { ...second, id: recordId("local-mock", second), unitId, updatedBy: admin.email } });
    const target = await createUnit(admin, `transfer-${crypto.randomUUID()}`, outsider.studentId!);
    const records = (await unitDetail(editor, unitId)).records.map(({ id, expectedUpdatedAt }) => ({ id, expectedUpdatedAt }));
    expect(records).toHaveLength(2);
    const input = { sourceUnitId: unitId, unitId: target.unit.id, records };
    await expect(assignRecordUnit(creator, input)).rejects.toMatchObject({ status: 403 });
    await expect(assignRecordUnit(admin, { ...input, unitId })).rejects.toMatchObject({ status: 400 });
    await expect(assignRecordUnit(admin, { ...input, records: [records[0], records[0]] })).rejects.toMatchObject({ status: 400 });
    await expect(assignRecordUnit(admin, { ...input, records: [records[0], { ...records[1], expectedUpdatedAt: new Date(0).toISOString() }] })).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsRecordMetadata.count({ where: { unitId } })).toBe(2);
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await expect(assignRecordUnit(admin, input)).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "REJECT", "取消變更");
    await assignRecordUnit(admin, input);
    expect(await db.dnsRecordMetadata.count({ where: { unitId: target.unit.id, applicantUnit: target.unit.name } })).toBe(2);
    expect(await db.auditLog.count({ where: { action: "ASSIGN_DNS_UNIT", userId: admin.id } })).toBe(2);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    await expect(assignRecordUnit(admin, input)).rejects.toMatchObject({ status: 409 });
  });
  it("assigns a live DNS value to a unit while preserving history, neighboring records and DNS", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { applicantName: "原申請人", purpose: "原用途" } });
    const inspection = await db.dnsInspection.create({ data: { recordId: source.id, inspectorId: admin.id, inspectorName: "Admin", inspectorEmail: admin.email, note: "原清查" } });
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    const target = await createUnit(admin, `assigned-${crypto.randomUUID()}`, outsider.studentId!);
    const rrsets = structuredClone(zone.rrsets);
    await assignRecordUnit(admin, { ...before, expectedUpdatedAt: before.updatedAt.toISOString(), unitId: target.unit.id });
    const after = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    expect(after).toMatchObject({ unitId: target.unit.id, applicantUnit: target.unit.name, applicantName: "原申請人", purpose: "原用途" });
    expect(after.inspections.map((item) => item.id)).toEqual([inspection.id]);
    expect((await unitDetail(editor, unitId)).records).toEqual([]);
    expect((await unitDetail(outsider, target.unit.id)).records.map((item) => item.content)).toEqual(["192.0.2.1"]);
    expect((await describeRecords(admin, zone.name, zone.rrsets))[0].ownership).toMatchObject({ unitId: target.unit.id, unitName: target.unit.name });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    expect(zone.rrsets).toEqual(rrsets); expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect(await db.inspectionTask.count({ where: { recordId: source.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "ASSIGN_DNS_UNIT", userId: admin.id } })).toBe(1);
  });
  it("creates ownership for an unassigned value and rejects stale reassignment", async () => {
    await sourceRecord();
    const identity = { zoneName: zone.name, recordName: zone.rrsets[0].name, recordType: "A", content: "192.0.2.99" };
    const input = { ...identity, id: recordId("local-mock", identity), expectedUpdatedAt: null, unitId };
    await assignRecordUnit(admin, input);
    expect((await unitDetail(viewer, unitId)).records).toHaveLength(2);
    await expect(assignRecordUnit(admin, input)).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("blocks unauthorized assignment, inactive targets, stale connections and missing DNS values", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const input = { ...before, expectedUpdatedAt: before.updatedAt.toISOString(), unitId };
    for (const actor of [creator, editor, viewer, { ...outsider, zoneRoles: { [zone.name]: "ADMIN" as const } }]) await expect(assignRecordUnit(actor, input)).rejects.toMatchObject({ status: 403 });
    await expect(assignRecordUnit(admin, { ...input, unitId: "missing" })).rejects.toMatchObject({ status: 404 });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
    await expect(assignRecordUnit(admin, input)).rejects.toMatchObject({ status: 403 });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "APPROVED" } });
    await expect(assignRecordUnit(admin, { ...input, id: recordId("other-connection", input), expectedUpdatedAt: null })).rejects.toMatchObject({ status: 409 });
    await expect(assignRecordUnit(admin, { ...input, zoneName: "2.0.192.in-addr.arpa." })).rejects.toMatchObject({ status: 400 });
    zone.rrsets = [];
    await expect(assignRecordUnit(admin, input)).rejects.toMatchObject({ status: 409 });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).updatedAt).toEqual(before.updatedAt);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("serializes competing unit assignments so only one can use the displayed version", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const first = await createUnit(admin, `first-${crypto.randomUUID()}`, outsider.studentId!);
    const second = await createUnit(admin, `second-${crypto.randomUUID()}`, outsider.studentId!);
    const results = await Promise.allSettled([first, second].map((target) => assignRecordUnit(admin, { ...before, expectedUpdatedAt: before.updatedAt.toISOString(), unitId: target.unit.id })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")[0]).toMatchObject({ reason: { status: 409 } });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("only allows system admins to create an effective unit for the specified student", async () => {
    const name = `admin-created-${crypto.randomUUID()}`;
    for (const actor of [outsider, creator, { ...outsider, zoneRoles: { "example.com.": "ADMIN" as const } }]) {
      await expect(createUnit(actor, name, editor.studentId!)).rejects.toMatchObject({ status: 403 });
    }
    expect(await db.dnsUnit.findUnique({ where: { name } })).toBeNull();
    const created = await createUnit({ ...admin, globalRole: "SUPER_ADMIN" }, name, ` ${editor.studentId} `);
    const unit = await db.dnsUnit.findUniqueOrThrow({ where: { id: created.unit.id }, include: { members: true } });
    expect(unit.status).toBe("APPROVED");
    expect(unit.reviewedBy).toBeNull();
    expect(unit.reviewedAt).toBeNull();
    expect(unit.members.map((m) => ({ userId: m.userId, role: m.role }))).toEqual([{ userId: editor.id, role: "ADMIN" }]);
    expect((await db.user.findUniqueOrThrow({ where: { id: editor.id } })).globalRole).toBe("USER");
    expect((await listUnits(editor)).some((u) => u.id === unit.id && u.canApply)).toBe(true);
    await expect(createUnit(admin, name, editor.studentId!)).rejects.toMatchObject({ status: 409 });
  });
  it("rejects disabled, removed and ambiguous student ids without creating units", async () => {
    const target = await account();
    const name = `invalid-manager-${crypto.randomUUID()}`;
    await db.user.update({ where: { id: target.id }, data: { disabled: true } });
    await expect(createUnit(admin, name, target.studentId!)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: target.id }, data: { removedAt: new Date() } });
    await expect(createUnit(admin, name, target.studentId!)).rejects.toMatchObject({ status: 404 });
    const duplicate = await account();
    await db.user.update({ where: { id: duplicate.id }, data: { studentId: creator.studentId } });
    await expect(createUnit(admin, name, creator.studentId!)).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsUnit.findUnique({ where: { name } })).toBeNull();
  });
  it("allows an admin to add managers by student id without changing global roles or other members", async () => {
    for (const actor of [creator, viewer, { ...outsider, zoneRoles: { "example.com.": "ADMIN" as const } }]) {
      await expect(assignUnitManager(actor, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    }
    await assignUnitManager(admin, unitId, ` ${outsider.studentId} `);
    await assignUnitManager(admin, unitId, outsider.studentId!);
    expect(await unitAccess(outsider, unitId, "manage")).toBe("ADMIN");
    expect(await unitAccess(creator, unitId, "manage")).toBe("ADMIN");
    expect((await db.user.findUniqueOrThrow({ where: { id: outsider.id } })).globalRole).toBe("USER");
    await manageUnit(outsider, unitId, { action: "member", userId: viewer.id, role: "EDITOR" });
    expect(await unitAccess(viewer, unitId, "edit")).toBe("EDITOR");
    await assignUnitManager(admin, unitId, viewer.studentId!);
    expect(await unitAccess(viewer, unitId, "manage")).toBe("ADMIN");
    const other = await createUnit(admin, `other-manager-${crypto.randomUUID()}`, editor.studentId!);
    await expect(manageUnit(outsider, other.unit.id, { action: "member", userId: editor.id, role: "EDITOR" })).rejects.toMatchObject({ status: 403 });
    expect(await db.auditLog.count({ where: { userId: admin.id, action: "ASSIGN_UNIT_MANAGER" } })).toBe(3);
  });
  it.each(["create", "assign"])("preassigns an unregistered manager through %s and enrolls once with ADMIN role", async (mode) => {
    const studentId = `future-${crypto.randomUUID()}`;
    const id = mode === "create" ? (await createUnit(admin, `future-unit-${crypto.randomUUID()}`, studentId)).unit.id : unitId;
    if (mode === "assign") {
      await manageAllowlist(creator, id, studentId);
      await assignUnitManager(admin, id, studentId);
      await manageAllowlist(creator, id, studentId);
    }
    expect(await db.unitAllowlist.findUniqueOrThrow({ where: { unitId_studentId: { unitId: id, studentId } } })).toMatchObject({ userId: null, role: "ADMIN" });
    const user = await account();
    await db.user.update({ where: { id: user.id }, data: { studentId } });
    await Promise.all([enrollAllowlistedUser(user.id), enrollAllowlistedUser(user.id)]);
    expect(await db.unitMember.findUniqueOrThrow({ where: { unitId_userId: { unitId: id, userId: user.id } } })).toMatchObject({ role: "ADMIN" });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).globalRole).toBe("USER");
  });
  it("revokes pending manager access before registration", async () => {
    const studentId = `revoked-${crypto.randomUUID()}`;
    await assignUnitManager(admin, unitId, studentId);
    await manageAllowlist(creator, unitId, studentId, true);
    const user = await account();
    await db.user.update({ where: { id: user.id }, data: { studentId } });
    await enrollAllowlistedUser(user.id);
    expect(await db.unitMember.findUnique({ where: { unitId_userId: { unitId, userId: user.id } } })).toBeNull();
  });
  it("rejects invalid manager assignment without changing membership", async () => {
    await db.user.update({ where: { id: outsider.id }, data: { disabled: true } });
    await expect(assignUnitManager(admin, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: outsider.id }, data: { removedAt: new Date() } });
    await expect(assignUnitManager(admin, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 404 });
    const duplicate = await account();
    await db.user.update({ where: { id: duplicate.id }, data: { studentId: viewer.studentId } });
    await expect(assignUnitManager(admin, unitId, viewer.studentId!)).rejects.toMatchObject({ status: 409 });
    expect(await unitAccess(viewer, unitId, "view")).toBe("EDITOR");
    expect(await db.unitMember.count({ where: { unitId } })).toBe(3);
    await expect(assignUnitManager(admin, `missing-${crypto.randomUUID()}`, editor.studentId!)).rejects.toMatchObject({ status: 404 });
  });
  it("keeps legacy inactive units inaccessible without retroactive activation", async () => {
    const pending = await createUnit(admin, `pending-${crypto.randomUUID()}`, outsider.studentId!);
    await db.dnsUnit.update({ where: { id: pending.unit.id }, data: { status: "PENDING" } });
    expect(pending).not.toHaveProperty("passcode");
    expect((await db.dnsUnit.findUniqueOrThrow({ where: { id: pending.unit.id } })).status).toBe("PENDING");
    for (const actor of [outsider, admin]) await expect(unitAccess(actor, pending.unit.id, "edit")).rejects.toMatchObject({ status: 403 });
    await expect(manageAllowlist(outsider, pending.unit.id, viewer.studentId!)).rejects.toMatchObject({ status: 403 });

  });
  it("rejects inactive invitations and submissions, including admin membership bypass", async () => {
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
    await expect(manageAllowlist(creator, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    await expect(assertApplicationPolicy(creator, ["A"], unitId)).rejects.toMatchObject({ status: 403 });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "REJECTED" } });
    expect((await unitDetail(creator, unitId)).canApply).toBe(false);
    await expect(assertApplicationPolicy(creator, ["A"], unitId)).rejects.toMatchObject({ status: 403 });
    await expect(manageAllowlist(creator, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    await expect(assertApplicationPolicy(admin, ["A"])).rejects.toMatchObject({ status: 403 });
  });
  it("blocks approving DNS while its unit is inactive", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 403 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    await reviewUnitRequest(admin, pending.id, "REJECT");
  });
  it("does not accept arbitrary unit ids or legacy personal policy settings", async () => {
    await db.systemSetting.create({ data: { key: "dns-application-policy", value: { allowedTypes: ["A"], ownership: "ANY" } } });
    expect(await readApplicationPolicy()).toMatchObject({ ownership: "UNIT_ONLY", adminOnlyTypes: ["AAAA", "CNAME", "MX", "TXT", "SRV", "CAA", "PTR"] });
    for (const actor of [outsider, admin]) await expect(assertApplicationPolicy(actor, ["A"], unitId)).rejects.toMatchObject({ status: 403 });
    await expect(assertApplicationPolicy(editor, ["A"])).rejects.toMatchObject({ status: 403 });
  });
  it("creates an admin, enrolls as member and hides outsider units", async () => {
    expect(await unitAccess(creator, unitId, "manage")).toBe("ADMIN");
    expect(await unitAccess(viewer, unitId, "view")).toBe("EDITOR");
    expect(await listUnits(outsider)).toEqual([]);
    expect((await unitDetail(viewer, unitId)).allowlist).toEqual([]);
    expect((await unitDetail(creator, unitId)).allowlist).toHaveLength(3);
  });
  it("enforces type and membership rules in application services and detects stale policy edits", async () => {
    const saved = await saveApplicationPolicy({ adminOnlyTypes: ["AAAA"], ownership: "UNIT_ONLY" }, null);
    await expect(assertApplicationPolicy(outsider, ["A"])).rejects.toMatchObject({ status: 403 });
    await expect(assertApplicationPolicy(editor, ["AAAA"], unitId)).rejects.toMatchObject({ status: 403 });
    await expect(assertApplicationPolicy(editor, ["A"], unitId)).resolves.toBeUndefined();
    await expect(saveApplicationPolicy({ adminOnlyTypes: [], ownership: "UNIT_ONLY" }, null)).rejects.toMatchObject({ status: 409 });
    expect((await readApplicationPolicy()).updatedAt).toBe(saved.after.updatedAt);
    const source = await sourceRecord();
    await saveApplicationPolicy({ adminOnlyTypes: ["A", "AAAA", "CNAME", "MX", "TXT", "SRV", "CAA", "PTR"], ownership: "UNIT_ONLY" }, saved.after.updatedAt);
    await expect(requestUnitChange(editor, unitId, changeInput(source))).rejects.toMatchObject({ status: 403 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("restricts account removal and preserves the last unit administrator", async () => {
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    await expect(removeUser(admin, viewer.id)).rejects.toMatchObject({ status: 403 });
    await expect(removeUser(owner, owner.id)).rejects.toMatchObject({ status: 403 });
    await expect(removeUser(owner, creator.id)).rejects.toMatchObject({ status: 409 });
    await expect(removeUser(owner, viewer.id)).resolves.toBeUndefined();
    const removed = await db.user.findUniqueOrThrow({ where: { id: viewer.id } });
    expect(removed.disabled).toBe(true); expect(removed.removedAt).toBeTruthy();
    expect(await db.unitMember.count({ where: { userId: viewer.id } })).toBe(0);
    await enrollAllowlistedUser(viewer.id);
    expect(await db.unitAllowlist.count({ where: { userId: viewer.id } })).toBe(0);
    await expect(unitAccess(viewer, unitId, "view")).rejects.toMatchObject({ status: 403 });
  });
  it("blocks viewer/outsider membership changes and never upgrades a duplicate join", async () => {
    await expect(manageAllowlist(viewer, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    await expect(manageUnit(outsider, unitId, { action: "member", userId: viewer.id, role: "ADMIN" })).rejects.toMatchObject({ status: 403 });
    await manageAllowlist(creator, unitId, editor.studentId!);
    expect(await unitAccess(editor, unitId, "edit")).toBe("EDITOR");
    await expect(unitDetail(outsider, unitId)).rejects.toMatchObject({ status: 403 });
  });
  it("keeps membership management available when PowerDNS is unavailable", async () => {
    await sourceRecord();
    vi.mocked(powerdns.getZone).mockRejectedValue(new Error("offline"));
    const detail = await unitDetail(creator, unitId);
    expect(detail.recordsError).toContain("清單可能不完整");
    expect(detail.members).toHaveLength(3);
    expect(detail.records).toEqual([]);
  });
  it("revokes allowlisting on removal and never re-enrolls a removed member", async () => {
    await manageAllowlist(admin, unitId, outsider.studentId!);
    await manageUnit(creator, unitId, { action: "member", userId: outsider.id, role: null });
    await enrollAllowlistedUser(outsider.id);
    await expect(unitAccess(outsider, unitId, "view")).rejects.toMatchObject({ status: 403 });
    await manageAllowlist(creator, unitId, outsider.studentId!);
    expect(await unitAccess(outsider, unitId, "view")).toBe("EDITOR");
    await manageAllowlist(creator, unitId, outsider.studentId!, true);
    await enrollAllowlistedUser(outsider.id);
    await expect(unitAccess(outsider, unitId, "view")).rejects.toMatchObject({ status: 403 });
    await expect(manageAllowlist(creator, unitId, creator.studentId!, true)).rejects.toMatchObject({ status: 409 });
  });
  it("supports pre-registration allowlisting and concurrent enrollment once", async () => {
    const studentId = crypto.randomUUID();
    await manageAllowlist(creator, unitId, ` ${studentId} `);
    const target = await account();
    await db.user.update({ where: { id: target.id }, data: { studentId } });
    await Promise.all([enrollAllowlistedUser(target.id), enrollAllowlistedUser(target.id)]);
    expect(await unitAccess(target, unitId, "view")).toBe("EDITOR");
    expect(await db.auditLog.count({ where: { userId: target.id, action: "ENROLL_UNIT_ALLOWLIST" } })).toBe(1);
    await expect(assertApplicationPolicy(target, ["A"], unitId)).resolves.toBeUndefined();
  });
  it("denies outsider, editor, disabled and ambiguous identities and honors pending revocation", async () => {
    for (const actor of [viewer, editor, outsider]) await expect(manageAllowlist(actor, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: outsider.id }, data: { disabled: true } });
    await expect(manageAllowlist(creator, unitId, outsider.studentId!)).rejects.toMatchObject({ status: 403 });
    const duplicate = await account();
    await db.user.update({ where: { id: duplicate.id }, data: { studentId: viewer.studentId } });
    await expect(manageAllowlist(creator, unitId, viewer.studentId!)).rejects.toMatchObject({ status: 409 });
    const studentId = crypto.randomUUID();
    await manageAllowlist(creator, unitId, studentId);
    await manageAllowlist(creator, unitId, studentId, true);
    await db.user.update({ where: { id: duplicate.id }, data: { studentId } });
    await enrollAllowlistedUser(duplicate.id);
    await expect(unitAccess(duplicate, unitId, "view")).rejects.toMatchObject({ status: 403 });
    await manageAllowlist(creator, unitId, studentId);
    await manageUnit(creator, unitId, { action: "member", userId: duplicate.id, role: null });
    await db.unitAllowlist.create({ data: { unitId, studentId } });
    await db.user.update({ where: { id: outsider.id }, data: { studentId, disabled: false } });
    await enrollAllowlistedUser(duplicate.id);
    await expect(unitAccess(duplicate, unitId, "view")).rejects.toMatchObject({ status: 403 });
  });
  it("defers enrollment for inactive units and disabled users, and serializes revocation", async () => {
    const studentId = crypto.randomUUID();
    await manageAllowlist(creator, unitId, studentId);
    const target = await account();
    await db.user.update({ where: { id: target.id }, data: { studentId, disabled: true } });
    await enrollAllowlistedUser(target.id);
    await expect(unitAccess(target, unitId, "view")).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: target.id }, data: { disabled: false } });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
    await enrollAllowlistedUser(target.id);
    await expect(unitAccess(target, unitId, "view")).rejects.toMatchObject({ status: 403 });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "APPROVED" } });
    await Promise.all([enrollAllowlistedUser(target.id), manageAllowlist(creator, unitId, studentId, true)]);
    await enrollAllowlistedUser(target.id);
    await expect(unitAccess(target, unitId, "view")).rejects.toMatchObject({ status: 403 });
    expect(await db.unitAllowlist.count({ where: { unitId, studentId } })).toBe(0);
  });
  it("serializes concurrent demotions and preserves one administrator", async () => {
    await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: "ADMIN" });
    const results = await Promise.allSettled([
      manageUnit(admin, unitId, { action: "member", userId: creator.id, role: "EDITOR" }),
      manageUnit(admin, unitId, { action: "member", userId: editor.id, role: "EDITOR" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.unitMember.count({ where: { unitId, role: "ADMIN" } })).toBe(1);
  });
  it("allows member submissions and rejects cross-unit changes without touching DNS", async () => {
    const source = await sourceRecord();
    await expect(requestUnitChange(viewer, unitId, changeInput(source))).resolves.toHaveProperty("id");
    const other = await createUnit(admin, `other-${crypto.randomUUID()}`, editor.studentId!);
    await expect(requestUnitChange(editor, other.unit.id, changeInput(source))).rejects.toMatchObject({ status: 404 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("requires system admin review and changes only the approved value", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    await expect(reviewUnitRequest(creator, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 403 });
    await expect(reviewUnitRequest({ ...creator, zoneRoles: { [zone.name]: "ADMIN" } }, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 403 });
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(zone.rrsets[0].records.map((record) => record.content)).toEqual(["192.0.2.10", "192.0.2.99"]);
    expect(zone.rrsets[0].comments).toEqual([{ content: "preserve" }]);
    const detail = await unitDetail(viewer, unitId);
    expect(detail.records.map((record) => record.content)).toEqual(["192.0.2.10"]);
    expect(JSON.stringify(detail)).not.toContain("192.0.2.99");
    expect(JSON.stringify(detail)).not.toContain(editor.email);
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
  });
  it.each(["ttl", "contact"])("approves %s-only changes and retains the same DNS ownership and inspections", async (mode) => {
    const source = await sourceRecord();
    const before = structuredClone(zone.rrsets[0]);
    const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    await inspectUnitRecord(viewer, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "保留清查" });
    const pending = await requestUnitChange(editor, unitId, { ...changeInput(source), content: metadata.content,
      ...(mode === "ttl" ? { ttl: 600 } : { ownership: { expectedUpdatedAt: metadata.updatedAt.toISOString(), applicantName: "新聯絡人", applicantEmail: "contact@example.com", applicantExtension: "1234", purpose: "新用途" } }) });
    expect(zone.rrsets[0]).toEqual(before);
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(zone.rrsets[0]).toEqual({ ...before, ttl: mode === "ttl" ? 600 : 300 });
    const saved = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    expect(saved.unitId).toBe(unitId);
    expect(saved.inspections).toHaveLength(1);
    if (mode === "contact") {
      expect(saved).toMatchObject({ applicantName: "新聯絡人", purpose: "新用途" });
      expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
      expect(await db.dnsRequestPublication.findUnique({ where: { requestId: pending.id } })).toBeNull();
    }
  });
  it("rejects unchanged requests without publishing", async () => {
    const source = await sourceRecord();
    await expect(requestUnitChange(editor, unitId, { ...changeInput(source), content: "192.0.2.1" })).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("recovers a TTL-only publication after a lost response without losing ownership", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, { ...changeInput(source), content: "192.0.2.1", ttl: 600 });
    vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_name, rrset) => {
      zone.rrsets = [structuredClone(rrset)];
      throw new Error("response lost after TTL write");
    });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("response lost");
    await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await unitDetail(viewer, unitId)).records[0]).toMatchObject({ id: source.id, ttl: 600 });
  });
  it("prevents duplicate pending changes even with concurrent requests", async () => {
    const source = await sourceRecord();
    const results = await Promise.allSettled([requestUnitChange(editor, unitId, changeInput(source)), requestUnitChange(editor, unitId, changeInput(source))]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    await db.dnsRecordRequest.updateMany({ where: { sourceRecordId: source.id, status: "PENDING" }, data: { status: "CANCELLED" } });
  });
  it("serializes concurrent approvals and publishes only once", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    const results = await Promise.allSettled([reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password"), reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
  });
  it("blocks stale DNS approval and lets an administrator reject it", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    zone.rrsets[0].ttl = 600;
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect((await reviewUnitRequest(admin, pending.id, "REJECT", "DNS 已更新，請重新申請")).status).toBe("REJECTED");
  });
  it("rechecks membership on approval after removal", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: null });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "REJECT");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });
  it("recovers a DNS-applied / DB-not-yet-saved change without repeating the DNS write", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    zone.rrsets[0].records[0].content = "192.0.2.10";
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect((await unitDetail(viewer, unitId)).records[0].content).toBe("192.0.2.10");
  });
  it("creates shared DNS only after review; multiple values may be reviewed in any order", async () => {
    const input = { unitId, applicantName: "測試", applicantEmail: "contact@example.com", applicantUnit: "forged display name", applicantExtension: "1234", records: ["192.0.2.40", "192.0.2.41"].map((content) => ({ zoneName: zone.name, recordName: `new-${crypto.randomUUID().slice(0, 8)}.example.com.`, recordType: "A", content, ttl: 300, purpose: "unit application" })) };
    input.records[1].recordName = input.records[0].recordName;
    await expect(saveApplication(outsider, input, httpRequest())).rejects.toMatchObject({ status: 403 });
    const saved = await saveApplication(viewer, input, httpRequest());
    const requests = await db.dnsRecordRequest.findMany({ where: { applicationId: saved.applicationId } });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    expect(requests[0].applicantUnit).not.toBe("forged display name");
    for (const request of requests.reverse()) await reviewUnitRequest(admin, request.id, "APPROVE", undefined, "test-delete-password");
    expect((await unitDetail(viewer, unitId)).records).toHaveLength(2);
  });
  it("reconciles an interrupted new RRset when PowerDNS returns an empty comments field", async () => {
    const input = { unitId, applicantName: "測試", applicantEmail: "contact@example.com", applicantUnit: "ignored", applicantExtension: "1234", records: [{ zoneName: zone.name, recordName: `recovery-${crypto.randomUUID().slice(0, 8)}.example.com.`, recordType: "A", content: "192.0.2.40", ttl: 300, purpose: "recovery test" }] };
    const saved = await saveApplication(viewer, input, httpRequest());
    const pending = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: saved.applicationId } });
    vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_zone, next) => {
      zone.rrsets = [{ ...structuredClone(next), comments: [] }];
      throw new PowerDNSError("response lost", 502);
    });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE")).rejects.toMatchObject({ status: 502 });
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("PENDING");
    expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).completedAt).toBeNull();
    await reviewUnitRequest(admin, pending.id, "APPROVE");
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("APPROVED");
    expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).completedAt).not.toBeNull();
    expect((await unitDetail(viewer, unitId)).records[0]).toMatchObject({ content: "192.0.2.40", applicantName: "測試" });
  });
  it("lets members append inspections without changing ownership, DNS or exposing contact fields", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const input = { recordId: source.id, expectedHash: source.expectedHash, note: "仍在使用" };
    await expect(inspectUnitRecord(outsider, unitId, input)).rejects.toMatchObject({ status: 403 });
    await expect(inspectUnitRecord(admin, unitId, input)).rejects.toMatchObject({ status: 403 });
    for (const actor of [viewer, editor, creator]) await inspectUnitRecord(actor, unitId, input);
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toEqual(before);
    const detail = await unitDetail(viewer, unitId);
    expect(detail.records[0].inspections).toHaveLength(3);
    expect(detail.records[0].inspections[0].note).toBe("仍在使用");
    expect(JSON.stringify(detail.records)).not.toContain("inspectorEmail");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    zone.rrsets[0].ttl = 600;
    await expect(inspectUnitRecord(viewer, unitId, input)).rejects.toMatchObject({ status: 409 });
    await db.user.update({ where: { id: viewer.id }, data: { disabled: true } });
    await expect(inspectUnitRecord(viewer, unitId, input)).rejects.toMatchObject({ status: 403 });
  });
  it("rejects cross-unit inspection targets and serializes loss of membership", async () => {
    const source = await sourceRecord();
    const input = { recordId: source.id, expectedHash: source.expectedHash, note: "check" };
    const other = await createUnit(admin, `other-${crypto.randomUUID()}`, viewer.studentId!);
    await expect(inspectUnitRecord(viewer, other.unit.id, input)).rejects.toMatchObject({ status: 404 });
    await manageAllowlist(creator, unitId, viewer.studentId!, true);
    await expect(inspectUnitRecord(viewer, unitId, input)).rejects.toMatchObject({ status: 403 });
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(0);
  });
  it.each([false, true])("deletes only the approved value, preserving history (last value: %s)", async (last) => {
    const source = await sourceRecord();
    if (last) zone.rrsets[0].records.pop();
    const expectedHash = rrsetHash(zone.rrsets[0]);
    await inspectUnitRecord(viewer, unitId, { recordId: source.id, expectedHash, note: "已停用服務" });
    const input = { operation: "DELETE" as const, recordId: source.id, expectedHash, purpose: "服務退役" };
    await expect(requestUnitChange(outsider, unitId, input)).rejects.toMatchObject({ status: 403 });
    const pending = await requestUnitChange(viewer, unitId, input);
    expect(await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ operation: "DELETE", content: "192.0.2.1", status: "PENDING" });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    await expect(requestUnitChange(viewer, unitId, input)).rejects.toMatchObject({ status: 409 });
    await expect(requestUnitChange(editor, unitId, { ...changeInput(source), expectedHash })).rejects.toMatchObject({ status: 409 });
    await expect(reviewUnitRequest(creator, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 403 });
    const results = await Promise.allSettled([reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password"), reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    if (last) { expect(zone.rrsets).toHaveLength(0); expect(powerdns.deleteRRSet).toHaveBeenCalledOnce(); expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); }
    else { expect(zone.rrsets[0]).toMatchObject({ ttl: 300, comments: [{ content: "preserve" }], records: [{ content: "192.0.2.99", disabled: false }] }); expect(powerdns.replaceRRSet).toHaveBeenCalledOnce(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled(); }
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(1);
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ unitId: null });
    expect((await unitDetail(viewer, unitId)).records).toHaveLength(0);
  });
  it("deletes with newer inspection and contact data, preserving live TTL and comments", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: source.expectedHash, purpose: "退役" });
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { applicantName: "新聯絡人", recordStatus: "RESERVED", updatedAt: new Date(Date.now() + 1000) } });
    zone.rrsets[0].ttl = 600;
    zone.rrsets[0].comments = [{ content: "new" }];
    zone.rrsets[0].records.reverse();
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(zone.rrsets[0]).toMatchObject({ ttl: 600, comments: [{ content: "new" }], records: [{ content: "192.0.2.99" }] });
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ unitId: null, applicantName: "新聯絡人", recordStatus: "RESERVED" });
  });

  it.each(["UPDATE", "DELETE"] as const)("locks only the pending %s value against inspection writes until rejection", async operation => {
    const source = await sourceRecord();
    const input = { recordId: source.id, expectedHash: source.expectedHash, note: "確認" };
    const inspection = await inspectUnitRecord(viewer, unitId, input);
    const pending = await requestUnitChange(editor, unitId, { ...changeInput(source), operation });
    const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const expectedUpdatedAt = metadata.updatedAt.toISOString();
    expect((await unitDetail(viewer, unitId)).records[0].inspectionLocked).toBe(true);
    expect((await describeRecords(admin, zone.name, zone.rrsets)).map(r => r.ownership.inspectionLocked)).toEqual([true, false]);
    await expect(inspectUnitRecord(viewer, unitId, input)).rejects.toThrow("待審核");
    await expect(saveInventory(admin, { ...metadata, expectedUpdatedAt, mode: "inspect-and-metadata", note: "管理清查" })).rejects.toThrow("待審核");
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    await expect(deleteInspection(owner, inspection.id, { recordId: source.id, expectedUpdatedAt })).rejects.toThrow("待審核");
    await reviewUnitRequest(admin, pending.id, "REJECT");
    await inspectUnitRecord(viewer, unitId, input);
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(2);
  });

  it.each(["stale", "removal", "reassignment", "disabled", "cancelled"])("blocks deletion after %s and makes no DNS write", async (scenario) => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: source.expectedHash, purpose: "退役" });
    if (scenario === "stale") zone.rrsets[0].records.push({ content: "192.0.2.88", disabled: false });
    if (scenario === "removal") await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: null });
    if (scenario === "reassignment") await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId: null } });
    if (scenario === "disabled") await db.user.update({ where: { id: editor.id }, data: { disabled: true } });
    if (scenario === "cancelled") await db.dnsRecordRequest.update({ where: { id: pending.id }, data: { status: "CANCELLED" } });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    if (scenario !== "cancelled") expect((await reviewUnitRequest(admin, pending.id, "REJECT")).status).toBe("REJECTED");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });
  it.each([false, true])("recovers an applied deletion after a failed transaction without repeating the DNS write (last: %s)", async (last) => {
    const source = await sourceRecord();
    if (last) zone.rrsets[0].records.pop();
    const pending = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: rrsetHash(zone.rrsets[0]), purpose: "退役" });
    // Simulate a successful external write whose response failed before DB commit.
    if (last) vi.mocked(powerdns.deleteRRSet).mockImplementationOnce(async () => { zone.rrsets = []; throw new Error("connection lost after write"); });
    else vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_name, rrset) => { zone.rrsets = [structuredClone(rrset)]; throw new Error("connection lost after write"); });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("connection lost");
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("PENDING");
    expect(await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).toMatchObject({ completedAt: null, actorId: admin.id });
    await expect(reviewUnitRequest(admin, pending.id, "REJECT", "失敗後退回")).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(last ? powerdns.deleteRRSet : powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("APPROVED");
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
    expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).completedAt).not.toBeNull();
  });
  it.each(["active", "removed-member", "disabled"])("reconciles an applied update after interrupted response with applicant %s", async (scenario) => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_zone, rrset) => {
      // The intent must already be visible on an independent DB connection.
      expect(await db.dnsRequestPublication.findUnique({ where: { requestId: pending.id } })).not.toBeNull();
      zone.rrsets = [structuredClone(rrset)];
      throw new Error("connection lost after write");
    });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("connection lost");
    if (scenario === "removed-member") await manageUnit(creator, unitId, { action: "member", userId: editor.id, role: null });
    if (scenario === "disabled") await db.user.update({ where: { id: editor.id }, data: { disabled: true } });
    await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    const owner = { ...admin, globalRole: "SUPER_ADMIN" as const, portalIdentifier: "115502532" };
    await expect(removeUser(owner, editor.id)).rejects.toMatchObject({ status: 409 });
    expect((await db.user.findUniqueOrThrow({ where: { id: editor.id } })).removedAt).toBeNull();
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
    const target = recordId("local-mock", { zoneName: zone.name, recordName: zone.rrsets[0].name, recordType: "A", content: "192.0.2.10" });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: target } })).unitId).toBe(unitId);
  });
  it("keeps intent when mail persistence fails after successful DNS write and safely completes on retry", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    const previous = await db.systemSetting.findUnique({ where: { key: "mail.settings.v1" } });
    try {
      await db.systemSetting.upsert({ where: { key: "mail.settings.v1" }, create: { key: "mail.settings.v1", value: { config: {} } }, update: { value: { config: {} } } });
      await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow();
      expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("PENDING");
      expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).completedAt).toBeNull();
      await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    } finally {
      if (previous) await db.systemSetting.update({ where: { key: previous.key }, data: { value: previous.value! } });
      else await db.systemSetting.delete({ where: { key: "mail.settings.v1" } });
    }
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("APPROVED");
  });
  it("retries an unapplied publication from its saved snapshot and blocks rejection even after later DNS changes", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    vi.mocked(powerdns.replaceRRSet).mockRejectedValueOnce(new Error("offline before write"));
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("offline");
    await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    const original = structuredClone(zone.rrsets);
    zone.rrsets[0].ttl = 600;
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    zone.rrsets = original;
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    expect(powerdns.replaceRRSet).toHaveBeenCalledTimes(2);
    expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).completedAt).not.toBeNull();
  });
  it("does not contact PowerDNS to publish when durable intent storage fails", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    const spy = vi.spyOn(db.dnsRequestPublication, "create").mockRejectedValueOnce(new Error("journal unavailable"));
    try {
      await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("journal unavailable");
      expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  it("reconciles an applied CREATE with a null before snapshot without duplicating the write", async () => {
    const recordName = `create-${crypto.randomUUID()}.example.com.`;
    const application = await saveApplication(editor, { unitId, applicantName: "測試", applicantEmail: "contact@example.com", applicantUnit: "單位", applicantExtension: "1234", records: [{ zoneName: zone.name, recordName, recordType: "A", content: "192.0.2.40", ttl: 300, purpose: "新增測試" }] }, httpRequest());
    const pending = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: application.applicationId } });
    vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_zone, rrset) => { zone.rrsets = [structuredClone(rrset)]; throw new Error("response lost"); });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE")).rejects.toThrow("response lost");
    expect((await db.dnsRequestPublication.findUniqueOrThrow({ where: { requestId: pending.id } })).beforeRRSet).toBeNull();
    await expect(reviewUnitRequest(admin, pending.id, "REJECT")).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "APPROVE");
    expect(powerdns.replaceRRSet).toHaveBeenCalledOnce();
    expect((await unitDetail(viewer, unitId)).records.map(r => r.content)).toEqual(["192.0.2.40"]);
  });
  it("refuses operator account reset before it can cancel unresolved DNS publications", async () => {
    const source = await sourceRecord();
    const pending = await requestUnitChange(editor, unitId, changeInput(source));
    vi.mocked(powerdns.replaceRRSet).mockRejectedValueOnce(new Error("interrupted"));
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toThrow("interrupted");
    const count = await db.user.count();
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/reset-all-users.ts", "--apply", "--confirm", "RESET-ALL-USERS"], { env: { ...process.env, DATABASE_URL: url! }, encoding: "utf8", timeout: 20000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Resolve pending DNS publications");
    expect(await db.user.count()).toBe(count);
    expect((await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("PENDING");
    expect((await db.user.findUniqueOrThrow({ where: { id: editor.id } })).disabled).toBe(false);
  });
  it("rejects stale deletion submissions and protected record types", async () => {
    const source = await sourceRecord();
    const input = { operation: "DELETE" as const, recordId: source.id, expectedHash: source.expectedHash, purpose: "退役" };
    zone.rrsets[0].ttl = 600;
    await expect(requestUnitChange(viewer, unitId, input)).rejects.toMatchObject({ status: 409 });
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { recordType: "SOA" } });
    // A valid SOA identity cannot enter the supported application types.
    const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const id = recordId("local-mock", metadata);
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { id } });
    await expect(requestUnitChange(editor, unitId, { ...input, recordId: id })).rejects.toMatchObject({ status: 403 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });

  it("carries application contact fields and individual purposes into approved inventory", async () => {
    const input = { unitId, applicantName: "聯絡人", applicantEmail: "service@example.com", applicantUnit: "forged", applicantExtension: "1234", records: ["網站", "資料庫"].map((purpose, i) => ({ zoneName: zone.name, recordName: `contact-${i}-${crypto.randomUUID().slice(0, 8)}.example.com.`, recordType: "A", content: "192.0.2.50", ttl: 300, purpose, notes: `補充-${i}` })) };
    const result = await saveApplication(editor, input, httpRequest());
    const requests = await db.dnsRecordRequest.findMany({ where: { applicationId: result.applicationId }, orderBy: { recordName: "asc" } });
    for (const request of requests) {
      expect(request).toMatchObject({ applicantName: "聯絡人", applicantEmail: "service@example.com", applicantExtension: "1234" });
      expect(request.applicantUnit).not.toBe("forged");
      expect(request.notes).toBe(input.records.find((record) => record.recordName === request.recordName)?.notes);
      await reviewUnitRequest(admin, request.id, "APPROVE", undefined, "test-delete-password");
      const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: recordId("local-mock", request) } });
      expect(metadata).toMatchObject({ applicantName: "聯絡人", applicantEmail: "service@example.com", applicantExtension: "1234", applicantUnit: request.applicantUnit, purpose: request.purpose, unitId });
    }
  });
  it("separates change reasons from requested inventory information and only applies it after approval", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const ownership = { expectedUpdatedAt: before.updatedAt.toISOString(), applicantName: "服務管理人", applicantEmail: "dns@example.com", applicantExtension: "5678", purpose: "實驗室網站" };
    const pending = await requestUnitChange(editor, unitId, { ...changeInput(source), ownership });
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toEqual(before);
    const request = await db.dnsRecordRequest.findUniqueOrThrow({ where: { id: pending.id } });
    expect(request).toMatchObject({ purpose: "服務搬遷", recordPurpose: "實驗室網站", applicantName: ownership.applicantName, applicantEmail: ownership.applicantEmail });
    await reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password");
    const after = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: recordId("local-mock", request) } });
    expect(after).toMatchObject({ purpose: "實驗室網站", applicantName: ownership.applicantName, applicantEmail: ownership.applicantEmail, applicantExtension: "5678", unitId });
    const detail = await unitDetail(viewer, unitId);
    expect(detail.records[0]).toMatchObject({ applicantName: ownership.applicantName, applicantEmail: ownership.applicantEmail, purpose: "實驗室網站" });
    await expect(unitDetail(outsider, unitId)).rejects.toMatchObject({ status: 403 });
  });
  it("blocks stale ownership forms and approval after inventory edits", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const ownership = { expectedUpdatedAt: "2000-01-01T00:00:00.000Z", applicantName: "", applicantEmail: "", applicantExtension: "", purpose: "new purpose" };
    await expect(requestUnitChange(editor, unitId, { ...changeInput(source), ownership })).rejects.toMatchObject({ status: 409 });
    const pending = await requestUnitChange(editor, unitId, { ...changeInput(source), ownership: { ...ownership, expectedUpdatedAt: before.updatedAt.toISOString() } });
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { purpose: "admin update", updatedAt: new Date(before.updatedAt.getTime() + 1000) } });
    await expect(reviewUnitRequest(admin, pending.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    await reviewUnitRequest(admin, pending.id, "REJECT");
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).purpose).toBe("admin update");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });

  it("atomically saves a member's complete inspection form and history without changing DNS or unit assignment", async () => {
    const source = await sourceRecord();
    const before = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const ownership = { expectedUpdatedAt: before.updatedAt.toISOString(), applicantName: "新聯絡人", applicantEmail: "contact@example.com", applicantExtension: "1234", purpose: "系所網站" };
    const input = { recordId: source.id, expectedHash: source.expectedHash, note: "確認仍在使用", ownership };
    const result = await inspectUnitRecord(viewer, unitId, input);
    const saved = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    const unit = await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } });
    expect(saved).toMatchObject({ unitId, applicantName: ownership.applicantName, applicantEmail: ownership.applicantEmail, applicantExtension: "1234", applicantUnit: unit.name, purpose: "系所網站", content: before.content, updatedBy: viewer.email });
    expect(saved.inspections).toHaveLength(1);
    expect(saved.inspections[0]).toMatchObject({ id: result.id, note: input.note, inspectorId: viewer.id });
    await expect(inspectUnitRecord(viewer, unitId, { ...input, ownership: { ...ownership, expectedUpdatedAt: "2000-01-01T00:00:00.000Z", purpose: "不得覆蓋" } })).rejects.toMatchObject({ status: 409 });
    expect(await db.dnsInspection.count({ where: { recordId: source.id } })).toBe(1);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).purpose).toBe("系所網站");
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });

  it("stores current inspection status and immutable snapshots for members and admins", async () => {
    const source = await sourceRecord();
    const beforeDns = structuredClone(zone);
    const input = { recordId: source.id, expectedHash: source.expectedHash, note: "狀態清查", recordStatus: "DEPRECATED" as const };
    await expect(inspectUnitRecord(outsider, unitId, input)).rejects.toMatchObject({ status: 403 });
    const first = await inspectUnitRecord(viewer, unitId, input);
    expect((await unitDetail(viewer, unitId)).records[0]).toMatchObject({ recordStatus: "DEPRECATED", inspections: [expect.objectContaining({ recordStatus: "DEPRECATED" })] });
    const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    await saveInventory(admin, { ...metadata, expectedUpdatedAt: metadata.updatedAt.toISOString(), mode: "inspect-and-metadata", recordStatus: "RESERVED", note: "管理端確認保留" });
    const current = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id }, include: { inspections: true } });
    expect(current.recordStatus).toBe("RESERVED");
    expect(current.inspections).toEqual(expect.arrayContaining([expect.objectContaining({ id: first.id, recordStatus: "DEPRECATED" }), expect.objectContaining({ recordStatus: "RESERVED" })]));
    expect((await describeRecords(admin, zone.name, zone.rrsets)).find((record) => record.ownership.id === source.id)?.ownership.recordStatus).toBe("RESERVED");
    await inspectUnitRecord(viewer, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "保留原狀態" });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).recordStatus).toBe("RESERVED");
    expect(await db.auditLog.findFirst({ where: { action: "INSPECT_UNIT_DNS", userId: viewer.id } })).toMatchObject({ newValue: expect.objectContaining({ recordStatus: expect.any(String) }) });
    await inspectUnitRecord(viewer, unitId, { ...input, recordStatus: null });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).recordStatus).toBeNull();
    expect(zone).toEqual(beforeDns);
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
  });

  it("rejects creation after global admin rights were revoked", async () => {
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(createUnit(admin, `revoked-${crypto.randomUUID()}`, creator.studentId!)).rejects.toMatchObject({ status: 403 });
  });

  it("records event snapshots for both member and administrator inspections while allowing inspection at any time", async () => {
    const source = await sourceRecord();
    const inspect = () => inspectUnitRecord(viewer, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "確認" });
    const outside = await inspect();
    expect(await db.dnsInspection.findUnique({ where: { id: outside.id } })).toMatchObject({ eventId: null, eventName: null, eventClassified: true });
    const today = taipeiDate();
    const event = await changeInspectionEvent(admin, { kind: "create", event: { name: "本次清查", startsOn: today, endsOn: today } });
    try {
      const inside = await inspect();
      expect(await db.dnsInspection.findUnique({ where: { id: inside.id } })).toMatchObject({ eventId: event!.id, eventName: "本次清查", eventClassified: true });
      const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
      await saveInventory(admin, { ...metadata, expectedUpdatedAt: metadata.updatedAt.toISOString(), mode: "inspect", note: "管理員清查" });
      expect(await db.dnsInspection.findFirst({ where: { recordId: source.id, inspectorId: admin.id } })).toMatchObject({ eventId: event!.id, eventName: "本次清查", eventClassified: true });
      const detail = await unitDetail(viewer, unitId);
      expect(detail.records[0].inspections).toEqual(expect.arrayContaining([expect.objectContaining({ id: inside.id, eventName: "本次清查", eventClassified: true })]));
      await changeInspectionEvent(admin, { kind: "update", id: event!.id, expectedRevision: 1, event: { name: "改名後", startsOn: today, endsOn: today } });
      await changeInspectionEvent(admin, { kind: "delete", id: event!.id, expectedRevision: 2 });
      const after = await inspect();
      expect(await db.dnsInspection.findUnique({ where: { id: after.id } })).toMatchObject({ eventId: null, eventClassified: true });
      expect(await db.dnsInspection.findUnique({ where: { id: inside.id } })).toMatchObject({ eventName: "本次清查" });
      expect(powerdns.replaceRRSet).not.toHaveBeenCalled(); expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    } finally { await db.inspectionEvent.deleteMany({ where: { id: event!.id } }); }
  });


  const directRequest = (method: string, body: unknown) => new Request("http://localhost/api/zones/example.com./records", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const zoneContext = () => ({ params: Promise.resolve({ zone: zone.name }) });
  it("preserves disabled values and comments when only TTL changes", async () => {
    await sourceRecord();
    zone.rrsets[0].records[0].disabled = true;
    vi.mocked(requireActor).mockResolvedValue(admin);
    const rr = structuredClone(zone.rrsets[0]);
    const response = await updateDnsRecord(directRequest("PATCH", { name: rr.name, type: rr.type, ttl: 600, contents: rr.records.map(r => r.content), expectedHash: rrsetHash(rr) }), zoneContext());
    expect(response.status).toBe(200);
    expect(zone.rrsets[0]).toEqual({ ...rr, ttl: 600 });
  });
  it("preserves multi-string TXT during TTL edits and can delete the exact value", async () => {
    const content = String.raw`"v=DKIM1; p=abc" "def\"ghi"`;
    zone.rrsets = [{ name: "txt.example.com.", type: "TXT", ttl: 300, records: [{ content, disabled: false }] }];
    vi.mocked(requireActor).mockResolvedValue(admin);
    const rr = structuredClone(zone.rrsets[0]);
    expect((await updateDnsRecord(directRequest("PATCH", { name: rr.name, type: rr.type, ttl: 600, contents: [content], expectedHash: rrsetHash(rr) }), zoneContext())).status).toBe(200);
    expect(zone.rrsets[0].records).toEqual(rr.records);
    expect((await deleteDnsRecord(directRequest("DELETE", { name: rr.name, type: rr.type, content, expectedHash: rrsetHash(zone.rrsets[0]), deletionPassword: "test-delete-password" }), zoneContext())).status).toBe(200);
    expect(zone.rrsets).toEqual([]);
  });
  it.each(["DELETE", "PATCH"])("retires only removed unit assignments after direct %s and does not restore them on recreation", async method => {
    const source = await sourceRecord();
    const inspection = await inspectUnitRecord(editor, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "keep history" });
    const sibling = { zoneName: zone.name, recordName: zone.rrsets[0].name, recordType: "A", content: "192.0.2.99" };
    const siblingId = recordId("local-mock", sibling);
    await db.dnsRecordMetadata.create({ data: { id: siblingId, ...sibling, unitId, updatedBy: admin.email } });
    vi.mocked(requireActor).mockResolvedValue(admin);
    const rr = structuredClone(zone.rrsets[0]);
    const body = { name: rr.name, type: rr.type, expectedHash: rrsetHash(rr), deletionPassword: "test-delete-password" };
    const response = method === "DELETE"
      ? await deleteDnsRecord(directRequest(method, { ...body, content: "192.0.2.1" }), zoneContext())
      : await updateDnsRecord(directRequest(method, { ...body, ttl: 300, contents: ["192.0.2.99"] }), zoneContext());
    expect(response.status).toBe(200);
    expect(await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ unitId: null });
    expect(await db.dnsInspection.findUnique({ where: { id: inspection.id } })).toMatchObject({ recordId: source.id });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: siblingId } })).unitId).toBe(unitId);
    expect((await createDnsRecord(directRequest("POST", { name: rr.name, type: rr.type, content: "192.0.2.1", ttl: 300 }), zoneContext())).status).toBe(200);
    expect((await unitDetail(editor, unitId)).records.some(r => r.id === source.id)).toBe(false);
    await expect(requestUnitChange(editor, unitId, { recordId: source.id, expectedHash: rrsetHash(zone.rrsets[0]), content: "192.0.2.20", purpose: "must not regain access" })).rejects.toMatchObject({ status: 404 });
  });
  it("retires stale historical assignments when an absent value is directly recreated", async () => {
    const source = await sourceRecord();
    zone.rrsets[0].records = zone.rrsets[0].records.filter(r => r.content !== "192.0.2.1");
    vi.mocked(requireActor).mockResolvedValue(admin);
    expect((await createDnsRecord(directRequest("POST", { name: zone.rrsets[0].name, type: "A", content: "192.0.2.1", ttl: 300 }), zoneContext())).status).toBe(200);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBeNull();
  });
  it("rolls back assignment retirement if PowerDNS rejects deletion", async () => {
    const source = await sourceRecord();
    vi.mocked(requireActor).mockResolvedValue(admin);
    vi.mocked(powerdns.replaceRRSet).mockRejectedValueOnce(new PowerDNSError("unavailable", 502));
    expect((await deleteDnsRecord(directRequest("DELETE", { name: zone.rrsets[0].name, type: "A", content: "192.0.2.1", expectedHash: source.expectedHash, deletionPassword: "test-delete-password" }), zoneContext())).status).toBe(502);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
  });
  it("preserves full direct-edit intent when PowerDNS applies a deletion but its response is lost", async () => {
    const source = await sourceRecord();
    const before = structuredClone(zone.rrsets[0]);
    vi.mocked(requireActor).mockResolvedValue(admin);
    vi.mocked(powerdns.replaceRRSet).mockImplementationOnce(async (_zone, next) => {
      zone.rrsets = [structuredClone(next)];
      throw new PowerDNSError("response lost", 502);
    });
    const response = await deleteDnsRecord(directRequest("DELETE", { name: before.name, type: "A", content: "192.0.2.1", expectedHash: source.expectedHash, deletionPassword: "test-delete-password" }), zoneContext());
    expect(response.status).toBe(502);
    const requestId = response.headers.get("x-request-id")!;
    const intent = await db.auditLog.findFirstOrThrow({ where: { requestId, action: "DNS_PUBLICATION_STARTED" } });
    expect(intent).toMatchObject({ dnsScope: "local-mock", userId: admin.id, oldValue: before, newValue: { action: "DELETE_RECORD", rrset: zone.rrsets[0] } });
    expect(JSON.stringify(intent)).not.toContain("test-delete-password");
    expect(await db.auditLog.count({ where: { requestId, action: "DELETE_RECORD", success: true } })).toBe(0);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
  });
  it("does not contact PowerDNS if the durable direct-edit intent cannot be saved", async () => {
    const source = await sourceRecord();
    vi.mocked(requireActor).mockResolvedValue(admin);
    const original = auditService.logAuditEvent;
    const spy = vi.spyOn(auditService, "logAuditEvent").mockImplementation(async (input, tx) => {
      if (input.action === "DNS_PUBLICATION_STARTED") throw new Error("intent storage unavailable");
      return original(input, tx);
    });
    try {
      const response = await deleteDnsRecord(directRequest("DELETE", { name: zone.rrsets[0].name, type: "A", content: "192.0.2.1", expectedHash: source.expectedHash, deletionPassword: "test-delete-password" }), zoneContext());
      expect(response.status).toBe(500);
      expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
      expect(powerdns.deleteRRSet).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  it("commits assignment retirement and successful DNS audit together", async () => {
    const source = await sourceRecord();
    const before = structuredClone(zone.rrsets[0]);
    vi.mocked(requireActor).mockResolvedValue(admin);
    const original = auditService.logAuditEvent;
    const spy = vi.spyOn(auditService, "logAuditEvent").mockImplementation(async (input, tx) => {
      if (input.action === "DELETE_RECORD" && input.success) throw new Error("completion storage unavailable");
      return original(input, tx);
    });
    try {
      const response = await deleteDnsRecord(directRequest("DELETE", { name: before.name, type: "A", content: "192.0.2.1", expectedHash: source.expectedHash, deletionPassword: "test-delete-password" }), zoneContext());
      expect(response.status).toBe(500);
      expect(zone.rrsets[0].records).toEqual([{ content: "192.0.2.99", disabled: false }]);
      const requestId = response.headers.get("x-request-id")!;
      expect(await db.auditLog.count({ where: { requestId, action: "DNS_PUBLICATION_STARTED" } })).toBe(1);
      expect(await db.auditLog.count({ where: { requestId, action: "DELETE_RECORD", success: true } })).toBe(0);
      expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
    } finally { spy.mockRestore(); }
  });
  it("preserves an entire zone snapshot if deletion succeeds before its response is lost", async () => {
    const source = await sourceRecord();
    const before = structuredClone(zone);
    vi.mocked(requireActor).mockResolvedValue({ ...admin, globalRole: "SUPER_ADMIN" });
    vi.mocked(powerdns.deleteZone).mockImplementationOnce(async () => {
      zone.rrsets = [];
      throw new PowerDNSError("response lost", 502);
    });
    const response = await deleteDnsZone(new Request("http://localhost/api/zones/example.com.?confirm=example.com", { method: "DELETE", body: JSON.stringify({ deletionPassword: "test-delete-password" }) }), zoneContext());
    expect(response.status).toBe(502);
    const intent = await db.auditLog.findFirstOrThrow({ where: { requestId: response.headers.get("x-request-id")!, action: "DNS_PUBLICATION_STARTED" } });
    expect(intent).toMatchObject({ dnsScope: "local-mock", oldValue: before, newValue: { action: "DELETE_ZONE", zone: null } });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
  });
  it("allows an approved address round trip while preserving each value's inspection history", async () => {
    const source = await sourceRecord();
    const inspection = await inspectUnitRecord(editor, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "original value history" });
    const first = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, first.id, "APPROVE", undefined, "test-delete-password");
    const moved = await db.dnsRecordMetadata.findFirstOrThrow({ where: { unitId, content: "192.0.2.10" } });
    const second = await requestUnitChange(editor, unitId, { recordId: moved.id, expectedHash: rrsetHash(zone.rrsets[0]), content: "192.0.2.1", purpose: "restore previous address" });
    await reviewUnitRequest(admin, second.id, "APPROVE", undefined, "test-delete-password");
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: moved.id } })).unitId).toBeNull();
    expect(await db.dnsInspection.findUnique({ where: { id: inspection.id } })).toMatchObject({ recordId: source.id });
    expect(zone.rrsets[0].records.map(r => r.content)).toEqual(["192.0.2.1", "192.0.2.99"]);
  });
  it("still refuses to reuse a historical value assigned to another unit", async () => {
    const source = await sourceRecord();
    const first = await requestUnitChange(editor, unitId, changeInput(source));
    await reviewUnitRequest(admin, first.id, "APPROVE", undefined, "test-delete-password");
    const other = await createUnit(admin, `protected-${crypto.randomUUID()}`);
    await db.dnsRecordMetadata.update({ where: { id: source.id }, data: { unitId: other.unit.id } });
    const moved = await db.dnsRecordMetadata.findFirstOrThrow({ where: { unitId, content: "192.0.2.10" } });
    const second = await requestUnitChange(editor, unitId, { recordId: moved.id, expectedHash: rrsetHash(zone.rrsets[0]), content: "192.0.2.1", purpose: "must not steal" });
    vi.mocked(powerdns.replaceRRSet).mockClear();
    await expect(reviewUnitRequest(admin, second.id, "APPROVE", undefined, "test-delete-password")).rejects.toMatchObject({ status: 409 });
    expect(powerdns.replaceRRSet).not.toHaveBeenCalled();
  });

  it("can approve a new application for a previously deleted value without losing history", async () => {
    const source = await sourceRecord();
    const inspection = await inspectUnitRecord(editor, unitId, { recordId: source.id, expectedHash: source.expectedHash, note: "historical" });
    const deletion = await requestUnitChange(editor, unitId, { operation: "DELETE", recordId: source.id, expectedHash: source.expectedHash, purpose: "retire" });
    await reviewUnitRequest(admin, deletion.id, "APPROVE", undefined, "test-delete-password");
    const record = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    const submitted = await saveApplication(editor, { unitId, applicantName: "new contact", applicantEmail: "new@example.com", applicantUnit: "ignored", applicantExtension: "1234", records: [{ zoneName: record.zoneName, recordName: record.recordName, recordType: record.recordType, content: record.content, ttl: 300, purpose: "reuse" }] }, httpRequest());
    const request = await db.dnsRecordRequest.findFirstOrThrow({ where: { applicationId: submitted.applicationId } });
    await reviewUnitRequest(admin, request.id, "APPROVE");
    expect(await db.dnsRecordMetadata.findUnique({ where: { id: source.id } })).toMatchObject({ unitId, applicantName: "new contact", purpose: "reuse" });
    expect(await db.dnsInspection.findUnique({ where: { id: inspection.id } })).toMatchObject({ recordId: source.id });
  });
  it("serializes assignment with direct DNS publication using the zone lock", async () => {
    const source = await sourceRecord();
    const metadata = await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } });
    await db.$transaction(async tx => {
      await lockDnsZone(tx, zone.name, "local-mock");
      await expect(assignRecordUnit(admin, { ...metadata, expectedUpdatedAt: metadata.updatedAt.toISOString(), unitId })).rejects.toMatchObject({ status: 409 });
    });
    expect((await db.dnsRecordMetadata.findUniqueOrThrow({ where: { id: source.id } })).unitId).toBe(unitId);
  });
  it("rolls back onboarding when requested mail is disabled and leaves silent additions available", async () => {
    await db.systemSetting.deleteMany({ where: { key: mailSettingsKey } });
    await expect(manageAllowlist(creator, unitId, outsider.studentId!, false, "student@example.com")).rejects.toMatchObject({ status: 409 });
    expect(await db.unitMember.findUnique({ where: { unitId_userId: { unitId, userId: outsider.id } } })).toBeNull();
    expect(await db.unitAllowlist.findUnique({ where: { unitId_studentId: { unitId, studentId: outsider.studentId! } } })).toBeNull();
    await expect(manageAllowlist(creator, unitId, outsider.studentId!)).resolves.toEqual({ saved: true });
  });
  it("queues optional onboarding once for registered and pending students without sending SMTP", async () => {
    const config = { ...defaultMailConfig, enabled: true, fromEmail: "sender@example.com", recipients: ["team@example.com"] };
    await db.systemSetting.upsert({ where: { key: mailSettingsKey }, create: { key: mailSettingsKey, value: { config, revision: crypto.randomUUID() } }, update: { value: { config, revision: crypto.randomUUID() } } });
    try {
      const pendingStudent = crypto.randomUUID();
      const registered = await manageAllowlist(creator, unitId, outsider.studentId!, false, "Student@EXAMPLE.com");
      expect(registered.notificationQueued).toBe(1);
      expect((await manageAllowlist(creator, unitId, outsider.studentId!, false, "student@example.com")).notificationQueued).toBe(0);
      expect((await manageAllowlist(creator, unitId, pendingStudent, false, "pending@example.com")).notificationQueued).toBe(1);
      const unit = await db.dnsUnit.findUniqueOrThrow({ where: { id: unitId } });
      const mail = await db.mailDelivery.findMany({ where: { text: { contains: unit.name } } });
      expect(mail).toHaveLength(2);
      expect(mail.every(message => message.status === "PENDING" && message.attempts === 0)).toBe(true);
      expect(mail.find(message => message.recipient === "pending@example.com")?.text).toContain(pendingStudent);
      expect(mail.some(message => message.recipient === "student@example.com")).toBe(true);
      expect(await db.unitAllowlist.findUnique({ where: { unitId_studentId: { unitId, studentId: pendingStudent } } })).toMatchObject({ userId: null });
      await expect(manageAllowlist(viewer, unitId, "forged", false, "victim@example.com")).rejects.toMatchObject({ status: 403 });
      await expect(manageAllowlist(creator, unitId, pendingStudent, true, "victim@example.com")).rejects.toMatchObject({ status: 400 });
    } finally { await db.systemSetting.deleteMany({ where: { key: mailSettingsKey } }); }
  });
  it("manages account memberships without replacing other units or restoring revoked access on login", async () => {
    const other = await createUnit(admin, `other-${crypto.randomUUID()}`, outsider.studentId!);
    await expect(addUnitMember(creator, unitId, outsider.id, "EDITOR")).rejects.toMatchObject({ status: 403 });
    await addUnitMember(admin, unitId, outsider.id, "EDITOR");
    expect(await db.unitMember.count({ where: { userId: outsider.id } })).toBe(2);
    await expect(addUnitMember(admin, unitId, outsider.id, "ADMIN")).rejects.toMatchObject({ status: 409 });
    await manageUnit(admin, unitId, { action: "member", userId: outsider.id, role: "ADMIN" });
    expect(await unitAccess(outsider, unitId, "manage")).toBe("ADMIN");
    await manageUnit(admin, unitId, { action: "member", userId: outsider.id, role: null });
    await enrollAllowlistedUser(outsider.id);
    expect(await db.unitMember.findUnique({ where: { unitId_userId: { unitId, userId: outsider.id } } })).toBeNull();
    expect(await db.unitMember.findUnique({ where: { unitId_userId: { unitId: other.unit.id, userId: outsider.id } } })).not.toBeNull();
  });
  it("binds pending qualifications to the selected role and keeps later login from restoring admin", async () => {
    await db.unitAllowlist.create({ data: { unitId, studentId: outsider.studentId!, role: "ADMIN" } });
    await addUnitMember(admin, unitId, outsider.id, "EDITOR");
    await enrollAllowlistedUser(outsider.id);
    expect(await unitAccess(outsider, unitId, "edit")).toBe("EDITOR");
    await manageUnit(admin, unitId, { action: "member", userId: outsider.id, role: "ADMIN" });
    await manageUnit(admin, unitId, { action: "member", userId: outsider.id, role: "EDITOR" });
    expect(await db.unitAllowlist.findUnique({ where: { unitId_studentId: { unitId, studentId: outsider.studentId! } } })).toMatchObject({ role: "EDITOR", userId: outsider.id });
    await manageUnit(admin, unitId, { action: "member", userId: outsider.id, role: null });
    await enrollAllowlistedUser(outsider.id);
    expect(await db.unitMember.findUnique({ where: { unitId_userId: { unitId, userId: outsider.id } } })).toBeNull();
  });
  it("rejects inactive units, removed accounts and disabled managers but permits data account membership", async () => {
    await db.user.update({ where: { id: outsider.id }, data: { disabled: true } });
    await expect(addUnitMember(admin, unitId, outsider.id, "ADMIN")).rejects.toMatchObject({ status: 400 });
    await addUnitMember(admin, unitId, outsider.id, "EDITOR");
    await db.user.update({ where: { id: editor.id }, data: { removedAt: new Date() } });
    await expect(addUnitMember(admin, unitId, editor.id, "EDITOR")).rejects.toMatchObject({ status: 404 });
    await db.dnsUnit.update({ where: { id: unitId }, data: { status: "REJECTED" } });
    await expect(addUnitMember(admin, unitId, admin.id, "EDITOR")).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: admin.id }, data: { globalRole: "USER" } });
    await expect(addUnitMember(admin, unitId, admin.id, "EDITOR")).rejects.toMatchObject({ status: 403 });
  });

});
