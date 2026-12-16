/**
 * learn.mjs —— 「人自己做一遍，我在旁边看」（0.65.0）。
 *
 * 为什么有这一层：`act` 试 3 次没成时（`handover.mjs`）最省事的解法不是再想一招，而是**让人做一遍**。
 * 但「让人做一遍」如果只是做完了事，下一次还得从头试 —— 所以这里把人的那一遍**录下来推成步骤**
 * （复用 0.41.0 的录屏教学生成器 `src\teach.mjs`：每 350 ms 采一拍焦点控件 + 鼠标 + 前台窗口，事后推步骤）。
 *
 * 与见行窗口里那颗「录屏教学」的分工：
 *   · 界面版：人自己回到界面里录、录完在界面上点保存成**场景**；
 *   · 这里的 `learn`：**模型驱动**的一个动作 —— `mode:"start"` 立刻返回（不占着调用，模型接着说话），
 *     人做完 `mode:"stop"` 收尾、推步骤、落盘，并把步骤摘要交回模型（写进报告/知识包由模型决定）。
 *
 * 两条硬口径（与 teach 一致，别在这里改松）：
 *   ① **只看不点**：采样只读，`learn` 不拿桌面租约、不派发输入、不激活窗口；
 *   ② **不留密码、不留坐标**：密码框只记「这一步要人来做」，步骤里不写坐标（回放按 UIA 名字现场找）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildRoutine, deriveSteps, recordTeach, MAX_MS, SAMPLE_MS } from '../teach.mjs';
import { stateDir } from '../license/license.mjs';

/** 默认录 3 分钟：够「点开单据 → 填几行 → 保存」走一遍；上限 10 分钟（`act learn` 这条自己的门，
 *  0.96.1 起界面 / CLI 的「录屏教学时长」不再设上限，两者别混）。 */
export const LEARN_DEFAULT_MS = 180_000;
export const LEARN_MAX_MS = MAX_MS;
/** stop 之后给采样循环多久收尾（引擎卡住时别让一次工具调用挂死）。 */
export const LEARN_STOP_WAIT_MS = 8000;

