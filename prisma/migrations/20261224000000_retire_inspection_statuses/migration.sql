BEGIN;
-- Keep the original status on historical DnsInspection snapshots.
UPDATE "DnsRecordMetadata"
SET "recordStatus" = 'DEPRECATED',
    "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
    "updatedBy" = 'migration:retire_inspection_statuses'
WHERE "recordStatus" IN ('RESERVED', 'DISABLED');

ALTER TABLE "DnsRecordMetadata"
  DROP CONSTRAINT "DnsRecordMetadata_recordStatus_check",
  ADD CONSTRAINT "DnsRecordMetadata_recordStatus_check"
    CHECK ("recordStatus" IN ('IN_USE', 'DEPRECATED'));
COMMIT;
