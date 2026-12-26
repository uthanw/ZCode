import type { DatabaseSync } from "node:sqlite";
import { tableExists } from "#src/project-storage/schema.js";

/**
 * 把旧持库身份的组织数据交给 local。
 * 原因：Web 工作台曾以 remote:server:<id> 持库；改为 local 后若不接管，已有项目与会话会从列表消失，
 * 恢复会话也会报 project.host-mismatch。规则见 packages/server/spec/web-server-local-owner.md。
 * 以远程 identity 为键的行属于桌面远程连接，改 host_id 会让键与归属矛盾，因此不接管。
 */
export function adoptHostOwnership(db: DatabaseSync, fromHostId: string): number {
  if (fromHostId === "local") return 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    let changed = 0;
    const projects = db
      .prepare("SELECT project_id,name,deleted FROM projects WHERE host_id=? ORDER BY position")
      .all(fromHostId);
    const nameTaken = db.prepare(
      "SELECT 1 FROM projects WHERE host_id='local' AND name=? AND deleted=0",
    );
    const moveProject = db.prepare("UPDATE projects SET host_id='local',name=? WHERE project_id=?");
    for (const project of projects) {
      const baseName = String(project.name);
      let name = baseName;
      // 唯一索引只约束未删除项目；已删除项目保留原名，恢复时由仓库处理重名。
      for (let suffix = 2; project.deleted === 0 && nameTaken.get(name); suffix++)
        name = `${baseName} (${suffix})`;
      changed += Number(moveProject.run(name, project.project_id!).changes);
    }
    if (tableExists(db, "tasks"))
      changed += Number(
        db
          .prepare(`UPDATE tasks SET host_id='local' WHERE host_id=? AND workspace_key NOT LIKE 'remote:%'
          AND NOT EXISTS(SELECT 1 FROM tasks other WHERE other.host_id='local' AND other.task_id=tasks.task_id)`)
          .run(fromHostId).changes,
      );
    for (const table of ["automations", "off_peak_tasks"]) {
      if (!tableExists(db, table)) continue;
      changed += Number(
        db
          .prepare(
            `UPDATE ${table} SET host_id='local' WHERE host_id=? AND workspace_key NOT LIKE 'remote:%'`,
          )
          .run(fromHostId).changes,
      );
    }
    db.exec("COMMIT");
    return changed;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