/** 落盘目录：`<状态目录>\learned\`（见行自己的状态目录，跟场景同一个根）。 */
export function learnedDir() {
  return join(stateDir(), 'learned');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 文件名里的标题：留字母数字与中文，其余变 `-`；空标题用时间戳。 */
function fileStem(title = '', now = new Date()) {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const slug = String(title ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 40);
  return `${stamp}${slug ? `-${slug}` : ''}`;
}

/**
 * 一个录制器（一个引擎进程一份就够；状态放在 `state.learn` 上）。
 * 采样怎么采从外面传 —— 台架喂合成样本就能测，不必真的动鼠标。
 */
export function createLearner() {
  const st = {
    status: 'idle', // idle | recording | done | error
    startedAt: 0,
    totalMs: 0,
    samples: 0,
    hint: '',
    stopRequested: false,
    task: null,
    result: null,
    error: '',
    title: '',
  };

  function snapshot() {
    const elapsedMs = st.status === 'recording' ? Date.now() - st.startedAt : (st.result?.elapsedMs ?? 0);
    return {
      status: st.status,
      startedAt: st.startedAt,
      totalMs: st.totalMs,
      samples: st.samples,
      hint: st.hint,
      elapsedMs,
      remainingMs: st.status === 'recording' ? Math.max(0, st.totalMs - elapsedMs) : 0,
      title: st.title,
      result: st.result,
      error: st.error,
    };
  }

  /**
   * 开录。**立刻返回**（不等人做完）—— 模型调完这条就要接着说话请人动手。
   * @param {object} opts
   * @param {() => Promise<object>} opts.sample  一拍采样（引擎的 focusedElement）
   * @param {(p:{x:number,y:number}) => Promise<object|null>} [opts.hitTest]  点击时补一次「光标底下是什么」
   * @param {number} [opts.ms] 录多久（默认 3 分钟，3 s–10 分钟）
   * @param {string} [opts.title] 这次录的是什么（落盘文件名 + 步骤标题）
   */
  async function start({ sample, hitTest = null, ms = LEARN_DEFAULT_MS, everyMs = SAMPLE_MS, title = '' } = {}) {
    if (typeof sample !== 'function') throw new Error('learn 需要 sample() —— 怎么采样要外面传');
    if (st.status === 'recording') throw new Error('已经在录了（要收尾就 learn mode:"stop"）');
    const total = Math.min(Math.max(Number(ms) || LEARN_DEFAULT_MS, 3000), LEARN_MAX_MS);
    Object.assign(st, {
      status: 'recording', startedAt: Date.now(), totalMs: total, samples: 0,
      hint: '', stopRequested: false, task: null, result: null, error: '', title: String(title ?? '').trim(),
    });
    st.task = (async () => {
      try {
        const recorded = await recordTeach({
          sample,
          hitTest,
          ms: total,
          everyMs,
          shouldStop: () => st.stopRequested,
          onTick: (tick) => { st.samples = tick.samples; st.hint = tick.hint; },
        });
        const derived = deriveSteps(recorded.samples);
        st.result = {
          steps: derived.steps,
          notes: [...derived.notes, ...recorded.errors],
          windows: derived.windows,
          truncated: derived.truncated,
          elapsedMs: recorded.elapsedMs,
          stopReason: recorded.stopReason,
          samples: recorded.samples.length,
        };
        st.status = 'done';
      } catch (error) {
        st.status = 'error';
        st.error = String(error?.message ?? error);
      }
    })();
    return snapshot();
  }

  /** 收尾：最多再等 `waitMs`（默认 8 s）采样循环退出，然后把推出来的步骤交回去。 */
  async function stop({ waitMs = LEARN_STOP_WAIT_MS } = {}) {
    if (st.status !== 'recording') return { ok: st.status === 'done', ...snapshot() };
    st.stopRequested = true;
    await Promise.race([st.task, sleep(waitMs)]);
    if (st.status === 'recording') {
      // 采样循环还卡着（引擎没回话）：不硬等，把「收尾没完成」如实交回去
      return { ok: false, ...snapshot(), note: `采样循环 ${Math.round(waitMs / 1000)} 秒内没退出（引擎可能卡住）` };
    }
    return { ok: st.status === 'done', ...snapshot() };
  }

  function status() {
    return snapshot();
  }

  /** 台架用：把状态清回 idle。 */
  function reset() {
    Object.assign(st, { status: 'idle', startedAt: 0, totalMs: 0, samples: 0, hint: '', stopRequested: false, task: null, result: null, error: '', title: '' });
  }

  return { start, stop, status, reset };
}

/** 一条步骤的人话（`3. click「保存」@金蝶云星空`）。 */
export function renderStep(step = {}) {
  const n = step.n ?? '?';
  const action = String(step.action ?? '?');
  const name = step.target?.name;
  const win = step.target?.windowTitle;
  const extra = step.manual ? '（要人来做：密码/口令，值没记）' : '';
  const where = name ? `「${name}」` : '';
  const inWin = win && win !== name ? ` @${win}` : '';
  const text = step.args?.text ? ` 文「${String(step.args.text).slice(0, 40)}」` : '';
  return `${n}. ${action}${where}${inWin}${text}${extra}${step.note ? ` · ${step.note}` : ''}`;
}

/** 只换窗口、不碰控件的动作：`routine.json` 里回放要用，给人看的那份步骤里不列（真机实拍 34 步里 21 步是它们）。 */
const NAV_ACTIONS = new Set(['activate', 'wait']);

/** 步骤清单（给模型/人看的；只列点/打字/双击，换窗口的 activate/wait 留在 json 与 routine 里）。 */
export function renderSteps(steps = [], { max = 40, skipNav = true } = {}) {
  const all = Array.isArray(steps) ? steps : [];
  const listed = skipNav ? all.filter((step) => !NAV_ACTIONS.has(String(step?.action ?? ''))) : all;
  const kept = listed.slice(0, max);
  const lines = kept.map((step, i) => renderStep({ ...step, n: i + 1 }));
  if (listed.length > max) lines.push(`…（还有 ${listed.length - max} 步没列，看落盘的 json）`);
  if (skipNav && listed.length < all.length) {
    lines.push(`（只列点 / 打字 / 双击；换窗口的 ${all.length - listed.length} 步 activate / wait 在 json 与 routine.json 里，回放时要用）`);
  }
  return lines.join('\n');
}

/** 落盘：`learned\<时间-标题>.json` + `.md` + 可回放的 `routine.json`。 */
export function saveLearned({ result = {}, title = '', sceneName = '' } = {}) {
  const dir = learnedDir();
  mkdirSync(dir, { recursive: true });
  const stem = fileStem(title);
  const at = new Date().toISOString();
  const steps = Array.isArray(result.steps) ? result.steps : [];
  const notes = Array.isArray(result.notes) ? result.notes : [];
  const windows = Array.isArray(result.windows) ? result.windows : [];

  const jsonFile = join(dir, `${stem}.json`);
  writeFileSync(jsonFile, `${JSON.stringify({
    version: 1,
    learnedAt: at,
    title: String(title ?? '').trim(),
    elapsedMs: result.elapsedMs ?? 0,
    samples: result.samples ?? 0,
    stopReason: result.stopReason ?? '',
    windows,
    steps,
    notes,
  }, null, 2)}\n`, 'utf8');

  const routineFile = join(dir, `${stem}.routine.json`);
  const routine = buildRoutine({
    name: (sceneName || 'learned-recording').replace(/[^a-z0-9._-]/gi, '-').toLowerCase(),
    title: String(title ?? '').trim() || '录下来的一次操作',
    steps: steps.map((step, i) => ({ ...step, n: i + 1 })),
    windows,
    createdAt: at,
  });
  writeFileSync(routineFile, `${JSON.stringify(routine, null, 2)}\n`, 'utf8');

  const mdFile = join(dir, `${stem}.md`);
  const md = [
    `# ${String(title ?? '').trim() || '录下来的一次操作'}`,
    '',
    `- 录于：${at}（${Math.round(Number(result.elapsedMs ?? 0) / 1000)} 秒 · ${result.samples ?? 0} 拍 · 收尾：${result.stopReason ?? '?'}）`,
    `- 窗口：${windows.length ? windows.join(' → ') : '（没认出来）'}`,
    '',
    '## 步骤（人做的那一遍，推出来的草稿）',
    '',
    steps.length ? renderSteps(steps, { max: 200 }) : '（一拍有效动作都没看到）',
    '',
    ...(notes.length ? ['## 没抄到的（存进场景前自己补）', '', ...notes.map((note) => `- ${note}`), ''] : []),
    '## 怎么用',
    '',
    `- 想让它以后照着做：把 \`${routineFile}\` 交给人，在见行界面「录屏教学」里核对后存成场景（或 \`seeact routine run\`）；`,
    `- 想写进知识包：步骤就在上面这一段，场景骨架照「## 界面路径 / ## 步骤 / ## 坑」写；`,
  ].join('\n');
  writeFileSync(mdFile, `${md}\n`, 'utf8');

  return { dir, file: jsonFile, markdown: mdFile, routine: routineFile, name: stem, steps: steps.length };
}

/** 收尾回执（中文，给模型照着往下做）。 */
export function learnedText({ result = {}, files = null } = {}) {
  const steps = Array.isArray(result.steps) ? result.steps : [];
  const notes = Array.isArray(result.notes) ? result.notes : [];
  const head = `learn ✓ 收了 ${Math.round(Number(result.elapsedMs ?? 0) / 1000)} 秒 · ${result.samples ?? 0} 拍 → ${steps.length} 步`;
  const lines = [head];
  if (steps.length) lines.push('', renderSteps(steps, { max: 20 }));
  if (notes.length) lines.push('', ...notes.slice(0, 6).map((note) => `· ${note}`));
  if (files) {
    lines.push('', `落盘：${files.file}`);
    lines.push(`可回放：${files.routine}（人核对过再存成场景）`);
  }
  lines.push('', '下一步：这就是「人的做法」—— 照它做一般一次就成（每一步的控件名都在上面）；要沉淀就写进场景/知识包，别只留在这次会话里。');
  return lines.join('\n');
}
