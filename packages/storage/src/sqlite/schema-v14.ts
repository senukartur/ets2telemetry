import type Database from 'better-sqlite3';

/**
 * Migration 14: a source held because an earlier version could not project it gets one new material version, so the
 * current projection checks it again; a projection that still fails holds it again. The SQL is fixed and reads no
 * evidence, so no single source can fail the upgrade. The head keeps its delivery mode and scan run. A source without
 * a change head, or one that joined another root, stays held.
 */
export function recheckProjectionHolds(db: Database.Database): void {
  const roots = db.prepare(`SELECT b.root_ref FROM upload_source_bindings b JOIN upload_change_heads h ON h.root_ref=b.root_ref
    JOIN logical_memberships m ON m.trip_ref=b.root_ref AND m.logical_ref=b.root_ref
    WHERE b.held=1 AND b.hold_reason='projection-invalid' ORDER BY b.root_ref`).pluck().all();
  for (const root of roots) {
    db.prepare('UPDATE upload_connection SET next_change=next_change+1 WHERE id=1').run();
    db.prepare(`UPDATE upload_change_heads SET position=(SELECT next_change-1 FROM upload_connection WHERE id=1),
      material_version=material_version+1,dirty=0 WHERE root_ref=?`).run(root);
    db.prepare(`INSERT INTO upload_source_transitions(position,root_ref,revision_ref,material_version,kind,mode,run_ref)
      SELECT position,root_ref,revision_ref,material_version,'context',mode,run_ref FROM upload_change_heads WHERE root_ref=?`).run(root);
    db.prepare('UPDATE upload_source_bindings SET held=0,hold_reason=NULL,pending=1 WHERE root_ref=?').run(root);
  }
}
