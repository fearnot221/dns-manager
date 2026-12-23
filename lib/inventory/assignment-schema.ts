import { z } from "zod";

export const maxTransferRecords = 200;
const id = z.string().regex(/^[a-f0-9]{64}$/);
const unitId = z.string().trim().min(1).max(100);
const expectedUpdatedAt = z.iso.datetime();
export const assignmentSchema = z.union([
  z.object({ id, zoneName: z.string().min(1).max(253), recordName: z.string().min(1).max(253), recordType: z.string().min(1).max(20), content: z.string().max(65535), expectedUpdatedAt: expectedUpdatedAt.nullable(), unitId }).strict(),
  z.object({ sourceUnitId: unitId, unitId, records: z.array(z.object({ id, expectedUpdatedAt }).strict()).min(1).max(maxTransferRecords) }).strict(),
]);
export type AssignmentInput = z.infer<typeof assignmentSchema>;
