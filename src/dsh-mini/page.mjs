// DSH 执行小窗的页面：自包含 HTML/CSS/JS，不引用任何外部资源。
//
// 壳子（installer/shell/Program.cs）只负责窗口、贴边、透明度、置顶与消息通道；
// 会话数据、发送、停止、展开都走本机的 `/dsh-stiger-SeeAct/mini/*` 路由。
// 页面只拿到一个短命随机 token（启动时生成），不接触 sessionId。

function safeNonce(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '');
}

function scriptLiteral(value) {
  // 放进 <script> 的字符串：除了 JSON 转义，还要挡掉 </script> 与 U+2028/U+2029。
  return JSON.stringify(String(value ?? ''))
    .replace(/[<>&\u2028\u2029]/g, (ch) => {
      const code = ch.charCodeAt(0).toString(16).padStart(4, '0');
      return `\\u${code}`;
    });
}

export function renderMiniPage({ token = '', nonce = '', base = '/dsh-stiger-SeeAct/mini' } = {}) {
  const attr = nonce ? ` nonce="${safeNonce(nonce)}"` : '';
  const tokenLiteral = scriptLiteral(token);
  const baseLiteral = scriptLiteral(base || '/dsh-stiger-SeeAct/mini');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI见行 · 执行</title>
<style${attr}>
:root {
  color-scheme: light dark;
  /* DSH 桌面端设计令牌（浅色）；对照文档见交付目录《02-DSH桌面端-视觉基准与插件实现对照.md》。 */
  --bg: #ffffff;
  --head: #f9fafb;
  --input: #ffffff;
  --line: rgba(0, 0, 0, 0.10);
  --line-soft: rgba(0, 0, 0, 0.04);
  --text: #0f1115;
  --text-2: #61666b;
  --muted: #61666b;
  --hint: #61666b;
  --link: #4868b2;
  --accent: #4176e6;
  --idle: #d4d4d4;
  --bad: #ec1313;
  --bad-soft: rgba(236, 19, 19, 0.06);
  --bad-line: rgba(236, 19, 19, 0.28);
  --btn-info: #4868b2;
  --btn-info-hover: #2f4c8f;
  --btn-info-active: #34415b;
  --btn-info-ink: #ffffff;
  --hover: rgba(38, 49, 72, 0.06);
  --active: rgba(38, 49, 72, 0.10);
  --nav-active: #ebeef2;
  --focus: #4176e6;
  --shadow-soft: 0 0 0 0.5px var(--line), 0 8px 24px rgba(0, 0, 0, 0.06);
  --scrollbar: #e5e5e5;
  --scrollbar-hover: #d4d4d4;
  --r-xs: 4px;
  --r-sm: 8px;
  --r: 12px;
  --r-lg: 16px;
  --r-xl: 20px;
  --r-panel: 28px;
  --r-pill: 999px;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Microsoft YaHei UI", "DengXian", "SimHei", system-ui, "Helvetica Neue", Helvetica, Arial, sans-serif;
  --lh: 22px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #151517;
    --head: #1b1b1c;
    --input: #2c2c2e;
    --line: rgba(255, 255, 255, 0.12);
    --line-soft: rgba(255, 255, 255, 0.06);
    --text: #f9fafb;
    --text-2: #cfd3d6;
    --muted: #adb2b8;
    --hint: #adb2b8;
    --link: #7aaaff;
    --accent: #7aaaff;
    --idle: #545557;
    --bad: #f25a5a;
    --bad-soft: rgba(242, 90, 90, 0.12);
    --bad-line: rgba(242, 90, 90, 0.30);
    --btn-info: #7aaaff;
    --btn-info-hover: #4176e6;
    --btn-info-active: #4176e6;
    --btn-info-ink: #000000;
    --hover: rgba(255, 255, 255, 0.08);
    --active: rgba(255, 255, 255, 0.14);
    --nav-active: #43454a;
    --focus: #7aaaff;
    --shadow-soft: 0 0 0 0.5px var(--line), 0 8px 24px rgba(0, 0, 0, 0.28);
    --scrollbar: #3c3c3d;
    --scrollbar-hover: #545557;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font);
  font-size: 14px;
  line-height: var(--lh);
}
body { overflow: hidden; -webkit-font-smoothing: antialiased; }
button, textarea, input { font: inherit; color: inherit; }
button { -webkit-tap-highlight-color: transparent; }
#shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  overflow: hidden;
}
.head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 40px;
  padding: 5px 8px 5px 12px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--head);
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}
.head:active { cursor: grabbing; }
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: var(--r-pill);
  background: var(--idle);
}
.dot.busy { background: var(--accent); }
.dot.bad { background: var(--bad); }
.state {
  flex: none;
  font-size: 12px;
  line-height: 16px;
  color: var(--muted);
  white-space: nowrap;
}
.title {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 22px;
  font-family: var(--font);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.grow { flex: 1 1 auto; min-width: 0; }
.btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 28px;
  height: 28px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
@media (hover: hover) {
  .btn:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .btn[aria-pressed="true"]:hover:not(:disabled) { background: var(--active); }
  .btn.send:hover:not(:disabled) {
    background: var(--btn-info-hover);
    color: var(--btn-info-ink);
  }
  .btn.queueAct:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
}
.btn:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.btn[aria-pressed="true"] {
  background: var(--nav-active);
  color: var(--text);
}
.btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.btn.send {
  width: 32px;
  min-width: 32px;
  height: 32px;
  padding: 0;
  border-color: transparent;
  border-radius: 50%;
  background: var(--btn-info);
  color: var(--btn-info-ink);
}
.btn.stop {
  width: 32px;
  min-width: 32px;
  height: 32px;
  padding: 0;
  border-color: var(--line);
  border-radius: 50%;
  background: transparent;
  color: var(--text);
}
.btn.send:active:not(:disabled) {
  background: var(--btn-info-active);
  color: var(--btn-info-ink);
}
.btn.send:disabled {
  background: var(--btn-info);
  color: var(--btn-info-ink);
  opacity: 0.4;
}
.btn.stop:disabled {
  background: transparent;
  color: var(--text);
  opacity: 0.4;
}
.btn.queueAct {
  height: 26px;
  width: 26px;
  min-width: 26px;
  padding: 0;
  border-color: var(--line);
  border-radius: var(--r-xs);
  color: var(--text-2);
}
.btn.iconBtn {
  width: 28px;
  min-width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--r-sm);
  color: var(--muted);
}
.btn.queueToggle {
  width: 24px;
  min-width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--r-xs);
  color: var(--muted);
}
.ico {
  display: inline-block;
  flex: none;
  width: 16px;
  height: 16px;
  background-color: currentColor;
  -webkit-mask: var(--ico) center / contain no-repeat;
  mask: var(--ico) center / contain no-repeat;
}
.ico-send {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath fill='black' d='M6.97211 1.94476C7.55785 1.35914 8.50767 1.35919 9.09343 1.94476L13.921 6.77228L13.2138 7.47939L8.38632 2.65187C8.19108 2.45682 7.87443 2.45677 7.67922 2.65187L2.74397 7.58711L2.03687 6.88L6.97211 1.94476Z'/%3E%3Cpath fill='none' stroke='black' stroke-width='1.4' d='M7.97571 14.5732L8.02421 2.34139'/%3E%3C/svg%3E");
}
.ico-stop {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect x='4' y='4' width='8' height='8' rx='1.5' fill='black'/%3E%3C/svg%3E");
}
.ico-edit {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8.85596 2.19971H4.19971C3.09514 2.19971 2.19971 3.09514 2.19971 4.19971V11.8003C2.19971 12.9049 3.09514 13.8003 4.19971 13.8003H11.8003C12.9049 13.8003 13.8003 12.9049 13.8003 11.8003V7.89893'/%3E%3Cpath d='M7.7849 8.23878L13.888 2.13574'/%3E%3C/svg%3E");
}
.ico-trash {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1.28149 3.88831H14.7187'/%3E%3Cpath d='M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833'/%3E%3Cpath d='M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831'/%3E%3Cpath d='M6.44946 6.98926V11.1238'/%3E%3Cpath d='M9.55054 6.98926V11.1238'/%3E%3C/svg%3E");
}
.ico-close {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round'%3E%3Cpath d='M2.5 2.5L13.5 13.5'/%3E%3Cpath d='M13.5 2.5L2.5 13.5'/%3E%3C/svg%3E");
}
.ico-check {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4'/%3E%3C/svg%3E");
}
.ico-paperclip {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12.75 4.5V9.5C12.75 10.7598 12.2496 11.968 11.3588 12.8588C10.468 13.7496 9.25978 14.25 8 14.25C6.74022 14.25 5.53204 13.7496 4.64124 12.8588C3.75045 11.968 3.25 10.7598 3.25 9.5V5C3.25 4.13805 3.59241 3.3114 4.2019 2.7019C4.8114 2.09241 5.63805 1.75 6.5 1.75C7.36195 1.75 8.1886 2.09241 8.7981 2.7019C9.40759 3.3114 9.75 4.13805 9.75 5V9.5C9.75 9.96413 9.56563 10.4092 9.23744 10.7374C8.90925 11.0656 8.46413 11.25 8 11.25C7.53587 11.25 7.09075 11.0656 6.76256 10.7374C6.43437 10.4092 6.25 9.96413 6.25 9.5V5.5'/%3E%3C/svg%3E");
}
.ico-chevron {
  --ico: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='1 1 14 14' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6'/%3E%3C/svg%3E");
}
/* 箭头表示点下去做什么：折叠时朝上（展开），展开后朝下（折叠）。 */
.queueToggle .ico-chevron { transform: rotate(180deg); }
.queueToggle[aria-expanded="true"] .ico-chevron { transform: none; }
@media (pointer: coarse) {
  .btn.queueAct { height: 32px; width: 32px; min-width: 32px; }
  .btn.queueToggle { width: 30px; min-width: 30px; height: 30px; }
}
.main {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px 6px;
  overflow-y: auto;
  overflow-x: hidden;
}
.action {
  flex: none;
  min-height: 20px;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.action.live { color: var(--link); }
.action.failed { color: var(--bad); }
/* 不是失败，只是桌面被别的任务占着：用中性色，不借红色。 */
.action.waiting { color: var(--text-2); }
.said {
  flex: 0 1 auto;
  font-size: 14px;
  line-height: 22px;
  color: var(--text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.said.placeholder { color: var(--hint); }
/* 有排队时收紧日志区；排队面板独立停靠在输入框上方，折叠只显示“N 条排队消息”和最近回复，
   展开只显示队列明细。队列不再放在主区滚动容器里，避免被裁切或随日志滚走。 */
.main.has-queue {
  gap: 3px;
  padding-top: 5px;
  padding-bottom: 3px;
}
.main.has-queue .action { min-height: 18px; line-height: 18px; }
.main.has-queue .said {
  flex: 0 0 auto;
  line-height: 20px;
  -webkit-line-clamp: 1;
}
.main.has-queue.queue-open { padding-top: 0; padding-bottom: 0; }
.main.has-queue.queue-open > .action,
.main.has-queue.queue-open > .said { display: none; }
.main.has-queue.queue-open > .wait { display: none; }
/* 输入卡长高后主区不够用：先只收起放不下的回复行，保住完整的动作行；连动作行都放不下才整块留空。
   不按固定高度猜，按每个文本块实际排完后的下缘判断，避免露半个字。 */
.main.has-queue.queue-said-clipped > .said { display: none; }
.main.has-queue.queue-main-clipped > .action,
.main.has-queue.queue-main-clipped > .said { display: none; }
.main.has-queue.queue-main-clipped > .wait { display: none; }
/* 排队或断连告警同时出现时，先露告警；队列仍可在主区滚动查看/操作。 */
.main.has-error > .error { order: -1; }
.meta {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 18px;
  font-size: 12px;
  line-height: 18px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.pending { white-space: nowrap; }
.pending { color: var(--link); }
/* 对齐 DSH 客户端的 QueueDock：与输入卡同宽同轴，顶部圆角、底部直角，
   向上收起 3px 塞到输入卡下面，两块读作同一个相连的表面。 */
.queuePanel {
  /* 输入框长高或窗口很矮时，优先压主区；展开后由 fitQueueLayout 按整行高度分配列表视口。
     35px 保住“N 条排队消息”标题，明细行本身不参与压缩。 */
  flex: 0 1 auto;
  min-height: 35px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  /* 下缘要塞进输入卡 3px；多留 5px，明细末行（含字形下缘）不被输入卡盖住。 */
  padding: 2px 6px 8px;
  margin: 0 8px -3px;
  border: 1px solid var(--line-soft);
  border-bottom: 0;
  border-radius: var(--r-lg) var(--r-lg) 0 0;
  background: var(--head);
}
.queueHead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.queueTitle {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--text-2);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.queueList {
  flex: 0 1 auto;
  min-height: 0;
  list-style: none;
  /* 常态一次完整露出两条明细：36 + 3 + 36 = 75；余量只够一行时由脚本内联改成 36，不露半行。 */
  max-height: 75px;
  margin: 2px 0 0;
  padding: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.queueItem {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  /* 和原生 QueueDock 的行高口径一致；单行、双行、编辑态的行高稳定，滚动不会卡在半行。 */
  min-height: 36px;
}
.queueText {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--text);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.queueMeta {
  flex: none;
  font-size: 11px;
  line-height: 18px;
  color: var(--muted);
  white-space: nowrap;
}
.queueEdit {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 40px;
  max-height: 96px;
  padding: 4px 6px;
  border: 1px solid var(--line);
  border-radius: var(--r-xs);
  background: var(--input);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  resize: none;
  overflow-y: auto;
}
.queueEdit:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
.queueEmpty {
  font-size: 12px;
  line-height: 18px;
  color: var(--muted);
}
.error {
  flex: none;
  padding: 6px 8px;
  border: 1px solid var(--bad-line);
  border-radius: var(--r-sm);
  background: var(--bad-soft);
  color: var(--text);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
/* 「桌面被占，先等着」：一句人话 + 下一步，中性底不是报错。
   250px 高的小窗里只占 2 行，有真错误时让位（见 refreshWait）。 */
.wait {
  flex: none;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: var(--head);
  color: var(--text-2);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.main.has-queue .wait { -webkit-line-clamp: 1; }
/* 最小窗口（300×190）主区只有约 60px：等待时只留提示本身（两行说完），
   动作行与回复行先让位，不露半截字。 */
@media (max-height: 210px) {
  .main.has-wait .action,
  .main.has-wait .said { display: none; }
  .main.has-wait { gap: 3px; padding-bottom: 0; }
  .main.has-wait .wait { padding: 4px 8px; }
}
.composer {
  flex: none;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  margin: 0 8px 8px;
  padding: 5px 6px 5px 14px;
  border: 0;
  border-radius: var(--r-panel);
  background: var(--input);
  box-shadow: var(--shadow-soft);
  transition: box-shadow 100ms ease;
}
.composer.dragging {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.composer:focus-within {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
/* 队列在时两块是一张卡：上角只由队列的顶圆角负责，输入卡只留底圆角。
   否则队列的方底会从输入卡上圆角两侧露出来，接缝出现两个暗色豁口。 */
.queuePanel:not([hidden]) + .composer {
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}
.composeRow {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  min-width: 0;
}
.files {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.fileChip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-height: 24px;
  padding: 1px 2px 1px 8px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  background: var(--head);
  color: var(--text-2);
  font-size: 11px;
  line-height: 16px;
}
.fileName {
  min-width: 0;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fileState {
  flex: none;
  color: var(--muted);
}
.fileChip.error {
  border-color: var(--bad-line);
  background: var(--bad-soft);
}
.fileChip.error .fileState { color: var(--bad); }
.fileRemove {
  flex: none;
  width: 20px;
  min-width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 50%;
  color: var(--muted);
}
.fileRemove .ico { width: 12px; height: 12px; }
.fileRemove:disabled { opacity: 0.4; cursor: default; }
textarea {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 28px;
  max-height: 64px;
  padding: 5px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--text);
  font-size: 14px;
  line-height: 22px;
  resize: none;
  overflow-y: auto;
  outline: none;
}
textarea::placeholder { color: var(--hint); opacity: 1; }
textarea:focus, textarea:focus-visible { outline: none; }
textarea:disabled { opacity: 0.6; }
.foot {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 39px;
  padding: 5px 8px;
  border-top: 1px solid var(--line-soft);
  background: var(--bg);
}
/* 展开队列时普通预算若连一行完整明细都放不下（例如两附件的高输入卡），暂收起辅助工具栏把高度让给队列。 */
#shell.queue-cramped .foot { display: none; }
.docks { display: flex; align-items: center; gap: 4px; }
.dock { width: 28px; padding: 0; }
.op-label {
  flex: none;
  font-size: 12px;
  line-height: 16px;
  color: var(--muted);
}
.op {
  flex: none;
  width: 64px;
  height: 24px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.op:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@supports not selector(::-webkit-scrollbar) {
  #shell, #shell * {
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar) transparent;
  }
}
::-webkit-scrollbar { width: 5px; height: 5px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  border-radius: var(--r-pill);
  background: var(--scrollbar);
}
@media (hover: hover) {
  ::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-hover); }
}
::-webkit-scrollbar-corner { background: transparent; }
@media (prefers-reduced-motion: reduce) {
  .btn, .composer { transition: none; }
}
@media (forced-colors: active) {
  .btn, .btn.send, .btn.stop, .error, .wait, .queuePanel, .fileChip, .queueEdit { border-color: ButtonText; }
  /* 系统强制配色会抹掉遮罩图标；只让 .ico 保留绘制，并用系统文字色填遮罩。 */
  .ico { forced-color-adjust: none; background-color: ButtonText; }
  .composer {
    border: 1px solid ButtonText;
    box-shadow: none;
  }
  .btn[aria-pressed="true"] { border-color: Highlight; }
  .btn:focus-visible, .op:focus-visible, .composer:focus-within {
    outline: 2px solid Highlight;
  }
  textarea { color: CanvasText; }
  .error { background: Canvas; color: CanvasText; }
  .wait { background: Canvas; color: CanvasText; }
}
</style>
</head>
<body>
<div id="shell">
  <header id="head" class="head">
    <span id="dot" class="dot" aria-hidden="true"></span>
    <span id="state" class="state" role="status" aria-live="polite">连接中</span>
    <span class="title">AI见行</span>
    <span class="grow"></span>
    <button id="lock" class="btn" type="button" aria-pressed="true" aria-label="置顶窗口" title="置顶窗口">置顶</button>
    <button id="expand" class="btn" type="button" title="还回主窗口">展开</button>
  </header>
  <main class="main" id="main">
    <div id="action" class="action" role="status" aria-live="polite">等待下一步动作</div>
    <div id="said" class="said placeholder" aria-live="polite">说一件事，我来动手。</div>
    <div id="wait" class="wait" role="status" aria-live="polite" hidden></div>
    <div class="meta" id="meta" hidden>
      <span id="pending" class="pending" hidden>主窗等你接手</span>
    </div>
    <div id="error" class="error" role="alert" hidden></div>
  </main>
  <div id="queue" class="queuePanel" role="group" aria-label="排队消息" hidden>
    <div class="queueHead">
      <span class="queueTitle"><span id="queueCount">0</span> 条排队消息</span>
      <button id="queueToggle" class="btn queueToggle" type="button" aria-expanded="false" aria-controls="queueList" aria-label="展开排队" title="展开排队，查看明细" hidden><span class="ico ico-chevron" aria-hidden="true"></span></button>
    </div>
    <ol id="queueList" class="queueList"></ol>
  </div>
  <form id="form" class="composer" autocomplete="off">
    <div id="files" class="files" role="list" aria-label="附件" hidden></div>
    <div class="composeRow">
      <label class="sr" for="input">对小窗说一句</label>
      <textarea id="input" name="input" rows="1" maxlength="100000" placeholder="接着说一句…"></textarea>
      <button id="attach" class="btn iconBtn" type="button" title="添加文件或截图（也可以粘贴、拖进来）" aria-label="添加文件或截图" hidden><span class="ico ico-paperclip" aria-hidden="true"></span></button>
      <input id="fileInput" type="file" multiple hidden>
      <button id="stop" class="btn stop" type="button" title="停止这一轮" aria-label="停止" hidden><span class="ico ico-stop" aria-hidden="true"></span></button>
      <button id="send" class="btn send" type="submit" title="发送这一句" aria-label="发送" disabled><span class="ico ico-send" aria-hidden="true"></span></button>
    </div>
  </form>
  <footer class="foot">
    <div class="docks" role="group" aria-label="贴边位置">
      <button class="btn dock" type="button" data-dock="left" aria-pressed="false" aria-label="贴左边" title="贴左边">左</button>
      <button class="btn dock" type="button" data-dock="right" aria-pressed="true" aria-label="贴右边" title="贴右边">右</button>
      <button class="btn dock" type="button" data-dock="top" aria-pressed="false" aria-label="贴上边" title="贴上边">上</button>
      <button class="btn dock" type="button" data-dock="bottom" aria-pressed="false" aria-label="贴下边" title="贴下边">下</button>
    </div>
    <span class="grow"></span>
    <label class="op-label" for="opacity">透明</label>
    <input id="opacity" class="op" type="range" min="35" max="100" step="1" value="92" aria-label="窗口透明度">
  </footer>
</div>
<script${attr}>
(function () {
  'use strict';
  var TOKEN = ${tokenLiteral};
  var BASE = ${baseLiteral};
  var POLL_MS = 600;
  var MAX_FAILS = 5;
  var DOCK_EDGES = ['left', 'right', 'top', 'bottom'];
  var MAX_LEGACY_TEXT = 4000;
  var MAX_FILE_BYTES = 12 * 1024 * 1024;
  var DRAFT_DEBOUNCE_MS = 120;

  function $(id) { return document.getElementById(id); }
  var el = {
    shell: $('shell'),
    dot: $('dot'),
    state: $('state'),
    head: $('head'),
    lock: $('lock'),
    expand: $('expand'),
    main: $('main'),
    action: $('action'),
    said: $('said'),
    wait: $('wait'),
    queue: $('queue'),
    queueCount: $('queueCount'),
    queueToggle: $('queueToggle'),
    queueList: $('queueList'),
    meta: $('meta'),
    pending: $('pending'),
    error: $('error'),
    form: $('form'),
    files: $('files'),
    input: $('input'),
    attach: $('attach'),
    fileInput: $('fileInput'),
    stop: $('stop'),
    send: $('send'),
    opacity: $('opacity'),
    foot: typeof document.querySelector === 'function' ? document.querySelector('.foot') : null,
    docks: Array.prototype.slice.call(document.querySelectorAll('[data-dock]'))
  };

  var state = null;
  var localError = '';
  var netError = '';
  var failCount = 0;
  var pollTimer = 0;
  var polling = false;
  var sending = false;
  var stopping = false;
  var expanding = false;
  var closing = false;
  var handedOff = false;
  var locked = true;
  var dock = 'right';
  var opacity = 0.92;
  var queueSig = '';
  var queueBusy = false;
  // 队列操作的回包也属于发起时的小窗 epoch：切会话后让在途回包失效，不能拿旧 id 改新队列。
  var queueOpSerial = 0;
  var queueButtons = [];
  // 任何非空队列都先只显示条数；只有用户点开（或正在编辑已展开的条目）才渲染明细。
  var queueExpanded = false;
  var editingId = '';
  var editingText = '';
  var filesSig = '';
  var fileButtons = [];
  var localUploads = [];
  var localUploadSeq = 0;
  var uploadChain = Promise.resolve();
  var removingIds = {};
  var pollSerial = 0;
  var stateHold = false;
  var stateHoldTarget = 0;
  var draftTimer = 0;
  var draftChain = Promise.resolve(true);
  var draftValue = null;
  var draftEpoch = -1;
  var draftSeq = 0;
  var seenEpoch = -1;
  var composing = false;
  var submitting = false;
  var awaitingClear = false;

  function shellSupported() {
    return !!(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function');
  }

  function shellSend(message) {
    try {
      if (!shellSupported()) return false;
      window.chrome.webview.postMessage(message);
      return true;
    } catch (error) {
      return false;
    }
  }

  function apiUrl(path) {
    return BASE + '/' + path + '?t=' + encodeURIComponent(TOKEN);
  }

  function api(path, options) {
    var init = options || {};
    var headers = init.headers ? init.headers : {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    init.headers = headers;
    init.cache = 'no-store';
    init.credentials = 'same-origin';
    return fetch(apiUrl(path), init).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (error) { data = null; }
        return { status: response.status, ok: response.ok, data: data };
      });
    });
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    }
  }

  function closeWindow(handoff) {
    if (closing) return;
    closing = true;
    if (handoff) handedOff = true;
    stopPolling();
    if (!shellSend({ type: 'ui:close' })) {
      document.title = 'AI见行 · 执行（已结束）';
      el.error.hidden = false;
      el.error.textContent = '这一页已经结束，可以关闭窗口了。';
    }
  }

  function applyDock(edge) {
    if (DOCK_EDGES.indexOf(edge) < 0) return;
    dock = edge;
    for (var i = 0; i < el.docks.length; i += 1) {
      var btn = el.docks[i];
      btn.setAttribute('aria-pressed', btn.getAttribute('data-dock') === edge ? 'true' : 'false');
    }
  }

  function applyLock(on) {
    locked = !!on;
    el.lock.setAttribute('aria-pressed', locked ? 'true' : 'false');
    el.lock.title = locked ? '取消置顶' : '置顶窗口';
    el.lock.setAttribute('aria-label', locked ? '取消置顶窗口' : '置顶窗口');
  }

  function applyOpacity(value) {
    var n = Number(value);
    if (!isFinite(n)) return;
    opacity = Math.min(1, Math.max(0.35, n));
    el.opacity.value = String(Math.round(opacity * 100));
  }

  function onShellMessage(event) {
    var data = event && event.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (error) { return; }
    }
    if (!data || data.type !== 'shell:state') return;
    if (typeof data.edge === 'string') applyDock(data.edge);
    if (typeof data.opacity === 'number') applyOpacity(data.opacity);
    if (typeof data.locked === 'boolean') applyLock(data.locked);
    else if (typeof data.topmost === 'boolean') applyLock(data.topmost);
  }

  function sendTheme() {
    var dark = false;
    try {
      dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (error) { dark = false; }
    shellSend({ type: 'ui:theme', dark: dark });
  }

  function fitInput() {
    el.input.style.height = 'auto';
    var next = Math.max(28, Math.min(64, el.input.scrollHeight));
    el.input.style.height = next + 'px';
  }

  // 只挑“整行”能放下的高度：36px 一行、75px 两行；编辑行变高时把最高的一整行也算进来。
  // 放不下一整行时先收起辅助工具栏再算；仍放不下就留空，不摆一条只露上半截的明细。
  function queueViewport(budget, overhead, heights, rowGap) {
    var maxRow = 0;
    var i;
    for (i = 0; i < heights.length; i += 1) {
      if (heights[i] > maxRow) maxRow = heights[i];
    }
    var allowed = budget - overhead;
    var sum = 0;
    var chosen = 0;
    for (i = 0; i < heights.length; i += 1) {
      sum += heights[i] + (i ? rowGap : 0);
      if (sum <= allowed + 0.5 && sum >= maxRow - 0.5) chosen = sum;
    }
    if (!chosen && allowed + 0.5 >= maxRow) chosen = maxRow;
    return chosen;
  }

  function fitQueueLayout() {
    var shell = el.shell;
    var foot = el.foot;
    if (!shell || !foot || typeof shell.getBoundingClientRect !== 'function') return;
    var list = el.queueList;
    list.style.maxHeight = '';
    shell.classList.remove('queue-cramped');
    el.main.classList.remove('queue-main-clipped');
    el.main.classList.remove('queue-said-clipped');
    if (el.queue.hidden) return;
    var height = shell.clientHeight;
    if (!height) return;
    var cs = window.getComputedStyle ? window.getComputedStyle(el.form) : null;
    var marginBottom = cs ? (parseFloat(cs.marginBottom) || 0) : 0;
    var footHeight = foot.getBoundingClientRect().height;
    // 面板下缘与输入卡上缘有意重叠 3px，这部分高度两边共用。
    var budget = height
      - el.head.getBoundingClientRect().height
      - footHeight
      - el.form.getBoundingClientRect().height - marginBottom + 3;
    var compact = budget < 35;
    if (compact) budget += footHeight;

    if (!list.hidden) {
      var naturalPanel = el.queue.getBoundingClientRect().height;
      var naturalList = list.getBoundingClientRect().height;
      var overhead = naturalPanel - naturalList;
      var rows = list.children;
      var heights = [];
      for (var i = 0; i < rows.length; i += 1) {
        var rowHeight = rows[i].getBoundingClientRect().height;
        if (rowHeight > 0) heights.push(rowHeight);
      }
      var gap = parseFloat(window.getComputedStyle(list).rowGap) || 0;
      var viewport = queueViewport(budget, overhead, heights, gap);
      if (!viewport && !compact) {
        compact = true;
        budget += footHeight;
        viewport = queueViewport(budget, overhead, heights, gap);
      }
      list.style.maxHeight = (viewport || 0) + 'px';
    }

    shell.classList.toggle('queue-cramped', compact);
    // 折叠时面板只需要标题的高度，但附件换到三行后，工具栏仍可能被挤出窗口底部；
    // 单行告警也可能被主区下缘裁掉。实测溢出就收起辅助工具栏，把高度让给告警/输入卡，
    // 而不是露出一截底部控件或半条告警。
    if (!compact) {
      var queueBottom = el.queue.getBoundingClientRect().bottom;
      var footBottom = foot.getBoundingClientRect().bottom;
      var mainBottomForError = el.main.getBoundingClientRect().bottom;
      var errorBox = el.error.hidden ? null : el.error.getBoundingClientRect();
      var errorClipped = !!errorBox && errorBox.height > 0 && errorBox.bottom > mainBottomForError + 0.5;
      if (queueBottom > height + 0.5 || footBottom > height + 0.5 || errorClipped) {
        compact = true;
        shell.classList.add('queue-cramped');
      }
    }
    // 告警永远不参与裁剪（它排在最前面）；其余文本仍按自己的下缘逐块判断，
    // 先保住完整动作行，回复行压到主区下内边界就收起；动作行也放不下时两块一起收起。
    // 收紧辅助栏后主区可能容得下动作行却容不下下一行，不能因为告警在就留下半行回复。
    var mainStyle = window.getComputedStyle(el.main);
    var mainBottom = el.main.getBoundingClientRect().bottom - (parseFloat(mainStyle.paddingBottom) || 0);
    var actionBox = el.action.getBoundingClientRect();
    var saidBox = el.said.getBoundingClientRect();
    var actionClipped = actionBox.height > 0 && actionBox.bottom > mainBottom + 0.5;
    var saidClipped = saidBox.height > 0 && saidBox.bottom > mainBottom + 0.5;
    el.main.classList.toggle('queue-main-clipped', actionClipped);
    el.main.classList.toggle('queue-said-clipped', saidClipped && !actionClipped);
  }

  function inputState() {
    return state && state.input && typeof state.input === 'object' ? state.input : null;
  }

  function hasShared() {
    return !!inputState();
  }

  function currentEpoch() {
    var input = inputState();
    var epoch = input ? Number(input.epoch) : 0;
    return Number.isFinite(epoch) ? epoch : 0;
  }

  function currentSeq() {
    var input = inputState();
    var seq = input ? Number(input.seq) : 0;
    return Number.isFinite(seq) ? seq : 0;
  }

  function listCount(value) {
    return Array.isArray(value) ? value.length : 0;
  }

  function attachmentCount() {
    var input = inputState();
    var total = localUploads.length;
    if (input) {
      total += listCount(input.pendingFiles) + listCount(input.attachments);
    }
    return total;
  }

  function hasContent() {
    return el.input.value.trim() !== '' || attachmentCount() > 0 || stateHold;
  }

  function sharedNotice() {
    var input = inputState();
    if (!input || input.connected === true) return '';
    return 'DSH 主窗还没连上：客户端半侧没加载或没连上，文本只能先留在小窗，文件和截图暂时加不了，也发不出去。';
  }

  function currentError() {
    var input = inputState();
    var parts = [
      localError,
      netError,
      state && state.error,
      input && input.fileError,
      sharedNotice(),
    ];
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      if (part && String(part).trim()) return String(part);
    }
    return '';
  }

  var shownError = '';
  function refreshError() {
    var message = currentError();
    el.error.hidden = !message;
    el.error.textContent = message;
    el.main.classList.toggle('has-error', !!message);
    if (message && message !== shownError) el.main.scrollTop = 0;
    shownError = message;
    refreshWait();
  }

  var shownWait = '';
  function waitHintText() {
    var s = state;
    if (!s || s.action || !s.lastAction) return '';
    if (s.lastAction.code !== 'BUSY_QUEUED') return '';
    var hint = s.lastAction.hint == null ? '' : String(s.lastAction.hint).trim();
    return hint || '桌面被占着，这一步没有点、也没有打字。等它空闲后再继续。';
  }

  function refreshWait() {
    // 真错误优先：250px 高的小窗一次只摆一条告警，两句一起会把正文挤没。
    var hint = currentError() ? '' : waitHintText();
    el.wait.hidden = !hint;
    el.wait.textContent = hint;
    el.main.classList.toggle('has-wait', !!hint);
    if (hint && hint !== shownWait) el.main.scrollTop = 0;
    shownWait = hint;
  }

  function syncSend() {
    var s = state;
    var running = !!(s && (s.action || s.running) && !s.closeWindow);
    var shared = hasShared();
    var input = inputState();
    var content = hasContent();
    // 运行中：空输入只露停止，有内容只露发送（发送即排队）；空闲时只露发送。
    var showStop = running && !content && !sending && !submitting && !closing;
    el.stop.hidden = !showStop;
    el.send.hidden = showStop;
    var disabled = closing || sending || submitting || !content;
    if (shared) {
      disabled = disabled
        || input.connected !== true
        || input.ready !== true
        || input.busy === true
        || stateHold
        || localUploads.length > 0;
    }
    el.send.disabled = !!disabled;
    el.stop.disabled = stopping || closing;
    el.attach.hidden = !shared;
    el.attach.disabled = !!closing || !shared || !input || input.connected !== true;
    if (shared && input) {
      if (running && content) {
        el.send.title = '排到当前这一轮后面，结束后自动发送';
        el.send.setAttribute('aria-label', '发送并排队');
      } else {
        el.send.title = '发送这一句';
        el.send.setAttribute('aria-label', '发送');
      }
    } else {
      el.send.title = '发送这一句';
      el.send.setAttribute('aria-label', '发送');
    }
  }

  function setLocalError(message) {
    localError = message || '';
    refreshError();
    syncSend();
  }

  function makeIcon(name) {
    var icon = document.createElement('span');
    icon.className = 'ico ' + name;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return Math.max(0, Math.round(n)) + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\\.0$/, '') + ' KB';
    return (n / 1024 / 1024).toFixed(1).replace(/\\.0$/, '') + ' MB';
  }

  function clearDraftTimer() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = 0;
    }
  }

  function adoptSharedInput(input) {
    if (!input) return;
    var epoch = currentEpoch();
    var seq = currentSeq();
    var text = typeof input.text === 'string' ? input.text : '';
    if (epoch !== seenEpoch) {
      clearDraftTimer();
      seenEpoch = epoch;
      draftEpoch = epoch;
      draftValue = text;
      draftSeq = seq;
      awaitingClear = false;
      stateHold = false;
      stateHoldTarget = 0;
      removingIds = {};
      localUploads = [];
      editingId = '';
      editingText = '';
      queueOpSerial += 1;
      queueBusy = false;
      queueExpanded = false;
      queueSig = '';
      if (el.input.value !== text) {
        el.input.value = text;
        fitInput();
      }
      return;
    }
    if (awaitingClear) {
      if (text !== '') return;
      awaitingClear = false;
    }
    var localPending = el.input.value !== draftValue;
    if (!localPending && !composing && seq >= draftSeq) {
      draftEpoch = epoch;
      draftSeq = seq;
      draftValue = text;
      if (el.input.value !== text) {
        el.input.value = text;
        fitInput();
      }
    }
  }

  function holdForFreshState() {
    stateHold = true;
    var target = pollSerial + (polling ? 2 : 1);
    if (target > stateHoldTarget) stateHoldTarget = target;
  }

  function postDraft(value, epoch) {
    return api('draft', {
      method: 'POST',
      body: JSON.stringify({ text: value, epoch: epoch }),
    }).then(function (res) {
      if (closing) return false;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return false;
      }
      if (res.data && res.data.staleEpoch === true) return false;
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '草稿没同步上。');
      }
      if (currentEpoch() === epoch) {
        draftEpoch = epoch;
        draftValue = value;
        draftSeq = Math.max(draftSeq, Number(res.data.seq) || 0);
      }
      return true;
    }).catch(function (error) {
      if (!closing) {
        setLocalError(error && error.message ? error.message : '草稿没同步上，连不上宿主服务。');
      }
      return false;
    });
  }

  function queueDraft(epoch) {
    draftChain = draftChain.then(function () {
      if (closing || !hasShared() || currentEpoch() !== epoch || composing) return true;
      var value = el.input.value;
      if (draftEpoch === epoch && draftValue === value) return true;
      return postDraft(value, epoch);
    });
    return draftChain;
  }

  function scheduleDraft() {
    if (closing || !hasShared() || composing) return;
    clearDraftTimer();
    var epoch = currentEpoch();
    draftTimer = setTimeout(function () {
      draftTimer = 0;
      queueDraft(epoch);
    }, DRAFT_DEBOUNCE_MS);
  }

  function flushDraftNow() {
    clearDraftTimer();
    if (!hasShared()) return Promise.resolve(true);
    var epoch = currentEpoch();
    var value = el.input.value;
    draftChain = draftChain.then(function () {
      if (closing || !hasShared() || currentEpoch() !== epoch) return false;
      if (draftEpoch === epoch && draftValue === value) return true;
      return postDraft(value, epoch);
    });
    return draftChain.then(function (ok) {
      return !!ok
        && currentEpoch() === epoch
        && draftEpoch === epoch
        && draftValue === value;
    });
  }

  function inputRemoving(input, id) {
    return !!(input && Array.isArray(input.removing) && input.removing.indexOf(id) >= 0);
  }

  function attachmentBytes() {
    var input = inputState();
    var total = 0;
    var i;
    var pending = input && Array.isArray(input.pendingFiles) ? input.pendingFiles : [];
    var attachments = input && Array.isArray(input.attachments) ? input.attachments : [];
    for (i = 0; i < pending.length; i += 1) total += Number(pending[i] && pending[i].size) || 0;
    for (i = 0; i < attachments.length; i += 1) total += Number(attachments[i] && attachments[i].size) || 0;
    for (i = 0; i < localUploads.length; i += 1) total += Number(localUploads[i].size) || 0;
    return total;
  }

  function fileRows() {
    var input = inputState();
    var rows = [];
    var pending = input && Array.isArray(input.pendingFiles) ? input.pendingFiles : [];
    var attachments = input && Array.isArray(input.attachments) ? input.attachments : [];
    var i;
    for (i = 0; i < pending.length; i += 1) {
      var p = pending[i] || {};
      var pId = p.id == null ? '' : String(p.id);
      var pBusy = !!removingIds[pId] || inputRemoving(input, pId);
      rows.push({
        key: 'p:' + pId,
        id: pId,
        name: p.name || '附件',
        state: pBusy ? '正在移除' : '上传中',
        error: false,
        canRemove: true,
        disabled: pBusy,
      });
    }
    for (i = 0; i < attachments.length; i += 1) {
      var a = attachments[i] || {};
      var aId = a.id == null ? '' : String(a.id);
      var aBusy = !!removingIds[aId] || inputRemoving(input, aId);
      var aError = !!a.error;
      var aState = aBusy ? '正在移除' : aError ? '失败' : a.uploading ? '上传中' : formatBytes(a.size);
      rows.push({
        key: 'a:' + aId,
        id: aId,
        name: a.name || '附件',
        state: aState,
        error: aError,
        note: aError && a.error ? String(a.error) : '',
        canRemove: true,
        disabled: aBusy,
      });
    }
    for (i = 0; i < localUploads.length; i += 1) {
      var l = localUploads[i];
      rows.push({
        key: l.key,
        id: '',
        name: l.name || '附件',
        state: '上传中',
        error: false,
        canRemove: false,
        disabled: true,
      });
    }
    if (stateHold && !pending.length && !attachments.length && !localUploads.length) {
      rows.push({
        key: 'sync',
        id: '',
        name: '附件正在和主窗同步…',
        state: '',
        error: false,
        canRemove: false,
        disabled: true,
      });
    }
    return rows;
  }

  function filesSignature(rows) {
    return JSON.stringify(rows.map(function (row) {
      return [row.key, row.name, row.state, row.error, row.note || '', row.canRemove, row.disabled];
    }));
  }

  function buildFiles(rows) {
    var nodes = [];
    fileButtons = [];
    var input = inputState();
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var chip = document.createElement('span');
      chip.className = 'fileChip' + (row.error ? ' error' : '');
      chip.setAttribute('role', 'listitem');
      if (row.note) chip.title = row.note;

      var name = document.createElement('span');
      name.className = 'fileName';
      name.textContent = row.name;
      name.title = row.name;
      chip.appendChild(name);

      if (row.state) {
        var stateText = document.createElement('span');
        stateText.className = 'fileState';
        stateText.textContent = row.state;
        chip.appendChild(stateText);
      }

      if (row.canRemove && row.id) {
        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn fileRemove';
        removeBtn.title = '移除附件';
        removeBtn.setAttribute('aria-label', '移除附件：' + row.name);
        removeBtn.appendChild(makeIcon('ico-close'));
        removeBtn.disabled = !!row.disabled || closing || !input || input.connected !== true;
        (function (targetId) {
          removeBtn.addEventListener('click', function () { removeAttachment(targetId); });
        })(row.id);
        chip.appendChild(removeBtn);
        fileButtons.push({ btn: removeBtn, id: row.id });
      }
      nodes.push(chip);
    }
    el.files.replaceChildren.apply(el.files, nodes);
    el.files.hidden = nodes.length === 0;
  }

  function syncFileButtons() {
    var input = inputState();
    for (var i = 0; i < fileButtons.length; i += 1) {
      var entry = fileButtons[i];
      entry.btn.disabled = !!closing
        || !input
        || input.connected !== true
        || !!removingIds[entry.id]
        || inputRemoving(input, entry.id);
    }
  }

  function renderFiles() {
    var rows = fileRows();
    var sig = filesSignature(rows);
    if (sig !== filesSig) {
      filesSig = sig;
      buildFiles(rows);
    }
    syncFileButtons();
  }

  function removeLocalEntry(key) {
    for (var i = 0; i < localUploads.length; i += 1) {
      if (localUploads[i].key === key) {
        localUploads.splice(i, 1);
        return;
      }
    }
  }

  function removeAttachment(id) {
    if (!id || removingIds[id] || closing) return;
    var input = inputState();
    if (!input) return;
    if (input.connected !== true) {
      setLocalError('DSH 主窗还没连上，附件暂时删不掉。');
      return;
    }
    removingIds[id] = 'inflight';
    setLocalError('');
    renderFiles();
    syncSend();
    var epoch = currentEpoch();
    api('remove', {
      method: 'POST',
      body: JSON.stringify({ id: id, epoch: epoch }),
    }).then(function (res) {
      if (closing) return;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (res.data && res.data.staleEpoch === true) {
        delete removingIds[id];
        renderFiles();
        syncSend();
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '附件没删掉。');
      }
      removingIds[id] = 'waiting';
      holdForFreshState();
      renderFiles();
      syncSend();
      poll();
    }).catch(function (error) {
      if (closing) return;
      delete removingIds[id];
      setLocalError(error && error.message ? error.message : '附件没删掉，连不上宿主服务。');
      renderFiles();
      syncSend();
    });
  }

  function readWithFileReader(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader !== 'function') {
        reject(new Error('这个环境读不了本地文件。'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        var comma = text.indexOf(',');
        resolve(comma >= 0 ? text.slice(comma + 1) : text);
      };
      reader.onerror = function () { reject(new Error('文件内容读不出来。')); };
      reader.readAsDataURL(file);
    });
  }

  function readFileBase64(file) {
    if (file && typeof file.arrayBuffer === 'function' && typeof btoa === 'function') {
      return file.arrayBuffer().then(function (buffer) {
        var bytes = new Uint8Array(buffer);
        var chunks = [];
        var step = 0x8000;
        for (var i = 0; i < bytes.length; i += step) {
          var part = bytes.subarray(i, Math.min(bytes.length, i + step));
          chunks.push(String.fromCharCode.apply(null, part));
        }
        return btoa(chunks.join(''));
      }).catch(function () { return readWithFileReader(file); });
    }
    return readWithFileReader(file);
  }

  function uploadOne(file, entry) {
    return readFileBase64(file).then(function (data) {
      return api('upload', {
        method: 'POST',
        body: JSON.stringify({
          name: entry.name,
          type: entry.type,
          data: data,
          lastModified: entry.lastModified,
          epoch: entry.epoch,
        }),
      });
    }).then(function (res) {
      if (closing) return;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (res.data && res.data.staleEpoch === true) {
        removeLocalEntry(entry.key);
        renderFiles();
        syncSend();
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '附件没传上去。');
      }
      removeLocalEntry(entry.key);
      holdForFreshState();
      renderFiles();
      syncSend();
      poll();
    }).catch(function (error) {
      if (closing) return;
      removeLocalEntry(entry.key);
      setLocalError(error && error.message ? error.message : '附件没传上去，连不上宿主服务。');
      renderFiles();
      syncSend();
    });
  }

  function addFiles(files) {
    if (closing || !files || !files.length) return;
    var input = inputState();
    if (!input) {
      setLocalError('当前小窗不支持添加附件。');
      return;
    }
    if (input.connected !== true) {
      setLocalError('DSH 主窗还没连上，附件先加不了。');
      return;
    }
    setLocalError('');
    awaitingClear = false;
    var count = attachmentCount();
    var total = attachmentBytes();
    var accepted = [];
    for (var i = 0; i < files.length; i += 1) {
      var file = files[i];
      if (!file || !(Number(file.size) > 0)) continue;
      var name = file.name || '附件';
      if (count >= 6) {
        setLocalError('一次最多带 6 个附件，等发送完再传。');
        break;
      }
      if (Number(file.size) > MAX_FILE_BYTES) {
        setLocalError('附件「' + name + '」太大了（单个上限 12 MB）。');
        continue;
      }
      if (total + Number(file.size) > 24 * 1024 * 1024) {
        setLocalError('附件合计太大了（上限 24 MB）。');
        break;
      }
      var entry = {
        key: 'l' + (localUploadSeq += 1),
        name: name,
        size: Number(file.size) || 0,
        type: file.type || '',
        lastModified: Number(file.lastModified) || 0,
        epoch: currentEpoch(),
      };
      count += 1;
      total += entry.size;
      localUploads.push(entry);
      accepted.push({ file: file, entry: entry });
    }
    if (!accepted.length) return;
    renderFiles();
    syncSend();
    for (var j = 0; j < accepted.length; j += 1) {
      (function (file, entry) {
        uploadChain = uploadChain.then(function () {
          if (closing || entry.epoch !== currentEpoch()) return;
          return uploadOne(file, entry);
        });
      })(accepted[j].file, accepted[j].entry);
    }
  }

  function queueSignature(items) {
    return JSON.stringify(items.map(function (item) {
      var id = item && item.id != null ? String(item.id) : '';
      var placement = item && item.placement ? String(item.placement) : 'queued';
      var text = item && typeof item.text === 'string' ? item.text : '';
      var attachments = item && Number(item.attachments) > 0 ? Number(item.attachments) : 0;
      return [id, placement, text, attachments];
    }));
  }

  function queueItemById(id) {
    if (!state || !Array.isArray(state.queue)) return null;
    for (var i = 0; i < state.queue.length; i += 1) {
      var item = state.queue[i];
      if (item && String(item.id) === String(id)) return item;
    }
    return null;
  }

  function focusQueueKey(key) {
    if (!key) return false;
    for (var i = 0; i < queueButtons.length; i += 1) {
      if (queueButtons[i].btn.getAttribute('data-qkey') === key) {
        queueButtons[i].btn.focus();
        return true;
      }
    }
    return false;
  }

  function fitQueueEdit(area) {
    if (!area || !area.style) return;
    area.style.height = 'auto';
    var next = Math.max(40, Math.min(96, area.scrollHeight || 40));
    area.style.height = next + 'px';
  }

  function startQueueEdit(id) {
    if (queueBusy || closing) return;
    var item = queueItemById(id);
    if (!item) return;
    editingId = String(id);
    editingText = typeof item.text === 'string' ? item.text : '';
    setLocalError('');
    render();
    // 多行编辑框比单行明细高；聚焦并滚到完整可见，别让列表下缘咬掉编辑框。
    if (focusQueueKey(id + ':edit')) {
      for (var i = 0; i < queueButtons.length; i += 1) {
        if (queueButtons[i].kind === 'editInput' && queueButtons[i].id === String(id)) {
          if (queueButtons[i].btn.scrollIntoView) {
            queueButtons[i].btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
          break;
        }
      }
    }
  }

  function cancelQueueEdit() {
    if (queueBusy) return;
    editingId = '';
    editingText = '';
    setLocalError('');
    render();
  }

  function saveQueueEdit() {
    if (queueBusy || !editingId) return;
    var value = editingText.trim();
    if (!value) {
      setLocalError('编辑内容不能是空的。');
      focusQueueKey(editingId + ':edit');
      return;
    }
    queueAction('edit', editingId, value);
  }

  function addQueueButton(li, id, suffix, iconName, label, title, handler, kind) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn queueAct';
    btn.title = title;
    btn.setAttribute('data-qkey', id + ':' + suffix);
    btn.setAttribute('aria-label', label);
    btn.appendChild(makeIcon(iconName));
    btn.addEventListener('click', handler);
    li.appendChild(btn);
    queueButtons.push({ btn: btn, kind: kind || suffix, id: id });
    return btn;
  }

  function buildQueueList(items, expanded) {
    var active = document.activeElement;
    var focusKey = active && active !== el.input && typeof active.getAttribute === 'function'
      ? active.getAttribute('data-qkey')
      : null;
    var nodes = [];
    queueButtons = [];

    if (!expanded) {
      el.queueList.replaceChildren();
      return;
    }

    if (!items.length) {
      var empty = document.createElement('li');
      empty.className = 'queueEmpty';
      empty.textContent = '排队内容暂时读不出来';
      nodes.push(empty);
    }

    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var id = item.id == null ? '' : String(item.id);
      var placement = item.placement === 'steering' || item.placement === 'context'
        ? item.placement
        : 'queued';
      var original = typeof item.text === 'string' ? item.text : '';
      var text = original.replace(/\\s+/g, ' ').trim();
      var attachments = Math.max(0, Number(item.attachments) || 0);
      var display = text || (attachments > 0 ? '（含 ' + attachments + ' 个附件）' : '（没有文字内容）');
      var preview = display.slice(0, 30);

      var li = document.createElement('li');
      li.className = 'queueItem';
      if (id) li.setAttribute('data-id', id);

      if (id && editingId === id) {
        var editor = document.createElement('textarea');
        editor.className = 'queueEdit';
        editor.rows = 2;
        editor.value = editingText;
        editor.title = '编辑这一条：Enter 保存，Shift+Enter 换行，Esc 取消';
        editor.setAttribute('data-qkey', id + ':edit');
        editor.setAttribute('aria-label', '编辑第 ' + (i + 1) + ' 条排队');
        editor.addEventListener('input', function () {
          editingText = editor.value;
          fitQueueEdit(editor);
          fitQueueLayout();
          if (editor.scrollIntoView) editor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        editor.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelQueueEdit();
            return;
          }
          if (event.key !== 'Enter' || event.shiftKey) return;
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (event.repeat) return;
          saveQueueEdit();
        });
        li.appendChild(editor);
        queueButtons.push({ btn: editor, kind: 'editInput', id: id });
        addQueueButton(li, id, 'save', 'ico-check',
          '保存编辑第 ' + (i + 1) + ' 条：' + preview,
          '保存编辑（Enter）',
          function () { saveQueueEdit(); }, 'save');
        addQueueButton(li, id, 'cancel', 'ico-close',
          '取消编辑第 ' + (i + 1) + ' 条：' + preview,
          '取消编辑（Esc）',
          function () { cancelQueueEdit(); }, 'cancel');
        nodes.push(li);
        continue;
      }

      var textEl = document.createElement('span');
      textEl.className = 'queueText';
      textEl.textContent = display;
      if (original) textEl.title = original;
      li.appendChild(textEl);

      var metaParts = [];
      if (placement === 'context') metaParts.push('补充');
      if (attachments > 0 && text) metaParts.push('含 ' + attachments + ' 个附件');
      if (metaParts.length) {
        var meta = document.createElement('span');
        meta.className = 'queueMeta';
        meta.textContent = metaParts.join(' · ');
        li.appendChild(meta);
      }

      if (id) {
        if (original.trim() !== '' && (placement === 'queued' || placement === 'context')) {
          (function (targetId) {
            addQueueButton(li, targetId, 'edit', 'ico-edit',
              '编辑第 ' + (i + 1) + ' 条：' + preview,
              '编辑这一条',
              function () { startQueueEdit(targetId); }, 'edit');
          })(id);
        }
        if (placement === 'queued') {
          (function (targetId) {
            addQueueButton(li, targetId, 'steer', 'ico-send',
              '插话第 ' + (i + 1) + ' 条：' + preview,
              '让这一条马上插进当前这一轮',
              function () { queueAction('steer', targetId); }, 'steer');
          })(id);
        }
        (function (targetId) {
          addQueueButton(li, targetId, 'remove', 'ico-trash',
            '删除第 ' + (i + 1) + ' 条：' + preview,
            '从队列里删掉这一条',
            function () { queueAction('remove', targetId); }, 'remove');
        })(id);
      }
      nodes.push(li);
    }

    el.queueList.replaceChildren.apply(el.queueList, nodes);
    if (focusKey) {
      var keys = [focusKey];
      if (focusKey.slice(-6) === ':steer') keys.push(focusKey.slice(0, -6) + ':remove');
      if (focusKey.slice(-5) === ':save') keys.push(focusKey.slice(0, -5) + ':edit');
      if (focusKey.slice(-7) === ':cancel') keys.push(focusKey.slice(0, -7) + ':edit');
      for (var k = 0; k < keys.length; k += 1) {
        var target = null;
        for (var j = 0; j < queueButtons.length; j += 1) {
          if (queueButtons[j].btn.getAttribute('data-qkey') === keys[k]) {
            target = queueButtons[j].btn;
            break;
          }
        }
        if (target) {
          target.focus();
          return;
        }
      }
      el.input.focus();
    }
  }

  function syncQueueButtons(s) {
    for (var i = 0; i < queueButtons.length; i += 1) {
      var entry = queueButtons[i];
      var disabled = queueBusy || closing || !entry.id || !s || !!s.closeWindow;
      if (entry.kind === 'steer') disabled = disabled || !(s && s.running);
      entry.btn.disabled = !!disabled;
    }
  }

  function queueAction(kind, id, text) {
    if (queueBusy || closing || !id) return;
    var epoch = currentEpoch();
    var token = ++queueOpSerial;
    var payload = { id: id, action: kind, epoch: epoch };
    if (kind === 'edit') {
      var value = String(text == null ? '' : text).trim();
      if (!value) {
        setLocalError('编辑内容不能是空的。');
        return;
      }
      payload.text = value;
    }
    var wasEditing = kind === 'edit';
    queueBusy = true;
    setLocalError('');
    render();
    api('queue', {
      method: 'POST',
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (closing) return;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (token !== queueOpSerial) return;
      if (res.data && res.data.staleEpoch === true) {
        queueBusy = false;
        setLocalError('会话已经切走，这次排队操作没落到新会话。');
        render();
        poll();
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var failure = new Error(res.data && res.data.message || '没改成，请到主窗重试。');
        failure.queueMessage = true;
        throw failure;
      }
      if (epoch !== currentEpoch()) return;
      queueBusy = false;
      if (state && Array.isArray(state.queue)) {
        if (kind === 'remove') {
          state.queue = state.queue.filter(function (item) { return item && item.id !== id; });
        } else if (kind === 'steer') {
          // 插进去的这条交给宿主立即执行，不再当待处理队列挂在窗口里。
          state.queue = state.queue.filter(function (item) { return item && item.id !== id; });
        } else if (kind === 'edit') {
          for (var i = 0; i < state.queue.length; i += 1) {
            if (state.queue[i] && String(state.queue[i].id) === String(id)) {
              state.queue[i].text = payload.text;
            }
          }
        }
      }
      if (wasEditing) {
        editingId = '';
        editingText = '';
      }
      render();
      if (wasEditing) focusQueueKey(id + ':edit');
    }).catch(function (error) {
      if (closing) return;
      if (token !== queueOpSerial) return;
      queueBusy = false;
      setLocalError(error && error.queueMessage ? error.message : '没改成，连不上宿主服务。');
      render();
    });
  }

  function steerAllQueued() {
    if (queueBusy || closing) return;
    var items = state && Array.isArray(state.queue) ? state.queue : [];
    var queued = items.filter(function (item) {
      return item && item.placement !== 'steering'
        && (item.placement === undefined || item.placement === null || item.placement === 'queued');
    });
    if (!queued.length) return;
    var epoch = currentEpoch();
    var token = ++queueOpSerial;
    queueBusy = true;
    setLocalError('');
    render();
    api('steer-queue', { method: 'POST', body: JSON.stringify({ epoch: epoch }) }).then(function (res) {
      if (closing) return;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (token !== queueOpSerial) return;
      if (res.data && res.data.staleEpoch === true) {
        queueBusy = false;
        setLocalError('会话已经切走，这次全部插话没落到新会话。');
        render();
        poll();
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var failure = new Error(res.data && (res.data.message || res.data.error) || '没插进去，请到主窗重试。');
        failure.queueMessage = true;
        throw failure;
      }
      if (epoch !== currentEpoch()) return;
      queueBusy = false;
      editingId = '';
      editingText = '';
      render();
      poll();
    }).catch(function (error) {
      if (closing) return;
      if (token !== queueOpSerial) return;
      queueBusy = false;
      setLocalError(error && error.queueMessage ? error.message : '没插进去，连不上宿主服务。');
      render();
    });
  }

  function render() {
    if (!state) return;
    var s = state;
    adoptSharedInput(inputState());
    var live = !!s.action;
    var last = s.lastAction;
    // 桌面被占不是「没做成」：这一步一步都没动，等一会儿还能接着来。
    var waiting = !live && !!(last && last.code === 'BUSY_QUEUED');
    var failed = !!(last && last.ok === false && !live && !waiting);
    var busy = live || !!s.running;

    el.dot.classList.toggle('busy', busy);
    el.dot.classList.toggle('bad', !live && !s.running && failed);
    el.state.textContent = s.closeWindow ? '收尾中' : live ? '正在执行' : s.running ? '运行中' : s.bound ? '待命' : '未连接';
    el.action.textContent = live
      ? '正在：' + s.action
      : last
        ? (waiting ? '桌面被占，先等着：' : failed ? '没做成：' : '刚完成：') + last.label
        : '等待下一步动作';
    el.action.classList.toggle('live', live);
    el.action.classList.toggle('failed', failed);
    el.action.classList.toggle('waiting', waiting);

    var said = s.assistantText || '说一件事，我来动手。';
    el.said.textContent = said;
    el.said.classList.toggle('placeholder', !s.assistantText);

    var allQueue = Array.isArray(s.queue) ? s.queue : [];
    var queueItems = allQueue.filter(function (item) {
      return !item || item.placement !== 'steering';
    });
    if (editingId && !queueItems.some(function (item) {
      return item && String(item.id) === editingId;
    })) {
      editingId = '';
      editingText = '';
    }
    if (!queueItems.length) queueExpanded = false;
    var showQueue = queueItems.length > 0;
    el.queue.hidden = !showQueue;
    el.queueCount.textContent = String(queueItems.length);
    var expanded = queueExpanded;
    el.main.classList.toggle('has-queue', showQueue);
    el.main.classList.toggle('queue-open', showQueue && expanded);
    el.queueToggle.hidden = !showQueue;
    el.queueToggle.disabled = !!closing || queueBusy || !!editingId;
    el.queueToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    el.queueToggle.setAttribute('aria-label', expanded ? '折叠排队' : '展开排队');
    el.queueToggle.title = expanded ? '折叠排队，只看条数' : '展开排队，查看明细';
    el.queueList.hidden = !expanded;
    if (showQueue) {
      var sig = (expanded ? '1' : '0') + '|'
        + (editingId || '') + '|'
        + (queueBusy ? '1' : '0') + '|'
        + queueSignature(queueItems);
      if (sig !== queueSig) {
        queueSig = sig;
        buildQueueList(queueItems, expanded);
      }
    } else {
      queueSig = '';
      queueButtons = [];
      el.queueList.replaceChildren();
    }
    syncQueueButtons(s);

    el.meta.hidden = !(Number(s.pending) > 0);
    el.pending.hidden = !(Number(s.pending) > 0);

    el.expand.disabled = expanding;

    var queueing = busy && !s.closeWindow;
    el.input.placeholder = queueing ? '运行中：写一句，先排队…' : '接着说一句…';

    renderFiles();
    refreshError();
    syncSend();
    fitQueueLayout();

    if (s.closeWindow) closeWindow(true);
  }

  function schedulePoll() {
    if (closing || pollTimer) return;
    pollTimer = setTimeout(function () {
      pollTimer = 0;
      poll();
    }, POLL_MS);
  }

  function poll() {
    if (closing || polling) return;
    polling = true;
    api('state').then(function (res) {
      if (closing) return;
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) throw new Error('state');
      failCount = 0;
      netError = '';
      state = res.data;
      pollSerial += 1;
      if (stateHold && pollSerial >= stateHoldTarget) {
        stateHold = false;
        stateHoldTarget = 0;
        var input = inputState();
        var removing = input && Array.isArray(input.removing) ? input.removing : [];
        for (var rid in removingIds) {
          if (Object.prototype.hasOwnProperty.call(removingIds, rid)
            && removingIds[rid] === 'waiting'
            && removing.indexOf(rid) < 0) {
            delete removingIds[rid];
          }
        }
      }
      render();
    }).catch(function () {
      if (closing) return;
      failCount += 1;
      if (failCount >= MAX_FAILS) {
        closeWindow(false);
        return;
      }
      if (failCount >= 2) netError = '连不上宿主服务，正在重试…';
      render();
    }).then(function () {
      polling = false;
      schedulePoll();
    });
  }

  function readText() {
    return el.input.value.trim();
  }

  function finishSubmit() {
    submitting = false;
    el.input.disabled = false;
    syncSend();
  }

  function submitShared(mode, source) {
    if (sending || submitting || closing) return;
    var input = inputState();
    if (!input) return;
    if (input.connected !== true) {
      setLocalError('DSH 主窗还没连上，发不出去。');
      return;
    }
    if (input.ready !== true || input.busy === true) {
      setLocalError('DSH 主窗还在处理上一条，稍等再发。');
      return;
    }
    if (stateHold || localUploads.length > 0) {
      setLocalError('附件还在和主窗同步，等它传完再发送。');
      return;
    }
    var epoch = currentEpoch();
    var text = readText();
    if (!text && attachmentCount() === 0) return;
    setLocalError('');
    submitting = true;
    el.input.disabled = true;
    syncSend();
    flushDraftNow().then(function (ok) {
      if (closing) return;
      if (epoch !== currentEpoch()) {
        finishSubmit();
        poll();
        return;
      }
      if (!ok) {
        finishSubmit();
        if (!localError) setLocalError('草稿没同步到主窗，暂时发不出去。再点一次发送试试。');
        return;
      }
      var body = {
        text: text,
        afterSeq: currentSeq(),
        mode: mode === 'steer' ? 'steer' : 'queue',
        source: source === 'enter' ? 'enter' : 'click',
        epoch: epoch,
      };
      return api('submit', { method: 'POST', body: JSON.stringify(body) }).then(function (res) {
        if (closing) return;
        if (res.status === 403 || res.status === 404) {
          closeWindow(false);
          return;
        }
        if (res.data && res.data.staleEpoch === true) {
          finishSubmit();
          setLocalError('会话已经切走，这一句没有发到这个会话。');
          return;
        }
        if (!res.ok || !res.data || res.data.ok !== true) {
          var message = res.data && (res.data.message || res.data.error);
          throw new Error(message || '没发出去。');
        }
        // 旧 epoch 已成功发出的消息属于旧会话；晚到回包不能清掉新会话里已经写好的草稿。
        if (epoch !== currentEpoch()) {
          finishSubmit();
          poll();
          return;
        }
        el.input.value = '';
        fitInput();
        draftValue = '';
        draftEpoch = epoch;
        awaitingClear = true;
        finishSubmit();
        poll();
        el.input.focus();
      });
    }).catch(function (error) {
      if (closing) return;
      finishSubmit();
      if (epoch !== currentEpoch()) {
        poll();
        return;
      }
      setLocalError(error && error.message ? error.message : '没发出去，连不上宿主服务。');
    });
  }

  function send(options) {
    var opts = options || {};
    if (sending || submitting || closing) return;
    if (hasShared()) {
      var running = !!(state && (state.running || state.action) && !state.closeWindow);
      var hasText = el.input.value.trim() !== '';
      var attachments = attachmentCount();
      if (opts.steerQueue) {
        if (running && !hasText && attachments === 0) steerAllQueued();
        return;
      }
      if (!hasText && attachments === 0) return;
      submitShared(opts.steer && running ? 'steer' : 'queue', opts.source || 'click');
      return;
    }
    var text = readText();
    if (!text) return;
    if (text.length > MAX_LEGACY_TEXT) {
      setLocalError('一次最多发 4000 字。');
      return;
    }
    setLocalError('');
    sending = true;
    el.input.disabled = true;
    el.stop.disabled = true;
    syncSend();
    api('send', { method: 'POST', body: JSON.stringify({ text: text }) }).then(function (res) {
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '没发出去。');
      }
      el.input.value = '';
      el.input.disabled = false;
      fitInput();
      sending = false;
      el.stop.disabled = false;
      syncSend();
      if (res.data.keepOpen === true) {
        // 运行中发出去的这条留在小窗排队；马上刷新，让队列项和“排队”状态跟上。
        poll();
        el.input.focus();
        return;
      }
      closeWindow(true);
    }).catch(function (error) {
      sending = false;
      el.input.disabled = false;
      setLocalError(error && error.message ? error.message : '没发出去，连不上宿主服务。');
      el.stop.disabled = false;
      syncSend();
      el.input.focus();
    });
  }

  function stop() {
    if (stopping || closing) return;
    stopping = true;
    el.stop.disabled = true;
    api('stop', { method: 'POST' }).then(function (res) {
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '没停成。');
      }
      stopping = false;
      closeWindow(true);
    }).catch(function (error) {
      stopping = false;
      setLocalError(error && error.message ? error.message : '没停成，连不上宿主服务。');
      render();
    });
  }

  function expand() {
    if (expanding || closing) return;
    expanding = true;
    el.expand.disabled = true;
    api('expand', { method: 'POST' }).then(function (res) {
      if (res.status === 403 || res.status === 404) {
        closeWindow(false);
        return;
      }
      if (!res.ok || !res.data || res.data.ok !== true) {
        var message = res.data && (res.data.message || res.data.error);
        throw new Error(message || '没展开成。');
      }
      expanding = false;
      closeWindow(true);
    }).catch(function (error) {
      expanding = false;
      el.expand.disabled = false;
      setLocalError(error && error.message ? error.message : '没展开成，连不上宿主服务。');
    });
  }

  function submitForm(event) {
    event.preventDefault();
    send({ source: 'click' });
  }

  function onInputKeydown(event) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (event.repeat) return;
    var running = !!(state && (state.running || state.action) && !state.closeWindow);
    var hasDraft = el.input.value.trim() !== '' || attachmentCount() > 0;
    var modifier = event.ctrlKey || event.metaKey;
    if (hasShared() && modifier) {
      if (!hasDraft) {
        if (running) send({ steerQueue: true });
        return;
      }
      send({ steer: running, source: 'enter' });
      return;
    }
    if (!hasDraft) return;
    send({ source: 'enter' });
  }

  function onInput() {
    if (localError) setLocalError('');
    awaitingClear = false;
    fitInput();
    fitQueueLayout();
    syncSend();
    scheduleDraft();
  }

  function onCompositionStart() {
    composing = true;
  }

  function onCompositionEnd() {
    composing = false;
    scheduleDraft();
  }

  function clipboardFiles(event) {
    var data = event && event.clipboardData;
    if (!data) return [];
    var out = [];
    var i;
    if (data.files && data.files.length) {
      for (i = 0; i < data.files.length; i += 1) {
        if (data.files[i]) out.push(data.files[i]);
      }
      if (out.length) return out;
    }
    if (data.items) {
      for (i = 0; i < data.items.length; i += 1) {
        var item = data.items[i];
        if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
          var file = item.getAsFile();
          if (file) out.push(file);
        }
      }
    }
    return out;
  }

  function onInputPaste(event) {
    var files = clipboardFiles(event);
    if (!files.length) return;
    event.preventDefault();
    if (!hasShared()) {
      setLocalError('当前小窗不支持粘贴文件。');
      return;
    }
    addFiles(files);
  }

  function dragHasFiles(event) {
    var data = event && event.dataTransfer;
    if (!data) return false;
    if (data.files && data.files.length) return true;
    var types = data.types;
    if (types) {
      for (var i = 0; i < types.length; i += 1) {
        if (types[i] === 'Files') return true;
      }
    }
    return false;
  }

  function onFormDragOver(event) {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer && event.dataTransfer.dropEffect !== undefined) {
      event.dataTransfer.dropEffect = 'copy';
    }
    if (el.form.classList) el.form.classList.add('dragging');
  }

  function onFormDragLeave(event) {
    var to = event && event.relatedTarget;
    if (to && typeof el.form.contains === 'function' && el.form.contains(to)) return;
    if (el.form.classList) el.form.classList.remove('dragging');
  }

  function onFormDrop(event) {
    var data = event && event.dataTransfer;
    if (!data) return;
    event.preventDefault();
    if (el.form.classList) el.form.classList.remove('dragging');
    var files = [];
    if (data.files && data.files.length) {
      for (var i = 0; i < data.files.length; i += 1) {
        if (data.files[i]) files.push(data.files[i]);
      }
    }
    if (!files.length) return;
    if (!hasShared()) {
      setLocalError('当前小窗不支持拖入文件。');
      return;
    }
    addFiles(files);
  }

  function onHeadDown(event) {
    if (event.button !== 0) return;
    var target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('button, input, textarea')) return;
    shellSend({ type: 'ui:drag' });
  }

  el.form.addEventListener('submit', submitForm);
  el.input.addEventListener('keydown', onInputKeydown);
  el.input.addEventListener('input', onInput);
  el.input.addEventListener('compositionstart', onCompositionStart);
  el.input.addEventListener('compositionend', onCompositionEnd);
  el.input.addEventListener('paste', onInputPaste);
  el.form.addEventListener('dragover', onFormDragOver);
  el.form.addEventListener('dragleave', onFormDragLeave);
  el.form.addEventListener('drop', onFormDrop);
  el.attach.addEventListener('click', function () {
    if (!hasShared()) return;
    var input = inputState();
    if (!input || input.connected !== true) {
      setLocalError('DSH 主窗还没连上，附件先加不了。');
      return;
    }
    if (el.fileInput && typeof el.fileInput.click === 'function') el.fileInput.click();
  });
  if (el.fileInput) {
    el.fileInput.addEventListener('change', function () {
      var files = el.fileInput.files;
      if (files && files.length) addFiles(files);
      try { el.fileInput.value = ''; } catch (error) { /* 清空选择失败不影响上传 */ }
    });
  }
  el.queueToggle.addEventListener('click', function () {
    if (queueBusy || editingId) return;
    queueExpanded = !queueExpanded;
    render();
    if (queueExpanded) el.queueList.scrollTop = 0;
  });
  el.stop.addEventListener('click', stop);
  el.expand.addEventListener('click', expand);
  el.lock.addEventListener('click', function () {
    applyLock(!locked);
    shellSend({ type: 'ui:lock', on: locked });
  });
  el.head.addEventListener('mousedown', onHeadDown);
  el.docks.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var edge = btn.getAttribute('data-dock');
      applyDock(edge);
      shellSend({ type: 'ui:dock', edge: edge });
    });
  });
  el.opacity.addEventListener('input', function () {
    var value = Number(el.opacity.value);
    if (!isFinite(value)) return;
    var ratio = Math.min(1, Math.max(0.35, value / 100));
    opacity = ratio;
    shellSend({ type: 'ui:opacity', value: ratio });
  });

  window.addEventListener('pagehide', function () {
    if (handedOff || !shellSupported()) return;
    try {
      if (navigator.sendBeacon) navigator.sendBeacon(apiUrl('expand'));
    } catch (error) { /* 兜底失败也不影响关窗 */ }
  });
  window.addEventListener('resize', fitQueueLayout);

  /* 激活即输入（2.27.1）：WebView2 在窗口激活时会把键盘焦点交给 DOM 里第一个可聚焦元素 ——
     顶栏的置顶按钮（人报：点击小窗，焦点跳到置顶，打字没反应）。小窗就是「打开就说话」的地方：
     每次激活后把焦点收回输入框；人主动点了别的控件（置顶 / 展开 / 排队项 / 贴边 / 透明度）或
     正在编辑队列时不抢。窗口没激活时那次点击先落 pointerdown，下面靠它区分「点中控件」与
     「点空白 / 标题栏激活」。 */
  (function composerStartFocus() {
    var pointerTarget = null;
    var pointerAt = 0;
    function editable(node) {
      return !!node && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' || node.isContentEditable === true);
    }
    function control(node) {
      return !!node && typeof node.closest === 'function'
        && !!node.closest('button, input, textarea, select, a, [contenteditable]');
    }
    function put() {
      if (closing || !el.input || el.input.disabled) return;
      var active = document.activeElement;
      if (active === el.input || editable(active)) return;   // 人已经在写字，别打断
      if (active && active !== document.body && active !== el.lock) return; // 焦点在人点的别处
      if (pointerTarget && control(pointerTarget) && Date.now() - pointerAt < 900) return; // 这次激活是点了控件
      try { el.input.focus({ preventScroll: true }); } catch (error) {
        try { el.input.focus(); } catch (e2) { return; }
      }
      try { var n = el.input.value.length; el.input.setSelectionRange(n, n); } catch (e3) { /* 老引擎没有就算了 */ }
    }
    document.addEventListener('pointerdown', function (event) {
      pointerTarget = event && event.target;
      pointerAt = Date.now();
    }, true);
    window.addEventListener('blur', function () { pointerTarget = null; pointerAt = 0; }, { passive: true });
    put();
    window.addEventListener('focus', function () {
      [0, 80, 220, 600].forEach(function (ms) { setTimeout(put, ms); });
    }, { passive: true });
  })();

  if (shellSupported()) {
    window.chrome.webview.addEventListener('message', onShellMessage);
    shellSend({ type: 'ui:hello' });
    sendTheme();
    try {
      var darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
      if (darkQuery) {
        if (typeof darkQuery.addEventListener === 'function') darkQuery.addEventListener('change', sendTheme);
        else if (typeof darkQuery.addListener === 'function') darkQuery.addListener(sendTheme);
      }
    } catch (error) { /* 主题跟随失败不影响使用 */ }
  }

  syncSend();
  poll();
})();
</script>
</body>
</html>`;
}
