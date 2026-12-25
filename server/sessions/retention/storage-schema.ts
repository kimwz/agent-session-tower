import type { StorageDomainSchema } from '../../storage/contract.js';
import { ROW_CHUNK_BYTES, ROW_STAGE_COUNT, ROW_STAGE_INTENTS } from '../../storage/rows.js';
import { RETENTION_INTENT_BYTES } from './storage-codec.js';

const RETENTION_STAGE_BYTES = ROW_STAGE_INTENTS * RETENTION_INTENT_BYTES;

/** Published retention cutover; existing SQL authority never reimports legacy sources. */
export const retentionSchema: StorageDomainSchema = {
  domain: 'retention',
  preparation: { requiredArtifactVersion: '1.120.2', readerContract: 1, writerContract: 1 },
  cutover: { artifactVersion: '1.121.0', importContract: 1 },
  migrations: [{ version: 1, sql: `
CREATE TABLE retention_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL CHECK (revision > 0)) STRICT;
CREATE TABLE retention_metadata (
  kind TEXT NOT NULL CHECK (kind IN ('entry','policy','observation','journal','observations')), id TEXT NOT NULL,
  ordinal INTEGER NOT NULL, json TEXT NOT NULL, phase TEXT, archive_revision INTEGER, inactive_since TEXT,
  PRIMARY KEY (kind, id)
) STRICT;
CREATE INDEX retention_phase ON retention_metadata (phase) WHERE kind = 'entry';
CREATE INDEX retention_order ON retention_metadata (kind, ordinal);
CREATE TABLE retention_stages (
  intent TEXT PRIMARY KEY, owner_epoch INTEGER NOT NULL, bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= ${RETENTION_INTENT_BYTES}),
  sha256 TEXT NOT NULL, chunks INTEGER NOT NULL CHECK (chunks > 0 AND chunks <= ${Math.ceil(RETENTION_INTENT_BYTES / ROW_CHUNK_BYTES)})
) STRICT;
CREATE TABLE retention_stage_chunks (
  intent TEXT NOT NULL REFERENCES retention_stages(intent) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part >= 0), data TEXT NOT NULL, PRIMARY KEY (intent, part)
) STRICT;
`.trim() }, { version: 2, sql: `
CREATE TABLE retention_stage_bound_prepare (valid INTEGER NOT NULL CHECK (valid = 1)) STRICT;
INSERT INTO retention_stage_bound_prepare SELECT CASE WHEN count(*) <= ${ROW_STAGE_COUNT} AND coalesce(sum(bytes), 0) <= ${RETENTION_STAGE_BYTES} THEN 1 ELSE 0 END FROM retention_stages;
DROP TABLE retention_stage_bound_prepare;
CREATE TRIGGER retention_stage_bound_insert BEFORE INSERT ON retention_stages BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM retention_stages) >= ${ROW_STAGE_COUNT} OR (SELECT coalesce(sum(bytes), 0) FROM retention_stages) + NEW.bytes > ${RETENTION_STAGE_BYTES} THEN RAISE(ABORT, 'Retention staging reservation limit exceeded.') END;
END;
CREATE TRIGGER retention_stage_bound_update BEFORE UPDATE OF bytes ON retention_stages BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM retention_stages) > ${ROW_STAGE_COUNT} OR (SELECT coalesce(sum(bytes), 0) FROM retention_stages) - OLD.bytes + NEW.bytes > ${RETENTION_STAGE_BYTES} THEN RAISE(ABORT, 'Retention staging reservation limit exceeded.') END;
END;
`.trim() }],
};
