import {revise} from './logical-trips';
import {recheckProjectionHolds} from './upload-discovery';
// Forward-only schema migrations. Each version is applied once, records itself in `schema_migrations` and sets
// PRAGMA user_version; all pending versions run in one transaction. Released migrations are frozen.
import type Database from 'better-sqlite3';
import {SCHEMA_V1} from './schema-v1';
import {SCHEMA_V2} from './schema-v2';
import {SCHEMA_V3} from './schema-v3';
import {SCHEMA_V4} from './schema-v4';
import {SCHEMA_V5} from './schema-v5';
import {SCHEMA_V6} from './schema-v6';
import {SCHEMA_V7} from './schema-v7';
import {SCHEMA_V8} from './schema-v8';
import {SCHEMA_V9} from './schema-v9';
import {SCHEMA_V10} from './schema-v10';
import {SCHEMA_V11} from './schema-v11';

/** PRAGMA application_id of every database this application creates: the ASCII bytes 'ETS2'. */
export const APPLICATION_ID = 0x45545332;
export interface Migration {
  version: number; name: string; up(db: Database.Database): void;
  /** A table-rebuild step: the framework turns foreign keys off outside the transaction and checks them before commit. */
  foreignKeysOff?: boolean;
}
export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({version: 1, name: '0001-initial', up(db: Database.Database) { for (const statement of SCHEMA_V1) db.exec(statement); }}),
  // ET-016 (J6): fuel used, the trip close carrier, checkpoint job configurations and checkpoint-opened trips; rebuilds
  // job_configurations and trips.
  Object.freeze({version: 2, name: '0002-journal', foreignKeysOff: true, up(db: Database.Database) { for (const statement of SCHEMA_V2) db.exec(statement); }}),
  Object.freeze({version: 3, name: '0003-hard-mode', up(db: Database.Database) {for (const statement of SCHEMA_V3) db.exec(statement);}}),
  Object.freeze({version: 4, name: '0004-logical-trips', up(db: Database.Database) {for (const statement of SCHEMA_V4) db.exec(statement); let after=0n;for(;;){const rows=db.prepare('SELECT id FROM trips WHERE id>? ORDER BY id LIMIT 100').all(after) as {id:bigint}[];if(!rows.length)break;for(const row of rows)revise(db,row.id);after=rows.at(-1)!.id;}}}),
  Object.freeze({version: 5, name: '0005-upload-projections', up(db: Database.Database) {for (const statement of SCHEMA_V5) db.exec(statement);}}),
  Object.freeze({version: 6, name: '0006-upload-ownership-queue', up(db: Database.Database) {for (const statement of SCHEMA_V6) db.exec(statement);}}),
  Object.freeze({version: 7, name: '0007-trailer-baselines', up(db: Database.Database) {for (const statement of SCHEMA_V7) db.exec(statement);}}),
  Object.freeze({version: 8, name: '0008-haulmp-mode', foreignKeysOff: true, up(db: Database.Database) {for (const statement of SCHEMA_V8) db.exec(statement);}}),
  // ET-112b2: membership decisions and per-session profile boundaries; additive, no backfill.
  Object.freeze({version: 9, name: '0009-membership-decisions', up(db: Database.Database) {for (const statement of SCHEMA_V9) db.exec(statement);}}),
  // ET-112c: the logical trip's distance and fuel engine and the engine-1 ledger flags; additive, no backfill.
  Object.freeze({version: 10, name: '0010-quantity-engine', up(db: Database.Database) {for (const statement of SCHEMA_V10) db.exec(statement);}}),
  Object.freeze({version: 11, name: '0011-qualification-results', up(db: Database.Database) {for (const statement of SCHEMA_V11) db.exec(statement);}}),
  Object.freeze({version: 12, name: '0012-cargo-classifications', up(db: Database.Database) {
    db.exec(`ALTER TABLE trips ADD COLUMN cargo_classification TEXT CHECK (cargo_classification IS NULL OR
      (length(cargo_classification) <= 1024 AND json_valid(cargo_classification) AND json_type(cargo_classification) = 'object'));
      ALTER TABLE trips ADD COLUMN cargo_classification_generation TEXT CHECK (cargo_classification_generation IS NULL OR length(cargo_classification_generation) = 36);`);
  }}),
  Object.freeze({version: 13, name: '0013-sample-cargo-damage', up(db: Database.Database) {
    db.exec('ALTER TABLE samples ADD COLUMN cargo_damage_fraction REAL CHECK (cargo_damage_fraction BETWEEN 0 AND 1)');
  }}),
  // A restart close of an interrupted group was refused as a contradictory projection; its held sources are checked again.
  Object.freeze({version: 14, name: '0014-recheck-projection-holds', up(db: Database.Database) {recheckProjectionHolds(db);}})
]);

/** The schema version a migration list produces; versions must be 1, 2, ... without gaps. */
export function supportedVersion(migrations: readonly Migration[]): number {
  migrations.forEach((m, index) => { if (m.version !== index + 1 || !m.name) throw new RangeError('Migrations must be numbered 1, 2, ... without gaps'); });
  if (!migrations.length) throw new RangeError('At least one migration is required');
  return migrations.length;
}

/** Applies steps inside the caller's transaction and records each one with the pre-migration backup, if any. */
export function applySteps(db: Database.Database, steps: readonly Migration[], context: {nowMs: number; appVersion: string; backup?: {fileName: string; sha256: string}}): void {
  for (const step of steps) {
    step.up(db);
    db.pragma(`user_version = ${step.version}`);
    // Prepared after the step: version 1 creates the table itself.
    db.prepare('INSERT INTO schema_migrations (version, name, applied_utc_ms, app_version, backup_file_name, backup_sha256) VALUES (?, ?, ?, ?, ?, ?)').run(step.version, step.name, context.nowMs, context.appVersion, context.backup?.fileName ?? null, context.backup?.sha256 ?? null);
  }
}

/** Fails the surrounding transaction unless foreign keys and the quick integrity check pass. */
export function checkIntegrity(db: Database.Database, check: 'quick_check' | 'integrity_check' = 'quick_check'): void {
  if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Foreign key check failed');
  if (db.pragma(check, {simple: true}) !== 'ok') throw new Error('Integrity check failed');
}
