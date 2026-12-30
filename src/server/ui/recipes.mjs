/**
 * 「例程」清单（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 * 扫场景目录里带 routine 的场景包（同一个场景既能被 agent 照做，也能被定时回放）。
 */
import { join } from 'node:path';

import { listScenes, scenesDir } from '../../scenes.mjs';

/**
 * 「例程」清单（0.99.0）——「新建定时任务」那个例程路径框不该让人凭记忆敲。
 *
 * 例程就是场景包里的 `routine.json`（录屏教学 / 存成技能存下来的那份，`scenes.mjs` 的 `ROUTINE_FILE`），
 * 所以扫一遍场景目录就够了，不另设目录：同一个场景既能被 agent 照做，也能被定时回放。
 * 只列**真有步骤**的（0 步的回放了也是空壳）；按改动时间倒序，最近存的那条排最前。
 */
export function listRecipes() {
  const root = scenesDir();
  return listScenes(root)
    .filter((scene) => scene.hasRoutine === true && scene.steps > 0)
    .map((scene) => ({
      name: scene.name,
      // 2026-11-24：`title` = 存场景时填的「任务名称」。下拉与提示都写它，别让人对着一串目录名挑例程。
      title: scene.title || scene.name,
      // `listScenes` 的 folder 只是目录名（不是全路径），拼回完整路径要拿它跟场景根拼
      path: join(root, scene.folder, 'routine.json'),
      folder: join(root, scene.folder),
      steps: scene.steps,
      triggers: scene.triggers,
      description: String(scene.description || '').slice(0, 140),
      updatedAt: scene.updatedAt,
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
