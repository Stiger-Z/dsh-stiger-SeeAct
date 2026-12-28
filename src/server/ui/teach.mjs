/**
 * 录屏教学：录制状态、采样与存成场景（2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出，行为逐字不变）。
 *
 * 录制期间服务端一次都不派发输入（只读采样引擎的 focusedElement / elementAt）；
 * 录制是一次长跑：start 只点火，进度靠 GET /api/teach/record 轮询。
 * 录制器状态（recorder / recState）每个 createUiServer 实例一份，与拆分前闭包同生命周期。
 */

import { readConfig } from '../../agent/config.mjs';
import { createState as createExecState, getEngine } from '../../core/exec.mjs';
import { defaultSettings } from '../../core/settings.mjs';
import { autoTriggers, defaultSceneName, parseTriggers, saveScene, sceneNameOk } from '../../scenes.mjs';
import { renderSkillMarkdown, validateRoutine } from '../../skill/routine.mjs';
import { buildRoutine, deriveSteps, recordTeach, summarizeSteps } from '../../teach.mjs';
import { json, readJson } from './http.mjs';

export function createTeach({ testEngine = null } = {}) {
  /* ---------------------------------------------------------------- 录屏教学（0.41.0 · A）
     跟「存成技能」的区别：那边抄的是**它自己做过**的步骤；这边抄的是**你亲手做**的一遍。
     所以采样必须是纯只读的（引擎的 `focused_element`：光标 / 鼠标两态 / 前台窗口 / 焦点控件），
     录制期间服务端一次都不派发输入 —— 这条别改，改了就成了「它趁我操作偷偷点东西」。
     录制是一次长跑（默认 60 s），HTTP 不能干等：`start` 只点火，进度靠 `GET /api/teach/record` 轮询。 */

  /** 录制专用的执行状态：只借引擎做只读采样，不跟聊天那条路抢同一个 state。
   *  0.48.0 拆采集台时把这行删了（只留两处引用），录屏教学一按就 ReferenceError 把整个服务打崩 —— 别删。 */
  const recState = createExecState();

const recorder = {
    status: 'idle', // idle | recording | done | error
    startedAt: 0,
    totalMs: 0,
    samples: 0,
    hint: '',
    steps: [],
    notes: [],
    windows: [],
    error: '',
    stopRequested: false,
    task: null,
  };

  function recorderState() {
    const elapsedMs = recorder.status === 'recording' ? Date.now() - recorder.startedAt : 0;
    return {
      ok: true,
      status: recorder.status,
      elapsedMs,
      totalMs: recorder.totalMs,
      samples: recorder.samples,
      hint: recorder.hint,
      steps: recorder.steps,
      notes: recorder.notes,
      windows: recorder.windows,
      error: recorder.error,
      summary: recorder.status === 'done' ? summarizeSteps({ steps: recorder.steps, notes: recorder.notes }) : '',
    };
  }

  async function handleTeachStart(req, res) {
    const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
    if (body === undefined) return;
    if (recorder.status === 'recording') return json(res, 409, { ok: false, error: '已经在录了' });
    // 录多久：body.seconds 优先（临时覆盖），否则用设置 → 运行参数「录屏教学时长」（0.49.0，默认 300 s；0.96.1 起不设上限）。
    // 1.1.36：设置里填 0 = 不限 —— 录到人点「停下」为止。**对外传 0 而不是 Infinity**：
    // JSON.stringify(Infinity) 会变成 null，界面那边就分不出「不限」和「还没开始」。
    const configuredSec = Number(readConfig().recordSeconds);
    const askedSec = Number(body.seconds) > 0 ? Math.max(Number(body.seconds), 1) : configuredSec;
    const totalMs = askedSec > 0 ? askedSec * 1000 : 0;
    const engine = testEngine ?? getEngine(recState, defaultSettings({}));
    Object.assign(recorder, {
      status: 'recording',
      startedAt: Date.now(),
      totalMs,
      samples: 0,
      hint: '',
      steps: [],
      notes: [],
      windows: [],
      error: '',
      stopRequested: false,
    });
    recorder.task = (async () => {
      try {
        const recorded = await recordTeach({
          sample: () => engine.focusedElement(),
          hitTest: async ({ x, y }) => {
            const hit = await engine.elementAt({ x, y });
            return hit?.element ?? null;
          },
          ms: totalMs > 0 ? totalMs : Infinity, // 0 = 不限：recordTeach 只在 shouldStop 时收工
          shouldStop: () => recorder.stopRequested,
          onTick: (tick) => {
            recorder.samples = tick.samples;
            recorder.hint = tick.hint;
          },
        });
        const derived = deriveSteps(recorded.samples);
        recorder.steps = derived.steps;
        recorder.notes = derived.notes;
        recorder.windows = derived.windows;
        recorder.hint = '';
        recorder.status = 'done';
        if (recorded.errors.length) recorder.notes = [...derived.notes, ...recorded.errors];
      } catch (error) {
        recorder.status = 'error';
        recorder.error = String(error?.message ?? error);
      }
    })();
    return json(res, 200, { ok: true, totalMs: recorder.totalMs, ...recorderState() });
  }

  async function handleTeachStop(req, res) {
    if (recorder.status !== 'recording') return json(res, 409, { ok: false, error: '现在没在录' });
    recorder.stopRequested = true;
    // 采样循环最多再走一拍就收；给它 8 s 收尾（引擎卡住时不至于让界面一直转圈）
    await Promise.race([recorder.task, new Promise((resolve) => setTimeout(resolve, 8000))]);
    return json(res, 200, recorderState());
  }

  async function handleTeachSave(req, res) {
    const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
    if (body === undefined) return;
    const steps = Array.isArray(body.steps) ? body.steps : recorder.steps;
    if (!steps.length) return json(res, 400, { ok: false, error: '一步都没有，存了也是空壳' });
    if (steps.length > 200) return json(res, 400, { ok: false, error: '步骤太多（>200）' });
    const name = String(body.name || '').trim() || defaultSceneName();
    if (!sceneNameOk(name)) {
      return json(res, 400, { ok: false, error: '任务ID 只能用小写字母/数字/点/下划线，且以字母开头（例：kingdee-order-entry）' });
    }
    const title = String(body.title || '').trim() || name;
    const pickedTriggers = parseTriggers(body.triggers);
    const routine = buildRoutine({
      name,
      title,
      steps: steps.map((step, i) => ({ ...step, n: i + 1 })),
      windows: Array.isArray(body.windows) && body.windows.length ? body.windows : recorder.windows,
    });
    const check = validateRoutine(routine);
    if (!check.ok) return json(res, 400, { ok: false, error: `这份草稿有问题：${check.errors.join('；')}` });
    const notes = Array.isArray(body.notes) ? body.notes.filter((n) => typeof n === 'string') : recorder.notes;
    const markdown = `${renderSkillMarkdown(routine)}${notes.length ? `\n## 录制时没抄到的（存之前自己补）\n\n${notes.map((note) => `- ${note}`).join('\n')}\n` : ''}`;
    const description = String(body.description || '').trim()
      || `录屏教学：在「${routine.preconditions[0]?.titleContains || '桌面'}」里照做的 ${routine.steps.length} 步（0.41.0）。`;
    // 2026-11-24：触发词不再让人填 —— 界面上那一格撤了，没给就按「任务名称 / 任务说明」当场生成
    const triggers = pickedTriggers.length ? pickedTriggers : autoTriggers({ title, description });
    const saved = saveScene({ routine, markdown, name, title, description, triggers });
    recorder.status = 'idle';
    recorder.steps = [];
    recorder.notes = [];
    recorder.windows = [];
    return json(res, 200, { ok: true, ...saved, channel: 'act', triggers, description });
  }

  return { recState, recorder, recorderState, handleTeachStart, handleTeachStop, handleTeachSave };
}
