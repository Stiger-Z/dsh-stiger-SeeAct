/**
 * 见行自己的图形界面（0.22.0）—— 单页，无框架、无外部依赖，整个字符串打进 SEA 单文件。
 *
 * 为什么是 mjs 不是 .html：打包成单 exe 后没有「源码目录」可读，界面只能是字符串；
 * 写成 .mjs 让源码运行（node bin/cli.mjs ui）和打包后跑的是**同一份**。
 *
 * 维护约定：
 *   · 这是 String.raw，**里面不能出现反引号和 ${**（会被当成模板语法）—— 拼字符串用 ' + '；
 *   · `__SEEACT_TOKEN__` 是服务端替换占位符（src\server\ui-server.mjs）；
 *   · 界面文案说人话：用户不是开发者，别把 401 / baseUrl 这种词直接甩出来。
 */
export default String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI见行</title>
<script>
  /* 主题要在样式表之前定：否则深色用户每次刷新都先闪一下白底 */
  try {
    var _look = JSON.parse(localStorage.getItem('seeact.look') || '{}');
    var _theme = _look.theme || 'system';
    var _dark = _theme === 'dark' || (_theme === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', _dark ? 'dark' : 'light');
  } catch (e) {}
</script>
<style>
  /* 见行界面规范 v1（唯一真源：docs\设计规范.md）。改成对不上的颜色，就该先改那份文档。 */
  :root {
    --bg: #f6f7f9; --panel: #ffffff; --sunken: #fafbfc;
    /* 外壳（0.89.0）：侧栏与两栏之间的缝共用这一档 —— 比 --bg 再压一档，
       这样主区那张浮卡（--panel）才像是「浮」在壳上。**别拿它代替 --bg**：
       --bg 还管气泡、凹槽、滚动条衬底，混用会把整屏压暗。 */
    --shell: #e9ebef;
    /* 浮卡（0.89.0）：主区四周这一圈缝、卡的四角半径、以及折叠/展开的缓动 ——
       值照 DSH 的 Windows 口径取整：8px 缝 + 12px 角 + .3s cubic-bezier(.4,0,.2,1)。 */
    --gap-shell: 8px; --r-card: 12px;
    /* 动效：三档时长（120 / 180 / 300ms）—— 时长只许走这三档或 var(--dur-*)，别现写秒数 */
    --dur-1: .12s;
    --dur-2: .18s;
    --dur-3: .3s;
    /* 层级：只有这六层（见 docs\设计规范.md §层级），z-index 只许 var(--z-*) */
    --z-raise: 10;
    --z-pop: 20;
    --z-drawer: 30;
    --z-modal: 40;
    --z-confirm: 50;
    --z-top: 60;
    --ease-shell: var(--dur-3) cubic-bezier(.4, 0, .2, 1);
    --line: #e3e6ea; --line-soft: #f0f2f5; --line-strong: #cbd5e1;
    --text: #1c1f24; --text-2: #3b4048; --muted: #6b7280; --faint: #9ca3af;
    --accent: #2563eb; --accent-deep: #1d4ed8; --accent-soft: #e8effc; --on-accent: #fff;
    /* 选中底色：必须和用户气泡（--accent-soft）拉开，原来是同一个值 → 选中了跟没选一样 */
    --sel: #bfd3f8; --sel-ink: #10203c;
    --ok: #15803d; --ok-soft: #e8f7ee;
    --bad: #b91c1c; --bad-soft: #fdecec; --bad-line: #f3c6c6;
    /* --on-warn：警告底上的字（排队角标 .q-badge、查找命中的当前项）——
       浅色底 #b45309 只有白字过得了 4.5（白 5.02 / 深 3.64）；深色底 #e3b341 反过来要深字（9.8），
       那套在下面单独给，别跟着这套改 */
    --warn: #b45309; --warn-soft: #fdf3e6; --on-warn: #fff;
    --busy: #f59e0b;
    --att-bg: #fffcf3; --att-bg-2: #fffef9; --att-line: #f0d9a8; --att-bar: #e0a02a;
    --att-ink: #7a5300; --att-ink-2: #7a6a45; --att-badge: #f5c451; --att-badge-ink: #402c00;
    --r-sm: 6px; --r: 8px; --r-lg: 10px; --r-pill: 999px;
    /* 间距阶梯（规范 §尺寸 · v1.5 起器械化）：只许用这 7 档，别再写 9 / 13 / 14 / 19 这种数 */
    --sp-1: 4px; --sp-2: 6px; --sp-3: 8px; --sp-4: 12px; --sp-5: 16px; --sp-6: 24px; --sp-7: 32px;
    /* 字阶（规范 §字 · v3.0 器械化）：只许这 7 档，整数、没有半像素档。等宽只换字族，不换字号。 */
    --fs-1: 11px; --fs-2: 12px; --fs-3: 13px; --fs-4: 14px; --fs-5: 15px; --fs-6: 17px; --fs-7: 26px;
    /* 行高三档：正文 1.6 / 标题与单行 1.35 / 代码块与日志 1.5（line-height:1 只给单字形的按钮） */
    --lh: 1.6; --lh-tight: 1.35; --lh-code: 1.5;
    /* 会话内容的基准字号（设置 → 外观 → 字号大小改它；界面 chrome 不跟着动） */
    --fs-content: 14px;
    /* 侧栏宽度（0.74.0）：默认就是现状的 240px；拖宽后由 JS 按窗口比例写这个变量 */
    --side-w: 240px;
    /* 遮罩与两级影子：深色下必须换一套，所以也从组件里提出来 */
    --scrim: rgba(20, 24, 30, .35); --scrim-2: rgba(17, 24, 39, .32);
    /* 看图弹层（0.80.1）：整屏压暗，图上的字与描边永远配浅色 —— 这一层在浅色主题下也是黑的，
       所以它不能借用 --text / --line，必须自己一套（深色下再压一档，见下面深色块）。 */
    --scrim-strong: rgba(8, 10, 14, .86);
    --on-scrim: #e8ecf2; --on-scrim-line: rgba(255, 255, 255, .28);
    --on-scrim-soft: rgba(255, 255, 255, .08); --on-scrim-hover: rgba(255, 255, 255, .18);
    --shadow-card: 0 1px 3px rgba(15, 23, 42, .3);
    --shadow-panel: 0 24px 64px rgba(15, 23, 42, .22);
    color-scheme: light;
    --focus: 0 0 0 3px var(--accent-soft);
    --shadow-pop: 0 18px 48px rgba(17, 24, 39, .28);
    --shadow-menu: 0 10px 28px rgba(15, 23, 42, .14);
    --ease: var(--dur-1) ease;
    /* 拉丁走 Segoe UI、中文走雅黑（DSH 同源）：雅黑放最前会让英文和数字也吃宽字面，整屏显胖。
       等宽栈必须带中文字族，否则参数里的中文落到宋体（DSH 的 base.css 就为这个显式补过）。 */
    --font: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", -apple-system, system-ui, sans-serif;
    --mono: Consolas, "Cascadia Mono", "Microsoft YaHei UI", monospace;
  }
  /* 深色（规范 §外观 · v4.0）：只换色 token，组件一处不改 —— 气泡、卡片、表格、弹层都是同一套语义色。
     深浅两套各自满足正文 7:1 / 辅助 4.5:1 / 置灰 3:1；深色不是把浅色反相，蓝与米色都重新配过。 */
  html[data-theme="dark"] {
    /* 面与底的三层要拉开：bg（大底）< panel（卡片/气泡/弹层）> 都压不过「凹槽」，所以 sunken 比 bg 还深一档 ——
       深色下「凹陷」＝更黑，才看得出输入框与代码块是陷在卡片里的（浅色下方向相反，靠更白区分）。 */
    --bg: #15171a; --panel: #1e2228; --sunken: #101317;
    /* 外壳（0.89.0）：深色下壳比 --bg 再深一档（#101215 与 sunken 同档），主区的浮卡才是亮面。
       原型对比过 #0d0f11 / #101215 / #121417 三档，太黑的壳会让侧栏文字发虚。 */
    --shell: #101215;
    --line: #333a44; --line-soft: #262b32; --line-strong: #3f4855;
    --text: #e7eaf0; --text-2: #c2c8d4; --muted: #98a1b0; --faint: #7f8798;
    --accent: #5b8cff; --accent-deep: #8fb0ff; --accent-soft: #1e2a44; --on-accent: #0b1020;
    --sel: #2f4d8f; --sel-ink: #eaf1ff;
    --ok: #3ddc84; --ok-soft: #122b1c;
    --bad: #ff7b72; --bad-soft: #33191a; --bad-line: #5c2b2c;
    --warn: #e3b341; --warn-soft: #2f2611; --on-warn: #1b1405; /* 亮琥珀底，深字 9.8:1；浅色那套是白字 */
    --busy: #e3b341;
    --att-bg: #2a2418; --att-bg-2: #221d13; --att-line: #4b3b1e; --att-bar: #c08a1e;
    --att-ink: #f0cf8e; --att-ink-2: #c9b489; --att-badge: #f5c451; --att-badge-ink: #33240a;
    --scrim: rgba(0, 0, 0, .55); --scrim-2: rgba(0, 0, 0, .5);
    --scrim-strong: rgba(0, 0, 0, .92);
    --on-scrim: #eef2f8; --on-scrim-line: rgba(255, 255, 255, .32);
    --on-scrim-soft: rgba(255, 255, 255, .1); --on-scrim-hover: rgba(255, 255, 255, .2);
    --focus: 0 0 0 3px rgba(91, 140, 255, .32);
    --shadow-pop: 0 18px 48px rgba(0, 0, 0, .6);
    --shadow-menu: 0 10px 28px rgba(0, 0, 0, .55);
    --shadow-panel: 0 24px 64px rgba(0, 0, 0, .55);
    --shadow-card: 0 1px 3px rgba(0, 0, 0, .5);
    color-scheme: dark;
  }
  /* 会话内容的三档字号从 --fs-content 派生（只挂在消息区上）：侧栏 / 顶栏 / 弹层不受「字号大小」影响。
     注意 font-size 要落在 #messages 自己身上 —— 只改 --fs-4 的话气泡是继承 body 的，根本不会变。 */
  #messages { font-size: var(--fs-content); --fs-2: calc(var(--fs-content) - 2px); --fs-3: calc(var(--fs-content) - 1px); --fs-4: var(--fs-content); }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font: var(--fs-4)/var(--lh) var(--font);
    color: var(--text); background: var(--shell); -webkit-font-smoothing: antialiased;
    /* 成列的数字（步数、条数、金额）宽度一致，右边才对得齐 */
    font-variant-numeric: tabular-nums;
  }
  /* 规范 §4：控件继承字体；键盘焦点统一 3px 光晕；滚动条细、不与纸色打架。 */
  button, input, select, textarea { font-family: inherit; }
  button { transition: background var(--ease), border-color var(--ease), color var(--ease), filter var(--ease); }
  button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible {
    outline: none; box-shadow: var(--focus);
  }
  ::selection { background: var(--sel); color: var(--sel-ink); }
  *::-webkit-scrollbar { width: 10px; height: 10px; }
  /* 滚动条衬边的 3px 要跟着底色走（0.89.0）：对话区在浮卡（--panel）上，侧栏滚在壳（--shell）上 */
  *::-webkit-scrollbar-thumb { background: var(--line-strong); border-radius: var(--r-pill); border: 3px solid var(--panel); }
  #sessionList::-webkit-scrollbar-thumb { border-color: var(--shell); }
  *::-webkit-scrollbar-track { background: transparent; }
  #app { display: flex; height: 100vh; overflow: hidden; background: var(--shell); }

  #sidebar {
    width: var(--side-w); flex: none; display: flex; flex-direction: column;
    /* 0.89.0：侧栏与壳同色，不再画右边线 —— 主区那张浮卡自己带 1px 边框，
       两栏之间留 9px 壳色缝（#sideSplit 的宽度），边界比原来那条竖线更清楚。 */
    background: var(--shell);
    /* min-width:0 别删（0.89.x）：它是 flex item，默认 min-width:auto 会让内容把
       #sidebar.collapsed 的 width:0 顶回 12px —— 收起后左边就多出一条 12px 的壳色带。 */
    min-width: 0;
    transition: opacity var(--ease);
  }
  /*
   * 侧栏收起（0.27.5）：宽度归零 + 不占位。
   * 为什么不用 display:none：那会让 transition 失效（瞬间消失，观感跳）。
   * 为什么 overflow:hidden：width 收到 0 时内容还在，不裁掉会溢出盖住主区。
   */
  #sidebar.collapsed { width: 0; overflow: hidden; opacity: 0; }
  /*
   * 折叠/展开的缓动（0.89.0，照 DSH 的 Windows 口径）：
   * 只有「离散的一次收起/展开」才走 .3s cubic-bezier(.4,0,.2,1)；
   * 平时 #sidebar 不挂 width 过渡 —— 拖窗口改变窗口宽度时会重算 --side-w，
   * 挂着缓动的话侧栏会追着窗口边缘慢半拍（DSH 的 AppFrame 注释里明写「eased track
   * chases the live window edge and the centre column visibly rubber-bands」，同样问题）。
   * 拖那条分界线时由 html.side-dragging 掐掉，跟手。
   */
  html.side-animating #sidebar { transition: width var(--ease-shell), opacity var(--ease-shell); }
  @media (prefers-reduced-motion: reduce) {
    html.side-animating #sidebar { transition: none; }
    /* 系统设了「减少动态效果」：交互动效与循环动画全关（状态变化本身还在，只是不补间） */
    *, *::before, *::after {
      transition-duration: 0s !important;
      animation-duration: 0s !important;
      animation-iteration-count: 1 !important;
    }
  }
  /*
   * 侧栏顶部一行（0.56.0）：只放「＋ 新会话」和收起键。
   * 原来这里是 .brand（橙色「AI见行」+ 收起键），可窗口标题栏本来就写着「AI见行」
   * （installer\shell\Program.cs 的 title），上下叠着看等于同一个名字写了两遍 ——
   * 2026-11-17 用户拍板：顶部直接上「＋ 新会话」，侧栏底部也不再补品牌行，名字只留在标题栏。
   * 所以这里刻意不放 border-bottom：虚线按钮自己就是边界，再加一条线会显挤（照定稿图）。
   */
  .side-top { padding: 12px; display: flex; align-items: center; gap: 8px; }
  /*
   * 侧栏开关（0.89.x，用户 2026-11-21 圈 DSH 顶栏左上那个图标拍的板）：
   * 「左侧边栏的图标改成这样」「新会话里面的图标去掉，然后文字居中」「大方向就是顶栏的图标点击收起后展开左侧边栏」。
   * 所以只留一颗图标，收在顶栏最左（跟着卡走，不另存一份）：
   *   · 展开时点它 → 收起；收起时点它 → 展开，一个按钮两用，位置不另起；
   *   · 图标 = panel-left（方框 + 左侧竖线），和 DSH 那颗同形；
   *   · 上一版是「侧栏里一颗 ‹ + 收起后贴边一条 30×92 竖标签」—— 两个入口两处样式，
   *     而且那条竖标签压在浮卡左边 8px 的缝上（用户：「要么左边也同样和右边留一样宽」），一并撤掉。
   */
  #sideToggle {
    flex: none; width: 30px; height: 28px; margin: 0 0 0 -4px; padding: 0; display: grid; place-items: center;
    border: 0; border-radius: var(--r-sm); background: none; color: var(--muted); cursor: pointer;
  }
  #sideToggle:hover { background: var(--line-soft); color: var(--accent); }
  #sideToggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  #sideToggle svg {
    width: 17px; height: 17px; stroke: currentColor; fill: none;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  /* hidden 属性一律不显示（0.35.1 踩过一次同类坑：元素的 display:flex 会压掉 hidden 属性，
     让默认藏着的条子直接露在界面上；这里统一兜住，别再逐个补 [hidden] 规则） */
  [hidden] { display: none !important; }
  #app { position: relative; }
  /*
   * 侧栏右边那条线可以拖了（0.74.0）：用户 2026-11-18 圈着侧栏与对话区之间的分界说
   * 「侧边栏和对话框改成可拖动，侧边栏自动缩放，然后记住位置」，又补「最左位置就是现在这样」。
   * 所以左端钉在 240px（现状，不许再窄），只许往右拉；上限 = 窗口的 45% 且不超过 560px ——
   * 再宽正文就没地方了（.msg 的 860 限宽是规范）。宽度记的是比例、不是死 px，见 JS 的 applySideWidth。
   * 命中区 9px 横跨那条 1px 线（左右各盖一点）：太窄会点不中，太宽会抢侧栏和顶栏的点。
   */
  #sideSplit {
    flex: none; width: 9px; margin: 0 -5px 0 -4px; position: relative; z-index: var(--z-raise);
    cursor: col-resize; touch-action: none;
  }
  /* 平时就是那条 1px 的边（透明盖在上面）。
     **悬停/拖动不亮**（0.88.2，用户 2026-11-21 圈着拖动中的那条蓝线图）：
     「移动的时候这个线能不高亮么？横线也要同步伸缩。如果高亮横线就很突兀了。」
     理由在像素上：3px 蓝条会顶进顶栏带、把接缝那个直角盖掉，而顶栏横线死活不会跟着变蓝 ——
     一竖灰一横蓝，看着就是两段拼的。拖动的手感提示交给 col-resize 光标本身。
     键盘聚焦保留（:focus-visible 只有键盘用户看得到，鼠标永远不触发）。 */
  #sideSplit::after {
    content: ''; position: absolute; top: 0; bottom: 0; left: 2px; width: 3px;
    background: transparent; transition: background var(--ease);
  }
  #sideSplit:focus-visible::after { background: var(--accent); }
  #sideSplit:focus { outline: none; }
  #sidebar.collapsed + #sideSplit { display: none; }
  /* 拖动期间整页一个光标、不许选中文字 —— 手扫过对话区时会把气泡的字选蓝；
     同时掐掉 #sidebar 的 width transition，不然每一帧都在补间、拖着发黏 */
  html.side-dragging, html.side-dragging * { cursor: col-resize !important; user-select: none !important; }
  html.side-dragging #sidebar { transition: none; }
  #newBtn {
    flex: 1; min-width: 0; margin: 0; padding: 9px; border: 1px dashed var(--line); background: var(--panel);
    border-radius: var(--r); color: var(--text); cursor: pointer; font-size: var(--fs-3);
    /* 收起键搬去顶栏之后，这颗按钮就是独占一行了（用户 2026-11-21：「新会话里面的图标去掉，然后文字居中」） */
    text-align: center;
  }
  #newBtn:hover { border-color: var(--accent); color: var(--accent); }
  /* 侧栏「定时任务」入口（0.72.0 单独一条；0.75.0 摆到「＋ 新会话」上面）。
     用户 2026-11-18 看过原型后拍板 B：位置上去，但**不许跟主按钮抢** —— 所以不画框、
     字号降一档（fs-2）、字色 muted，看起来是一行入口而不是第二颗按钮；悬停用会话行
     同一档底色（--line-soft），跟下面那串会话同一个手感。抬头就是「定时任务」比压在
     会话列表上更像一块独立的地方，代价只是顶部多占 31 px。 */
  #schedBtn {
    margin: 12px 12px 2px; padding: 6px 10px; display: flex; align-items: center; gap: 8px;
    border: 0; background: transparent; border-radius: var(--r-sm);
    color: var(--muted); font: inherit; font-size: var(--fs-2); text-align: left; cursor: pointer;
  }
  #schedBtn:hover { background: var(--line-soft); color: var(--accent); }
  #schedBtn > svg {
    flex: none; width: 13px; height: 13px; stroke: currentColor; fill: none;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  #schedBtn > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #sessionList { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
  .session {
    padding: 8px 10px; margin-bottom: 4px; border-radius: var(--r); cursor: pointer;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-2);
    font-size: var(--fs-3);
  }
  .session:hover { background: var(--line-soft); }
  .session.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  /* 会话归档（0.39.0）：行内右侧一颗小按钮，平时不占地方，鼠标悬停才现出来 */
  .session { display: flex; align-items: center; gap: 6px; }
  .session .s-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .session .s-act {
    flex: none; opacity: 0; border: 0; background: none; padding: 2px 5px; border-radius: var(--r-sm);
    color: var(--muted); cursor: pointer; font-size: var(--fs-2); font-family: inherit;
  }
  .session:hover .s-act, .session .s-act:focus-visible { opacity: 1; }
  /* 在「已归档」那一页里按钮常显：那一页唯一能做的事就是取回，藏起来等于让人猜 */
  #sessionList .session.archived .s-act { opacity: 1; }
  .session .s-act:hover { background: var(--bg); color: var(--accent); }
  /* 0.74.1：**这一轮还在跑的那条会话不许归档** —— 那颗按钮按灰（鼠标变「不许」），点了会说清为什么 */
  .session .s-act.busy { opacity: .45; cursor: not-allowed; color: var(--faint); }
  .session .s-act.busy:hover { background: none; color: var(--faint); }
  /* 删除已归档的会话（1.1.12）：同一位置第二颗小按钮。第一下只变红字「确定删」，第二下才真删 ——
     不可逆的动作不许一下点中就没了；4 秒没点第二下、或去点了别的行，自己收回。 */
  .session .s-act.s-del:hover { color: var(--bad); }
  .session .s-act.s-del.armed { opacity: 1; color: var(--bad); font-weight: 600; }
  .session .s-act.s-del.armed:hover { background: var(--bg); color: var(--bad); }
  /* 会话列表的状态图标（0.85.5）：每行前面一个 12px 的小图标 —— 不只靠颜色，形状也分得开：
     思考中是转圈的环、动手是鼠标箭头、等你是铃铛、完成是勾、没做完是虚线圈、已停止是方块、出错是叹号三角。
     没有标记的会话留一块透明的位置，标题的左边界才对得齐。 */
  .session .s-ic {
    flex: 0 0 auto; width: 12px; height: 12px; display: inline-flex; align-items: center; justify-content: center;
    color: var(--faint);
  }
  .session .s-ic svg { width: 12px; height: 12px; display: block; }
  .session .s-ic.k-think { color: var(--accent); }
  .session .s-ic.k-think svg { animation: sessspin 1.1s linear infinite; }
  .session .s-ic.k-act { color: var(--accent); }
  .session .s-ic.k-act svg { animation: sesspulse 1.2s ease-in-out infinite; }
  .session .s-ic.k-att { color: var(--att-badge); }
  .session .s-ic.k-ok { color: var(--ok); }
  .session .s-ic.k-bad, .session .s-ic.k-stop, .session .s-ic.k-err { color: var(--bad); }
  /* 走秒：正在思考 / 动手时右侧写「12s」，切去看别的会话也知道那条还在动、动了多久 */
  .session .s-time {
    flex: 0 0 auto; min-width: 0; color: var(--faint); font-size: var(--fs-1);
    font-variant-numeric: tabular-nums;
  }
  .session.active .s-time { color: var(--muted); }
  @keyframes sesspulse { 0%, 100% { opacity: 1; } 50% { opacity: .3; } }
  @keyframes sessspin { to { transform: rotate(360deg); } }
  /* 「全部归档」那颗（B7 · 2026-12-14）：和「已归档 N 条 ›」并排、各占一半；两段确认时变红字（同删除那颗的手法）。 */
  #archiveBar { padding: 0 8px 8px; display: flex; gap: 6px; }
  #archiveBar button {
    flex: 1 1 auto; min-width: 0; padding: 6px 8px; border: 1px solid var(--line); background: var(--panel);
    border-radius: var(--r); color: var(--text-2); font-size: var(--fs-2); cursor: pointer; font-family: inherit;
  }
  #archiveBar button:hover { border-color: var(--accent); color: var(--accent); }
  #archiveBar button.armed, #archiveBar button.armed:hover { color: var(--bad); border-color: var(--bad); font-weight: 600; }
  #archiveBar button:disabled { color: var(--faint); cursor: default; border-color: var(--line); }
  /* 底部动作区：多按钮必须 flex + gap（0.27.3 修：原来没有 flex，两个按钮贴成一条）。
     0.75.1 用户一句「连 ERP 和设置放到最底一排」—— 竖排两行改并排一行，各占半宽：
     动作区 99 → 51 px（侧栏底部整体省 68，会话区多出一行半）。 */
  .side-foot {
    padding: 10px 12px; border-top: 1px solid var(--line);
    display: flex; flex-direction: row; gap: 6px;
  }
  .side-foot button {
    flex: 1 1 0; min-width: 0; width: auto; padding: 6px 4px; border: 1px solid var(--line);
    background: var(--panel); border-radius: var(--r); cursor: pointer; font-size: var(--fs-2);
    color: var(--text-2); white-space: nowrap;
  }
  .linkbtn {
    width: 100%; padding: 8px; border: 1px solid var(--line); background: var(--panel);
    border-radius: var(--r); cursor: pointer; font-size: var(--fs-3); color: var(--text-2);
  }
  .side-foot button:hover, .linkbtn:hover { border-color: var(--accent); color: var(--accent); }

  /*
   * 主区 = 一张浮在壳上的卡（0.89.0）：顶栏、对话、输入框都在卡里，卡自己带 1px 边框与 12px 圆角，
   * 上/右/下留 --gap-shell 的缝，左边贴着那条可拖的分界线（展开时那 9px 的缝就是壳色 + 命中区）。
   * 用户 2026-11-21 选的是这一版（原型 C）：「边框要把待命这一行的内容框进来」——
   * 所以顶栏留在 #main 里，卡的边框从顶栏上方走。
   * overflow:hidden 是给圆角用的（顶栏/输入区背景在四角被裁成弧）；
   * 弹层不受影响：#usagePop 是 position:fixed，斜杠菜单 / 模型菜单 / 回到底部都在卡内翻。
   */
  #main {
    flex: 1; min-width: 0; display: flex; flex-direction: column;
    margin: var(--gap-shell) var(--gap-shell) var(--gap-shell) 0;
    background: var(--panel); border: 1px solid var(--line);
    border-radius: var(--r-card); overflow: hidden;
  }
  /* 收起侧栏后左边那条缝补上，卡四边对称地浮着（不然左上角会在窗口边上露一个 12px 的弧） */
  #sidebar.collapsed ~ #main { margin-left: var(--gap-shell); }
  #topbar {
    display: flex; align-items: center; gap: 8px; padding: 10px 18px;
    background: var(--panel); border-bottom: 1px solid var(--line); font-size: var(--fs-2);
    position: relative;
  }
  /*
   * 接缝（0.88.1 的老账，0.89.0 结清）：0.88.1 时侧栏与顶栏同色，顶栏下面那条横线撞上竖线会留一个线头，
   * 所以当时在顶栏左边补了 1px 同色 #topbar::before 把竖线头盖掉（试过的两版圆弧 10px / 24px
   * 被用户 2026-11-21 判「衔接是真的丑，过渡不自然」，所以是直角方案）。
   * 0.89.0 换成浮卡之后这条补丁必须拆掉：主区左边缘现在是卡的 1px 边框（--line），
   * 再盖一条 --panel 的竖线就把边框吃掉一截。两栏之间隔着 9px 壳色缝，本来也没有线头要盖。
   */
  /* 顶栏分三区（0.49.0 客户截图「这块有点乱」）：左边 = 这一轮的状态 + 模型/授权；
     右边 = 三个「学技能」动作一组、窗口动作（小窗）单独一组，中间一条 1px 竖线隔开。
     接口地址不进顶栏（在「设置 → AI 模型配置」里，这里只留 title 悬停可见）。 */
  .top-left { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; }
  #runStatus { flex: none; font-size: var(--fs-2); }
  .top-info {
    flex: 0 1 auto; min-width: 0; margin: 0; padding: 0; border: 0; background: none;
    font: inherit; font-size: var(--fs-2); text-align: left; color: var(--faint); cursor: pointer;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: var(--r-sm);
  }
  .top-info:hover { color: var(--text-2); }
  .top-info b { color: var(--text-2); font-weight: 600; }
  .top-info .top-sep-dot { color: var(--line-strong); margin: 0 5px; }
  /* 0.64.0 费用：顶栏一颗小胶囊（「¥0.0031 · 3.4k tok」），点开是明细与余额。
     颜色跟 .top-info 一样低调 —— 它是随手可看的账，不是主按钮。 */
  .usage-chip {
    flex: none; padding: 2px 9px; border: 1px solid var(--line); border-radius: var(--r-pill);
    background: var(--sunken); color: var(--text-2); font: inherit; font-size: var(--fs-2);
    cursor: pointer; white-space: nowrap;
  }
  .usage-chip:hover { border-color: var(--accent); color: var(--accent); }
  /* 缩放比例（1.1.27，用户 2026-11-26：「缩放完了不知道原来是多少」）：≠100% 时顶栏露一颗「125%」，
     点一下回 100%（同一颗胶囊的语言，和 .usage-chip 共用底色与描边）。100% 时整颗 hidden —— 默认档不占位。 */
  .zoom-chip { font-variant-numeric: tabular-nums; }
  /* 人侧总闸（1.1.21）：顶栏一颗带灯的胶囊 —— 它是「人按住 AI 的那只手」，不是装饰性状态。
     绿点 = 能动键鼠；红点 + 「已按住」= act / browser 的动手动作全拦成 USER_LOCKED（看屏 / 读文件照常）。
     点一下即切：写进 agent.json，本轮下一步就生效，重启后还按着。色只走 token，别写死红绿。 */
  .desk-switch {
    flex: none; display: inline-flex; align-items: center; gap: 6px;
    padding: 2px 9px; border: 1px solid var(--line); border-radius: var(--r-pill);
    background: var(--sunken); color: var(--text-2); font: inherit; font-size: var(--fs-2);
    cursor: pointer; white-space: nowrap;
  }
  .desk-switch i { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex: none; }
  .desk-switch:hover { border-color: var(--accent); }
  .desk-switch.locked { border-color: var(--bad-line); background: var(--bad-soft); color: var(--bad); }
  .desk-switch.locked i { background: var(--bad); }
  /* 版本错配红条（0.86.0 · D1）：压在顶栏下面一整条 —— 这不是提示，是「你看到的行为可能不是这份代码」。
     保留换行（white-space: pre-line）：服务端给的文案里第二、三行是「谁旧了」与「怎么办」。
     色只走 token（--bad / --bad-soft / --bad-line，深浅两套都有），别写死红值。 */
  .ver-drift {
    padding: 8px 18px; background: var(--bad-soft); color: var(--bad);
    font-size: var(--fs-2); line-height: var(--lh); white-space: pre-line; word-break: break-word;
    border-bottom: 1px solid var(--bad-line);
  }
  /* 管理员重启告警（第二纵切）：和版本错配同一条，但要把「为什么被拦 + 要不要重启」说全。
     阻断与重启结果都用这一条内联告警，不弹 toast；按钮点完立刻禁用。 */
  #elevBar { display: flex; align-items: center; gap: var(--sp-3); flex-wrap: wrap; }
  #elevBar .grow { flex: 1; min-width: 0; white-space: normal; }
  #elevBar .btn.tiny { background: var(--panel); border-color: var(--bad-line); color: var(--text); }
  #elevBar .btn.tiny.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  #elevBar .btn:disabled { opacity: .55; cursor: default; }
  .usage-pop {
    position: fixed; z-index: var(--z-top); width: 330px; max-width: calc(100vw - 24px);
    padding: 12px 14px; background: var(--panel); border: 1px solid var(--line);
    border-radius: var(--r-lg); box-shadow: var(--shadow-pop);
    font-size: var(--fs-2); color: var(--text-2);
  }
  .usage-pop h4 { margin: 0 0 8px; font-size: var(--fs-2); color: var(--text); font-weight: 600; }
  .usage-pop .urow { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 2px 0; }
  .usage-pop .urow span { flex: none; color: var(--muted); }
  .usage-pop .urow b { text-align: right; color: var(--text); font-weight: 600; word-break: break-word; }
  .usage-pop .ubtn {
    margin-top: 9px; padding: 4px 10px; border: 1px solid var(--line); border-radius: var(--r-sm);
    background: var(--sunken); color: var(--text-2); font: inherit; font-size: var(--fs-2); cursor: pointer;
  }
  .usage-pop .ubtn:hover { border-color: var(--accent); color: var(--accent); }
  .usage-pop .unote { margin-top: 8px; color: var(--faint); font-size: var(--fs-1); line-height: var(--lh); }
  /* 侧栏账户余额（0.64.0）：大字是余额，小字只有「哪家 · 当前峰谷」—— 本会话费用归顶栏胶囊，不进这张卡。
     点一下重新查；查余额要出网，只在页面打开、点卡片、开费用弹层时查，不在每轮对话后查。
     0.75.1 用户「余额的缩成一行」：金额 · 峰谷点 · 哪家/峰谷 横着排，卡高 64 → 36（侧栏底部一起省 68）。
     框和底色**留着** —— 这张卡点一下会重新查余额，去掉框就退化成一行普通灰字，没人会想到去点。 */
  .side-balance {
    margin: 0 12px 8px; padding: 7px 10px; width: calc(100% - 24px);
    display: flex; align-items: center; gap: 8px;
    border: 1px solid var(--line); border-radius: var(--r); background: var(--panel);
    text-align: left; font: inherit; color: var(--text-2); cursor: pointer;
  }
  .side-balance:hover { border-color: var(--accent); }
  .side-balance .b-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .side-balance .b-amount {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: var(--fs-5); line-height: var(--lh-tight); font-weight: 700; letter-spacing: 0; color: var(--text);
  }
  .side-balance .b-dot {
    flex: none; width: 7px; height: 7px; border-radius: 50%;
    background: var(--line-strong);
  }
  .side-balance .b-dot.ok { background: var(--ok); }
  .side-balance .b-dot.peak { background: var(--warn); }
  .side-balance .b-dot.bad { background: var(--bad); }
  .side-balance .b-sub {
    display: flex; margin: 0 0 0 auto; justify-content: flex-end; text-align: right;
    font-size: var(--fs-2); color: var(--muted);
  }
  .side-balance .b-sub span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top-actions { display: flex; align-items: center; gap: 8px; flex: none; }
  .top-actions .top-sep { width: 1px; height: 16px; background: var(--line); margin: 0 2px; flex: none; }
  .mini-toggle:disabled { opacity: .45; cursor: default; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: var(--r-pill); background: var(--line-soft); color: var(--muted); font-size: var(--fs-2); }
  .pill.ok { background: var(--ok-soft); color: var(--ok); }
  .pill.warn { background: var(--warn-soft); color: var(--warn); }

  #messages { flex: 1; overflow-y: auto; padding: var(--sp-6) var(--sp-5) var(--sp-3); }
  /* 会话内查找（1.1.0 · Ctrl+F）：对话区顶端多出来的一条，摆法跟 #progressBar / #recBar 一样
     （860 居中、圆角、没影子）——它不是弹层，关掉就整行消失、不占位。
     命中用 <mark> 就地包住文本节点：不重画 Markdown、不动事件，关掉时逐个换回文本。 */
  #findBar {
    flex: none;
    max-width: 860px; margin: var(--sp-3) auto 0; padding: var(--sp-2) var(--sp-3);
    display: flex; align-items: center; gap: var(--sp-2);
    background: var(--sunken); border: 1px solid var(--line-soft); border-radius: var(--r);
    font-size: var(--fs-3); color: var(--muted);
  }
  #findBar .find-ic { flex: none; display: inline-flex; color: var(--faint); }
  #findBar .find-ic svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  #findBar .find-input {
    flex: 1; min-width: 0; height: 28px; padding: 0 var(--sp-3);
    border: 1px solid transparent; border-radius: var(--r-sm); background: var(--panel);
    color: var(--text); font: inherit; font-size: var(--fs-3);
  }
  #findBar .find-input:focus { border-color: var(--accent); }
  #findBar .find-count { flex: none; min-width: 52px; text-align: right; font-size: var(--fs-2); color: var(--muted); }
  #findBar .find-count.none { color: var(--warn); }
  #findBar .find-btn { flex: none; padding: var(--sp-1) var(--sp-3); }
  /* 两层高亮：全部命中走警示底，当前那一处是实心警示色（浏览器查找同款）。
     mark 的默认黄底必须盖掉 —— 深色主题下会刺眼，也跟 token 对不上。 */
  mark.find-hit { background: var(--warn-soft); color: inherit; border-radius: var(--r-sm); padding: 0 1px; }
  mark.find-hit.cur { background: var(--warn); color: var(--on-warn); }
  /* 代码版本（2.8.0）：只在「这条会话动过的目录是个 git 仓库」时出现 —— 不是仓库就整条不占位。
     跟 #findBar / #progressBar 同一族（860 居中、没影子）：它是常驻的一条，不是弹层。
     一条说清「哪个仓库 · 几个文件没提交」，点开才是改动清单 + 提交 + 退回一个文件。 */
  /* flex:none —— 它在 #main 这条 flex 列里，跟 #messages 抢高度。不钉住的话，
     展开一长串文件时被压扁的是会话区（flex:1 先缩到 0），人会以为对话没了。 */
  #gitBox { flex: none; max-width: 860px; margin: var(--sp-2) auto 0; }
  #gitBox .git-bar {
    width: 100%; display: flex; align-items: center; gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3); font: inherit; font-size: var(--fs-3); text-align: left;
    background: var(--sunken); border: 1px solid var(--line-soft); border-radius: var(--r);
    color: var(--muted); cursor: pointer;
  }
  #gitBox .git-bar:hover { border-color: var(--line-strong); color: var(--text-2); }
  #gitBox .git-bar:focus-visible { outline: none; box-shadow: var(--focus); }
  #gitBox .git-bar[aria-expanded="true"] { border-color: var(--line-strong); background: var(--panel); color: var(--text-2); }
  #gitBox .git-ic { flex: none; display: inline-flex; color: var(--faint); }
  #gitBox .git-ic svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  #gitBox .git-what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 状态永远「点 + 字」成对：干净是灰点、有改动是警示点，数字紧跟其后（不许只靠颜色说话） */
  #gitBox .git-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
  #gitBox .git-dot.dirty { background: var(--warn); }
  #gitBox .git-count { flex: none; color: var(--muted); }
  #gitBox .git-count.dirty { color: var(--warn); }
  #gitBox .git-caret {
    flex: none; width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.8;
    stroke-linecap: round; stroke-linejoin: round; transition: transform var(--dur-2);
  }
  #gitBox .git-bar[aria-expanded="true"] .git-caret { transform: rotate(180deg); }
  #gitBox .git-panel {
    margin-top: var(--sp-2); padding: var(--sp-3);
    background: var(--panel); border: 1px solid var(--line); border-radius: var(--r);
  }
  #gitBox .git-head { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: var(--sp-2); }
  #gitBox .git-where {
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: var(--fs-2); color: var(--muted);
  }
  /* 文件清单自己滚（同排队卡 .q-rows 的做法）：仓库里几十个改动是常事，整块长高会把会话区顶掉 */
  #gitBox .git-files { display: flex; flex-direction: column; max-height: 38vh; overflow-y: auto; }
  #gitBox .git-row {
    display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-2) 0;
    border-top: 1px solid var(--line-soft); font-size: var(--fs-3);
  }
  #gitBox .git-row:first-child { border-top: none; }
  #gitBox .git-kind {
    flex: none; width: 18px; height: 18px; border-radius: var(--r-sm);
    display: inline-flex; align-items: center; justify-content: center;
    font-size: var(--fs-2); font-weight: 700; background: var(--line-soft); color: var(--muted);
  }
  #gitBox .git-kind.new { background: var(--ok-soft); color: var(--ok); }
  #gitBox .git-kind.edit { background: var(--warn-soft); color: var(--warn); }
  #gitBox .git-kind.del { background: var(--bad-soft); color: var(--bad); }
  #gitBox .git-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); }
  #gitBox .git-num { flex: none; font-family: var(--mono); font-size: var(--fs-2); color: var(--muted); }
  #gitBox .git-num .add { color: var(--ok); }
  #gitBox .git-num .sub { color: var(--bad); }
  #gitBox .git-empty { padding: var(--sp-2) 0; font-size: var(--fs-3); color: var(--muted); }
  /* flex: none 是必须的：清单是个 flex 列容器，而 pre 自己带 overflow:auto —— 这种子项的最小高度是 0，
     不给 flex:none 就会被压成十几像素高（2026-12-03 用户点了「看改动」说完全看不到，就是这个）。 */
  #gitBox .git-diff {
    flex: none; margin: 0 0 var(--sp-2); padding: var(--sp-2) var(--sp-3); max-height: 220px; overflow: auto;
    background: var(--sunken); border: 1px solid var(--line-soft); border-radius: var(--r-sm);
    font-family: var(--mono); font-size: var(--fs-2); color: var(--text-2); white-space: pre;
  }
  /* 补丁行要真的「绿底 / 红底」：只换字色在深色底上几乎看不见（2026-12-03 用户点了说看不出）。
     display:block 让底色铺满整行，不是只裹住字。 */
  #gitBox .git-diff .d-add { display: block; color: var(--ok); background: var(--ok-soft); }
  #gitBox .git-diff .d-del { display: block; color: var(--bad); background: var(--bad-soft); }
  #gitBox .git-note { margin-top: var(--sp-2); font-size: var(--fs-2); color: var(--muted); }
  #gitBox .git-note.ok { color: var(--ok); }
  #gitBox .git-note.bad { color: var(--bad); }
  .msg { max-width: 860px; margin: 0 auto var(--sp-4); display: flex; gap: var(--sp-3); }
  .msg .avatar {
    width: 30px; height: 30px; flex: none; border-radius: var(--r); display: flex;
    align-items: center; justify-content: center; font-size: var(--fs-2); font-weight: 700;
  }
  .msg.user .avatar { background: var(--accent-soft); color: var(--accent-deep); }
  /* 助手头像两个字母（AI，品牌的核心两个字母）：30×30 的框里放得开，别再放大字号 */
  .msg.assistant .avatar { background: var(--ok-soft); color: var(--ok); font-size: var(--fs-2); }
  .bubble {
    flex: 1; min-width: 0; padding: var(--sp-4) var(--sp-5); border-radius: var(--r-lg);
    white-space: pre-wrap; word-break: break-word;
  }
  .msg.user .bubble { background: var(--accent-soft); }
  /* 工具卡 / 确认卡与气泡同宽：它们自己不带头像，宽 860 居中就比气泡（860 − 30 头像 − 8 间距）宽一圈。
     套成 .msg.slot 行，头像位留空，卡片 flex:1 —— 左右边就跟上下的气泡对齐了。 */
  .msg.slot { margin-bottom: var(--sp-3); }
  .msg.slot > .avatar { visibility: hidden; }
  .msg.slot > .tool, .msg.slot > .stepgroup, .msg.slot > .approval, .msg.slot > .handover { flex: 1; min-width: 0; max-width: none; margin: 0; }
  .msg.assistant .bubble { background: var(--panel); border: 1px solid var(--line); }
  .bubble.error { background: var(--bad-soft); color: var(--bad); border-color: var(--bad-line); }
  .bubble.note { background: var(--sunken); color: var(--muted); font-size: var(--fs-3); }
  /* 0.57.0：note 分两档。灰底是「顺手说一句」，红字是「这件事没成」（图没发出去 / 端点不收图）——
     以前 addNote(…,'error') 一路调用，可 .bubble.note 写在 .bubble.error 后面，红底被灰底盖掉，
     所有出错提示长得和正常提示一样。 */
  .bubble.note.error { background: var(--bad-soft); color: var(--bad); }
  /* 上下文压缩（0.96.x · 照 DSH 0.3.0 的压缩记录）：默认折成一行，人想核「它记住了什么」再点开。
     摘要错了要能当场看见 —— 不然下一步会把已经做完的事再做一遍。 */
  .bubble.note .compact-details > summary { cursor: pointer; }
  .bubble.note .compact-summary {
    margin: 8px 0 0; max-height: 240px; overflow: auto;
    white-space: pre-wrap; word-break: break-word; font-size: var(--fs-3);
  }
  /* 断点（2026-12-14 · A2）：会话回来时若上一轮没干净收尾，给一行「停在哪儿」+ 一颗「接着干」。
     只念机械事实（第几步 / 最近动作 / 卡在哪个码），不是模型的推测 —— 人点开就能对照。 */
  .bubble.note .resume-details > summary { cursor: pointer; }
  .bubble.note .resume-body {
    margin: 8px 0 0; white-space: pre-wrap; word-break: break-word; font-size: var(--fs-3);
  }
  .bubble.note .resume-go {
    margin-top: 8px; height: 28px; padding: 0 var(--sp-3); border-radius: var(--r-pill);
    border: 1px solid var(--line); background: var(--panel); color: var(--text);
    font-size: var(--fs-3); cursor: pointer;
  }
  .bubble.note .resume-go:hover { border-color: var(--accent); color: var(--accent-deep); }
  /* 进度树（2026-12-14 · A3 · 照 DSH 0.3.0 的时间线做）：跟压缩 / 断点同族 —— 灰底一行常驻，
      点开是整张树（✓ 做完 / ● 正在做 / ⊘ 卡住·原因 / ○ 没开始）。状态永远「点 + 文字」成对，
      不靠颜色单独表意；字色只走 token，深色主题跟着换。 */
  .bubble.note .progress-details > summary {
    cursor: pointer; list-style: none; display: flex; align-items: baseline;
    flex-wrap: wrap; gap: var(--sp-2);
  }
  .bubble.note .progress-details > summary::-webkit-details-marker { display: none; }
  .bubble.note .progress-details > summary .pbar {
    flex: 0 0 auto; width: 64px; height: 4px; border-radius: var(--r-pill);
    background: var(--line-soft); overflow: hidden; align-self: center;
  }
  .bubble.note .progress-details > summary .pbar > i { display: block; height: 100%; background: var(--accent); }
  .bubble.note .progress-details > summary .pnow { color: var(--text-2); }
  .bubble.note .progress-list { margin: var(--sp-3) 0 0; padding: 0; list-style: none; }
  .bubble.note .progress-list > li {
    display: grid; grid-template-columns: 18px 1fr; gap: var(--sp-2);
    padding: var(--sp-1) 0; color: var(--text-2);
  }
  .bubble.note .progress-list .pmark { text-align: center; }
  .bubble.note .progress-list .ptext { min-width: 0; }
  .bubble.note .progress-list .pnote { display: block; margin-top: 1px; color: var(--muted); font-size: var(--fs-2); }
  .bubble.note .progress-list > li.p-done .pmark { color: var(--ok); }
  .bubble.note .progress-list > li.p-done .ptext { color: var(--muted); }
  .bubble.note .progress-list > li.p-doing .pmark { color: var(--accent); }
  .bubble.note .progress-list > li.p-doing .ptext { color: var(--text); font-weight: 600; }
  .bubble.note .progress-list > li.p-blocked .pmark { color: var(--bad); }
  .bubble.note .progress-list > li.p-blocked .ptext { color: var(--text); }
  .bubble.note .progress-list > li.p-blocked .pnote { color: var(--bad); }
  .bubble.note .progress-list > li.p-pending .pmark { color: var(--faint); }
  .bubble.note .progress-foot {
    margin: var(--sp-3) 0 0; padding-top: var(--sp-2); border-top: 1px solid var(--line-soft);
    color: var(--faint); font-size: var(--fs-2);
  }
  /* 0.84.3：提示里的回形针（原来写的是 emoji 📎，Windows 上掉到别家字体）跟输入框那颗按钮
     用同一段线描 SVG，行高内对齐（0.55.0 把按钮换成 SVG 的理由，这里一样成立）。 */
  .ico-inline {
    width: 14px; height: 14px; vertical-align: -2px; margin: 0 1px;
    fill: none; stroke: currentColor; stroke-width: 1.7;
    stroke-linecap: round; stroke-linejoin: round;
  }
  /* 0.55.0 起模型的话按 Markdown 摆；0.93.1 换成完整解析器（marked）：记号不再「认不出就露着」。
     气泡和工具回执共用这一套 —— 两边都带 .md，选择器只写一处，样式不会只改到一边。 */
  /* 气泡整体是 white-space: pre-wrap（用户那份纯文本要保住换行）；但 Markdown 排好的块里再 pre-wrap，
     就会把 marked 输出里标签之间的换行当成真换行 —— 一排列表散成一大片、表格上下各空一行。这里收回来。 */
  .md { white-space: normal; }
  .md p { margin: 0 0 var(--sp-2); }
  .md p:last-child { margin-bottom: 0; }
  .md ul, .md ol { margin: 0 0 var(--sp-2); padding-left: 22px; }
  .md ul:last-child, .md ol:last-child { margin-bottom: 0; }
  .md li { margin: 2px 0; }
  .md li > p { margin: 0; }
  /* 标题不往大字号上顶：正文里差太多反而乱（0.55.0 定的口径，别改回去）。
     所以 marked 的 h1-h6 在渲染时就落成 <p class="mdh">（见 heading 那条 renderer），
     这里只给字重和间距 —— 字号跟着正文走，不写 font-size。 */
  .md .mdh { margin: var(--sp-2) 0 var(--sp-1); font-weight: 600; }
  .md .mdh:first-child { margin-top: 0; }
  .md > :first-child { margin-top: 0; }
  .md blockquote {
    margin: 0 0 var(--sp-2); padding: 1px 0 1px var(--sp-3);
    border-left: 2px solid var(--line); color: var(--muted);
  }
  .md code {
    padding: 1px 5px; border-radius: var(--r-sm); background: var(--sunken);
    font-family: var(--mono); font-size: var(--fs-2);
  }
  .md pre {
    margin: 0 0 var(--sp-2); padding: var(--sp-3) var(--sp-4); border-radius: var(--r);
    background: var(--sunken); overflow: auto; white-space: pre;
  }
  .md pre code { padding: 0; background: none; }
  .md table { border-collapse: collapse; margin: 0 0 var(--sp-2); font-size: var(--fs-2); }
  .md th, .md td {
    padding: 3px 10px; border: 1px solid var(--line-soft); text-align: left; vertical-align: top;
  }
  .md th { background: var(--sunken); font-weight: 600; }
  .md del { color: var(--muted); }
  .md hr { margin: var(--sp-3) 0; border: 0; border-top: 1px solid var(--line-soft); }
  /* 链接只留文字（renderer.link 把 a 拆了），但万一有残留也别变蓝 —— 界面里没有离站这条路。 */
  .md a { color: inherit; }
  /* GFM 任务清单：勾选框跟正文一行，别把行距撑开。 */
  .md li.task-list-item { list-style: none; margin-left: -18px; }
  .md input[type="checkbox"] { margin: 0 6px 0 0; vertical-align: -1px; }
  /* 2026-11-24：正文里的**本机文件路径**能点了 —— 点路径用默认程序打开，紧跟的「位置」在资源管理器里选中。
     只认本机路径，网址仍旧不认（界面没有「点一下就离开本页」那条路）。样式照行内代码那一档，
     底加一条虚线：看得出这段字跟旁边的不一样。字号只走 token，别再单写一套。 */
  .md .fp {
    display: inline; margin: 0; padding: 1px 5px; border: 0; border-bottom: 1px dashed var(--line);
    border-radius: var(--r-sm); background: var(--sunken); color: inherit; cursor: pointer;
    font-family: var(--mono); font-size: var(--fs-2); text-align: left; word-break: break-all;
  }
  .md .fp:hover { border-bottom-color: var(--accent); color: var(--accent); }
  .md .fp:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* 「位置」要像个**按钮**，不能像句子里的字：路径后面常紧跟「里」「中」这类词，
     不加个框就成了「…xlsx 位置 里」这种读不通的句子。 */
  .md .fp-loc {
    margin: 0 4px; padding: 0 6px; border: 1px solid var(--line); border-radius: var(--r-sm);
    background: var(--panel); color: var(--muted); cursor: pointer; font-family: inherit;
    font-size: var(--fs-2); line-height: var(--lh); white-space: nowrap;
  }
  .md .fp-loc:hover { color: var(--accent); border-color: var(--accent); }
  .md .fp-loc:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* 2.12.0：deck.json / .pptx 后面那颗「改PPT」—— 一键把 PPT 页选区开在这个项目上，
     人不用先开面板再挑目录。跟「位置」同一档，只是它是这一行要人做的事，所以用强调色。 */
  .md .fp-ppt {
    margin: 0 4px; padding: 0 6px; border: 1px solid var(--accent); border-radius: var(--r-sm);
    background: transparent; color: var(--accent); cursor: pointer; font-family: inherit;
    font-size: var(--fs-2); line-height: var(--lh); white-space: nowrap;
  }
  .md .fp-ppt:hover { background: var(--accent); color: var(--on-accent); }
  .md .fp-ppt:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* 路径本身写在行内代码里时别再套一层底色（两档底叠在一起像块补丁）。 */
  .md code .fp { padding: 0; background: none; border-bottom-color: currentColor; }
  /* 工具回执的底就是 --sunken，那里的路径按钮得换一档底，不然框看不见。 */
  .tool .md .fp { background: var(--bg); }
  .tool .md .fp-loc { background: var(--panel); }
  .bubble.streaming::after {
    content: '▍'; color: var(--muted); margin-left: 1px;
    animation: caret 1s steps(2, start) infinite;
  }
  @keyframes caret { 50% { opacity: 0; } }
  /* 0.85.5：一轮任务**现在处于哪一档**，就写在对话区最后一行上（用户 2026-11-20 两句：
     「思考的时候这边加个思考中...」「见行可以也加一下这个状态，思考中，需要用户确认，完成等等」）。
     顶栏那条进度条在页面最上面，眼睛盯着对话区时看不见它；这一行跟着内容走，滚到哪儿都在最后。 */
  .bubble.status {
    flex: 0 1 auto; align-self: flex-start; color: var(--muted);
    /* 不跟着助手气泡占满整行：一句「在等」写成一大条空盒子，反倒像一条说完的答复 */
    display: flex; align-items: center;
  }
  /* 整行慢慢亮一下暗一下：停着不动的字看起来像卡住（秒数自己会走，这里只是「还活着」的暗示） */
  .bubble.k-think .think-text, .bubble.k-act .think-text { animation: thinkpulse 1.5s ease-in-out infinite; }
  @keyframes thinkpulse { 0%, 100% { opacity: .5; } 50% { opacity: 1; } }
  /* 这一行前面也挂同一个状态图标（左栏那颗点 / 环 / 铃 / 勾 / 方块 / 叹号三角同款）：
     图标认形状、文字说细节，两处说法一致，看见一次就记住了。 */
  .bubble.status .st-ic {
    flex: 0 0 auto; width: 12px; height: 12px; margin-right: 6px;
    display: inline-flex; align-items: center; justify-content: center; color: var(--faint);
  }
  .bubble.status .st-ic svg { width: 12px; height: 12px; display: block; }
  .bubble.k-think .st-ic, .bubble.k-act .st-ic { color: var(--accent); }
  .bubble.k-think .st-ic svg { animation: sessspin 1.1s linear infinite; }
  .bubble.k-att .st-ic { color: var(--att-badge); }
  .bubble.k-ok .st-ic { color: var(--ok); }
  .bubble.k-bad .st-ic, .bubble.k-stop .st-ic, .bubble.k-err .st-ic { color: var(--bad); }
  /* 等你确认 / 等你接手：跟审批卡同一个琥珀色，一眼认出「球在你这边」 */
  /* 带上 .msg.assistant 才压得住上面那条 .msg.assistant .bubble { background: var(--panel) }（0.3.0 的教训） */
  .msg.assistant .bubble.k-att { color: var(--att-ink); background: var(--att-bg); border-color: var(--att-line); }
  .msg.assistant .bubble.k-ok { color: var(--ok); background: var(--ok-soft); border-color: var(--ok-soft); }
  .msg.assistant .bubble.k-bad, .msg.assistant .bubble.k-err { color: var(--bad); background: var(--bad-soft); border-color: var(--bad-line); }
  /* 气泡第一次出现时淡进来 —— 一下子铺满一屏字，看着像「蹦」出来的 */
  .bubble.softin { animation: bubblein var(--dur-3) ease-out both; }
  @keyframes bubblein { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: none; } }

  .tool {
    max-width: 860px; margin: 0 auto var(--sp-3); background: var(--panel);
    border: 1px solid var(--line); border-radius: var(--r-lg); overflow: hidden;
  }
  .tool summary {
    padding: 8px 12px; cursor: pointer; font-size: var(--fs-3); display: flex;
    align-items: center; gap: 8px; list-style: none; user-select: none;
  }
  .tool summary::-webkit-details-marker { display: none; }
  .tool summary .caret { color: var(--muted); font-size: var(--fs-1); }
  .tool .tname { font-weight: 600; font-family: var(--mono); }
  /* 0.93.1：摘要行除了工具名，再说一句人话（和小窗动作行同一份标签表）—— 收起时也看得出在干什么。 */
  .tool .tbrief { font-size: var(--fs-2); color: var(--muted); }
  .tool .tstate { font-size: var(--fs-2); }
  .tool .tstate.ok { color: var(--ok); }
  .tool .tstate.bad { color: var(--bad); }
  .tool .tstate.run { color: var(--warn); }
  .tool pre {
    margin: 0; padding: 10px 14px; border-top: 1px solid var(--line);
    background: var(--sunken); max-height: 320px; overflow: auto;
    font: var(--fs-2)/var(--lh-code) var(--mono); white-space: pre-wrap; word-break: break-word;
  }
  .tool pre .a { color: var(--muted); }
  .tool pre .r { color: var(--text); }
  /* 0.93.1：回执一律按 Markdown 摆（.md，排版与气泡同一套），这里只管「贴在卡片里」的外观。
     真 JSON 与围栏代码块仍走 pre —— 空格和反斜杠原样，不被 Markdown 规则搅乱。 */
  .tool .md {
    margin: 0; padding: 10px 14px; border-top: 1px solid var(--line);
    background: var(--sunken); max-height: 320px; overflow: auto;
    font-size: var(--fs-3);
  }
  .gbody .tool .md { background: var(--panel); }
  /* 回执底色本身就是 sunken / panel，行内代码再铺 sunken 就看不见了 —— 换 bg 那一档。 */
  .tool .md code { background: var(--bg); }
  .tool .md pre { background: var(--bg); max-height: none; font: var(--fs-2)/var(--lh-code) var(--mono); }
  .tool .md th { background: var(--bg); }
  /* 每条回执底下都挂着「原文」：渲染坏了 / 想看空格和反斜杠，点开就是原样 —— 证据不靠渲染对不对。 */
  .tool .md details.raw {
    margin-top: var(--sp-2); padding-top: var(--sp-2); border-top: 1px dashed var(--line-soft);
  }
  .tool .md details.raw summary { font-size: var(--fs-2); color: var(--muted); cursor: pointer; }
  .tool .md details.raw pre { margin: var(--sp-2) 0 0; background: var(--bg); }
  /* 摘要模式（0.29.0 · F）：默认只给「哪一步、在干什么、成没成」，一次动作一行；
     审计要的全文/参数/截图都还在展开里，**一件都没删**（别为了清爽把证据藏掉）。 */
  #progressBar {
    flex: none;
    max-width: 860px; margin: var(--sp-3) auto 0; padding: var(--sp-2) var(--sp-4); display: flex; gap: var(--sp-3); align-items: center;
    background: var(--sunken); border: 1px solid var(--line-soft); border-radius: var(--r-pill);
    font-size: var(--fs-3); color: var(--muted);
  }
  #progressBar .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #progressBar.att { border-color: var(--att-line); background: var(--att-bg); color: var(--att-ink); }
  #progressBar.bad { border-color: var(--bad-line); background: var(--bad-soft); color: var(--bad); }
  .tool.mini summary .targs { display: none; }
  .tool.mini summary .tname::after { content: none; }
  /* 执行步骤折成一块（0.54.0）：默认只露一行「执行步骤 · N 步 · 状态」，点开是每一步的一行，
     再点那一步才是参数 / 回执 / 截图 —— 三级折叠，证据一件没删。 */
  .stepgroup { background: var(--panel); border: 1px solid var(--line); border-radius: var(--r-lg); overflow: hidden; }
  .stepgroup > summary {
    padding: 8px 12px; cursor: pointer; font-size: var(--fs-3); display: flex;
    align-items: center; gap: 8px; list-style: none; user-select: none;
  }
  .stepgroup > summary::-webkit-details-marker { display: none; }
  .stepgroup > summary .caret { color: var(--muted); font-size: var(--fs-1); transition: transform var(--dur-1); }
  .stepgroup[open] > summary .caret { transform: rotate(90deg); }
  .stepgroup > summary .gname { font-weight: 600; }
  .stepgroup > summary .gmeta { font-size: var(--fs-2); color: var(--muted); }
  .stepgroup > summary .gshots { margin-left: auto; font-size: var(--fs-2); color: var(--muted); }
  .stepgroup[open] > summary { border-bottom: 1px solid var(--line-soft); }
  /* 历史回放的一轮收尾行（0.98.0）：与跑完时 #progressBar 上那句同一份文案
     「完成 · 13 步 · 12 次动作 · 用时 35 秒」，静态灰字 —— 切回会话也看得出这轮干了多少、多久。 */
  .msg.slot > .tline { flex: 1; min-width: 0; font-size: var(--fs-2); color: var(--muted); }
  .msg.slot > .tline.bad { color: var(--bad); }
  .gbody { background: var(--sunken); }
  /* 块里的每一步不再各带一张卡：整块只有外框，步与步之间一条细线（规范 §列表与明细） */
  .gbody .tool { max-width: none; margin: 0; background: transparent; border: 0; border-radius: 0; }
  .gbody .tool + .tool { border-top: 1px solid var(--line-soft); }
  .gbody .tool pre { background: var(--panel); }
  .gbody .ev { max-width: none; margin: 0; padding: 8px 12px; border-top: 1px solid var(--line-soft); }
  /* 证据缩略挂在卡片**外面**（摘要模式卡片是收着的，证据必须一眼看见） */
  .ev { max-width: 860px; margin: -4px auto 10px; padding-left: calc(30px + var(--sp-3)); display: flex; flex-wrap: wrap; gap: 8px; }
  .ev img {
    max-height: 120px; max-width: 100%; border: 1px solid var(--line); border-radius: var(--r-sm);
    background: var(--sunken); cursor: zoom-in;
  }
  /* 截图取不到（被清理 / 目录搬过）时占位的几颗字，替掉破图标 + alt 文字 */
  .ev .evmiss { align-self: center; font-size: var(--fs-2); color: var(--muted); }
  .btn.tiny { padding: 3px 10px; font-size: var(--fs-2); border-radius: var(--r-pill); }
  /* 问人链路（0.24.0）：确认卡。视觉上要比普通工具卡更"拦人"一点，但不刺眼 —— 它是常规流程，不是报警。 */
  .approval {
    max-width: 860px; margin: 0 auto 10px; background: var(--att-bg);
    border: 1px solid var(--att-line); border-left: 4px solid var(--att-bar); border-radius: var(--r-lg); overflow: hidden;
  }
  .approval .ahead { padding: 9px 12px 4px; font-size: var(--fs-3); font-weight: 600; color: var(--att-ink); }
  .approval .abang {
    display: inline-block; margin-right: 8px; padding: 1px 7px; border-radius: var(--r-sm);
    background: var(--att-badge); color: var(--att-badge-ink); font-size: var(--fs-1); font-weight: 700;
  }
  .approval .areason { padding: 0 12px 4px; font-size: var(--fs-3); color: var(--att-ink-2); }
  .approval pre {
    margin: 6px 0 0; padding: 10px 14px; border-top: 1px solid var(--att-line);
    background: var(--att-bg-2); max-height: 260px; overflow: auto;
    font: var(--fs-2)/var(--lh-code) var(--mono); white-space: pre-wrap; word-break: break-word;
  }
  .approval .abtns { padding: 10px 12px; display: flex; gap: 8px; align-items: center; }
  .approval .adone { font-size: var(--fs-3); color: var(--muted); }
  /* 1.1.40：问 / 计划卡回复完自动收成一行（用户 2026-11-26：「这个计划和 ask 的窗口在我回复完以后可以自动折叠么？」）——
     整张卡只剩这一行「已回答 · 点开看」，卡头与正文（问题 / 选项 / 计划步骤）都收起来，点这一行再展开。证据一件不删。
     1.1.41（2026-11-26）：这行**放在卡头上面第一行**，不是放末尾 —— 和「执行步骤 / 排队消息 / 清单」那些折叠一样
     「点开往下长、收起往上收」（用户原话「可以和其他的一致，都是往下展开往上折叠么？」）。
     放在末尾时，展开的内容只能往上长、卡片往上顶，看起来和别处反着来。 */
  .approval.folded { border-left-width: 2px; }
  .approval .foldbar {
    display: block; width: 100%; padding: 7px 12px 9px; text-align: left;
    background: none; border: 0; border-bottom: 1px solid var(--att-line);
    font-size: var(--fs-2); color: var(--muted); cursor: pointer;
  }
  /* 收起来只剩这一行时，它是卡片的上下边，不再多一条分隔线 */
  .approval.folded .foldbar { border-bottom: 0; }
  .approval .foldbar:hover { color: var(--att-ink); }
  /* 凭据防线（0.29.0）：密码框 / 验证码框交给人的那张卡。
     和确认卡同一套骨架，但用蓝条 + 蓝牌 —— 「不是让你批准，是让你自己去做」，
     两件事在视觉上要先分得开（人扫一眼就该知道要不要动键盘）。 */
  .handover {
    max-width: 860px; margin: 0 auto 10px; background: var(--att-bg);
    border: 1px solid var(--att-line); border-left: 4px solid var(--accent); border-radius: var(--r-lg); overflow: hidden;
  }
  .handover .ahead { padding: 9px 12px 4px; font-size: var(--fs-3); font-weight: 600; color: var(--att-ink); }
  .handover .abang {
    display: inline-block; margin-right: 8px; padding: 1px 7px; border-radius: var(--r-sm);
    background: var(--accent); color: var(--on-accent); font-size: var(--fs-1); font-weight: 700;
  }
  .handover .areason { padding: 0 12px 4px; font-size: var(--fs-3); color: var(--att-ink-2); }
  .handover .hwhere {
    padding: 2px 14px 8px; font: var(--fs-2)/var(--lh-code) var(--mono); color: var(--att-ink-2);
    white-space: pre-wrap; word-break: break-word;
  }
  .handover .hhow { padding: 0 12px 8px; font-size: var(--fs-3); color: var(--text-2); }
  .handover .abtns { padding: 10px 12px; display: flex; gap: 8px; align-items: center; }
  .handover .adone { font-size: var(--fs-3); color: var(--muted); }
  /* 问清 / 计划卡（2026-11-25 · P1/P2）：沿用确认卡骨架（同一套 --att-*），
     但卡面写的是「等你定 / 等你看计划」—— 它们不是「批不批」，是「先对一遍」。
     问题卡的选项做成胶囊（点一下即选，再点取消），计划卡把验收和步骤摊开，别藏进折叠。 */
  .approval.ask .aq { padding: 6px 12px 2px; border-top: 1px solid var(--att-line); }
  .approval.ask .aq .qt { font-size: var(--fs-3); font-weight: 600; color: var(--att-ink); }
  .approval.ask .qo { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
  .approval.ask .qopt {
    padding: 3px 10px; border-radius: var(--r-pill); border: 1px solid var(--att-line);
    background: var(--att-bg-2); color: var(--att-ink); font-size: var(--fs-2); cursor: pointer;
  }
  .approval.ask .qopt[aria-pressed="true"] {
    border-color: var(--att-bar); background: var(--att-badge); color: var(--att-badge-ink); font-weight: 600;
  }
  .approval.ask .qi {
    width: 100%; height: 30px; padding: 0 8px; margin-bottom: 6px;
    font-size: var(--fs-3); color: var(--text);
    background: var(--panel); border: 1px solid var(--att-line); border-radius: var(--r);
  }
  .approval.plan .pg { padding: 2px 12px 4px; font-size: var(--fs-3); color: var(--text-2); }
  .approval.plan .pg b,
  .approval.plan .pacc b { color: var(--att-ink); font-weight: 600; }
  .approval.plan .pacc { padding: 2px 12px 4px; font-size: var(--fs-3); color: var(--text-2); }
  .approval.plan ol.psteps { margin: 2px 0 6px; padding: 0 12px 0 30px; font-size: var(--fs-3); color: var(--text-2); }
  .approval.plan ol.psteps li { margin-bottom: 4px; }
  .approval .pcase { padding: 0 12px 4px; font-size: var(--fs-2); color: var(--att-ink-2); }

  /* 输入区（v1.5 · 0.48.0 照 DSH 的摆法收成一张卡）：
     以前是「输入框占一行 + 按钮和提示占下一行」，两行各撑 46px，四周再各叠一层 padding，
     一个空输入区吃掉 128px。现在框和按钮同在一张卡里 —— 卡里两行（输入 / 提示 + 按钮），
     高度 102px，边框只有一层，焦点光晕给整张卡。 */
  /* 0.85.7：输入卡自己当基准 —— 右下角那颗「回到底部」挂在它的上沿外面（见下面 .jump-bottom）。 */
  #composer { position: relative; padding: var(--sp-4) var(--sp-5); background: var(--panel); border-top: 1px solid var(--line); }
  /* 回到底部（0.85.7）：用户 2026-11-20 贴 DSH 的截图说「类似这个」—— 34px 圆钮、下箭头，落在消息区
     右下角、输入卡正上方，**只在人不在最底时才出来**（出不出由 syncJumpBtn 管，不靠 CSS 藏：
     藏在 CSS 里脚本就不知道它该不该出现）。规范 §阴影：按钮不加影，靠 1px 线站住；圆角只有 --r-pill。
     右边对齐 860 的对话列（跟输入卡同一条边），窄窗口退到输入卡的内边距。 */
  .jump-bottom {
    position: absolute; right: max(var(--sp-5), calc((100% - 860px) / 2));
    bottom: calc(100% + var(--sp-3)); z-index: var(--z-raise);
    display: inline-flex; align-items: center; justify-content: center;
    width: 34px; height: 34px; padding: 0;
    border: 1px solid var(--line); border-radius: var(--r-pill);
    background: var(--panel); color: var(--muted); cursor: pointer;
  }
  .jump-bottom:hover { color: var(--text); border-color: var(--line-strong); }
  .jump-bottom svg {
    width: 18px; height: 18px; fill: none; stroke: currentColor;
    stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
  }
  .jump-bottom[hidden] { display: none; }
  #composer .cbox {
    position: relative;
    max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4); background: var(--panel);
    border: 1px solid var(--line); border-radius: var(--r-lg);
  }
  #composer .cbox:focus-within { border-color: var(--accent); box-shadow: var(--focus); }
  #input {
    margin: 0; padding: 0; border: none; outline: none; background: transparent; resize: none;
    min-height: 22px; max-height: 180px; font: inherit; color: inherit;
  }
  #input:focus { border: none; box-shadow: none; }
  /* 技能输入（0.75.0）：输入框打斜杠弹出本机能点名的技能 —— 菜单贴着输入卡上沿翻，一行 = 名字 + 一句说明。
     0.87.1 起只列技能（SKILL.md），场景不再混进来（知识包一装 70+ 条，菜单被淹）。
     手势在上层只认小写 kebab、前后是空白（src\scenes.mjs 的 SLASH_RE），菜单不高亮、也不改写用户打的大写。 */
  .slash-menu {
    position: absolute; left: 0; right: 0; bottom: calc(100% + 6px);
    max-height: min(320px, 46vh); overflow: auto; padding: var(--sp-2);
    background: var(--panel); border: 1px solid var(--line); border-radius: var(--r-lg);
    box-shadow: var(--shadow-menu); z-index: var(--z-pop);
  }
  .slash-menu[hidden] { display: none; }
  .slash-title { padding: 2px var(--sp-2) var(--sp-2); color: var(--faint); font-size: var(--fs-1); }
  .slash-item { display: flex; align-items: baseline; gap: var(--sp-2); padding: 5px var(--sp-2); border-radius: var(--r); cursor: pointer; }
  .slash-item.sel { background: var(--accent-soft); }
  .slash-item .si-name { flex: none; font-family: var(--mono); font-weight: 600; }
  .slash-item .si-desc { min-width: 0; flex: 1; color: var(--text-2); font-size: var(--fs-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .slash-item .si-own { flex: none; color: var(--accent-deep); font-size: var(--fs-1); }
  .slash-empty { padding: var(--sp-2); color: var(--muted); font-size: var(--fs-2); }
  /* @ 引用当前页（2026-12-07 · P1）：跟技能菜单同一套外形，一行一项 —— 中文名不用等宽，
     灰态（浏览器没开 / 没带调试端口）只把字压灰、原因写在副标题里，点一下会重取一次。 */
  .mention-item .si-name { font-family: var(--font); }
  .mention-item.off .si-name { color: var(--muted); }
  .mention-item.off .si-desc { color: var(--faint); }

  /* PPT 页选区 + 动画时间轴（2026-12-07 · P2）。只读：不拖、不改、不回写 deck.json。
     排版照批注窗：左栏页缩略图 / 中间大图与元素框 / 右栏可引用段，时间轴压在大图下面。 */
  #pptMask.hidden { display: none; }
  /* 比 .erp-panel 晚定义才不会赢：这里用 id 把面板尺寸单钉一遍（1180 宽才放得下时间轴） */
  /* 2.9.9：用户原话「这个界面能小一点么？把文本输入框给挡掉了」—— 面板改成顶部对齐 + 算进输入框的高度，
     底边永远在输入区之上（210px = 输入卡 + 底部留白），并且整窗从 780 缩到 620。 */
  /* 2.12.0：用户原话「现在有待发送清单了，就不用看文本框输入的内容了，页面可以变成之前那么大了」
     —— 2.9.9 把面板缩到 620×1080 是为了让出聊天输入框；现在意见都攒在清单里、发一次就完，
     尺寸退回 2.9.9 之前：1180×780（92vh 兜住小窗口，不溢出屏幕）。 */
  #pptMask { align-items: flex-start; padding-top: 20px; }
  #pptMask .ppt-panel { width: min(1180px, 96vw); height: min(780px, 92vh); }
  .ppt-bar {
    display: flex; align-items: center; gap: var(--sp-3);
    padding: var(--sp-3) 18px; border-bottom: 1px solid var(--line);
  }
  /* 地址框只是「选中的那个目录」的显示位，不给人手打：点它或点「选择目录」都由服务端弹
     Windows 原生选择框（用户 2026-12-08：「文件地址框做成类似截图3这种选择式的」）。
     这一行的三样东西一律 34px 高、垂直居中 —— 规范 §落位第 5 条「同一行里输入框和按钮等高，
     底边对齐」，第 4 条「相邻控件间距 8px」。 */
  .ppt-bar .ppt-path {
    display: flex; align-items: center; flex: 1; min-width: 0; height: 34px;
    padding: 0 var(--sp-3); border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); color: var(--text-2); font-size: var(--fs-2); text-align: left;
    cursor: pointer;
  }
  .ppt-bar .ppt-path:hover { border-color: var(--accent); color: var(--text); }
  .ppt-bar .ppt-path:focus-visible { outline: none; box-shadow: var(--focus); }
  .ppt-bar .ppt-path:disabled { cursor: default; opacity: .5; }
  .ppt-bar .ppt-path:disabled:hover { border-color: var(--line); color: var(--text-2); }
  .ppt-bar .ppt-path .nm {
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-family: var(--mono);
  }
  .ppt-bar .ppt-path.bare .nm { font-family: var(--font); color: var(--faint); }
  /* 按钮：34px 行内对齐不靠 padding 撑（.btn 的 9px 上下 padding 配 height 会撑出内容盒、字往下掉），
     改成固定高 + flex 居中，字就落在正中间。 */
  .ppt-bar .btn {
    flex: none; height: 34px; padding: 0 14px; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .ppt-body { flex: 1; min-height: 0; display: flex; }
  .ppt-pages {
    flex: none; width: 186px; overflow: auto; padding: var(--sp-3);
    border-right: 1px solid var(--line); background: var(--sunken);
    display: flex; flex-direction: column; gap: var(--sp-2);
  }
  .ppt-thumb {
    position: relative; display: block; width: 100%; padding: 0; border: 1px solid var(--line);
    border-radius: var(--r); background: var(--panel); cursor: pointer; overflow: hidden;
  }
  .ppt-thumb img { display: block; width: 100%; height: auto; }
  .ppt-thumb .no {
    position: absolute; top: 3px; left: 3px; padding: 0 5px; border: 1px solid var(--line);
    border-radius: var(--r-sm); background: var(--panel); color: var(--muted);
    font-family: var(--mono); font-size: var(--fs-1); line-height: 1; padding: 2px 5px;
  }
  .ppt-thumb .miss { display: block; padding: 20px 6px; color: var(--faint); font-size: var(--fs-1); text-align: center; line-height: var(--lh); }
  .ppt-thumb:hover { border-color: var(--line-strong); }
  .ppt-thumb.sel { border-color: var(--accent); }
  .ppt-thumb:focus-visible { outline: none; box-shadow: var(--focus); }
  .ppt-main { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
  .ppt-detail { flex: 1; min-height: 0; overflow: auto; padding: var(--sp-3) 18px; }
  .ppt-cols { display: flex; gap: var(--sp-4); align-items: flex-start; }
  .ppt-stage { position: relative; flex: 1; min-width: 0; line-height: 1; text-align: center; }
  .ppt-frame { position: relative; display: inline-block; max-width: 100%; }
  /* 2.10.0：图上可以直接拖一个框（光标给个十字）；浏览器自带的「拖走这张图」要按掉，否则拖到一半变成拖图。 */
  /* 2.12.0：面板放大后大图不该还卡在 264 高（用户「页面可以变成之前那么大了」= 幻灯片要看得清）：
     max-height 跟着面板长，面板 780 时大图约 646×363。 */
  .ppt-frame img { display: block; max-width: 100%; max-height: min(420px, 44vh); width: auto; height: auto; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel); -webkit-user-drag: none; user-select: none; cursor: crosshair; }
  .ppt-stage .empty {
    display: flex; align-items: center; justify-content: center; min-height: 180px;
    border: 1px dashed var(--line-strong); border-radius: var(--r-sm); color: var(--faint);
    font-size: var(--fs-2); line-height: var(--lh); text-align: center; padding: var(--sp-4);
  }
  .ppt-hit {
    position: absolute; border: 1px solid transparent; border-radius: var(--r-sm);
    cursor: pointer;
  }
  .ppt-hit:hover, .ppt-hit.sel { border-color: var(--accent); background: var(--accent-soft); opacity: .55; }
  .ppt-hit b {
    position: absolute; top: -7px; left: -7px; min-width: 14px; padding: 0 3px;
    border: 1px solid var(--accent); border-radius: var(--r-sm); background: var(--panel);
    color: var(--accent-deep); font-family: var(--mono); font-size: var(--fs-1); line-height: 1; padding: 1px 3px;
    text-align: center; font-weight: 400;
  }
  /* 2.11.0：preview.ps1 现在也报「没有文字的对象」（图表 / 图片 / 表格 / 形状组），所以它们能直接点。
     虚线就是可点范围 —— 不给虚线的话，图上这些块看起来跟背景一样，人不知道能点。 */
  .ppt-hit.obj { border: 1px dashed var(--line-strong); opacity: .5; }
  .ppt-hit.obj:hover, .ppt-hit.obj.sel { border-style: solid; opacity: .55; }
  /* 2.10.0：图表/图片/形状在旧版 layout.json 里没有文字框，面板上一个点都没有 —— 用户原话「这个只能选文字么？
     不能选图表？…或者可以框选后自动变成截图，配合文字发过去」。所以预览图上还能直接拖框：松手就裁成 PNG
     存成附件，跟那句意见一起发。拖的时候把文字块让开（pointer-events: none），松手不会顺带打开编辑行。 */
  .ppt-frame.picking { cursor: crosshair; }
  .ppt-frame.picking .ppt-hit { pointer-events: none; }
  .ppt-marquee {
    position: absolute; border: 1.5px dashed var(--accent); background: var(--accent-soft);
    border-radius: var(--r-sm); opacity: .4; pointer-events: none;
  }
  .ppt-marquee.on { border-style: solid; opacity: .28; }
  .ppt-side { flex: none; width: 296px; display: flex; flex-direction: column; min-height: 0; gap: var(--sp-2); }
  /* 2.9.6：与下面「动画时间轴」同层级 → 同字号 fs-4（原来 13 对 14，同一窗里两种标题字号）。 */
  .ppt-side-head { display: flex; align-items: center; gap: var(--sp-2); color: var(--text); font-size: var(--fs-4); font-weight: 600; }
  /* 2.9.6：整页问题没地方写 —— 给一颗 mini「整页」，与段行同高 24px（规范：行里只放 mini，不放大按钮）。 */
  .ppt-side-head .pagelet { margin-left: auto; height: 24px; padding: 0 var(--sp-2); font-size: var(--fs-1); font-weight: 400;
    font-family: inherit; border: 1px solid var(--line); border-radius: var(--r-sm); background: transparent; color: var(--muted); }
  .ppt-side-head .pagelet:hover { background: var(--sunken); color: var(--text); }
  .ppt-side-head .pagelet.on { border-color: var(--accent); color: var(--accent-deep); background: var(--accent-soft); }
  .ppt-side-head .n { color: var(--faint); font-family: var(--mono); font-size: var(--fs-1); font-weight: 400; }
  .ppt-chips { display: flex; flex-direction: column; gap: var(--sp-2); max-height: min(380px, 42vh); overflow: auto; }
  .ppt-chip {
    display: flex; align-items: flex-start; gap: var(--sp-2); width: 100%; min-height: 24px;
    padding: 4px var(--sp-2); border: 1px solid var(--line); border-radius: var(--r-sm);
    background: var(--panel); color: var(--text-2); font-size: var(--fs-2); line-height: var(--lh);
    text-align: left; cursor: pointer;
  }
  .ppt-chip:hover { border-color: var(--accent); color: var(--text); }
  .ppt-chip:focus-visible { outline: none; box-shadow: var(--focus); }
  .ppt-chip .no { flex: none; color: var(--faint); font-family: var(--mono); font-size: var(--fs-1); line-height: var(--lh); }
  .ppt-chip .lbl { flex: none; color: var(--muted); font-size: var(--fs-1); line-height: var(--lh); }
  .ppt-chip .tx { flex: 1; min-width: 0; word-break: break-word; }
  .ppt-empty { padding: var(--sp-3) var(--sp-2); color: var(--faint); font-size: var(--fs-2); line-height: var(--lh); }
  /* 空态要占住「将要出现那块」并居中（规范 §空态「垂直居中」；2026-12-08 用户截图指出顶在上沿）：
     左栏没页时列里居中，中间没选页时占住大图那块高度再居中。 */
  .ppt-pages:has(> .ppt-empty) { justify-content: center; align-items: center; text-align: center; }
  .ppt-stage:has(> .ppt-empty) {
    display: flex; align-items: center; justify-content: center;
    min-height: 300px; line-height: var(--lh); text-align: center;
  }
  .ppt-anim { margin-top: var(--sp-4); border-top: 1px solid var(--line); padding-top: var(--sp-3); }
  .ppt-anim-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--sp-3); }
  .ppt-anim-head h3 { margin: 0; color: var(--text); font-size: var(--fs-4); font-weight: 600; }
  .ppt-consist { color: var(--muted); font-size: var(--fs-2); font-family: var(--mono); }
  .ppt-consist.warn { color: var(--warn); }
  .ppt-anim-note { margin-top: var(--sp-1); color: var(--faint); font-size: var(--fs-2); line-height: var(--lh); }
  .ppt-track-head { display: flex; align-items: baseline; gap: var(--sp-2); margin-top: var(--sp-2); }
  .ppt-track-head .tn { flex: none; width: 46px; color: var(--text); font-size: var(--fs-2); font-weight: 600; }
  .ppt-track-head .val { color: var(--muted); font-family: var(--mono); font-size: var(--fs-1); line-height: var(--lh); }
  .ppt-track { margin-top: var(--sp-1); }
  .ppt-lane {
    position: relative; height: 38px; border: 1px solid var(--line-soft);
    border-radius: var(--r-sm); background: var(--sunken); overflow: hidden;
  }
  .ppt-blk {
    position: absolute; top: 6px; height: 26px; border: 1px solid var(--accent); border-radius: var(--r-sm);
    background: var(--accent-soft); color: var(--accent-deep); font-size: var(--fs-1); line-height: 1;
    text-align: center; overflow: hidden; white-space: nowrap;
  }
  .ppt-blk.exit { border-color: var(--line-strong); background: var(--panel); color: var(--text-2); }
  .ppt-axis { display: flex; justify-content: space-between; color: var(--faint); font-family: var(--mono); font-size: var(--fs-1); }
  .ppt-warn { margin-top: var(--sp-3); padding: var(--sp-2) var(--sp-3); border: 1px solid var(--warn); border-radius: var(--r-sm); color: var(--warn); font-size: var(--fs-2); line-height: var(--lh); }
  .ppt-tip { padding: var(--sp-2) 18px 0; color: var(--muted); font-size: var(--fs-2); }
  .ppt-tip.bad { color: var(--bad); }
  /* 2.9.5：只读面板上的「改成什么」一行 —— 用户原话「又不能直接说明按照哪里修改哪里」：
     点一行文字，定位由面板写死在这颗灰标签里，人只写新文字，回车把整句塞进输入框。 */
  .ppt-edit { display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-3) 18px var(--sp-1); }
  .ppt-edit[hidden] { display: none; }
  .ppt-edit .where {
    flex: none; display: inline-flex; align-items: center; height: 34px; max-width: 42%;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    padding: 0 var(--sp-2); border-radius: var(--r-sm); background: var(--accent-soft); color: var(--accent-deep);
    font-size: var(--fs-1); line-height: 1;
  }
  .ppt-edit .in {
    flex: 1; min-width: 0; height: 34px; padding: 0 var(--sp-3); font-size: var(--fs-3); font-family: inherit;
    border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel); color: var(--text);
  }
  .ppt-edit .in:focus { outline: none; border-color: var(--accent); box-shadow: var(--focus); }
  .ppt-edit .btn { height: 34px; padding: 0 var(--sp-4); font-size: var(--fs-3); }
  /* 2.12.0：编辑行多了两颗「次要动作」—— 取消（改到一半不想要）、不要这张图（截图取消）。
     一行里三颗按钮会挤，次要的压成 fs-2 中性按钮，主动作（加入 / 保存修改）仍走 primary。 */
  .ppt-edit .btn.quiet { padding: 0 var(--sp-3); font-size: var(--fs-2); color: var(--muted); }
  .ppt-edit .btn.quiet:hover { color: var(--text); border-color: var(--line-strong); }
  .ppt-edit .btn.quiet[hidden] { display: none; }
  /* 2.9.9：待发清单（用户「几个页面汇总发送」）—— 每条一行、可单删、超三条自己滚，不撑高面板。 */
  .ppt-batch { padding: 0 18px; }
  .ppt-batch[hidden] { display: none; }
  .ppt-batch .head { display: flex; align-items: center; gap: var(--sp-2);
    padding: 0 0 var(--sp-2); color: var(--muted); font-size: var(--fs-2); }
  .ppt-batch .head .n { color: var(--text); font-variant-numeric: tabular-nums; }
  .ppt-batch .head .link { margin-left: auto; padding: 0; border: 0; background: none;
    color: var(--muted); font-family: inherit; font-size: var(--fs-2); cursor: pointer; }
  .ppt-batch .head .link:hover { color: var(--text); }
  .ppt-batch .rows { display: flex; flex-direction: column; gap: var(--sp-1); max-height: 96px; overflow: auto; }
  .ppt-batch .row { display: flex; align-items: center; gap: var(--sp-2); min-width: 0;
    padding: var(--sp-1) var(--sp-2); border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--sunken); }
  /* 2.12.0：整行可点 = 拿回编辑行改这条（用户「待发送项可以修改或者删除么」）。正在改的那条给底色 +
     左边一条指示，不只靠颜色（规范 §选中）。 */
  .ppt-batch .row .main { display: flex; align-items: center; gap: var(--sp-2); flex: 1; min-width: 0;
    padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .ppt-batch .row .main:hover .t { color: var(--text); }
  .ppt-batch .row.on { background: var(--accent-soft); border-color: var(--accent); box-shadow: inset 2px 0 var(--accent); }
  .ppt-batch .row.on .t, .ppt-batch .row.on .where { color: var(--accent-deep); }
  .ppt-batch .row .where { flex: none; max-width: 34%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--accent-deep); font-size: var(--fs-1); }
  .ppt-batch .row .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-2); }
  .ppt-batch .row .shot { flex: none; width: 40px; height: 22px; object-fit: cover; object-position: center;
    border: 1px solid var(--line-strong); border-radius: var(--r-sm); background: var(--panel); }
  .ppt-batch .row .x { flex: none; width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--r-sm);
    background: none; color: var(--muted); font-size: var(--fs-3); line-height: 1; cursor: pointer; }
  .ppt-batch .row .x:hover { background: var(--line); color: var(--text); }
  /* 发出去之后的一句回执（用户「也不知道有没成功发过去」）：气泡是主证据，这行把它说清楚，2.2s 自己走。 */
  #pptToast { position: fixed; left: 50%; bottom: 152px; transform: translateX(-50%); z-index: var(--z-confirm);
    padding: var(--sp-2) var(--sp-4); border: 1px solid var(--line-strong); border-radius: var(--r-sm);
    background: var(--panel); color: var(--text); font-size: var(--fs-2); box-shadow: var(--shadow-menu); }
  #pptToast.hidden { display: none; }
  .ppt-foot {
    display: flex; align-items: center; gap: var(--sp-3);
    padding: var(--sp-2) 18px var(--sp-3); border-top: 1px solid var(--line);
  }
  /* 2.9.6：提示一句、超了省略号（规范 §提示：不换行、不撑高卡片）；按钮 flex:none —— 长提示把它挤成一字一列竖排过。 */
  .ppt-foot .hint { flex: 1; min-width: 0; color: var(--muted); font-size: var(--fs-2);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ppt-foot .btn { flex: none; white-space: nowrap; height: 34px; padding: 0 var(--sp-4); font-size: var(--fs-3); }
  #composer .crow { display: flex; align-items: center; gap: var(--sp-3); }
  /* 规范 §落位 第 5 条：同一行里控件等高（34px，钉在 height 上，不靠 padding 猜） */
  #composer .crow .btn { height: 34px; padding: 0 var(--sp-4); font-size: var(--fs-3); }
  /* 0.55.0：输入行三颗图标照 DSH 收干净 —— 线描 SVG、30×30、平时只有灰、悬停才出底。
     为什么不用 emoji：📎 🎤 在 Windows 上会掉到别家字体（客户截图里那颗「箭头」就是 🎤 掉出来的样子）。 */
  #composer .crow .ibtn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 30px; height: 30px; padding: 0; border: 0; border-radius: var(--r-pill);
    background: transparent; color: var(--muted);
  }
  #composer .crow .ibtn:hover { background: var(--sunken); color: var(--text); }
  #composer .crow .ibtn svg {
    width: 18px; height: 18px; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  #composer .crow .ibtn.send { background: var(--accent); color: var(--on-accent); }
  #composer .crow .ibtn.send:hover { background: var(--accent-deep); color: var(--on-accent); }
  #composer .crow .ibtn.send:disabled { opacity: .45; }
  /* 0.80.2：发送 / 停止照 DSH 收成两颗圆钮 —— 发送是蓝底白箭头（运行中也还是它，按下去排队），
     停止是红圈红方块。以前它们是文字（「发送」「插话」「停止」），运行中被 setRunning 写成
     「插话」时连图标一起抹掉，两个窗口两种样子。现在**只切 title / aria-label，不动里面的 SVG**。 */
  #composer .crow .ibtn.send,
  #composer .crow .ibtn.stop { width: 34px; height: 34px; border-radius: var(--r-pill); }
  #composer .crow .ibtn.stop {
    background: transparent; color: var(--bad);
    border: 1px solid var(--bad-line);
  }
  #composer .crow .ibtn.stop:hover { background: var(--bad-soft); border-color: var(--bad); color: var(--bad); }
  #composer .crow .ibtn.stop:disabled { opacity: .55; }
  #composer .crow .ibtn.send { position: relative; }
  /* 排队条数：运行中按了发送，消息排在本轮后面 —— 这颗小角标让人知道「有几条在等」 */
  .q-badge {
    position: absolute; top: -5px; right: -5px; min-width: 16px; height: 16px; padding: 0 4px;
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: var(--r-pill); background: var(--warn); color: var(--on-warn);
    font-size: var(--fs-1); line-height: 1; font-weight: 700; text-align: center;
    border: 1px solid var(--bg);
  }
  /* 排队卡（1.1.26，照 DSH）：排队的消息**不进对话**，收成输入卡上方**一张小卡** ——
     第一行「N 条排队消息」就是标题，点一下折叠、再点展开（第二张参考图就是折起来只剩标题的样子）；
     展开时每条一行：序号 + 摘要 + 改 / 删 / 插话。以前是当场画一只气泡 + 气泡下写「排队中」+「撤掉」：
     看着像已经发出去了，改一个字还得整条重打。
     和输入卡是**两张卡贴死的**：排队卡只有上圆角、下边沿压在输入卡上沿上（margin 用 -1px 让两条边框重合，
     中间只剩一道发丝线），输入卡这时把上圆角抹平（#composer.has-queue），两块看着像一个整体。 */
  .queue-card {
    max-width: 860px; margin: 0 auto -1px;
    background: var(--panel); border: 1px solid var(--line);
    border-radius: var(--r-lg) var(--r-lg) 0 0;
    overflow: hidden;
  }
  /* 排队卡在的时候，输入卡的上圆角让给排队卡（不然接缝两个角会露出来一块） */
  #composer.has-queue .cbox { border-top-left-radius: 0; border-top-right-radius: 0; }
  .queue-card[hidden] { display: none; }
  /* 小窗不画大窗这张卡（它在 #app 里，整块被藏掉了）；排队改在 #mini 里画一条窄的（见 .mini-queue）。
     以前这里只留了发送钮上一颗角标 —— 人 2026-11-26 报「小窗也不能和大窗一样有排队信息哪些功能」。 */
  .compact .queue-card { display: none; }
  .q-head {
    display: flex; align-items: center; gap: var(--sp-2); width: 100%;
    padding: var(--sp-2) var(--sp-3); border: 0; background: transparent;
    color: var(--muted); font: inherit; font-size: var(--fs-2); text-align: left; cursor: pointer;
  }
  .q-head:hover { color: var(--text-2); }
  .q-head svg {
    width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .q-head .q-count { flex: 1; min-width: 0; }
  .q-head .q-caret { transition: transform var(--dur-2); }
  .queue-card[data-open="false"] .q-caret { transform: rotate(-90deg); }
  .queue-card[data-open="false"] .q-rows { display: none; }
  .q-rows { max-height: 40vh; overflow-y: auto; } /* 排太多也别把输入框顶出屏幕 */
  .q-row {
    display: flex; align-items: center; gap: var(--sp-2); min-width: 0;
    padding: 5px var(--sp-3); border-top: 1px solid var(--line);
    color: var(--text-2); font-size: var(--fs-2);
  }
  .q-row:hover { background: var(--sunken); }
  .q-row .q-idx {
    flex: none; min-width: 18px; color: var(--faint); font-size: var(--fs-1);
    font-variant-numeric: tabular-nums;
  }
  .q-row .q-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .q-row .q-meta { flex: none; color: var(--faint); font-size: var(--fs-1); }
  .q-row .q-act {
    flex: none; display: inline-flex; align-items: center; padding: 2px; border: 0; border-radius: var(--r-sm);
    background: transparent; color: var(--muted); cursor: pointer;
  }
  .q-row .q-act:hover { color: var(--accent); background: var(--accent-soft); }
  .q-row .q-act svg {
    width: 15px; height: 15px; fill: none; stroke: currentColor;
    stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
  }
  /* 输入卡顶上一行提示（照 DSH 第一张图「Cmd/Ctrl+Enter 插话发送全部排队消息」）：只有排着队时才出来 */
  .queue-tip { color: var(--muted); font-size: var(--fs-1); }
  .queue-tip[hidden] { display: none; }
  .btn {
    padding: 9px 18px; border-radius: var(--r); border: 1px solid var(--line);
    background: var(--panel); color: var(--text); cursor: pointer; font: inherit; font-weight: 600;
    font-size: var(--fs-3);
  }
  .btn:hover { border-color: var(--accent); color: var(--accent); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .btn.primary:hover { background: var(--accent-deep); border-color: var(--accent-deep); color: var(--on-accent); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.danger { color: var(--bad); border-color: var(--bad-line); }
  /* 提示行同时兼状态行（「完成 · 4 步 · 3 次动作」也写这儿），长了一句省略 */
  #hint { flex: 1; min-width: 0; color: var(--faint); font-size: var(--fs-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* 附件（0.51.0）：文件先在输入框里排成一条一条，随消息一起发。
     三个入口（📎 选 / 拖进来 / 资源管理器里复制后 Ctrl+V）落到同一排小卡上，行为才可预期。 */
  #attachList { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
  #attachList[hidden] { display: none; }
  .attach-chip {
    display: flex; align-items: center; gap: var(--sp-2); min-width: 0; max-width: 100%;
    padding: 3px var(--sp-2) 3px var(--sp-3); border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); color: var(--text-2); font-size: var(--fs-2);
  }
  /* 0.85.8：图标照 DSH 收 —— 图片直接给**真缩略图**（一眼看出是哪张），其它文件走线描。
     以前一律是 emoji（🖼 📊 📝 📕 📦 📄）：五颜六色跟输入行那几颗线描（附件/录音/发送）不是一个语言，
     图片更是分不出是哪一张。线描只分三类 + 一颗兜底图：表格 / 文档（doc·txt·md·pdf 共用）/ 压缩包。 */
  .attach-chip .ac-icon { flex: none; display: inline-flex; align-items: center; }
  .attach-chip .ac-icon svg {
    width: 16px; height: 16px; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .attach-chip .ac-thumb {
    flex: none; display: block; width: 22px; height: 22px; border-radius: var(--r-sm);
    object-fit: cover; border: 1px solid var(--line); background: var(--sunken);
  }
  .attach-chip .ac-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .attach-chip .ac-size { flex: none; color: var(--muted); }
  .attach-chip .ac-x {
    flex: none; border: 0; background: none; color: var(--muted); cursor: pointer;
    padding: 0 2px; font-size: var(--fs-3); border-radius: var(--r);
  }
  .attach-chip .ac-x:hover { color: var(--bad); }
  /* 拖到输入区上：整张卡变虚线高亮 + 提示行说清楚「松手会发生什么」 */
  #composer.drag .cbox { border-color: var(--accent); border-style: dashed; background: var(--accent-soft); }
  #composer.drag #hint { color: var(--accent-deep); }
  /* 聊天内模型切换（0.80.0；0.80.4 照 DSH 收成一颗）：输入框右下**一颗**胶囊 ——
     型号 + 灰的推理等级 + 上箭头。点开是浮层面板：第一层两行「模型 / 推理等级」，点进去才是清单。 */
  .model-chip {
    flex: none; display: inline-flex; align-items: center; gap: 5px; max-width: 230px;
    height: 26px; padding: 0 8px 0 9px; border: 1px solid var(--line); border-radius: 8px;
    background: var(--sunken); color: var(--text); font: inherit; font-size: var(--fs-2);
    cursor: pointer; white-space: nowrap;
  }
  .model-chip:hover { border-color: var(--line-strong); background: var(--panel); }
  .model-chip.on { border-color: var(--line-strong); background: var(--panel); }
  .model-chip svg {
    flex: none; width: 11px; height: 11px; fill: none; stroke: currentColor; opacity: .55;
    stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
  }
  #modelChipName { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 等级跟在型号后面，灰一档 —— DSH 那颗就是「型号 High」这样排的 */
  #effortChipName { flex: none; color: var(--faint); font-size: var(--fs-2); }
  .model-menu {
    position: absolute; right: 0; bottom: calc(100% + 6px); z-index: var(--z-pop);
    width: min(300px, calc(100% - 24px)); max-height: min(420px, 56vh); overflow: auto;
    padding: 5px; background: var(--panel); border: 1px solid var(--line);
    border-radius: 12px; box-shadow: var(--shadow-menu);
    font-size: var(--fs-3);
  }
  .model-menu[hidden] { display: none; }
  /* 第一层那两行（DSH 的面板）：左边一档字色、右边值 + ›  */
  .model-menu .mm-row {
    display: flex; align-items: center; gap: 10px; width: 100%; min-height: 36px;
    padding: 6px 10px; border: 0; background: none; border-radius: 8px;
    color: var(--text); font: inherit; font-size: var(--fs-3); text-align: left; cursor: pointer;
  }
  .model-menu .mm-row:hover { background: var(--sunken); }
  .model-menu .mm-row .mm-row-k { flex: none; color: var(--text-2); }
  .model-menu .mm-row .mm-row-v {
    margin-left: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--text);
  }
  .model-menu .mm-row .mm-chev { flex: none; color: var(--faint); }
  .model-menu .mm-back {
    display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 10px;
    border: 0; background: none; border-radius: 8px; color: var(--faint); font: inherit;
    font-size: var(--fs-2); cursor: pointer;
  }
  .model-menu .mm-back:hover { background: var(--sunken); color: var(--text-2); }
  /* 组标题（0.84.5：从纯文字变成可点的折叠条 —— 默认收起，右边那个箭头说它点得开） */
  .model-menu .mm-group {
    display: flex; align-items: center; gap: 6px; width: 100%;
    padding: 9px 10px 4px; border: 0; background: none; border-radius: 8px;
    color: var(--faint); font: inherit; font-size: var(--fs-1); letter-spacing: 0;
    text-align: left; cursor: pointer;
  }
  .model-menu .mm-group:hover { background: var(--sunken); color: var(--text-2); }
  .model-menu .mm-group .mm-gname { flex: none; }
  .model-menu .mm-group .mm-gcur {
    margin-left: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--text-2);
  }
  .model-menu .mm-group .mm-folding { flex: none; color: var(--faint); }
  /* 免费池组里的小节标题（0.100.1）：说明下面这几款型号是「谁的额度」——
     免费额度里的 key，还是某个 WorkBuddy 账号。 */
  .model-menu .mm-sec {
    padding: 8px 10px 3px; color: var(--faint); font-size: var(--fs-1);
    letter-spacing: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .model-menu .mm-item {
    display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px;
    padding: 5px 10px; border: 0; background: none; border-radius: 8px; color: var(--text);
    font: inherit; font-size: var(--fs-3); text-align: left; cursor: pointer;
  }
  .model-menu .mm-item:hover { background: var(--sunken); }
  .model-menu .mm-item.cur { background: var(--sunken); color: var(--text); }
  .model-menu .mm-item:disabled { opacity: .5; cursor: default; }
  .model-menu .mm-item .mm-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 勾在最右（照截图：DSH 的勾贴着右边缘） */
  .model-menu .mm-item .mm-check { flex: none; margin-left: auto; color: var(--text-2); }
  .model-menu .mm-note {
    padding: 6px 10px 3px; color: var(--faint); font-size: var(--fs-1);
    line-height: var(--lh); word-break: break-all;
  }
  .model-menu .mm-note.mm-warn { color: var(--bad); }
  /* 操作权限胶囊（2026-12-03）：和模型胶囊同一颗样式，只在**收紧**时变个色提醒「现在被关着」。
     full = 常规灰；read 用 warn 色描边；auto 用 accent（它在替你审，不是关）。 */
  #permChip[data-mode="read"] { border-color: var(--bad); color: var(--bad); }
  #permChip[data-mode="auto"] { border-color: var(--accent); color: var(--accent-deep); }
  /* 多套模型（0.80.0）：组标题就是那套的服务商名；没 key 的那家标一句，别让人点进去才被 401 打回来。
     本机地址（Ollama / LM Studio）本来就不需要 key，不标 —— 一列红字只会吵。 */
  .model-menu .mm-group .mm-nokey { color: var(--bad); }
  /* 右键菜单（0.85.1）：壳子把 WebView2 的默认右键菜单关了（理由见 CONTRACT：这页是应用，不该冒出
     「刷新 / 打印 / 检查」），可人在字上右键就是想复制 —— 以前右键一点动静没有。这页自己画一张小的。 */
  .ctx-menu {
    position: fixed; z-index: var(--z-top); min-width: 176px; padding: 5px;
    background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
    box-shadow: var(--shadow-menu); font-size: var(--fs-3);
  }
  .ctx-menu[hidden] { display: none; }
  .ctx-menu .ctx-item {
    display: flex; align-items: center; gap: 12px; width: 100%; min-height: 32px;
    padding: 5px 10px; border: 0; background: none; border-radius: var(--r);
    color: var(--text); font: inherit; font-size: var(--fs-3); text-align: left; cursor: pointer;
  }
  .ctx-menu .ctx-item:hover { background: var(--sunken); }
  .ctx-menu .ctx-item:disabled { opacity: .45; cursor: default; }
  .ctx-menu .ctx-item:disabled:hover { background: none; }
  .ctx-menu .ctx-hint { margin-left: auto; color: var(--faint); font-size: var(--fs-2); }
  .ctx-menu .ctx-sep { height: 1px; margin: 4px 6px; background: var(--line-soft); }
  /* 气泡里的附件（0.51.0；0.80.1 照 DSH 改摆法）：**附件在文字上面**、靠右，
     图片是圆角 + 细边的裸缩略图（不带气泡底色，点开是灯箱大图），
     其它文件仍是「图标 + 名字 + 大小」一行（点一下用系统程序打开）。 */
  .msg.user .u-col {
    flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
  }
  /* 文字气泡仍按内容宽，不跟着整列拉满（只有附件时这一块不出现） */
  .msg.user .u-col .bubble { flex: 0 1 auto; max-width: 100%; }
  .msg.user .bfiles {
    display: flex; flex-direction: column; align-items: flex-end; gap: 6px; max-width: 100%;
  }
  .msg.user .bfiles .bf { display: flex; align-items: center; gap: var(--sp-2); min-width: 0; max-width: 100%; }
  /* 0.85.8：气泡里的非图片附件也走线描（跟输入框的附件卡同一段画法，16px、线宽 1.7）。 */
  .msg.user .bfiles .bf .ac-icon { display: inline-flex; align-items: center; flex: none; color: var(--muted); }
  .msg.user .bfiles .bf .ac-icon svg {
    width: 16px; height: 16px; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .msg.user .bfiles .bf-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .msg.user .bfiles .bf .ac-size { flex: none; color: var(--muted); }
  /* 缩略图：别让一张 4K 截图把气泡撑满 —— 限宽 320 / 限高 220，点开看原图 */
  .msg.user .bfiles .bf-img {
    padding: 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden;
    background: var(--sunken); cursor: zoom-in; line-height: 1;
  }
  .msg.user .bfiles .bf-img:hover { border-color: var(--accent); }
  .msg.user .bfiles .bf-img img { display: block; max-width: 320px; max-height: 220px; width: auto; height: auto; }
  .msg.user .bfiles button.bf {
    padding: 1px var(--sp-2); border: 0; border-radius: var(--r); background: none;
    color: var(--text-2); font: inherit; font-size: var(--fs-2); text-align: left; cursor: pointer;
  }
  .msg.user .bfiles button.bf:hover { background: var(--sunken); color: var(--accent); }
  /* 截图预览（0.80.1）：点缩略图铺满屏；Esc / 点背景 / 点「关闭」都退出 */
  #imgBox {
    position: fixed; inset: 0; z-index: var(--z-confirm); display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 10px; padding: 28px;
    background: var(--scrim-strong);
  }
  #imgBox[hidden] { display: none; }
  #imgBox img {
    max-width: min(1400px, 94vw); max-height: 82vh; border-radius: var(--r-lg);
    background: var(--panel); box-shadow: var(--shadow-pop);
  }
  #imgBox .ib-bar { display: flex; align-items: center; gap: var(--sp-3); max-width: 92vw; color: var(--on-scrim); font-size: var(--fs-2); }
  #imgBox .ib-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #imgBox .ib-close {
    flex: none; padding: 2px 12px; border: 1px solid var(--on-scrim-line); border-radius: var(--r-pill);
    background: var(--on-scrim-soft); color: var(--on-scrim); font: inherit; font-size: var(--fs-2); cursor: pointer;
  }
  #imgBox .ib-close:hover { background: var(--on-scrim-hover); }

  /* 实时预览浮卡（B1，照 DSH 0.3.0 的 app-cast）：跑着的时候跟着「它现在在看哪一屏」。
     不新开采集、不多截一张 —— 来路就是 see / browser 每一步回执里那张证据图（evidenceShots）。
     只在跑着的时候露脸，跑完自己收；拖到哪儿记在 localStorage 的 seeact.ui.livePeekPos。
     层级只到 --z-pop：它是内容层的一张小卡，不许盖住抽屉 / 弹窗 / 确认卡。 */
  #livePeek {
    position: fixed; right: var(--sp-5); bottom: calc(var(--sp-7) * 4); z-index: var(--z-pop);
    width: 240px; max-width: 46vw; border: 1px solid var(--line); border-radius: var(--r-lg);
    background: var(--panel); box-shadow: var(--shadow-menu); overflow: hidden;
    font-size: var(--fs-1); color: var(--muted); user-select: none;
  }
  #livePeek[hidden] { display: none; }
  #livePeek .lp-head {
    display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--line-soft); cursor: grab;
  }
  #livePeek.lp-min .lp-head { border-bottom: 0; }
  #livePeek .lp-head:active { cursor: grabbing; }
  #livePeek .lp-dot { flex: none; width: 6px; height: 6px; border-radius: var(--r-pill); background: var(--ok); }
  #livePeek .lp-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #livePeek .lp-btn {
    flex: none; padding: 0 var(--sp-1); border: 0; border-radius: var(--r-sm);
    background: none; color: var(--muted); font: inherit; cursor: pointer;
  }
  #livePeek .lp-btn:hover { color: var(--text); background: var(--sunken); }
  #livePeek img { display: block; width: 100%; height: auto; min-height: 60px; background: var(--sunken); cursor: zoom-in; }
  #livePeek.lp-min img { display: none; }

  /* 通用对话框行为（0.82.1，用户「所有弹出窗都加上可拖动和缩放并记录大小的功能」）：
     MCP 也改成和「连接金蝶云星空」一样的弹出窗之后，四个对话框（金蝶 / HTTP / 只读数据库 / MCP）
     都长成 .erp-mask > .erp-edit，拖动、缩放、记大小在这一处装一次就都吃到（installDialogs()）。
     · 拖 .erp-head（避开按钮 / 输入框）→ transform: translate(dx, dy)
     · 拖右下角 .erp-resizer → 改 width / height（有上下限，别缩没了）
     · 都记在 localStorage 的 seeact.dlg[<面板 id>]，重开窗口原样回来；双击标题栏复位。
     · 全屏（金蝶那颗 ⛶）时不起作用，退出全屏后回到原来的大小与位置。 */
  .erp-edit { position: relative; }
  .erp-head.erp-drag { cursor: grab; user-select: none; }
  .erp-head.erp-drag:active { cursor: grabbing; }
  .erp-head.erp-drag button, .erp-head.erp-drag input, .erp-head.erp-drag select { cursor: pointer; }
  .erp-resizer { position: absolute; right: 1px; bottom: 1px; width: 18px; height: 18px; z-index: var(--z-raise); cursor: nwse-resize; }
  .erp-resizer::after {
    content: ''; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px;
    border-right: 2px solid var(--line-strong); border-bottom: 2px solid var(--line-strong);
    border-bottom-right-radius: 2px;
  }
  .erp-resizer:hover::after { border-color: var(--accent); }
  .erp-edit.full .erp-resizer { display: none; }
  .erp-edit.full .erp-head.erp-drag { cursor: default; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-size: var(--fs-3); color: var(--muted); margin-bottom: 5px; }
  .field input, .field select, .field textarea {
    width: 100%; padding: 9px 10px; border: 1px solid var(--line); border-radius: var(--r); font: inherit; outline: none;
    font-size: var(--fs-3);
  }
  .field textarea { resize: vertical; font-family: var(--mono); font-size: var(--fs-2); }
  .field input:focus, .field select:focus, .field textarea:focus { border-color: var(--accent); }
  /*
   * 提示语只有这一处定义（0.35.2 统一）：控件正下方、12px、--muted、行高 1.55。
   * 之前 .field .tip 是 12px、.erp-row .tip 是 11.5px —— 同一个弹窗里两种字号，看着不齐。
   * 口径见 docs\设计规范.md「字号阶梯 · 辅助 12」与「表单 · 提示语在控件正下方 12px --muted」。
   */
  .tip {
    display: block; margin-top: 6px; font-size: var(--fs-2); line-height: var(--lh);
    color: var(--muted); white-space: normal; overflow: visible; max-height: none;
    overflow-wrap: anywhere;
  }
  .tip code {
    font-family: var(--mono); font-size: var(--fs-2); color: var(--text);
    background: var(--sunken); border-radius: var(--r-sm); padding: 1px 5px;
  }
  /* 提示语的状态色：「还没填」这类待办用 warn 黄，真失败才用 bad 红（见设计规范「文案与语气」）。 */
  .tip.warn { color: var(--warn); }
  .tip.bad { color: var(--bad); }
  /* 本文件没有全局 .hidden 规则（见下面「新浮层自己钉住」那条），所以提示语自己钉：
     否则「显示/隐藏提示」只会清空文字，节点仍在版面上占位。 */
  .tip.hidden { display: none; }
  .drawer-actions { display: flex; gap: 10px; margin-top: 20px; }
  .drawer-actions .btn { flex: 1; }
  .notice { font-size: var(--fs-2); margin-top: 12px; color: var(--muted); white-space: pre-wrap; }
  .notice.ok { color: var(--ok); }
  .notice.bad { color: var(--bad); }
  .mcp-list { border: 1px solid var(--line); border-radius: var(--r-lg); margin-bottom: 18px; }
  .mcp-list .none { padding: 12px; font-size: var(--fs-2); color: var(--muted); }
  .mcp-row { padding: 10px 12px; border-bottom: 1px solid var(--line); font-size: var(--fs-2); }
  .mcp-row:last-child { border-bottom: 0; }
  .mcp-row .head { display: flex; align-items: center; gap: 8px; }
  .mcp-row .name { font-weight: 600; font-size: var(--fs-3); }
  .mcp-row .tag { padding: 1px 7px; border-radius: var(--r-pill); background: var(--sunken); color: var(--muted); }
  .mcp-row .tag.write { background: var(--bad-soft); color: var(--bad); }
  .mcp-row .how { color: var(--muted); margin: 4px 0 6px; word-break: break-all;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
  .mcp-row .how.open { white-space: normal; }
  .mcp-row .head .how-more { margin-left: auto; flex: none; }
  .mcp-row .acts { display: flex; gap: 8px; }
  .mcp-row .acts button {
    padding: 3px 10px; border: 1px solid var(--line); background: var(--sunken); border-radius: var(--r-sm);
    cursor: pointer; font-size: var(--fs-2); color: var(--text-2);
  }
  .mcp-row .acts button:hover { border-color: var(--accent); color: var(--accent); }
  .mcp-row .result { margin-top: 6px; color: var(--muted); white-space: pre-wrap; }
  .mcp-row .result.bad { color: var(--bad); }
  .mcp-row .result.ok { color: var(--ok); }

  /* 空态（0.49.0 改：按**任务场景**摊成 8 组，不再只给 3 张演示卡）。
     客户原话「他们最想要的就是直接做选择题」—— 菜单不许藏第二层，一组也不能藏。
     垂直居中仍按规范 §落位 第 1 条，但改用 .empty 的 margin:auto：
     align-items:center 在窗口矮到装不下时会把顶上一截裁掉，margin:auto 不会（还能滚）。 */
  #messages.is-empty { display: flex; }
  .empty { margin: auto; max-width: 860px; padding: var(--sp-4) 0; color: var(--muted); }
  .empty h1 { font-size: var(--fs-7); margin: 0 0 var(--sp-3); color: var(--text); text-align: center; }
  .empty .lead { margin: 0; color: var(--muted); text-align: center; }
  .empty .menu {
    display: flex; flex-direction: column; gap: var(--sp-3);
    width: fit-content; max-width: 100%; margin: var(--sp-6) auto 0;
  }
  .egrp { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--sp-4); }
  /* 左边这一列照规范 §表单的口径：12.5px --muted 系、右对齐、116px；
     padding-top 7px 让标签字顶和右边 32px 卡片的字对齐（同 .text-first 的来历）。 */
  .egl {
    flex: 0 0 116px; width: 116px; text-align: right; padding-top: 7px;
    font-size: var(--fs-3); line-height: var(--lh-tight); color: var(--text-2); font-weight: 600;
  }
  /* flex-basis 0（不是 auto）是 0.77.3 的关键：basis=auto 时这一行的「基准宽」按 chips 全排开的
     max-content 算，装不下就整块掉到标签下面（951 宽实测：「查一查」「自主研发」的 chips 跑到第二行、
     标签独占第一行）。basis=0 让这一块永远留在标签右边，再由下面的 nowrap + 省略号消化溢出。 */
  .egc { flex: 1 1 0; display: flex; flex-wrap: nowrap; align-items: center; gap: var(--sp-3); min-width: 0; }
  .egc .ex {
    flex: 0 1 auto; min-width: 0;
    height: 32px; padding: 0 var(--sp-4); border: 1px solid var(--line); border-radius: var(--r-pill);
    background: var(--panel); color: var(--text-2); font-size: var(--fs-3); white-space: nowrap; cursor: pointer;
    max-width: 260px; overflow: hidden; text-overflow: ellipsis;
  }
  .egc .ex:hover { border-color: var(--accent); color: var(--accent); }
  /* 灰卡**不是死灰**（0.49.0）：仍然点得动 —— 点下去往输入框填一句立刻能发的话，
     行下再补一句为什么、缺什么。死灰等于「不知道该怎么办」，客户会以为软件坏了。 */
  .egc .ex.off { background: var(--sunken); border-color: var(--line-soft); color: var(--faint); }
  .egc .ex.off:hover { border-color: var(--line); color: var(--muted); }
  .egc .lnk { border: 0; background: transparent; padding: 0 2px; font-size: var(--fs-2); color: var(--muted); cursor: pointer; }
  .egc .lnk:hover { color: var(--accent); }
  /* 「更多技能 ›」贴这一行的最右端（0.50.0）：margin-left:auto 把剩下的空档全吃在自己前面；
     0.77.3 起这一格不参与收窄（flex: 0 0 auto），否则窗口一窄它就跟着被压成省略号。 */
  .egc .lnk.end { margin-left: auto; flex: 0 0 auto; }
  .gnote { flex-basis: 100%; margin: var(--sp-1) 0 0 128px; font-size: var(--fs-2); line-height: var(--lh); color: var(--muted); }
  .gnote[hidden] { display: none; }
  /* 空态还挂着、底下先冒出一条提示（录屏教学 / 状态回执都走这里）：两块之间留一个区块间距。
     0.48.3 客户截图「靠得太近」—— 改前实测 gap = 0 px（示例按钮底边 221 = 提示气泡顶边 221），
     两块直接贴住；.msg 只有 margin-bottom，.empty 又没有下边距，所以必须在这里补。 */
  .empty + .msg { margin-top: var(--sp-6); }

  /* ---------- 系统集成（0.76.0；0.25.0 起是 ERP 环境配置）：列表 + 编辑连接 ---------- */
  .erp-mask {
    position: fixed; inset: 0; z-index: var(--z-modal); background: var(--scrim-2);
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .erp-mask.erp-top { z-index: var(--z-confirm); }
  /* 从 ERP 环境页里开「自定义连接器」：它现在是和「连接金蝶云星空」同一种弹出窗，
     遮罩自己的 z-index 就够（.erp-top = 60，浮在环境页 40 之上），不再需要 body 上的标记类。 */
  /* 本文件里 .hidden 没有全局规则（只有两个抽屉各写了一条），ERP 这几块要自己钉住 */
  #erpPage.hidden, #erpEditMask.hidden, #erpEmpty.hidden, #erpCols.hidden,
  #erpTabConn.hidden, #erpTabAdv.hidden, #erpTable.hidden { display: none; }
  .erp-panel {
    width: min(1060px, 100%); height: min(700px, 92vh); background: var(--panel); border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop); display: flex; flex-direction: column; overflow: hidden;
  }
  .erp-head { display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-bottom: 1px solid var(--line); }
  .erp-head h2 { font-size: var(--fs-5); margin: 0; font-weight: 600; }
  .erp-head .btn { padding: 6px 12px; font-size: var(--fs-2); }
  .erp-head .erp-sub { font-size: var(--fs-2); color: var(--muted); }
  /* 系统集成（0.76.0）：先挑接入方式，再管具体连接 —— 卡片是入口，真配置仍是下面那张表 */
  /* 0.76.0：六张卡按 3+3 均分（auto-fit 会排出 4+2，第二行缺两格像被啃掉一角）；
     卡片本身就是「新建连接」的入口，所以下面那条工具栏里不再放「＋ 新建连接」。 */
  .erp-cat { padding: 12px 18px; }
  .erp-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .erp-card {
    display: flex; align-items: center; gap: 10px; text-align: left; padding: 10px 12px; cursor: pointer;
    border: 1px solid var(--line); background: var(--panel); border-radius: var(--r); color: var(--text); font: inherit;
  }
  .erp-card:hover { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .erp-card .ico {
    flex: none; width: 32px; height: 32px; border-radius: var(--r-sm); background: var(--sunken);
    display: flex; align-items: center; justify-content: center; font-size: var(--fs-2); font-weight: 700; color: var(--text-2);
  }
  .erp-card .tx { min-width: 0; flex: 1; }
  .erp-card .erp-tag { flex: none; align-self: flex-start; }
  .erp-card .nm { display: block; font-size: var(--fs-3); font-weight: 600; }
  .erp-card .ds { display: block; font-size: var(--fs-2); color: var(--muted); margin-top: 2px; }
  .erp-card.plain { cursor: default; }
  .erp-card.plain:hover { border-color: var(--line); box-shadow: none; }
  /* 连接器对话框（0.76.0）：本文件没有全局 .hidden，得自己钉 */
  #connMask.hidden, #connHeaderRow.hidden, #connSecretRow.hidden, #mcpMask.hidden { display: none; }
  #connOps { font-family: var(--mono); font-size: var(--fs-2); min-height: 180px; line-height: var(--lh-code); }
  /* 只读数据库对话框（0.77.0）：同样自己钉 .hidden */
  #sqlMask.hidden, #sqlInstanceRow.hidden, #sqlEncryptRow.hidden { display: none; }
  #sqlPort { flex: 0 0 96px; }
  .erp-head .grow, .erp-toolbar .grow, .erp-foot .grow { flex: 1; }
  .erp-x {
    width: 28px; height: 28px; border: 1px solid var(--line); background: var(--panel); border-radius: var(--r-sm);
    cursor: pointer; color: var(--muted); font-size: var(--fs-4); line-height: 1;
  }
  .erp-x:hover { border-color: var(--accent); color: var(--accent); }
  .erp-toolbar { display: flex; align-items: center; gap: 8px; padding: 10px 18px; border-bottom: 1px solid var(--line); }
  /* 页面上这条工具栏不再有「＋ 新建连接」（2026-11-18 用户选定第 4 版：卡片本身就是新建入口，
     也省得人先想「我该新建哪一种连接」——「没有接口的系统」那种接个假接口反而是骗人）。
     于是工具栏只剩三颗小按钮 + 一句「共 N 个连接」：按钮靠右、那句话挪到最左，中间不再留空带。
     只钉页面这扇，抽屉（#erpEditMask）里那条工具栏不动。 */
  #erpPage .erp-toolbar { padding: 0 18px 9px; justify-content: flex-end; }
  #erpPage .erp-toolbar #erpHint { order: -1; margin-right: auto; }
  .erp-toolbar .btn { padding: 6px 12px; font-size: var(--fs-2); }
  .erp-cols-wrap { position: relative; }
  .erp-cols {
    position: absolute; top: 34px; left: 0; z-index: var(--z-pop); background: var(--panel); border: 1px solid var(--line);
    border-radius: var(--r); box-shadow: var(--shadow-menu); padding: 8px; min-width: 148px;
  }
  .erp-cols label { display: flex; align-items: center; gap: 8px; padding: 5px 6px; font-size: var(--fs-2); cursor: pointer; }
  .erp-cols label:hover { background: var(--bg); border-radius: var(--r-sm); }
  .erp-hint { font-size: var(--fs-2); color: var(--muted); }
  .erp-body { flex: 1; overflow: auto; padding: var(--sp-1) 18px var(--sp-4); }
  /* 表格可拖（0.48.0）：底部一条拖高度，表头列右缘拖列宽，双击各自复位 */
  .erp-grip { position: relative; flex: none; height: var(--sp-3); margin: 0 18px 2px; cursor: row-resize; }
  /* 拖条要看得见，但不能写成一句提示：中间一根 34×4 的短棒，hover 变蓝 */
  .erp-grip::after {
    content: ''; position: absolute; left: 50%; top: 2px; width: 34px; height: 4px; margin-left: -17px;
    border-radius: var(--r-pill); background: var(--line-strong); transition: background var(--ease);
  }
  .erp-grip:hover::after, .erp-grip.on::after { background: var(--accent); }
  .erp-thgrip { position: absolute; top: 0; right: -4px; width: 8px; height: 100%; cursor: col-resize; z-index: var(--z-raise); }
  .erp-thgrip:hover, .erp-thgrip.on { background: var(--line-strong); }
  .erp-table { width: 100%; border-collapse: collapse; font-size: var(--fs-3); }
  .erp-table th {
    position: sticky; top: 0; background: var(--sunken); text-align: left; font-weight: 600; color: var(--text-2);
    padding: 9px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; z-index: var(--z-raise);
  }
  .erp-table td { padding: 9px 10px; border-bottom: 1px solid var(--line-soft); vertical-align: middle; }
  .erp-table tr:hover td { background: var(--sunken); }
  .erp-table .code { font-weight: 600; color: var(--text); cursor: pointer; }
  .erp-table .code:hover { color: var(--accent); }
  .erp-table .dim { color: var(--muted); }
  .erp-table .mono { font-family: var(--mono); color: var(--text-2); word-break: break-all; }
  .erp-table .acts { display: flex; gap: 6px; white-space: nowrap; }
  .erp-mini {
    padding: 2px 9px; border: 1px solid var(--line); background: var(--sunken); border-radius: var(--r-sm);
    cursor: pointer; font-size: var(--fs-2); color: var(--text-2);
  }
  .erp-mini:hover { border-color: var(--accent); color: var(--accent); }
  .erp-mini.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .erp-mini.danger:hover { border-color: var(--bad); color: var(--bad); }
  .erp-tag { display: inline-block; padding: 1px 8px; border-radius: var(--r-pill); background: var(--sunken); color: var(--muted); font-size: var(--fs-2); }
  .erp-tag.write { background: var(--bad-soft); color: var(--bad); }
  .erp-tag.off { background: var(--line-soft); color: var(--faint); }
  /* 0.79.0：加密知识包换机器装的那一份 —— 正文解不开时得在清单上看得见，别让人以为「这场景就这么短」 */
  .erp-tag.locked { background: var(--bad-soft); color: var(--bad); }
  .erp-dot { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); }
  .erp-dot i { width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); display: inline-block; }
  .erp-dot.ok i { background: var(--ok); }
  .erp-dot.bad i { background: var(--bad); }
  .erp-dot.busy i { background: var(--busy); }
  .erp-switch {
    position: relative; width: 38px; height: 24px; border-radius: var(--r-pill); background: var(--line-strong);
    border: 0; cursor: pointer; transition: background var(--dur-2);
  }
  .erp-switch::after {
    content: ""; position: absolute; top: 4px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
    background: var(--panel); box-shadow: var(--shadow-card); transition: left var(--ease);
  }
  .erp-switch.on { background: var(--accent); }
  .erp-switch.on::after { left: 20px; }
  .erp-empty { padding: 48px 12px; text-align: center; color: var(--muted); font-size: var(--fs-3); }
  .erp-empty b { display: block; color: var(--text); font-size: var(--fs-5); margin-bottom: 6px; }
  .erp-foot { padding: 10px 18px; border-top: 1px solid var(--line); font-size: var(--fs-2); color: var(--muted); display: flex; gap: 8px; align-items: center; }
  .erp-edit {
    /* 0.41.0：编辑环境改成「金蝶客户端登录」那种单列表单，780 → 600（规范 · 设计规范 v1.5） */
    width: min(600px, 100%); max-height: 92vh; background: var(--panel); border-radius: var(--r-lg);
    box-shadow: var(--shadow-panel); display: flex; flex-direction: column; overflow: hidden;
  }
  .erp-edit.full { width: calc(100vw - 32px); height: calc(100vh - 32px); max-height: none; }
  .erp-tabs { display: flex; gap: 2px; padding: 0 18px; border-bottom: 1px solid var(--line); }
  .erp-tabs button {
    padding: 10px 12px; border: 0; background: none; cursor: pointer; font-size: var(--fs-3); color: var(--muted);
    border-bottom: 2px solid transparent;
  }
  .erp-tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
  .erp-edit-body { flex: 1; overflow: auto; padding: 14px 22px 20px; }
  .erp-sec-title { font-size: var(--fs-3); font-weight: 600; color: var(--text); margin: 18px 0 10px; padding-bottom: 6px; border-bottom: 1px dashed var(--line); }
  .erp-sec-title:first-child { margin-top: 0; }
  .erp-row { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
  .erp-row > label { width: 92px; flex: none; text-align: right; padding-top: 7px; font-size: var(--fs-3); color: var(--muted); }
  .erp-row > label .req { color: var(--bad); margin-left: 2px; }
  .erp-row .ctl { flex: 1; min-width: 0; }
  .erp-row input[type=text], .erp-row input[type=password], .erp-row select, .erp-row textarea {
    width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: var(--r); font-size: var(--fs-3);
    background: var(--panel); color: var(--text); box-sizing: border-box;
  }
  .erp-row textarea { resize: vertical; min-height: 56px; }
  /* 提示语样式全站只在 .tip 那一条（0.35.2），这里不再覆盖字号/颜色/换行，见文件上方 .tip。 */
  .erp-inline { display: flex; gap: 8px; align-items: center; }
  /* 2026-11-19（用户截图圈着 API Key 那行：「和文字贴得太近了」）：同一格里连着两行 .erp-inline 时
     中间留 8px —— 以前徽标行与输入行是两根无间距的 flex 行，输入框上沿几乎贴着上面那行字。 */
  .erp-row .ctl > .erp-inline + .erp-inline { margin-top: 8px; }
  .erp-inline > * { flex: 1; }
  .erp-inline > .erp-link { flex: none; white-space: nowrap; }
  .erp-link { font-size: var(--fs-2); color: var(--accent); cursor: pointer; text-decoration: none; background: none; border: 0; padding: 0; }
  .erp-link:hover { text-decoration: underline; }
  .erp-badge { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-2); color: var(--ok); }
  .erp-badge i { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
  .erp-badge.none { color: var(--muted); }
  .erp-badge.none i { background: var(--line-strong); }
  .erp-badge.warn { color: var(--warn); }
  .erp-badge.warn i { background: var(--warn); }
  /* ---------- 登录式表单（0.41.0）：一列到底，和客户端登录窗一个读法 ---------- */
  .erp-login { max-width: 420px; margin: 2px auto 6px; }
  .erp-login-lead { display: flex; align-items: baseline; gap: 8px; margin: 0 0 8px; }
  .erp-login-lead b { font-size: var(--fs-6); font-weight: 700; color: var(--text); }
  .erp-flabel { display: flex; align-items: center; gap: 2px; margin: 8px 0 5px; font-size: var(--fs-3); color: var(--muted); }
  .erp-flabel .req { color: var(--bad); margin-left: 2px; }
  .erp-flabel .erp-badge { margin-left: auto; font-size: var(--fs-2); }
  .erp-login input[type=text], .erp-login input[type=password], .erp-login select {
    width: 100%; height: 34px; padding: 7px 9px; border: 1px solid var(--line); border-radius: var(--r);
    font-size: var(--fs-3); background: var(--panel); color: var(--text); box-sizing: border-box;
  }
  .erp-login input[type=text]:focus, .erp-login input[type=password]:focus, .erp-login select:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); outline: none;
  }
  .erp-frow { display: flex; gap: 8px; align-items: center; }
  .erp-frow > input { flex: 1; min-width: 0; }
  .erp-frow > .btn { flex: none; height: 34px; padding: 0 12px; font-size: var(--fs-2); }
  .erp-frow > .erp-link { flex: none; }
  #erpAcct.hidden, #erpAcctPick.hidden { display: none; }
  /* 登录方式选「账号密码」时整格隐藏应用 Id —— 本文件没有全局 .hidden 规则，必须自己钉（同 0.35.1 那个坑） */
  #erpAppIdRow.hidden { display: none; }
  /* 关于/本机：机器码一行（只读框 + 复制）、注册码一行（输入 + 注册） */
  .about-inline { display: flex; align-items: center; gap: var(--sp-3); }
.about-inline > .erp-readonly { flex: 1; min-width: 0; }
.about-inline > select { flex: 1; min-width: 0; }
  /* 运行状态面板（B6）：六块只读表。键右对齐、值占满，长路径自己折行 */
  .panel-block { display: flex; flex-direction: column; gap: var(--sp-2); padding: var(--sp-3) 0; border-bottom: 1px solid var(--line); }
  .panel-block:last-child { border-bottom: 0; }
  .panel-block > h4 { margin: 0; font-size: var(--fs-2); color: var(--fg-dim); font-weight: 600; }
  .panel-line { display: flex; align-items: baseline; gap: var(--sp-3); font-size: var(--fs-2); }
  .panel-k { flex: 0 0 auto; min-width: 72px; color: var(--fg-dim); }
  .panel-v { flex: 1; min-width: 0; word-break: break-all; }
  .panel-v.warn { color: var(--warn); }
  #cfgLicCode {
    flex: 1; min-width: 0; font: inherit; font-size: var(--fs-3); padding: 8px 10px;
    border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel);
  }
  #cfgLicCode:focus { border-color: var(--accent); box-shadow: var(--focus); outline: none; }
  /* 输入框下面那句默认提示按客户要求 0.48.1 撤掉；验码结果仍写进这条 tip，空着时不占高度、不留空白 */
  #cfgLicMsg:empty { display: none; }
  /* 知识包上传（0.48.2）：按钮 + 回执一行，回执空着不留高 */
  .kb-upload { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-height: 24px; }
  .kb-upload > .btn { flex: none; }
  .kb-upload > .tip { margin: 0; min-width: 0; }
  .kb-upload > .tip:empty { display: none; }
  .kb-upload.drag { outline: 2px dashed var(--accent); outline-offset: 4px; border-radius: var(--r); }
  .erp-readonly { font-size: var(--fs-2); color: var(--muted); background: var(--sunken); border: 1px solid var(--line); border-radius: var(--r-sm); padding: 8px 10px; word-break: break-all; }
  .erp-edit-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px 18px; border-top: 1px solid var(--line); }
  /* 0.77.0：错误话术常常一长串（「连不上 SQL Server … 检查地址/端口、防火墙…」），挤 320px 会折四行、
     还把按钮顶到框外。现在这句自己占一行，按钮掉到下一行右边；空着的时候不占位。 */
  .erp-edit-foot .notice { margin: 0; min-width: 0; flex: 1 1 100%; max-width: none; }
  .erp-edit-foot .notice:empty { display: none; }
  .erp-edit-foot .btn { flex: none; white-space: nowrap; }
  .btn.danger { color: var(--bad); border-color: var(--bad-line); }
  .btn.danger:hover { background: var(--bad-soft); border-color: var(--bad); }

  /* ---------- 全局参数（0.26.0）：AI 模型配置 / 运行参数 / 关于 ---------- */
  /* 本文件的 .hidden 没有全局规则：新浮层自己钉住，否则一进页面就永远显示 */
  #cfgPage.hidden, .cfg-sec.hidden, #cfgKeyEdit.hidden, #schedPage.hidden,
  #modelMask.hidden { display: none; }
  /* 行级过滤 / 免费池收起那几行都靠这个；0.85.2 起这些行也可能在模型配置窗里，两边都要钉 */
  #cfgBody .erp-row.hidden, #modelEdit .erp-row.hidden { display: none; }
  .cfg-panel { width: min(880px, 100%); height: min(660px, 92vh); }
  .cfg-search {
    width: 230px; padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r);
    font-size: var(--fs-3); outline: none; box-sizing: border-box;
  }
  .cfg-search:focus { border-color: var(--accent); }
  .cfg-role { font-size: var(--fs-2); color: var(--muted); background: var(--sunken); border-radius: var(--r-pill); padding: 2px 9px; }
  .cfg-body { flex: 1; overflow: auto; padding: 14px 18px 18px; background: var(--sunken); }
  .cfg-card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 16px 20px 4px; }
  /* 同一页签里连着两张卡时中间留 12px（0.82.3）：免费额度页「免费 API 池」与「WorkBuddy 账号」
     两张卡以前直接贴在一起（用户 2026-11-19 截图：「要有间隔。」）。 */
  .cfg-sec > .cfg-card + .cfg-card { margin-top: 12px; }
  /* 卡片标题比弹层标题小一档、比正文重一档（规范 §字：600 是「标题」那一级，700 只给品牌与弹层标题） */
  /* 三选一的分段控件（外观用）：比 select 少一次点击，也比三颗独立按钮更像「同一件事的三个选项」 */
  .seg { display: inline-flex; gap: var(--sp-2); }
  .seg button {
    padding: 6px 14px; border: 1px solid var(--line); border-radius: var(--r-pill);
    background: var(--panel); color: var(--text-2); cursor: pointer; font-size: var(--fs-3);
  }
  .seg button:hover { border-color: var(--accent); color: var(--accent); }
  .seg button.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-deep); font-weight: 600; }
  /* 远程知识源（票 10）：只做本机设置与登录会话，远程目录 / 取用 / 仅远程隐藏由下一票接入。 */
  .cfg-kb-remote-intro { margin: -8px 0 14px; }
  .cfg-kb-remote-line { min-height: 22px; padding-top: 4px; font-size: var(--fs-3); color: var(--text-2); line-height: var(--lh); overflow-wrap: anywhere; }
  .cfg-kb-remote-line.on { color: var(--text); }
  .cfg-kb-remote-line.bad { color: var(--bad); }
  .cfg-kb-remote-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .cfg-kb-remote-form { margin-top: 4px; }
  .cfg-kb-remote-form.hidden, .cfg-kb-remote-actions.hidden, .cfg-kb-remote-notice.hidden,
  .cfg-kb-remote-actions .hidden { display: none; }
  .cfg-kb-remote-notice {
    margin: 8px 0 12px; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); font-size: var(--fs-2); line-height: var(--lh);
    color: var(--text-2); overflow-wrap: anywhere; white-space: pre-wrap;
  }
  .cfg-kb-remote-notice.ok { border-color: var(--ok); background: var(--ok-soft); color: var(--ok); }
  .cfg-kb-remote-notice.bad { border-color: var(--bad-line); background: var(--bad-soft); color: var(--bad); }
  /* 远程目录只陈列元数据：标题 / 版本 / 场景数 / 触发词；正文永不进页面。 */
  .cfg-kb-remote-catalog {
    margin: 4px 0 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); font-size: var(--fs-2); line-height: var(--lh); color: var(--text-2);
  }
  .cfg-kb-remote-catalog.hidden { display: none; }
  .cfg-kb-remote-catalog-head { color: var(--text); font-weight: 600; overflow-wrap: anywhere; }
  .cfg-kb-remote-catalog-note { margin-top: 4px; color: var(--muted); overflow-wrap: anywhere; }
  .cfg-kb-remote-catalog-note.bad { color: var(--bad); }
  .cfg-kb-remote-packs {
    list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px;
    max-height: 260px; overflow: auto; overscroll-behavior: contain;
  }
  .cfg-kb-remote-pack { padding-top: 6px; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
  .cfg-kb-remote-pack:first-child { padding-top: 0; border-top: 0; }
  .cfg-kb-remote-pack-name { color: var(--text); font-weight: 600; }
  .cfg-kb-remote-pack-meta, .cfg-kb-remote-pack-triggers { color: var(--muted); }
  .cfg-kb-remote-check { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-3); color: var(--text); cursor: pointer; }
  .cfg-kb-remote-check input { margin: 0; }
  .cfg-kb-remote-only-hint { margin-top: 6px; font-size: var(--fs-2); color: var(--muted); line-height: var(--lh); }
  dialog.cfg-kb-remote-dialog {
    width: min(460px, 92vw); padding: 0; border: 1px solid var(--line); border-radius: var(--r-lg);
    background: var(--panel); color: var(--text); box-shadow: var(--shadow-pop);
  }
  dialog.cfg-kb-remote-dialog::backdrop { background: var(--scrim); overflow: hidden; overscroll-behavior: contain; }
  dialog:modal { overscroll-behavior: contain; }
  .cfg-kb-remote-dlg-head { padding: 16px 20px 0; }
  .cfg-kb-remote-dlg-head h2 { margin: 0; font-size: var(--fs-4); font-weight: 600; color: var(--text); }
  .cfg-kb-remote-dlg-body { padding: 10px 20px 4px; font-size: var(--fs-3); line-height: var(--lh); color: var(--text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
  .cfg-kb-remote-dlg-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 14px 20px 18px; }
  .cfg-card h3 { margin: 0 0 16px; font-size: var(--fs-4); font-weight: 600; color: var(--text); }
  /* 多套模型配置（0.80.0）：一张小清单钉在卡片最上面 —— 「现在用的是哪套、还能切到哪套」一眼看到，
     不用在模板 / 地址 / 模型 / key 四行里自己拼。整行可点 = 切到那套。 */
  .cfg-profiles { margin: 0 0 14px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--r); background: var(--sunken); }
  .cfg-profiles-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--fs-2); color: var(--text-2); font-weight: 600; }
  .cfg-profiles .tip { margin-top: 6px; }
  .cfg-profiles .p-list { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
  .cfg-profiles .p-empty { color: var(--faint); font-size: var(--fs-2); padding: 2px 0 4px; line-height: var(--lh); }
  .cfg-profiles .p-row, .cfg-model-dlg .p-row {
    display: flex; align-items: center; gap: 8px; padding: 6px 10px; border: 1px solid var(--line);
    border-radius: var(--r); background: var(--panel); cursor: pointer; font-size: var(--fs-2); color: var(--text-2);
  }
  .cfg-profiles .p-row:hover, .cfg-model-dlg .p-row:hover { border-color: var(--accent); }
  .cfg-profiles .p-row.cur { border-color: var(--accent); background: var(--accent-soft); }
  .cfg-profiles .p-dot, .cfg-model-dlg .p-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
  .cfg-profiles .p-row.cur .p-dot { background: var(--accent); }
  .cfg-profiles .p-name, .cfg-model-dlg .p-name { flex: none; max-width: 190px; font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cfg-profiles .p-meta, .cfg-model-dlg .p-meta { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .cfg-profiles .p-key, .cfg-profiles .p-eff { flex: none; color: var(--faint); }
  .cfg-profiles .p-cur { flex: none; color: var(--accent-deep); font-weight: 600; }
  .cfg-profiles .p-row .erp-link { flex: none; }
  /* 0.82.1：照 DSH 的「＋ 添加模型提供商」—— 清单底下一条虚线条；点开是一张服务商清单。
     添加中隐藏这颗按钮，换成一行「正在添加 … 取消」；挑服务商那张表自己滚，别把卡片撑爆。
     0.85.2（用户：「这个修改改成弹出窗」）：清单留在设置页，挑服务商那张表和「正在添加」那行
     跟着表单一起搬进模型配置窗 —— 所以那两块的行样式下面还要在 .cfg-model-dlg 里有一份。 */
  .cfg-profiles .cfg-add {
    display: block; width: 100%; margin-top: 8px; padding: 8px 10px; text-align: center;
    border: 1px dashed var(--line-strong); border-radius: var(--r); background: transparent;
    color: var(--text-2); font: inherit; font-size: var(--fs-2); cursor: pointer;
  }
  .cfg-profiles .cfg-add:hover { border-color: var(--accent); color: var(--accent); }
  .cfg-profiles .cfg-add:disabled { opacity: .45; cursor: default; }
  .cfg-profiles .cfg-add:disabled:hover { border-color: var(--line-strong); color: var(--text-2); }
  /* 模型配置窗（0.85.2）：设置页里那张表搬进来后就住在这扇窗里。窗只有 560 宽（照 0.41.0 登录式表单
     那档），标签列比设置页的 148 窄一档，输入框才留得下字；挑服务商那张表给个固定高度自己滚。 */
  .cfg-model-dlg { width: min(560px, 100%); }
  .cfg-model-dlg .erp-row > label { width: 110px; }
  .cfg-model-dlg .p-picker {
    padding: 2px; display: flex; flex-direction: column; gap: 4px;
    max-height: 300px; overflow: auto; border: 1px solid var(--line); border-radius: var(--r); background: var(--panel);
  }
  .cfg-model-dlg .cfg-add-hint { display: flex; align-items: center; gap: 8px; margin: 0 0 12px;
    font-size: var(--fs-2); color: var(--accent-deep); }
  #cfgAddHint.hidden, #cfgProfilePicker.hidden, #cfgProfileAdd.hidden, #cfgEditor.hidden, #cfgFreeNote.hidden { display: none; }
  /* 免费池（0.85.1）：点「免费池」那行时只摆这句说明 + 去免费额度的入口，不再画地址/型号/key 四行。 */
  .cfg-free-note { margin: 0 0 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); color: var(--text-2); font-size: var(--fs-2); line-height: var(--lh); }
  .cfg-free-note b { color: var(--text); }
/* 免费额度（0.82.0）：参与轮换的开关、关掉那家整行变灰、填 key 时整行折下去一行输入框 */
.cfg-profiles .p-row.off { opacity: .5; }
/* 「展开未填Key模型」（0.84.5 起叫这个名字）：单独一行，不是某一家的操作，所以不挤在 p-row 里 */
.cfg-profiles .p-list .free-more { align-self: flex-start; margin: 6px 2px 0; color: var(--accent); font-size: var(--fs-2); }
.cfg-profiles .p-row.free-editing { flex-wrap: wrap; }
.cfg-profiles .free-edit { flex: 1 0 100%; display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.cfg-profiles .free-edit input { flex: 1; min-width: 0; }
.cfg-profiles .free-switch { display: inline-flex; align-items: center; gap: 4px; color: var(--muted); }
.cfg-profiles .p-row .free-check { flex: none; display: inline-flex; align-items: center; }
/* WorkBuddy 账号行里的型号下拉：整行已经挤，给它一个窄宽，长型号下拉自己省略 */
.cfg-profiles .p-row .free-model { flex: none; max-width: 150px; height: 24px; padding: 0 4px; font-size: var(--fs-2);
  border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--text); }
/* 免费源声明推理档位（2026-11-27 P1）：跟型号下拉同款窄 */
.cfg-profiles .p-row .free-effort { flex: none; max-width: 132px; height: 24px; padding: 0 4px; font-size: var(--fs-2);
  border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--text); }
/* 推理档位（2026-11-27 P1）：档位行下面那行「这个模型有哪些档 / 来源」+「不使用档位」勾选 */
.cfg-effort-hint { margin-top: 4px; color: var(--muted); font-size: var(--fs-2); line-height: var(--lh); }
.cfg-effort-hint:empty { display: none; }
.cfg-effort-off { display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; color: var(--muted); font-size: var(--fs-2); cursor: pointer; }
.cfg-effort-off input { margin: 0; }
/* 型号勾选（1.1.7，用户：「这个地方加个勾选，这个地方只显示已经勾选的模型」）：
   折在免费源 / 账号那一行下面的一张多选面板。行内的输入框样式（flex:1）不能套到复选框上，
   所以面板里的 input 收回 flex:none；型号名字长，按两列自然折行，面板自己限高滚动。 */
.cfg-profiles .free-edit.pick-panel {
  flex-wrap: wrap; align-items: center; gap: 2px 16px; max-height: 168px; overflow: auto;
  padding: 6px 8px; border: 1px solid var(--line); border-radius: var(--r); background: var(--sunken);
}
.cfg-profiles .pick-panel .pick-item {
  flex: none; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  color: var(--text-2); font-size: var(--fs-2); cursor: pointer;
}
.cfg-profiles .pick-panel .pick-item:hover { color: var(--text); }
.cfg-profiles .pick-panel input[type="checkbox"] { flex: none; width: auto; min-width: 0; margin: 0; }
.cfg-profiles .pick-panel .pick-acts { flex: none; display: inline-flex; gap: 10px; margin-left: auto; }
  .cfg-card .erp-row > label { width: 148px; }
  /* 0.48.5：标签那 7px 顶部内边距是给「输入框」留的（输入框里的字也从 7px 起）。
     内容第一行不是输入框时 —— 一颗按钮 / 一串卡片 / 一行空态字 —— 照 7px 压下去，
     标签就和右边第一行错开（客户 2026-11-16 截图：「本机的场景」那行标签比右边的字低 7px，
     整行看着都不齐）。这两行改成「按内容的第一行对齐」：
     · 空态 / 「正在读…」是 12.5px 字、行高 1.6 → 标签也 0 内边距 + 行高 1.6，两行字顶平；
     · 清单里是卡片时，卡片自己还有 1px 边 + 10px 内边距，标签再补回 17px 才对得上卡片标题。 */
  .cfg-card .erp-row.text-first > label { padding-top: 0; line-height: var(--lh); }
  .cfg-card .erp-row.text-first:has(.scene-row) > label { padding-top: 17px; }
  /* 0.49.0：本机场景改紧凑列表后，卡片没了，第一行字落在「1px 边 + 6px 内边距 + 行内偏移」之后 ≈ 9px，
     标签补到 7px 才和它平（实测 8px 差 1px，见 00、DSH助手\temp\ui-measure\list-collapsed.png）。 */
  .cfg-card .erp-row.text-first:has(.scene-item) > label { padding-top: 7px; }
  /* 按钮行（「上传知识包」）：34px 高的按钮里，字在 +6px；标签按 20px 行高要 4px 才和按钮字平。 */
  .cfg-card .erp-row.btn-first > label { padding-top: 4px; }
  /* 2026-11-17：桌面占用那行右边第一行是一枚徽标（19px 的行内字），不是 34px 的输入框 ——
     7px 的输入框补偿把它压低了 7px，标签看着比「空着（没人占用）」低一截（用户截图点出来的）。
     徽标行按行心对齐：标签 0 内边距，实测两行中心差 0.1px。 */
  .cfg-card .erp-row.badge-first > label { padding-top: 0; }
  .cfg-card .erp-row:last-child { margin-bottom: 12px; }
  .cfg-card .erp-row input[type=text], .cfg-card .erp-row input[type=password],
  .cfg-card .erp-row input[type=number], .cfg-card .erp-row select {
    width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: var(--r); font-size: var(--fs-3);
    background: var(--panel); color: var(--text); box-sizing: border-box;
  }
  .cfg-num { display: flex; align-items: center; gap: 8px; }
  .cfg-num input, .cfg-num select { width: 100px !important; flex: none; }
  .cfg-num .erp-hint { flex: none; }
  /* 模型名：一个下拉，只列这一家能给出的型号（0.82.2 起没有占位项、没有「自定义…」、没有手填框） */
  .cfg-model-pick { flex: 1 1 auto; min-width: 0; }
  /* 值的落脚处（#cfgModel）永远收着：这个文件没有全局 .hidden，所以自己钉一遍，连 hidden 属性也认 */
  #cfgModel.hidden, #cfgModel[hidden] { display: none; }
  .cfg-card .erp-hint { font-size: var(--fs-2); }
  .cfg-card .erp-mini { padding: 7px 12px; font-size: var(--fs-3); }
  /* 同一行里的输入框和小按钮等高（对齐基线比各自 padding 更稳）。
     0.85.2：这张表搬进模型配置窗后也照这套来 —— .cfg-card 的选择器盖不到窗里，
     少了下面这份，「获取模型」「保存/取消」会被 .erp-inline > * 的 flex:1 拉成一根竖排字。 */
  .cfg-card .erp-inline > input, .cfg-card .erp-inline > select,
  .cfg-model-dlg .erp-inline > input, .cfg-model-dlg .erp-inline > select { height: 34px; }
  .cfg-card .erp-inline > .erp-mini, .cfg-model-dlg .erp-inline > .erp-mini { height: 34px; padding: 0 12px; }
  /* 一行里「输入框 + 按钮」的按钮不该被拉满（.erp-inline > * 默认 flex: 1） */
  .cfg-card .erp-inline > .erp-mini, .cfg-card .erp-inline > .erp-badge,
  .cfg-card .erp-inline > .erp-link,
  .cfg-model-dlg .erp-inline > .erp-mini, .cfg-model-dlg .erp-inline > .erp-badge,
  .cfg-model-dlg .erp-inline > .erp-link { flex: none; white-space: nowrap; }
  .cfg-card .erp-inline > .erp-badge, .cfg-model-dlg .erp-inline > .erp-badge { margin-right: 4px; }
  /* 场景清单卡片（0.38.0）：知识包收件箱那几行走这套卡片样式。
     设置页「已有场景技能」用下面 .scene-list.plain 的紧凑列表（0.49.0）。 */
  .scene-list { display: flex; flex-direction: column; gap: 8px; }
  .scene-row {
    border: 1px solid var(--line); border-radius: var(--r); background: var(--panel);
    padding: 10px 12px;
  }
  .scene-row .head { display: flex; align-items: center; gap: 8px; }
  .scene-row .name { font-weight: 600; font-size: var(--fs-3); font-family: var(--mono); }
  .scene-row .steps { font-size: var(--fs-2); color: var(--muted); }
  .scene-row .grow { flex: 1; }
  .scene-row .desc { font-size: var(--fs-3); color: var(--text-2); margin-top: 5px; }
  .scene-row .meta { font-size: var(--fs-2); color: var(--muted); margin-top: 4px; }
  .scene-row .meta code { font-family: var(--mono); }
  /* 本机场景清单（0.38.0；0.49.0 改成紧凑列表 + 点开看明细）：
     以前一行把说明 / 触发词 / 出处全摊开，两个场景就占满一屏（客户 2026-11-16：「明细太多了，做成列表」）。
     现在一行只留「名字 + 一句话（截断）+ 状态 + 停用/删除」，明细收在行下面，点行展开。
     收件箱（知识包）仍是卡片式 .scene-row —— 那是「待处理的包」，一件一卡说得清。 */
  .scene-list.plain {
    display: block; border: 1px solid var(--line); border-radius: var(--r);
    background: var(--panel); overflow: hidden;
  }
  /* 场景多了要能翻页 + 能搜（2026-11-18 客户：「场景列表做成分页，然后可以检索」）：
     一个知识包就带十几个场景，一屏摊不下。工具条摆在清单上面（检索 / 共几个 / 上一页 · 第 x / y 页 ·
     下一页 / 每页几条）—— 翻页和检索始终在看得见的地方，不用先把一长串场景拖到底才找得到。
     清单本身**不再**单独限高滚动：一屏里只留一层滚动（设置页自己的），别叠一层套一层。 */
  .scene-bar { display: flex; align-items: center; gap: var(--sp-3); flex-wrap: wrap; margin-bottom: var(--sp-2); }
  /* 按来源筛选（2026-11-26）：知识包 / 会话技能（人存的）/ 会话沉淀（自己记的）。 */
  .scene-origin { display: inline-flex; align-items: center; gap: var(--sp-1); flex-wrap: wrap; }
  .scene-origin button.on { color: var(--accent); border-color: var(--accent-soft); background: var(--accent-soft); font-weight: 600; }
  /* 到限自动归档（2026-11-26）：三个勾选 + 两个期限，两行都从 .ctl 左缘起，跟「存放地址」对齐。
     规范 §表单：同一行控件等高 34px（靠 height/min-height 钉，不靠各自 padding 猜）——
     勾选行实测只有 22.39px，比上下两行矮 12px，行距一眼看得出来不匀，所以这里钉 34。
     勾选框自带的 UA margin 是 3px 3px 3px 4px，会让它比左侧文字/输入框右移 4px，一并清零。 */
  .archive-origins { display: flex; align-items: center; gap: var(--sp-4); flex-wrap: wrap; min-height: 34px; margin: 0; padding: 0; }
  .archive-origins label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: var(--text-2); margin: 0; }
  .archive-origins input { cursor: pointer; margin: 0; }
  .ttl-inputs { display: flex; align-items: center; gap: 6px; min-height: 34px; color: var(--muted); font-size: var(--fs-2); flex-wrap: wrap; }
  /* 这一行里的数字框要窄：外层 .cfg-card .erp-row input[type=number] 是 width:100%，特异性更高，必须照着压回去。 */
  .cfg-card .erp-row .ttl-inputs input[type=number] { width: 72px; flex: none; padding: 4px 8px; text-align: center; }
  .ttl-inputs input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .ttl-inputs .ttl-sep { color: var(--faint); }
  #cfgSceneBar[hidden] { display: none; }
  #cfgKbBar[hidden] { display: none; }
  #cfgScenePager[hidden] { display: none; }
  #cfgKbPager[hidden] { display: none; }
  /* 知识包明细的键比场景长（「已装版本」「zip 文件」），40px 的通用宽度会折行，这里单独放宽。 */
  .scene-kv.wide .k { width: 64px; }
  .scene-search {
    flex: 1 1 220px; min-width: 160px; height: 34px; padding: 0 10px;
    border: 1px solid var(--line); border-radius: var(--r); background: var(--panel);
    color: var(--text); font-size: var(--fs-3);
  }
  .scene-search:focus { border-color: var(--accent); outline: none; }
  .scene-pager { display: flex; align-items: center; gap: var(--sp-2); flex: none; }
  .scene-pager .erp-hint { white-space: nowrap; }
  .scene-pager .erp-mini { padding: 2px 9px; font-size: var(--fs-2); }
  .scene-pager .erp-mini:disabled { color: var(--faint); cursor: default; border-color: var(--line); }
  .cfg-card .erp-row .scene-pager select { width: auto; height: 26px; padding: 2px 6px; font-size: var(--fs-2); }
  .scene-item + .scene-item { border-top: 1px solid var(--line-soft); }
  .scene-item .scene-head {
    display: flex; align-items: center; gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-4); cursor: pointer;
  }
  .scene-item .scene-head:hover, .scene-item.open .scene-head { background: var(--sunken); }
  .scene-item .scene-head:focus-visible { box-shadow: 0 0 0 3px var(--accent-soft); outline: none; }
  /* 展开箭头宽 10、gap 8 —— 明细左缘 = 行内边距 12 + 10 + 8，和名字那一列对齐。 */
  .scene-item { --scene-caret: 10px; }
  .scene-caret { flex: none; width: var(--scene-caret); font-size: var(--fs-2); line-height: 1; color: var(--faint); }
  .scene-item.open .scene-caret { color: var(--accent); }
  .scene-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--sp-1); }
  .scene-title { display: flex; align-items: baseline; gap: var(--sp-2); min-width: 0; }
  .scene-name {
    font-family: var(--mono); font-size: var(--fs-3); font-weight: 600; color: var(--text);
    flex: none; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .scene-sub { font-size: var(--fs-2); color: var(--muted); flex: none; }
  .scene-one {
    font-size: var(--fs-3); line-height: var(--lh-tight); color: var(--text-2);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  /* 展开后那句说明在明细里（全文、可换行），头里这行截断的就不必再露 —— 否则同一句出现两遍 */
  .scene-item.open .scene-one { display: none; }
  .scene-item.off .scene-name, .scene-item.off .scene-one { color: var(--muted); }
  .scene-acts { display: flex; align-items: center; gap: var(--sp-2); flex: none; }
  /* 行内动作照规范走 mini 档（.cfg-card .erp-mini 那 7px 内边距是给表单行的，别带进清单） */
  .scene-acts .erp-mini { padding: 2px 9px; font-size: var(--fs-2); }
  .scene-detail {
    display: flex; flex-direction: column; gap: var(--sp-1);
    padding: 0 var(--sp-4) var(--sp-4) calc(var(--sp-4) + var(--scene-caret) + var(--sp-3));
  }
  .scene-desc { font-size: var(--fs-3); line-height: var(--lh); color: var(--text-2); margin: 0 0 var(--sp-1); }
  .scene-kv { display: flex; gap: var(--sp-3); font-size: var(--fs-2); line-height: var(--lh); }
  .scene-kv .k { flex: none; width: 40px; color: var(--muted); }
  .scene-kv .v { flex: 1; min-width: 0; color: var(--text-2); word-break: break-all; }
  .scene-kv .v.mono { font-family: var(--mono); }
  .scene-empty { font-size: var(--fs-3); color: var(--muted); line-height: var(--lh); }
  /* 顶部那条「N 个场景正文打不开」（0.85.9）：以前这条信息只藏在每行的灰胶囊里，
     一屏 73 个全灰、人以为整包装坏了。说清原因 + 只有「这次没读出来」才给重试按钮。 */
  .scene-locks {
    display: flex; align-items: flex-start; gap: var(--sp-3);
    margin: 0 0 var(--sp-3); padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--bad); border-radius: var(--r);
    background: color-mix(in srgb, var(--bad) 8%, transparent);
  }
  .scene-locks-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .scene-locks-main b { font-size: var(--fs-3); color: var(--text); font-weight: 600; }
  .scene-locks-why { font-size: var(--fs-2); line-height: var(--lh); color: var(--text-2); word-break: break-word; }
  .scene-locks-why.mono { font-family: var(--mono); color: var(--muted); }
  /* 定时任务（0.70.0 有页面；0.72.0 搬成侧栏独立一页；0.73.0 照 DSH 换成
     「状态页签 + 搜索」左列表 + 右详情抽屉：列表只负责看和挑，改参数 / 看历史 /
     暂停启动 / 新建都在右边，改一半能「放弃」。状态色沿用全站 ok / bad / busy 语义。 */
  .sched-panel { width: min(1000px, calc(100vw - 40px)); height: min(780px, 92vh); }
  .sched-bar { display: flex; align-items: center; gap: 10px; padding: 10px 18px; border-bottom: 1px solid var(--line); }
  .sched-bar .grow { flex: 1; }
  .sched-tabs { display: flex; gap: 2px; flex: none; }
  .sched-tabs button {
    padding: 5px 10px; border: 0; background: none; border-radius: var(--r-sm);
    font: inherit; font-size: var(--fs-2); color: var(--muted); cursor: pointer;
  }
  .sched-tabs button:hover { background: var(--sunken); color: var(--text-2); }
  .sched-tabs button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .sched-tabs .n { margin-left: 4px; font-weight: 400; opacity: .75; }
  .sched-q {
    flex: 0 1 260px; min-width: 120px; height: 30px; padding: 0 10px;
    border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel);
    color: var(--text); font: inherit; font-size: var(--fs-2);
  }
  .sched-q:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .sched-body { flex: 1; min-height: 0; display: flex; }
  /* 0.74.0：详情抽屉「没选中就收起」。收起时列表铺满整页（.sched-detail 宽度 0、不占位），
     点一条才摊开 —— 列表 360 / 详情吃掉剩下的；再点同一条或抽屉右上 ✕ 收回去。
     抽屉用 opacity + 轻平移过渡（宽度不参与过渡：布局一变就重排，过渡只会闪）。 */
  .sched-body.detail-open .sched-side { flex: 0 0 360px; }
  .sched-side {
    flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; min-height: 0;
    border-right: 1px solid var(--line); background: var(--sunken);
  }
  @media (max-width: 880px) { .sched-body.detail-open .sched-side { flex: 0 0 260px; } }
  .sched-list { flex: 1; min-height: 0; overflow: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .sched-item {
    border: 1px solid var(--line); border-radius: var(--r); background: var(--panel);
    padding: 8px 10px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; min-width: 0;
  }
  .sched-item:hover { border-color: var(--line-strong); }
  .sched-item:focus-visible { outline: none; box-shadow: 0 0 0 3px var(--accent-soft); }
  .sched-item.sel { border-color: var(--accent); box-shadow: inset 3px 0 0 var(--accent); }
  .sched-item.off { background: var(--sunken); }
  .sched-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .sched-head .grow { flex: 1; }
  .sched-badge {
    flex: none; font-size: var(--fs-1); padding: 1px 6px; border-radius: 999px;
    background: var(--accent-soft); color: var(--accent); font-weight: 600;
  }
  .sched-badge.routine { background: var(--sunken); color: var(--muted); }
  .sched-name {
    font-family: var(--mono); font-size: var(--fs-3); font-weight: 600; color: var(--text);
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sched-tag { flex: none; font-size: var(--fs-1); padding: 1px 6px; border-radius: 999px; background: var(--sunken); color: var(--muted); }
  .sched-tag.on { background: var(--ok-soft); color: var(--ok); }
  .sched-tag.bad { background: var(--bad-soft); color: var(--bad); }
  .sched-tag.run { background: var(--warn-soft); color: var(--busy); }
  .sched-one {
    font-size: var(--fs-2); line-height: var(--lh-tight); color: var(--text-2);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sched-meta { font-size: var(--fs-1); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 收起态：宽度 0、不占位、不可见；.open 才摊开（见上面 .sched-body 那段的 0.74.0 注释） */
  .sched-detail {
    flex: 0 0 0; width: 0; min-width: 0; overflow: hidden; padding: 0;
    display: flex; flex-direction: column; gap: 10px;
    opacity: 0; transform: translateX(10px);
    transition: opacity var(--dur-2) ease, transform var(--dur-2) ease;
  }
  .sched-detail.open { flex: 1 1 auto; padding: 14px 18px 16px; opacity: 1; transform: none; overflow: auto; }
  .sched-dhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .sched-dhead .grow { flex: 1; }
  .sched-dtitle { font-family: var(--mono); font-size: var(--fs-4); font-weight: 600; color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sched-drow { display: flex; align-items: flex-start; gap: 10px; }
  .sched-drow > label { flex: none; width: 72px; padding-top: 6px; font-size: var(--fs-2); color: var(--muted); }
  .sched-drow > .ctl { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
  .sched-drow > .ctl > input, .sched-drow > .ctl > select, .sched-drow > .ctl > textarea { width: 100%; }
  .sched-box {
    border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel);
    padding: 8px 10px; font-size: var(--fs-3); line-height: var(--lh); color: var(--text-2);
    white-space: pre-wrap; word-break: break-word; max-height: 128px; overflow: auto;
  }
  .sched-ro { padding-top: 6px; font-size: var(--fs-3); line-height: var(--lh); color: var(--text-2); }
  .sched-actions { display: flex; align-items: center; gap: 8px; }
  .sched-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .sched-line .erp-hint { display: inline-flex; align-items: center; gap: 4px; }
  .sched-line > input, .sched-line > select { width: auto; flex: 0 0 auto; }
  .sched-line .sched-num { width: 62px; }
  .sched-line > input[data-f="at"] { width: 82px; }
  /* 什么时候跑（0.100.0）：频率一行，下面两组「哪几天 / 几点」各占一块，胶囊可多选。
     用淡底块把「条件」和「时间点」分开（用户 2026-11-24：「前面是一组，时间点做一组」）。 */
  .sched-cad { display: flex; flex-direction: column; gap: 8px; }
  .cgroup {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    padding: 7px 9px; border: 1px solid var(--line-soft); border-radius: var(--r-sm); background: var(--sunken);
  }
  .cgroup-cap { flex: none; font-size: var(--fs-2); color: var(--muted); margin-right: 2px; }
  .chiprow { display: flex; flex-wrap: wrap; gap: 5px; }
  .chip {
    height: 26px; min-width: 44px; padding: 0 9px; cursor: pointer;
    border: 1px solid var(--line); border-radius: var(--r-pill); background: var(--panel);
    font-size: var(--fs-2); color: var(--text-2); font-family: inherit;
  }
  .chip.mday { min-width: 30px; padding: 0 5px; }
  .chip.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .chip:hover { border-color: var(--accent); }
  .quickrow { display: flex; flex-wrap: wrap; gap: 8px; font-size: var(--fs-2); }
  .qlink {
    padding: 0; border: 0; background: none; cursor: pointer; font: inherit;
    color: var(--accent); text-decoration: underline dotted;
  }
  .qnote { font-size: var(--fs-2); color: var(--muted); }
  /* 同一行的控件必须等高（设计规范 §表单：34px，靠 height 钉住，不靠各自 padding 猜）——
     实测下拉 35 / 输入 33 / 按钮 27 挨在一起，肉眼就是散的；按钮也不能用胶囊圆角（规范：按钮 8/6，胶囊只给标签和开关）。 */
  .sched-line > select, .sched-line > input, .sched-line > .btn { height: 34px; }
  .sched-line > .btn { padding: 0 10px; border-radius: var(--r-sm); }
  .sched-line > select[data-f="routinePick"] { flex: 1 1 220px; min-width: 0; }
  /* 手动填路径那一格单独占一行（.sched-drow > .ctl > input 够不到这一层嵌套），跟上面那行同宽；
     它是下拉的备选，不算同一行 —— 按「同一格里的相邻控件」留 8px（实测之前是 0，两行贴着像一行被劈开） */
  .sched-drow > .ctl > [data-f="routineBox"] > input { width: 100%; height: 34px; margin-top: 8px; }
  .tip.warn > .nstate { margin-top: 6px; }
  .tip.warn .btn { height: 28px; margin-left: 6px; border-radius: var(--r-sm); vertical-align: middle; }
  .tip code { font-size: var(--fs-2); }
  .sched-drow > .ctl > .sched-line > input[data-f="name"] { flex: 1 1 160px; width: auto; }
  .sched-modes { display: flex; align-items: center; gap: var(--sp-4); font-size: var(--fs-2); color: var(--text-2); flex-wrap: wrap; }
  .sched-modes label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
  /* 本文件没有全局 .hidden（见 0.47.0 那条注释）—— 这一页的容器与抽屉里的开关自己钉住 */
  #schedPage.hidden, #schedDetail .hidden, #schedNewMask.hidden, #schedNewEdit .hidden { display: none !important; }
  /* 新建窗（0.89.1）：表单从详情抽屉搬进独立弹出窗。抽屉里那几行原来吃浏览器默认控件皮，
     进了窗就得跟其它弹出窗一个样（.erp-row 那套皮），否则同一页两种输入框。 */
  .sched-new-dlg { width: min(620px, 100%); }
  #schedNewEdit .erp-edit-body { padding: 16px 22px 18px; }
  #schedNewEdit input, #schedNewEdit select, #schedNewEdit textarea {
    padding: 7px 9px; border: 1px solid var(--line); border-radius: var(--r); font-size: var(--fs-3);
    background: var(--panel); color: var(--text); box-sizing: border-box;
  }
  #schedNewEdit input:focus, #schedNewEdit select:focus, #schedNewEdit textarea:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); outline: none;
  }
  #schedNewEdit textarea { resize: vertical; min-height: 74px; font-family: var(--mono); font-size: var(--fs-2); }
  #schedNewEdit .sched-drow { margin-bottom: 14px; }
  #schedNewEdit .sched-drow > label { padding-top: 7px; }
  #schedNewEdit .sched-drow > .ctl > .tip { margin: 0; }
  .sched-hist {
    margin-top: 2px; padding-top: 6px; border-top: 1px dashed var(--line-soft);
    display: flex; flex-direction: column; gap: 2px;
  }
  .sched-hist.empty { font-size: var(--fs-2); color: var(--muted); border-top: 0; }
  .sched-hrow {
    font-size: var(--fs-2); color: var(--muted); font-family: var(--mono);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sched-hrow.ok { color: var(--ok); }
  .sched-hrow.bad { color: var(--bad); }
  #skillPage.hidden { display: none; }
  /* 0.47.0：录屏教学草稿页与采集台都靠 .hidden 关 —— 本文件没有全局 .hidden 规则，
     .erp-mask 的 display:flex 会压过它，不自己钉住就「关不掉」（0.42.0 起 recPage 一直有这个毛病）。 */
  #recPage.hidden { display: none; }
  #skillPage .erp-edit-body { min-height: 250px; }
  @media (max-width: 720px) {
    .erp-row { flex-direction: column; gap: 6px; }
    .erp-row > label { width: auto; text-align: left; padding-top: 0; }
  }

  /* ================= 小窗（0.28.0） =================
   * agent 开始点/打字时，壳子把窗口缩成 380×250 贴到屏幕边上（installer\shell\Program.cs）。
   * 这里只负责「小窗里显示什么」：状态点 + 当前动作 + 最近一句话 + 贴边/透明度控件。
   * 小窗是独立版面，不套大窗口的 860px 居中留白（规范 §落位）。
   */
  #mini { display: none; }
  html.compact #app { display: none; }
  html.compact body { background: var(--panel); }
  html.compact #mini {
    display: flex; flex-direction: column; height: 100vh;
    background: var(--panel); border: 1px solid var(--line); border-radius: var(--r-lg); overflow: hidden;
  }
  .mini-head {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    border-bottom: 1px solid var(--line-soft); cursor: grab; user-select: none; flex: none;
  }
  .mini-head:active { cursor: grabbing; }
  .mini-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); flex: none; }
  .mini-dot.busy { background: var(--busy); animation: mini-pulse 1s ease-in-out infinite; }
  @keyframes mini-pulse { 50% { opacity: .35; } }
  .mini-title { font-weight: 600; font-size: var(--fs-3); color: var(--text); flex: none; }
  .mini-step { font-size: var(--fs-2); color: var(--muted); flex: none; }
  .mini-grow { flex: 1; min-width: 0; }
  .mini-body {
    flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center;
    gap: 6px; padding: 8px 14px; overflow: hidden;
  }
  .mini-act {
    font-size: var(--fs-3); font-weight: 600; color: var(--accent); line-height: var(--lh-tight);
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    word-break: break-all;
  }
  .mini-act.idle { color: var(--muted); font-weight: 600; }
  .mini-text {
    font-size: var(--fs-4); line-height: var(--lh); color: var(--text);
    display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden;
    word-break: break-word;
  }
  .mini-foot {
    display: flex; align-items: center; gap: 6px; padding: 7px 10px;
    border-top: 1px solid var(--line-soft); flex: none;
  }
  /*
   * 小窗输入（0.35.0）：小窗原来只能看、不能说话 —— 用户 2026-11-15 问「小窗模式没有输入窗口」。
   * 这一行是打字入口，右边那颗麦克风走语音（听写由壳子做，见 installer\shell\Program.cs）。
   */
  /*
   * 1.1.42：按钮**并进输入框**（人 2026-11-26 在 380×250 的小窗上圈住麦克风 + 发送两颗：
   * 「可以这两个按钮融入到会话框去，不遮挡文字就行」）。所以输入这行不再是「一个框 + 框外两颗钮」，
   * 而是一条带边框的胶囊：左边是输入区，右边贴三颗图标钮（📎 / 麦克风 / 停止 / 发送）。
   * 输入区 flex:1 先占位、按钮排在它后面 —— 永远不叠在字上；窗口再窄也只缩输入区。
   */
  .mini-input { padding: 6px 10px; border-top: 1px solid var(--line-soft); flex: none; }
  /*
   * 1.1.43：附件也要在**同一个框里**（人 2026-11-26 贴完图再说一句：「也应该和展开一样，把附件框进来」）。
   * 大窗那张输入卡一直是「附件在上、输入行在下、一圈边框包着」，小窗 1.1.42 却把附件条放在框外面。
   * 现在的结构：.mini-input > .mini-card（唯一那圈边框）里放 #miniAttach + .mini-box。
   * 没有附件时它就是 1.1.42 那颗胶囊；有附件时上沿自己长高、圆角从 pill 收成卡片圆角。
   */
  /*
   * 1.1.46：圆角一律用 --r-lg（10px）—— 跟大窗 #composer .cbox / .queue-card 同一个半径。
   * ⚠ 1.1.43/1.1.44 这里写的是 --r-md，而本文件**没有定义 --r-md**（只有 --r-sm/--r/--r-lg/--r-pill）：
   * 无效的 var() 会让整条声明作废、圆角掉成 0 —— 所以有附件、有排队时小窗那个框是**方角**的。
   * 人 2026-11-26 第三次说「小窗的会话框也要圆角。怎么都要一遍一遍说啊，你自己比对一下。」就是这一处。
   */
  .mini-card {
    display: flex; flex-direction: column; min-width: 0;
    border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--panel);
  }
  .mini-card:focus-within { border-color: var(--accent); box-shadow: var(--focus); }
  .mini-box {
    display: flex; align-items: center; gap: 2px; min-width: 0;
    padding: 2px 3px 2px 0;
  }
  .mini-box input {
    flex: 1; min-width: 0; height: 26px; padding: 0 10px; font-size: var(--fs-3);
    border: 0; background: transparent; color: var(--text);
  }
  /*
   * 1.1.47：输入框**自己不许再画一圈**（人 2026-11-26 在 367×250 的真窗口上圈出来：「文本输入框也多了 2 条线」）。
   * 那 2 条线的来源不是我们的边框：全局第 125 行的「input:focus-visible { outline:none; box-shadow: var(--focus) }」
   * 会给拿焦的输入框叠一圈「0 0 0 3px rgba(91,140,255,.32)」—— 左边和下边正好压在卡片自己的边框上（看不出来），
   * 上边和右边就露成两条线。大窗早在 0.51 就用「#input:focus { border:none; box-shadow:none }」关掉了，小窗只写了
   * outline: none（挡不住 box-shadow），所以人看到的是「小窗比大窗多一圈」。
   * ⚠ 必须连 :focus-visible 一起写：文本输入框用鼠标点进去也算 focus-visible（Chromium 实测），
   *   只写 :focus 不够。
   */
  .mini-box input:focus,
  .mini-box input:focus-visible { outline: none; box-shadow: none; }
  /* 并进胶囊后，这几颗不再画自己的底和边框（否则像在胶囊里塞了几个小方块） */
  .mini-box .mini-btn { border-color: transparent; background: transparent; }
  .mini-box .mini-btn:hover { border-color: transparent; background: var(--sunken); color: var(--accent); }
  /* 停止在胶囊里也要一眼看见（0.50.2 的原意），但别再套一圈红框 */
  .mini-box .mini-btn.mini-stop { border-color: transparent; background: var(--bad-soft); }
  .mini-box .mini-btn.mini-stop:hover { border-color: transparent; background: var(--bad-soft); color: var(--bad); }
  /*
   * 小窗里的排队条（1.1.42）：大窗那张排队卡在 #app 里，缩窗就整块藏掉了 —— 人 2026-11-26 的原话是
   * 「小窗也不能和大窗一样有排队信息哪些功能」。这里照同一套口径重画一条**窄版**：一行「N 条排队消息」
   * 当标题（点一下折叠），展开后每条一行：序号 + 摘要 + 改 / 删 / 插话 —— 三颗钮走的是同一套事件委托，
   * 所以「改」照样搬回小窗那格、「删」照样不发出去。
   * 行多时在这一条里自己滚（max-height 卡死）：250px 的小窗，别让排队把输入行顶出去。
   * 1.1.44：**和输入框一样宽、贴着它**（人接着一句：「排队信息和会话框一样大。贴着会话框。要和展开一致啊。」）——
   * 所以它搬进 .mini-input 里面，跟 .mini-card 同一圈左右边距、上圆角自带、margin-bottom:-1px 让两道边框重合成
   * 一条发丝线，同时把输入卡的上圆角抹平（.mini-queue:not([hidden]) + .mini-card）。这就是大窗那张卡的口径
   * （见 .queue-card / #composer.has-queue），只是小一号。
   */
  .mini-queue {
    flex: none; margin-bottom: -1px; background: var(--panel);
    border: 1px solid var(--line); border-radius: var(--r-lg) var(--r-lg) 0 0; overflow: hidden;
  }
  .mini-queue[hidden] { display: none; }
  /* 排队条在的时候，输入卡把上圆角让出来（不然接缝处两个角会露一块） */
  .mini-queue:not([hidden]) + .mini-card { border-top-left-radius: 0; border-top-right-radius: 0; }
  .mini-queue .mq-head {
    display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 10px;
    border: 0; background: transparent; color: var(--muted); font: inherit; font-size: var(--fs-2);
    text-align: left; cursor: pointer;
  }
  .mini-queue .mq-head:hover { color: var(--text-2); }
  .mini-queue .mq-head svg {
    width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .mini-queue .mq-count { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini-queue .q-caret { transition: transform var(--dur-2); }
  .mini-queue[data-open="false"] .q-caret { transform: rotate(-90deg); }
  .mini-queue[data-open="false"] .mq-rows { display: none; }
  .mini-queue .mq-rows { max-height: 84px; overflow-y: auto; }
  .mini-queue .q-row { padding: 3px 10px; gap: 6px; }
  .mini-queue .q-row .q-act svg { width: 14px; height: 14px; }
  /*
   * 大窗贴的附件缩窗后也得看得见（1.1.42）：小窗跟大窗一样收附件（贴图 / 拖进来 / 📎 选），
   * 只是卡片小一号 —— 一列缩略图 + 名字 + ×，横着排，超出就横向滚。
   * 用户 2026-11-26 两句话定的口径：「小窗复制进去图片也看不到了」「这些按道理都应该和大窗一致，
   * 只是大小不一样而已」—— 所以不再有「小窗里不收附件」这条特殊规矩。
   */
  /*
   * 1.1.47：缩略图必须**整块落在 chip 的边框里**（人 2026-11-26：「image 前面的灰色框体超出了下边框」）。
   * 原来 chip 是「padding: 1px 5px」+ 20px 图 + 1px 边框，可 chip 被这行字撑出的内高只有 19px 上下，
   * 20px 的图在 align-items:center 下往上 1.6px、往下 -2.4px —— 真的压出下边框 2.4px（台架量出来的）。
   * 现在：图 18px（+1px 边线、圆角 4px，跟大窗 .ac-thumb 一个长相），chip 上下各留 2px，
   * chip 高 24px、附件条给 3px/2px，29px 的带子正好装下、不裁。
   */
  .mini-attach {
    flex: none; display: flex; align-items: center; gap: 6px; padding: 3px 8px 2px 8px;
    overflow-x: auto; overflow-y: hidden;
  }
  .mini-attach[hidden] { display: none; }
  .mini-attach .ma-chip {
    box-sizing: border-box; flex: none; display: inline-flex; align-items: center; gap: 5px;
    height: 24px; max-width: 190px; padding: 0 6px 0 2px;
    border: 1px solid var(--line); border-radius: var(--r);
    background: var(--sunken); color: var(--text-2); font-size: var(--fs-2);
  }
  /*
   * 1.1.49：缩略图在 chip 里**上下要居中**（人 2026-11-26：「image.png 前面的方框和整个四边框的间距不居中」）。
   * 根因：缩略图外面还包着一层 16×16 的 .ma-icon，而这层只写了 display:inline-flex、**没写 align-items**
   * （默认 stretch）—— 18px 的图被顶在上沿、往下溢出 2px；16px 的 icon 盒在 24px 的 chip 里居中后，
   * 就量出「上 3px、下 1px」。大窗 .ac-icon 一直有 align-items:center，小窗漏了这半句 —— 加上即好，
   * 图在 16px 盒里上下各溢 1px、但在 chip 的内容盒里正好 2 / 2。
   */
  .mini-attach .ma-icon {
    flex: none; display: inline-flex; align-items: center; justify-content: center;
    width: auto; min-width: 16px; height: 16px; color: var(--muted);
  }
  .mini-attach .ma-icon svg {
    width: 16px; height: 16px; fill: none; stroke: currentColor;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  }
  .mini-attach .ma-chip img {
    display: block; box-sizing: border-box; flex: none; width: 18px; height: 18px;
    border-radius: var(--r-sm); border: 1px solid var(--line); background: var(--panel); object-fit: cover;
  }
  .mini-attach .ma-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini-attach .ma-x {
    flex: none; border: 0; background: transparent; color: var(--muted); cursor: pointer;
    padding: 0 2px; font: inherit; line-height: 1;
  }
  .mini-attach .ma-x:hover { color: var(--bad); }
  /* 文件拖到小窗上：跟大窗一样点亮边框，松手就进这条消息 */
  html.compact #mini.drag { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-soft); }
  /*
   * 0.80.1：小窗麦克风不再用 emoji —— 大窗那颗是内联 SVG 线描，小窗却写 🎤，
   * Windows 上 emoji 会掉到别家字体（客户截图里那颗「黑色小方块」就是这么来的），
   * 同一功能两个窗口看着像两个产品。现在两处用同一段 SVG（见 setVoiceUi 的 paintMic）。
   */
  .mini-btn svg {
    display: block; width: 15px; height: 15px; fill: none; stroke: currentColor;
    stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
  }
  .mini-btn.mini-mic { width: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
  .mini-mic.listening { border-color: var(--warn); color: var(--warn); background: var(--warn-soft); }
  /* 置顶（0.85.2）：用户给的图标（上面一横 + 上升箭头）+ 「置顶」两个字，内容居中；
     尺寸和「展开」一致（52×26）。实心图形不走 .mini-btn svg 的线描口径，单独把 fill/stroke 改回来。 */
  .mini-btn.mini-lock { width: 52px; padding: 0; display: inline-flex; align-items: center; justify-content: center; gap: 2px; }
  .mini-btn.mini-lock svg { width: 12px; height: 12px; fill: currentColor; stroke: none; }
  /* 小窗被拖得很小时，正文让位给输入行：先保功能，再保好看。 */
  html.compact.tiny .mini-text { display: none; }
  html.compact.tiny .mini-body { justify-content: flex-end; }
  /* 1.1.42：再小也别把输入行 / 排队条挤出窗口 —— 先收起排队各行、附件那句「一起带上」。 */
  html.compact.tiny .mini-queue .mq-rows,
  html.compact.tiny .mini-attach .ma-hint { display: none; }
  /*
   * 1.1.42：附件条 + 排队条一起出现时，正文那块会被挤到连一行都放不下，字被切一半（380×250 实测
   * 正文只剩 37px、两行各 7–9px）。「放不下一整行就别硬挤」：整行让位，把空间留给当前动作那行。
   * 判定在 fitMini() 里按实测高度做（不加杂项时 250px 的正文照样够 4 行，不该被这条误伤）。
   */
  html.compact.cramped .mini-text { display: none; }
  html.compact.cramped .mini-act { -webkit-line-clamp: 1; }
  .mini-btn {
    flex: none; min-width: 26px; height: 26px; padding: 0 5px; font-size: var(--fs-3); line-height: 1;
    border: 1px solid var(--line); background: var(--sunken); color: var(--muted);
    border-radius: var(--r-sm); cursor: pointer;
  }
  .mini-btn:hover { border-color: var(--accent); color: var(--accent); }
  .mini-btn.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  /* 停止（0.50.2）：小窗里它要一眼看见；按下一次就变灰，别被连点（停止要等服务端把在跑的动作掐掉）
     0.80.2：停止 / 发送都收成图标（方块 / 上箭头），发送是蓝底圆钮 —— 与 DSH 一致，也不再写「发送」「插话」 */
  .mini-btn.mini-stop { border-color: var(--bad-line); color: var(--bad); background: var(--bad-soft); }
  .mini-btn.mini-stop:hover { border-color: var(--bad); color: var(--bad); }
  .mini-btn.mini-stop[disabled] { opacity: .55; cursor: default; }
  .mini-btn.mini-stop,
  .mini-btn.mini-send {
    width: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center;
    border-radius: var(--r-pill);
  }
  .mini-btn.mini-send {
    background: var(--accent); border-color: var(--accent); color: var(--on-accent);
  }
  .mini-btn.mini-send:hover { background: var(--accent-deep); border-color: var(--accent-deep); color: var(--on-accent); }
  .mini-btn.mini-send[disabled] { opacity: .5; cursor: default; }
  .mini-label { font-size: var(--fs-1); color: var(--faint); flex: none; }
  #miniOpacity { width: 64px; flex: none; accent-color: var(--accent); }
  /* 顶栏的小窗按钮：mini 级，别跟「发送」抢视线 */
  .mini-toggle { padding: 3px 10px; font-size: var(--fs-2); flex: none; }
  /* 教学模式（0.40.0）：开着时按钮要一眼看得出来（只有一轮一步一停，别让人以为一直这样） */
  .mini-toggle.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

  /* 录屏教学（0.41.0）：录制中按钮和状态条要显眼 —— 它在看，但一个字都不动 */
  .mini-toggle.rec { border-color: var(--bad-line); color: var(--bad); background: var(--bad-soft); }
  #recBar {
    flex: none;
    max-width: 860px; margin: var(--sp-3) auto 0; padding: var(--sp-2) var(--sp-4); display: flex; gap: var(--sp-3); align-items: center;
    background: var(--bad-soft); border: 1px solid var(--bad-line); border-radius: var(--r-pill);
    font-size: var(--fs-2); color: var(--bad);
  }
  #recBar .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rec-steps { border: 1px solid var(--line); border-radius: var(--r-lg); margin: 12px 0 6px; max-height: 260px; overflow: auto; }
  .rec-steps .none { padding: 12px; font-size: var(--fs-2); color: var(--muted); }
  .rec-step { display: flex; align-items: center; gap: 10px; padding: 7px 12px; border-bottom: 1px solid var(--line-soft); font-size: var(--fs-3); }
  .rec-step:last-child { border-bottom: 0; }
  .rec-step .n { width: 22px; flex: none; text-align: right; color: var(--faint); font-variant-numeric: tabular-nums; }
  .rec-step .act { flex: none; min-width: 74px; color: var(--text-2); }
  .rec-step .who { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
  .rec-step .val { flex: 0 1 200px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .rec-step .tag { flex: none; font-size: var(--fs-2); color: var(--warn); }
  .rec-step.dropped { opacity: .45; }
  .rec-step.dropped .who { text-decoration: line-through; }
  .rec-notes { font-size: var(--fs-2); color: var(--muted); white-space: pre-wrap; margin-bottom: 4px; }
</style>
</head>
<body>
<div id="app">
  <aside id="sidebar">
    <button type="button" id="schedBtn" title="定时任务：到点自动执行；可暂停、查看历史、改参数。">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.6V12l3.1 1.9"/></svg>
      <span>定时任务</span>
    </button>
    <div class="side-top"><button id="newBtn">＋ 新会话</button></div>
    <div id="sessionList"></div>
    <div id="archiveBar"></div>
    <button type="button" id="balanceCard" class="side-balance" hidden title="账户余额（按官方接口查）；点一下重新查">
      <span class="b-main"><span id="balanceAmount" class="b-amount">—</span><span id="balanceDot" class="b-dot" aria-hidden="true"></span></span>
      <span class="b-sub"><span id="balanceWho">账户余额</span></span>
    </button>
    <div class="side-foot"><button id="mcpBtn" title="系统集成：连 ERP / 数据库 / 自研系统（默认只读）">系统集成</button><button id="settingsBtn">设置</button></div>
  </aside>
  <div id="sideSplit" role="separator" aria-orientation="vertical" aria-label="拖动调整侧栏宽度（双击恢复默认）" aria-valuemin="240" aria-valuemax="560" aria-valuenow="240" tabindex="0" title="拖动调整侧栏宽度；双击恢复默认。"></div>
  <main id="main">
    <header id="topbar">
      <!-- 侧栏开关（0.89.x）：一颗图标两用，展开/收起都点它；位置在顶栏最左，和 DSH 同一处 -->
      <button type="button" id="sideToggle" title="收起侧栏（Ctrl+B）" aria-label="收起侧栏" aria-expanded="true">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4"/><path d="M9.4 4.6v14.8"/></svg>
      </button>
      <div class="top-left">
        <span id="runStatus" class="erp-dot"><i></i><span id="runText">待命</span></span>
        <button type="button" id="topInfo" class="top-info" title="点这里打开设置">正在连本机服务……</button>
        <button type="button" id="usageChip" class="usage-chip" hidden title="本会话用量与预计费用（按公开价目估算）；点开看明细和余额。">费用</button>
        <!-- 缩放比例（1.1.27）：0.27.5 起就有七档缩放，但缩放后没有任何读数，人只能靠回忆。
             只在非 100% 时出现，点一下 = Ctrl+0。文字与 title 由 paintZoomChip() 填。 -->
        <button type="button" id="zoomChip" class="usage-chip zoom-chip" hidden title="当前缩放 100%：点一下回到默认（Ctrl+0）">100%</button>
        <!-- 人侧总闸（1.1.21）：点一下 = 「AI 现在不许碰我的键鼠」。绿点=能动，红点「已按住」=动手动作全被拦。
             状态不进 localStorage，只认 /api/health 回的 deskSwitch —— 另一个窗口按住了这里也得跟着红。 -->
        <button type="button" id="deskSwitch" class="desk-switch" aria-pressed="true"
          title="AI 操作桌面：绿点 = 允许操作键鼠；点一下变红点「已按住」，点按、输入、拖放全部拦下（看屏、读文件仍可），再点一下放开。按住状态重启后仍生效。">
          <i aria-hidden="true"></i><span id="deskSwitchText">能动桌面</span>
        </button>
      </div>
      <div class="top-actions">
        <!-- 0.50.1：三颗按「先学、后存」排 —— 分步教学 → 录屏教学 → 存成技能（用户 2026-11-16：
             「存成技能放到录屏教学右边」）；两者都是「把这一遍留下来」，所以挨着 -->
        <button id="teachBtn" class="btn mini-toggle" title="分步教学：你指挥，它一步一停；走完可存成技能。开启后下一轮生效。">分步教学</button>
        <button id="recBtn" class="btn mini-toggle" title="录屏教学：你照平常操作，它只在旁边记录（只读，不点鼠标、不切换窗口）。再点一下停止。">录屏教学</button>
        <button id="skillBtn" class="btn mini-toggle" title="把这条会话里跑通的动作存成场景技能：下次提到触发词，它按场景补齐参数再执行。">存成技能</button>
        <span class="top-sep" aria-hidden="true"></span>
        <button id="miniBtn" class="btn mini-toggle" title="收成贴边小窗：它操作时仍能看见屏幕。">小窗</button>
      </div>
    </header>
    <!-- 版本错配红条（0.86.0 · D1）：客户端与引擎/另一个窗口不是同一版时，启动就能看见。
         平时 hidden；文案由 /api/health 的 versionDrift 给（不是前端自己拼版本号）。 -->
    <div id="verDrift" class="ver-drift" role="alert" hidden></div>
    <!-- 管理员重启（第二纵切）：高权限目标被拦下、UAC 等待、重启后复核都在这一条里说。
         只由 /api/elevation 与 tool_result.elevation 驱动，页面不自己猜权限。 -->
    <div id="elevBar" class="ver-drift elev-bar" role="alert" aria-atomic="true" hidden>
      <span class="grow" id="elevBarText"></span>
      <button type="button" class="btn tiny primary" id="elevBarRestart">以管理员身份重启见行</button>
      <button type="button" class="btn tiny" id="elevBarDismiss">暂不</button>
    </div>
    <div id="usagePop" class="usage-pop" role="dialog" aria-label="用量与费用" hidden></div>
    <div id="progressBar" hidden><span id="progressText" class="grow">待命</span><button type="button" id="allToggle" class="btn tiny" title="执行步骤默认折成一行；点开看每一步，再展开单步的参数、回执与截图。">展开全部</button></div>
    <div id="recBar" hidden><span id="recText" class="grow">录制中…</span><button type="button" id="recStopBtn" class="btn tiny danger" title="停止录制，查看记录的操作。">停下</button></div>
    <!-- 会话内查找（1.1.0 · Ctrl+F）：对话区顶端一条。命中就地包成 <mark>，关掉时全部还原成文本节点。 -->
    <div id="findBar" hidden>
      <span class="find-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/></svg></span>
      <input id="findInput" class="find-input" type="text" placeholder="在会话里查找" spellcheck="false" autocomplete="off" aria-label="在会话里查找">
      <span id="findCount" class="find-count" aria-live="polite"></span>
      <button type="button" id="findPrev" class="btn tiny find-btn" title="上一个（Shift+Enter）">上一个</button>
      <button type="button" id="findNext" class="btn tiny find-btn" title="下一个（Enter）">下一个</button>
      <button type="button" id="findClose" class="btn tiny find-btn" title="关闭（Esc）">关闭</button>
    </div>
    <!-- 代码版本（2.8.0）：只在「这条会话真动过的目录是个 git 仓库」时出现（不是仓库就整条藏起来，不占位）。
         目录从会话历史里认，**没有「选工作目录」这一步** —— 见行不给用户加 DSH 的概念。
         这一条就是他的「刹车」：哪几个文件动了、能不能退回、上一版在哪。 -->
    <div id="gitBox" hidden>
      <button type="button" id="gitBar" class="git-bar" aria-expanded="false" aria-controls="gitPanel">
        <span class="git-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="6.5" cy="6" r="2.5"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="12" r="2.5"/><path d="M6.5 8.5v7M9 6h4a2 2 0 0 1 2 2v1.5"/></svg></span>
        <span id="gitWhat" class="git-what"></span>
        <span id="gitDot" class="git-dot" aria-hidden="true"></span>
        <span id="gitCount" class="git-count"></span>
        <svg class="git-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
      </button>
      <div id="gitPanel" class="git-panel" hidden>
        <div class="git-head">
          <span id="gitWhere" class="git-where"></span>
          <button type="button" id="gitSave" class="btn tiny" title="把现在所有改动提交一版（提交信息自动写，不用你输入）">提交</button>
          <button type="button" id="gitFold" class="btn tiny" title="收起来（要再看点上面那条）">收起</button>
        </div>
        <div id="gitFiles" class="git-files"></div>
        <div id="gitNote" class="git-note" hidden></div>
      </div>
    </div>
    <div id="messages"></div>
    <form id="composer" autocomplete="off">
      <!-- 排队卡（1.1.26，照 DSH）：还没发出去的那几条收成输入卡上方一张小卡，标题行「N 条排队消息」
           点一下就折叠 / 再点展开；每条一行 = 序号 + 摘要 + 改 / 删 / 插话。不先画成气泡。 -->
      <div id="queueBox" class="queue-card" role="group" aria-label="排队的消息" data-open="false" hidden>
        <button type="button" id="queueHead" class="q-head" aria-expanded="false" aria-controls="queueRows">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h10"/></svg>
          <span class="q-count" id="queueCount"></span>
          <svg class="q-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        <div class="q-rows" id="queueRows"></div>
      </div>
      <div class="cbox">
        <div id="queueTip" class="queue-tip" hidden>Ctrl+Enter 插话发送全部排队消息</div>
        <div id="attachList" hidden></div>
        <textarea id="input" rows="1" placeholder="说一件事让它动手，/ 调技能，@ 引用当前页或 PPT 选区，文件拖进来或 Ctrl+V 贴"></textarea>
        <!-- 技能输入（0.75.0）：打斜杠弹出本机能点名的技能（0.87.1 起只列技能，场景不进菜单；和 DSH 的斜杠手势同一套） -->
        <div id="slashMenu" class="slash-menu" role="listbox" aria-label="技能清单" hidden></div>
        <!-- @ 引用当前页（2026-12-07 · P1/P2）：词首的 @ 弹两项 —— 读当前浏览器页 / PPT 选区
             （「标注当前页」2026-12-08 撤了界面入口，改成 agent 技能 web-annotate） -->
        <div id="mentionMenu" class="slash-menu" role="listbox" aria-label="引用：当前页 / PPT 选区" hidden></div>
        <div class="crow">
          <span id="hint">Enter 发送 · Shift+Enter 换行</span>
          <!-- 云端重转（B4）：本地听写出了字但不像话时，拿刚才那段录音再走一次云端转写，整段换掉 -->
          <button type="button" id="voiceRetry" class="erp-link" hidden title="用刚才那段录音再走一次云端转写，整段换掉这次听写的字">云端重转</button>
          <!-- 操作权限胶囊（2026-12-03）：三档。只换**这条会话**，下一步立即生效；
               设置页那一档只定新会话的默认。收紧的档（仅可查看）用 warn 色提醒。 -->
          <button type="button" id="permChip" class="model-chip" title="操作权限：只换这条会话，下一步就生效" aria-haspopup="true" aria-expanded="false">
            <span id="permChipName">完全权限</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
          </button>
          <!-- 聊天内模型切换（0.80.0；0.80.4 照 DSH 收成一颗）：型号 + 推理等级合成一颗胶囊，
               点开是两层面板 —— 第一层「模型 / 推理等级」两行，点进去才是各自的清单。 -->
          <button type="button" id="modelChip" class="model-chip" title="模型与推理等级：只换这条会话，下一轮对话生效" aria-haspopup="true" aria-expanded="false">
            <span id="modelChipName">模型</span>
            <span id="effortChipName">Off</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
          </button>
          <!-- 0.55.0：三颗图标换成内联 SVG 线描（emoji 会掉到别家字体，深浅两套主题下也不一致） -->
          <button type="button" id="fileBtn" class="btn ibtn" title="加文件：选文件，或把文件拖进输入框，或在资源管理器里复制后按 Ctrl+V" aria-label="加文件">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12.6 15 6.6a3.6 3.6 0 0 1 5.1 5.1l-7.4 7.4a5.6 5.6 0 0 1-7.9-7.9l6.9-6.9"/></svg>
          </button>
          <button type="button" id="micBtn" class="btn ibtn" title="语音输入（Ctrl+Alt+Space）" aria-label="语音输入">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9.2" y="3" width="5.6" height="11" rx="2.8"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>
          </button>
          <!-- PPT 页选区（2026-12-07 · P2）：和输入框 @ 菜单第二项同一个入口；点一页、点一段文字插进输入框 -->
          <button type="button" id="pptBtn" class="btn ibtn" title="PPT 页选区：点一页、点一段文字或图表，写进输入框" aria-label="PPT 页选区">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="11.5" rx="2"/><path d="M12 16.5V20M8 20h8"/><path d="m10.2 8.4 4 2.4-4 2.4z"/></svg>
          </button>
          <button type="button" id="stopBtn" class="btn ibtn stop" title="停止这一轮：当前这一步会中断，已完成的操作不会回退。" aria-label="停止" hidden>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7.4" y="7.4" width="9.2" height="9.2" rx="1.8"/></svg>
          </button>
          <button type="submit" id="sendBtn" class="btn primary ibtn send" title="发送（Enter）" aria-label="发送">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5V5M5.6 11.4 12 5l6.4 6.4"/></svg>
            <span class="q-badge" id="sendQueue" hidden>0</span>
          </button>
          <input type="file" id="filePick" multiple hidden>
        </div>
        <!-- 模型 / 推理等级浮层（0.80.0；0.80.4 两层）：内容由 renderModelMenu() 按 view 画，
             向上翻，不占输入卡高度 -->
        <div id="modelMenu" class="model-menu" role="menu" aria-label="模型与推理等级" hidden></div>
        <!-- 权限浮层（2026-12-03）：四档单选 + 工作目录输入框。复用模型浮层的样式。 -->
        <div id="permMenu" class="model-menu" role="menu" aria-label="操作权限" hidden></div>
      </div>
      <!-- 回到底部（0.85.7）：浮在输入卡上沿外面，人往上翻的时候才露（hidden 由 syncJumpBtn 换） -->
      <button type="button" id="jumpBottom" class="jump-bottom" title="跳到最新消息。" aria-label="回到底部" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9.5 12 15.5 18 9.5"/></svg>
      </button>
    </form>
  </main>
</div>

<div id="mini" aria-hidden="true">
  <div class="mini-head" id="miniHead" title="按住这里可以拖动小窗；靠近屏幕边会自动吸附">
    <span class="mini-dot" id="miniDot"></span>
    <span class="mini-title">AI见行</span>
    <span class="mini-step" id="miniStep"></span>
    <span class="mini-grow"></span>
    <!-- 置顶（0.85.2）：上面一横、下面一个上升箭头（用户 2026-11-19 给的图）+ 「置顶」两个字。
         和「展开」同宽同高、内容居中；默认置顶，挡住要操作的程序时点一下取消。 -->
    <button class="mini-btn mini-lock on" id="miniLock" title="已置顶：小窗始终在最前面；点一下取消，可被其他窗口盖住。" aria-label="取消置顶" aria-pressed="true">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3" width="17" height="3" rx="1.2"/><path d="M12 7 4.5 14h4.2v6.5h6.6V14h4.2z"/></svg>
      <span>置顶</span>
    </button>
    <button class="mini-btn" id="miniExpand" title="恢复大窗口">⤢ 展开</button>
  </div>
  <div class="mini-body">
    <div class="mini-act" id="miniAct">待命</div>
    <div class="mini-text" id="miniText">说一件事，我来动手。</div>
  </div>
  <!-- 1.1.42：附件和排队都是「大窗手里的待发状态」，缩窗要跟着过来（跟大窗一致，只是小一号）。 -->
  <form class="mini-input" id="miniForm" autocomplete="off">
    <!-- 1.1.44：排队条和输入卡**一样宽、贴成一张**（.mini-queue:not([hidden]) + .mini-card 抹平上圆角）。
         它排在 form 里、紧挨上面一行：跟大窗「排队卡压在输入卡上沿」是同一套视觉。 -->
    <div class="mini-queue" id="miniQueue" data-open="false" hidden>
      <button type="button" class="mq-head" id="miniQueueHead" aria-expanded="false" aria-controls="miniQueueRows"
              title="排在这一轮后面的话（本轮跑完自动发）：点一下折叠 / 展开">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h10M4 17.5h13"/></svg>
        <span class="mq-count" id="miniQueueCount">0 条排队消息</span>
        <svg class="q-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10 12 15 17 10"/></svg>
      </button>
      <div class="mq-rows" id="miniQueueRows"></div>
    </div>
    <!-- 1.1.43：一圈边框里放「附件 + 输入行」（大窗那张输入卡就是这两段）。
         1.1.42 只把输入行和按钮圈在一起，附件条落在框外面 —— 人贴完图当场说「也应该和展开一样，把附件框进来」。 -->
    <div class="mini-card" id="miniCard">
      <!-- 附件：贴图 / 拖进来 / 📎 选都能进，一条消息带着它们一起发；点 × 去掉。 -->
      <div class="mini-attach" id="miniAttach" hidden></div>
      <!-- 输入区和按钮同一行：输入永远排在按钮左边，不叠字。 -->
      <div class="mini-box">
        <input id="miniInput" placeholder="接着说一句…" aria-label="小窗输入">
        <!-- 1.1.42：跟大窗一样有 📎（选文件 / 截图），别让小窗少一条路 -->
        <button type="button" class="mini-btn mini-file" id="miniFile" title="附件：选文件、图片（和粘贴 / 拖进来一样）。" aria-label="附件">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5 12.6 19a4.6 4.6 0 0 1-6.5-6.5l7.6-7.6a3.1 3.1 0 0 1 4.4 4.4l-7.5 7.5a1.6 1.6 0 0 1-2.3-2.3l6.9-6.9"/></svg>
        </button>
        <button type="button" class="mini-btn mini-mic" id="miniMic" title="语音输入（Ctrl+Alt+Space）" aria-label="语音输入">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9.2" y="3" width="5.6" height="11" rx="2.8"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>
        </button>
        <button type="button" class="mini-btn mini-stop" id="miniStop" title="停止这一轮：当前这一步会中断，已完成的操作不会回退。" aria-label="停止" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7.4" y="7.4" width="9.2" height="9.2" rx="1.8"/></svg>
        </button>
        <button type="submit" class="mini-btn mini-send" id="miniSend" title="发送（Enter）" aria-label="发送">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5V5M5.6 11.4 12 5l6.4 6.4"/></svg>
        </button>
      </div>
    </div>
  </form>
  <div class="mini-foot">
    <button class="mini-btn" data-dock="left" title="贴左边">左</button>
    <button class="mini-btn" data-dock="right" title="贴右边">右</button>
    <button class="mini-btn" data-dock="top" title="贴上面">上</button>
    <button class="mini-btn" data-dock="bottom" title="贴下面">下</button>
    <span class="mini-grow"></span>
    <span class="mini-label">透明</span>
    <input type="range" id="miniOpacity" min="35" max="100" step="1" value="92" title="小窗透明度">
  </div>
</div>

<div id="cfgPage" class="erp-mask hidden">
  <div class="erp-panel cfg-panel">
    <div class="erp-head">
      <h2>全局参数</h2>
      <span class="grow"></span>
      <span class="cfg-role">管理员</span>
      <button class="erp-x" id="cfgClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-toolbar">
      <input id="cfgSearch" class="cfg-search" placeholder="搜索设置项（中文名或键名）" spellcheck="false">
      <span class="erp-hint" id="cfgSearchHint"></span>
      <span class="grow"></span>
      <button class="btn primary" id="cfgSave">保存</button>
      <button class="btn" id="cfgReload">重新载入</button>
    </div>
    <div class="erp-tabs" id="cfgTabs">
      <button data-tab="model" class="on">AI 模型配置</button>
      <button data-tab="free">免费额度</button>
      <button data-tab="run">运行参数</button>
      <button data-tab="look">外观</button>
      <button data-tab="scenes">场景技能</button>
      <button data-tab="panel">运行状态</button>
      <button data-tab="about">关于 / 本机</button>
    </div>
    <div class="cfg-body" id="cfgBody">
      <section class="cfg-sec" data-tab="model">
        <div class="cfg-card">
          <h3>AI 模型配置</h3>
          <!-- 多套模型配置（0.80.0；0.82.1 照 DSH 改成「先添加 → 挑一家 → 填 → 落成一行」）：
               清单只露打码 key（服务端 GET /api/config 也只给打码）；点一行 = 切到那套（切过去），
               底下虚线按钮是唯一的添加入口。
               0.85.2（用户圈着这块：「这个修改改成弹出窗。不要混在当前界面了。」）：地址 / 型号 / key /
               超时 / 推理等级那张表整块搬进 #modelMask > #modelEdit —— 这一页只留「有哪些套、现在用哪套」。
               点一行现在等于「切过去 + 打开那套的窗」，点虚线按钮等于「开窗 + 先挑服务商」。 -->
          <div class="cfg-profiles">
            <div class="cfg-profiles-head">
              <span>模型<span id="cfgProfileCount"></span></span>
            </div>
            <div id="cfgProfiles" class="p-list"></div>
            <button class="cfg-add" id="cfgProfileAdd" type="button">+ 添加模型提供商</button>
          </div>
          <div class="tip">点一行切到那套，地址 / 型号 / key / 超时 / 推理等级在弹出的窗里改。</div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="free">
        <div class="cfg-card">
          <h3>免费额度</h3>
          <div class="cfg-profiles">
            <div class="cfg-profiles-head">
              <span>免费 API 池<span id="freeSummary"></span></span>
              <span class="erp-inline">
                <label class="free-switch"><input type="checkbox" id="freePoolOn"> 打开轮换</label>
                <button class="erp-mini" id="freeUseBtn" type="button">用免费池</button>
              </span>
            </div>
            <div id="freeList" class="p-list"></div>
          </div>
        </div>
        <div class="cfg-card">
          <h3>WorkBuddy 账号</h3>
          <div class="cfg-profiles">
            <div class="cfg-profiles-head">
              <span>账号<span id="wbSummary"></span></span>
              <span class="erp-inline">
                <label class="free-switch"><input type="checkbox" id="wbOn"> 启用账号渠道</label>
                <button class="erp-mini" id="wbLoginCn" type="button">登录国内版</button>
                <button class="erp-mini" id="wbLoginIntl" type="button">登录国际版</button>
              </span>
            </div>
            <div id="wbList" class="p-list"></div>
            <div class="tip" id="wbHint">还没登录账号。登录后这里会显示昵称、登录状态和可选型号。</div>
          </div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="run">
        <div class="cfg-card">
          <h3>运行参数</h3>
          <div class="erp-row" data-key="单次任务最大步数 步数 maxSteps 不限 0">
            <label for="cfgSteps">单次任务最大步数</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgSteps" min="0" step="1"><span class="erp-hint">步（默认 200；0 = 不设上限）</span></div>
            </div>
          </div>
          <div class="erp-row" data-key="单次任务最长用时 用时 时限 超时 长跑 wallClockMs 不限 0">
            <label for="cfgWallClock">单次任务最长用时</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgWallClock" min="0" step="10"><span class="erp-hint">分钟（默认 120；0 = 不限）</span></div>
            </div>
          </div>
          <div class="erp-row" data-key="录屏教学 录一遍 录制 演示 recordSeconds 时长 不限 0">
            <label for="cfgRecordSec">录屏教学时长</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgRecordSec" min="0" step="10"><span class="erp-hint">秒（默认 300；0 = 不设上限）</span></div>
            </div>
          </div>
          <div class="erp-row" data-key="操作权限 权限 permission 三档 只读 查看 完全权限 自动审查 默认 新会话">
            <label for="cfgPermission">操作权限</label>
            <div class="ctl">
              <select id="cfgPermission">
                <option value="read">仅可查看</option>
                <option value="full">完全权限</option>
                <option value="auto">自动审查</option>
              </select>
            </div>
          </div>
          <div class="erp-row badge-first" data-key="打字守卫 抢鼠标 抢焦点 抢键盘 前台 输入 我在打字 别动 等一等 typingGuard USER_TYPING">
            <label for="cfgTypingGuard">打字守卫</label>
            <div class="ctl">
              <label class="free-switch"><input type="checkbox" id="cfgTypingGuard"> 你在键盘或鼠标上时，需要抢前台、发真实键鼠的那一步先停手等你（拦成 USER_TYPING：不抬窗，一个键都不发）</label>
              <div class="tip">只挡「会动手」的那一步；按元素 id 的后台动作、看屏、读文件照常。你明确要它现在就做，那一步加 force:true 可以越过。</div>
            </div>
          </div>
          <div class="erp-row" data-key="安静线 停多久 打字 键鼠 多久没动 typingGuardQuietMs 毫秒">
            <label for="cfgTypingQuiet">安静线</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgTypingQuiet" min="200" max="10000" step="100"><span class="erp-hint">毫秒（200–10000；默认 1200。调大 = 更不抢）</span></div>
              <div class="tip">键鼠停多久才算「你不在打字」。调大了它更保守：你停手一会儿之后它才敢动。</div>
            </div>
          </div>
          <div class="erp-row" data-key="最多等 等多久 放弃 typingGuardWaitMs 毫秒">
            <label for="cfgTypingWait">最多等</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgTypingWait" min="0" max="60000" step="100"><span class="erp-hint">毫秒（默认 2500；0 = 不等待，直接拦回）</span></div>
              <div class="tip">等不到安静就算了，回一句 USER_TYPING 让你决定 —— 它不会为了动手一直挂在那儿。</div>
            </div>
          </div>
          <div class="erp-row" data-key="动手前先问一次 操作时询问 审批 approvals 弹卡 允许 确认">
            <label for="cfgApprovals">动手前先问一次</label>
            <div class="ctl">
              <label class="free-switch"><input type="checkbox" id="cfgApprovals"> 改数据、跑命令、动计划任务之前先弹一张卡，点「允许」才执行</label>
            </div>
          </div>
          <div class="erp-row" data-key="联网搜索 检索 搜索 走哪条 webSearch DeepSeek 计费 收费 花钱">
            <label for="cfgWebSearch">联网搜索</label>
            <div class="ctl">
              <select id="cfgWebSearch">
                <option value="auto">自动（优先 DeepSeek API）</option>
                <option value="free">只用免费通道</option>
              </select>
            </div>
          </div>
          <div class="erp-row" data-key="网页抓取 正文 抓取 webFetch DeepSeek 计费 收费 花钱">
            <label for="cfgWebFetch">网页正文抓取</label>
            <div class="ctl">
              <select id="cfgWebFetch">
                <option value="auto">自动（优先 DeepSeek API）</option>
                <option value="free">只用纯 HTTP</option>
              </select>
            </div>
          </div>
          <div class="erp-row" data-key="语音 热键 hotkey 麦克风 听写">
            <label for="cfgVoiceHotkey">语音输入热键</label>
            <div class="ctl">
              <input type="text" id="cfgVoiceHotkey" placeholder="Ctrl+Alt+Space" spellcheck="false" autocomplete="off">
              <div class="tip">留空 = 关掉语音。把外接麦克风（如 Vibe Key）的按键设成发这个组合键，就能对着它直接说话。</div>
            </div>
          </div>
          <!-- 云端转写兜底（B4）：本地 zh-CN 听写认不出 / 认不准时，把这段录音再转一遍 -->
          <div class="erp-row" data-key="语音 云端 转写 兜底 识别 whisper 听写 transcribe 麦克风">
            <label for="cfgVoiceCloud">云端转写兜底</label>
            <div class="ctl">
              <label class="free-switch"><input type="checkbox" id="cfgVoiceCloud"> 本地听写没出字、或认得不像话时，用这段录音再走一次云端转写（默认关：关着不上传任何音频）</label>
              <div class="tip" id="cfgVoiceState">本地听写是 Windows 自带引擎：离线、不要 key；认不准时才走下面这条云端接口。</div>
              <div class="erp-inline">
                <input type="text" id="cfgVoiceBaseUrl" placeholder="转写地址（留空 = 用主模型的地址）" spellcheck="false" autocomplete="off">
              </div>
              <div class="erp-inline">
                <input type="password" id="cfgVoiceApiKey" placeholder="转写密钥（留空 = 用主模型的 key）" autocomplete="new-password">
              </div>
              <div class="erp-inline">
                <input type="text" id="cfgVoiceModel" placeholder="转写模型名，如 whisper-1 或 FunAudioLLM/SenseVoiceSmall" spellcheck="false" autocomplete="off">
              </div>
              <div class="tip">地址填到 <code>/v1</code> 或整个 <code>/audio/transcriptions</code> 都认。密钥和主模型一样存在本机 <code>agent.json</code>，不上传。</div>
            </div>
          </div>
          <div class="erp-row badge-first" data-key="桌面 占用 租约 lease 收回 排队 多会话 抢鼠标">
            <label>桌面占用</label>
            <div class="ctl">
              <div class="erp-inline">
                <span class="erp-badge none" id="cfgLeaseBadge"><i></i><span id="cfgLeaseText">正在查…</span></span>
                <button class="erp-link" id="cfgLeaseRevoke" type="button">收回桌面</button>
              </div>
              <div class="tip">两份见行同时动一个窗口时，后来的自动排队（等前一份空闲约 20 秒）。这里显示现在谁在用；「收回桌面」＝立刻把桌子让给下一位（正在跑的那一下不中断）。</div>
            </div>
          </div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="look">
        <div class="cfg-card">
          <h3>外观</h3>
          <div class="erp-row" data-key="主题 外观 配色 深色 浅色 跟随系统 theme dark light">
            <label>主题</label>
            <div class="ctl">
              <div class="seg" id="cfgTheme">
                <button type="button" data-look="light">浅色</button>
                <button type="button" data-look="dark">深色</button>
                <button type="button" data-look="system">跟随系统</button>
              </div>
            </div>
          </div>
          <div class="erp-row" data-key="字号 大小 字体 font size 缩放 放大 缩小">
            <label for="cfgFontSize">字号大小</label>
            <div class="ctl">
              <div class="cfg-num">
                <select id="cfgFontSize">
                  <option value="12">12</option>
                  <option value="13">13</option>
                  <option value="14">14</option>
                  <option value="15">15</option>
                  <option value="16">16</option>
                  <option value="17">17</option>
                  <option value="18">18</option>
                </select><span class="erp-hint">px</span>
              </div>
            </div>
          </div>
          <div class="erp-row" data-key="缩窗 小窗 自动 外观 compact mini auto 屏幕 让出来 置顶">
            <label>执行时缩窗</label>
            <div class="ctl">
              <div class="seg" id="cfgMiniAuto">
                <button type="button" data-mini="on">自动缩</button>
                <button type="button" data-mini="off">不自动缩</button>
              </div>
              <div class="tip">它动手时把窗口缩成贴边小窗、屏幕让出来（默认）；选「不自动缩」就只在你点顶栏那颗「小窗」时才缩 —— 嫌窗口乱动的人用这个。</div>
            </div>
          </div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="scenes">
        <div class="cfg-card" id="cfgKbRemoteCard">
          <h3>远程知识源</h3>
          <div class="tip cfg-kb-remote-intro">一次只接一个远程知识源，换账号或换服务前会先退出当前登录。</div>
          <div class="erp-row text-first" data-key="远程知识源 登录 状态 账号 服务 地址">
            <label>登录状态</label>
            <div class="ctl">
              <div id="cfgKbRemoteLine" class="cfg-kb-remote-line">正在读取远程知识源……</div>
              <div id="cfgKbRemoteNotice" class="cfg-kb-remote-notice hidden" role="status" aria-live="polite"></div>
              <div id="cfgKbRemoteCatalog" class="cfg-kb-remote-catalog hidden" role="region" aria-label="远程知识目录"></div>
              <div id="cfgKbRemoteSignedActions" class="cfg-kb-remote-actions hidden">
                <button type="button" class="btn tiny" id="cfgKbRemoteTestActive">测试连接</button>
                <button type="button" class="btn tiny" id="cfgKbRemoteChangeOpen">修改密码</button>
                <button type="button" class="btn tiny" id="cfgKbRemoteLogout">退出登录</button>
                <button type="button" class="btn tiny" id="cfgKbRemoteSwitchOpen">换账号或换服务</button>
              </div>
            </div>
          </div>

          <form id="cfgKbRemoteLoginForm" class="cfg-kb-remote-form hidden" autocomplete="off">
            <div class="erp-row" data-key="远程知识源 服务地址 地址 url">
              <label for="cfgKbRemoteUrl">服务地址</label>
              <div class="ctl">
                <input type="text" id="cfgKbRemoteUrl" placeholder="如 https://knowledge.example.com" autocomplete="url" spellcheck="false">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 账号 用户名">
              <label for="cfgKbRemoteAccount">账号</label>
              <div class="ctl">
                <input type="text" id="cfgKbRemoteAccount" placeholder="知识服务管理员开通的账号" autocomplete="username" spellcheck="false">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 密码 口令">
              <label for="cfgKbRemotePassword">密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemotePassword" placeholder="账号密码" autocomplete="current-password">
              </div>
            </div>
            <div class="erp-row text-first" data-key="远程知识源 开通 测试连接 登录 管理员">
              <label>操作</label>
              <div class="ctl">
                <div class="cfg-kb-remote-actions">
                  <button type="button" class="btn tiny" id="cfgKbRemoteTest">测试连接</button>
                  <button type="submit" class="btn tiny primary" id="cfgKbRemoteLogin">登录</button>
                </div>
                <div class="tip">账号由知识服务管理员开通；登录后这里只显示账号状态，不显示口令或令牌。</div>
              </div>
            </div>
          </form>

          <form id="cfgKbRemoteForcedForm" class="cfg-kb-remote-form hidden" autocomplete="off">
            <div class="erp-row text-first" data-key="远程知识源 首次登录 设置新密码 提示">
              <label>首次登录</label>
              <div class="ctl">
                <div class="tip">这个账号首次登录，请先设置新密码。</div>
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 新密码 口令">
              <label for="cfgKbRemoteForcedNew">新密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteForcedNew" placeholder="至少 8 位" autocomplete="new-password">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 再输一次 新密码 确认">
              <label for="cfgKbRemoteForcedConfirm">再输一次新密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteForcedConfirm" placeholder="再输入一遍" autocomplete="new-password">
              </div>
            </div>
            <div class="erp-row text-first" data-key="远程知识源 设置新密码 操作">
              <label>操作</label>
              <div class="ctl">
                <div class="cfg-kb-remote-actions">
                  <button type="submit" class="btn tiny primary" id="cfgKbRemoteForcedSave">设置新密码</button>
                </div>
              </div>
            </div>
          </form>

          <form id="cfgKbRemoteChangeForm" class="cfg-kb-remote-form hidden" autocomplete="off">
            <div class="erp-row text-first" data-key="远程知识源 修改密码 操作">
              <label>修改密码</label>
              <div class="ctl">
                <div class="tip">修改后其他会话失效，当前会话保留。</div>
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 当前密码 口令">
              <label for="cfgKbRemoteCurrent">当前密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteCurrent" placeholder="现在用的密码" autocomplete="current-password">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 新密码 口令">
              <label for="cfgKbRemoteNew">新密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteNew" placeholder="至少 8 位" autocomplete="new-password">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 再输一次 新密码 确认">
              <label for="cfgKbRemoteConfirmNew">再输一次新密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteConfirmNew" placeholder="再输入一遍" autocomplete="new-password">
              </div>
            </div>
            <div class="erp-row text-first" data-key="远程知识源 修改密码 保存 取消">
              <label>操作</label>
              <div class="ctl">
                <div class="cfg-kb-remote-actions">
                  <button type="submit" class="btn tiny primary" id="cfgKbRemoteChangeSave">保存新密码</button>
                  <button type="button" class="btn tiny" id="cfgKbRemoteChangeCancel">取消</button>
                </div>
              </div>
            </div>
          </form>

          <form id="cfgKbRemoteSwitchForm" class="cfg-kb-remote-form hidden" autocomplete="off">
            <div class="erp-row text-first" data-key="远程知识源 换账号 换服务 确认 提示">
              <label>换账号或换服务</label>
              <div class="ctl">
                <div class="tip">换账号或换服务会结束当前会话，提交后需要确认。</div>
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 服务地址 地址 url">
              <label for="cfgKbRemoteSwitchUrl">服务地址</label>
              <div class="ctl">
                <input type="text" id="cfgKbRemoteSwitchUrl" placeholder="如 https://knowledge.example.com" autocomplete="url" spellcheck="false">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 账号 用户名">
              <label for="cfgKbRemoteSwitchAccount">账号</label>
              <div class="ctl">
                <input type="text" id="cfgKbRemoteSwitchAccount" placeholder="知识服务管理员开通的账号" autocomplete="username" spellcheck="false">
              </div>
            </div>
            <div class="erp-row" data-key="远程知识源 密码 口令">
              <label for="cfgKbRemoteSwitchPassword">密码</label>
              <div class="ctl">
                <input type="password" id="cfgKbRemoteSwitchPassword" placeholder="账号密码" autocomplete="current-password">
              </div>
            </div>
            <div class="erp-row text-first" data-key="远程知识源 登录并更换 取消">
              <label>操作</label>
              <div class="ctl">
                <div class="cfg-kb-remote-actions">
                  <button type="submit" class="btn tiny primary" id="cfgKbRemoteSwitchSave">登录并更换</button>
                  <button type="button" class="btn tiny" id="cfgKbRemoteSwitchCancel">取消</button>
                </div>
              </div>
            </div>
          </form>

          <div class="erp-row text-first" data-key="远程知识源 仅远程模式 远程包 本机知识包 开关">
            <label>模式</label>
            <div class="ctl">
              <label class="cfg-kb-remote-check"><input type="checkbox" id="cfgKbRemoteOnly" disabled> 仅远程模式</label>
              <div class="cfg-kb-remote-only-hint" id="cfgKbRemoteOnlyHint">本机知识包照常可用。</div>
            </div>
          </div>
        </div>
        <div class="cfg-card">
          <h3>场景技能（教一次，下次照做）</h3>
          <div class="erp-row btn-first" data-key="知识包 上传 导入 更新 kb 安装包 收件箱 检索 搜索 分页 包名 版本 明细 展开">
            <label>知识包</label>
            <div class="ctl">
              <div class="kb-upload" id="cfgKbDrop">
                <button type="button" class="btn tiny" id="cfgKbUpload">上传知识包</button>
                <input type="file" id="cfgKbFile" accept=".zip,application/zip" hidden>
                <span class="tip" id="cfgKbUploadMsg"></span>
              </div>
              <div class="scene-bar" id="cfgKbBar" hidden>
                <input id="cfgKbSearch" class="scene-search" placeholder="搜知识包：包名 / 版本 / 说明 / zip 文件名" spellcheck="false" aria-label="搜知识包">
                <span class="erp-hint" id="cfgKbCount"></span>
                <div class="scene-pager" id="cfgKbPager">
                  <button type="button" class="erp-mini" data-page="-1" disabled>上一页</button>
                  <span class="erp-hint" id="cfgKbPageText"></span>
                  <button type="button" class="erp-mini" data-page="1" disabled>下一页</button>
                  <select id="cfgKbPageSize" aria-label="每页几个知识包">
                    <option value="10" selected>每页 10</option>
                    <option value="20">每页 20</option>
                    <option value="50">每页 50</option>
                  </select>
                  <button type="button" class="erp-mini" id="cfgKbSort" title="当前按导入时间排序，最新在前；点一下改为按文件名排序。">最新在前</button>
                </div>
              </div>
              <div class="scene-list plain" id="cfgKbInbox"><div class="scene-empty">正在读……</div></div>
            </div>
          </div>
          <div class="erp-row text-first" data-key="场景技能 scenes 场景 触发词 停用 启用 删除 检索 搜索 分页 每页">
            <label>已有场景技能</label>
            <div class="ctl">
              <div class="scene-bar" id="cfgSceneBar" hidden>
                <div class="scene-origin" id="cfgSceneOrigin" role="group" aria-label="按来源筛选场景">
                  <button type="button" class="erp-mini on" data-origin="all">全部</button>
                  <button type="button" class="erp-mini" data-origin="kb">知识包</button>
                  <button type="button" class="erp-mini" data-origin="manual">会话技能</button>
                  <button type="button" class="erp-mini" data-origin="auto">会话沉淀</button>
                </div>
                <input id="cfgSceneSearch" class="scene-search" placeholder="搜场景：名字 / 触发词 / 说明 / 包名" spellcheck="false" aria-label="搜场景">
                <span class="erp-hint" id="cfgSceneCount"></span>
                <div class="scene-pager" id="cfgScenePager">
                  <button type="button" class="erp-mini" data-page="-1" disabled>上一页</button>
                  <span class="erp-hint" id="cfgScenePageText"></span>
                  <button type="button" class="erp-mini" data-page="1" disabled>下一页</button>
                  <select id="cfgScenePageSize" aria-label="每页几个场景">
                    <option value="10" selected>每页 10</option>
                    <option value="20">每页 20</option>
                    <option value="50">每页 50</option>
                  </select>
                </div>
              </div>
              <div class="scene-list plain" id="cfgScenesList"><div class="scene-empty">正在读…</div></div>
            </div>
          </div>
          <div class="erp-row" data-key="处置期限 设置 草稿 正式 天数 未复用 draftTtl archiveAfter draftTtlDays archiveAfterDays">
            <label>处置期限设置：</label>
            <div class="ctl">
              <div class="ttl-inputs">
                <span>草稿</span>
                <input type="number" id="cfgDraftTtl" min="1" max="3650" step="1" value="5">
                <span>天未复用就清</span>
                <span class="ttl-sep">·</span>
                <span>正式</span>
                <input type="number" id="cfgArchiveAfter" min="1" max="3650" step="1" value="365">
                <span>天未复用就归档</span>
              </div>
            </div>
          </div>
          <div class="erp-row" data-key="到限 自动归档 来源 知识包 会话技能 会话沉淀 archive origins">
            <label>到限自动归档</label>
            <div class="ctl">
              <div class="archive-origins" id="cfgArchiveOrigins" role="group" aria-label="到限自动归档管哪些来源">
                <label><input type="checkbox" value="manual" checked><span>会话技能</span></label>
                <label><input type="checkbox" value="auto" checked><span>会话沉淀</span></label>
                <label><input type="checkbox" value="kb"><span>知识包</span></label>
              </div>
            </div>
          </div>
          <div class="erp-row" data-key="场景目录 路径 scenes dir">
            <label>存放地址</label>
            <div class="ctl"><div class="erp-readonly" id="cfgScenesPath">—</div></div>
          </div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="panel">
        <div class="cfg-card">
          <h3>运行状态<span class="tip" id="panelAt"></span></h3>
          <div class="tip">只读：这一刻在跑什么、连着谁。切到这一页现查一次，不轮询、不动桌面。</div>
          <div id="panelBody"></div>
          <div class="about-inline">
            <button type="button" class="erp-mini" id="panelRefresh">刷新</button>
            <span class="tip" id="panelNotice"></span>
          </div>
        </div>
        <div class="cfg-card" id="elevPanel">
          <h3>权限与重启</h3>
          <div class="tip">只读：见行现在是什么权限、哪条动作被高权限目标拦下、重启后复核到了什么。重启只在你看过说明并点按钮、再在 Windows UAC 里点“是”之后发生；系统不会自动重放被拦下的动作。</div>
          <div id="elevPanelBody"></div>
          <div class="about-inline">
            <button type="button" class="erp-mini" id="elevPanelRestart" hidden>以管理员身份重启见行</button>
          </div>
        </div>
      </section>
      <section class="cfg-sec hidden" data-tab="about">
        <div class="cfg-card">
          <h3>关于 / 本机</h3>
          <div class="erp-row" data-key="版本 version">
            <label>程序版本</label>
            <div class="ctl"><div class="erp-readonly" id="cfgAboutVer">—</div></div>
          </div>
          <div class="erp-row" data-key="更新 升级 渠道 正式版 开发版 每日构建 update channel 新版 检查">
            <label for="cfgUpdateChannel">更新渠道</label>
            <div class="ctl">
              <div class="about-inline">
                <select id="cfgUpdateChannel"></select>
                <button type="button" class="erp-mini" id="cfgUpdateCheck">检查更新</button>
              </div>
              <div class="tip" id="cfgUpdateState">—</div>
            </div>
          </div>
          <div class="erp-row" data-key="更新地址 远程配置 快照 snapshot update url 回源">
            <label for="cfgUpdateUrl">更新地址</label>
            <div class="ctl">
              <input type="text" id="cfgUpdateUrl" placeholder="空 = 不联网检查（自己知道有新版的才填）" spellcheck="false" autocomplete="off">
              <div class="tip" id="cfgUpdateHint">一份 JSON 快照，写清三档渠道各自的最新版本；填了之后启动会在后台刷新一次，断网就用本机上次那份。</div>
            </div>
          </div>
          <div class="erp-row" data-key="授权 试用 license">
            <label>授权状态</label>
            <div class="ctl"><div class="erp-readonly" id="cfgAboutLic">—</div></div>
          </div>
          <div class="erp-row" data-key="机器码 machineId 注册 授权">
            <label>本机机器码</label>
            <div class="ctl">
              <div class="about-inline">
                <div class="erp-readonly" id="cfgAboutMachine">—</div>
                <button type="button" class="btn tiny" id="cfgMachineCopy">复制</button>
              </div>
            </div>
          </div>
          <div class="erp-row" data-key="注册 注册码 license 授权 码">
            <label>注册码</label>
            <div class="ctl">
              <div class="about-inline">
                <input type="text" id="cfgLicCode" placeholder="" spellcheck="false" autocomplete="off">
                <button type="button" class="btn" id="cfgLicBtn">注册</button>
              </div>
              <div class="tip" id="cfgLicMsg"></div>
            </div>
          </div>
          <div class="erp-row" data-key="当前 模型 接口">
            <label>当前模型</label>
            <div class="ctl"><div class="erp-readonly" id="cfgAboutModel">—</div></div>
          </div>
          <div class="erp-row" data-key="问题诊断 诊断包 support 日志 出问题 报错 发给 支持">
            <label>问题诊断</label>
            <div class="ctl">
              <div class="about-inline">
                <button type="button" class="btn" id="cfgSupportBtn">导出诊断包</button>
                <button type="button" class="btn tiny hidden" id="cfgSupportOpen">打开所在目录</button>
              </div>
              <div class="tip" id="cfgSupportMsg">把最近 30 分钟的工具日志、体检、引擎状态打成一个 zip（不含 key / 注册码）。发给支持人员就能查。</div>
            </div>
          </div>
        </div>
      </section>
    </div>
    <div class="erp-foot">
      <span id="cfgNotice" class="notice"></span>
      <span class="grow"></span>
    </div>
  </div>
</div>

<dialog id="cfgKbRemoteConfirm" class="cfg-kb-remote-dialog" aria-labelledby="cfgKbRemoteConfirmTitle">
  <div class="cfg-kb-remote-dlg-head">
    <h2 id="cfgKbRemoteConfirmTitle"></h2>
  </div>
  <div class="cfg-kb-remote-dlg-body" id="cfgKbRemoteConfirmBody"></div>
  <div class="cfg-kb-remote-dlg-foot">
    <button type="button" class="btn" id="cfgKbRemoteConfirmCancel" autofocus>取消</button>
    <button type="button" class="btn primary" id="cfgKbRemoteConfirmOk"></button>
  </div>
</dialog>

<!-- 模型配置窗（0.85.2）：用户 2026-11-19 圈着「模型」清单与「＋ 添加模型提供商」说「这个修改改成弹出窗。
     不要混在当前界面了。」—— 地址 / 型号 / key / 超时 / 推理等级这张表从设置页搬进一扇独立的窗
     （跟「连接金蝶云星空」「自定义连接器」同一套 .erp-mask > .erp-edit：可拖、可缩、记大小）。
     清单仍留在设置页：点一行 = 切到那套并开这扇窗；虚线按钮 = 添加，先在窗里挑一家服务商。 -->
<div id="modelMask" class="hidden erp-mask erp-top">
  <div class="erp-edit cfg-model-dlg" id="modelEdit">
    <div class="erp-head">
      <h2 id="modelDlgTitle">模型配置</h2>
      <span class="erp-sub" id="modelDlgSub"></span>
      <span class="grow"></span>
      <button class="erp-x" id="modelDlgClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div class="cfg-add-hint hidden" id="cfgAddHint">
        <span id="cfgAddName"></span>
        <button class="erp-link" id="cfgAddCancel" type="button">取消</button>
      </div>
      <div class="p-picker hidden" id="cfgProfilePicker"></div>
      <div class="cfg-editor" id="cfgEditor">
          <!-- 免费池（0.85.1）：它没有自己的地址和 key，点清单里那行时别再摆一张 DeepSeek 的空表单
               （用户 2026-11-19 截图：「我点击免费池，为什么跳出来的也是填写deepseek的页面？」）。 -->
          <div class="cfg-free-note hidden" id="cfgFreeNote">
            <b>免费池</b>没有自己的地址和 key：它按顺序轮换「免费额度」里配好的免费源和已登录的账号。
            <button class="erp-link" id="cfgFreeGo" type="button">去「免费额度」填 key / 登录账号</button>
          </div>
          <div class="erp-row cfg-api-row" data-key="服务商模板 preset provider template">
            <label for="cfgPreset">服务商模板</label>
            <div class="ctl">
              <select id="cfgPreset"></select>
            </div>
          </div>
          <div class="erp-row cfg-api-row" data-key="接口地址 baseUrl 地址 endpoint">
            <label for="cfgBase">AI 接口地址</label>
            <div class="ctl">
              <input type="text" id="cfgBase" list="cfgBaseList" placeholder="https://api.deepseek.com" spellcheck="false">
              <datalist id="cfgBaseList"></datalist>
              <div class="tip">DeepSeek 填 <code>https://api.deepseek.com</code>（不要带 <code>/v1</code>）；
                本地 Ollama 是 <code>http://127.0.0.1:11434/v1</code>。
                <a class="erp-link" id="cfgOllamaGuide" href="/api/guide/ollama?t=__SEEACT_TOKEN__"
                   download="见行接入本机Ollama-配置步骤.md"
                   title="本机 Ollama 怎么装、怎么填，下载一份 Markdown 步骤">Ollama 配置步骤（下载）</a></div>
            </div>
          </div>
          <div class="erp-row cfg-api-row" data-key="模型 model 模型名">
            <label for="cfgModelPick">AI 模型名</label>
            <div class="ctl">
              <div class="erp-inline">
                <select id="cfgModelPick" class="cfg-model-pick" aria-label="选一个模型名"></select>
                <button class="erp-mini" id="cfgFetchModels" type="button">获取模型</button>
              </div>
              <!-- 0.82.2：手填框不许再露出来（用户两次截图都圈它：「这个又出来了。删掉。」）。
                   模型名只从下拉里挑「能获取到的型号」；这个 input 留着只当值存在哪儿（保存仍读它），
                   永远 hidden —— 任何代码路径都不许再给它 remove('hidden')。 -->
              <input type="text" id="cfgModel" class="hidden" hidden aria-hidden="true" tabindex="-1" spellcheck="false" autocomplete="off">
              <div class="tip hidden" id="cfgModelsHint"></div>
              <div class="tip hidden" id="cfgModelWarn"></div>
            </div>
          </div>
          <div class="erp-row" data-key="超时 timeout timeoutMs 调用超时">
            <label for="cfgTimeout">AI 调用超时</label>
            <div class="ctl">
              <div class="cfg-num"><input type="number" id="cfgTimeout" min="5" max="600" step="5"><span class="erp-hint">秒（5–600）</span></div>
            </div>
          </div>
          <div class="erp-row" data-key="推理等级 思考 effort reasoning_effort">
            <label for="cfgEffort">推理等级</label>
            <div class="ctl">
              <select id="cfgEffort">
                <option value="">不传这个参数（最兼容）</option>
                <option value="low">低（快）</option>
                <option value="high">高（默认）</option>
                <option value="max">最大（最慢、最准）</option>
                <option value="none">关掉思考</option>
              </select>
              <div class="cfg-effort-hint" id="cfgEffortHint"></div>
              <label class="cfg-effort-off" for="cfgEffortOff"><input type="checkbox" id="cfgEffortOff"><span>这个模型不使用推理档位（不发这个参数，聊天菜单里也不显示）</span></label>
            </div>
          </div>
          <div class="erp-row cfg-api-row" data-key="api key 密钥 apiKey">
            <label>API Key</label>
            <div class="ctl">
              <div class="erp-inline">
                <span class="erp-badge none" id="cfgKeyBadge"><i></i><span id="cfgKeyText">还没录 key</span></span>
                <button class="erp-link" id="cfgKeyChange" type="button">更换</button>
                <button class="erp-link" id="cfgKeyClear" type="button">清掉</button>
              </div>
              <div class="erp-inline hidden" id="cfgKeyEdit">
                <input type="password" id="cfgKey" placeholder="sk-…（点保存才生效）" autocomplete="new-password">
                <button class="erp-mini" id="cfgKeySave" type="button">保存</button>
                <button class="erp-mini" id="cfgKeyCancel" type="button">取消</button>
              </div>
              <div class="tip" id="cfgKeyHint">key 明文存在本机 <code>agent.json</code>，不上传、不随安装包装走。</div>
            </div>
          </div>
      </div><!-- /#cfgEditor（0.85.2 起在弹出窗里） -->
    </div>
    <div class="erp-edit-foot">
      <span id="modelDlgNotice" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="modelDlgCancel" type="button">取消</button>
      <button class="btn primary" id="modelDlgSave" type="button">保存</button>
    </div>
  </div>
</div>

<!-- 定时任务（0.70.0 有页面；0.72.0 从「全局参数」搬成侧栏独立一页；0.73.0 照 DSH 换成
     「状态页签 + 搜索」左列表 + 右详情抽屉 —— 列表只负责看和挑，改参数 / 看历史 / 暂停启动 /
     新建都在右边，改一半能「放弃」。
     用户 2026-11-18 点单：「定时任务不要放在全局参数里面，放到新建会话下面。类似DSH」，
     随后贴了 DSH 那一页截图说「按这个做」。数据面照旧是 /api/schedule* 与 CLI 同一份登记表。 -->
<div id="schedPage" class="erp-mask hidden">
  <div class="erp-panel cfg-panel sched-panel">
    <div class="erp-head">
      <h2>定时任务</h2>
      <span class="grow"></span>
      <button type="button" class="btn tiny primary" id="schedNew" title="新建一条（弹窗内填写）。">＋ 新建</button>
      <button class="erp-x" id="schedClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="sched-bar">
      <div class="sched-tabs" id="schedTabs">
        <button type="button" data-stab="on" class="on">已开启<span class="n" id="schedN-on"></span></button>
        <button type="button" data-stab="paused">已暂停<span class="n" id="schedN-paused"></span></button>
        <button type="button" data-stab="ended">已结束<span class="n" id="schedN-ended"></span></button>
        <button type="button" data-stab="all">全部<span class="n" id="schedN-all"></span></button>
      </div>
      <span class="grow"></span>
      <input class="sched-q" id="schedQ" placeholder="搜索定时任务" spellcheck="false" autocomplete="off">
    </div>
    <div class="sched-body" id="schedBody">
      <div class="sched-side">
        <div class="sched-list" id="schedList"><div class="scene-empty">正在读……</div></div>
      </div>
      <div class="sched-detail" id="schedDetail"></div>
    </div>
    <div class="erp-foot">
      <span id="schedMsg" class="notice"></span>
      <span class="grow"></span>
      <span class="sched-actions" id="schedActions"></span>
    </div>
  </div>
</div>

<!-- 新建定时任务（0.89.1）：用户 2026-11-21 圈着「＋ 新建」和右边那一整块说「新建定时任务也改成弹出窗」——
     表单不再摊在详情抽屉里（抽屉只负责看一条、改参数），改成跟「模型配置」同一套 .erp-mask > .erp-edit：
     可拖、可缩、记大小；点遮罩 / Esc 关掉，没加成的那份就丢了（不落盘）。
     文案口径同 0.89.1：这里只摆参数，重名当保存那一下就地报在名字那一行（不发请求、不覆盖旧的那条）。 -->
<div id="schedNewMask" class="hidden erp-mask erp-top">
  <div class="erp-edit sched-new-dlg" id="schedNewEdit">
    <div class="erp-head">
      <h2>新建一条</h2>
      <span class="grow"></span>
      <button class="erp-x" id="schedNewClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div class="sched-drow"><label>任务名称</label><div class="ctl">
        <div class="sched-line"><input data-f="name" placeholder="任务名（可空：按任务头 24 字自动取）" spellcheck="false" autocomplete="off"></div>
        <div class="tip bad hidden" data-f="nameErr"></div>
      </div></div>
      <div class="sched-drow"><label>任务内容</label><div class="ctl">
        <div class="sched-modes">
          <label><input type="radio" name="schedNewMode" value="task" checked> 自由任务（一句话，每拍自己判断）</label>
          <label><input type="radio" name="schedNewMode" value="routine"> 例程（routine.json，按录好的步骤回放）</label>
        </div>
        <textarea data-f="task" rows="3" placeholder="例：检查今天的未审单据，把单号和金额列出来" spellcheck="false"></textarea>
        <div data-f="routineBox" class="hidden">
          <div class="sched-line">
            <select data-f="routinePick" aria-label="选一条例程"></select>
            <button type="button" class="btn tiny" data-f="routineRefresh" title="重新扫一遍例程目录">刷新</button>
            <button type="button" class="btn tiny" data-f="routineOpen" title="在资源管理器里打开例程目录">打开文件夹</button>
          </div>
          <input data-f="routine" class="hidden" placeholder="也可以直接粘贴 routine.json 的完整路径" spellcheck="false" autocomplete="off">
          <div class="tip" data-f="routineDir"></div>
        </div>
      </div></div>
      <div class="sched-drow"><label>执行定时</label><div class="ctl">
        <div class="sched-cad" id="schedCadNew"></div>
      </div></div>
      <div class="sched-drow"><label>失败提醒</label><div class="ctl">
        <div class="sched-line">
          <select data-f="notify"><option value="toast">失败弹窗</option><option value="cmd">失败跑命令</option><option value="off">失败不通知</option></select>
          <input data-f="notifyCmd" class="hidden" placeholder="失败时跑的命令" spellcheck="false" autocomplete="off">
          <select data-f="policy"><option value="deny">写操作拒绝</option><option value="allow">写操作放行</option><option value="allow:shell,write">只放行 shell / 写文件</option></select>
        </div>
        <div class="sched-line">
          <label class="erp-hint">连续失败<input data-f="maxFailures" class="sched-num" type="number" min="1" max="100" value="3">次后自动暂停</label>
        </div>
        <div class="tip">连续没跑成到上限就自动暂停，之后每拍直接跳过。写操作口径只对自由任务有用；例程走路由项目设置里的审批规矩管。</div>
      </div></div>
    </div>
    <div class="erp-edit-foot">
      <span id="schedNewMsg" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="schedNewCancel" type="button">取消</button>
      <button class="btn primary" id="schedNewAdd" type="button">加一条</button>
    </div>
  </div>
</div>



<!-- 存成技能（0.38.0）：把这条会话里跑通的动作抄成场景包。
     为什么不直接存例程：例程是给「回放 / 定时」用的；场景包还要写「先问什么」，那份才是下次照做的规矩。 -->
<div id="skillPage" class="erp-mask hidden">
  <div class="erp-edit" id="skillPanel">
    <div class="erp-head">
      <h2>存成技能</h2>
      <span class="ver" id="skillVer">从当前会话录制</span>
      <span class="grow"></span>
      <button class="erp-x" id="skillClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <!-- 2026-11-24（用户截图三条）：一行解释小字全撤；「名字 / 叫什么 / 说明」改成和定时任务同一套词
           （任务ID = 目录名与命令行用；任务名称 = 人看的那个名字，也就是定时任务页上显示的那一列）；
           触发词那一格撤掉 —— 人填不进去，改成存的时候按任务名称 / 任务说明自动生成。 -->
      <div class="erp-row">
        <label for="skillName">任务ID</label>
        <div class="ctl">
          <input type="text" id="skillName" placeholder="kingdee-order-entry" spellcheck="false" autocomplete="off">
        </div>
      </div>
      <div class="erp-row">
        <label for="skillTitle">任务名称</label>
        <div class="ctl">
          <input type="text" id="skillTitle" placeholder="在金蝶里录一张销售订单">
        </div>
      </div>
      <div class="erp-row">
        <label for="skillDesc">任务说明</label>
        <div class="ctl">
          <!-- 2026-11-24：单行 input 放不下原话（用户：「任务说明框是不是太小了」）—— 改成 2 行 textarea，可往下拉 -->
          <textarea id="skillDesc" rows="3" placeholder="在金蝶云星空里录入销售订单：先问齐日期 / 客户 / 物料 / 数量"></textarea>
        </div>
      </div>
    </div>
    <div class="erp-edit-foot">
      <span id="skillNotice" class="notice"></span>
      <span class="grow"></span>
      <!-- 1.1.8：这条会话走的是接口 / 脚本、抄不成场景技能时，就地换成把它存成定时任务（用户 2026-11-24） -->
      <button class="btn" id="skillToSched" hidden title="这条会话走接口或脚本，没有可回放的桌面操作；把原话存成定时任务，到点按原话重做。">存成定时任务</button>
      <button class="btn" id="skillCancel">取消</button>
      <button class="btn primary" id="skillSave">保存</button>
    </div>
  </div>
</div>

<!-- 录屏教学（0.42.0 · A）：反过来 —— 你在软件里自己操作，它只在旁边看。
     两个理由让这份一定带「删」：① 采样是一拍一拍看的，悬停 / 快捷键 / 拖拽抄不到；
     ② 它的「自动推断」可能把两件事并成一件。所以录出来的是**草稿**，人核过才存。 -->
<div id="recPage" class="erp-mask hidden">
  <div class="erp-edit" id="recPanel">
    <div class="erp-head">
      <h2>录屏教学</h2>
      <span class="ver" id="recVer">旁边看，不动手</span>
      <span class="grow"></span>
      <button class="erp-x" id="recClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div class="tip">你照平常那样做一遍（点、填、换窗口），它只记看到的东西 —— 全程不点不抢前台。这份是草稿：看着不对的那步点「删掉」，核对完再存。</div>
      <div class="rec-steps" id="recSteps"></div>
      <div class="rec-notes" id="recNotes"></div>
      <div class="erp-row">
        <label for="recName">任务ID</label>
        <div class="ctl">
          <input type="text" id="recName" placeholder="kingdee-order-entry" spellcheck="false" autocomplete="off">
        </div>
      </div>
      <div class="erp-row">
        <label for="recTitle">任务名称</label>
        <div class="ctl">
          <input type="text" id="recTitle" placeholder="在金蝶里录一张采购订单">
        </div>
      </div>
      <div class="erp-row">
        <label for="recDesc">任务说明</label>
        <div class="ctl">
          <textarea id="recDesc" rows="3" placeholder="在金蝶云星空里录入采购订单：先问齐供应商 / 物料 / 数量"></textarea>
        </div>
      </div>
    </div>
    <div class="erp-edit-foot">
      <span id="recNotice" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="recCancel">取消</button>
      <button class="btn primary" id="recSave">保存</button>
    </div>
  </div>
</div>

<div id="erpPage" class="hidden erp-mask">
  <div class="erp-panel">
    <div class="erp-head">
      <h2>系统集成</h2>
      <span class="erp-sub">ERP / 自研系统 / 任何有接口的系统 —— 默认只读，写操作要单独开</span>
      <span class="grow"></span>
      <button class="btn" id="erpMcpBtn" title="自定义连接器：命令行工具 / 远端 MCP 地址">自定义连接器</button>
      <button class="erp-x" id="erpCloseBtn" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-cat" id="erpCat">
      <div class="erp-cards" id="erpCards"></div>
    </div>
    <div class="erp-toolbar">
      <button class="btn" id="erpRefreshBtn">刷新</button>
      <div class="erp-cols-wrap">
        <button class="btn" id="erpColsBtn">列设置</button>
        <div class="erp-cols hidden" id="erpCols"></div>
      </div>
      <button class="btn" id="erpResetBtn">恢复默认</button>
      <span class="erp-hint" id="erpHint"></span>
    </div>
    <div class="erp-body" id="erpBody">
      <table class="erp-table" id="erpTable">
        <colgroup id="erpColGroup"></colgroup>
        <thead id="erpHead"></thead>
        <tbody id="erpRows"></tbody>
      </table>
      <div id="erpEmpty" class="erp-empty hidden"></div>
    </div>
    <div class="erp-grip" id="erpGrip" title="拖动改表格高度，双击复位"></div>
    <div class="erp-foot" id="erpFoot" hidden></div>
  </div>
</div>

<div id="erpEditMask" class="hidden erp-mask erp-top">
  <div class="erp-edit" id="erpEdit">
    <div class="erp-head">
      <h2 id="erpEditTitle">连接金蝶云星空</h2>
      <span class="grow"></span>
      <button class="erp-x" id="erpEditFull" title="全屏">⛶</button>
      <button class="erp-x" id="erpEditClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-tabs">
      <button data-tab="conn" class="on">登录</button>
      <button data-tab="adv">高级</button>
    </div>
    <div class="erp-edit-body">
      <div id="erpTabConn">
        <div class="erp-login">
          <div class="erp-login-lead">
            <b>金蝶云星空</b>
          </div>

          <label class="erp-flabel" for="erpUrl">服务地址<span class="req">*</span></label>
          <div class="erp-frow">
            <input type="text" id="erpUrl" placeholder="http://127.0.0.1/K3Cloud/" spellcheck="false">
            <button class="btn" id="erpLoadAcct" type="button">读取账套</button>
          </div>
          <div class="tip" id="erpUrlTip">末尾是 <code>/K3Cloud/</code>；内网、本机都行。改完点「读取账套」。</div>

          <label class="erp-flabel" for="erpAcctPick">账套（解决方案）<span class="req">*</span></label>
          <select id="erpAcctPick">
            <option value="">— 还没读取账套 —</option>
          </select>
          <input type="text" id="erpAcct" class="hidden" placeholder="账套 Id（如 6a8bb42ef4210e）" spellcheck="false">
          <div class="tip" id="erpAcctTip"><span id="erpAcctMsg">点「读取账套」从服务器拉列表</span>&nbsp;· <a href="#" class="erp-link" id="erpAcctManual">手动填 Id</a></div>

          <label class="erp-flabel" for="erpLoginType">登录方式<span class="req">*</span></label>
          <select id="erpLoginType">
            <option value="password">账号密码登录（账号 + 登录口令）</option>
            <option value="secret">密钥登录（应用 Id + 应用密钥）</option>
          </select>

          <label class="erp-flabel" for="erpUser">用户名<span class="req">*</span></label>
          <input type="text" id="erpUser" placeholder="金蝶用户（如 ZXH）" spellcheck="false">

          <div id="erpAppIdRow">
            <label class="erp-flabel" for="erpAppId">应用 Id<span class="req">*</span></label>
            <input type="text" id="erpAppId" placeholder="第三方系统登录授权里的应用 Id" spellcheck="false">
          </div>

          <label class="erp-flabel" for="erpSecret"><span id="erpSecretLabel">登录口令</span><span class="req">*</span>
            <span id="erpSecretState" class="erp-badge none"><i></i>还没录口令</span></label>
          <div class="erp-frow">
            <input type="password" id="erpSecret" placeholder="金蝶登录口令" autocomplete="new-password">
            <button class="erp-link" id="erpClearSecret" type="button">清除</button>
          </div>
          <div class="notice" id="erpLoginNotice"></div>
        </div>
      </div>

      <div id="erpTabAdv" class="hidden">
        <div class="erp-sec-title">环境</div>
        <div class="erp-row">
          <label for="erpProduct">系统（产品线）</label>
          <div class="ctl">
            <select id="erpProduct">
              <option value="">— 没指定（按资料自己认） —</option>
            </select>
            <div class="tip">知识工坊判包时按这条线挑包：星瀚的资料不会落进云星空的包。加产品线在工坊「包管理」页。</div>
          </div>
        </div>
        <div class="erp-row">
          <label for="erpCode">环境编码</label>
          <div class="ctl">
            <input type="text" id="erpCode" placeholder="选账套后自动生成" spellcheck="false">
          </div>
        </div>
        <div class="erp-row">
          <label for="erpLcid">语言 Lcid</label>
          <div class="ctl">
            <select id="erpLcid">
              <option value="2052">简体中文（2052）</option>
              <option value="1033">English（1033）</option>
              <option value="1028">繁體中文（1028）</option>
            </select>
          </div>
        </div>
        <div class="erp-row">
          <label for="erpConc">并发上限</label>
          <div class="ctl">
            <select id="erpConc">
              <option value="1">1 个并发</option>
              <option value="2">2 个并发</option>
              <option value="4">4 个并发</option>
              <option value="8">8 个并发</option>
            </select>
            <div class="tip">同一环境同时跑几个查询（默认 2）。</div>
          </div>
        </div>
        <div class="erp-row">
          <label for="erpMode">权限</label>
          <div class="ctl">
            <select id="erpMode">
              <option value="read">只读 —— 写工具不给模型（推荐）</option>
              <option value="write">可写 —— 允许改 ERP 数据</option>
            </select>
          </div>
        </div>
        <div class="erp-row">
          <label for="erpEnabled">启用</label>
          <div class="ctl">
            <button class="erp-switch" id="erpEnabled" type="button" aria-pressed="true"></button>
          </div>
        </div>
        <div class="erp-row">
          <label for="erpNote">备注</label>
          <div class="ctl"><textarea id="erpNote" placeholder="给这个环境留句话，比如「测试账套，只读对账用」"></textarea></div>
        </div>

        <div class="erp-sec-title">投影</div>
        <div class="erp-row">
          <label>MCP 配置</label>
          <div class="ctl"><div class="erp-readonly" id="erpProjection"></div></div>
        </div>
        <div class="erp-row">
          <label>上次修改</label>
          <div class="ctl"><div class="erp-readonly" id="erpUpdated"></div></div>
        </div>
        <div class="erp-row">
          <label></label>
          <div class="ctl"><button class="btn danger" id="erpDeleteBtn" type="button">删除这个环境</button></div>
        </div>
      </div>
    </div>
    <div class="erp-edit-foot">
      <span id="erpEditNotice" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="erpTestLogin" type="button">测试登录</button>
      <button class="btn" id="erpCancelBtn">取消</button>
      <button class="btn primary" id="erpSaveBtn">保存</button>
    </div>
  </div>
</div>

<div id="connMask" class="hidden erp-mask erp-top">
  <div class="erp-edit" id="connEdit">
    <div class="erp-head">
      <h2 id="connTitle">新建连接（HTTP 接口）</h2>
      <span class="grow"></span>
      <button class="erp-x" id="connClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div class="erp-row">
        <label>编码<span class="req">*</span></label>
        <div class="ctl">
          <input type="text" id="connCode" placeholder="crm（字母开头，会进工具名 mcp__crm__…）">
        </div>
      </div>
      <div class="erp-row">
        <label>服务地址<span class="req">*</span></label>
        <div class="ctl">
          <input type="text" id="connUrl" placeholder="https://crm.example.com">
        </div>
      </div>
      <div class="erp-row">
        <label>认证方式</label>
        <div class="ctl">
          <select id="connAuth">
            <option value="none">不需要（内网 / 匿名可读）</option>
            <option value="bearer">Bearer 令牌</option>
            <option value="basic">Basic（凭据写成「用户名:口令」）</option>
            <option value="apikey">API Key（放在请求头里）</option>
          </select>
        </div>
      </div>
      <div class="erp-row" id="connHeaderRow">
        <label>请求头名</label>
        <div class="ctl"><input type="text" id="connHeader" value="X-API-Key" placeholder="X-API-Key"></div>
      </div>
      <div class="erp-row" id="connSecretRow">
        <label>凭据</label>
        <div class="ctl">
          <div class="erp-frow">
            <input type="password" id="connSecret" placeholder="只存本机（DPAPI 加密），不会写进配置或日志">
            <span class="erp-tag" id="connSecretBadge">没录</span>
          </div>
        </div>
      </div>
      <div class="erp-row">
        <label>操作清单<span class="req">*</span></label>
        <div class="ctl">
          <textarea id="connOps" rows="12" spellcheck="false"></textarea>
        </div>
      </div>
      <div class="erp-row">
        <label>权限</label>
        <div class="ctl">
          <select id="connMode">
            <option value="read">只读（推荐）—— 写操作不给模型</option>
            <option value="write">可写 —— 允许改对方系统（慎用，改前还会要人批准）</option>
          </select>
        </div>
      </div>
      <div class="erp-row">
        <label>MCP 配置</label>
        <div class="ctl"><div class="erp-readonly" id="connProjection">（保存后这里显示它会投影成哪条 MCP 配置）</div></div>
      </div>
    </div>
    <div class="erp-edit-foot">
      <span id="connNotice" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="connCancel" type="button">取消</button>
      <button class="btn primary" id="connSave" type="button">保存并试连</button>
    </div>
  </div>
</div>

<div id="sqlMask" class="hidden erp-mask erp-top">
  <div class="erp-edit" id="sqlEdit">
    <div class="erp-head">
      <h2 id="sqlTitle">连接 SQL Server（只读）</h2>
      <span class="grow"></span>
      <button class="erp-x" id="sqlClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div class="erp-row">
        <label>编码<span class="req">*</span></label>
        <div class="ctl">
          <input type="text" id="sqlCode" placeholder="erpdb（字母开头，会进工具名 mcp__erpdb__query）">
        </div>
      </div>
      <div class="erp-row">
        <label>地址<span class="req">*</span></label>
        <div class="ctl">
          <div class="erp-frow">
            <input type="text" id="sqlHost" placeholder="192.168.1.10 或 sql.example.com">
            <input type="text" id="sqlPort" placeholder="1433" inputmode="numeric">
          </div>
        </div>
      </div>
      <div class="erp-row">
        <label><span id="sqlDbLabel">数据库名</span><span class="req">*</span></label>
        <div class="ctl">
          <input type="text" id="sqlDb" placeholder="AIS202401">
        </div>
      </div>
      <div class="erp-row" id="sqlInstanceRow">
        <label>实例名</label>
        <div class="ctl">
          <input type="text" id="sqlInstance" placeholder="留空 = 默认实例；命名实例才填（如 SQLEXPRESS）">
        </div>
      </div>
      <div class="erp-row">
        <label>账号<span class="req">*</span></label>
        <div class="ctl">
          <input type="text" id="sqlUser" placeholder="只读账号（别用 sa）">
        </div>
      </div>
      <div class="erp-row">
        <label>口令<span class="req">*</span></label>
        <div class="ctl">
          <div class="erp-frow">
            <input type="password" id="sqlSecret" placeholder="只存本机（DPAPI 加密），不会写进配置或日志">
            <span class="erp-tag" id="sqlSecretBadge">没录</span>
          </div>
        </div>
      </div>
      <div class="erp-row">
        <label>默认架构</label>
        <div class="ctl">
          <input type="text" id="sqlSchema" placeholder="留空：SQL Server 用 dbo，Oracle 用当前账号">
        </div>
      </div>
      <div class="erp-row">
        <label>行数上限</label>
        <div class="ctl">
          <input type="text" id="sqlMaxRows" placeholder="2000" inputmode="numeric">
        </div>
      </div>
      <div class="erp-row" id="sqlEncryptRow">
        <label>加密连接</label>
        <div class="ctl">
          <select id="sqlEncrypt">
            <option value="no">不强制（内网常见；证书也不校验）</option>
            <option value="yes">强制加密（对方证书可信时选）</option>
          </select>
        </div>
      </div>
      <div class="erp-row">
        <label>MCP 配置</label>
        <div class="ctl"><div class="erp-readonly" id="sqlProjection">（保存后这里显示它会投影成哪条 MCP 配置）</div></div>
      </div>
    </div>
    <div class="erp-edit-foot">
      <span id="sqlNotice" class="notice"></span>
      <span class="grow"></span>
      <button class="btn" id="sqlCancel" type="button">取消</button>
      <button class="btn" id="sqlTest" type="button">测试连接</button>
      <button class="btn primary" id="sqlSave" type="button">保存</button>
    </div>
  </div>
</div>

<!-- 自定义连接器（MCP）：0.82.1 起不再是从右边滑出来的抽屉，
     改成和「连接金蝶云星空（应用密钥）」一样的居中弹出窗（.erp-mask > .erp-edit）——
     同一副头（标题 + 关闭）、同一套底（按钮 + 回执），拖动 / 缩放 / 记大小跟另外三个对话框共用一套装法。 -->
<div id="mcpMask" class="hidden erp-mask erp-top">
  <div class="erp-edit" id="mcpEdit">
    <div class="erp-head">
      <h2>自定义连接器（MCP）</h2>
      <span class="grow"></span>
      <button class="erp-x" id="mcpClose" title="关闭（Esc）">✕</button>
    </div>
    <div class="erp-edit-body">
      <div id="mcpList" class="mcp-list"></div>
      <div class="field">
        <label for="mcpPreset">加一个</label>
        <select id="mcpPreset"></select>
      </div>
      <div id="mcpCustom" hidden>
        <div class="field">
          <label for="mcpName">名字</label>
          <input id="mcpName" placeholder="erp（字母开头，会进工具名 mcp__erp__…）">
        </div>
        <div class="field">
          <label for="mcpTransport">连法</label>
          <select id="mcpTransport">
            <option value="stdio">stdio —— 本机起一个进程</option>
            <option value="http">http —— 远端地址</option>
          </select>
        </div>
        <div class="field" id="mcpStdioField">
          <label for="mcpCommand">命令</label>
          <input id="mcpCommand" placeholder="uvx">
        </div>
        <div class="field" id="mcpArgsField">
          <label for="mcpArgs">参数</label>
          <input id="mcpArgs" placeholder="kingdee-k3cloud-mcp">
          <div class="tip">空格分隔；带空格的参数用引号</div>
        </div>
        <div class="field" id="mcpUrlField" hidden>
          <label for="mcpUrl">地址</label>
          <input id="mcpUrl" placeholder="https://erp.example.com/mcp">
        </div>
      </div>
      <div class="field">
        <label for="mcpEnv">环境变量（KEY=VALUE，一行一个，可留空）</label>
        <textarea id="mcpEnv" rows="3" placeholder="KD_ACCT_ID=…&#10;KD_USERNAME=…&#10;KD_APP_ID=…&#10;KD_APP_SEC=…"></textarea>
      </div>
      <div class="field">
        <label for="mcpMode">权限</label>
        <select id="mcpMode">
          <option value="read">只读（推荐）—— 写工具不给模型</option>
          <option value="write">可写 —— 允许改 ERP 数据（慎用）</option>
        </select>
      </div>
    </div>
    <div class="erp-edit-foot">
      <button id="mcpAddBtn" class="btn primary">保存并试连</button>
      <button id="mcpCloseBtn" class="btn">关闭</button>
      <div id="mcpNotice" class="notice"></div>
    </div>
  </div>
</div>

<!-- 右键菜单（0.85.1）：**必须排在下面那个大脚本之前**。脚本在 body 里同步跑，wireCopy 一上来就
     找 #ctxMenu；这个 div 原来贴在 </body> 前面（脚本之后）→ 取到 null、直接 return，
     于是「右键没反应、Ctrl+C 也不接管」全都不报错地失效（翻页实测才发现）。 -->
<div id="ctxMenu" class="ctx-menu" role="menu" aria-label="编辑" hidden></div>

<!-- PPT 页选区 + 动画时间轴（2026-12-07 · P2）：左栏页缩略图、中间大图与元素框、右栏可引用段；
     下面只读地画出这一页每族动画的 duration / delay / stagger / targets，以及「声明几条 / 实测几条」。
     没有保存按钮，也不回写 deck.json —— 要改动画由人提一句，agent 改完再重跑渲染。 -->
<div id="pptMask" class="erp-mask hidden">
  <div class="erp-panel ppt-panel" role="dialog" aria-modal="true" aria-labelledby="pptTitle">
    <div class="erp-head">
      <h2 id="pptTitle">PPT 页选区</h2>
      <span class="erp-sub" id="pptWhere"></span>
      <span class="grow"></span>
      <button type="button" id="pptClose" class="erp-x" title="关闭（Esc）" aria-label="关闭">×</button>
    </div>
    <div class="ppt-bar">
      <button type="button" id="pptDir" class="ppt-path bare" title="点这里选 PPT 项目里的 deck.json（选它就是选这个项目）">
        <span class="nm" id="pptDirText">选 PPT 项目里的 deck.json</span>
      </button>
      <button type="button" id="pptPick" class="btn">选择PPT源稿</button>
    </div>
    <div class="ppt-body">
      <div class="ppt-pages" id="pptPages" aria-label="页缩略图"></div>
      <div class="ppt-main">
        <div class="ppt-detail">
          <div class="ppt-cols">
            <div class="ppt-stage" id="pptStage"></div>
            <div class="ppt-side">
              <div class="ppt-side-head"><span>这一页的文字</span><span class="n" id="pptSideN"></span><button type="button" class="pagelet" id="pptWhole" title="整页的问题（留白、字号、版式）写在这一条里">整页</button></div>
              <div class="ppt-chips" id="pptChips"></div>
            </div>
          </div>
          <div class="ppt-anim" id="pptAnim"></div>
        </div>
        <div class="ppt-edit" id="pptEdit" hidden>
          <span class="where" id="pptEditWhere"></span>
          <input id="pptEditText" class="in" type="text" autocomplete="off"
                 placeholder="这段改成什么（留空=只引用这一段）" aria-label="这段改成什么" />
          <button type="button" id="pptEditDrop" class="btn quiet" hidden>不要这张图</button>
          <button type="button" id="pptEditCancel" class="btn quiet" hidden>取消</button>
          <button type="button" id="pptEditGo" class="btn primary">加入</button>
        </div>
        <div class="ppt-batch" id="pptBatch" hidden>
          <div class="head">
            <span>待发给见行</span><span class="n" id="pptBatchN">0 条</span>
            <button type="button" class="link" id="pptBatchClear">清空</button>
          </div>
          <div class="rows" id="pptBatchRows"></div>
        </div>
        <div class="ppt-tip" id="pptTip" role="status" aria-live="polite"></div>
        <div class="ppt-foot">
          <span class="hint" id="pptHint">点文字、图表或「整页」，写下改成什么，回车加进清单</span>
          <button type="button" id="pptDone" class="btn">关闭</button>
        </div>
      </div>
    </div>
  </div>
</div>

<!-- 0.93.1：Markdown 解析器（marked 15，MIT / src\web\vendor\marked.min.js），由 /md.min.js 送进页面。
     放这里而不是并进下面那段：它 39 KB，单独一个文件浏览器能自己缓存、报错也落在它自己那一行；
     没下来也不白屏 —— 下面 mdHtml() 会退回「转义 + 换行」。 -->
<div id="pptToast" class="hidden" role="status" aria-live="polite"></div>

<script src="/md.min.js"></script>
<script>
(function () {
  var TOKEN = '__SEEACT_TOKEN__';
  var $ = function (sel) { return document.querySelector(sel); };
  var state = { sessionId: null, sessionTitle: '', sessionTask: '', running: false,
    // 1.1.25：这一轮 SSE 归哪条会话（人跑着的时候切去看别的会话，事件按它过滤 —— 2026-11-25
    // 用户报「会话里面的信息对不上」）。openSeq 是点会话的序号：慢请求回来时旧的那次不许再贴。
    runSession: null, runTitle: '', runResult: null, openSeq: 0,
    lastToolCard: null, lastApprovalCard: null, progressCard: null, pendingApproval: null, lastHandoverCard: null, pendingHandover: null, summaryMode: true, step: 0, budget: 0, stepCards: [], stepGroup: null, titleDraft: '', streamRow: null, streamText: '', streamHold: false, shown: 0, showArchived: false, teach: false, teachArmed: false, attachments: [], usage: blankUsage(), usageMeta: null, usageMetaLoading: false, usageMetaAt: 0, queue: [], queueOpen: false, queueOpenMini: false, planGo: null, record: { on: false, timer: null, steps: [], notes: [], windows: [], summary: '' },
    // 操作权限（2026-12-03）：这条会话现在哪一档、工作目录是哪儿。空 = 还没问过服务端（按完全权限画）。
    permission: 'full',
    // 空桌面上人先挑了档、还没建会话：先记这儿，随第一条消息发给服务端去钉（见 sendMessage）。
    permissionIntent: '',
    // 代码版本（2.8.0）：这条会话动过的目录若是 git 仓库，这里放它的状态（不是仓库 = null，整条藏起来）。
    // gitArmed 是「第一下只变字」的那一格：存的是等第二次点确认的文件路径。
    git: null, gitOpen: false, gitBusy: false, gitTimer: null, gitArmed: '', gitArmTimer: null, gitDiff: {},
    // 交互小抄（B7 · 2026-12-14 · 照 DSH 0.3.0）：① ↑ 召回已发过的话（每会话一份、最多 50 条）；
    // ③ 每条会话一份没发出去的草稿（文字 + 附件），切走存、切回恢复。两样都只在内存里，重开窗口就没了。
    sent: {}, recall: { on: false, index: 0, draft: '' }, drafts: {} };
  /* 会话权限三档（2026-12-03）：id 与服务端 permission-modes.mjs 一一对应，别在页面里改名。
     没有「工作区内修改」：见行没有系统沙箱，那一档要人多学一个「工作目录」，不值当。 */
  var PERMISSION_IDS = ['read', 'full', 'auto'];
  var PERMISSION_LABEL = { read: '仅可查看', full: '完全权限', auto: '自动审查' };
  /* 排队发送（0.80.2）：运行中按发送不再直接塞进这一轮，而是排在后面 —— 本轮一结束就自动发。
     想让它**现在就听**用 Ctrl+Enter（插话，走 steerMessage）；Shift+Enter 专管换行。这是 DSH 的口径（排队是默认、插话是加急）。 */
  var queueSeq = 0;
  /* 顶栏那行「模型 · 授权」点开设置时落到哪一页：缺 key → AI 模型；授权要处理 → 关于（0.49.0） */
  var topInfoTab = 'model';

  function api(path, opts) {
    opts = opts || {};
    var url = path + (path.indexOf('?') >= 0 ? '&' : '?') + 't=' + encodeURIComponent(TOKEN);
    var headers = { 'content-type': 'application/json', 'x-seeact-token': TOKEN };
    if (opts.headers) { for (var k in opts.headers) headers[k] = opts.headers[k]; }
    return fetch(url, { method: opts.method || 'GET', headers: headers, body: opts.body });
  }

  /** 句末补全：改写过的提示统一以句号收尾（原文自带标点则不重复）。 */
  function withDot(text) {
    var s = String(text == null ? '' : text);
    return /[。！？；]$/.test(s) ? s : s + '。';
  }

  function esc(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---------------- 对话框：拖动 / 缩放 / 记大小（0.82.1） ----------------
   * 用户原话：「所有弹出窗都加上可拖动和缩放并记录大小的功能。」
   * 四个弹出窗（连接金蝶 / HTTP 连接 / 只读数据库 / MCP）都长成 .erp-mask > .erp-edit，
   * 所以只装一套 installDialogs()：
   *   · 按住标题栏拖 → transform: translate(dx, dy)；不许拖出可视区（至少留 80px 露在外面）
   *   · 拖右下角 → 改 width / height；下限 360×240，上限是窗口大小
   *   · 拖完 / 缩完写进 localStorage 的 seeact.dlg[<面板 id>]，下次打开原样回来
   *   · 双击标题栏复位（大小和位置一起忘掉）
   * 为什么记 localStorage 而不是 agent.json：这是纯界面偏好像（跟侧栏宽度、表格列宽同一类），
   * 不进「保存」按钮、也跟账号无关。面板隐藏时量不到矩形，所以尺寸是在 dlgShow 里落上去的。
   */
  var DLG_KEY = 'seeact.dlg';
  var DLG_MIN = { w: 360, h: 240 };
  var DLG_VISIBLE = 80;
  function dlgBox(id, box) {
    var all = {};
    try { all = JSON.parse(localStorage.getItem(DLG_KEY) || '{}') || {}; } catch (e) { all = {}; }
    if (box === undefined) return all[id] || null;
    if (box === null) delete all[id]; else all[id] = box;
    try { localStorage.setItem(DLG_KEY, JSON.stringify(all)); } catch (e) { /* 存不了不影响这次 */ }
    return null;
  }
  function dlgPlace(panel, dx, dy) {
    // 基准位置 = 现在的位置减掉已经加上去的位移（面板由 mask 居中，位移只是 translate）
    var rect = panel.getBoundingClientRect();
    var baseLeft = rect.left - (panel._dlgDx || 0);
    var baseTop = rect.top - (panel._dlgDy || 0);
    var minDx = DLG_VISIBLE - rect.width - baseLeft;
    var maxDx = window.innerWidth - DLG_VISIBLE - baseLeft;
    var minDy = DLG_VISIBLE - rect.height - baseTop;
    var maxDy = window.innerHeight - DLG_VISIBLE - baseTop;
    if (minDx > maxDx) minDx = maxDx = (minDx + maxDx) / 2;
    if (minDy > maxDy) minDy = maxDy = (minDy + maxDy) / 2;
    panel._dlgDx = Math.round(Math.min(Math.max(dx, minDx), maxDx));
    panel._dlgDy = Math.round(Math.min(Math.max(dy, minDy), maxDy));
    panel.style.transform = (panel._dlgDx || panel._dlgDy)
      ? 'translate(' + panel._dlgDx + 'px,' + panel._dlgDy + 'px)' : '';
    return { dx: panel._dlgDx, dy: panel._dlgDy };
  }
  function dlgKeep(panel, id, size) {
    var box = dlgBox(id) || {};
    if (panel._dlgDx || panel._dlgDy) { box.dx = panel._dlgDx || 0; box.dy = panel._dlgDy || 0; }
    if (size) { box.w = size.w; box.h = size.h; }
    dlgBox(id, box);
  }
  /** 打开对话框时调一次：把上次记下的大小 / 位置落上去，并把位置收回当前可视区 */
  function dlgShow(panel, id) {
    if (!panel) return;
    var box = dlgBox(id) || {};
    var room = 16;
    panel._dlgDx = 0;
    panel._dlgDy = 0;
    if (box.w) {
      panel.style.width = Math.min(box.w, window.innerWidth - room) + 'px';
      panel.style.maxWidth = 'none';
    }
    if (box.h) {
      panel.style.height = Math.min(box.h, window.innerHeight - room) + 'px';
      panel.style.maxHeight = 'none';
    }
    if (box.dx || box.dy) { panel._dlgDx = box.dx || 0; panel._dlgDy = box.dy || 0; }
    panel.style.transform = (panel._dlgDx || panel._dlgDy)
      ? 'translate(' + panel._dlgDx + 'px,' + panel._dlgDy + 'px)' : '';
    if (panel.offsetParent) dlgPlace(panel, panel._dlgDx, panel._dlgDy);
  }
  function dlgReset(panel, id) {
    panel._dlgDx = 0;
    panel._dlgDy = 0;
    panel.style.transform = '';
    panel.style.width = '';
    panel.style.height = '';
    panel.style.maxWidth = '';
    panel.style.maxHeight = '';
    dlgBox(id, null);
  }
  function installDialog(id) {
    var panel = document.getElementById(id);
    if (!panel) return;
    var head = panel.querySelector('.erp-head');
    var grip = document.createElement('div');
    grip.className = 'erp-resizer';
    grip.title = '拖这里缩放；双击标题栏复位';
    panel.appendChild(grip);
    if (head) {
      head.classList.add('erp-drag');
      head.addEventListener('mousedown', function (event) {
        if (event.button !== 0 || panel.classList.contains('full')) return;
        if (event.target.closest && event.target.closest('button, input, select, textarea, a')) return;
        event.preventDefault();
        var startX = event.clientX, startY = event.clientY;
        var dx0 = panel._dlgDx || 0, dy0 = panel._dlgDy || 0;
        function move(e) { dlgPlace(panel, dx0 + (e.clientX - startX), dy0 + (e.clientY - startY)); }
        function up() {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
          document.body.style.userSelect = '';
          dlgKeep(panel, id);
        }
        document.body.style.userSelect = 'none';
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      head.addEventListener('dblclick', function (event) {
        if (event.target.closest && event.target.closest('button, input, select, textarea, a')) return;
        dlgReset(panel, id);
      });
    }
    // 右下角：缩放。mousedown 就 stopPropagation，别让标题栏的拖动也接上
    grip.addEventListener('mousedown', function (event) {
      if (event.button !== 0 || panel.classList.contains('full')) return;
      event.preventDefault();
      event.stopPropagation();
      var rect = panel.getBoundingClientRect();
      var w0 = rect.width, h0 = rect.height;
      var startX = event.clientX, startY = event.clientY;
      function move(e) {
        var w = Math.max(DLG_MIN.w, Math.min(window.innerWidth - 16, w0 + (e.clientX - startX)));
        var h = Math.max(DLG_MIN.h, Math.min(window.innerHeight - 16, h0 + (e.clientY - startY)));
        panel.style.width = Math.round(w) + 'px';
        panel.style.height = Math.round(h) + 'px';
        panel.style.maxWidth = 'none';
        panel.style.maxHeight = 'none';
      }
      function up() {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.userSelect = '';
        var box = panel.getBoundingClientRect();
        dlgKeep(panel, id, { w: Math.round(box.width), h: Math.round(box.height) });
        dlgPlace(panel, panel._dlgDx || 0, panel._dlgDy || 0); // 缩大之后别把人挤出可视区
      }
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }
  function installDialogs() {
    // modelEdit（0.85.2）：模型配置窗 —— 跟连接金蝶云星空 / 自定义连接器一样可拖、可缩、记大小
    // schedNewEdit（0.89.1）：新建定时任务窗，同一套手感
    ['erpEdit', 'connEdit', 'sqlEdit', 'mcpEdit', 'modelEdit', 'schedNewEdit'].forEach(installDialog);
  }

  /* ---------------- 用量与费用（0.64.0） ----------------
   * 服务端每次调模型后推一条 {type:'usage', turn, cost, currency, quote}；
   * 这里只做三件事：累进 state.usage、画顶栏那颗胶囊、点开时向 /api/usage 要单价与余额。
   * 金额口径是「按公开价目估算」，不是账单；认不出价目（中转 / 本地 / 新模型）就只显示 token，
   * 绝不按模型名猜一个与账单无关的数字。 */
  function blankUsage() {
    return { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, total: 0, calls: 0, cost: 0, unknownCosts: 0, currency: null };
  }

  function normalizeUsageTotals(raw) {
    var u = blankUsage();
    if (!raw || typeof raw !== 'object') return u;
    u.input = Number(raw.input) || 0;
    u.output = Number(raw.output) || 0;
    u.cacheHit = Number(raw.cacheHit) || 0;
    u.cacheMiss = Number(raw.cacheMiss) || 0;
    u.total = Number(raw.total) || 0;
    u.calls = Number(raw.calls) || 0;
    u.cost = Number(raw.cost) || 0;
    u.unknownCosts = Number(raw.unknownCosts) || 0;
    u.currency = raw.currency || null;
    return u;
  }

  function addUsageTurn(turn, cost, currency) {
    var u = state.usage;
    if (!u) u = state.usage = blankUsage();
    if (!turn) return;
    u.input += Number(turn.input) || 0;
    u.output += Number(turn.output) || 0;
    u.cacheHit += Number(turn.cacheHit) || 0;
    u.cacheMiss += Number(turn.cacheMiss) || 0;
    u.total += Number(turn.total) || ((Number(turn.input) || 0) + (Number(turn.output) || 0));
    u.calls += 1;
    if (typeof cost === 'number' && isFinite(cost)) u.cost += cost;
    else u.unknownCosts += 1;
    if (currency) u.currency = currency;
  }

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(n);
    if (n < 1000000) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
    return (n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  }

  function fmtCost(n, currency) {
    if (n == null || !isFinite(Number(n))) return '—';
    var sym = currency === 'USD' ? '$' : '¥';
    n = Number(n);
    if (n === 0) return sym + '0.00';
    if (n < 0.01) return sym + n.toFixed(4);
    return sym + n.toFixed(2);
  }

  function fmtUnit(v, currency) {
    if (v == null || !isFinite(Number(v))) return '—';
    var sym = currency === 'USD' ? '$' : '¥';
    var s = Number(v) >= 1 ? String(Number(v)) : Number(v).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    return sym + s;
  }

  function renderUsageChip() {
    var chip = $('#usageChip');
    if (!chip) return;
    renderBalanceCard();
    var u = state.usage || blankUsage();
    if (!u.calls) { chip.hidden = true; return; }
    chip.hidden = false;
    var approx = u.unknownCosts ? '≈' : '';
    var money = u.cost > 0 ? approx + fmtCost(u.cost, u.currency) + ' · ' : '';
    chip.textContent = money + fmtTokens(u.total) + ' tok';
  }

  /* 侧栏余额卡（0.64.0）：大字是账户余额，下面只留「哪家 · 当前峰谷」。
   * 不放本会话费用（顶栏胶囊已经管这个），也不把余额卡塞成第二个费用面板。
   * 余额接口只有 DeepSeek / Kimi / 智谱 / OpenRouter 四家；其余明确写「没有余额接口」，
   * 不拿账户余额的位置去显示 token 或猜一个数。 */
  var BALANCE_NAMES = { deepseek: 'DeepSeek', moonshotai: 'Kimi', zai: '智谱', openrouter: 'OpenRouter' };

  function windowLabel(quote) {
    if (!quote || quote.known !== true) return '';
    if (quote.window === 'peak') return '高峰';
    if (quote.window === 'idle') return '空闲';
    return '全天一价';
  }

  function renderBalanceCard() {
    var card = $('#balanceCard');
    if (!card) return;
    var meta = state.usageMeta;
    var balance = meta && meta.balance ? meta.balance : null;
    var quote = meta && meta.quote ? meta.quote : null;
    var peak = windowLabel(quote);
    var amount = '—';
    var who = '账户余额';
    var dot = '';
    var title = '账户余额（按官方接口查）；点一下重新查';

    if (state.usageMetaLoading && !meta) {
      amount = '…';
      who = '正在查余额';
    } else if (!meta) {
      who = '账户余额';
    } else if (meta.error) {
      who = '余额查不到';
      dot = 'bad';
      title = '余额查不到：' + meta.error + '（点一下重试）';
    } else if (!balance) {
      who = '这家没有余额接口';
    } else if (balance.supported === false) {
      var noKey = /api key/i.test(String(balance.reason || ''));
      if (balance.free) {
        // 免费池（0.82.4）：这格本就不适用，别让它顶着红字「还没配 API key」。
        who = '免费池 · 不查余额';
        dot = '';
        title = (balance.reason || who) + '；点一下重试';
      } else {
        who = noKey ? '还没配 API key' : '这家没有余额接口';
        dot = noKey ? 'bad' : '';
        title = (balance.reason || who) + '；点一下重试';
      }
    } else if (balance.ok === false) {
      who = balance.error || '余额查不到';
      dot = 'bad';
      title = '余额查不到：' + who + '（点一下重试）';
    } else {
      var name = BALANCE_NAMES[balance.provider] || '账户';
      if (balance.total == null) {
        amount = '无限额';
        who = name + ' · 按量扣' + (peak ? ' · ' + peak : '');
        title = name + ' 按量扣（没有预付余额）' + (peak ? ' · ' + peak : '') + '；点一下重新查';
      } else {
        amount = fmtCost(balance.total, balance.currency);
        who = name + (peak ? ' · ' + peak : ' 余额');
        dot = peak === '高峰' ? 'peak' : (peak === '空闲' ? 'ok' : '');
        title = name + ' 余额 ' + amount + (peak ? (peak === '全天一价' ? ' · 全天一价' : ' · ' + peak + '时段') : '') + '；点一下重新查';
      }
    }

    card.hidden = false;
    card.title = title;
    $('#balanceAmount').textContent = amount;
    $('#balanceWho').textContent = who;
    var dotEl = $('#balanceDot');
    if (dotEl) dotEl.className = 'b-dot' + (dot ? ' ' + dot : '');
  }

  function closeUsagePop() {
    var pop = $('#usagePop');
    if (pop) pop.hidden = true;
  }

  function renderUsagePop() {
    var pop = $('#usagePop');
    if (!pop || pop.hidden) return;
    var u = state.usage || blankUsage();
    var meta = state.usageMeta;
    var quote = meta && meta.quote ? meta.quote : null;
    var balance = meta && meta.balance ? meta.balance : null;
    var rows = [];
    rows.push('<h4>用量与费用</h4>');
    rows.push('<div class="urow"><span>本会话</span><b>' + u.calls + ' 次模型调用</b></div>');
    rows.push('<div class="urow"><span>输入 / 输出</span><b>' + fmtTokens(u.input) + ' / ' + fmtTokens(u.output) + ' tok</b></div>');
    if (u.cacheHit) rows.push('<div class="urow"><span>缓存命中</span><b>' + fmtTokens(u.cacheHit) + ' tok</b></div>');
    var money = (u.unknownCosts && !u.cost) ? '未知（这个模型没有价目）' : ((u.unknownCosts ? '≈' : '') + fmtCost(u.cost, u.currency));
    rows.push('<div class="urow"><span>预计费用</span><b>' + money + '</b></div>');

    if (quote && quote.known === true) {
      var unit = quote.price || {};
      rows.push('<div class="urow"><span>当前单价</span><b>输入 ' + fmtUnit(unit.input, quote.currency) + ' · 缓存 ' + fmtUnit(unit.cacheRead == null ? unit.input : unit.cacheRead, quote.currency) + ' · 输出 ' + fmtUnit(unit.output, quote.currency) + '</b></div>');
      var windowText = quote.window === 'peak' ? '高峰时段' : (quote.window === 'idle' ? '空闲时段' : '全天一价');
      rows.push('<div class="urow"><span>时段</span><b>' + windowText + ' · 每百万 tokens</b></div>');
    } else if (quote) {
      rows.push('<div class="urow"><span>当前单价</span><b>不猜价：' + esc(quote.reason || '没有价目') + '</b></div>');
    } else if (state.usageMetaLoading) {
      rows.push('<div class="urow"><span>当前单价</span><b>查一下…</b></div>');
    } else if (state.usageMeta && state.usageMeta.error) {
      rows.push('<div class="urow"><span>当前单价</span><b>查不到：' + esc(state.usageMeta.error) + '</b></div>');
    }

    var balanceText;
    if (state.usageMetaLoading && !meta) balanceText = '查询中…';
    else if (!meta) balanceText = '点「刷新余额」查一下';
    else if (meta.error) balanceText = '查不到：' + meta.error;
    else if (!balance) balanceText = '这家没有余额接口';
    else if (balance.supported === false) balanceText = balance.free
      ? '免费池：各家免费额度，不查余额'
      : (balance.reason || '这家没有余额接口');
    else if (balance.ok === false) balanceText = '查不到：' + (balance.error || '接口没回');
    else if (balance.total == null) balanceText = '无限额（按量扣）';
    else balanceText = fmtCost(balance.total, balance.currency);
    rows.push('<div class="urow"><span>账户余额</span><b>' + esc(balanceText) + '</b></div>');
    rows.push('<button type="button" class="ubtn" id="usageRefreshBtn">刷新余额</button>');
    var note = '按公开价目估算，实际以账单为准。第三方中转、本地模型和价目表里没有的型号只统计 token，不显示金额。';
    if (u.unknownCosts) note += '「≈」表示有 ' + u.unknownCosts + ' 次调用没有价目，金额不含那几次。';
    rows.push('<div class="unote">' + esc(note) + '</div>');
    pop.innerHTML = rows.join('');
  }

  function loadUsageMeta(force) {
    if (state.usageMetaLoading) return;
    // 页面打开时已经查过一次；一分钟内再点卡片/弹层就用缓存，别每点一下都出网。
    if (!force && state.usageMeta && Date.now() - state.usageMetaAt < 60000) {
      renderUsagePop();
      renderBalanceCard();
      return;
    }
    state.usageMetaLoading = true;
    renderUsagePop();
    renderBalanceCard();
    api('/api/usage' + (state.sessionId ? '?session=' + encodeURIComponent(state.sessionId) : '')).then(function (res) { return res.json(); }).then(function (data) {
      state.usageMeta = data;
      state.usageMetaAt = Date.now();
    }).catch(function (error) {
      state.usageMeta = { error: String((error && error.message) || error) };
      state.usageMetaAt = Date.now();
    }).then(function () {
      state.usageMetaLoading = false;
      renderUsagePop();
      renderBalanceCard();
    });
  }

  /**
   * 配置一换，余额就不是同一家的了（0.84.1）。
   * 以前切完只刷「胶囊 + 顶栏」，余额卡还拿着页面打开时那份 60 秒缓存 ——
   * 从免费池切到 DeepSeek，左下角一直写「免费池 · 不查余额」（用户截图报的就是这个）。
   */
  function refreshUsageMeta() {
    state.usageMeta = null;
    state.usageMetaAt = 0;
    loadUsageMeta(true);
  }

  function toggleUsagePop() {
    var chip = $('#usageChip');
    var pop = $('#usagePop');
    if (!chip || !pop) return;
    if (!pop.hidden) { pop.hidden = true; return; }
    var rect = chip.getBoundingClientRect();
    pop.hidden = false;
    pop.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - 342)) + 'px';
    pop.style.top = (rect.bottom + 6) + 'px';
    renderUsagePop();
    loadUsageMeta();
  }

  function resetUsage() {
    // 账户余额跟会话无关：新会话/清屏只清本会话账本，余额卡照旧留着。
    state.usage = blankUsage();
    closeUsagePop();
    renderUsageChip();
  }

  /* ---------------- 模型的话 / 工具回执：Markdown（0.55.0 起，0.93.1 换解析器） ----------------
   * 客户指着气泡里的星号、技能回执里的表格竖线问「这些符号是干啥的」。
   * 0.55.0 我手写了一个「一点点 Markdown」：只认七样，认不出的原样露着 —— 那就是永远漏一种：
   * 有序列表、缩进子项、引用、单星号斜体、表格对齐，客户撞一次问一次，每次都算没解决。
   * 0.93.1 起换成 marked 15（完整 CommonMark + GFM：表格 / 任务清单 / 删除线 / 嵌套列表全认），
   * 由 /md.min.js 送进页面（源码 src\web\vendor\marked.min.js，MIT，见同目录 marked-LICENSE.md）。
   * 三条不变量照旧（别为了好看越界）：
   *   ① HTML 一律当字：renderer.html 把原文 HTML 转义后再吐出来，模型写 script 标签也只显示成字；
   *   ② 没有点击离站这条路：链接只留文字、图片只留 alt（renderer.link / renderer.image）；
   *   ③ 解析器没下来也别白屏：MD_OK 为假就退回「转义 + 换行」，正文一个字不少。
   */
  var MD_OK = (typeof marked !== 'undefined' && typeof marked.parse === 'function');
  if (MD_OK) {
    marked.use({
      gfm: true,
      breaks: true,   // 一行一换行：模型和回执都是短行，不按「行尾两空格才断」的 CommonMark 默认
      renderer: {
        html: function (token) { return esc(token.text || ''); },
        link: function (token) { return this.parser.parseInline(token.tokens || []); },
        image: function (token) { return esc(token.text || ''); },
        // 标题不往大字号上顶（0.55.0 的口径）：h1-h6 一律落成一行加粗的 p，层级不要紧、别把正文顶乱。
        heading: function (token) { return '<p class="mdh">' + this.parser.parseInline(token.tokens) + '</p>\n'; },
      },
    });
  }

  /** 一段文字 → 安全 HTML。解析器没下来或解析炸了就退回「转义 + 换行」，一个字都不少。
   *  末尾那一个换行要剪掉：marked 每个块后面都跟一个换行符，留在气泡里就是一个多余的文字节点
   *  （浏览器把它折叠成看不见，但 textContent 会多出一个字 —— 出字台架按字数对全文，一量就多 1）。 */
  function mdHtml(text) {
    var raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (MD_OK) {
      try { return marked.parse(raw).replace(/\s+$/, ''); } catch (e) { /* 掉到下面那条兜底 */ }
    }
    return '<p>' + esc(raw).replace(/\n/g, '<br>') + '</p>';
  }

  /** 回执正文：一律按 Markdown 摆 —— 不再猜「像不像」，猜就一定漏（有序列表、引用、单星号斜体都漏过）。
   *  真 JSON 装进围栏代码块，保住缩进和括号；原文永远在下面那条「原文」里，
   *  **渲染再怎么也该吃掉什么都能翻回来** —— 猜没了、证据也没丢。 */
  function receiptHtml(text) {
    var raw = String(text == null ? '' : text);
    if (!raw.trim()) raw = '(没有输出)';
    if (isJsonText(raw)) return '<pre><code>' + esc(raw) + '</code></pre>';
    var body = mdHtml(raw);
    // 只给「真被渲染过」的回执挂原文：一句话（只有 <p>/<br>）本来就是原样，
    // 一旦动了记号（标题 / 表格 / 列表 / 粗体 / 代码）才留 —— 渲染坏了能翻回来。
    if (!/<(?!\/?(p|br)\b)/.test(body)) return body;
    return body + '<details class="raw"><summary>原文</summary><pre>' + esc(raw) + '</pre></details>';
  }

  /** 整段就是一份 JSON（而不是一段提到花括号的话）—— 这种才值得按代码摆。 */
  function isJsonText(text) {
    var t = String(text || '').trim();
    if (!/^[\[{]/.test(t)) return false;
    try { JSON.parse(t); return true; } catch (e) { return false; }
  }

  /* ---------------- 正文里的本机路径：能点开（2026-11-24） ----------------
   * 用户问：「见行里这些文档输出，我能直接点击打开文件么？…另外可以直接打开文件位置么？」
   * 做法：渲染完的 DOM 上扫一遍文本节点，把**本机绝对路径**包成两颗按钮 —— 路径本身（点 = 默认程序打开）
   * 和紧跟的「位置」（点 = 资源管理器里选中）。原文一个字不改：路径仍在字里，能选中、能复制。
   * 为什么不在 Markdown 阶段替换：路径可能落在粗体、行内代码、表格格子里 —— 在字符串上替换会把
   * 星号、反引号这些记号一起包进按钮。
   * 认的边界（宁可少认，不许认错）：
   *   · 盘符开头（C:\… / C:/…）或 UNC（\\server\share\…），且**必须落在扩展名上**；
   *   · http(s):// 不认 —— 那是网址，点一下就离开了本页（界面的老规矩：没有这条路径）；
   *   · 中间允许空格（C:\Program Files\…），但结尾必须是扩展名，所以「放在 C:\a\b 里了」
   *     这种**没有扩展名**的不会被吞成一条假路径。
   */
  var FILE_EXTS = ['docx', 'doc', 'docm', 'pptx', 'ppt', 'pptm', 'xlsx', 'xls', 'xlsm', 'csv', 'pdf',
    'md', 'txt', 'json', 'zip', 'rar', '7z', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg',
    'mp4', 'mov', 'avi', 'mp3', 'wav', 'm4a', 'html', 'htm', 'xml', 'log', 'ini', 'yml', 'yaml',
    'py', 'sql', 'db', 'bak', 'tmp', 'rtf', 'wps', 'et', 'dps'];
  var FP_RE = new RegExp(
    // 前面不许紧挨着字母：https://… 里的那个 s: 也会被当成盘符，这一条把它挡在外面（.docx 结尾的网址照样不认）。
    '(?<![A-Za-z])(?:[A-Za-z]:[\\\\/]|\\\\\\\\[^\\s\\\\/]+[\\\\/])[^<>"|?*\\r\\n]{2,240}?\\.(?:' + FILE_EXTS.join('|') + ')'
    // 结尾边界（1.1.24）：点号只在**后面不再是字母数字**时才算边界（句号收尾），
    // 否则 D:\DumpStack.log.tmp 会被认成 D:\DumpStack.log，界面上留下半个 .tmp' 的碎片。
    + '(?=[\\s，。；：！？、）】》」』（,;:!?)\\]}>"\']|$|\\.(?![A-Za-z0-9]))',
    'gi'
  );

  /** 从一段文字里找出本机路径（返回 {start,end,path}，按出现顺序）。 */
  function findLocalPaths(text) {
    var out = [];
    if (!text || text.length < 6) return out;
    FP_RE.lastIndex = 0;
    var m;
    while ((m = FP_RE.exec(text))) {
      var file = m[0];
      if (file.length < 6) continue;
      out.push({ start: m.index, end: m.index + file.length, path: file });
      FP_RE.lastIndex = m.index + file.length;
    }
    return out;
  }

  /** 这条路径是不是一份 PPT 源稿（deck.json 或它的渲染件 .pptx）—— 是就给「改PPT」一颗按钮。 */
  function fpIsPptSource(file) {
    return /(^|[\\/])(deck\.json$|[^\\/]+\.pptx$)/i.test(String(file || ''));
  }

  /** 一条路径 → 两颗按钮（路径 / 位置），PPT 源稿再多一颗「改PPT」。用 textContent 写入，尖括号、& 不用转义。 */
  function fpChip(file) {
    var frag = document.createDocumentFragment();
    var open = document.createElement('button');
    open.type = 'button';
    open.className = 'fp';
    open.setAttribute('data-fp', file);
    open.title = '点击用默认程序打开';
    open.textContent = file;
    frag.appendChild(open);
    var loc = document.createElement('button');
    loc.type = 'button';
    loc.className = 'fp-loc';
    loc.setAttribute('data-fp-loc', file);
    loc.title = '在资源管理器里找到它';
    loc.textContent = '位置';
    frag.appendChild(loc);
    // 2.12.0：用户「出来 deck.json，应该有地方让我点击一键跳转进入修改意见界面」——
    // 面板就在这个项目上摊开，人点一下就指着某一页说改什么，不用再去挑目录。
    if (fpIsPptSource(file)) {
      var edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'fp-ppt';
      edit.setAttribute('data-fp-ppt', file);
      edit.title = /\.pptx$/i.test(file)
        ? '打开 PPT 页选区，改同一目录里的源稿 deck.json'
        : '打开 PPT 页选区，指着这一页的某段字或图表说改什么';
      edit.textContent = '改PPT';
      frag.appendChild(edit);
    }
    return frag;
  }

  /**
   * 把 root 里所有文本节点中的本机路径换成按钮。
   * 幂等：已经包过的（按钮里面）跳过 —— 流式每一拍都会整段重画，不能越包越厚。
   */
  function decorateFilePaths(root) {
    if (!root || !root.ownerDocument || !document.createTreeWalker) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var hits = [];
    var node = walker.nextNode();
    while (node) {
      var parent = node.parentNode;
      if (parent && !(parent.closest && parent.closest('.fp, .fp-loc, .fp-ppt'))) {
        var found = findLocalPaths(node.nodeValue);
        if (found.length) hits.push({ node: node, found: found });
      }
      node = walker.nextNode();
    }
    hits.forEach(function (hit) {
      var text = hit.node.nodeValue;
      var parent = hit.node.parentNode;
      // 整段行内代码**就是**这条路径（模型常这么写）：下面把「位置」挪到代码块外面 ——
      // 泡在代码底色里会被看成代码的一部分。
      var codeIsPath = parent && parent.tagName === 'CODE' && parent.textContent.trim() === hit.found[0].path;
      var frag = document.createDocumentFragment();
      var at = 0;
      hit.found.forEach(function (item) {
        if (item.start > at) frag.appendChild(document.createTextNode(text.slice(at, item.start)));
        frag.appendChild(fpChip(item.path));
        at = item.end;
      });
      if (at < text.length) frag.appendChild(document.createTextNode(text.slice(at)));
      // 整段行内代码就是这条路径时，「位置」「改PPT」两颗按钮都挪到代码块外面（泡在代码底色里像代码的一部分）。
      var outside = codeIsPath ? frag.querySelectorAll('.fp-loc, .fp-ppt') : null;
      parent.replaceChild(frag, hit.node);
      if (outside && parent.parentNode) {
        for (var i = 0; i < outside.length; i += 1) parent.parentNode.insertBefore(outside[i], parent.nextSibling);
      }
    });
  }

  /* ================= 跟底与「回到底部」（0.85.7） =================
   * 用户 2026-11-20 的三句话：
   *   ① 「每次缩放成小窗，再打开，文本就会上移，不在最后一行。」
   *   ② 「加一个可以一键移动到聊天框最底的按钮……需要下移时才出现，已经在最底了就不要出现了。」
   *   ③ 「跟着每个会话走。」—— 跟底状态与那颗钮属于**当前这条会话**，换会话就重判一次。
   *
   * 以前 scrollBottom() 是「不管人正看哪儿，一有新内容就拽到底」：想往上翻两屏看看刚才那步，
   * 一个工具回执、一次状态行换字就把他拽回最后一行。现在只认一个意图 followTail.on：
   *   · 人在离底 24px 以内（自己滚回来的也算）→ on：后面进来的内容继续跟着走；
   *   · 人往上翻出去 → off：再进来的内容**一个像素都不动滚动位置**，右下角冒出那颗「回到底部」；
   *   · 点那颗钮 / 自己滚回底 / 自己发消息 / 换会话 / 清屏 → on，钮收掉。
   * 缩窗再打开（①）走 reflowBottom()：消息区尺寸一变（或窗口重新可见、改缩放档），只要还在跟底，
   * 就在下一帧重新钉到底 —— 浏览器重排后是按旧 scrollTop 还原的，这正是「文本上移」的来源。
   */
  var BOTTOM_GAP = 24;                    // 离底 24px 以内算「在最后一行」
  var followTail = { on: true, raf: 0, jump: 0 };

  function nearBottom(box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight <= BOTTOM_GAP;
  }

  /** 那颗钮出不出：有东西可翻、人又不在底 —— 才出。 */
  function syncJumpBtn() {
    var btn = $('#jumpBottom');
    var box = $('#messages');
    if (!btn || !box) return;
    var scrollable = box.scrollHeight - box.clientHeight > BOTTOM_GAP;
    btn.hidden = !scrollable || nearBottom(box) || followTail.jump > Date.now();
  }

  /** 钉到底。force = 「这一下就是人要的最新」；没跟底时一个像素都不动（别把人拽回来）。 */
  function scrollBottom(force) {
    var box = $('#messages');
    if (!box) return;
    if (force) followTail.on = true;
    if (!followTail.on) { syncJumpBtn(); return; }
    box.scrollTop = box.scrollHeight;
    if (force) syncJumpBtn();
  }

  /** 布局要变了（缩放 / 缩成小窗再打开 / 侧栏收放 / 窗口重新可见）：下一帧还在跟底就重新钉到底。 */
  function reflowBottom() {
    if (followTail.raf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    followTail.raf = raf(function () {
      followTail.raf = 0;
      var box = $('#messages');
      if (followTail.on && box) box.scrollTop = box.scrollHeight;
      syncJumpBtn();
    });
  }

  /** 那颗钮：平滑滚到底；这段里的滚动事件是自己滚的，别当成「人往上翻了」。 */
  function jumpToBottom() {
    var box = $('#messages');
    if (!box) return;
    followTail.on = true;
    followTail.jump = Date.now() + 700;
    syncJumpBtn();
    try {
      box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    } catch (e) {
      box.scrollTop = box.scrollHeight;
    }
    setTimeout(function () { followTail.jump = 0; syncJumpBtn(); }, 720);
  }

  /** 换会话 / 清屏：跟底回到默认（每条会话一份，不带着上一家的位置走）。 */
  function resetFollowTail() {
    followTail.on = true;
    followTail.jump = 0;
    syncJumpBtn();
  }

  (function watchMessages() {
    var box = $('#messages');
    if (!box) return;
    box.addEventListener('scroll', function () {
      if (followTail.jump > Date.now()) return;
      followTail.on = nearBottom(box);
      syncJumpBtn();
    }, { passive: true });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(reflowBottom).observe(box);
    window.addEventListener('resize', reflowBottom);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) reflowBottom(); });
    var btn = $('#jumpBottom');
    if (btn) btn.addEventListener('click', jumpToBottom);
  })();

  /* ================= 侧栏收起 / 聊天缩放 / 自适应（0.27.5） =================
   *
   * 三件事共用一组偏好，都存在 localStorage 的 seeact.ui.* 下：
   *   seeact.ui.sidebar   'collapsed' | 'open'
   *   seeact.ui.zoom      1.0 | 1.1 | 1.25 | 0.9 | 0.8（步骤见 ZOOM_STEPS）
   * 为什么要存：侧栏是否收起、界面字号多大，是**人和这块屏幕的约定**，
   * 每次重开都弹回默认值等于没记住（用户明确要求"支持展开和收起"）。
   */
  var UI_PREFS_KEY = {
    sidebar: 'seeact.ui.sidebar',
    zoom: 'seeact.ui.zoom',
    summary: 'seeact.ui.summary',
    sideWidth: 'seeact.ui.sidebarWidth'
  };
  /** 缩放档位：0.8 ~ 1.5。不写字号，只乘一个系数 —— 规范里的字号档保持不变。 */
  var ZOOM_STEPS = [0.8, 0.9, 1.0, 1.1, 1.25, 1.4, 1.5];
  var ZOOM_DEFAULT = 1.0;

  function readPref(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (e) { return fallback; }
  }

  function writePref(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (e) { /* 存不了不影响这次 */ }
  }

  function isSidebarCollapsed() {
    return $('#sidebar').classList.contains('collapsed');
  }

  var sideAnimTimer = 0;

  /**
   * 收起/展开侧栏。
   *
   * 收起时把展开按钮摆出来 —— 不给按钮人就找不回来了（只能按 Ctrl+B，而没人知道那个快捷键）。
   * 窄屏（< 720）起步就收起：那个宽度下 240px 的侧栏会挤掉一半对话区。
   */
  function setSidebarCollapsed(collapsed, persist) {
    var sidebar = $('#sidebar');
    /* 0.89.0：只有这一次离散的收起/展开才挂 .3s 缓动（DSH 口径）——
       平时 #sidebar 上没有 width 过渡：窗口缩放会重算 --side-w，挂着缓动侧栏会追着窗口边缘慢半拍。
       320ms 比 300ms 的过渡略长，落地后再摘标记，别让最后一帧被掐。 */
    var root = document.documentElement;
    root.classList.add('side-animating');
    clearTimeout(sideAnimTimer);
    sideAnimTimer = setTimeout(function () { root.classList.remove('side-animating'); }, 320);
    if (collapsed) sidebar.classList.add('collapsed');
    else sidebar.classList.remove('collapsed');
    /* 同一个图标两用（0.89.x）：只换说明，不换位置 —— 位置交给顶栏，跟着卡走 */
    var toggle = $('#sideToggle');
    if (toggle) {
      var label = collapsed ? '展开侧栏' : '收起侧栏';
      toggle.title = label + '（Ctrl+B）';
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
    if (persist !== false) writePref(UI_PREFS_KEY.sidebar, collapsed ? 'collapsed' : 'open');
  }

  /* ================= 侧栏宽度：拖那条分界线（0.74.0） =================
   *
   * 用户 2026-11-18 圈着侧栏与对话区之间的分界：「侧边栏和对话框改成可拖动，侧边栏自动缩放，
   * 然后记住位置」，紧接着一句「最左位置就是现在这样」。三条口径：
   *   · 左端 = 240px（现状），只许往右拉；右端 = 窗口 45% 且不超过 560px，给正文留地方；
   *   · 记的是**占窗口宽度的比例**（seeact.ui.sidebarWidth），不是死 px ——
   *     窗口变宽侧栏跟着长、变窄退回到 240，这就是「自动缩放」；重开窗口还是同一个宽度；
   *   · 双击那条线 / 分隔条上按 Home = 回 240 并清掉记忆（读坏了、拉歪了都有路回来）。
   * 宽度走 CSS 变量 --side-w 而不是内联 width：#sidebar.collapsed 的 width:0 要还能压过它。
   */
  var SIDE_MIN = 240;
  var SIDE_MAX_PX = 560;
  var SIDE_MAX_RATIO = 0.45;

  function sideMaxWidth() {
    var win = window.innerWidth || 1200;
    return Math.max(SIDE_MIN, Math.min(SIDE_MAX_PX, Math.round(win * SIDE_MAX_RATIO)));
  }

  /** 偏好里存的是比例；没拖过 / 读坏了就回 240（最左 = 现状）。 */
  function sideWidthFromPref() {
    var ratio = parseFloat(readPref(UI_PREFS_KEY.sideWidth, ''));
    var win = window.innerWidth || 1200;
    if (!isFinite(ratio) || ratio <= 0) return SIDE_MIN;
    return Math.round(ratio * win);
  }

  /** 夹进 240 … min(560, 45% 窗口) 再写到 CSS 变量；persist=true 时按窗口比例记下当前宽度。 */
  function applySideWidth(px, persist) {
    var win = window.innerWidth || 1200;
    var w = Math.max(SIDE_MIN, Math.min(Math.round(px), sideMaxWidth()));
    document.documentElement.style.setProperty('--side-w', w + 'px');
    if (persist) writePref(UI_PREFS_KEY.sideWidth, (w / win).toFixed(4));
    var split = $('#sideSplit');
    if (split) split.setAttribute('aria-valuenow', String(w));
    return w;
  }

  /** 双击 / Home：回 240，并把人拖过的记忆清掉。 */
  function resetSideWidth() {
    try { localStorage.removeItem(UI_PREFS_KEY.sideWidth); } catch (e) { /* 存不了不影响这次 */ }
    applySideWidth(SIDE_MIN, false);
  }

  function wireSideSplit() {
    var split = $('#sideSplit');
    var sidebar = $('#sidebar');
    if (!split || !sidebar) return;

    split.addEventListener('pointerdown', function (event) {
      if (event.button !== 0) return;
      // 别 preventDefault：那会把 dblclick 的鼠标事件一起吞掉，双击复位就失效了。
      // 选中文字由 html.side-dragging 的 user-select:none 挡住。
      var startX = event.clientX;
      var startW = sidebar.getBoundingClientRect().width;
      var moved = false;
      split.classList.add('dragging');
      document.documentElement.classList.add('side-dragging');
      // 抓住指针：拖到窗口外面再松手也能收到 up，不然会卡在「拖拽中」
      try { split.setPointerCapture(event.pointerId); } catch (e) { /* 老内核没有就算了 */ }
      function move(e) {
        if (e.clientX === startX && !moved) return;
        moved = true;
        applySideWidth(startW + e.clientX - startX, false);
      }
      function up() {
        split.classList.remove('dragging');
        document.documentElement.classList.remove('side-dragging');
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', up);
        split.removeEventListener('pointercancel', up);
        try { split.releasePointerCapture(event.pointerId); } catch (e) { /* 已经松开 */ }
        // 没动过就别写偏好：点一下分界线不该顺手把宽度记一遍
        if (moved) applySideWidth(sidebar.getBoundingClientRect().width, true);
      }
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', up);
      split.addEventListener('pointercancel', up);
    });

    // 键盘也能调：分隔条是 tabindex=0 的 role=separator
    split.addEventListener('keydown', function (event) {
      var step = event.shiftKey ? 48 : 16;
      var cur = sidebar.getBoundingClientRect().width;
      if (event.key === 'ArrowLeft') { event.preventDefault(); applySideWidth(cur - step, true); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); applySideWidth(cur + step, true); }
      else if (event.key === 'Home') { event.preventDefault(); resetSideWidth(); }
    });
    split.addEventListener('dblclick', resetSideWidth);
  }

  function currentZoom() {
    var v = parseFloat(readPref(UI_PREFS_KEY.zoom, String(ZOOM_DEFAULT)));
    return isFinite(v) && v > 0.5 && v < 3 ? v : ZOOM_DEFAULT;
  }

  /**
   * 套用缩放：优先让壳子改 WebView2 的 ZoomFactor（真正的浏览器缩放，文字重渲染不发虚）；
   * 没有壳子（--browser 回退）时降级成根节点 zoom，观感差一点但至少能用。
   *
   * 为什么不直接改 document.body.style.zoom：那个属性会让**滚动条和定位**一起缩放，
   * WebView2 下还会出现亚像素模糊（正是上一版花很久才修掉的「文字发虚」）。
   * 改一个 CSS 变量、由样式表乘上去，栅格化仍是整数像素。
   */
  function applyZoom(scale) {
    var s = Math.round(scale * 1000) / 1000;
    // 有壳子就让 WebView2 做浏览器级缩放（文字重新栅格化，不发虚）；
    // 没有壳子（--browser 回退）才退回 CSS zoom —— 观感差一点，但至少能用。
    if (shellSend({ type: 'ui:zoom', value: s })) {
      document.documentElement.style.zoom = '';
    } else {
      document.documentElement.style.zoom = String(s);
    }
    // 这个变量留给以后的「只缩放文字」档；当前缩放走上面的整页缩放。
    document.documentElement.style.setProperty('--ui-scale', String(s));
    writePref(UI_PREFS_KEY.zoom, String(s));
    paintZoomChip(s);
    reflowBottom(); // 0.85.7：缩放会重排，跟底的人不该被留在半截（CSS zoom 那条路 RO 不一定响）
  }

  /**
   * 顶栏的比例胶囊（1.1.27）。
   *
   * 为什么放顶栏而不是弹个浮层：用户要的是「缩放完了知道现在是多少」—— 那是**状态读数**，
   * 闪一下就消失等于没给。100% 是默认档，不占位（和费用胶囊同一套显隐口径）。
   * 点它是 Ctrl+0 的同一个入口（stepZoom(0)），打字打到一半也能一眼点回去。
   */
  function paintZoomChip(scale) {
    var chip = $('#zoomChip');
    if (!chip) return;
    var pct = Math.round(scale * 100);
    chip.textContent = pct + '%';
    // 100% 就是「原样」，不需要提醒 —— 那就整颗不露，顶栏不留空格。
    chip.hidden = pct === 100;
    if (pct !== 100) chip.title = '当前缩放 ' + pct + '%：点一下回到默认 100%（Ctrl+0）';
  }

  /** stepZoom(+1/-1) 走档位；stepZoom(0) 回 100%。 */
  function stepZoom(direction) {
    var cur = currentZoom();
    if (direction === 0) { applyZoom(ZOOM_DEFAULT); return; }
    // 找当前档在表里的位置（容差 0.01，存储可能被四舍五入过）
    var index = 0;
    var best = Infinity;
    for (var i = 0; i < ZOOM_STEPS.length; i += 1) {
      var d = Math.abs(ZOOM_STEPS[i] - cur);
      if (d < best) { best = d; index = i; }
    }
    var next = Math.max(0, Math.min(ZOOM_STEPS.length - 1, index + direction));
    applyZoom(ZOOM_STEPS[next]);
  }

  /**
   * 按当前窗口尺寸自适应（0.27.5）。
   *
   * 用户要的"动态适配不同分辨率"，落到三条能实测的规则上：
   *   1. 窄屏（< 900）：侧栏自动收起 —— 240px 侧栏 + 860 对话区放不下，横挤必出横向滚动；
   *   2. 矮屏（< 620 高）：把对话区上下留白收掉，别让空态被裁；
   *   3. 超宽屏（> 1500）：对话区仍限 860 居中（规范硬约束，不跟着拉满 —— 一行太长读不动）。
   * 只在**跨越阈值**时动作，不做逐像素响应，避免拖动窗口时侧栏反复闪。
   */
  function applyResponsive() {
    var w = window.innerWidth || 1200;
    var h = window.innerHeight || 800;
    document.documentElement.classList.toggle('narrow', w < 900);
    document.documentElement.classList.toggle('short', h < 620);
    document.documentElement.classList.toggle('wide', w > 1500);
    // 小窗被拖小（0.35.0）：正文先让位给输入行，别把「发送」顶出画面。
    document.documentElement.classList.toggle('tiny', mini.compact && h < 210);
    // 1.1.42：附件条 / 排队条占了地方，正文连一行都放不下时整行让位（见 fitMini）
    fitMini();
    // 窄屏且用户没手动固定过：自动收起（persist=false，不覆盖用户的选择）
    if (w < 900 && !readPref(UI_PREFS_KEY.sidebar, '')) {
      setSidebarCollapsed(true, false);
    }
    // 侧栏宽度按比例跟窗口走（0.74.0）：变宽跟着长、变窄最多退到 240（不写偏好，只改显示）
    applySideWidth(sideWidthFromPref(), false);
  }

  /* ================= 小窗（0.28.0） =================
   *
   * 用户要的：它开始点/打字时，界面自己缩成一个贴边小窗，位置和透明度能调 ——
   * 这样人一边看它动手，一边还能看被操作的那个程序。
   *
   * 分工：
   *   · **缩窗口**是壳子的事（installer\shell\Program.cs）：改尺寸、贴边、置顶、透明度；
   *   · **小窗里显示什么**是这里的事：状态点、当前动作、最近一句话、贴边/透明度控件。
   *   浏览器里没有壳子（--browser 回退）：小窗按钮隐藏，其余界面照常。
   */
  var MINI_AUTO_KEY = 'seeact.ui.autocompact';
  var MINI_OPACITY_KEY = 'seeact.ui.opacity';
  var mini = {
    supported: !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage),
    compact: false,
    manual: false,
    edge: 'right',
    opacity: 0.92,
    // 置顶（0.85.2）：默认置顶；真源在壳子（ui-prefs.json 的 locked，shell:state 会回传），
    // 页面只做即时反馈，不再另存一份 localStorage —— 两个真源迟早对不上。
    locked: true,
    // 自动缩窗的排队（0.53.0）：模型一动屏幕就缩，但等审批/接手会在同一个心跳里插进来，
    // 所以先排 160 ms —— 有卡片就把这次缩窗取消，别让人看见窗口「缩了又弹」。
    enterTimer: 0,
    // 人在任务中途亲手点了「展开」：这一轮剩下的步骤别再自动缩回去（下一轮开始时复位）。
    autoOff: false,
    lastLine: ''
  };

  function shellSend(message) {
    if (!mini.supported) return false;
    try { window.chrome.webview.postMessage(message); return true; }
    catch (e) { return false; }
  }

  function miniAutoOn() {
    return readPref(MINI_AUTO_KEY, 'on') !== 'off';
  }

  /** 小窗只有一行：回执里的 Markdown 记号（# / ** / 行内代码 / 表格竖线）抹掉再上，别把记号端到人脸上。 */
  function miniReceipt(text) {
    var t = String(text || '')
      .replace(/^[\s>#]+/gm, '')                 // 行首标题 / 引用记号
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')       // **粗体**
      .replace(/\x60([^\x60\n]+)\x60/g, '$1')    // 行内代码
      .replace(/^\s*\|(.+)\|\s*$/gm, '$1')       // 表格整行
      .replace(/^\s*[-*+]\s+/gm, '')             // 圆点
      .replace(/\s*\|\s*/g, ' ')                 // 表格竖线
      .replace(/\s+/g, ' ')
      .trim();
    return t.length > 42 ? t.slice(0, 42) + '…' : t;
  }

  function setMiniText(act, text) {
    if (act != null) {
      $('#miniAct').textContent = act;
      $('#miniAct').classList.toggle('idle', act === '待命');
    }
    if (text != null) {
      mini.lastLine = String(text).replace(/\s+/g, ' ').trim();
      $('#miniText').textContent = mini.lastLine;
    }
  }

  function setMiniBusy(busy) {
    var dot = $('#miniDot');
    if (!dot) return;
    dot.className = 'mini-dot' + (busy ? ' busy' : '');
  }

  /**
   * 小窗版面自证（1.1.42）：380×250 里附件条 + 排队条一起来时，正文那块只剩 37px，
   * 「当前动作」和「最近一句话」都被切成半行字（实测 7px / 9px）。放不下一整行就别硬挤 ——
   * 整行让位给上面那行动作，人至少看得清它在干什么。
   * 判据是实测高度，不是窗口高度：同样 250px，没有附件、没有排队时正文该照常显示。
   */
  function fitMini() {
    var text = $('#miniText');
    if (!text) return;
    // 这个标记和大窗那套一样挂在 <html> 上（tiny / narrow / short 都在那儿），
    // 规则写的是 html.compact.cramped —— 挂到 #mini 上就一条都命不中。
    var root = document.documentElement.classList;
    root.remove('cramped');
    if (mini.compact && text.offsetHeight > 0 && text.offsetHeight < 16) root.add('cramped');
  }

  /**
   * 小窗顶部的「置顶」按钮（0.85.2）：置顶 = TopMost，一直在最前；取消 = 普通窗口，会被别的窗口盖住。
   * 图标是用户给的「上面一横 + 上升箭头」，按钮文字「置顶」；亮着 = 已置顶。
   */
  function paintMiniLock(on) {
    var btn = $('#miniLock');
    if (!btn) return;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '取消置顶' : '置顶');
    btn.title = on
      ? '已置顶：小窗始终在最前面；点一下取消，可被其他窗口盖住。'
      : '未置顶：点一下让小窗始终在最前面。';
  }

  function enterMini(manual) {
    if (!mini.compact) {
      mini.compact = true;
      mini.manual = Boolean(manual);
      document.documentElement.classList.add('compact');
      setMiniBusy(true);
      shellSend({ type: 'ui:compact', on: true, edge: mini.edge, opacity: mini.opacity });
    } else if (manual) {
      mini.manual = true;
    }
    /*
     * 1.1.42：大窗里写了一半、还没发出去 —— 缩窗时把它搬进小窗那格（附件和排队另有两处跟着走：
     * renderAttachments 画 #miniAttach、renderQueue 画 #miniQueue）。
     * 用户 2026-11-26：「我在大窗输入信息后，缩成小窗信息就没有了」—— 0.56.0 只做了反方向
     * （小窗 → 展开），大窗这半句原来就留在被藏掉的 #app 里，小窗输入框是空的。
     */
    var carryIn = $('#input');
    var carryOut = $('#miniInput');
    if (carryIn && carryOut && String(carryIn.value || '').trim()) {
      var carried = String(carryIn.value);
      carryOut.value = carryOut.value ? (carryOut.value.replace(/\s+$/, '') + ' ' + carried.trim()) : carried;
      carryIn.value = '';
      autoGrow();
    }
    renderQueue();
    renderAttachments();
    cancelMiniEnter();
    // 别让隐藏的输入框继续占着键盘焦点 —— 它一占，agent 在别的窗口里打的字就进不来
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
    applyResponsive();
  }

  function exitMini() {
    cancelMiniEnter();
    if (!mini.compact) return;
    mini.compact = false;
    mini.manual = false;
    document.documentElement.classList.remove('compact');
    shellSend({ type: 'ui:compact', on: false });
    setMiniBusy(false);
    applyResponsive();
    // 0.56.0：小窗里还留着半句话就展开 —— 把它挪进大窗输入框，别跟着小窗一起消失
    // （人写了一半、窗口自己回到大窗，字没了就是「录入的信息展开后就没有了」）。
    // 1.1.42：大窗那格也有字时**接在后面**，不再整句丢掉（缩窗→展开来回两趟，两边都可能留着半句）。
    var miniInput = $('#miniInput');
    var mainInput = $('#input');
    if (miniInput && mainInput && miniInput.value) {
      mainInput.value = mainInput.value
        ? (mainInput.value.replace(/\s+$/, '') + '\n' + miniInput.value)
        : miniInput.value;
      miniInput.value = '';
      autoGrow();
    }
    // 任务还在跑的时候别抢焦点：一抢，agent 正在别的窗口里打的字就丢了。
    if (!state.running) { try { $('#input').focus(); } catch (e) {} }
    reflowBottom(); // 0.85.7：小窗展开这一拍重排最狠 —— 跟底的人要回到最后一行
  }

  /*
   * 小窗什么时候缩、什么时候回来（0.53.0 用户口径：
   * 「执行任务时应该一直小窗，等一个任务执行完、或者需要用户介入时才切回大窗」）。
   *
   * 旧做法（0.28.0–0.52.x）是每一条工具回执后 2.4 秒自动还原 —— 模型想 10 秒就缩回大窗、
   * 下一条动作又缩回去，整个任务来回闪。现在只有三个出口：
   *   · 这一轮结束（end）→ 还原；
   *   · 出事（error）或人按停（result.stopped）→ 还原；
   *   · 要人点头（approval）/ 要人接手（handover）→ 还原并抬到前面 —— 卡片只在大窗里。
   * 其余时间一直小窗，包括模型在两拍之间思考的那十几秒。
   */
  function scheduleMiniEnter() {
    if (!mini.supported || mini.compact || mini.manual || mini.autoOff) return;
    if (!miniAutoOn() || !state.running) return;
    cancelMiniEnter();
    mini.enterTimer = setTimeout(function () {
      mini.enterTimer = 0;
      // 排队期间可能已经结束 / 已弹卡 / 人亲手展开了 —— 任何一个都不该再缩。
      if (!mini.compact && !mini.manual && !mini.autoOff && state.running) enterMini(false);
    }, 160);
  }

  function cancelMiniEnter() {
    if (!mini.enterTimer) return;
    clearTimeout(mini.enterTimer);
    mini.enterTimer = 0;
  }

  /*
   * 小窗拖边改大小（0.53.0）。
   *
   * 0.35.0 把命中区写在壳子的 WM_NCHITTEST 里，但小窗的客户区整块被 WebView2 的子窗口盖着，
   * 鼠标落在上面时那条消息发给子窗口，外壳根本收不到 —— 所以拖边一直没生效（用户 2026-11-17：
   * 「不支持拖动缩放」）。现在由页面量出「按在哪条边/哪个角」，发 ui:resize 让壳子起系统那套
   * 模态缩放（ReleaseCapture + WM_NCLBUTTONDOWN，和拖标题栏同一条路）。
   * 8 CSS 像素比壳子那边的 6 略宽一点，人按得着；按钮/输入框压在上面时不抢。
   */
  var MINI_GRIP = 8;
  var MINI_CURSORS = {
    left: 'ew-resize', right: 'ew-resize', top: 'ns-resize', bottom: 'ns-resize',
    topleft: 'nwse-resize', bottomright: 'nwse-resize', topright: 'nesw-resize', bottomleft: 'nesw-resize'
  };

  function miniEdgeAt(x, y) {
    if (!mini.compact) return '';
    var w = window.innerWidth || 0;
    var h = window.innerHeight || 0;
    if (w <= 0 || h <= 0) return '';
    var left = x <= MINI_GRIP;
    var right = x >= w - MINI_GRIP;
    var top = y <= MINI_GRIP;
    var bottom = y >= h - MINI_GRIP;
    if (top && left) return 'topleft';
    if (top && right) return 'topright';
    if (bottom && left) return 'bottomleft';
    if (bottom && right) return 'bottomright';
    if (left) return 'left';
    if (right) return 'right';
    if (top) return 'top';
    if (bottom) return 'bottom';
    return '';
  }

  /** 控件压在边上时以控件为准：点按钮就该点按钮，不能变成改窗口大小。 */
  function miniEdgeGuard(target) {
    if (!target || !target.closest) return false;
    return !!target.closest('button, input, textarea, select, a, label, summary');
  }

  function onMiniPointerMove(event) {
    if (!mini.supported || !mini.compact) {
      if (document.documentElement.style.cursor) document.documentElement.style.cursor = '';
      return;
    }
    var hit = miniEdgeGuard(event.target) ? '' : miniEdgeAt(event.clientX, event.clientY);
    document.documentElement.style.cursor = hit ? MINI_CURSORS[hit] : '';
  }

  function onMiniPointerDown(event) {
    if (!mini.supported || !mini.compact || event.button !== 0) return;
    if (miniEdgeGuard(event.target)) return;
    var hit = miniEdgeAt(event.clientX, event.clientY);
    if (!hit) return;
    // 壳子接手后这条指针序列会被模态缩放循环接管；页面这边先吞掉，别顺手选中文字。
    if (shellSend({ type: 'ui:resize', hit: hit })) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  document.addEventListener('pointermove', onMiniPointerMove, true);
  document.addEventListener('pointerdown', onMiniPointerDown, true);

  /** 哪些动作算「在动屏幕」—— 只有它们才值得把窗口让开。 */
  function isScreenAction(name, args) {
    var action = String((args && args.action) || '');
    // 0.85.1：判据和原先 DSH 插件那份（2.23.0 起插件侧缩窗已退役，独立版保留）对齐 ——
    // 「在**看**屏幕」（see shot / see ocr / see watch / act find）同样要让开：
    // 以前只认 7 个 act + 4 个 browser，于是「先看一眼再动手」的活全程窗口都杵在前面，
    // 10 分钟一次没缩（2026-11-19 诊断包，用户原话「不会自动小窗」）。
    // 但 see status/stop、act status/arm、收放自己的那几个不算：它们不是动手，缩了反而白闪。
    if (name === 'see') return ['status', 'stop', 'config'].indexOf(action) < 0;
    if (name === 'act') return ['status', 'arm'].indexOf(action) < 0;
    if (name === 'browser') return ['status', 'close', 'shutdown'].indexOf(action) < 0;
    return false;
  }

  /* 工具名 + 动作 → 一句人话。小窗动作行、步骤卡摘要、状态行、进度条共用这一份 —— 别各写一套，
     不然「看一眼屏幕」只在小窗里说，大窗还在报参数 JSON。认不出返回 null，调用方自己退回原文。 */
  // 0.93.1：补了几条常用的（找控件 / 等条件 / 读表格 / 定时任务…）—— 没进表的动作仍退回「see watch」这种原文。
  var ACTION_LABELS = {
    'act.click': '点一下', 'act.type': '打字', 'act.key': '按键', 'act.drag': '拖一下',
    'act.scroll': '滚动', 'act.flow': '连做几步', 'act.launch': '打开窗口',
    'act.find': '找控件', 'act.activate': '切到前台', 'act.wait': '等条件', 'act.grid': '读表格', 'act.close': '关窗口',
    'browser.click': '点网页', 'browser.type': '填表单', 'browser.keys': '按键', 'browser.hover': '悬停',
    'browser.open': '打开网页', 'browser.read': '读网页', 'browser.snapshot': '看页面',
    'browser.query': '找页面元素', 'browser.shot': '看一眼网页',
    'see.shot': '看一眼屏幕', 'see.ocr': '认屏幕上的字', 'see.watch': '等屏幕变化',
    'see.wait': '等条件', 'see.peek': '看上一张图',
    'schedule.add': '排定时任务', 'schedule.list': '看定时任务', 'schedule.pause': '停定时任务',
    'schedule.resume': '恢复定时任务', 'schedule.remove': '删定时任务', 'schedule.run': '补跑定时任务'
  };
  // 0.61.0：没有 action 的工具（shell / run_python / web_fetch）别显示成「shell undefined」。
  var PLAIN_LABELS = {
    file: '文件', shell: '跑命令', run_python: '跑 Python',
    web_fetch: '读网页', web_search: '搜网页', skill: '读技能', todo: '更新步骤'
  };

  function actionTitle(name, args) {
    var action = String((args && args.action) || '');
    var label = ACTION_LABELS[name + '.' + action];
    if (!label) return action ? null : (PLAIN_LABELS[name] || null);
    var detail = '';
    var a = args || {};
    if (action === 'click' || action === 'hover') {
      detail = a.text || a.ocr || a.query || a.selector || (a.x != null ? a.x + ',' + a.y : '');
    } else if (action === 'type') {
      detail = a.text || '';
    } else if (action === 'key' || action === 'keys') {
      detail = a.keys ? [].concat(a.keys).join('+') : (a.key || '');
    } else if (action === 'scroll') {
      detail = a.dy ? (Number(a.dy) < 0 ? '向上' : '向下') : '';
    } else if (action === 'launch') {
      detail = a.target || a.name || '';
    } else if (action === 'flow') {
      detail = a.steps && a.steps.length ? a.steps.length + ' 步' : '';
    } else if (action === 'open') {
      detail = a.url || '';
    }
    // 服务端给的 summary 有时是整段参数 JSON，塞进小窗又长又难看：只留前 18 个字。
    detail = String(detail || '').replace(/\s+/g, ' ').trim();
    if (detail.length > 18) detail = detail.slice(0, 18) + '…';
    return detail ? label + ' · ' + detail : label;
  }

  /** 状态行 / 进度条：人话优先；认不出就说「see watch」，最后才用工具名。 */
  function stepLine(name, args) {
    var title = actionTitle(name, args);
    if (title) return title;
    var action = String((args && args.action) || '');
    return action ? name + ' ' + action : (name || '动手');
  }

  function miniActionLine(name, args, summary) {
    var title = actionTitle(name, args);
    if (title) return title;
    var action = String((args && args.action) || '');
    var label = action ? (name + ' ' + action) : name;
    var detail = (summary && summary.charAt(0) !== '{') ? summary : '';
    detail = String(detail || '').replace(/\s+/g, ' ').trim();
    if (detail.length > 18) detail = detail.slice(0, 18) + '…';
    return detail ? label + ' · ' + detail : label;
  }

  function bindMini() {
    var once = $('#miniBtn');
    /*
     * 1.1.42：小窗里的正文要不要让位（见 fitMini）—— 窗口被拖小、附件条出现、排队条出现，
     * 都靠盯 #mini 的尺寸一条路兜住，不在每个调用点上各补一次。
     */
    if (typeof ResizeObserver === 'function' && $('#mini')) {
      new ResizeObserver(function () { fitMini(); }).observe($('#mini'));
    }
    // 浏览器回退（没有壳子）时「小窗」不出现 —— 那条 1px 分隔线是给它分组的，必须跟着一起藏，
    // 否则顶栏右沿只剩一条光秃秃的竖线（2026-11-16 用户看图问「录屏教学右边没有按钮了，为什么还要加个分隔符」）。
    if (!mini.supported) {
      once.hidden = true;
      var sep = document.querySelector('.top-actions .top-sep');
      if (sep) sep.hidden = true;
    }
    once.addEventListener('click', function () {
      if (mini.compact) exitMini();
      else { mini.autoOff = false; enterMini(true); }
    });
    $('#miniExpand').addEventListener('click', function () {
      // 人在任务途中亲手回过一次大窗：这一轮剩下的步骤别再自动缩回去。
      if (state.running) mini.autoOff = true;
      exitMini();
    });
    document.querySelectorAll('.mini-btn[data-dock]').forEach(function (item) {
      item.addEventListener('click', function () {
        mini.edge = item.getAttribute('data-dock');
        document.querySelectorAll('.mini-btn[data-dock]').forEach(function (b) { b.classList.toggle('on', b === item); });
        shellSend({ type: 'ui:dock', edge: mini.edge });
      });
    });
    var lockBtn = $('#miniLock');
    if (lockBtn) {
      paintMiniLock(mini.locked);
      lockBtn.addEventListener('click', function () {
        mini.locked = !mini.locked;
        paintMiniLock(mini.locked);
        // 只发指令；壳子改完 TopMost 会回一条 shell:state（含 locked/topmost），页面以它为准。
        shellSend({ type: 'ui:lock', on: mini.locked });
      });
    }
    var slider = $('#miniOpacity');
    slider.value = String(Math.round(mini.opacity * 100));
    slider.addEventListener('input', function () {
      mini.opacity = Math.max(0.35, Math.min(1, Number(slider.value) / 100));
      writePref(MINI_OPACITY_KEY, String(mini.opacity));
      shellSend({ type: 'ui:opacity', value: mini.opacity });
    });
    // 拖动：小窗没有系统标题栏，按下自绘标题栏时请壳子接管（ReleaseCapture + WM_NCLBUTTONDOWN）
    $('#miniHead').addEventListener('mousedown', function (event) {
      if (event.button !== 0) return;
      if (event.target.closest && event.target.closest('button')) return;
      shellSend({ type: 'ui:drag' });
    });
    if (mini.supported) {
      window.chrome.webview.addEventListener('message', function (event) {
        var st = event && event.data ? event.data : {};
        if (!st || st.type !== 'shell:state') return;
        // 留一份最新的壳子状态：排障时在 DevTools 里看 window.__shellState 一眼看到窗口尺寸/贴边/透明度，
        // 台架 tools\test-shell-ui.mjs 也靠它断言。
        try { window.__shellState = st; } catch (e) {}
        if (typeof st.edge === 'string') {
          mini.edge = st.edge;
          document.querySelectorAll('.mini-btn[data-dock]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-dock') === mini.edge); });
        }
        if (typeof st.opacity === 'number' && st.opacity > 0) {
          mini.opacity = st.opacity;
          $('#miniOpacity').value = String(Math.round(st.opacity * 100));
        }
        if (typeof st.locked === 'boolean' && st.locked !== mini.locked) {
          mini.locked = st.locked;
          paintMiniLock(mini.locked);
        }
        if (st.compact === true && !mini.compact) { mini.compact = true; document.documentElement.classList.add('compact'); applyResponsive(); }
        if (st.compact === false && mini.compact && !mini.manual) { mini.compact = false; document.documentElement.classList.remove('compact'); applyResponsive(); }
      });
      shellSend({ type: 'ui:hello' });
    }
    bindMiniComposer();
  }

  /** 小窗的输入行（0.35.0）：打字发送；麦克风按钮转给壳子听写。 */
  function bindMiniComposer() {
    var form = $('#miniForm');
    if (!form) return;
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      sendMessage($('#miniInput'));
    });
    $('#miniInput').addEventListener('keydown', function (event) {
      // 输入法在选字时按 Enter 是「上屏」，不是发送 —— 中文输入必须挡掉这种误发送。
      if (event.isComposing || event.keyCode === 229) return;
      // 插话（1.1.25 起改键）：运行中 Ctrl+Enter 立刻塞给它；普通 Enter 是排队（本轮跑完再发）。
      // Shift+Enter 不再兼管插话 —— 它本来就是换行，两个手势压同一个键时人按下去分不清（用户报「放不出来」）。
      // 1.1.26：有排队的先一口气把它们都插进去（照 DSH 那句「Cmd/Ctrl+Enter 插话发送全部排队消息」）。
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
        if (state.queue.length) { event.preventDefault(); steerQueueAll(); return; }
        if (state.running) { event.preventDefault(); steerMessage($('#miniInput')); return; }
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendMessage($('#miniInput'));
      }
    });
  }

  /* ================= 语音输入（0.35.0） =================
   *
   * 麦克风、录音、识别全在壳子里（installer\shell\Program.cs：Windows 自带的 zh-CN 听写引擎，
   * 离线、不要 key、不上传），页面只做三件小事：
   *   1. 点麦克风 / 按全局热键（默认 Ctrl+Alt+Space）→ 发 ui:voice 给壳子开始或停下；
   *   2. 壳子回来的字写进**当前那个**输入框（小窗时写小窗那格）；
   *   3. 出错时把原因说成人话（没麦克风 / 引擎缺失 / 被别的程序占着）。
   *
   * 为什么要壳子做：WebView2 里 getUserMedia 拿到的音轨还得有人转写；壳子能直接调
   * System.Speech，零配置。外接麦克风（如优篮子 Vibe Key）把按键配成发这个热键即可。
   *
   * B4（2026-12-14）：本地引擎**认不准 / 认不出**时留一条云端兜底。分工很干脆 ——
   * 壳子只管听写（不在 C# 里做音频编码），录音在页面里（MediaRecorder），转写在服务端
   * （POST /api/voice/transcribe，密钥不出服务端，见 src\agent\voice.mjs）。
   *   · 开关关着（默认）：一条音频都不上传，行为与 0.35.0 完全一样。
   *   · 开关开着：这一轮本地**一个字都没出**（引擎报错 / 说完没字）→ 自动云端转一遍填进去；
   *     本地出过字 → 不打扰，只在 hint 旁边留一颗「云端重转」，人觉得不像话再点。
   */
  var voice = {
    listening: false, base: '', hintBackup: '',
    /** 壳子在不在：在 = 本地听写可用；不在（浏览器打开）也可能只用云端那条 */
    hasShell: !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage),
    cloud: false,        // 云端兜底配全了没（/api/config 的 voiceReady.ok）
    recorder: null,      // 这一轮的录音器
    chunks: [],          // 录音碎片
    recMime: '',
    audio: null,         // 上一段录音（Blob），留给人「云端重转」
    localAdded: '',      // 本地这一轮追加进去的字（云端重转时整段换掉）
    gotLocal: false,     // 这一轮本地出过字
    forceCloud: false,   // 引擎报错：本地不可能再出字，直接走云端
    busy: false
  };

  /* 0.80.1：大窗 #micBtn 与小窗 #miniMic 共用这两段线描。
     以前听写时写 btn.textContent = '■' : '🎤'，会把大窗的内联 SVG 换成 emoji（直接掉字体），
     小窗干脆生来就是 🎤 —— 同一颗按钮两个窗口两个样。现在只走这里，别再往按钮里写 emoji。 */
  var MIC_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9.2" y="3" width="5.6" height="11" rx="2.8"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>';
  var MIC_STOP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.2"/></svg>';

  function paintMic(btn, on) {
    if (!btn) return;
    btn.innerHTML = on ? MIC_STOP_SVG : MIC_SVG;
  }

  /* ---- 云端兜底（B4）：页面录音 → 服务端转写 ---- */

  function voiceSay(text) {
    var hint = $('#hint');
    if (hint && text) hint.textContent = text;
  }

  function voiceRetryShow(show) {
    var btn = $('#voiceRetry');
    if (btn) btn.hidden = !show;
  }

  /** 开录。只在云端兜底配全时才碰麦克风；拿不到就安静地退回纯本地听写。 */
  function cloudStart() {
    if (!voice.cloud || voice.recorder) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      voiceSay('这个窗口录不了音（没有录音接口）—— 本地听写照常可用');
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var mime = '';
      ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].forEach(function (one) {
        if (!mime && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(one)) mime = one;
      });
      var rec;
      try {
        rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (error) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        voiceSay('录音器起不来：' + (error && error.message ? error.message : error));
        return;
      }
      voice.recorder = rec;
      voice.recMime = rec.mimeType || mime || 'audio/webm';
      voice.chunks = [];
      voice.gotLocal = false;
      voice.forceCloud = false;
      rec.addEventListener('dataavailable', function (event) {
        if (event.data && event.data.size) voice.chunks.push(event.data);
      });
      rec.addEventListener('stop', function () {
        stream.getTracks().forEach(function (track) { track.stop(); });
        voice.recorder = null;
        var parts = voice.chunks;
        voice.chunks = [];
        if (!parts.length) return;
        voice.audio = new Blob(parts, { type: voice.recMime });
        // 本地出过字：先不动人写的字，只留一颗「云端重转」
        if (voice.gotLocal && !voice.forceCloud) {
          voiceRetryShow(true);
          voiceSay('本地听写完了 · 不像话就点右边「云端重转」');
          return;
        }
        cloudTranscribe();
      });
      rec.start();
    }).catch(function (error) {
      voiceSay('麦克风没打开：' + (error && error.message ? error.message : error) + '（只用本地听写也能用）');
    });
  }

  /**
   * 配置到手（开机那颗 /api/config、或刚点完保存）就按它校准一次「云端那条通不通」，
   * 顺带把麦克风按钮的露不露脸、状态话一起更新 —— 保存完不用刷新页面才看到按钮。
   */
  function voiceApplyConfig(data) {
    voice.cloud = !!(data && data.voiceReady && data.voiceReady.ok);
    voiceRetryShow(false);
    [$('#micBtn'), $('#miniMic')].forEach(function (btn) {
      if (!btn) return;
      btn.hidden = !(voice.hasShell || voice.cloud);
      btn.title = voice.cloud ? '语音输入（本地优先，认不准走云端）' : '语音输入（Ctrl+Alt+Space）';
    });
    renderCfgVoiceState(data);
  }

  /** 停录。force = 本地这条路已经废了（引擎报错），出来的字必须靠云端。 */
  function cloudStop(force) {
    if (!voice.recorder) {
      if (force && voice.audio) cloudTranscribe();
      return;
    }
    voice.forceCloud = force === true;
    try { voice.recorder.stop(); } catch (error) { voice.recorder = null; }
  }

  /**
   * 把 voice.audio 发去服务端转写，结果写进当前输入框。
   * 替换语义：voice.base 是**开录前**输入框里的字，本地认的那一段整段换掉 ——
   * 这样「本地认出半句鬼话 → 云端重转」不会变成前后两段各说一半。
   */
  function cloudTranscribe() {
    if (!voice.cloud || !voice.audio || voice.busy) return;
    voice.busy = true;
    voiceRetryShow(false);
    voiceSay('正在云端转写…');
    var blob = voice.audio;
    api('/api/voice/transcribe', {
      method: 'POST',
      headers: { 'content-type': blob.type || 'audio/webm' },
      body: blob
    }).then(function (res) { return res.json(); }).then(function (data) {
      voice.busy = false;
      if (!data || data.ok !== true || !data.text) {
        voiceSay('云端转写失败：' + ((data && data.error) || '没给出原因'));
        return;
      }
      var input = voiceInput();
      if (!input) return;
      voice.base = voice.base + data.text;
      voice.localAdded = data.text;
      input.value = voice.base;
      try { input.focus(); } catch (error) { /* 焦点抢不到不影响字已经进去 */ }
      if (input === $('#input')) autoGrow();
      voiceSay('已用云端转写补上');
    }).catch(function (error) {
      voice.busy = false;
      voiceSay('云端转写没连上：' + (error && error.message ? error.message : error));
    });
  }

  function voiceInput() {
    return mini.compact ? $('#miniInput') : $('#input');
  }

  /** 附件加完把焦点还回「当前那个输入框」（1.1.42：小窗时是小窗那格 —— 以前无条件聚焦被藏掉的 #input）。 */
  function focusComposer() {
    try { voiceInput().focus(); } catch (e) { /* 拿不到就不抢焦点 */ }
  }

  function setVoiceUi(on, message) {
    voice.listening = on;
    [$('#micBtn'), $('#miniMic')].forEach(function (btn) {
      if (!btn) return;
      btn.classList.toggle('listening', on);
      paintMic(btn, on);
      btn.title = on ? '停止听写' : '语音输入（Ctrl+Alt+Space）';
    });
    var hint = $('#hint');
    if (hint) {
      if (on) {
        voice.hintBackup = hint.textContent;
        hint.textContent = '正在听……说完再按一次 Ctrl+Alt+Space 停下';
      } else {
        hint.textContent = message || voice.hintBackup || 'Enter 发送 · Shift+Enter 换行';
      }
    }
  }

  /** 把识别出来的字写进当前输入框。partial = 还在滚动的临时结果。 */
  function voiceApply(text, partial) {
    var input = voiceInput();
    if (!input) return;
    if (partial) {
      input.value = voice.base + text;
    } else {
      voice.base = voice.base + text;
      // B4：记住「这一轮本地认出了哪些字」—— 云端重转时整段换掉，不叠加
      voice.localAdded = voice.localAdded + text;
      voice.gotLocal = true;
      input.value = voice.base;
    }
    try { input.focus(); } catch (e) {}
    if (input === $('#input')) autoGrow();
  }

  function handleShellVoice(msg) {
    if (!msg) return;
    if (msg.state === 'listening') {
      if (!voice.listening) {
        var input = voiceInput();
        voice.base = input ? input.value : '';
        try { input.focus(); } catch (e) {}
      }
      setVoiceUi(true);
      return;
    }
    if (msg.state === 'idle') {
      setVoiceUi(false);
      // B4：这一轮说完（或引擎自己收尾）才决定要不要走云端 —— 本地出了字就只留「云端重转」
      cloudStop(false);
      return;
    }
    if (msg.state === 'error') {
      setVoiceUi(false);
      var why = msg.message || '语音输入不可用';
      $('#hint').textContent = why;
      setMiniText('语音输入：' + why, null);
      // B4：引擎这条路断了（没装中文引擎 / 麦克风被占）→ 手上这段录音还有用，交给云端
      cloudStop(true);
      return;
    }
    if (typeof msg.text === 'string' && msg.text) {
      if (!voice.listening) setVoiceUi(true);
      voiceApply(msg.text, msg.partial === true);
    }
  }

  function bindVoice() {
    var supported = voice.hasShell;
    [$('#micBtn'), $('#miniMic')].forEach(function (btn) {
      if (!btn) return;
      // 按钮在不在，要看「有没有一条路能用」—— 浏览器打开（没有壳子）时，云端配全了也能听写
      btn.hidden = !(supported || voice.cloud);
      btn.addEventListener('click', function () {
        if (voice.listening) {
          if (supported) shellSend({ type: 'ui:voice', on: false });
          setVoiceUi(false);
          cloudStop(false);
        } else {
          var input = voiceInput();
          voice.base = input ? input.value : '';
          voice.localAdded = '';
          voice.gotLocal = false;
          setVoiceUi(true);
          if (supported) shellSend({ type: 'ui:voice', on: true });
          cloudStart();
          // 没有本地引擎时，「说完停手」只能靠自己再点一下 —— 提示写清楚
          if (!supported) voiceSay('正在录……说完点一下麦克风就转写');
        }
      });
    });
    // 「云端重转」：拿上一段录音重转，整段换掉本地那次认字（不叠加）
    var retry = $('#voiceRetry');
    if (retry) {
      retry.addEventListener('click', function () {
        if (!voice.audio) { voiceSay('这段录音已经没了，重说一遍'); return; }
        voice.base = voice.base.slice(0, Math.max(0, voice.base.length - voice.localAdded.length));
        voice.localAdded = '';
        cloudTranscribe();
      });
    }
    // 配置来了才知道云端那条通不通（保存完那次也会走同一个函数，不用刷新页面）
    api('/api/config').then(function (res) { return res.json(); }).then(voiceApplyConfig).catch(function () {});
    if (!supported) return;
    window.chrome.webview.addEventListener('message', function (event) {
      var msg = event && event.data ? event.data : {};
      if (msg.type === 'shell:voice') handleShellVoice(msg);
    });
    // 热键存在配置里（agent.json）：每次打开界面把当前值交给壳子注册。
    api('/api/config').then(function (res) { return res.json(); }).then(function (data) {
      shellSend({ type: 'ui:hotkey', value: data.voiceHotkey || '' });
    }).catch(function () {});
  }

  /**
   * 往对话区追加一条 —— **所有**追加都走这里。
   *
   * 为什么要收口（0.27.3）：空态用 #messages.is-empty 做 flex 垂直居中，
   * 一旦有消息就必须撤掉这个类，否则 display:flex 会把聊天气泡也横向居中、
   * 整段对话变成居中的怪样子。收成一个函数，就不用去追每个 appendChild。
   */
  function appendMessage(row) {
    var box = $('#messages');
    box.classList.remove('is-empty');
    // 0.54.0：这一条不是「执行步骤」块本身 —— 说明动作之间插了别的东西（模型说话 / 审批 / 小字），
    // 这一块到此为止。下一动作另起一块，顺序才不会乱（步 3 不会跑到「它刚说的那句话」上面去）。
    if (!row.__stepGroup) state.stepGroup = null;

    box.appendChild(row);
    // 0.85.5：状态行说的是「现在」，新内容一律排在它上面 —— 所以它永远吊在最后一行（不占步骤块的位置）。
    if (status.row && row !== status.row) box.appendChild(status.row);
    scheduleFindRescan(); // 1.1.0：查着的时候又进来一条，命中数要跟着变
    return row;
  }

  /* ---- 状态行（0.85.5）----
   * 用户 2026-11-20 两张截图：「思考的时候这边加个思考中...」+「见行可以也加一下这个状态，
   * 思考中，需要用户确认，完成等等」。DSH 那行「深度求索中，用时 1 秒…」就是范本。
   *
   * 一行挂到底：整轮里它一直吊在对话区末尾，说的是**此刻**那一档 ——
   *   思考中…（N 秒） / 执行中 · 第 N 步 · <做什么> / 需要你确认 · 上面那张卡片 /
   *   需要你接手 · 上面那张卡片 / 完成 · N 步 · M 次动作 / 没做完 / 已停止 / 出错了。
   * 三条边界（别为了清爽破坏它们）：
   *   ① **不跟真内容抢位**：它永远在最后一行，新内容插在它上面；它自己不进 state.stepGroup
   *      （不算「说了句话」），否则一轮十步会被切成十个「执行步骤」块；
   *   ② **等模型的那几秒要会走秒**：停着不动的字看起来像卡住；
   *   ③ **停下来的结局要留着**：完成 / 没做完 / 已停止 / 出错了 停在那儿当回执，直到下一轮或换会话。
   * 小窗缩起来时这是唯一能看出「它还在动」的地方，思考中那一档同一句话也说一遍。
   */
  var status = { row: null, kind: '', text: '', base: '', timer: 0, startedAt: 0 };

  /* -- 会话列表上的状态点（0.85.5） ---------------------------------------------
   * 照 DSH 左栏那样给每条会话一颗点：「这条现在在哪一档 / 上一轮怎么收的」，一眼看得出来。
   * 只有一条会话能真跑（openSession 在跑时直接 return），所以点说的是两件事：
   *   ① 跑着的这条现在在哪一档、走了多久（右侧「12s」，每秒跟着状态行一起跳）；
   *   ② 上一轮的结局 —— 完成绿、没做完 / 已停止 / 出错红、等你确认琥珀。
   * 结局存在 localStorage 里（键见 MARKS_KEY），重启客户端也还在，直到这条会话下次再跑。
   */
  var MARKS_KEY = 'seeact.sessmarks';
  var MARKS_WORDS = {
    think: '正在思考（等模型）', act: '正在动手', att: '需要你（卡片在等你）',
    ok: '上一轮完成', bad: '上一轮没做完', stop: '上一轮你按了停止', err: '上一轮出错了'
  };
  // 七个形状各说一件事（12×12，颜色由 .s-ic.k-* 给）：
  // 转圈的环＝在想 / 鼠标箭头＝在动手 / 铃铛＝叫你 / 勾＝完成 / 虚线圈＝没做完 / 方块＝已停止 / 叹号三角＝出错
  var SESS_ICONS = {
    think: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="20.5 27.7"/></svg>',
    act: '<svg viewBox="0 0 12 12"><path d="M3 1.2v9l2.4-2.4 1.5 2.9 1.8-.9-1.5-2.9h3.3z" fill="currentColor"/></svg>',
    att: '<svg viewBox="0 0 12 12"><path d="M6 1.2c-1.7 0-2.9 1.2-2.9 2.9v2.2L2.1 8h7.8L8.9 6.3V4.1c0-1.7-1.2-2.9-2.9-2.9z" fill="currentColor"/><path d="M4.9 9h2.2a1.1 1.1 0 0 1-2.2 0z" fill="currentColor"/></svg>',
    ok: '<svg viewBox="0 0 12 12"><path d="M2.3 6.4 4.7 8.8 9.7 3.3" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    bad: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="1.9 2.1"/></svg>',
    stop: '<svg viewBox="0 0 12 12"><rect x="3" y="3" width="6" height="6" rx="1" fill="currentColor"/></svg>',
    err: '<svg viewBox="0 0 12 12"><path d="M6 1.7 11 10.3H1z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M6 4.6v2.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="6" cy="8.8" r=".75" fill="currentColor"/></svg>'
  };
  var sessMarks = null;

  function marks() {
    if (!sessMarks) {
      try { sessMarks = JSON.parse(localStorage.getItem(MARKS_KEY) || '{}') || {}; } catch (e) { sessMarks = {}; }
    }
    return sessMarks;
  }

  function saveMarks() {
    try {
      var all = marks();
      var ids = Object.keys(all);
      // 只留最近 80 条：这是给眼睛看的提示，不是台账，别把 localStorage 越攒越大
      if (ids.length > 80) {
        ids.sort(function (a, b) { return (all[a].at || 0) - (all[b].at || 0); });
        ids.slice(0, ids.length - 80).forEach(function (id) { delete all[id]; });
      }
      localStorage.setItem(MARKS_KEY, JSON.stringify(all));
    } catch (e) {}
  }

  /** 这条会话所处的档，写下来（会话 id 还没有就不记：新会话的 id 是 session 事件给的）。 */
  function markSession(id, kind, text) {
    if (!id || !kind) return;
    var all = marks();
    all[id] = { kind: kind, text: text || '', at: Date.now() };
    saveMarks();
    paintSessRow();
  }

  /** 跑着的那条：已经走了几秒（只有它在走表）。 */
  function sessSeconds(id) {
    if (!state.running || id !== state.sessionId) return 0;
    if (status.kind !== 'think' && status.kind !== 'act') return 0;
    if (!status.startedAt) return 0;
    return Math.floor((Date.now() - status.startedAt) / 1000);
  }

  /** 把一行的点与走秒刷成现状（列表重建后逐行调一次；每秒由 paintStatus 再刷一次）。 */
  function applySessMark(item, id) {
    var mark = id ? marks()[id] : null;
    var kind = mark ? mark.kind : '';
    var ic = item.querySelector('.s-ic');
    if (ic) {
      var cls = 's-ic' + (kind ? ' k-' + kind : '');
      if (ic.className !== cls) ic.className = cls;
      // 图标只在换档时重画一次（每秒都刷的时候不该每秒重解析一遍 SVG）
      if (ic.__kind !== kind) {
        ic.__kind = kind;
        ic.innerHTML = kind ? (SESS_ICONS[kind] || '') : '';
      }
      ic.title = kind ? (MARKS_WORDS[kind] || kind) + (mark.text ? ' · ' + mark.text : '') : '';
    }
    var time = item.querySelector('.s-time');
    if (time) {
      var sec = kind && (kind === 'think' || kind === 'act') ? sessSeconds(id) : 0;
      var txt = sec >= 1 ? sec + 's' : '';
      if (time.textContent !== txt) time.textContent = txt;
    }
  }

  function paintSessRow() {
    var list = document.getElementById('sessionList');
    if (!list) return;
    Array.prototype.forEach.call(list.querySelectorAll('.session'), function (item) {
      applySessMark(item, item.getAttribute('data-id'));
    });
  }

  /** 每秒把「（N 秒）」刷新一次 —— 思考中 / 执行中都走表（停着不动像卡住，走表才说明还活着）。 */
  function paintStatus() {
    if (!status.row) return;
    var sec = Math.floor((Date.now() - status.startedAt) / 1000);
    var el = status.row.querySelector('.think-text');
    if (status.kind === 'think') {
      status.text = sec >= 1 ? '思考中…（' + sec + ' 秒）' : '思考中…';
      if (el) el.textContent = status.text;
      setMiniText(null, status.text); // 小窗缩起来时这行是唯一看得见「它还活着」的地方
    } else if (status.kind === 'act') {
      status.text = status.base + (sec >= 1 ? '（' + sec + ' 秒）' : '');
      if (el) el.textContent = status.text;
    }
    paintSessRow();
  }

  /**
   * 摆/换这一行。kind 决定颜色与要不要走秒：
   *   think（等模型，走秒）/ act（正在动手，走秒）/ att（等你确认或接手）/
   *   ok / bad / stop / err（这一轮的结局，停在那儿）。
   */
  function setStatus(kind, text) {
    if (kind === 'think' && !state.running) return; // 历史回放不摆
    var box = $('#messages');
    if (!box) return;
    var fresh = !status.row;
    if (fresh) {
      status.row = document.createElement('div');
      status.row.className = 'msg assistant status';
      status.row.innerHTML = '<div class="avatar">AI</div><div class="bubble status"><span class="st-ic"></span><span class="think-text"></span></div>';
    }
    var bubble = status.row.querySelector('.bubble');
    var cls = 'bubble status k-' + kind + (fresh ? ' softin' : '');
    if (bubble.className !== cls) bubble.className = cls;
    // 这一行的图标跟左栏那颗是同一套形状（0.85.5）：换档时重画一次
    var stIc = status.row.querySelector('.st-ic');
    if (stIc && stIc.__kind !== kind) {
      stIc.__kind = kind;
      stIc.className = 'st-ic k-' + kind;
      stIc.innerHTML = SESS_ICONS[kind] || '';
    }
    status.kind = kind;
    status.text = text || '';
    status.base = text || '';
    if (kind === 'think' || kind === 'act') {
      status.startedAt = Date.now();
      paintStatus();
      // 计时器按这一档重新起：沿用上一档的节拍会让第一口秒数晚半拍才出现（0.85.5 实测）
      if (status.timer) clearInterval(status.timer);
      status.timer = setInterval(paintStatus, 1000);
      if (kind === 'think') setMiniText(null, status.text);
    } else {
      if (status.timer) { clearInterval(status.timer); status.timer = 0; }
      var el = status.row.querySelector('.think-text');
      if (el) el.textContent = status.text;
    }
    markSession(state.sessionId, kind, text); // 会话列表上那颗点跟着换（0.85.5）
    box.classList.remove('is-empty');
    box.appendChild(status.row); // 永远吊在最后一行
    scrollBottom();
  }

  /**
   * 收掉这一行（换会话 / 清屏 / 这一轮没有结局就断了）。
   * dropMark：这一轮没收到结局就断了 —— 连会话列表上那颗「还在思考」的点一起收回，
   * 别让左栏一直说一条早就不动的会话还在想（已经写下的结局不受影响，那种情况不会走到这里）。
   */
  function clearStatus(dropMark) {
    if (status.timer) { clearInterval(status.timer); status.timer = 0; }
    if (status.row) { status.row.remove(); status.row = null; }
    var wasWorking = status.kind === 'think' || status.kind === 'act';
    status.kind = '';
    status.text = '';
    status.base = '';
    status.startedAt = 0;
    if (dropMark && wasWorking && state.sessionId) {
      var all = marks();
      var mark = all[state.sessionId];
      if (mark && (mark.kind === 'think' || mark.kind === 'act')) {
        delete all[state.sessionId];
        saveMarks();
      }
    }
    paintSessRow();
  }

  /**
   * 清空对话区（新会话 / 打开另一条会话前都走这里）。
   *
   * 0.81.2：**顺手把 is-empty 一起摘掉**。以前只清 innerHTML、把类留着等下一条消息来摘，
   * 于是「clear → await 拉会话 → 再追加消息」这条路上（openSession），中间只要有一次晚到的
   * 空态重画（loadEmptyLive 读 ERP/场景失败后 1.2 s 补画那次），首页卡片就会被画回来、
   * 消息再追加到它下面 —— 用户 2026-11-19 的截图：首页卡片压在消息上面。
   */
  function clearMessages() {
    clearStatus(); // 0.85.5：DOM 整片清掉，计时器也要停，否则下一秒往一个已经不存在的行里写字
    // 1.1.0：换会话 / 清屏时顺手关掉会话内查找 —— 命中的 mark 本来就会跟着一起清掉，
    // 留着一条「3 / 12」的条子指着一条已经不在眼前的会话，比没有更糟。
    closeFind();
    // 1.0.1：换会话 / 清屏时把「步数 · 用时 · 展开全部」那条带子一起收掉 ——
    // 以前它只由跑动时的流事件写，切会话后还留着上一条会话的旧文案（错的那句比没有更糟）。
    progress(null);
    var box = $('#messages');
    box.replaceChildren();
    box.classList.remove('is-empty');
    state.stepGroup = null;
    // 进度树（2026-12-14 · A3）：DOM 整片清掉了，这一条的引用也得跟着放掉，否则下一次更新会往一个已经不在页上的节点里写。
    state.progressCard = null;
    resetFollowTail(); // 0.85.7：换了会话 / 清了屏，跟底状态重来（每条会话自己一份）
  }

  /**
   * 用户气泡（0.51.0 起带附件；0.80.1 照 DSH 改摆法）：
   * **附件在上、文字在下**；图片是可点开的缩略图，其它文件点一下用系统默认程序打开。
   * title 给的是副本的绝对路径 —— 鼠标停上去就知道它读的是哪一份。
   */
  function addUser(text, attachments) {
    var files = Array.isArray(attachments) ? attachments : [];
    var parts = [];
    if (files.length) {
      parts.push('<div class="bfiles">' + files.map(function (file) {
        var path = String(file.path || '');
        var name = String(file.name || '');
        var title = path || name;
        if (isAttachImage(file)) {
          return '<button type="button" class="bf bf-img" data-att-img="' + esc(path) + '" data-att-name="' + esc(name) + '"'
            + ' title="' + esc(title + ' · 点击看大图') + '">'
            + '<img src="/api/attach/file?t=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(path) + '"'
            + ' alt="' + esc(name) + '" loading="lazy"></button>';
        }
        var body = '<span class="ac-icon">' + attachIcon(name) + '</span>'
          + '<span class="bf-name">' + esc(name) + '</span>'
          + '<span class="ac-size">' + esc(fmtSize(file.size)) + '</span>';
        if (path) {
          return '<button type="button" class="bf" data-att-open="' + esc(path) + '" data-att-name="' + esc(name) + '"'
            + ' title="' + esc(title + ' · 点击用默认程序打开。') + '">' + body + '</button>';
        }
        return '<div class="bf" title="' + esc(title) + '">' + body + '</div>';
      }).join('') + '</div>');
    }
    if (String(text || '').trim()) parts.push('<div class="bubble utext">' + esc(text) + '</div>');
    var row = document.createElement('div');
    row.className = 'msg user';
    // 0.80.1：照 DSH —— 图片是裸缩略图（不带气泡底色），文字仍在自己那只气泡里；整列靠右对齐。
    row.innerHTML = '<div class="avatar">你</div><div class="u-col">' + parts.join('') + '</div>';
    appendMessage(row);
    scrollBottom(true); // 0.85.7：自己发的消息，一定跟着走下去（人可能正停在上面的历史里）
    return row;
  }

  /**
   * 截图预览（0.80.1）：点气泡里的缩略图铺满屏。
   * 图仍从 /api/attach/file 取 —— 服务端只发附件目录里的图片，页面这边只负责摆与关。
   */
  function openImageBox(path, name) {
    var box = $('#imgBox');
    if (!box) return;
    $('#imgBoxName').textContent = name || '图片';
    var img = $('#imgBoxImg');
    img.alt = name || '图片';
    img.src = '/api/attach/file?t=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(path);
    box.hidden = false;
  }

  function closeImageBox() {
    var box = $('#imgBox');
    if (!box || box.hidden) return;
    box.hidden = true;
    $('#imgBoxImg').removeAttribute('src'); // 别让原图一直占着内存
  }

  /** 非图片附件：交给系统默认程序打开（Excel / Word / PDF 各用各的）。 */
  function openAttachment(path, name) {
    fetch('/api/attach/open?t=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: path }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; });
    }).then(function (data) {
      if (!data.ok) addNote('打不开「' + (name || path) + '」：' + (data.error || '请重试'), 'error');
    }).catch(function (error) {
      addNote('打不开「' + (name || path) + '」：' + String((error && error.message) || error), 'error');
    });
  }

  /**
   * 点正文里的路径（2026-11-24）：open = 用默认程序打开，reveal = 在资源管理器里选中。
   * 服务端把关（绝对路径 / 真存在 / 不代开可执行文件），这里只负责把拒绝的理由原样说给人听。
   */
  function hitLocalFile(mode, file) {
    fetch('/api/file/' + mode + '?t=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: file }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; });
    }).then(function (data) {
      if (data.ok) return;
      var head = mode === 'open' ? '打不开「' : '定位不了「';
      addNote(head + file + '」：' + (data.error || '请重试'), 'error');
    }).catch(function (error) {
      addNote('打不开「' + file + '」：' + String((error && error.message) || error), 'error');
    });
  }

  function addAssistant(text) {
    var row = document.createElement('div');
    row.className = 'msg assistant';
    row.innerHTML = '<div class="avatar">AI</div><div class="bubble md">' + mdHtml(text) + '</div>';
    decorateFilePaths(row.querySelector('.bubble')); // 2026-11-24：正文里的本机路径 → 能点开的按钮
    appendMessage(row);
    scrollBottom();
    return row;
  }

  /* 0.84.3：提示里说「用 📎 选文件」时，那颗回形针不能是 emoji —— 跟输入框右边那颗按钮长得不一样，
     深浅两套主题下也不一致（0.55.0 换按钮图标的理由）。这里只把 📎 这一个字符换成同一段 SVG，
     其余仍走 esc()，是纯文本。 */
  var ATTACH_ICON_SVG = '<svg class="ico-inline" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12.6 15 6.6a3.6 3.6 0 0 1 5.1 5.1l-7.4 7.4a5.6 5.6 0 0 1-7.9-7.9l6.9-6.9"/></svg>';
  function noteHtml(text) {
    return esc(text).replace(/📎/g, ATTACH_ICON_SVG);
  }

  /* 11-25：备注行的头像也写「AI」—— 界面上只有「你」和「AI」两个身份（用户口径：哪个插件、哪个模型干的，
     用户不关心）。客户端回执归 AI 这一侧，不再拿「·」另起第三个人；灰底小字只负责说「这是回执、不是正文」。
     key 同一条消息只占一行：再发生就原地改字（「录屏教学」点五次只有一行，不再堆五对提示） */
  function addNote(text, cls, key) {
    var row = key ? $('#messages').querySelector('.msg[data-note="' + key + '"]') : null;
    if (!row) {
      row = document.createElement('div');
      row.className = 'msg assistant';
      if (key) row.setAttribute('data-note', key);
      appendMessage(row);
    }
    row.innerHTML = '<div class="avatar">AI</div><div class="bubble note ' + (cls || '') + '">' + noteHtml(text) + '</div>';
    scrollBottom();
    return row;
  }

  /* 上下文压缩（0.96.x · 照 DSH 0.3.0 的压缩记录）：撞窗口之前把最老那一大段换成摘要，
     这里只写一行「压缩前 → 压缩后」，摘要折在下面。原文仍在会话 jsonl 里，这一行是**证据**不是通知。 */
  function addCompactNote(ev) {
    var row = document.createElement('div');
    row.className = 'msg assistant';
    var k = function (n) { return n > 0 ? Math.round(n / 1000) + 'k' : '?'; };
    var how = ev.method === 'model' ? '' : ' · 摘要没写成，用的是摘录';
    var head = '已压缩上下文：' + k(Number(ev.tokensBefore) || 0) + ' → ' + k(Number(ev.tokensAfter) || 0) + ' token' + how;
    row.innerHTML = '<div class="avatar">AI</div><div class="bubble note">'
      + '<details class="compact-details"><summary>' + esc(head) + '（点开看摘要）</summary>'
      + '<pre class="compact-summary">' + esc(String(ev.summary || '（摘要为空）')) + '</pre></details></div>';
    appendMessage(row);
    scrollBottom();
    return row;
  }

  /* 断点（2026-12-14 · A2 · 照 DSH 0.3.0 的续跑）：上一轮没干净收尾（被杀 / 被停 / 报错 / 等人），
     下次打开这条会话先告诉人停在哪儿，并给一颗「接着干」把话填进输入框（**不替人自动发** —— 发一句要花钱）。
     只念机械事实：要求、第几步、最近动作、动过哪些文件、卡在哪个码；不替模型编「下一步该干什么」。 */
  function resumeStateWord(s) {
    var map = { idle: '还没跑过', working: '干到一半', waiting: '停下来等人', stopped: '被停了', unfinished: '没做完', error: '报错停的' };
    return map[s] || '状态不明';
  }

  function addResumeNote(r) {
    if (!r || !r.ask) return null;
    var head = '上一轮没跑完：' + resumeStateWord(String(r.state || ''))
      + (Number(r.steps) > 0 ? ' · ' + Number(r.steps) + ' 步' : '')
      + (Number(r.actions) > 0 ? ' · ' + Number(r.actions) + ' 次动作' : '');
    var lines = ['要求：' + String(r.ask)];
    var recent = (r.recent || []).slice(-4).map(function (it) { return it.summary || it.name; }).filter(Boolean);
    if (recent.length) lines.push('最近做的：' + recent.join(' → '));
    var files = (r.files || []).slice(-5);
    if (files.length) lines.push('动过的文件：' + files.join('、'));
    var fails = (r.failures || []).slice(0, 2).map(function (it) {
      return String(it.name) + (it.code ? '（' + it.code + '）' : '') + ' · ' + String(it.summary);
    });
    if (fails.length) lines.push('卡在：' + fails.join('；'));
    if (r.error) lines.push('报错：' + String(r.error));
    var row = document.createElement('div');
    row.className = 'msg assistant';
    row.innerHTML = '<div class="avatar">AI</div><div class="bubble note">'
      + '<details class="resume-details"><summary>' + esc(head) + '（点开看断点）</summary>'
      + '<div class="resume-body">' + esc(lines.join('\n')) + '</div>'
      + '<button type="button" class="resume-go">接着干</button></details></div>';
    var go = row.querySelector('.resume-go');
    if (go) go.addEventListener('click', function () {
      var input = $('#input');
      if (!input) return;
      input.value = '接着上次没做完的继续（断点见上）';
      autoGrow();
      input.focus();
    });
    appendMessage(row);
    scrollBottom();
    return row;
  }

  /* 进度树（2026-12-14 · A3 · 照 DSH 0.3.0 的时间线做）：模型每调一次 todo，这里就地更新那一行。
     放的位置与压缩 / 断点一致 —— 对话区末尾一条灰底折叠行，点开是整张树：
       ✓ 做完（一句结果） / ● 正在做 / ⊘ 卡住（为什么卡住，红字） / ○ 没开始。
     三条口径：
       ① **一条常驻**：整轮里只有这一个节点，内容重画、位置搬到底部（不每步长一条，不然十几步后没法看）；
       ② **状态点 + 文字成对**：不许只靠颜色说事（色弱看不出来）；字色全部走 token，深色主题跟着换；
       ③ **不抢位**：默认收起，人点开才占高度；全做完也不自作主张收起（人可能正核对着）。
     树的正规形状在 src\agent\tree.mjs（服务端与断点同一份），这里只取状态与文案。 */
  var PROGRESS_MARKS = { pending: '○', in_progress: '●', completed: '✓', blocked: '⊘' };
  var PROGRESS_CLASS = { pending: 'p-pending', in_progress: 'p-doing', completed: 'p-done', blocked: 'p-blocked' };
  var PROGRESS_WORDS = { pending: '没开始', in_progress: '正在做', completed: '做完', blocked: '卡住' };

  /** 工具参数 → 树的叶子（形状不对的一律丢掉；没有 todos 返回 null = 别动面板）。 */
  function progressItems(args) {
    var todos = args && args.todos;
    if (!Array.isArray(todos) || !todos.length) return null;
    var items = [];
    for (var i = 0; i < todos.length; i += 1) {
      var src = typeof todos[i] === 'string' ? { content: todos[i] } : (todos[i] || {});
      var content = String(src.content == null ? '' : src.content).replace(/\s+/g, ' ').trim();
      if (!content) continue;
      var status = PROGRESS_MARKS[String(src.status)] ? String(src.status) : 'pending';
      items.push({ content: content, status: status, note: String(src.note == null ? '' : src.note).replace(/\s+/g, ' ').trim() });
    }
    return items.length ? items : null;
  }

  function progressStats(items) {
    var done = 0;
    var blocked = 0;
    var nextIndex = -1;
    for (var i = 0; i < items.length; i += 1) {
      if (items[i].status === 'completed') done += 1;
      if (items[i].status === 'blocked') blocked += 1;
      if (nextIndex < 0 && items[i].status !== 'completed') nextIndex = i;
    }
    return { total: items.length, done: done, blocked: blocked, nextIndex: nextIndex };
  }

  /** 一行摘要（与 treeHeadline 同口径：7/12 · 第 8 步 … / 卡在第 8 步 … / 全部做完）。 */
  function progressHeadline(items) {
    var s = progressStats(items);
    if (!s.total) return '';
    if (s.nextIndex < 0) return s.done + '/' + s.total + ' · 全部做完';
    var cur = items[s.nextIndex];
    var word = cur.status === 'blocked' ? '卡在第' : '第';
    var text = cur.content.length > 40 ? cur.content.slice(0, 40) + '…' : cur.content;
    return s.done + '/' + s.total + ' · ' + word + ' ' + (s.nextIndex + 1) + ' 步 ' + text;
  }

  function addProgressPanel(items) {
    if (!items || !items.length) {
      if (state.progressCard && state.progressCard.__row) state.progressCard.__row.remove();
      state.progressCard = null;
      return null;
    }
    var card = state.progressCard;
    var wasOpen = !!(card && card.open);
    if (!card) {
      card = document.createElement('details');
      card.className = 'progress-details';
      var row = document.createElement('div');
      row.className = 'msg assistant';
      row.innerHTML = '<div class="avatar">AI</div><div class="bubble note"></div>';
      row.lastChild.appendChild(card);
      row.__progress = true;
      card.__row = row;
      state.progressCard = card;
      $('#messages').appendChild(row);
    }
    var s = progressStats(items);
    var pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
    var rows = items.map(function (item, index) {
      var note = item.note ? '<span class="pnote">' + esc(item.note) + '</span>' : '';
      return '<li class="' + PROGRESS_CLASS[item.status] + '">'
        + '<span class="pmark" title="' + esc(PROGRESS_WORDS[item.status]) + '">' + PROGRESS_MARKS[item.status] + '</span>'
        + '<span class="ptext">' + (index + 1) + '. ' + esc(item.content) + note + '</span></li>';
    }).join('');
    var cur = s.nextIndex >= 0 ? items[s.nextIndex] : null;
    var head = cur && cur.status === 'blocked'
      ? '卡在这里等你：' + esc(String(cur.note || '没说原因'))
      : (cur ? '做完 ' + s.done + ' 条，正在做第 ' + (s.nextIndex + 1) + ' 条' : '全部做完');
    card.innerHTML = '<summary>'
      + '<b>' + esc(progressHeadline(items)) + '</b>'
      + '<span class="pbar"><i style="width:' + pct + '%"></i></span>'
      + '<span class="pnow">· 点开看整张树</span>'
      + '</summary>'
      + '<ul class="progress-list">' + rows + '</ul>'
      + '<p class="progress-foot">' + esc(head) + ' · 这条会和断点一起留下，下次接着干不用重来</p>';
    card.open = wasOpen;
    // 搬到底部：状态行仍在最后一行（appendMessage 里那条规矩，这里手动做同一件事，且不打断正在长的那一块步骤）。
    var box = $('#messages');
    box.appendChild(card.__row);
    if (status.row && card.__row !== status.row) box.appendChild(status.row);
    scheduleFindRescan();
    scrollBottom();
    return card;
  }

  /* ================= 附件（0.51.0） =================
   *
   * 客户原话「见行复制文件无法复制到对话框」：输入框以前只收字 —— 拖进来没反应、Ctrl+V 粘文件没反应、
   * 也没有加文件的按钮。现在三条入口落到同一排小卡上，随下一条消息一起发：
   *   · 📎 选文件 / 把文件拖进输入框：页面拿到字节 → POST /api/attach?name=（服务端存一份副本）；
   *   · 在资源管理器里复制文件 → 输入框 Ctrl+V：Chromium **不把路径交给页面**（只给 File，有时连字节都不给），
   *     所以走 POST /api/attach/clipboard，由服务端读剪贴板里的文件列表（CF_HDROP）。
   *
   * 为什么落副本而不是记住原路径：原文件可能被改名 / 挪走 / 删掉，历史里那条消息就点不开了；
   * 副本让「模型读的是哪一份」只有一个答案（见 src\server\attachments.mjs）。
   * 生命周期只到下一条消息：发出去 / 换会话 / Ctrl+L 清屏都清空 —— 别让上一轮的文件黏在下一轮上。
   */
  var MAX_ATTACH = 10;
  /* 提示行（0.98.1）：文件那两句搬进输入框占位（照 DSH 把「能干什么」写在框里），
   * 这里只留两条键位，免得同一张卡里把「拖文件 / Ctrl+V」说两遍。 */
  var IDLE_HINT = 'Enter 发送 · Shift+Enter 换行';
  /*
   * 0.83.0：执行中也收文件/截图了 —— 跟插话一起走（服务端把附件挂在那条插话消息上，下一步模型真看得到）。
   * 0.80.1 曾经一律拦住（那会儿服务端对带文件的插话直接 400，前端只是提前挡下来），
   * 现在三个入口（选文件 / 拖进来 / Ctrl+V）照常加进附件卡，运行中按 Enter 是排队、Ctrl+Enter 是插话，
   * 两条路都会把附件带上。
   */

  function fmtSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  /*
   * 按扩展名给一颗小图标：一列小卡里分得出「表格 / 文档 / 压缩包 / 图片」。
   *
   * 0.85.8：emoji 换成**内联线描 SVG**（24 视框、16px、线宽 1.7、颜色跟字走）——
   * 跟输入行那三颗（附件 / 录音 / 发送）同一段画法。为什么不再用 emoji：
   * Windows 上 emoji 会掉到别家字体（0.55.0 就为这个换过附件按钮），而且彩色 emoji
   * 跟整行灰字打架。**PDF / Word / TXT 共用「文档」那颗** —— 16px 里塞「PDF」三个字母
   * 只会糊成噪点，文件名叫什么右边已经写着。
   * 图片有路径时不用这颗，直接用缩略图（见 attachThumb）。
   */
  var ATTACH_SVG = {
    sheet: '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<rect x="3.6" y="4.6" width="16.8" height="14.8" rx="2.2"/>'
      + '<path d="M3.6 9.6h16.8M9.4 9.6v9.8M15.1 9.6v9.8"/></svg>',
    doc: '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<path d="M6.4 3.4h6.9l4.5 4.5v12.7a.9.9 0 0 1-.9.9H6.4a.9.9 0 0 1-.9-.9V4.3a.9.9 0 0 1 .9-.9z"/>'
      + '<path d="M13.3 3.4v4.5h4.5"/><path d="M8.4 12.6h6.6M8.4 16h4.8"/></svg>',
    zip: '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<rect x="4.6" y="3.4" width="14.8" height="17.2" rx="2.2"/>'
      + '<path d="M12 6.2v8.6" stroke-dasharray="2.2 2.4"/>'
      + '<rect x="10.6" y="15.6" width="2.8" height="3.2" rx=".7"/></svg>',
    img: '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<rect x="3.5" y="5" width="17" height="14" rx="2.4"/>'
      + '<circle cx="8.4" cy="9.7" r="1.35"/>'
      + '<path d="M4.2 17.4l4.6-4.3a1.7 1.7 0 0 1 2.3 0l3.4 3.2"/>'
      + '<path d="M13.4 15.1l2.2-2a1.7 1.7 0 0 1 2.3 0l2.6 2.4"/></svg>',
  };

  function attachIcon(name) {
    var ext = String(name || '').toLowerCase().split('.').pop();
    if (['xlsx', 'xlsm', 'xls', 'csv'].indexOf(ext) >= 0) return ATTACH_SVG.sheet;
    if (['doc', 'docx', 'rtf', 'pdf', 'txt', 'md', 'log'].indexOf(ext) >= 0) return ATTACH_SVG.doc;
    if (['zip', '7z', 'rar', 'tar', 'gz'].indexOf(ext) >= 0) return ATTACH_SVG.zip;
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].indexOf(ext) >= 0) return ATTACH_SVG.img;
    return ATTACH_SVG.doc;
  }

  /** 图片那颗：22px 真缩略图（圆角 5、细边）。图仍从 /api/attach/file 取 —— 服务端只发附件目录里的图片。 */
  function attachThumb(path, name) {
    return '<img class="ac-thumb" src="/api/attach/file?t=' + encodeURIComponent(TOKEN)
      + '&path=' + encodeURIComponent(path) + '" alt="' + esc(name || '') + '" loading="lazy">';
  }

  /** 这一份附件该画缩略图还是线描：只有「图片 + 知道落盘路径」才有缩略图可画。 */
  function isAttachImage(file) {
    var path = String((file && file.path) || '');
    return !!path && /\.(png|jpe?g|webp|gif|bmp)$/i.test(path);
  }

  function renderAttachments() {
    var files = state.attachments || [];
    /*
     * 1.1.42：小窗那条附件条。缩窗时大窗的附件卡整块被藏掉，人只看到空输入行 ——
     * 于是「信息缩成小窗就没有了」「小窗复制进去图片也看不到了」。这里画**同一份东西的小一号**：
     * 图片给真缩略图（跟大窗一样走 /api/attach/file），其余按扩展名给线描；点 × 去掉。
     */
    var miniBox = $('#miniAttach');
    if (miniBox) {
      miniBox.hidden = !files.length;
      miniBox.innerHTML = files.map(function (file, i) {
        var icon = isAttachImage(file) ? attachThumb(file.path, file.name) : ATTACH_SVG.doc;
        return '<span class="ma-chip" title="' + esc(file.path || file.name) + '">'
          + '<span class="ma-icon">' + icon + '</span>'
          + '<span class="ma-name">' + esc(file.name) + '</span>'
          + '<button type="button" class="ma-x" data-ma-x="' + i + '" title="不发送这个文件。">×</button>'
          + '</span>';
      }).join('');
    }
    var box = $('#attachList');
    if (!box) return;
    box.hidden = !files.length;
    box.innerHTML = files.map(function (file, i) {
      var icon = isAttachImage(file) ? attachThumb(file.path, file.name) : attachIcon(file.name);
      return '<span class="attach-chip" title="' + esc(file.path || file.name) + '">'
        + '<span class="ac-icon">' + icon + '</span>'
        + '<span class="ac-name">' + esc(file.name) + '</span>'
        + '<span class="ac-size">' + esc(fmtSize(file.size)) + '</span>'
        + '<button type="button" class="ac-x" data-i="' + i + '" title="不发送这个文件。">×</button>'
        + '</span>';
    }).join('');
  }

  function clearAttachments() {
    state.attachments = [];
    renderAttachments();
  }

  /** 同一个文件拖两次 / 粘贴两次只算一个：按「名字 + 大小」认（同名同日期的不同版本才可能撞，撞了也无害）。 */
  function addAttachment(file) {
    var key = String(file.name) + '|' + Number(file.size || 0);
    var exists = (state.attachments || []).some(function (one) {
      return String(one.name) + '|' + Number(one.size || 0) === key;
    });
    if (exists) return false;
    state.attachments.push(file);
    renderAttachments();
    return true;
  }

  function removeAttachment(index) {
    if (!(index >= 0)) return;
    state.attachments.splice(index, 1);
    renderAttachments();
  }

  /** 页面手里有字节的那种（📎 选的、拖进来的 File）：原样发给服务端落副本。 */
  async function uploadAttachment(file) {
    var res = await api('/api/attach?name=' + encodeURIComponent(file.name || '附件'), {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data.file;
  }

  async function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var room = MAX_ATTACH - (state.attachments || []).length;
    if (room <= 0) { addNote('一条消息最多带 ' + MAX_ATTACH + ' 个文件，先去掉几个。', 'error'); return; }
    var take = files.slice(0, room);
    var failed = [];
    var added = 0;
    for (var i = 0; i < take.length; i += 1) {
      try {
        if (addAttachment(await uploadAttachment(take[i]))) added += 1;
      } catch (e) {
        failed.push((take[i].name || '某个文件') + '：' + (e && e.message ? e.message : e));
      }
    }
    if (files.length > take.length) failed.push('一条消息最多带 ' + MAX_ATTACH + ' 个文件，多出来的没加');
    if (failed.length) addNote('有文件没加进来：' + failed.join('；'), 'error');
    else if (added) focusComposer();
  }

  /* 剪贴板那条路是异步 + 起一次 PowerShell（百毫秒级）：同时按两下 / paste 与 keydown 都触发时，
     只让它跑一次；paste 事件已经处理过的 500ms 内也不再补一次（否则同一个文件存两份副本）。 */
  var clipboardTask = null;
  var pasteHandledAt = 0;

  async function attachFromClipboard() {
    if ((state.attachments || []).length >= MAX_ATTACH) return 0;
    if (!clipboardTask) {
      clipboardTask = api('/api/attach/clipboard', { method: 'POST', body: '{}' })
        .then(function (res) { return res.json().then(function (data) { return { res: res, data: data }; }); })
        .finally(function () { clipboardTask = null; });
    }
    var got;
    try {
      got = await clipboardTask;
    } catch (e) {
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
      return 0;
    }
    var data = got.data || {};
    if (!got.res.ok || !data.ok) {
      var why = String(data.error || ('HTTP ' + got.res.status));
      // 粘的是**文字**时剪贴板里当然没有文件 —— 那是正常操作，别每次都弹红字。
      if (why.indexOf('没有文件') >= 0) return 0;
      addNote(why, 'error');
      return 0;
    }
    var added = 0;
    (data.files || []).forEach(function (file) { if (addAttachment(file)) added += 1; });
    if (added) focusComposer();
    if (data.rejected && data.rejected.length) {
      addNote('有文件没加进来：' + data.rejected.map(function (row) { return row.name + '：' + row.error; }).join('；'), 'error');
    }
    return added;
  }

  function dataTransferHasFiles(event) {
    var types = [];
    try { types = Array.prototype.slice.call(event.dataTransfer ? event.dataTransfer.types : []); } catch (e) { types = []; }
    for (var i = 0; i < types.length; i += 1) {
      if (String(types[i]).toLowerCase() === 'files') return true;
    }
    return !!(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length);
  }

  /* 0.84.3：粘进来的这段字是不是「一列文件路径」—— 每行剥掉引号后以盘符或 \\ 开头。
     有的环境把资源管理器复制的文件当纯文字给页面，那种还是要退回去读剪贴板；普通文字则不必。 */
  function looksLikePathList(text) {
    return String(text || '').split(/\r?\n/).some(function (line) {
      var one = String(line || '').trim().replace(/^["']|["']$/g, '');
      return /^[a-zA-Z]:[\\/]/.test(one) || /^\\\\[^\\]/.test(one);
    });
  }

  function wireAttachments() {
    var btn = $('#fileBtn');
    var picker = $('#filePick');
    var composer = $('#composer');
    var list = $('#attachList');
    if (!btn || !picker || !composer || !list) return;

    btn.addEventListener('click', function () {
      btn.blur();
      picker.click();
    });
    picker.addEventListener('change', function () {
      var files = picker.files;
      picker.value = ''; // 同一个文件选第二次也要触发 change
      if (files && files.length) addFiles(files);
    });
    // 1.1.42：小窗那颗 📎 走同一个选择器（选中的文件照样进 state.attachments，小窗里也画出来）
    var miniFile = $('#miniFile');
    if (miniFile) {
      miniFile.addEventListener('click', function () {
        miniFile.blur();
        picker.click();
      });
    }
    list.addEventListener('click', function (event) {
      var x = event.target && event.target.closest ? event.target.closest('.ac-x') : null;
      if (!x) return;
      removeAttachment(Number(x.getAttribute('data-i')));
    });

    // 拖进来：只认带文件的拖动（拖一段文字进来不该把输入区点亮）。
    // 1.1.42：小窗那格接同一套 —— 从资源管理器往小窗里拖文件、或拖一张截图，跟在大窗里一样。
    [composer, $('#mini')].filter(Boolean).forEach(function (zone) {
      zone.addEventListener('dragenter', function (event) {
        if (!dataTransferHasFiles(event)) return;
        event.preventDefault();
        zone.classList.add('drag');
        $('#hint').textContent = '松手就把文件加进这条消息';
      });
      zone.addEventListener('dragover', function (event) {
        if (!dataTransferHasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      });
      zone.addEventListener('dragleave', function (event) {
        if (event.relatedTarget && zone.contains(event.relatedTarget)) return;
        zone.classList.remove('drag');
        $('#hint').textContent = IDLE_HINT;
      });
      zone.addEventListener('drop', function (event) {
        if (!dataTransferHasFiles(event)) return;
        event.preventDefault();
        zone.classList.remove('drag');
        $('#hint').textContent = IDLE_HINT;
        var files = event.dataTransfer ? event.dataTransfer.files : null;
        var real = files ? Array.prototype.filter.call(files, function (f) { return f && f.size > 0; }) : [];
        if (real.length) addFiles(real);
        else attachFromClipboard(); // 拖进来的只是「一个指向文件的壳」时，仍从剪贴板读
      });
    });
    // 拖到别处（#messages / 页面空白）时别让 WebView2 把界面导航成那个文件
    document.addEventListener('dragover', function (event) { if (dataTransferHasFiles(event)) event.preventDefault(); });
    document.addEventListener('drop', function (event) { if (dataTransferHasFiles(event)) event.preventDefault(); });

    // Ctrl+V：先看 paste 事件里有没有真字节；没有就退回服务端读剪贴板（资源管理器复制的那种）。
    document.addEventListener('paste', function (event) {
      var target = event.target;
      if (!target || (target.id !== 'input' && target.id !== 'miniInput')) return;
      var dt = event.clipboardData;
      if (!dt) return;
      var files = dt.files ? Array.prototype.filter.call(dt.files, function (f) { return f && f.size > 0; }) : [];
      var types = [];
      try { types = Array.prototype.slice.call(dt.types || []); } catch (e) { types = []; }
      var wantsFiles = files.length > 0 || types.some(function (t) { return String(t).toLowerCase() === 'files'; });
      if (!wantsFiles) {
        // 0.84.3：粘的是**文字**时别再去起 PowerShell 读剪贴板 —— 每次 ~2 秒，剪贴板里留着断掉的
        // 网络路径时还会拖到 8 秒超时、弹一条不知道在说什么的红字。只有「粘进来的字看着就是一列
        // 文件路径」时才留一手（见 looksLikePathList），其余按普通文字处理。
        var pasted = '';
        try { pasted = String(dt.getData('text/plain') || ''); } catch (e) { pasted = ''; }
        if (pasted && !looksLikePathList(pasted)) pasteHandledAt = Date.now();
        return;
      }
      event.preventDefault(); // 文件 / 截图一律不让 WebView2 走默认行为
      pasteHandledAt = Date.now();
      // 1.1.42：小窗那格和大窗同一套（用户：「这些按道理都应该和大窗一致，只是大小不一样而已」）——
      // 以前这里直接拒收并写一句「小窗里不收附件」，可那行字紧接着就被状态行冲掉，
      // 人看到的就是「粘进去的图没了」。
      if (files.length) addFiles(files);
      else attachFromClipboard();
    });
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (String(event.key).toLowerCase() !== 'v') return;
      // 1.1.42：小窗那格也走这条路（粘的是「资源管理器里复制的文件」时只能从剪贴板读）
      if (!event.target || (event.target.id !== 'input' && event.target.id !== 'miniInput')) return;
      // 压一拍：paste 事件（带字节那条）会先到，它处理过就不再补一次
      setTimeout(function () {
        if (Date.now() - pasteHandledAt < 500) return;
        attachFromClipboard();
      }, 150);
    });
  }

  // ---- 流式：模型边出字边填同一口气泡，answer 事件到了再以最终全文为准 ----

  /**
   * 选区是不是落在这个元素里（0.85.1）。
   * 边出字边重排 = 整段 innerHTML 换掉，人刚框起来准备复制的那几个字会**当场消失** ——
   * 于是「选住 → Ctrl+C」复制出来是空的（用户报的「选中字符后 Ctrl+C 不能复制」）。
   * 判断只要 anchorNode 在这个元素里面就算。
   */
  function selectionInside(el) {
    if (!el) return false;
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    var node = sel.anchorNode;
    if (!node) return false;
    var host = node.nodeType === 1 ? node : node.parentNode;
    return !!host && el.contains(host);
  }

  /* ---- 柔和出字（0.85.5）----
   * 用户原话「输出的文字可以柔和一点么？现在直接蹦出来有点生硬」：端点吐过来的是一块一块的字
   * （有时一次几百字，端点不吃流式时干脆整段），收到就整块铺上去，看着像「蹦」出来的。
   * 现在收到的是**存起来**，屏幕上按帧追赶着放（每帧补「差口的 1/6」，越快越接近追上：
   * 200 字大约半秒铺完），收尾 / 出错 / 换会话时一次补满，一个字都不许丢。
   * 每帧重排一次 20 KB 的 Markdown 太贵，所以重排限到 ~25 帧/秒。
   */
  var reveal = { raf: 0, paintedAt: 0 };

  function scheduleReveal() {
    if (reveal.raf) return;
    reveal.raf = (window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); })(tickReveal);
  }

  function tickReveal() {
    reveal.raf = 0;
    if (!state.streamRow) return;
    var total = state.streamText.length;
    if (state.shown < total) {
      state.shown = Math.min(total, state.shown + Math.max(1, Math.ceil((total - state.shown) / 6)));
      var bubble = state.streamRow.querySelector('.bubble');
      var now = Date.now();
      if (!state.streamHold && (now - reveal.paintedAt >= 40 || state.shown >= total)) {
        reveal.paintedAt = now;
        paintStream(bubble);
      }
      scrollBottom();
    }
    if (state.shown < state.streamText.length) scheduleReveal();
  }

  /** 一次补满（收尾 / 选区放开 / 换会话）：屏幕上不许比收到的少。 */
  function flushReveal() {
    if (reveal.raf) { (window.cancelAnimationFrame || clearTimeout)(reveal.raf); reveal.raf = 0; }
    state.shown = state.streamText.length;
  }

  function streamAppend(text) {
    if (!text) return;
    if (!state.streamRow) {
      state.streamRow = addAssistant('');
      var fresh = state.streamRow.querySelector('.bubble');
      fresh.classList.add('streaming', 'softin'); // 0.85.5：第一眼淡进来，别整块拍在脸上
      state.streamText = '';
      state.shown = 0;
      reveal.paintedAt = 0;
    }
    state.streamText += text;
    // 0.55.0：边出字边按一点点 Markdown 摆（星号不会再先露一脸再消失）；几十 KB 以上的长回答
    // 每拍重排一次不如先按纯文本铺，收尾时以最终全文为准。
    // 0.85.1：人正在这口气泡里框字就先攒着（state.streamHold），等选区放手再一次性补上全文。
    var bubble = state.streamRow.querySelector('.bubble');
    state.streamHold = !!bubble && selectionInside(bubble);
    // 窗口藏起来时浏览器不给动画帧：这时候没人看，直接补满，别让人切回来才看见半句话。
    if (document.hidden || state.streamHold) {
      state.shown = state.streamText.length;
      if (!state.streamHold) paintStream(bubble);
    } else {
      scheduleReveal();
    }
    scrollBottom();
  }

  function paintStream(bubble) {
    if (!bubble) return;
    var shown = state.streamText.slice(0, state.shown);
    if (shown.length < 20000) bubble.innerHTML = mdHtml(shown);
    else bubble.textContent = shown;
    decorateFilePaths(bubble); // 每拍重画都要重新包一次（innerHTML 换成新的了）
    // 1.1.0：整段 innerHTML 换掉会把查找的 <mark> 一起冲掉，节流补扫一次（查着的时候才扫）。
    scheduleFindRescan();
  }

  // 选区一放开（点了别处 / 按了 Esc / 光标落到输入框）就把流式里攒下的字补齐。
  document.addEventListener('selectionchange', function () {
    if (!state.streamHold || !state.streamRow) return;
    var bubble = state.streamRow.querySelector('.bubble');
    if (selectionInside(bubble)) return;
    state.streamHold = false;
    flushReveal();
    paintStream(bubble);
  });

  // 窗口切回来：把憋着的字一次补满（动画帧在隐藏时可能停着）。
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || !state.streamRow) return;
    var bubble = state.streamRow.querySelector('.bubble');
    if (!bubble || state.streamHold) return;
    flushReveal();
    paintStream(bubble);
  });

  /** 用最终全文收尾；没有内容就整条删掉（不留下空气泡）。 */
  function streamFinalize(text) {
    if (!state.streamRow) return false;
    var row = state.streamRow;
    var bubble = row.querySelector('.bubble');
    flushReveal();
    state.streamRow = null;
    state.streamText = '';
    state.shown = 0;
    state.streamHold = false;
    bubble.classList.remove('streaming');
    bubble.innerHTML = mdHtml(text);
    decorateFilePaths(bubble);
    scheduleFindRescan(); // 1.1.0：最终全文重写，同样把高亮冲掉
    if (!String(text || '').trim()) row.remove();
    scrollBottom();
    return true;
  }

  /** 端点不吃流式（服务端发 reset）或出错时：把已经流出去的字作废。 */
  function streamReset() {
    if (state.streamRow) {
      var row = state.streamRow;
      flushReveal();
      state.streamRow = null;
      state.streamText = '';
      state.shown = 0;
      state.streamHold = false;
      row.remove();
    }
    // 0.85.5：字作废了，接下来还是等模型 —— 状态行摆回「思考中…」。
    // 但这一轮的结局已经写过（完成 / 没做完 / 已停止 / 出错了）就别盖它：'end' 那拍也会走这里。
    if (!status.kind || status.kind === 'think' || status.kind === 'act') setStatus('think');
  }

  /* ================= 空态：按任务场景摊开的 8 组菜单（0.49.0 / 0.50.0 收口） =================
   *
   * 为什么不按「能力」摆（看屏幕 / 点鼠标 / 开网页）：那是三条通道，客户脑子里装的不是它。
   * 分类轴是**这件事干完留下什么** —— 一句解释、一个数、一次改动、一个技能、一条例程、一个文件。
   * 一句话能横跨几条通道（「做张报表」= 填 SQL + 验数 + 挂菜单），所以按通道摆必然对不上号。
   *
   * 三条口径：
   *   1. 一组也不藏。藏一层 = 客户得先「梳理自己要干什么」才看得见题，正好违背菜单的用途。
   *   2. 做不到的那一组**灰着但在**，行下才说为什么（0.50.0 起组名下面**不再挂副标题**：八个组名
   *      自己就够读，多一行小字只会把左栏挤成两行、把视线从卡片上拉走 —— 用户 2026-11-16 拍板去掉）。
   *   3. 卡面是「人怎么开口」，data-ex 是「点下去填进框的那句话」——两者分开写，别把括号说明塞进卡面。
   */
  var EMPTY_STATE = { erp: null, scenes: null, sig: '' };

  var EMPTY_BODY = [
    { label: '试一下', items: [
      ['打开记事本练习一下', '打开记事本，输入 hello，告诉我窗口标题'],
      ['看看屏幕上有什么', '屏幕上现在有哪些窗口？列出标题'],
      ['打开网页读标题', '打开浏览器访问 example.com，把页面标题告诉我']
    ] },
    { label: '看一看', items: [
      ['这个报错是什么意思', '屏幕上这个报错是什么意思？把原话念给我'],
      ['这个页面合计金额是多少', '这个页面上的「合计金额」是多少'],
      ['这两个窗口哪里不一样', '这两个窗口哪里不一样']
    ] },
    { key: 'data', label: '查一查', items: [
      ['采购订单 XXX 现在什么状态', '查采购订单 XXX 现在什么状态、几行、金额多少'],
      ['这个月销售订单多少张', '这个月销售订单多少张、总金额多少'],
      ['供应商「XX」还有多少未清', '供应商「XX」还有多少未清']
    ] },
    { label: '帮我做', items: [
      ['把金蝶翻到采购订单列表', '把金蝶切到前台，翻到采购订单列表'],
      ['照这张单录一张一样的', '照这张单的样子在系统里录一张一样的（录完你核，保存你按）'],
      ['走一遍这个安装向导', '走一遍这个安装向导，装到默认目录，别勾任何捆绑']
    ] },
    { label: '自主开发', items: [
      ['BOS 里给单据加个字段', '在 BOS 里给采购订单加个字段（判据：query_metadata 里出现它）'],
      ['新建一张报表', '新建一张报表'],
      ['改这张报表的取数条件', '改这张报表的取数条件'],
      ['照需求写段插件代码', '照这个需求写段插件代码（写完我编、我传）']
    ] },
    { key: 'skill', label: '技能学习' },
    { label: '定时任务', items: [
      ['每天 8:30 导销售订单', '每天早上 8:30 导一份销售订单列表到 D:\\导出'],
      ['每周一查授权到期', '每周一告诉我哪些授权 30 天内到期']
    ] },
    // 0.50.0：这一组**真能干了** —— 「file」工具自己写 xlsx / csv / md，客户机不装 Excel 也行。
    // 卡片句子一律落到「文档\见行导出」并要回路径：客户要的是一份能双击打开的文件，不是一句「已处理」。
    { key: 'out', label: '生成文件', items: [
      ['把这个列表导成 Excel', '把下面这份列表做成 Excel 文件（第一行当表头、一行一条），放到「文档\\见行导出」，做完把路径告诉我：'],
      ['查金蝶导成 Excel', '从金蝶查这个月的销售订单，导成 Excel 放到「文档\\见行导出」；没连金蝶就直说，做完把路径和条数告诉我'],
      ['生成一份周报', '把这次的结果写成一份周报（Markdown），放到「文档\\见行导出」，做完把路径告诉我']
    ] }
  ];

  function exChip(text, ex, off, title, note) {
    return '<button class="ex' + (off ? ' off' : '') + '" data-ex="' + esc(ex) + '"'
      + (title ? ' title="' + esc(title) + '"' : '')
      + (note ? ' data-note="' + note + '"' : '') + '>' + esc(text) + '</button>';
  }

  function actChip(text, act, extra) {
    return '<button class="ex" data-act="' + act + '"' + (extra || '') + '>' + esc(text) + '</button>';
  }

  function grp(label, inner, note) {
    return '<div class="egrp">'
      + '<div class="egl">' + esc(label) + '</div>'
      + '<div class="egc">' + inner + '</div>'
      + (note || '')
      + '</div>';
  }

  /** 场景卡面只放一句话的开头 —— 场景 description 是一整段（实测 60~80 字），
      原样铺在卡片上会把整行撑到 1000px 开外、把左边的组名挤飞。全文进 title 与填进框的那句。
      0.77.1 从 14 字收到 12 字：1164 宽窗口下这一行只有 768px，两张 14 字卡 + 两颗教学 + 「更多技能 ›」
      刚好 770px 会把最后一颗挤到第二行（无头实测 2026-11-18：14 字时 rows=2）。 */
  function sceneLabel(desc) {
    var t = String(desc || '').replace(/\s+/g, ' ').trim();
    if (t.length <= 12) return t;
    var cut = t.slice(0, 12).replace(/[（(，,：:；;。、][^（(，,：:；;。、]*$/, '');
    return (cut.length >= 6 ? cut : t.slice(0, 12)) + '…';
  }

  /** 技能那组：两颗教学入口 + **最多两张**场景卡 + 最右端「更多技能 ›」（0.77.1）。
      两张是硬上限（三张就撑成两行，实测 2026-11-16）—— 用户 2026-11-18：「总数保证一行能放下」。
      谁占这两个位置：在设置 →「场景技能」里点「固定到首页」的人先上；固定不满两张时按清单补最新的，
      装进新场景会自己顶上来（用户：「拿后面的更新前面的」）。 */
  function skillChips() {
    var list = EMPTY_STATE.scenes || [];
    var html = actChip('分步教学，存成技能', 'teach');
    html += actChip('录屏教学：我做，你记', 'record');
    // 固定位按 pinnedAt 从早到晚排（先固定的在前）；固定第三张时服务端会把最早那张顶掉。
    var pinned = list.filter(function (s) { return s.pinned; })
      .sort(function (a, b) { return String(a.pinnedAt || '').localeCompare(String(b.pinnedAt || '')); });
    var cards = pinned.slice(0, 2);
    var i;
    for (i = 0; cards.length < 2 && i < list.length; i++) {
      var has = false;
      for (var j = 0; j < cards.length; j++) if (cards[j].folder === list[i].folder) { has = true; break; }
      if (!has) cards.push(list[i]);
    }
    cards.forEach(function (scene) {
      // 命中只认触发词子串（src\scenes.mjs 的 matchScenes），所以填进框的那句必须带上一个触发词，
      // 否则正文不会被附进这一轮 —— 卡片就成了空话。
      var hint = (scene.triggers && scene.triggers.length) ? scene.triggers[0] : scene.name;
      var desc = scene.description || scene.name;
      html += exChip(sceneLabel(desc), '用「' + hint + '」这个技能：' + desc, false, desc);
    });
    html += '<button class="lnk end" data-act="scenes">'
      + (list.length ? '更多技能' : '用技能：挑一个') + ' ›</button>';
    return html;
  }

  function emptyHtml() {
    var erpOff = EMPTY_STATE.erp === false;
    var html = '<div class="empty">'
      + '<h1>AI见行，能自己动手的桌面助手</h1>'
      + '<p class="lead">点一个说法的样子，它就照着做；也可以自己写一句。</p>'
      + '<div class="menu">';
    EMPTY_BODY.forEach(function (g) {
      if (g.key === 'skill') {
        html += grp(g.label, skillChips());
        return;
      }
      // 只有「查一查」会灰：没连 ERP 时那三句点了也查不出来。灰卡的 data-note 点了才露说明。
      // 0.50.0 起「生成文件」不再灰 —— file 工具真能写 xlsx / csv / md，不用等金蝶导也不用装 Excel。
      var off = g.key === 'data' && erpOff;
      var noteId = off ? 'data' : '';
      var inner = g.items.map(function (item) { return exChip(item[0], item[1], off, '', noteId); }).join('');
      var note = '';
      if (off) {
        inner += '<button class="lnk" data-act="erp">系统集成 ›</button>';
        note = '<div class="gnote" id="note-data" hidden>还没连金蝶。点这行末尾的「系统集成」填服务地址和账号，连上再发这句 —— 查数一律走只读接口，不动界面。</div>';
      }
      html += grp(g.label, inner, note);
    });
    return html + '</div></div>';
  }

  /** 「技能学习」这组**按真实可用宽度少摆卡**（0.77.2）：窗口缩到 950 上下时，两颗教学 + 两张卡
      + 「更多技能 ›」这一行就装不下了（用户 2026-11-18 缩窗截图：技能卡还行、「更多技能」被挤到第二行）。
      这里量一次再决定摆几张：塞得下两张摆两张，塞不下退一张，再塞不下退到零张 —— **只藏场景卡**，
      两颗教学入口、「更多技能 ›」永远留着（少了它们这组就没法用）。
      别用媒体查询：窗口宽和这组的可用宽不是线性的（左边栏、内容 padding、菜单的 fit-content 都会变），
      实测 1180→707px、980→708px、940→668px，只能量。 */
  function fitSkillRow() {
    var empty = document.querySelector('.empty');
    if (!empty) return;
    var groups = document.querySelectorAll('.empty .egrp');
    var g = null, i;
    for (i = 0; i < groups.length; i++) {
      var lab = groups[i].querySelector('.egl');
      if (lab && lab.textContent.trim() === '技能学习') { g = groups[i]; break; }
    }
    if (!g) return;
    var box = g.querySelector('.egc');
    var label = g.querySelector('.egl');
    if (!box || !label) return;
    var cards = Array.prototype.slice.call(box.querySelectorAll('.ex[data-ex]'));
    if (!cards.length) return;
    // 先把卡全露出来再量（display:none 的元素 rect 是 0，量出来会误判）
    cards.forEach(function (el) { el.style.display = ''; });
    // 量之前先关掉收窄（0.77.3）：.egc 现在是 nowrap + .ex 可收窄，不收窄就量的是「被压过的宽度」，
    // 一张卡能压到 165px 也量得出来 → 算出来「塞得下两张」、实际两张挤成省略号。量完（同一帧内）再放开，
    // 浏览器只画最终状态，看不到这一步。
    var shrinkables = Array.prototype.slice.call(box.querySelectorAll('.ex'));
    shrinkables.forEach(function (el) { el.style.flex = '0 0 auto'; });
    var fixed = Array.prototype.slice.call(box.children).filter(function (el) {
      return el && !el.hasAttribute('data-ex');
    });
    var gap = parseFloat(getComputedStyle(box).columnGap) || 8;
    var rowGap = parseFloat(getComputedStyle(g).columnGap) || 16;
    // 可用宽不能拿 .empty 量：.empty 是 flex item 又带 margin:auto，宽度会缩到内容宽 ——
    // 卡一减它就跟着变窄，量出来的永远是「现在的样子」，永远只敢摆当前那张数。要量**没被内容
    // 牵着走**的那一层：外面 #messages 的内容宽，再跟 .empty 的 max-width 取小。
    var host = empty.parentElement || empty;
    var hostCs = getComputedStyle(host);
    var hostW = host.clientWidth - (parseFloat(hostCs.paddingLeft) || 0) - (parseFloat(hostCs.paddingRight) || 0);
    var capW = parseFloat(getComputedStyle(empty).maxWidth);
    if (!(capW > 0)) capW = hostW;
    var avail = Math.min(hostW, capW) - label.offsetWidth - rowGap;
    if (avail <= 0) return;
    // 「更多技能 ›」在最窄那档缩成「更多 ›」：951 宽的真机上这一行只差 2px 就能多留一张场景卡
    // （实测 egc 545 / 需要 547），为这 2px 把唯一入口的名字砍掉一半不值，但缩成「更多 ›」能省 26px、
    // 卡就回来了。窗口一放宽立刻变回全名。
    var linkEl = box.querySelector('.lnk.end');
    if (linkEl && !linkEl.dataset.full) linkEl.dataset.full = linkEl.textContent;
    function fitCount() {
      var fixedW = 0;
      fixed.forEach(function (el) { fixedW += el.getBoundingClientRect().width; });
      for (var k = cards.length; k >= 0; k--) {
        var w = fixedW + gap * (fixed.length + k - 1);
        for (var m = 0; m < k; m++) w += cards[m].getBoundingClientRect().width;
        if (w <= avail) return k;
      }
      return -1;
    }
    if (linkEl) linkEl.textContent = linkEl.dataset.full;
    var n = fitCount();
    if (n < 1 && linkEl) {
      linkEl.textContent = '更多 ›';
      var n2 = fitCount();
      if (n2 >= 1) n = n2; else linkEl.textContent = linkEl.dataset.full;
    }
    if (n < 0) n = 0;
    cards.forEach(function (el, idx) { el.style.display = idx < n ? '' : 'none'; });
    shrinkables.forEach(function (el) { el.style.flex = ''; });
    EMPTY_STATE.skillShown = n;
  }

  /** 其余各组（试一下 / 看一看 / 查一查 / 帮我做 / 自主研发 / 定时任务 / 生成文件）也按同一条规矩摆（0.77.3）：
      951 宽的真机上「查一查」「自主研发」这两组 chips 装不下，整个 .egc 掉到标签下面、标签独占一行 ——
      用户截图问「其他行不还是换行了么？」。这里和「技能学习」组一个口径：先量这一行真正能用的宽，装不下就
      **从末位少摆一颗**（至少留一颗），而不是把每颗都压成省略号（压过一轮实测：4 颗全截断，比少一颗难读）。
      技能学习那组不归这里管（它有自己的「更多 ›」退法，见 fitSkillRow）。 */
  function fitPlainRows() {
    var empty = document.querySelector('.empty');
    if (!empty) return;
    var groups = Array.prototype.slice.call(document.querySelectorAll('.empty .egrp'));
    if (!groups.length) return;
    var host = empty.parentElement || empty;
    var hostCs = getComputedStyle(host);
    var hostW = host.clientWidth - (parseFloat(hostCs.paddingLeft) || 0) - (parseFloat(hostCs.paddingRight) || 0);
    var capW = parseFloat(getComputedStyle(empty).maxWidth);
    if (!(capW > 0)) capW = hostW;
    var avail = Math.min(hostW, capW);
    if (avail <= 0) return;
    groups.forEach(function (g) {
      var label = g.querySelector('.egl');
      var box = g.querySelector('.egc');
      if (!label || !box) return;
      if (label.textContent.trim() === '技能学习') return;
      var kids = Array.prototype.slice.call(box.children);
      var chips = kids.filter(function (el) { return el.classList.contains('ex'); });
      if (chips.length < 2) return;
      // 先全露出来、并且关掉收窄，量的是「每颗本来多宽」
      chips.forEach(function (el) { el.style.display = ''; el.style.flex = '0 0 auto'; });
      var gap = parseFloat(getComputedStyle(box).columnGap) || 8;
      var rowGap = parseFloat(getComputedStyle(g).columnGap) || 16;
      var room = avail - label.offsetWidth - rowGap;
      function need() {
        var w = 0, n = 0;
        kids.forEach(function (el) {
          if (el.style.display === 'none') return;
          var r = el.getBoundingClientRect();
          if (!r.width) return;
          w += r.width; n++;
        });
        return w + gap * Math.max(0, n - 1);
      }
      var shown = chips.length;
      // 只要这一行需要收窄就少摆一颗（真机 951 实测：「查一查」三颗完整要 570、可用 555，差 15px 摊到
      // 三颗上每颗 5px —— 每颗都出省略号，三颗全「采购订单 XXX 现在什么状…」，比少一颗难读得多）。
      // 半像素容差只为吃掉 getBoundingClientRect 的小数误差。
      while (shown > 1 && need() > room + 0.5) {
        chips[shown - 1].style.display = 'none';
        shown--;
      }
      chips.forEach(function (el) { el.style.flex = ''; });
    });
  }

  function renderEmpty() {
    var box = $('#messages');
    // 已经聊起来了就别把空态画回来（后台拉的 ERP / 场景可能比第一条消息晚到）
    if (!box.classList.contains('is-empty')) return;
    // 0.81.2：双保险 —— 容器里已经有消息就绝不覆盖。空态和消息共用 #messages，
    // 覆盖一次就是「首页卡片顶掉整段对话 / 压在消息上面」那种怪样子（用户 2026-11-19 截图）。
    if (box.querySelector('.msg')) return;
    box.innerHTML = emptyHtml();
    fitSkillRow();
    fitPlainRows();
  }

  /** 后台补两组的状态：连没连 ERP（灰 ③）、装了哪些场景（⑥ 的卡面）。读到再重画，失败就当没这回事。
   *  窗口刚起来时这两条可能在服务端还没就绪（实测有过一次两条都空 —— 菜单停在「什么都没有」那版，
   *  用户看不出区别但少了 3 张技能卡），所以全失败时 1.2 s 后补一次，仍失败就安静收手。 */
  async function loadEmptyLive(attempt) {
    var changed = false;
    var scenesOk = false;
    try {
      var res = await api('/api/erp');
      var data = await res.json();
      var on = (data.envs || []).some(function (env) { return env.enabled; });
      if (EMPTY_STATE.erp !== on) { EMPTY_STATE.erp = on; changed = true; }
    } catch (e) { /* 读不到就不灰（宁可让它看着能用，也别冤枉成「没连」） */ }
    try {
      var sres = await api('/api/scenes');
      var sdata = await sres.json();
      // 停用的场景不摆在空态里当「试着说」（0.49.0）：点了它也不会照那个做，等于摆了个空话。
      var list = (sdata.scenes || []).filter(function (s) { return s.enabled !== false; });
      // 0.77.1：sig 带上固定位 —— 在设置页点「固定到首页」回来，这组要立刻重画，不能等重开窗口。
      var sig = list.map(function (s) { return s.name + '|' + s.description + '|' + (s.pinned ? (s.pinnedAt || '1') : ''); }).join('#');
      if (EMPTY_STATE.sig !== sig) { EMPTY_STATE.sig = sig; EMPTY_STATE.scenes = list; changed = true; }
      scenesOk = true;
    } catch (e) { /* 同上：读不到就只留「用技能：挑一个」 */ }
    if (changed) renderEmpty();
    // 只有场景这条失败才重试（0.77.2）：以前按「两条都失败」才重试，可 ERP 读成功、场景那条偶发失败时
    // ok=1 就不重试了 —— 首页技能组会一直停在「用技能：挑一个」，得重开窗口才回来（无头实测碰到过一次）。
    if (!scenesOk && !attempt) setTimeout(function () { loadEmptyLive(true); }, 1200);
  }

  function onEmptyClick(event) {
    var btn = event.target && event.target.closest ? event.target.closest('.menu button') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    if (act === 'erp') { openErp(); return; }                 // 灰的理由就在眼前，直接送到那一页
    if (act === 'scenes') { openSettings('scenes'); return; }  // 真清单在设置页，挑一个就开始
    if (act === 'teach') { setTeach(true); $('#input').focus(); return; }
    if (act === 'record') { if (!state.record.on) startRecord(); return; }
    var ex = btn.getAttribute('data-ex');
    if (ex == null) return;
    $('#input').value = ex;
    $('#input').focus();
    showEmptyNote(btn.getAttribute('data-note'));
  }

  function showEmptyNote(id) {
    if (!id) return;
    var el = document.getElementById('note-' + id);
    if (el) el.hidden = false;
  }

  function showEmpty() {
    var box = $('#messages');
    // is-empty 让对话区变成 flex 容器，.empty 用 margin:auto 垂直居中（规范 §落位 第 1 条）
    box.classList.add('is-empty');
    // 事件委托只挂一次：renderEmpty 会反复换 innerHTML，挂到节点上会越挂越多
    if (!box.__emptyWired) { box.addEventListener('click', onEmptyClick); box.__emptyWired = true; }
    renderEmpty();
    loadEmptyLive();
  }

  function setRunning(running) {
    var wasRunning = state.running;
    state.running = running;
    // 实时预览（B1）：一轮收尾就把它收起来 —— 结果要占视线，别让上一轮的截图挡着。
    if (!running) peekHide();
    if (wasRunning && !running) prefetchSkillSummary();
    // 插话 / 排队（0.56.0 / 0.80.2 / 1.1.25）：干活时**不再锁输入**。发送按钮一直是那颗蓝箭头 ——
    // 运行中按下去是**排队**（本轮结束自动发），Ctrl+Enter 才是插话（立刻塞给它）；Shift+Enter 就是换行。
    // 以前这里写 sendBtn.textContent = '插话'，把里面的 SVG 一起抹成了文字；现在只换 title / aria。
    var sendBtn = $('#sendBtn');
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.title = running
        ? '排队发送（Enter）：本轮结束自动发出；要立即插话，按 Ctrl+Enter。'
        : '发送（Enter）';
      sendBtn.setAttribute('aria-label', running ? '排队发送' : '发送');
      sendBtn.classList.toggle('queued', running && state.queue.length > 0);
    }
    $('#stopBtn').hidden = !running;
    $('#input').disabled = false;
    // 附件（0.51.0 / 0.83.0）：干活时也照常能加 —— 附件跟着「这一条消息」走：
    // Enter 是排队（跑完自动发）、Ctrl+Enter 是插话（下一步模型就读到，附件一起带上）；Shift+Enter 换行。
    var fileBtn = $('#fileBtn');
    if (fileBtn) {
      fileBtn.disabled = false;
      fileBtn.title = running
        ? '加文件：随这条消息发出；Enter 排队，Ctrl+Enter 立即插话。'
        : '加文件：选文件，或把文件拖进输入框，或在资源管理器里复制后按 Ctrl+V';
    }
    // 小窗（0.50.2「停止」+ 0.56.0「插话」→ 0.80.2 图标）：两颗都换成图标，停止方块、发送箭头。
    var miniStop = $('#miniStop');
    if (miniStop) {
      miniStop.hidden = !running;
      miniStop.disabled = false;
      miniStop.title = '停止这一轮：当前这一步会中断，已完成的操作不会回退。';
    }
    var miniSend = $('#miniSend');
    if (miniSend) {
      miniSend.hidden = false;
      miniSend.title = running
        ? '排队发送（Enter）：本轮结束自动发出；Ctrl+Enter 插话。'
        : '发送（Enter）';
      miniSend.setAttribute('aria-label', running ? '排队发送' : '发送');
    }
    // 回到待命：把「正在停止…」复位（停止后可能只走到 result 就断了流，两个按钮都得能再用）
    restoreStopButtons();
    setRunState(running);
    // 新一轮开始：上一轮里「人亲手展开过」的抑制作废，动手时该缩还缩。
    if (running) mini.autoOff = false;
    if (running) { state.step = 0; state.budget = 0; progress('正在连模型……'); setStatus('think'); }
    if (running) setMiniBusy(true);
    if (!running) {
      // 0.85.5：正常收尾时「结果」事件已经写过结局（完成 / 没做完 / 已停止），这里不覆盖它；
      // 只有跑到一半就断了（没收到结果）才收掉那一行，别在待命的界面上留一句「思考中…」。
      // 没收到结局就停了：连会话列表那颗「还在思考」的点一起收回（0.85.5）
      if (status.kind === 'think' || status.kind === 'act') clearStatus(true);
      $('#input').focus();
      setMiniBusy(false);
    }
    syncSkillBtn();
    syncArchiveBtns(); // 0.74.1：跑起来/停下来时，那条会话的「归档」跟着灰/亮
    if (!running) {
      // 1.1.25：这一轮真收尾了 —— 「跑着的是哪条会话」这条记号一起清掉（否则下一次切换会按旧的过滤）。
      state.runSession = null;
      state.runTitle = '';
      state.runResult = null;
    }
    // 排队（0.80.2）：这一轮收尾了就发下一条。放到下一拍再做 —— 现在还在 sendMessage 的
    // await 栈里，立刻起下一轮会把 setRunning 的状态拧在一起。
    if (!running) {
      setTimeout(function () {
        // 1.1.29：计划卡上点过「按这个做」、但那一轮是收在计划门上的 —— 现在补发这条消息开新一轮
        //（不经过排队卡）。其余情况照旧：把排队的那几条发出去。
        if (state.planGo && state.planGo.sessionId === state.sessionId) {
          var go = state.planGo;
          state.planGo = null;
          sendCardText(go.text);
          return;
        }
        drainQueue();
      }, 30);
    }
  }

  /* 顶栏左侧只放一个粗状态（点 + 字）；细到第几步由下面的 #progressBar 说，两处不重复（0.49.0）。 */
  function setRunState(busy) {
    var el = $('#runStatus');
    if (!el) return;
    el.className = 'erp-dot' + (busy ? ' busy' : '');
    $('#runText').textContent = busy ? '工作中' : '待命';
  }

  /* 「学技能」三颗里只有「存成技能」有前提：这一条会话里真跑过东西才有得存 —— 没有就按灰（0.49.0） */
  function syncSkillBtn() {
    var btn = $('#skillBtn');
    if (!btn) return;
    var can = !state.running && !!state.sessionId;
    btn.disabled = !can;
    btn.title = can
      ? '把这条会话里跑通的动作存成场景技能：下次提到触发词，它按场景补齐参数再执行。'
      : (state.running ? '这一轮跑完再存，避免只存下半截流程。' : '先让它在这条会话里跑通一件事，再把整个过程存成技能。');
  }

  // ---- 摘要模式（0.29.0 · F）----
  /*
   * 默认只显示「第几步 · 在干什么 · 成没成」，一次动作一行；点「展开全部」才摊开每一步的
   * 参数与全文。三条边界（别为了清爽破坏它们）：
   *   ① 证据一件不删：全文、args、截图都还在那张卡里，只是默认收着；
   *   ② **失败不自动展开**（1.1.40，用户 2026-11-26：过程性试错挂出来太吵，结论里放真错就够）：
   *      出错那一步保持收起、块也收着，块头记「N 步失败」；点开块再点那一步才看回执；
   *   ③ 等审批 / 等接手时状态条变琥珀色 —— 「要不要我点」这个问题由它回答。
   */
  var SHOT_RE = /([A-Za-z]:\\[^\r\n"]+?\.(?:png|jpe?g|webp))/gi;

  function summaryOn() { return state.summaryMode !== false; }

  function setSummaryMode(on) {
    state.summaryMode = on === true;
    writePref(UI_PREFS_KEY.summary, state.summaryMode ? 'on' : 'off');
    var btn = $('#allToggle');
    if (btn) btn.textContent = state.summaryMode ? '展开全部' : '收起日志';
    // 直接扫 DOM：续跑（审批 / 接手之后）新长出来的卡也一起吃这个开关。
    var cards = $('#messages').querySelectorAll('.tool');
    for (var i = 0; i < cards.length; i += 1) {
      cards[i].classList.toggle('mini', state.summaryMode);
      // 0.55.0：**收的时候也要真的收**。以前只加 mini（那只是藏了参数摘要那一截），卡自己还开着 ——
      // 客户截图报的就是这个：点过「展开全部」再点「收起日志」，明细的正文照样摊在那儿。
      cards[i].open = !state.summaryMode;
      // 0.93.1：回执底下那条「原文」不跟着「展开全部」一起摊开 —— 它是备查用的，一摊开每步都翻一倍长。
      var inner = cards[i].querySelectorAll('details:not(.raw)');
      for (var k = 0; k < inner.length; k += 1) inner[k].open = !state.summaryMode;
    }
    // 0.54.0：「执行步骤」块跟着一起吃这个开关 —— 展开全部 = 块摊开 + 每一步摊开；
    // 收起日志 = 块也收起来（回到默认那一行）。
    var groups = $('#messages').querySelectorAll('.stepgroup');
    for (var j = 0; j < groups.length; j += 1) groups[j].open = !state.summaryMode;
  }

  /** 状态条：一行进展。cls 用 'att'（等你看）/ 'bad'（出错）/ ''（正常）。 */
  function progress(text, cls) {
    var bar = $('#progressBar');
    if (!bar) return;
    if (text === null) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.className = cls || '';
    var t = String(text || '').replace(/\s+/g, ' ');
    if (t.length > 140) t = t.slice(0, 140) + '…';
    $('#progressText').textContent = t;
  }

  /* ---------------- 用时汇总（0.97.0） ----------------
   * 用户 2026-11-23 圈着「完成 · 169 步 · 181 次动作」说「加一个用时汇总。」
   * 口径：服务端在 result.elapsedMs 给这一轮**真在跑**的毫秒数（挂起等你确认 / 接手的那几段
   *   不算，分几段跑会累加）。界面只负责把它摆成人话，不自己拿墙钟去减 —— 人走开一小时再点
   *   「允许」，界面不该把这小时算成它干的活。
   * 写法：< 1 分 →「38 秒」；< 1 小时 →「2 分 35 秒」；再长 →「1 小时 5 分」。
   * 旧服务端不带这个字段：整段不写，别在回执里留一句「用时 undefined」。
   */
  function fmtDuration(ms) {
    var num = Number(ms);
    if (!isFinite(num) || num < 0) return '';
    var sec = Math.round(num / 1000);
    if (sec < 60) return Math.max(1, sec) + ' 秒';
    var min = Math.floor(sec / 60);
    var rest = sec % 60;
    if (min < 60) return rest ? min + ' 分 ' + rest + ' 秒' : min + ' 分';
    var hour = Math.floor(min / 60);
    var tail = min % 60;
    return tail ? hour + ' 小时 ' + tail + ' 分' : hour + ' 小时';
  }

  /** 「 · 用时 2 分 35 秒」这样一段后缀；拿不到时长就一个字符都不加。 */
  function durationSuffix(ms) {
    var text = fmtDuration(ms);
    return text ? ' · 用时 ' + text : '';
  }

  /**
   * 一轮收尾的那句话（0.98.0 / 1.0.1）：与跑完时 #progressBar 上那句逐字相同 ——
   * 「完成 · 13 步 · 12 次动作 · 用时 35 秒」。三处共用这一份：跑完时的状态条、回放时的末尾那行、
   * 回放完填回输入框上面那条带子。
   * 以前这句只活在流式的 #progressBar 里，切到别的会话再回来就什么都不剩 —— 0.98.0 起由会话文件里的
   * summary 行补回；1.0.1 起连带子本身也补回来。
   */
  function turnLineText(turn) {
    return (turn.stopped ? '已停止' : (turn.ok ? '完成' : '没做完'))
      + ' · ' + (Number(turn.steps) || 0) + ' 步 · ' + (Number(turn.toolCalls) || 0) + ' 次动作'
      + durationSuffix(turn.elapsedMs);
  }

  /** 历史回放里的一轮收尾行（0.98.0）：静态灰字，步骤明细在上面那块「执行步骤」里，点开就是每一步。 */
  function turnLine(turn) {
    var line = turnLineText(turn);
    var row = document.createElement('div');
    row.className = 'msg slot turnline';
    row.innerHTML = '<div class="avatar"></div><div class="tline' + (turn.ok && !turn.stopped ? '' : ' bad') + '">' + esc(line) + '</div>';
    appendMessage(row);
    return row;
  }

  /** 等审批 / 等接手：状态条变琥珀色。卡片本身永远可见（摘要模式也不收它）。 */
  function autoExpandForAttention() {
    progress('等你：看下面的卡片，这一步不会自己往下走', 'att');
  }

  /**
   * 抓屏类工具：只有它们的回执才有「截图证据」这个身份（见 evidenceShotsFor）。
   * see 的 shot / browser 的 shot 都落在 <状态目录>\shots\，服务端 /api/shot 只发这个目录。
   */
  var SHOT_TOOLS = { see: 1, browser: 1 };

  /**
   * 只有抓屏类工具的回执才配出缩略图 —— 别的回执里出现的图片路径是**文件**，不是证据。
   *
   * 2026-11-25 用户截图报「看不见」：一轮里 shell Get-ChildItem 列公司资料目录，回执里带出
   * 「公司注册资料\房产证.png」等 4 个路径；界面把它们当截图证据去取 /api/shot，
   * 服务端只肯发 shots 目录 → 403 → 四个破图标 + alt「截图证据」。图是真图，只是不在截图目录。
   * 那些路径照样可点（decorateFilePaths 的 .fp chip，交给系统默认程序打开），但**不许**冒充证据缩略。
   */
  function evidenceShotsFor(name, text) {
    return SHOT_TOOLS[name] ? evidenceShots(text) : [];
  }

  /**
   * PowerShell 的 CLIXML 错误流（#< CLIXML … <Objs> … <S S="Error">…</S>）→ 可读的多行错误。
   * 与 core\shell.mjs 的 decodeClixml 同口径：还原 _xHHHH_ 与 XML 实体、剥掉颜色码。
   *
   * 为什么界面也要做一遍：落盘的会话存的是**当时的原始回执**，重新打开不会重新解码 —— 只有在这里
   * 清洗，用户回放旧会话（比如 2026-11-25 那轮）时才不再看到满屏 <Objs / <S S="Error">。
   */
  function humanizeClixml(text) {
    var src = String(text || '');
    if (src.indexOf('<Objs') < 0) return src;
    return src.replace(/#<\s*CLIXML\s*<Objs\b[^>]*>[\s\S]*?<\/Objs>/, function (block) {
      var parts = [];
      var re = /<S S="(?:Error|Warning|Verbose)">([\s\S]*?)<\/S>/g;
      var m;
      while ((m = re.exec(block)) !== null) {
        parts.push(m[1]
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
          .replace(/&amp;/g, '&')
          .replace(/_x([0-9a-fA-F]{4})_/g, function (_, hex) {
            return String.fromCharCode(parseInt(hex, 16));
          })
          .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''));
      }
      var fixed = parts.join('').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      return fixed || block;
    });
  }

  /** 从工具回执里认出截图路径（see shot / browser shot 只回路径，模型看不到图）。 */
  function evidenceShots(text) {
    var out = [];
    var m;
    SHOT_RE.lastIndex = 0;
    while ((m = SHOT_RE.exec(String(text || ''))) !== null) {
      if (out.indexOf(m[1]) < 0) out.push(m[1]);
    }
    return out;
  }

  /* ---------------- 执行步骤折成一块（0.54.0） ----------------
   * 客户原话「这些执行步骤默认折叠起来，可以展开」：一轮任务连跑十几步时，一步一张卡会把聊天区
   * 挤得只剩步骤，人看不到它到底在做哪件事。现在三级：**块 → 步 → 明细** ——
   * 默认只露块的一行「执行步骤 · N 步 · 状态」；点块看到每一步一行；点那一步才是参数 / 回执 / 截图。
   * 四条边界（别为了清爽破坏它们）：
   *   ① 证据一件不删：参数、回执、截图都还在，只是收在两级折叠里；块头给「N 张截图」，
   *      失败那一步不自动摊开，点开块 / 那一步才看证据；
   *   ② **失败不自动展开**（1.1.40）：块头记「N 步失败」，明细收着；真错误写在收尾结论里；
   *   ③ **顺序不乱**：动作之间模型一说话（或来了审批 / 接手 / 一行小字），这一块到此为止，
   *      下一个动作另起一块（appendMessage 里收口）；
   *   ④ 块头收起时也说得出成没成：进行中… / 完成 / 没做完 / 已停止 / 等你确认 / 等你接手。
   */
  function stepsGroup() {
    if (state.stepGroup) return state.stepGroup;
    var card = document.createElement('details');
    card.className = 'stepgroup';
    card.open = !summaryOn();
    card.__count = 0;      // 一共几步
    card.__bad = 0;        // 失败几步
    card.__shots = 0;      // 几处截图证据
    card.__state = '';     // '' = 还在跑，其余是收尾时盖的章
    card.__spent = 0;      // 这一轮的用时（毫秒，只记在最后一块上；0 = 不知道）
    card.__closed = false; // 收尾时收过没有（只收一次）
    card.innerHTML =
      '<summary><span class="caret">▸</span><span class="gname">执行步骤</span>' +
      '<span class="gmeta"></span><span class="gshots" hidden></span></summary><div class="gbody"></div>';
    card.__steps = card.querySelector('.gbody');
    var row = document.createElement('div');
    row.className = 'msg slot';
    row.innerHTML = '<div class="avatar"></div>';
    row.appendChild(card);
    row.__stepGroup = true;
    card.__row = row;
    appendMessage(row);
    state.stepGroup = card;
    updateGroupMeta(card);
    return card;
  }

  /** 块头那一行：几步 · 状态（几步失败），右边「N 张截图」。 */
  function updateGroupMeta(group) {
    if (!group) return;
    var meta = group.querySelector('.gmeta');
    if (meta) {
      // 「完成（1 步失败）」比「1 步失败 · 完成」少读一次歧义：前者说清了主干是完成。
      var state = group.__state || '进行中…';
      if (group.__bad) state += '（' + group.__bad + ' 步失败）';
      // 用时（1.0.1）：块收起来也看得见这一轮多久 —— 以前只在输入框上面那条带子里，切会话就没了。
      var spent = group.__spent ? durationSuffix(group.__spent) : '';
      meta.textContent = (group.__count || 0) + ' 步 · ' + state + spent;
    }
    var shots = group.querySelector('.gshots');
    if (shots) {
      shots.hidden = !group.__shots;
      shots.textContent = group.__shots ? group.__shots + ' 张截图' : '';
    }
  }

  /** 这一轮走完（或按停 / 出错 / 等人）：把还没盖章的块盖掉 —— 收起时也知道成没成。 */
  function finishStepGroups(stateText, elapsedMs) {
    var groups = $('#messages').querySelectorAll('.stepgroup');
    var fresh = [];
    for (var i = 0; i < groups.length; i += 1) {
      if (!groups[i].__state) fresh.push(groups[i]);
    }
    for (var j = 0; j < fresh.length; j += 1) {
      fresh[j].__state = stateText;
      // 用时（1.0.1）：一轮的时长只有一个，记在**最后一块**的块头上 —— 块收起来也看得见多久。
      if (j === fresh.length - 1 && Number(elapsedMs) > 0) fresh[j].__spent = Number(elapsedMs);
      updateGroupMeta(fresh[j]);
      if (FINAL_RUN_STATES[stateText]) closeStepGroup(fresh[j]);
    }
    state.stepGroup = null;
  }

  /* 一轮真的结束了的那几个状态（1.0.1）：只有它们把块收回一行；
     「等你确认 / 等你接手」是中途停顿，块留着原样，别把人正在处理的那一步藏起来。 */
  var FINAL_RUN_STATES = { '完成': 1, '没做完': 1, '已停止': 1, '出错了': 1 };

  /**
   * 一轮收完，把块收回一行（1.0.1）。
   *
   * 0.54.0 定的是「失败连块一起展开」—— 那是**跑的时候**的规矩：问题当场要看得见。
   * 1.0.1 收尾收回一行，并把失败那几步在块外另起一行红字；用户 2026-11-24 看图说
   * 「这些报错能不能不要显示在折叠框之外」—— 过程性失败（重试后成功、守卫拦下等人）挂在块外
   * 太吵，人本来该忽略它们。现在：收尾只收块，失败留在块内（块头「完成（M 步失败）」，
   * 点开块看每一步的失败状态与回执）；真影响结果的，这一轮终态不是「完成」，
   * 收尾行与模型的汇总回答会说「没做完 / 出错了」。
   */
  function closeStepGroup(group) {
    if (!group || group.__closed || !summaryOn()) return;   // 人点过「展开全部」：留着摊开的现状
    group.__closed = true;
    group.open = false;
    scrollBottom();
  }

  function toolCard(name, args, summary) {
    var card = document.createElement('details');
    card.className = 'tool' + (summaryOn() ? ' mini' : '');
    card.open = !summaryOn();
    // 0.93.1：摘要行 = 工具名 + 一句人话（和小窗动作行同一句，actionTitle）+ 参数 JSON（展开时才露）+ 状态。
    // 认不出动作的，至少露 action 本身；参数 JSON 仍在后面，收起来时藏掉、点开就能看到。
    var title = actionTitle(name, args) || String((args && args.action) || '');
    card.innerHTML =
      '<summary><span class="caret">▾</span><span class="tname">' + esc(name) + '</span>' +
      (title ? '<span class="tbrief">' + esc(title) + '</span>' : '') +
      '<span class="targs">' + esc(summary || '') + '</span>' +
      '<span class="tstate run">执行中…</span></summary>' +
      '<pre><span class="a">' + esc(JSON.stringify(args || {}, null, 2)) + '</span></pre>';
    // 0.54.0：每一步都折进当轮那一块（块默认收起）；证据就挂在**这一步**后面。
    var group = stepsGroup();
    card.__group = group;
    card.__row = card;
    card.__name = name;   // toolDone 要按工具名判「这条回执配不配出截图证据」（evidenceShotsFor）
    group.__count += 1;
    group.__steps.appendChild(card);
    state.stepCards.push(card);
    updateGroupMeta(group);
    scrollBottom();
    return card;
  }

  function toolDone(card, ok, text, gate, elevation) {
    if (!card) return;
    // 第二纵切：高权限目标被拦下时，回执里有干净的 pid / 进程名，顶栏据此给出
    // 「以管理员身份重启见行」；这是人点的入口，不是自动重启。
    if (elevation && elevation.target) noteElevationTarget(elevation.target, elevation.source);
    // 门拦下（NEEDS_PLAN / WAITING_ANSWER）不是「这一步做失败了」：它是**故意没做**，等的是人。
    // 画成红字失败会让人以为程序坏了（2026-11-25 用户问「为什么又是报错」，就是这里造成的）。
    var blocked = Boolean(gate);
    var stateEl = card.querySelector('.tstate');
    // 0.98.0：历史回放里「有调用、没回执」的那一步（会话被截断 / 进程崩了）画成「中断」——
    // 流式时 ok 永远是 true / false，走不到第三态。
    stateEl.textContent = blocked ? '已拦下' : ok === null ? '中断' : ok ? '完成' : '失败';
    stateEl.className = 'tstate' + (blocked ? ' run' : ok === true ? ' ok' : ok === null ? '' : ' bad');
    var pre = card.querySelector('pre');
    var raw = humanizeClixml(text);   // PowerShell 的 CLIXML 错误流先还原成可读错误（见 humanizeClixml）
    // 0.93.1：回执一律按 Markdown 摆（技能正文的表格、清单、报错提示里的加粗），
    // 真 JSON 走代码块；原文收在下面那条「原文」里 —— 不再用「像不像」来猜。
    var box = document.createElement('div');
    box.className = 'md';
    box.innerHTML = receiptHtml(raw);
    decorateFilePaths(box); // 回执里的路径（导出的那份 xlsx / 截图）同样能点开
    pre.replaceWith(box);
    var group = card.__group;
    if (group && ok === false && !blocked) group.__bad += 1;   // 块头只记几步失败；明细留在这一步的回执里（点开才露）
    if (group) updateGroupMeta(group);
    // 关键证据缩略（0.29.0 · F）：**只认 see / browser 的回执**（别的工具列出来的图片是文件，不是证据），
    // 路径再由服务端二次校验（/api/shot 只发 shots 目录）。
    // 挂在卡**外面**（0.54.0 起块里给「N 张截图」，点开块就看得到）。
    var shots = evidenceShotsFor(card.__name, text);
    if (shots.length) {
      // 实时预览（B1）：这一屏就是它刚看的那一屏 —— 浮卡跟着换，人不用在对话里翻。
      peekShow(
        '/api/shot?t=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(shots[0]),
        livePeekCaption(card)
      );
      var ev = document.createElement('div');
      ev.className = 'ev';
      shots.slice(0, 4).forEach(function (file) {
        var img = document.createElement('img');
        img.alt = '截图证据';
        img.title = file;
        img.src = '/api/shot?t=' + encodeURIComponent(TOKEN) + '&path=' + encodeURIComponent(file);
        img.addEventListener('click', function () { window.open(img.src, '_blank'); });
        // 截图被清理 / 目录被搬过：别把破图标和 alt 文字留在界面上（2026-11-25「看不见」的余波）。
        img.addEventListener('error', function () {
          var miss = document.createElement('span');
          miss.className = 'evmiss';
          miss.textContent = '截图已不在';
          miss.title = file;
          if (img.parentNode) img.parentNode.replaceChild(miss, img);
        });
        ev.appendChild(img);
      });
      var host = card.__row || card;
      if (host.parentNode) host.parentNode.insertBefore(ev, host.nextSibling);
      if (group) { group.__shots += shots.length; updateGroupMeta(group); }
    }
    // 失败不自动展开（1.1.40，用户 2026-11-26：「见行独立版的报错不要自动展开，可能只是测试中的过程错误」）：
    // 摘要模式下失败那一步保持收起，块也收着；块头写「完成（N 步失败）」，点开块再点这一步才看回执。
    // 真错误由这一轮的收尾结论（模型汇总）说，不靠界面上摊开一屏过程输出。
    // 门拦下（gate）更不摊开：人要看的是计划卡，不是这一屏回执。
    scrollBottom();
  }

  // 问人链路（0.24.0）：写操作被审批层拦下来 -> 界面上长出一张确认卡。
  // 「允许」= 让宿主用 approved:true 补做这一步（模型自己写 approved 会被剥掉，这里也不发红头参数）；
  // 「拒绝」= 不执行，把「人拒了」当成回执喂回模型，让它换个做法或直接说没做成。
  function approvalCard(ev, readonly) {
    var a = ev.approval || {};
    var card = document.createElement('div');
    card.className = 'approval' + (readonly ? ' past' : '');
    var lines = [];
    lines.push('<div class="ahead"><span class="abang">需要你点头</span>' + esc(a.label || '写操作') + '</div>');
    if (a.reason) lines.push('<div class="areason">' + esc(a.reason) + '</div>');
    lines.push('<pre>' + esc(ev.name + ' ' + JSON.stringify(a.args || ev.args || {}, null, 2)) + '</pre>');
    if (readonly) {
      lines.push('<div class="abtns"><span class="adone">（历史记录：这张卡在当时的界面里已处理）</span></div>');
    } else {
      lines.push('<div class="abtns"><button class="btn primary" data-dec="allow">允许</button>' +
        '<button class="btn" data-dec="deny">拒绝</button></div>');
    }
    card.innerHTML = lines.join('');
    card.querySelectorAll('button[data-dec]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var dec = btn.getAttribute('data-dec');
        card.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
        card.querySelector('.abtns').innerHTML = '<span class="adone">' +
          (dec === 'allow' ? '已允许，正在执行…' : '已拒绝，未执行') + '</span>';
        approveCall(ev.id || (state.pendingApproval && state.pendingApproval.id), dec);
      });
    });
    var arow = document.createElement('div');
    arow.className = 'msg slot';
    arow.innerHTML = '<div class="avatar"></div>';
    arow.appendChild(card);
    card.__row = arow;
    appendMessage(arow);
    scrollBottom();
    return card;
  }

  /**
   * 凭据防线（0.29.0 · D）：密码框 / 验证码框不让模型代填时，人看到的这张卡。
   * 与确认卡的区别写在卡面上：**不是「批不批」，而是「这一步只有你能做」**。
   * 回执里永远不会有值，所以卡上也只显示「哪个框、为什么」。
   */
  function handoverCard(ev, readonly) {
    var h = ev.handover || {};
    var reasonLabel = h.reason === 'password' ? '密码框' : (h.reason === 'verification-code' ? '验证码 / 动态码' : '必须人工填写的框');
    var card = document.createElement('div');
    card.className = 'handover' + (readonly ? ' past' : '');
    var lines = [];
    lines.push('<div class="ahead"><span class="abang">需要你接手</span>这一步要你亲手填' + esc(reasonLabel) + '</div>');
    if (h.detail) lines.push('<div class="areason">' + esc(h.detail) + '</div>');
    lines.push('<div class="hwhere">' + esc(ev.name + ' ' + (h.action || 'type') + ' · 目标' + reasonLabel + (h.control ? '：' + h.control : '')) + '</div>');
    lines.push('<div class="hhow">只有你能做这一步：值不经过模型、不进日志。请直接在那个窗口里填好，然后点下面的「我弄好了」；' +
      '不想做就点「放弃这一步」，模型会按现状收尾，不会自己重试。' +
      (h.secretName ? '<br>要用本机已存的凭据代填：让模型改调 act type({secret:"' + esc(h.secretName) + '"})（值仍在你自己机器上）。' : '') +
      '</div>');
    if (readonly) {
      lines.push('<div class="abtns"><span class="adone">（历史记录：这张卡在当时的界面里已处理）</span></div>');
    } else {
      lines.push('<div class="abtns"><button class="btn primary" data-dec="done">我弄好了</button>' +
        '<button class="btn" data-dec="abort">放弃这一步</button></div>');
    }
    card.innerHTML = lines.join('');
    card.querySelectorAll('button[data-dec]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var dec = btn.getAttribute('data-dec');
        card.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
        card.querySelector('.abtns').innerHTML = '<span class="adone">' +
          (dec === 'done' ? '好，告诉模型你弄完了…' : '好，让模型按现状收尾…') + '</span>';
        handoverCall(ev.id || (state.pendingHandover && state.pendingHandover.id), dec);
      });
    });
    var hrow = document.createElement('div');
    hrow.className = 'msg slot';
    hrow.innerHTML = '<div class="avatar"></div>';
    hrow.appendChild(card);
    card.__row = hrow;
    appendMessage(hrow);
    scrollBottom();
    return card;
  }

  /** 卡片上的动作 = 一条人话消息（P1/P2，2026-11-25）。
   *  为什么走消息而不是新开一条续跑：人答的话本来就该进历史（会话 jsonl 是唯一真源），
   *  而门的状态会在下一轮开头按「人说了话」自动把问题标成已答（gate.mjs 的 recordUserTurn）。 */
  function sendCardText(text) {
    var input = $('#input');
    if (!input) return;
    input.value = text;
    if (typeof autoGrow === 'function') autoGrow();
    input.focus();
    sendMessage();
  }

  /* 问 / 计划卡回复后收成一行（1.1.40 · 用户 2026-11-26：「这个计划和 ask 的窗口在我回复完以后可以自动折叠么？」）。
   * 什么时候收：
   *   ① 点卡上的「提交 / 全跳过 / 按这个做」—— 按钮里先收，文案写准（答了几个 / 已确认按这个做）；
   *   ② 人直接在输入框回答（不点卡）—— sendMessage 里统一把页面上还开着的问 / 计划卡收掉；
   *   ③ 历史回放（readonly）—— 那些卡本来就处理过，画出来就收着。
   * 收起来只留**顶上**一行「已回答 · 点开看」（计划卡「已确认，按这个做 · 点开看」）；点那一行再展开（再点收起）。
   * 1.1.41：这一行放在卡头上面第一行 —— 点开 = 内容往下长，收起 = 往上收回，和执行步骤 / 排队消息那些折叠同一方向。
   * 问题 / 选项 / 计划步骤一件不删 —— 只是设了 hidden 属性。 */
  function applyAskPlanFold(card, folded) {
    var kids = card.children;
    for (var i = 0; i < kids.length; i += 1) {
      var child = kids[i];
      // 收起时连卡头一起收：只剩那一行，才是「不占屏」；展开时原样回来。
      if (child.classList.contains('foldbar')) continue;
      child.hidden = folded;
    }
    card.classList.toggle('folded', folded);
    var bar = card.querySelector('.foldbar');
    if (bar) {
      bar.textContent = (card.__foldSummary || '已处理') + (folded ? ' · 点开看' : ' · 收起');
      bar.setAttribute('aria-expanded', folded ? 'false' : 'true');
    }
  }

  function foldAskPlanCard(card, summary) {
    if (!card) return false;
    if (card.__folded) return false;
    card.__folded = true;
    if (summary) card.__foldSummary = summary;
    if (!card.querySelector('.foldbar')) {
      var bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'foldbar';
      bar.addEventListener('click', function () {
        applyAskPlanFold(card, !card.classList.contains('folded'));
        scrollBottom();
      });
      // 放在卡头前面（1.1.41）：展开时它当第一行，正文从它下面长出来 —— 和别处的折叠条同一个方向。
      card.insertBefore(bar, card.firstChild);
    }
    applyAskPlanFold(card, true);
    return true;
  }

  /**
   * ② 卡上「填了字 / 点了选项但没交」的答案（B7 · 照 DSH 0.3.0：提问卡被提前关掉，答案要暂存成草稿）。
   * 已提交的卡读不到东西：提交那一下就把按钮全禁了、字段 disabled，且卡自己已经收起来了。
   */
  function askAnswersOnCard(card) {
    var kept = [];
    if (!card) return kept;
    card.querySelectorAll('.aq').forEach(function (row) {
      var option = row.querySelector('.qopt[aria-pressed="true"]');
      var field = row.querySelector('.qi');
      var answer = String((option && option.getAttribute('data-opt')) || (field && field.value) || '').trim();
      if (!answer) return;
      var qt = row.querySelector('.qt');
      var text = String((qt && qt.textContent) || '').replace(/^\d+\.\s*/, '')
        .replace(/\s*不答就点「跳过」\s*$/, '').trim();
      kept.push({ q: text, a: answer });
    });
    return kept;
  }

  /** 把卡上没交的答案贴进输入框（框里已有字就换行接在后面）。返回贴了几条 —— 0 = 卡上什么都没填。 */
  function stashAskAnswers(card) {
    var kept = askAnswersOnCard(card);
    var input = $('#input');
    if (!kept.length || !input) return 0;
    var body = kept.length === 1
      ? kept[0].q + ' → ' + kept[0].a
      : kept.map(function (item, index) { return (index + 1) + '. ' + item.q + ' → ' + item.a; }).join('\n');
    var old = String(input.value || '');
    input.value = old ? old + '\n' + body : body;
    if (typeof autoGrow === 'function') autoGrow();
    state.recall.on = false;
    return kept.length;
  }

  /** 人发了一条消息：页面上还开着的问 / 计划卡都算「已回应」，一起收起来。 */
  function foldAnsweredAskPlan() {
    var cards = $('#messages').querySelectorAll('.approval.ask, .approval.plan');
    for (var i = 0; i < cards.length; i += 1) {
      var card = cards[i];
      if (card.__folded) continue;
      // ② 卡一收，人刚才在卡上填的字就只剩「点开看」那一条路，模型这一轮也拿不到 ——
      //    先把没交的答案贴进输入框（**不自动发**：发一句要花钱，规矩不变），折叠行上写清去哪儿了。
      var kept = card.classList.contains('ask') ? stashAskAnswers(card) : 0;
      foldAskPlanCard(card, kept ? '已回复 · 卡上填的答案放进输入框了' : '已回复');
    }
  }

  /** 选项的形状：对象（带 label）或裸字符串，两种都收（模型写出来的两种都有）。 */
  function optionLabel(option) {
    if (option !== null && typeof option === 'object') return String(option.label ?? option.text ?? '').trim();
    return String(option ?? '').trim();
  }

  /**
   * 问题卡（P1，2026-11-25）：没答就不动手 —— 但**不是审批**，所以卡面写「等你定现场」，
   * 按钮是选项 / 一句自答 + 「提交」，没有「拒绝」。跳过照字面记成「跳过」，不当成同意。
   */
  function askCard(ev, readonly) {
    var questions = Array.isArray(ev.questions) ? ev.questions : [];
    var card = document.createElement('div');
    card.className = 'approval ask' + (readonly ? ' past' : '');
    var lines = [];
    lines.push('<div class="ahead"><span class="abang">等你定</span>开工前有几件事要你定下来</div>');
    if (!questions.length) {
      lines.push('<div class="areason">问题写在它下面那段话里了 —— 直接回一句就行。</div>');
    }
    questions.forEach(function (question, index) {
      var id = String(question.id || ('q' + (index + 1)));
      var options = Array.isArray(question.options) ? question.options.map(optionLabel).filter(Boolean) : [];
      lines.push('<div class="aq" data-qid="' + esc(id) + '">');
      lines.push('<div class="qt">' + (index + 1) + '. ' + esc(question.question || '') +
        (question.optional ? ' <span class="pcase">不答就点「跳过」</span>' : '') + '</div>');
      if (options.length) {
        lines.push('<div class="qo">' + options.map(function (label) {
          return '<button type="button" class="qopt" data-opt="' + esc(label) + '" aria-pressed="false">' + esc(label) + '</button>';
        }).join('') + '</div>');
      }
      lines.push('<input class="qi" type="text" placeholder="' + (options.length ? '或者自己写一句' : '你的答案') + '">');
      lines.push('</div>');
    });
    if (readonly) {
      lines.push('<div class="abtns"><span class="adone">（历史记录：这张卡在当时的界面里已处理）</span></div>');
    } else {
      lines.push('<div class="abtns"><button class="btn primary" data-dec="answer">提交</button>' +
        '<button class="btn" data-dec="skip">全跳过</button></div>');
    }
    card.innerHTML = lines.join('');
    card.querySelectorAll('.qopt').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var pressed = btn.getAttribute('aria-pressed') === 'true';
        btn.closest('.aq').querySelectorAll('.qopt').forEach(function (other) { other.setAttribute('aria-pressed', 'false'); });
        btn.setAttribute('aria-pressed', pressed ? 'false' : 'true');
      });
    });
    if (!readonly) {
      card.querySelectorAll('button[data-dec]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var skipAll = btn.getAttribute('data-dec') === 'skip';
          var picked = [];
          card.querySelectorAll('.aq').forEach(function (row) {
            var option = row.querySelector('.qopt[aria-pressed="true"]');
            var field = row.querySelector('.qi');
            var answer = skipAll ? '' : String((option && option.getAttribute('data-opt')) || (field && field.value) || '').trim();
            picked.push({ question: row.querySelector('.qt').textContent.replace(/^\d+\.\s*/, ''), answer: answer });
            if (field) field.disabled = true;
            row.querySelectorAll('.qopt').forEach(function (other) { other.disabled = true; });
          });
          card.querySelectorAll('button').forEach(function (other) { other.disabled = true; });
          card.querySelector('.abtns').innerHTML = '<span class="adone">已交回去，接着做…</span>';
          foldAskPlanCard(card, '已回答');
          var body = picked.map(function (item, index) {
            return (index + 1) + '. ' + item.question + ' → ' + (item.answer || '跳过');
          }).join('\n');
          sendCardText('我答一下：\n' + body);
        });
      });
    }
    var row = document.createElement('div');
    row.className = 'msg slot';
    row.innerHTML = '<div class="avatar"></div>';
    row.appendChild(card);
    card.__row = row;
    appendMessage(row);
    if (readonly) foldAskPlanCard(card, '历史记录');
    scrollBottom();
    return card;
  }

  /**
   * 计划卡（P2，2026-11-25）：先看再做。卡上三块 —— 目标、验收、步骤（每步带「怎么算完成」）。
   * 「按这个做」= 调 /api/plan-decision 把确认落到会话的门状态文件，再发一条消息开新一轮；
   * 「改一版」= 只把输入框预填一句，人自己说要改哪儿（改完重交一份，旧确认自动作废）。
   */
  function planCard(ev, readonly) {
    var plan = ev.plan || {};
    var acceptance = Array.isArray(plan.acceptance) ? plan.acceptance : [];
    var steps = Array.isArray(plan.steps) ? plan.steps : [];
    var card = document.createElement('div');
    card.className = 'approval plan' + (readonly ? ' past' : '');
    var lines = [];
    lines.push('<div class="ahead"><span class="abang">等你看计划</span>先对一遍，再动手</div>');
    if (plan.goal) lines.push('<div class="pg"><b>目标</b> ' + esc(plan.goal) + '</div>');
    if (acceptance.length) {
      lines.push('<div class="pacc"><b>怎么算做完</b><br>' + acceptance.map(function (item, index) {
        return (index + 1) + '. ' + esc(item);
      }).join('<br>') + '</div>');
    }
    if (steps.length) {
      // 验收和步骤都是编号列表，不给标题就打头会看成「同一串 1.2.」—— 这里补一行「步骤」把两段分开。
      lines.push('<div class="pg"><b>步骤</b></div>');
      lines.push('<ol class="psteps">' + steps.map(function (step) {
        return '<li>' + esc(step.do || '') + (step.verify ? '<br><span class="pcase">怎么验：' + esc(step.verify) + '</span>' : '') + '</li>';
      }).join('') + '</ol>');
    }
    if (Array.isArray(plan.needFromUser) && plan.needFromUser.length) {
      lines.push('<div class="pcase">要你给的：' + plan.needFromUser.map(function (item) { return esc(item); }).join('；') + '</div>');
    }
    if (Array.isArray(plan.risks) && plan.risks.length) {
      lines.push('<div class="pcase">可能出问题：' + plan.risks.map(function (item) { return esc(item); }).join('；') + '</div>');
    }
    if (readonly) {
      lines.push('<div class="abtns"><span class="adone">（历史记录：这张卡在当时的界面里已处理）</span></div>');
    } else {
      lines.push('<div class="abtns"><button class="btn primary" data-dec="go">按这个做</button>' +
        '<button class="btn" data-dec="replan">改一版</button></div>');
    }
    card.innerHTML = lines.join('');
    if (!readonly) {
      card.querySelectorAll('button[data-dec]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var go = btn.getAttribute('data-dec') === 'go';
          card.querySelectorAll('button').forEach(function (other) { other.disabled = true; });
          if (!go) {
            card.querySelector('.abtns').innerHTML = '<span class="adone">在下面说要改哪一条</span>';
            var input = $('#input');
            if (input) { input.value = '计划要改：'; input.focus(); }
            return;
          }
          card.querySelector('.abtns').innerHTML = '<span class="adone">好，按这个做…</span>';
          foldAskPlanCard(card, '已确认，按这个做');
          var sessionId = state.sessionId;
          if (!sessionId) { sendCardText('按这个做，开始干。'); return; }
          api('/api/plan-decision', {
            method: 'POST',
            body: JSON.stringify({ sessionId: sessionId, decision: 'approve' }),
          }).then(function (response) {
            return response.json().catch(function () { return {}; }).then(function (body) {
              if (!response.ok || body.ok !== true) throw new Error((body && body.error) || '确认没落下去');
              // 1.1.29：这一轮还在跑 —— 别再把它塞进排队卡（1.1.28 前就是这样：人点了按钮，消息却
              // 成了「排队中」，还得 Ctrl+Enter 变成插话；而那条插话又拿旧草稿去撞门，最后界面仍写着
              // 「等你审计划」）。确认已经落盘、服务端也塞进了正在跑的那扇门（resumed），它会接着做；
              // 只有它其实已经收尾在计划门上时，才在 end 那一拍补发这条消息开新一轮。
              if (state.running) {
                state.planGo = { sessionId: sessionId, text: '按这个做，开始干。' };
                card.querySelector('.abtns').innerHTML = '<span class="adone">好，按这个做…接着做</span>';
                setStatus('act', '已确认：这一轮接着做');
                return;
              }
              sendCardText('按这个做，开始干。');
            });
          }).catch(function (error) {
            addNote('计划没确认成：' + String(error && error.message ? error.message : error) + ' —— 直接回一句「按这个做」也行。', 'bad');
            card.querySelector('.abtns').innerHTML = '<span class="adone">确认失败，见下面那行</span>';
          });
        });
      });
    }
    var row = document.createElement('div');
    row.className = 'msg slot';
    row.innerHTML = '<div class="avatar"></div>';
    row.appendChild(card);
    card.__row = row;
    appendMessage(row);
    if (readonly) foldAskPlanCard(card, '历史记录');
    scrollBottom();
    return card;
  }

  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    // 1.1.25：这一轮属于哪条会话。人跑着的时候切去看别的会话了，就把这一轮的事件**丢掉**（只留
    // 「结束」那一拍）—— 否则它的字、步骤卡、状态行会画到别人那一页上，人看到的就和会话文件对不上。
    if (ev.type !== 'end' && ev.type !== 'session' && ev.type !== 'result'
      && state.runSession && state.runSession !== state.sessionId) return;
    if (ev.type === 'session') {
      // 这一轮自己的会话 id 到了。人已经切去别的会话了就别把画面拽回来（只记下它属于哪条）。
      if (state.sessionId && state.sessionId !== ev.id) {
        state.runSession = ev.id;
        loadSessions();
        return;
      }
      state.sessionId = ev.id;
      // ①/③ 新会话的 id 到这一刻才有：把先前挂在 '' 名下的召回记录与草稿挪到它名下（B7）。
      adoptPendingKeys(ev.id);
      // 操作权限（2026-12-03）：新会话这一轮是按哪一档跑的，胶囊立刻显示（服务端随首事件带回）。
      if (typeof ev.permission === 'string') state.permission = PERMISSION_IDS.indexOf(ev.permission) >= 0 ? ev.permission : 'full';
      // 服务端已经把空桌面上挑的那一份钉进会话了：意图用完就清，免得下次发消息又带一遍。
      if (ev.permission !== undefined) state.permissionIntent = '';
      renderPermChip();
      if (state.running) state.runSession = ev.id;
      // 新会话的 id 是这一刻才有的：把当前这一档（多半是「思考中」）补记到它名下，
      // 左栏那颗点才不会等到下一个事件才亮（0.85.5）
      markSession(ev.id, status.kind, status.text);
      syncSkillBtn();
      loadSessions();
      return;
    }
    if (ev.type === 'step') {
      state.step = ev.step;
      state.budget = ev.budget;
      // 0.86.0：预算数的是**动作**（点/打字/跑命令），模型轮次不占。所以进度写「动作 n/40」，
      // 不再拿轮次当分子（以前两者混着，显示「第 12/40 步」时可能才做了 3 个动作）。
      var doneActions = Number.isFinite(ev.actions) ? ev.actions : ev.step;
      progress('动作 ' + doneActions + '/' + ev.budget + ' · 准备中…');
      setStatus('think'); // 每一步的「准备中」都在等模型，状态行同样换成「思考中…」（0.85.5）
      $('#miniStep').textContent = '动作 ' + doneActions + '/' + ev.budget;
      setMiniBusy(true);
      return;
    }
    if (ev.type === 'delta') {
      if (ev.reset) streamReset();
      else streamAppend(ev.text);
      return;
    }
    if (ev.type === 'assistant') {
      if (!streamFinalize(ev.content)) addAssistant(ev.content);
      setMiniText(null, ev.content);
      return;
    }
    if (ev.type === 'tool_call') {
      // 0.85.5：开始动手了 —— 状态行换成「执行中 · 第 N 步 · 做什么」，步骤卡自己也会说一遍。
      // 0.93.1：状态行与进度条也说同一句人话（see · 看一眼屏幕），不再甩参数 JSON。
      setStatus('act', '执行中 · 第 ' + (ev.step || state.step || '?') + ' 步 · ' + stepLine(ev.name, ev.args));
      state.lastToolCard = toolCard(ev.name, ev.args, ev.summary);
      // 这一下是哪种工具：tool_result 里没有名字，得先记着 —— 「代码版本」那一条只在这三种之后才刷。
      state.lastToolName = ev.name;
      // 进度树（2026-12-14 · A3）：模型每更新一次树，末尾那一行就地重画（整轮只有这一个节点）。
      // 不带 todos 调（读回整张树）时 items 是 null —— 那种情况别动面板。
      if (ev.name === 'todo') addProgressPanel(progressItems(ev.args));
      progress('第 ' + (ev.step || state.step || '?') + ' 步 · 正在 ' + stepLine(ev.name, ev.args));
      setMiniText(miniActionLine(ev.name, ev.args, ev.summary), null);
      // 小窗的触发点：只有真正会动屏幕/网页的动作才让窗口。find / see / 读页面不用让。
      // 0.53.0：排队 160 ms 再缩 —— 同一步紧跟着弹审批/接手卡时，这里会被取消，不闪。
      if (isScreenAction(ev.name, ev.args)) scheduleMiniEnter();
      return;
    }
    if (ev.type === 'tool_progress') {
      // 1.1.33 · R4：长命令（run_python / shell 跑几分钟）每 15 秒推一次 —— 工具卡上的「执行中…」
      // 换成「已跑 N 秒」，状态行与进度条同步，人不用猜它是不是卡死了（用户 2026-11-26：
      // 「一直在跑python，一直不执行」——那时界面上确实一动不动）。
      var pSecs = Math.max(1, Math.round(Number(ev.elapsedMs || 0) / 1000));
      var pLine = stepLine(ev.name, {});
      setStatus('act', '执行中 · 第 ' + (ev.step || state.step || '?') + ' 步 · ' + pLine + ' · 已跑 ' + pSecs + ' 秒');
      progress('第 ' + (ev.step || state.step || '?') + ' 步 · ' + pLine + '（已跑 ' + pSecs + ' 秒）');
      if (state.lastToolCard) {
        var tstate = state.lastToolCard.querySelector('.tstate');
        if (tstate) { tstate.textContent = '已跑 ' + pSecs + ' 秒'; tstate.className = 'tstate run'; }
      }
      setMiniText('… ' + pLine + ' 已跑 ' + pSecs + ' 秒', null);
      return;
    }
    if (ev.type === 'tool_result') {
      toolDone(state.lastToolCard, ev.ok, ev.text, ev.gate, ev.elevation);
      // 代码版本（2.8.0）：这三类工具才可能动文件；别的一步一拉太浪费（每次要起一个 git 进程）。
      if (ev.ok && (state.lastToolName === 'file' || state.lastToolName === 'shell' || state.lastToolName === 'run_python')) {
        scheduleGitRefresh();
      }
      state.lastToolName = '';
      // 门拦下说「已拦下」，不说「失败」（同一件事在两处说成两种颜色，人只会更糊涂）。
      var stopWord = ev.gate ? '已拦下' : ev.ok ? '完成' : '失败';
      progress('第 ' + (state.step || '?') + ' 步 · ' + stopWord + ' · ' + miniReceipt(ev.text), ev.gate ? 'att' : ev.ok ? '' : 'bad');
      state.lastToolCard = null;
      setMiniText(null, (ev.gate ? '⏸ ' : ev.ok ? '✓ ' : '✗ ') + miniReceipt(ev.text));
      // 0.53.0：**不还原**。任务可能还有下一步，模型也可能要想十几秒 ——
      // 等这一轮真结束（end）或要人介入时才回大窗，否则会一缩一放地闪。
      return;
    }
    if (ev.type === 'approval') {
      // 要人点头：卡片只在大窗里，先把窗口要回来、并抬到前面（这一步不往下走，人得看见）。
      cancelMiniEnter();
      exitMini();
      shellSend({ type: 'ui:focus' });
      // 先画卡（还没有 id），紧接着的 approval_pending 会把 id 补上。
      state.lastToolCard = null;
      state.lastApprovalCard = approvalCard(ev);
      setStatus('att', '需要你确认 · 在上面那张卡片里点「允许」或「拒绝」');
      return;
    }
    if (ev.type === 'approval_pending') {
      state.pendingApproval = { id: ev.id, approval: ev.approval };
      $('#hint').textContent = '等你确认：' + ((ev.approval && ev.approval.label) || '写操作');
      autoExpandForAttention();
      // 卡片已经画好，再抬一次窗口：approval 那一拍可能被卡片的 DOM 构造拖慢。
      shellSend({ type: 'ui:focus' });
      return;
    }
    if (ev.type === 'approval_decision') {
      // 回到这个会话时（读历史）也能看出当时是谁放的：这里只留一行小字。
      addNote(ev.decision === 'allow' ? '你允许了这一步，正在按你的意思执行。' : '你拒绝了这一步，没有执行。', 'ok');
      return;
    }
    if (ev.type === 'ask') {
      // 门拦下了「没答就动手」（P1，2026-11-25）：把人要定的事摆成一张卡，别只让它写在正文里。
      // 不缩窗、不抢焦点 —— 这不是必须立刻处理的拦截，人可以先看完它说的话。
      state.lastToolCard = null;
      askCard(ev);
      setStatus('att', '等你定：' + ((ev.questions && ev.questions.length) ? ev.questions.length + ' 个问题' : '一句话回它'));
      return;
    }
    if (ev.type === 'plan') {
      // 计划卡（P2）：**交上来那一刻**画，正文（目标 / 验收 / 步骤）全在卡上 —— 人不用去翻 plan.md。
      // 被门拦下（submitted:false）时不再画卡：卡在提交那一拍已经画过，这里再画一张没内容的，
      // 人只看到两颗按钮 + 一屏红字（2026-11-25 用户「也没看到计划啊」就是这张空卡）。
      state.lastToolCard = null;
      if (ev.submitted !== false && ev.plan) {
        planCard(ev);
        setStatus('att', '等你看计划：对上点「按这个做」，要改点「改一版」');
      }
      return;
    }
    if (ev.type === 'closeout') {
      // 收口对账（P3）：这一轮真动过手、有计划 —— 让它按验收逐条给证据。
      addNote('收口对账：按验收逐条给证据，没验的要写清楚。');
      return;
    }
    if (ev.type === 'handover') {
      // 要人接手（验证码 / 密码框 / 你亲手做）：同样先把大窗要回来，卡片只在大窗里。
      cancelMiniEnter();
      exitMini();
      shellSend({ type: 'ui:focus' });
      // 和确认卡一样：先画卡（这时还没有服务端 id），紧随其后的 handover_pending 补上。
      state.lastToolCard = null;
      state.lastHandoverCard = handoverCard(ev);
      setStatus('att', '需要你接手 · 在上面那张卡片里点「我弄好了」');
      setMiniText(null, '需要你接手：' + ((ev.handover && ev.handover.reason === 'verification-code') ? '验证码' : '这一步要你亲手做'));
      return;
    }
    if (ev.type === 'handover_pending') {
      state.pendingHandover = { id: ev.id, handover: ev.handover };
      $('#hint').textContent = '需要你接手：' + ((ev.handover && ev.handover.reason === 'verification-code') ? '验证码 / 动态码' : '这一步要你亲手填');
      if (typeof autoExpandForAttention === 'function') autoExpandForAttention();      return;
    }
    if (ev.type === 'handover_decision') {
      addNote(ev.decision === 'done' ? '你接手把这一步做完了，模型接着往下走。' : '你放弃了这个任务，模型按现状收尾。', 'ok');
      return;
    }
    if (ev.type === 'compact') {
      // 上下文压缩（0.96.x）：一行「压缩前 → 后」，摘要折在下面（原文都在会话记录里，能回看）。
      addCompactNote(ev);
      return;
    }
    if (ev.type === 'note') {
      // 看图（0.57.0）：图到底有没有真发出去，得让人当场看见一行字 ——
      // 「模型收了图」和「这模型不收图、已退回纯文字」是两种完全不同的结果，不能都不吭声。
      addNote(ev.text, ev.kind === 'error' ? 'error' : 'ok');
      return;
    }
    if (ev.type === 'answer') {
      if (!streamFinalize(ev.content)) addAssistant(ev.content);
      setMiniText(null, ev.content);
      return;
    }
    if (ev.type === 'error') {
      streamReset();
      addNote('出错了：' + ev.message, 'error');
      setStatus('err', '出错了 · 上面那行红字说了原因');
      finishStepGroups('出错了');
      cancelMiniEnter();
      exitMini();
      return;
    }
    if (ev.type === 'steer') {
      // 插话（0.56.0）：到这一步模型才真读到它 —— 说一句，别让人怀疑自己那句话说没进去。
      addNote('第 ' + ev.step + ' 步：你的插话进去了 —— 它按新的说法接着做。', 'ok');
      setMiniText(null, '已插话：' + ev.text);
      $('#hint').textContent = '它读到你的插话了（第 ' + ev.step + ' 步）';
      return;
    }
    if (ev.type === 'usage') {
      // 0.64.0 费用：一次模型调用记一笔；会话账本就靠这些事件累出来（重开会话由服务端补）。
      addUsageTurn(ev.turn, ev.cost, ev.currency);
      renderUsageChip();
      if (!$('#usagePop').hidden) renderUsagePop();
      return;
    }
    if (ev.type === 'result') {
      // 这一轮是「别人那条会话」的：只记下结局（结束那一拍要写左栏那行的点），别动眼前这一页。
      if (state.runSession && state.runSession !== state.sessionId) { state.runResult = ev; return; }
      // 1.1.29：计划卡上点过「按这个做」，但这轮其实已经收尾在计划门上 —— 这一轮不会接着做，
      // 得在 end 那一拍补发消息开新一轮；没停在计划门上（接着做完了 / 被停止 / 等确认）就作废，
      // 免得白多跑一轮。
      if (state.planGo && ev.waiting !== 'plan') state.planGo = null;
      state.lastToolCalls = ev.toolCalls || 0;
      // 用时汇总（0.97.0）：服务端给这一轮真在跑的毫秒数；给不到就是空串（旧服务端 / 断线兜底）。
      var spent = durationSuffix(ev.elapsedMs);
      // 停止（0.50.2）：这一轮是停的 —— 说清「停了、没撤回」，别用「没做完」那套口径。
      // 0.81.2：按服务端给的 stoppedBy 分清「你按的停止」和「页面连接断了」，
      // 别再一律说「按你的意思停在这里」（用户 2026-11-19 问：我没点停止，怎么就停了）。
      if (ev.stopped) {
        addNote(ev.stoppedBy === 'client'
          ? '已停止：页面连接断了（窗口关了 / 界面重载了），这一轮停在这里，已经做过的操作没有撤回。'
          : '已停止：这一轮按你的意思停在这里，已经做过的操作没有撤回。', 'ok');
        finishStepGroups('已停止', ev.elapsedMs);
        $('#hint').textContent = '已停止' + spent;
        progress('已停止' + spent, '');
        setMiniText(null, '已停止');
        setStatus('stop', '已停止' + spent + ' · 已经做过的操作没有撤回');
        // 1.1.42：停止是人工收工 —— 小窗不管是它自己缩的还是人手动点「小窗」缩的，都回大窗。
        // 旧口径只在 end 那拍展开、且跳过 manual=true（「人自己按的小窗留着，他明确要小」），
        // 结果人按停后停在「已停止」的小窗里：结论看不到、排队与附件也看不到，还得自己再点「展开」。
        // exitMini 自带 cancelMiniEnter()，并把 mini.manual 复位（下面 end 再展开一次是空操作）。
        exitMini();
        return;
      }
      if (ev.pendingHandover) {
        finishStepGroups('等你接手');
        $('#hint').textContent = '等你接手这一步（弄完点卡片上的按钮）';
        progress('等你接手：这一步要你亲手做', 'att');
        setStatus('att', '需要你接手 · 在上面那张卡片里点「我弄好了」');
        return;
      }
      if (ev.pendingApproval) {
        finishStepGroups('等你确认');
        progress('等你确认：写操作被拦下了，看下面的卡片', 'att');
        setStatus('att', '需要你确认 · 在上面那张卡片里点「允许」或「拒绝」');
        return;
      }
      // 计划已交、还没人点「按这个做」：这一轮是**故意收住的**，别写成「没做完」的红字。
      if (ev.waiting === 'plan') {
        finishStepGroups(state.planGo ? '计划已确认' : '等你看计划');
        if (state.planGo) {
          // 人已经点过「按这个做」：确认在盘上，只是这一轮收得比确认早一步 —— 马上开新一轮。
          $('#hint').textContent = '计划已确认，这一轮收在这里，马上接着做';
          progress('计划已确认 · 马上接着做', 'att');
          setStatus('att', '计划已确认：马上接着做');
          setMiniText(null, '计划已确认');
          return;
        }
        $('#hint').textContent = '等你看计划：对上点「按这个做」，要改点「改一版」';
        progress('等你看计划 · 动手前先让你过一眼', 'att');
        setStatus('att', '等你看计划：在上面那张卡片里点「按这个做」或「改一版」');
        setMiniText(null, '等你看计划');
        return;
      }
      // 提问收住（2026-11-26）：和计划收住一样是**主动停** —— 卡已经画好了，等人答完再开下一轮，
      // 别把它写成「没做完」的红字。
      if (ev.waiting === 'ask') {
        finishStepGroups('等你答');
        $('#hint').textContent = '等你答：卡上那几个问题，答完我接着做';
        progress('等你答 · 答完接着做', 'att');
        setStatus('att', '等你答：在上面那张卡片里点「提交」或「全跳过」');
        setMiniText(null, '等你答');
        return;
      }
      finishStepGroups(ev.ok ? '完成' : '没做完', ev.elapsedMs);
      var doneLine = (ev.ok ? '完成' : '没做完') + ' · ' + ev.steps + ' 步 · ' + ev.toolCalls + ' 次动作' + spent;
      $('#hint').textContent = doneLine;
      progress(doneLine, ev.ok ? '' : 'bad');
      setStatus(ev.ok ? 'ok' : 'bad', doneLine);
      return;
    }
    if (ev.type === 'end') {
      // 这一轮是「别人那条会话」的（人跑着的时候切去看别的了）：只把左栏那一条的点和底下一句
      // 收掉 —— 不许 streamReset / finishStepGroups 去改眼前这一页。
      if (state.runSession && state.runSession !== state.sessionId) {
        finishRunAway();
        setRunning(false);
        return;
      }
      streamReset();
      finishStepGroups('完成');
      cancelMiniEnter();
      setRunning(false);
      // 代码版本（2.8.0）：这一轮动过文件就顺手刷一下 —— 人一眼看见「现在几个文件没提交」。
      scheduleGitRefresh();
      // 自动缩的小窗到这儿才回大窗；人自己按的小窗留着（他明确要小，别替他展开）。
      if (!mini.manual) exitMini();
      // 教学模式收尾（0.40.0）：这一遍真动过手，就把「存成技能」的弹层直接摊开 —— 人不用再去找按钮。
      if (state.teach && state.teachArmed && (state.lastToolCalls || 0) > 0) {
        state.teachArmed = false;
        setTimeout(function () {
          if (state.running || !state.sessionId) return;
          openSkillDialog();
          skillNotice('这一遍是你教的：核对下面抄到的步骤，确认「任务名称」就存 —— 以后再提这件事它会先照这个来。', 'ok');
        }, 400);
      }
      return;
    }
  }

  /**
   * 人点了「我弄好了 / 放弃这一步」-> /api/handover（0.29.0 · D）。
   * 续跑和确认卡一样走同一条 SSE：模型收到的回执是「人做完了，别重复那一步」，
   * 而不是再试一次（重试只会在同一个密码框前再撞一次守卫）。
   */
  async function handoverCall(id, decision) {
    if (!id) {
      addNote('这张接手卡已经失效了（服务重启或超过 10 分钟），重新派一次活即可。', 'error');
      return;
    }
    state.pendingHandover = null;
    setRunning(true);
    $('#hint').textContent = decision === 'done' ? '正在告诉模型你弄完了…' : '正在让模型按现状收尾…';
    var response;
    try {
      response = await fetch('/api/handover?t=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-seeact-token': TOKEN },
        body: JSON.stringify({ id: id, decision: decision })
      });
    } catch (e) {
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
      setRunning(false);
      return;
    }
    if (!response.ok) {
      var info = {};
      try { info = await response.json(); } catch (e) {}
      addNote(info.error || ('服务返回 HTTP ' + response.status), 'error');
      setRunning(false);
      return;
    }
    state.runTitle = state.sessionTitle || '';
    state.runSession = state.sessionId || null;
    state.runResult = null;
    try {
      await consumeStream(response);
    } catch (error) {
      addNote('这一轮断线了：' + (error && error.message ? error.message : error)
        + '（这一轮做过的操作没有撤回）', 'error');
    } finally {
      setRunning(false);
    }
  }

  /**
   * 统一发送入口（0.35.0）：主窗输入框和小窗输入行都走这里。
   * @param {HTMLInputElement|HTMLTextAreaElement} [fromInput] 省略 = 主窗 #input
   */
  /* ================= 排队发送（0.80.2；1.1.26 照 DSH 收成条） =================
   *
   * DSH 的口径：它还在跑的时候按发送，消息**排在后面**，这一轮收尾自动发 —— 想让它现在就听，
   * 按 Ctrl+Enter 插话（steerMessage，服务端会把话塞进模型下一步）；Shift+Enter 专管换行。
   * 以前运行中一律当插话：模型正好在长动作里根本没读那句话，人只看见「按了没反应」。
   *
   * 1.1.26（用户截图对照 DSH：「排队的会话可以做成这个样子么？还可以修改、删除和插话」）：
   * 排队的那条**不再当场画成气泡** —— 画了就像已经发出去，撤不掉、也改不动一个字。
   * 现在收在输入卡上方一列窄条里（queueBox），每条三颗钮：
   *   改 = 搬回输入框（文字 + 附件一起回去），改完按 Enter 重新排；
   *   删 = 不发出去（就等于以前那个「撤掉」）；
   *   插话 = 立刻塞给模型，不等这一轮收尾。
   * Ctrl+Enter 有排队时 = 把它们**一口气全插进去**（DSH 提示行写的就是「插话发送全部排队消息」）。
   */
  var Q_ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19.6 8.4a2.1 2.1 0 0 0-3-3L5 17v3Z"/></svg>';
  var Q_ICON_DEL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.2 7V4.6h5.6V7M6.6 7l.9 12.4h9l.9-12.4M10 10.6v5.9M14 10.6v5.9"/></svg>';
  var Q_ICON_NOW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5V5M5.6 11.4 12 5l6.4 6.4"/></svg>';

  function queueHint() {
    return '已排队 ' + state.queue.length + ' 条：这一轮跑完自动发';
  }

  function queueIndex(qid) {
    for (var i = 0; i < state.queue.length; i += 1) {
      if (state.queue[i].id === qid) return i;
    }
    return -1;
  }

  /** 一条排队行（大窗那张卡和小窗那条窄版共用一套 DOM / 一套 data-* 属性 —— 三颗钮走同一处事件委托）。 */
  function queueRowEl(item, i) {
    var files = Array.isArray(item.files) ? item.files : [];
    var raw = String(item.text || '');
    var one = raw.replace(/\s+/g, ' ').trim();
    var row = document.createElement('div');
    row.className = 'q-row';
    row.dataset.qid = item.id;
    row.innerHTML = '<span class="q-idx">' + (i + 1) + '</span>'
      + '<span class="q-text" title="' + esc(raw) + '">' + esc(one || ('（' + files.length + ' 个文件）')) + '</span>'
      + (files.length ? '<span class="q-meta">+' + files.length + ' 个文件</span>' : '')
      + '<button type="button" class="q-act" data-q-edit="' + esc(item.id) + '"'
      + ' title="修改这条：搬回输入框，改完按 Enter 重新发出。" aria-label="改这条">' + Q_ICON_EDIT + '</button>'
      + '<button type="button" class="q-act" data-q-del="' + esc(item.id) + '"'
      + ' title="删除这条（不发出）。" aria-label="删掉这条">' + Q_ICON_DEL + '</button>'
      + '<button type="button" class="q-act" data-q-now="' + esc(item.id) + '"'
      + ' title="插话：立即发给模型，不等本轮结束。" aria-label="立刻插话">' + Q_ICON_NOW + '</button>';
    return row;
  }

  /**
   * 重画排队条（队列一变就调一次；条数为 0 时两处都收起，折叠状态各记各的：
   * 大窗 state.queueOpen、小窗 state.queueOpenMini）。
   * 1.1.42 起画两处：大窗输入卡上方那张卡（#queueBox）+ 小窗里那条窄版（#miniQueue）——
   * 缩窗后 #app 整块藏掉，只画大窗那份等于小窗里看不到排队。
   */
  function renderQueue() {
    var n = state.queue.length;
    var box = $('#queueBox');
    if (box) {
      box.hidden = n === 0;
      box.dataset.open = state.queueOpen ? 'true' : 'false';
      var head = $('#queueHead');
      if (head) head.setAttribute('aria-expanded', state.queueOpen ? 'true' : 'false');
      var count = $('#queueCount');
      if (count) count.textContent = n + ' 条排队消息';
      var rows = $('#queueRows');
      if (rows) {
        rows.textContent = '';
        state.queue.forEach(function (item, i) { rows.appendChild(queueRowEl(item, i)); });
      }
    }
    var mq = $('#miniQueue');
    if (!mq) return;
    mq.hidden = n === 0;
    mq.dataset.open = state.queueOpenMini ? 'true' : 'false';
    var mqHead = $('#miniQueueHead');
    if (mqHead) mqHead.setAttribute('aria-expanded', state.queueOpenMini ? 'true' : 'false');
    var mqCount = $('#miniQueueCount');
    if (mqCount) mqCount.textContent = n + ' 条排队消息';
    var mqRows = $('#miniQueueRows');
    if (mqRows) {
      mqRows.textContent = '';
      state.queue.forEach(function (item, i) { mqRows.appendChild(queueRowEl(item, i)); });
    }
  }

  function updateQueueUi() {
    var n = state.queue.length;
    var badge = $('#sendQueue');
    if (badge) {
      badge.textContent = String(n);
      badge.hidden = n === 0;
    }
    var sendBtn = $('#sendBtn');
    if (sendBtn) sendBtn.classList.toggle('queued', n > 0);
    var miniSend = $('#miniSend');
    if (miniSend) miniSend.classList.toggle('queued', n > 0);
    var tip = $('#queueTip');
    if (tip) tip.hidden = n === 0;
    // 排队卡在的时候输入卡把上圆角让出来（两块贴成一体，见 CSS .has-queue）
    var form = $('#composer');
    if (form) form.classList.toggle('has-queue', n > 0);
    renderQueue();
  }

  /**
   * 往队列里放一条现成的 text / files（排队项的唯一形态）。
   * 输入框那条和 PPT 页选区整批发送共用它；这里只动队列本身，输入框草稿和附件由调用方自己收尾。
   */
  function enqueuePayload(text, files) {
    var said = String(text || '').trim();
    var list = Array.isArray(files) ? files.slice() : [];
    if (!said && !list.length) return null;
    var item = { id: 'q' + (++queueSeq), text: said, files: list };
    state.queue.push(item);
    updateQueueUi();
    return item;
  }

  function enqueueMessage(fromInput) {
    var input = fromInput || $('#input');
    var text = String(input.value || '').trim();
    // 0.83.0：排队也能带附件 —— 附件卡随这条消息一起搬进队列（不发出去就先别留在输入框底下）。
    // 1.1.42：小窗那格也算「会话的输入框」—— 缩窗时大窗贴的附件跟着过来，不能因为在小窗里按了
    // Enter 就把它们留在原地（原来 files 只认 #input，小窗排队的消息永远不带文件）。
    var fromComposer = fromInput === $('#input') || fromInput === $('#miniInput') || !fromInput;
    var files = fromComposer ? (state.attachments || []).slice() : [];
    if (!enqueuePayload(text, files)) return;
    input.value = '';
    if (input === $('#input')) { autoGrow(); hideSlashMenu(); }
    if (files.length) clearAttachments();
    var shown = text || ('（发了 ' + files.length + ' 个文件）');
    setMiniText(null, shown);
    $('#hint').textContent = queueHint();
    if (mini.compact) setMiniText('排队中（第 ' + state.queue.length + ' 条）', shown);
  }

  /** 删：这一条不发出去 */
  function deleteQueueItem(qid) {
    var at = queueIndex(qid);
    if (at < 0) return;
    state.queue.splice(at, 1);
    updateQueueUi();
    $('#hint').textContent = state.queue.length ? queueHint() : '这条删掉了（没发出去）';
  }

  /** 改：搬回输入框（文字 + 附件），队列里那条拿掉 —— 人改完按 Enter 重新排 */
  function editQueueItem(qid) {
    var at = queueIndex(qid);
    if (at < 0) return;
    var item = state.queue.splice(at, 1)[0];
    // 小窗那会儿排队条是收起来的（CSS .compact 藏掉），但人真从小窗点「改」也要落在小窗那格里。
    var target = mini.compact ? $('#miniInput') : $('#input');
    var cur = String(target.value || '');
    var text = String(item.text || '');
    target.value = cur.trim() ? (cur.replace(/\s+$/, '') + '\n' + text) : text;
    if (item.files && item.files.length) {
      state.attachments = (state.attachments || []).concat(item.files);
      renderAttachments();
    }
    autoGrow();
    updateQueueUi();
    target.focus();
    try { target.setSelectionRange(target.value.length, target.value.length); } catch (e) { /* 非输入框就跳过 */ }
    $('#hint').textContent = '这条搬回输入框了：改完按 Enter 再排';
  }

  /** 插话：把这一条立刻塞给模型（从队列里拿掉，走 steerMessage） */
  function steerQueueItem(qid) {
    var at = queueIndex(qid);
    if (at < 0) return;
    var item = state.queue.splice(at, 1)[0];
    updateQueueUi();
    steerMessage(null, item);
  }

  /** Ctrl+Enter（有排队时）：排队的几条一口气全插进去 —— 照 DSH 的「插话发送全部排队消息」 */
  function steerQueueAll() {
    if (!state.queue.length) return;
    var items = state.queue.slice();
    state.queue = [];
    updateQueueUi();
    $('#hint').textContent = '这 ' + items.length + ' 条插进去了：模型下一步就读到';
    (function next(i) {
      if (i >= items.length) return;
      Promise.resolve(steerMessage(null, items[i])).then(function () { next(i + 1); }, function () { next(i + 1); });
    })(0);
  }

  /* 停止 = 全停：排队的那几条也不偷偷接着发（人按停止就是不想它再动手）。 */
  function cancelQueue(reason) {
    if (!state.queue.length) return;
    var n = state.queue.length;
    state.queue = [];
    updateQueueUi();
    addNote((reason || '已停止') + '：排队中的 ' + n + ' 条没发。', 'error');
  }

  function drainQueue() {
    if (!state.queue.length) return;
    if (state.running || state.pendingApproval || state.pendingHandover) return;
    var item = state.queue.shift();
    updateQueueUi();
    sendMessage(null, item);
  }

  async function sendMessage(fromInput, queued) {
    // 排队（0.80.2）：这一轮还在跑 —— 先排着，本轮结束由 drainQueue 发。
    // 插话（0.56.0 起不再和「发送」抢同一颗按钮；1.1.25 按键从 Shift+Enter 改到 Ctrl+Enter，
    // 换行才回到 Shift+Enter 手里）。
    if (state.running && !queued) return enqueueMessage(fromInput);
    var input = fromInput || $('#input');
    var text = String(input.value || '').trim();
    // 附件的「只发文件、不打字」也得能发出去（0.51.0）；两样都没有才是空消息。
    // 1.1.42：小窗那格同权（缩窗时大窗贴的附件跟着走，见 enterMini / renderAttachments）。
    var fromComposer = fromInput === $('#input') || fromInput === $('#miniInput') || !fromInput;
    var files = fromComposer ? (state.attachments || []).slice() : [];
    if (queued) {
      text = String(queued.text || '').trim();
      // 0.83.0：排队时带来的附件跟着这条一起发（以前这里清成空数组，排队那条永远发不出文件）。
      files = Array.isArray(queued.files) ? queued.files.slice() : [];
    }
    if (!text && !files.length) return;
    if (!state.sessionId) {
      try {
        var created = await api('/api/sessions', { method: 'POST', body: '{}' });
        var body = await created.json();
        state.sessionId = body.id;
        state.sessionTitle = '';
      } catch (e) { /* 服务端没有也能继续，会自己建会话 */ }
    }
    // 「存成技能」对话框的默认标题（0.38.0）：拿第一句当草稿，人可以在弹层里改。
    // 1.1.4：另存一份**未截断**的第一句（sessionTask）—— 标题只留 40 字，任务说明要整段才划得准。
    if (!state.sessionTask) state.sessionTask = String(text || (files[0] && files[0].name) || '').trim();
    // 1.1.6：会话里又干了新活，上次归纳的那两格就不再作数，下次开窗重新算
    if (state.skillSummaryCache && state.sessionId) delete state.skillSummaryCache[state.sessionId];
    if (!state.sessionTitle) state.sessionTitle = (text || (files[0] && files[0].name) || '').replace(/\s+/g, ' ').slice(0, 40);
    if (!queued) {
      input.value = '';
      if (input === $('#input')) { autoGrow(); hideSlashMenu(); }
    }
    // ① 记进「↑ 召回」；③ 这条会话的草稿清掉（话已经发出去了，切回来不该又冒出来）。
    rememberSent(text);
    if (!queued && input === $('#input')) clearDraft();
    // 1.1.26：排队的那条入队时不画气泡（收在输入卡上方的排队条里）—— 真发出去这一下才画。
    if ($('#messages').querySelector('.empty')) clearMessages();
    // 1.1.40：人回了一条 —— 页面上还开着的问 / 计划卡收成一行（内容还在，点开看）。
    foldAnsweredAskPlan();
    addUser(text, files);
    // 小窗里先显示「你让它做什么」，模型还没开口时也有上下文。
    var miniText = text || ('（发了 ' + files.length + ' 个文件）');
    setMiniText(null, miniText);
    setRunning(true);
    // 0.85.1：跑着的时候不再往 #hint 里塞那条「正在连模型 + 怎么排队 + 附件怎么带」的长句子
    // （用户圈红：这一串字比输入框还长，该说的占位符里已经有了）。这里就留空，
    // 真要说的状态（等你确认 / 需要你接手 / 已停止 / 完成几处）照旧写进来。
    $('#hint').textContent = '';
    if (mini.compact) setMiniText('正在连模型…', miniText);
    // 教学模式（0.40.0）：「分步教学」开着时，这一轮的系统提示会多一段「一步一停」（见 src\scenes.mjs 的 TEACH_GUIDE）。
    var teach = state.teach === true;
    state.teachArmed = teach;
    var response;
    try {
      response = await fetch('/api/chat?t=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-seeact-token': TOKEN },
        body: JSON.stringify({
          task: text,
          sessionId: state.sessionId,
          teach: teach,
          // 空桌面上人先挑的那一档（2026-12-03）：只在「这条会话还没钉过档」时被服务端采纳，
          // 别的会话一律按自己的那一行走。没挑过就发空串，服务端用设置里的默认档。
          permission: state.permissionIntent || '',
          // 只发已经存好的副本路径（服务端不再复制一遍）
          attachments: files.map(function (file) { return { path: file.path }; }),
        })
      });
    } catch (e) {
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
      setRunning(false);
      return;
    }
    if (!response.ok) {
      var info = {};
      try { info = await response.json(); } catch (e) {}
      addNote(info.error || ('服务返回 HTTP ' + response.status), 'error');
      setRunning(false);
      return;
    }
    // 发成功了才清空：服务端拒收（文件被删、太大）时那几张小卡留着，人还能重发
    if (files.length) clearAttachments();
    // 这一轮归哪条会话：人跑着的时候切去看别的，事件按它过滤（1.1.25）
    state.runTitle = state.sessionTitle || '';
    state.runSession = state.sessionId || null;
    state.runResult = null;
    try {
      await consumeStream(response);
    } catch (error) {
      // 流断了（引擎被关 / 网线断 / 窗口卡死）：**必须**把「工作中」复位。以前没这一步 ——
      // 一断就永远停在「工作中」，会话再也点不开（2026-11-25 用户报的「切不进去，没有反应」）。
      addNote('这一轮断线了：' + (error && error.message ? error.message : error)
        + '（这一轮做过的操作没有撤回；重新发一次就行）', 'error');
    } finally {
      setRunning(false);
    }
  }

  /**
   * 把一条 SSE 响应读完、逐条派发给 handleEvent。
   * 抽出来是因为**两条路都要用同一份**：/api/chat（用户发消息）与 /api/approve（人点了允许/拒绝之后的续跑）。
   */
  async function consumeStream(response) {
    var reader = response.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      var parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (var i = 0; i < parts.length; i += 1) {
        var lines = parts[i].split('\n');
        for (var j = 0; j < lines.length; j += 1) {
          if (lines[j].indexOf('data: ') === 0) {
            try { handleEvent(JSON.parse(lines[j].slice(6))); } catch (e) {}
          }
        }
      }
    }
  }

  /**
   * 人点了「允许 / 拒绝」-> /api/approve。
   * 返回的又是一条 SSE：续跑的那几轮照常渲染在这段对话下面（模型看得见自己上一步干了什么）。
   * 只有这个服务端挂起过的 id 走得通：id 是服务端生成的，模型编不出来。
   */
  async function approveCall(id, decision) {
    if (!id) {
      addNote('这张确认已经失效了（服务重启或超过 10 分钟），重新派一次活即可。', 'error');
      return;
    }
    state.pendingApproval = null;
    setRunning(true);
    $('#hint').textContent = decision === 'allow' ? '正在执行你允许的那一步…' : '正在告诉模型你拒绝了…';
    var response;
    try {
      response = await fetch('/api/approve?t=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-seeact-token': TOKEN },
        body: JSON.stringify({ id: id, decision: decision })
      });
    } catch (e) {
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
      setRunning(false);
      return;
    }
    if (!response.ok) {
      var info = {};
      try { info = await response.json(); } catch (e) {}
      addNote(info.error || ('服务返回 HTTP ' + response.status), 'error');
      setRunning(false);
      return;
    }
    state.runTitle = state.sessionTitle || '';
    state.runSession = state.sessionId || null;
    state.runResult = null;
    try {
      await consumeStream(response);
    } catch (error) {
      addNote('这一轮断线了：' + (error && error.message ? error.message : error)
        + '（这一轮做过的操作没有撤回）', 'error');
    } finally {
      setRunning(false);
    }
  }

  /**
   * 插话（0.56.0）：这一轮还在跑，人补一句。
   *
   * 服务端把话排进这一轮的收件箱（/api/chat 同会话回 queued:true），模型下一步开头就把它当一条
   * user 消息读进去 —— 不用先按「停止」再整段重发，前面做过的步骤也不白做。
   * 界面当场把这句话画成自己的气泡（人看得见自己说了什么），等模型真读到那一步，
   * 服务端会回一条 steer 事件，界面上再补一行「你的话进去了」。
   *
   * 边界（0.83.0 起改了）：**能带附件** —— 附件跟这条插话一起进上下文（服务端把图片当图片块、
   * 其余文件按路径让模型 file read），跟 DSH 一个口径。万一这一轮刚结束（服务端 active 已清），
   * 这一句就当普通消息发出去（回的是 SSE，走 consumeStream），附件同样跟着走。
   */
  async function steerMessage(fromInput, item) {
    var input = fromInput || $('#input');
    // item（1.1.26）：从排队条里那颗「插话」/ Ctrl+Enter 一口气全插 —— 字和附件都挂在这条上，不从输入框读。
    var text = item ? String(item.text || '').trim() : String(input.value || '').trim();
    // 只贴文件不打字也能插（同新一轮那条口径）；两样都没有才什么都不做。
    var files = item
      ? (Array.isArray(item.files) ? item.files.slice() : [])
      : (fromInput === $('#input') || !fromInput ? (state.attachments || []).slice() : []);
    if ((!text && !files.length) || !state.sessionId) return;
    var response;
    try {
      response = await fetch('/api/chat?t=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-seeact-token': TOKEN },
        body: JSON.stringify({
          task: text,
          sessionId: state.sessionId,
          // 只发已经存好的副本路径（服务端不再复制一遍）
          attachments: files.map(function (file) { return { path: file.path }; }),
        })
      });
    } catch (e) {
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
      return;
    }
    if (!response.ok) {
      var info = {};
      try { info = await response.json(); } catch (e) {}
      addNote(info.error || ('服务返回 HTTP ' + response.status), 'error');
      return; // 字留着不改：人还能改一改再发
    }
    if (!item) {
      input.value = '';
      if (input === $('#input')) { autoGrow(); hideSlashMenu(); }
      if (files.length) clearAttachments(); // 发成功了才清（跟 sendMessage 同一条口径）
    }
    if ($('#messages').querySelector('.empty')) clearMessages();
    addUser(text, files);
    setMiniText(null, text || ('（发了 ' + files.length + ' 个文件）'));
    if (String(response.headers.get('content-type') || '').indexOf('event-stream') >= 0) {
      // 正好赶上这一轮收尾：这一句变成新一轮（气泡已经画过了，接着读流）
      setRunning(true);
      state.runTitle = state.sessionTitle || '';
      state.runSession = state.sessionId || null;
      state.runResult = null;
      try {
        await consumeStream(response);
      } catch (error) {
        addNote('这一轮断线了：' + (error && error.message ? error.message : error)
          + '（这一轮做过的操作没有撤回）', 'error');
      } finally {
        setRunning(false);
      }
      return;
    }
    if (mini.compact) setMiniText(null, text || ('（发了 ' + files.length + ' 个文件）'));
  }

  /**
   * 停止（0.50.2）：**先给反馈，再等服务端收尾** —— 别让人对着没反应的按钮再点一次。
   *
   * 服务端做的不是「只 abort 模型那一轮」：它会把正在跑的那一下（点击 / wait / ERP 调用）一起掐掉，
   * 然后把这一轮按「已停止」收尾（会话里留一条 stopped，重开会话也看得见）。
   * 界面这边在 result(stopped) 里写一行「已停止」，end 到了再由 setRunning(false) 复位按钮。
   */
  async function stopTask() {
    var miniStop = $('#miniStop');
    var stopBtn = $('#stopBtn');
    // 停止 = 全停（0.80.2）：先把排队的清掉再叫停 —— 晚一步就有竞态：
    // SSE 的 result 先到会 setRunning(false) 并在 30ms 后 drainQueue，把刚排的那条发出去。
    cancelQueue('已停止');
    // 按钮里是图标，别写文字（会把方块 SVG 抹掉）。按灰 + title 说正在停。
    [stopBtn, miniStop].forEach(function (btn) {
      if (!btn) return;
      btn.disabled = true;
      btn.title = '正在停止…（当前这一步会中断）。';
    });
    $('#hint').textContent = '正在停止…（当前这一步会中断；已完成的操作不会回退）。';
    setMiniText('正在停止…', null);
    try {
      var res = await api('/api/stop', { method: 'POST', body: '{}' });
      var info = {};
      try { info = await res.json(); } catch (e) {}
      if (!info.ok) {
        // 没有在跑的任务：把按钮复位，省得人对着一个按不动的按钮发呆。
        restoreStopButtons();
        // 1.1.25：本地可能还停在「工作中」（流断过一次没复位）—— 服务端说没在跑，就把状态一起复位，
        // 否则会话永远点不开。
        setRunning(false);
        addNote('现在没有在跑的任务。', 'ok');
      }
    } catch (e) {
      restoreStopButtons();
      addNote('连不上本机服务：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function restoreStopButtons() {
    var stopBtn = $('#stopBtn');
    if (stopBtn) {
      stopBtn.disabled = false;
      stopBtn.title = '停止这一轮：当前这一步会中断，已完成的操作不会回退。';
    }
    var miniStop = $('#miniStop');
    if (miniStop) {
      miniStop.disabled = false;
      miniStop.title = '停止这一轮：当前这一步会中断，已完成的操作不会回退。';
    }
  }

  async function loadSessions() {
    try {
      var res = await api('/api/sessions');
      var data = await res.json();
      var all = data.sessions || [];
      var list = $('#sessionList');
      list.replaceChildren();
      var archived = all.filter(function (s) { return s.archived; });
      // 在「已归档」那一页把最后一条取回之后就自动回正常列表：留一页空白等于让人以为会话没了
      if (state.showArchived && !archived.length) state.showArchived = false;
      // 默认只列没归档的；正在看的那个即便归档了也留着（否则一点「归档」当前会话就从眼前消失）。
      var shown = state.showArchived
        ? archived
        : all.filter(function (s) { return !s.archived || s.id === state.sessionId; });
      shown.forEach(function (session) {
        var item = document.createElement('div');
        item.className = 'session' + (session.id === state.sessionId ? ' active' : '') + (session.archived ? ' archived' : '');
        item.title = '点开这条会话（' + (session.messages || 0) + ' 条消息）。';
        item.setAttribute('data-id', session.id);
        // 状态图标（0.85.5）：转圈的环 / 鼠标箭头 / 铃铛 / 勾 / 虚线圈 / 方块 / 叹号三角 —— 见 applySessMark
        var ic = document.createElement('span');
        ic.className = 's-ic';
        item.appendChild(ic);
        var title = document.createElement('span');
        title.className = 's-title';
        title.textContent = session.title || '（未命名）';
        item.appendChild(title);
        var time = document.createElement('span');
        time.className = 's-time';
        item.appendChild(time);
        var act = document.createElement('button');
        act.type = 'button';
        act.className = 's-act';
        act.textContent = session.archived ? '取回' : '归档';
        act.title = session.archived ? '放回会话列表' : '收进「已归档」：内容不动，随时能取回';
        act.addEventListener('click', function (ev) {
          ev.stopPropagation();
          setSessionArchived(session.id, !session.archived);
        });
        item.appendChild(act);
        // ④ 复制会话 ID（B7 · 照 DSH 0.3.0）：报障要对号时，ID 原本只在 data-id 里，人得开文件或开发者工具才拿得到。
        // 放在「归档」后面（syncArchiveBtns 取的是第一颗 .s-act = 归档那颗，顺序别倒）。
        var copyId = document.createElement('button');
        copyId.type = 'button';
        copyId.className = 's-act s-id';
        copyId.textContent = '⧉';
        copyId.title = '复制这条会话的 ID（报障对号用）';
        copyId.setAttribute('aria-label', '复制会话 ID：' + (session.title || '（未命名）'));
        copyId.addEventListener('click', function (ev) {
          ev.stopPropagation();
          copySessionId(session.id);
        });
        item.appendChild(copyId);
        // 删除已归档的会话（1.1.12）：只在归档的行上给第二颗按钮。删除不可逆，所以**两段确认**
        // （第一下只变「确定删」，4 秒没点第二下自己收回）—— 不弹 window.confirm：那会盖住人正看着的会话。
        if (session.archived) {
          var del = document.createElement('button');
          del.type = 'button';
          del.className = 's-act s-del';
          del.textContent = '删除';
          del.title = '彻底删掉这条会话：删了就找不回来（不进回收站）';
          del.addEventListener('click', function (ev) {
            ev.stopPropagation();
            clickDeleteBtn(del, session);
          });
          item.appendChild(del);
        }
        applySessMark(item, session.id); // 点和走秒（列表重建后立刻是现状，不用等下一秒）
        item.addEventListener('click', function () { openSession(session.id); });
        list.appendChild(item);
      });
      var bar = $('#archiveBar');
      bar.replaceChildren();
      // ⑤ 全部归档（B7 · 照 DSH 0.3.0）：列表长了以后一条条点太费手。两段确认；跑着的那条不进清单
      //    （服务端对它本来就回 409，先挑出去，别让人点了才知道不行）。
      if (!state.showArchived) {
        var todos = all.filter(function (s) {
          return !s.archived && !(state.running && (s.id === state.sessionId || s.id === state.runSession));
        });
        var allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.textContent = '全部归档';
        allBtn.disabled = !todos.length;
        allBtn.title = todos.length
          ? '把列表里这 ' + todos.length + ' 条都收进「已归档」：内容不动，随时能取回'
          : '列表里没有可归档的会话';
        allBtn.addEventListener('click', function () { armArchiveAll(allBtn, todos); });
        bar.appendChild(allBtn);
      }
      var toggle = document.createElement('button');
      toggle.type = 'button';
      if (state.showArchived) {
        toggle.textContent = '‹ 返回会话';
      } else {
        toggle.textContent = '已归档 ' + archived.length + ' 条 ›';
        toggle.disabled = !archived.length;
      }
      toggle.addEventListener('click', function () {
        state.showArchived = !state.showArchived;
        loadSessions();
      });
      bar.appendChild(toggle);
      syncArchiveBtns();
      return all;
    } catch (e) {}
  }

  /**
   * 正在跑的那条会话不许归档（0.74.1）：把「当前会话」那一行的「归档」按灰并写清原因。
   * 不禁用 —— 点下去仍会走到 setSessionArchived 的拦截，给一句「等它跑完再归档」；
   * 按灰只是让人别白点一次（「取回」不受影响：那是往回走）。
   */
  function syncArchiveBtns() {
    var list = document.getElementById('sessionList');
    if (!list) return;
    Array.prototype.forEach.call(list.querySelectorAll('.session'), function (item) {
      var act = item.querySelector('.s-act');
      if (!act) return;
      var pullBack = act.textContent === '取回';
      var busy = !!state.running && item.classList.contains('active') && !pullBack;
      act.classList.toggle('busy', busy);
      act.title = pullBack
        ? '放回会话列表'
        : busy
          ? '这一轮还在跑：等它跑完（或按一下「停止」）再归档'
          : '收进「已归档」：内容不动，随时能取回';
      // 删除按钮（1.1.12）：跑着的那条也按灰 —— 服务端同一判据回 409，
      // 与「跑着的不许归档」一条口径（会话文件还在被追加，删掉会被重建成半轮）。
      var del = item.querySelector('.s-del');
      if (del) {
        var delBusy = !!state.running && item.classList.contains('active');
        del.classList.toggle('busy', delBusy);
        if (delBusy) del.title = '这条会话还在跑：等它跑完（或按一下「停止」）再删';
        else if (!del.classList.contains('armed')) del.title = '彻底删掉这条会话：删了就找不回来（不进回收站）';
      }
    });
  }

  /* ⑤「全部归档」的两段确认（B7）：和删除那颗同一手法 —— 第一下只把字换成「确定归档 N 条」并变红，
     4 秒没点第二下就自己收回。不用 window.confirm：它会盖住人正看着的会话。 */
  function armArchiveAll(btn, todos) {
    if (!todos.length) return;
    if (btn.classList.contains('armed')) {
      disarmArchiveAll(btn, todos.length);
      archiveAllSessions(todos);
      return;
    }
    btn.classList.add('armed');
    btn.textContent = '确定归档 ' + todos.length + ' 条？';
    btn.title = '再点一下才真归档；内容不动，随时能取回（4 秒没点就收回）';
    btn.__armTimer = setTimeout(function () { disarmArchiveAll(btn, todos.length); }, 4000);
  }

  function disarmArchiveAll(btn, n) {
    if (btn.__armTimer) { clearTimeout(btn.__armTimer); btn.__armTimer = null; }
    btn.classList.remove('armed');
    btn.textContent = '全部归档';
    btn.title = n
      ? '把列表里这 ' + n + ' 条都收进「已归档」：内容不动，随时能取回'
      : '列表里没有可归档的会话';
  }

  /**
   * 逐条归档（⑤）：一条一条走既有那条路由（服务端一行没改），收尾只重拉一次列表 ——
   * 不再像单条那样每归一条刷一遍，也不逐条弹「已归档」的提示。
   */
  async function archiveAllSessions(todos) {
    var ok = 0;
    var bad = [];
    for (var i = 0; i < todos.length; i += 1) {
      var one = todos[i];
      try {
        var res = await api('/api/sessions/' + encodeURIComponent(one.id) + '/archive', {
          method: 'POST', body: JSON.stringify({ archived: true }),
        });
        var data = {};
        try { data = await res.json(); } catch (e) {}
        if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
        ok += 1;
      } catch (e) {
        bad.push((one.title || one.id) + '（' + ((e && e.message) || e) + '）');
      }
    }
    await loadSessions();
    if (bad.length) addNote('归档了 ' + ok + ' 条，这几条没归成：' + bad.join('；'), 'error');
    else if (ok) $('#hint').textContent = '已归档 ' + ok + ' 条：内容没动，左侧「已归档 N 条」里随时能取回。';
  }

  /**
   * ④ 复制会话 ID（B7）：剪贴板 API 就是宿主自带的（WebView2 ≥ 120），不写老壳子的兜底。
   * 失败也要说一句 —— 并把 ID 一起打出来，人还能自己抄走。
   */
  function copySessionId(id) {
    var text = String(id || '');
    if (!text) return;
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      toast('这个窗口拿不到剪贴板。ID 是：' + text);
      return;
    }
    navigator.clipboard.writeText(text).then(function () {
      toast('已复制会话 ID：' + text);
    }, function (err) {
      toast('没复制上：' + ((err && err.message) || '剪贴板不给用') + '（ID：' + text + '）');
    });
  }

  /**
   * 「新会话」：清掉眼前这条会话的显示与选择，回到空态。
   * 0.74.1 起归档**当前这条**会话也走这里 —— 以前只把它从列表里藏掉，
   * 右边还停在它上面，人看到的就是「点了归档，会话还在当前界面」（用户 2026-11-18 圈着侧栏那条报的）。
   */
  function clearScreen() {
    // 1.1.25：这一刻还在跑的那条会话 —— 清屏之后它的流只往左栏更新（见 handleEvent 的过滤），
    // 所以底下要写一句「它还在跑、怎么回去看」，别让人对着空桌面以为会话丢了（2026-11-25 报障）。
    var runningName = state.running && state.runSession ? state.runTitle : '';
    // 排队的那几条是「给这条会话说的」：换了会话就不该跟着发过去（0.80.2）。
    if (state.queue.length) cancelQueue('换了会话');
    // ③ 走之前把这条没发出去的草稿存在它自己名下（切回来还在）；新会话的框从空白开始（B7）。
    if (state.sessionId) saveDraft(state.sessionId);
    peekHide();   // 浮卡（B1）跟的是「这一轮在干什么」，换会话就没有这一轮了
    state.sessionId = null;
    restoreDraft(null);
    // 操作权限（2026-12-03 改）：空桌面按**设置里那一档「新会话默认」**画，不再硬编码「完全权限」。
    // 以前这里写死 'full'，人把设置改成「仅可查看」再点「＋ 新会话」，看到的还是「完全权限」——
    // 于是判断「新增会话的权限不跟着走」（用户 2026-12-03 报障）。服务端一直是跟着走的（会话第一行就落了
    // 那一档、动作也被拦），错的只是空桌面上这颗胶囊画的档。真值由 loadPermDefault 从 /api/config 取。
    state.permission = cfgPermDefault;
    state.permissionIntent = '';
    renderPermChip();
    closePermMenu();
    state.sessionTitle = '';
    state.sessionTask = '';
    state.titleDraft = '';
    resetUsage();
    clearAttachments();
    clearMessages();
    showEmpty();
    syncSkillBtn();
    loadSessions();
    // 2.0.3：回到空桌面 = 没有会话钉着了，胶囊回到「全局默认」（下一句话的新会话就用它）。
    loadHealth();
    refreshUsageMeta();
    // 代码版本（2.8.0）：空桌面上没有「这条会话动过的目录」，那一条整条收掉。
    refreshGit();
    if (runningName) {
      $('#hint').textContent = '「' + (runningName || '上一条会话')
        + '」还在跑（左边转圈的那一条）：点回去看全过程，要停点「停止」。';
    }
    $('#input').focus();
  }

  async function setSessionArchived(id, archived) {
    // 眼前这条（或背后那条）还在跑：归档会把它从列表里摘掉，而这一轮还在往会话里写 —— 先不让归，说清怎么走。
    if (archived && state.running && (id === state.sessionId || id === state.runSession)) {
      addNote('这一轮还在跑：等它跑完（或按一下「停止」）再归档这条会话。', 'error');
      return;
    }
    try {
      var res = await api('/api/sessions/' + encodeURIComponent(id) + '/archive', {
        method: 'POST',
        body: JSON.stringify({ archived: archived }),
      });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没改成');
      // 归档的就是眼前这条（0.74.1）：只从列表里藏掉不够，右边还停在它上面 —— 归档成功就回「新会话」空态。
      // 内容没动，左侧「已归档 N 条」里随时能取回；行也随之从列表里消失（state.sessionId 已清空）。
      // 归档 → 后台自动沉淀一份技能草稿（2026-11-26）：这边先把话说清，别让人以为归档就没下文了。
      var sinkNote = ' 这一段正在后台沉淀成技能草稿（「设置 → 场景技能 → 会话沉淀」里看，没用上会自动清掉）。';
      if (archived && id === state.sessionId) {
        clearScreen();
        $('#hint').textContent = '会话已归档：内容没动，左侧「已归档」里随时能取回。' + (data.sink ? sinkNote : '');
        return;
      }
      await loadSessions();
      if (archived && data.sink) addNote('已归档。' + sinkNote);
    } catch (e) {
      addNote('归档没改成：' + (e && e.message ? e.message : e), 'error');
    }
  }

  /**
   * 「删除」那颗按钮的两段确认（1.1.12）：第一下只把字换成「确定删」并变红，
   * 4 秒内再点一下才真删；点了别的行、或超时没点第二下，就自己收回。
   * 为什么不用 window.confirm：弹框会盖住人正在看的会话，而这里就在行内、点一下就能撤。
   */
  function clickDeleteBtn(btn, session) {
    if (!btn.classList.contains('armed')) {
      // 别的行已经按过一次的，先收回 —— 同时摆着两个「确定删」容易点错。
      Array.prototype.forEach.call(document.querySelectorAll('#sessionList .s-del.armed'), function (other) {
        if (other !== btn) disarmDeleteBtn(other);
      });
      btn.classList.add('armed');
      btn.textContent = '确定删';
      btn.title = '再点一下才真删；删了就找不回来（4 秒没点就收回）';
      btn.__armTimer = setTimeout(function () { disarmDeleteBtn(btn); }, 4000);
      return;
    }
    disarmDeleteBtn(btn);
    deleteArchivedSession(session.id, session.title);
  }

  function disarmDeleteBtn(btn) {
    if (btn.__armTimer) { clearTimeout(btn.__armTimer); btn.__armTimer = null; }
    btn.classList.remove('armed');
    btn.textContent = '删除';
    btn.title = '彻底删掉这条会话：删了就找不回来（不进回收站）';
  }

  /**
   * 真删一条会话（1.1.12）：与归档分开 —— 归档可逆，删除不可逆（不进回收站）。
   * 删的正好是眼前这条时回「新会话」空态（同归档当前会话的处理，右边不许还停在已删的会话上）。
   */
  async function deleteArchivedSession(id, title) {
    // 这一轮还在跑：会话文件还在被追加，删掉会立刻被重建成半轮 —— 先不让删，说清怎么走。
    if (state.running && (id === state.sessionId || id === state.runSession)) {
      addNote('这条会话还在跑：等它跑完（或按一下「停止」）再删。', 'error');
      return;
    }
    try {
      var res = await api('/api/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
      var data = {};
      try { data = await res.json(); } catch (e) {}
      if (!res.ok || data.ok === false) throw new Error(data.error || '没删掉');
      if (id === state.sessionId) {
        clearScreen(); // 顺手重拉列表；已归档页空了会自己回正常列表
        $('#hint').textContent = '会话已删除，删了就找不回来了。';
        return;
      }
      await loadSessions();
      $('#hint').textContent = '已删掉「' + (title || '这条会话') + '」：删了就找不回来了。';
    } catch (e) {
      addNote('没删掉：' + (e && e.message ? e.message : e), 'error');
      await loadSessions();
    }
  }

  /**
   * 人切去看别的会话了，而这一轮在「背后」收尾（1.1.25）：只动左栏那一条的点 + 底下一句话，
   * 眼前这一页一个字都不许改 —— 否则人会看到「乙会话里冒出甲会话的完成行」（2026-11-25 报的「对不上」）。
   */
  function finishRunAway() {
    var id = state.runSession;
    var res = state.runResult || {};
    var kind = res.stopped ? 'stop' : (res.ok ? 'ok' : 'bad');
    if (id) markSession(id, kind, kind === 'stop' ? '这一轮按了停止' : (kind === 'ok' ? '这一轮做完了' : '这一轮没做完'));
    loadSessions();
    // 1.1.42：停止一律回大窗（含人手动缩的那扇）；正常完成的照旧留着人自己按的小窗。
    if (!mini.manual || res.stopped) exitMini();
    // 2.11.0：底下的 hint 不再写「这一轮结束了（完成）：点左边那一条看全过程」（用户 2026-12-08：
    // 「这个也看不全，感觉也没有重要信息」）—— 左栏那一条自己带着状态点 + 悬停说明，会话里也有一行收尾，
    // 这一句是第三遍重复，而且长到被省略号截掉。唯一要收拾的是「「X」还在跑」：那一轮已经收完了，
    // 别让底下还写着它没停。
    var hintNode = $('#hint');
    if (hintNode && /还在跑/.test(hintNode.textContent)) hintNode.textContent = IDLE_HINT;
    state.runResult = null;
  }

  async function openSession(id) {
    // 1.1.25：跑着的时候**也让人切** —— 以前这里第一行是「跑着就直接 return」，
    // 人点了会话完全没有反应（2026-11-25 报的「切不进去」）。只有一种情况不切：这一轮正等着人
    // 在确认卡 / 接手卡上点一下，而那张卡只画在这一页上 —— 让他先处理掉，并说清楚原因。
    if (id !== state.sessionId && (state.pendingApproval || state.pendingHandover)) {
      addNote('这一轮正等你在这张卡片上点一下：先处理掉（或者按「停止」），再切到别的会话。', 'error');
      return;
    }
    var leavingRun = !!(state.running && state.runSession && state.runSession !== id);
    var runName = state.runTitle;
    // 排队的是给原来那条会话的，换一条不该发过去（0.80.2）。
    if (state.queue.length) cancelQueue('换了会话');
    // 慢请求回来时人可能已经点了另一条会话（1.1.25）：这一次的结果只许贴到它自己那一次上。
    var seq = ++state.openSeq;
    // ③ 换会话不再「一件干净事」（B7 · 照 DSH 0.3.0）：先把这条没发出去的草稿（文字 + 附件）存到它名下，
    //    切回来时还给人；点的是同一条就一样都不动（不然正在打的字会被自己清掉）。
    var leavingId = state.sessionId || '';
    var switching = leavingId !== id;
    if (switching) saveDraft(leavingId);
    state.sessionId = id;
    // 附件跟着会话走（0.51.0 那条口径改成「按会话分开存」，不再是「一律丢掉」）：换一条才清，
    // 切回来由下面的 restoreDraft 把这条自己的还回来。
    state.sessionTask = '';
    if (switching) clearAttachments();
    clearMessages();
    if (switching) restoreDraft(takeDraft(id));
    try {
      var res = await api('/api/sessions/' + encodeURIComponent(id));
      var data = await res.json();
      // 人在这趟请求回来之前又点了另一条：以那一次为准，这一趟**什么都不改**（否则右边是甲的内容、
      // 左边高亮着乙 —— 人看到的就是「会话信息对不上」，2026-11-25 那条报障的另一半）。
      if (seq !== state.openSeq) return;
      state.sessionTitle = data.title || '';
      // 操作权限（2026-12-03）：会话文件里后写覆盖先写的那一行；老会话没有 permission 行 = 完全权限
      // （与服务端 sessionPermissionOf 同口径 —— 两边要是判得不一样，胶囊显示的和真拦的就会打架）。
      state.permission = PERMISSION_IDS.indexOf(data.permission) >= 0 ? data.permission : 'full';
      renderPermChip();
      closePermMenu();
      // 费用（0.64.0）：会话文件里每条 usage 已经由服务端累好 —— 换回来就接着显示。
      state.usage = normalizeUsageTotals(data.usage);
      closeUsagePop();
      renderUsageChip();
      // 0.98.0：历史回放连「它做过哪几步」一起画回来（客户 2026-11-23：「切换会话以后全过程都不显示了，
      // 能加个按钮让它显示么」）。服务端把 tool_call / tool_result 配成 role:'tool'、每轮收尾配成
      // role:'turn'，这里复用跑动时那套「执行步骤」折叠块与收尾行 —— 切回来看到的就是当时那一版：
      // 默认折叠（块头写着 N 步 · 完成），点开是每一步，再点一步才是参数 / 回执 / 截图。
      var lastTurn = null;
      var lastTree = null; // 进度树（A3）：回放里只看最后一张，收尾后贴在末尾（中间态没人要看）
      (data.messages || []).forEach(function (msg) {
        if (msg.role === 'user') {
          // 1.1.4：第一句**原话**留着给「存成技能」归纳（标题只有 40 字，划不准任务说明）
          if (!state.sessionTask && msg.content) state.sessionTask = String(msg.content);
          addUser(msg.content, msg.attachments);
        }
        else if (msg.role === 'approval') approvalCard({ name: msg.name, args: msg.args, approval: msg.approval, text: msg.content }, true);
        else if (msg.role === 'handover') handoverCard({ name: msg.name, handover: msg.handover, text: msg.content }, true);
        else if (msg.role === 'plan') planCard({ plan: msg.plan, text: msg.content }, true);
        else if (msg.role === 'note') addNote(msg.content);
        else if (msg.role === 'tool') {
          var tool = toolCard(msg.name, msg.args, msg.summary);
          toolDone(tool, msg.ok, msg.text, msg.gate, msg.elevation);
          // 进度树（2026-12-14 · A3）：切回来 / 重开窗口后那一行还在（和断点同一条规矩：切走不该丢上下文）。
          if (msg.name === 'todo') lastTree = progressItems(msg.args) || lastTree;
        } else if (msg.role === 'turn') {
          // 这一轮到此收尾：先给「执行步骤」块盖章（带用时），再写「完成 · N 步 · M 次动作 · 用时 X」这一行。
          finishStepGroups(msg.stopped ? '已停止' : (msg.ok ? '完成' : '没做完'), msg.elapsedMs);
          turnLine(msg);
          lastTurn = msg;
        } else addAssistant(msg.content);
      });
      // 老会话没有 summary 行（0.97.0 之前）或这一轮没收尾：把没盖章的块收起来，别永远挂着「进行中…」。
      finishStepGroups('完成');
      // 进度树（A3）：贴在收尾行之后、断点之前 —— 先看「做到哪 / 卡在哪」，再看「上一轮怎么断的」。
      if (lastTree) addProgressPanel(lastTree);
      // 断点（2026-12-14 · A2）：上一轮没干净收尾就把「停在哪儿」贴上 —— 被杀 / 被停 / 报错 / 等人都算，
      // 干净收尾（done）不贴（不然每开一次会话都多一行废话）。
      if (data.resume && data.resume.state !== 'done' && data.resume.ask) addResumeNote(data.resume);
      // 1.0.1：回放完把输入框上面那条带子填回去 ——「完成 · 22 步 · 22 次动作 · 用时 1 分 49 秒」+「展开全部」。
      // 以前它只由跑动时的流事件写，切会话 / 重开窗口之后整条消失（用户 2026-11-24 圈着空位问的那三条）。
      if (lastTurn) {
        progress(turnLineText(lastTurn), lastTurn.ok && !lastTurn.stopped ? '' : 'bad');
      } else {
        progress(null);
      }
      if (!(data.messages || []).length) showEmpty();
    } catch (e) {
      if (seq !== state.openSeq) return;
      addNote('读不到这个会话：' + (e && e.message ? e.message : e), 'error');
    }
    if (seq !== state.openSeq) return;
    syncSkillBtn();
    loadSessions();
    // 2.0.3：切过来就把「这条会话用的模型」显示回来 —— 每条会话可以钉在不同模型上，
    // 顶栏 / 胶囊 / 余额卡都跟着换（以前只在切模型那一刻刷，切会话不刷）。
    loadHealth();
    refreshUsageMeta();
    // 代码版本（2.8.0）：这条会话动过的目录换人了，那一条要重新认仓库（不收起来：人刚才在看）。
    refreshGit();
    // 切走的正好是「还在跑的那一条」：说清它没被停下、去哪儿看 —— 以前这里静默，人以为会话丢了。
    if (leavingRun) {
      $('#hint').textContent = (runName ? '「' + runName + '」' : '上一条会话')
        + '还在跑（左边转圈的那一条）：点回去看全过程，要停点「停止」。';
    }
  }

  /* ---------------------------------------------------------------- 场景技能（0.38.0）
     两处入口共用一份数据面：
       · 右上角「存成技能」→ POST /api/skill/draft（从这条会话抄一份场景包）；
       · 设置 → 场景技能 → GET /api/scenes（清单 / 删掉 / 看存放地址）。
     不自动改写场景的正文：一次纠正可能只是偶发，固化成规矩得人点一次。 */

  function skillNotice(text, kind) {
    var node = $('#skillNotice');
    if (!node) return;
    node.className = 'notice' + (kind ? ' ' + kind : '');
    node.textContent = text || '';
  }

  /* ---------------------------------------------------------------- 教学模式（0.40.0）
     人「教一遍」的最省事做法：他一句句指挥，它一步一停地做，做完这一遍直接摊开「存成技能」。
     开关**只影响下一轮**（按轮注入 TEACH_GUIDE）；关掉就恢复「一次做到底」，别让它一直慢吞吞。 */

  function setTeach(on) {
    state.teach = on === true;
    var btn = $('#teachBtn');
    if (btn) {
      btn.classList.toggle('on', state.teach);
      btn.textContent = state.teach ? '分步教学中' : '分步教学';
    }
    var input = $('#input');
    if (input) {
      input.placeholder = state.teach
        ? '这一步要做什么？比如：先点「新增」—— 我一步一停，做完等你说对'
        : '说一件事让它动手，/ 调技能，文件拖进来或 Ctrl+V 贴';
    }
    if (state.teach) {
      addNote('分步教学：它每做一步就停下等你说「对 / 下一步」，你纠正它当场改。走完这一遍会直接弹出「存成技能」——核一下任务名称点「保存」，下次说它就直接来。');
    } else {
      addNote('已退出分步教学：下一轮照常一次做到底。');
    }
  }

  /* ---------------------------------------------------------------- 从会话第一句里抽「任务名称 / 任务说明」
     2026-11-24 两次返工才定下来的口径（用户：「总结的不对，任务说明也不对吧」「任务ID为什么是1111开始？」）：

     · **名称**＝一句话说「做了什么」：按子句切开，跳过指令语（直接执行 / 不用摸底 / 帮我…）和否定句，
       取第一个**带动作词**的子句，削掉「把 / 将 / 当前 / 先」这类虚词头，≤24 字；
     · **说明**＝同一堆子句里**去掉技术噪音**（接口名 / 字段名 / 命令行 / URL / 凭据）后剩下的那几句拼成一段，≤120 字；
     · **为什么不列「摸版 / 模版」这种词表**：用户原话是「直接执行，**不用摸底**：…」，词表写的是「不用模版」，
       一字之差就漏成了「不用模版」当名字 —— 所以判据改成「有没有动作词 + 是不是否定句」，不靠枚举套话。
     两部分都抽不出来就退回原话（名称截 24、说明截 120），绝不返回空串。
  */
  var ACTION_WORDS = /(导出|导成|录入|录单|录一|新建|创建|建单|生成|查询|查一下|核对|打开|关闭|下载|上传|填写|修改|改成|删除|新增|审核|提交|打印|发送|同步|汇总|统计|整理|复制|移动|更新|导入|结转|对账|开票|结账|凭证|合并|拆分|安装|卸载|备份|恢复|截图|截屏|点击|保存|登录|发货|收款|付款|核销|盘点|调拨|领料|入库|出库|过账|回写|抓取)/;
  var NEG_WORDS = /^(?:不用|不要|不必|无需|不需要|不许|别|莫|勿)/;
  var TECH_WORDS = /(fieldKeys|filter|FormId|STK_|BD_[A-Z]|[A-Z][a-z]+[A-Z][A-Za-z]*\.[A-Z]|\bF[A-Z][a-zA-Z0-9]{2,}\b|\bkd-\d|https?:\/\/|\{\{|--set|SELECT |INSERT )/;

  function trimTo(text, max) {
    var value = String(text || '').trim();
    if (value.length <= max) return value;
    // 超了就在 max 内找个词边界收住（中文按字、英文按空格），别把 Excel 切成 Exc
    var cut = value.slice(0, max);
    var space = cut.lastIndexOf(' ');
    if (space >= Math.floor(max / 2)) cut = cut.slice(0, space);
    return cut.replace(/[\s，,、：:；;。.]+$/, '');
  }

  function tidyClause(piece) {
    var out = String(piece || '').replace(/^[\s，,、：:；;]+/, '').replace(/[\s，,、：:；;]+$/, '');
    for (var i = 0; i < 3; i += 1) {
      var next = out
        .replace(/^(?:直接执行|直接跑|按模版|用模版|不用|不要|不必|无需|不需要|帮我|请你|麻烦|现在|当前|今天|马上|先|然后|接着|另外|还有|顺便|还要)/, '')
        .replace(/^(?:把|将|对|在|用|从|给|为|按|照)+/, '')
        .replace(/(?:吧|呢|吗|啊|一下|谢谢|就行|就好|即可)+$/, '')
        .trim();
      if (next === out) break;
      out = next;
    }
    return out;
  }

  function summarizeTask(text) {
    var raw = String(text || '').replace(/\s+/g, ' ').trim();
    if (!raw) return { title: '', description: '' };
    // 断句：冒号 / 逗号 / 分号 / 句号 / 换行。数字里的逗号（千分位）不算断点。
    var clauses = raw.split(/[：:；;。\n]|，|,(?![0-9])/).map(function (piece) {
      return String(piece || '').trim();
    }).filter(Boolean);

    var title = '';
    var pick = function (requireAction) {
      for (var i = 0; i < clauses.length && !title; i += 1) {
        var clause = clauses[i];
        if (NEG_WORDS.test(clause)) continue;              // 「不用摸底」这种指令语
        if (requireAction && !ACTION_WORDS.test(clause)) continue;  // 「直接执行」没有动作
        var tidy = tidyClause(clause);
        if (tidy.length >= 4) title = trimTo(tidy, 24);
      }
    };
    pick(true);   // 先找带动作词的那一句
    pick(false);  // 退一步：随便哪句实的
    if (!title) title = trimTo(raw, 24);

    // 说明：技术噪音与指令语整条丢掉，剩下的拼一段（信息比名称全，模型判断要不要用这条就看它）
    var keep = [];
    for (var i = 0; i < clauses.length; i += 1) {
      var s = clauses[i];
      if (!s || TECH_WORDS.test(s) || NEG_WORDS.test(s)) continue;
      if (s.length <= 6 && !ACTION_WORDS.test(s)) continue;   // 「直接执行」「可以」这类
      var tidy = tidyClause(s);
      if (!tidy || tidy.length < 2) continue;
      if (keep.indexOf(tidy) >= 0) continue;
      keep.push(tidy);
    }
    var description = keep.length ? trimTo(keep.join('；'), 120) : trimTo(raw, 120);
    if (!description) description = trimTo(raw, 120);
    return { title: title, description: description };
  }

  // 两格的原始提示语（归纳期间临时换成「正在归纳…」，填完要还回去）
  var SKILL_HINTS = { title: '在金蝶里录一张销售订单', desc: '在金蝶云星空里录入销售订单：先问齐日期 / 客户 / 物料 / 数量' };

  /* 这一轮干完就先把两格算好（1.1.6，用户：「不能直接一步到位么？」）。
     只在点开窗那一刻等，就总得看一眼「正在归纳…」；活都干完了不差这一下，收工先让模型写完压进缓存，
     点开时直接就是填好的。失败不管，点开时再补一次。 */
  function prefetchSkillSummary() {
    var sessionId = state.sessionId;
    if (!sessionId || !state.sessionTask) return;
    if (state.skillSummaryCache && state.skillSummaryCache[sessionId]) return;
    api('/api/skill/summary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId })
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (!data || !data.ok || !data.title) return;
      state.skillSummaryCache = state.skillSummaryCache || {};
      state.skillSummaryCache[sessionId] = { title: data.title, description: data.description || data.title };
    }).catch(function () { /* 没模型 / 断网：点开窗时再算一次 */ });
  }

  /* 归纳没回来之前：两格空着、占位写「正在归纳…」、保存先按灰（1.1.6 用户：「不能一步到位么？」）。
     不先填规则那份 —— 一秒后再被模型改掉，人看到的就是「字先变一遍」，那正是要消掉的那一下。 */
  function setSkillPending(pending) {
    var titleEl = $('#skillTitle');
    var descEl = $('#skillDesc');
    var btn = $('#skillSave');
    if (!titleEl || !descEl) return;
    titleEl.placeholder = pending ? '正在归纳…' : SKILL_HINTS.title;
    descEl.placeholder = pending ? '正在归纳…' : SKILL_HINTS.desc;
    if (btn) btn.disabled = Boolean(pending);
  }

  function fillSkillGuess(title, description) {
    $('#skillTitle').value = title || '';
    $('#skillDesc').value = description || '';
    setSkillPending(false);
  }

  function openSkillDialog() {
    if (state.running) { addNote('等这一轮跑完再存（现在存会把半截流程抄进去）。', 'error'); return; }
    if (!state.sessionId) { addNote('先让它在一条会话里把这件事做成，再来点「存成技能」。', 'error'); return; }
    var now = new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes());
    // 任务ID＝「scene-日期-时分」，就是打开这扇窗的那一刻（11:11 打开 → scene-20261124-1111），不是序号
    $('#skillName').value = 'scene-' + stamp;
    skillNotice('');
    skillToSched(false);
    state.skillSchedTask = '';
    $('#skillPage').classList.remove('hidden');
    $('#skillTitle').focus();
    // 两格：这条会话归纳过就直接用（再开、改完再开都是一步到位），没归纳过则等模型那一下
    var cached = state.skillSummaryCache && state.skillSummaryCache[state.sessionId];
    if (cached) {
      fillSkillGuess(cached.title, cached.description);
      return;
    }
    fillSkillGuess('', '');
    setSkillPending(true);
    refineSkillGuess();
  }

  /* 让模型把「任务名称 / 任务说明」写出来（1.1.5）。
     规则（summarizeTask）只当兜底：用户的话换了说法就猜不准，1.1.2~1.1.4 连修三次都是这个原因。
     回来只在**人还没动过这两格**时填（空着＝还没动），超时 6 秒就先上规则那份，别让窗一直停在「正在归纳…」。 */
  function refineSkillGuess() {
    var seq = (state.skillGuessSeq = (state.skillGuessSeq || 0) + 1);
    var sessionId = state.sessionId;
    if (!sessionId) { setSkillPending(false); return; }
    var guess = summarizeTask(state.sessionTask || state.sessionTitle || '');
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      if (seq !== state.skillGuessSeq) return;
      fillSkillGuess(guess.title, guess.description);
    }, 6000);
    api('/api/skill/summary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId })
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (seq !== state.skillGuessSeq) return;            // 窗关了、又开了一次：这份已经过期
      var titleEl = $('#skillTitle');
      var descEl = $('#skillDesc');
      if (!titleEl || !descEl) return;
      if (titleEl.value.trim() || descEl.value.trim()) { setSkillPending(false); return; }  // 人已经开始打了：保留他打的，只把保存放开
      if (!data || !data.ok) { fillSkillGuess(guess.title, guess.description); return; }
      fillSkillGuess(data.title || guess.title, data.description || guess.description);
      state.skillSummaryCache = state.skillSummaryCache || {};
      state.skillSummaryCache[sessionId] = { title: titleEl.value, description: descEl.value };
    }).catch(function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (seq !== state.skillGuessSeq) return;
      fillSkillGuess(guess.title, guess.description);
    });
  }

  function closeSkillDialog() {
    // 归还在路上的模型归纳：窗关了，别让它回来往隐藏的格子里写
    state.skillGuessSeq = (state.skillGuessSeq || 0) + 1;
    $('#skillPage').classList.add('hidden');
    skillNotice('');
    skillToSched(false);
    state.skillSchedTask = '';
  }

  /* 「没得抄」那一路（1.1.8）：会话做成了、但全程走接口 / 脚本（MCP、命令行、脚本）。
     场景技能存的是「怎么点」，这种会话没有可回放的点击 —— 别再说「先把流程做一遍」，
     就地把这颗按钮亮出来，把这条会话的原话存成定时任务。 */
  function skillToSched(show) {
    var btn = $('#skillToSched');
    if (btn) btn.hidden = show !== true;
  }

  async function saveSkillAsSchedule() {
    var btn = $('#skillToSched');
    var task = String(state.skillSchedTask || state.sessionTask || '').trim();
    if (!task) { skillNotice('不知道要把哪句话存成任务：这条会话没有第一句原话', 'bad'); return; }
    var name = $('#skillTitle').value.trim() || task.replace(/\s+/g, ' ').slice(0, 24);
    if (task.length > 600) task = task.slice(0, 600);
    if (btn) btn.disabled = true;
    skillNotice('正在存成定时任务……');
    try {
      var data = await schedPost('/api/schedule/add', {
        mode: 'task', task: task, name: name,
        idleMin: 0, maxFailures: 3, notify: 'toast', daily: '00:00'
      });
      closeSkillDialog();
      addNote('已存成定时任务「' + (data.name || name) + '」：每天 00:00 照这条原话重做（走接口那一路，不依赖界面）。'
        + '频率 / 时间在左边「定时任务」里改；想先看一遍就点「试跑一次」。');
      openSchedPage();
    } catch (e) {
      skillNotice('没加成：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function saveSkill() {
    var btn = $('#skillSave');
    // 2026-11-24：触发词不在这张表上（服务端按任务名称 / 任务说明自动生成），所以也不再往请求里塞
    var payload = {
      sessionId: state.sessionId,
      name: $('#skillName').value.trim(),
      title: $('#skillTitle').value.trim(),
      description: $('#skillDesc').value.trim()
    };
    if (!payload.name) { skillNotice('任务ID 还没填', 'bad'); return; }
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(payload.name)) {
      skillNotice('任务ID 只能用小写字母 / 数字 / 点 / 下划线，且以字母开头', 'bad');
      return;
    }
    btn.disabled = true;
    skillToSched(false);
    skillNotice('正在抄这条会话……');
    try {
      var res = await api('/api/skill/draft', { method: 'POST', body: JSON.stringify(payload) });
      var data = await res.json();
      if (data && data.code === 'no-gui-steps') {
        // 1.1.8：这条会话做成了，但全程走接口 / 脚本 —— 没有点击可抄，不是没做成。
        // 把原话留下，就地换成「存成定时任务」这条路（用户 2026-11-24 的截图就是这句话说歪了）。
        // 提示整句由服务端给（用户定稿的「无法保存成「场景技能」：…」），界面不再自己加「没存上：」前缀。
        state.skillSchedTask = String(data.task || '').trim() || state.sessionTask || '';
        skillNotice(data.error || '无法保存成「场景技能」：这条会话没有可回放的桌面步骤，可以按需求保存为「定时任务」。', 'bad');
        skillToSched(true);
        return;
      }
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      closeSkillDialog();
      var trigger = (data.triggers || [])[0] || data.title || data.name;
      addNote('已存成场景技能「' + (data.title || data.name) + '」：' + data.steps + ' 步 · '
        + (data.channel === 'browser' ? '网页通道' : '桌面通道')
        + '。以后说「' + trigger + '」我会先照它问齐再动手。');
    } catch (e) {
      skillNotice('没存上：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------------------------------------------------------- 录屏教学（0.42.0 · A）
     跟「分步教学」正好相反：那边你说、它动手；这边你自己动手、它在旁边看。
     服务端只做只读采样（光标 / 鼠标两态 / 前台窗口 / 焦点控件），一拍 350 ms；
     录完推成步骤（src\teach.mjs），界面负责让人删掉抄错的那几步。
     **录出来的一律是草稿**：采样看不见悬停、快捷键、拖拽，值也是当时那一串字面量 —— 不自动存。 */

  var REC_TICK_MS = 900;

  function recNotice(text, kind) {
    var node = $('#recNotice');
    if (!node) return;
    node.className = 'notice' + (kind ? ' ' + kind : '');
    node.textContent = text || '';
  }

  function recBar(text) {
    var bar = $('#recBar');
    if (!bar) return;
    bar.hidden = !text;
    var span = $('#recText');
    if (span) span.textContent = text || '';
  }

  function recButton(on, seconds) {
    var btn = $('#recBtn');
    if (!btn) return;
    btn.classList.toggle('rec', on === true);
    btn.textContent = on ? '● 录制中 ' + (seconds || 0) + 's' : '录屏教学';
    btn.title = on
      ? '正在记录（只读，不点不动）。再点一下停止并查看记录。'
      : '录屏教学：你照平常操作，它只在旁边记录（只读，不点鼠标、不切换窗口）。再点一下停止。';
  }

  function recLabel(step) {
    var names = { activate: '切到窗口', wait: '等', click: '点', right_click: '右键', double_click: '双击', type: '打字', key: '按键', launch: '开', scroll: '滚' };
    return names[step.action] || step.action;
  }

  function renderRecSteps() {
    var box = $('#recSteps');
    if (!box) return;
    var steps = state.record.steps || [];
    if (!steps.length) {
      box.innerHTML = '<div class="none">这几秒里没看到能抄的动作。操作时把要做的窗口放在前面、一步一步来；太难就改用「分步教学」—— 你指挥它动手，它知道自己在做什么。</div>';
      return;
    }
    box.innerHTML = steps.map(function (step, i) {
      var who = step.target && step.target.name ? step.target.name
        : (step.args && step.args.windowTitle) ? step.args.windowTitle
          : (step.manual ? '（人来做）' : '（这一步没抄到落在哪个控件上）');
      var val = step.action === 'type' && step.args && step.args.text ? step.args.text : '';
      var tag = step.manual ? '<span class="tag">要人做</span>' : '';
      return '<div class="rec-step' + (step.dropped ? ' dropped' : '') + '">'
        + '<span class="n">' + (i + 1) + '</span>'
        + '<span class="act">' + esc(recLabel(step)) + '</span>'
        + '<span class="who">' + esc(who) + '</span>'
        + '<span class="val">' + (val ? '「' + esc(val) + '」' : '') + '</span>'
        + tag
        + '<button class="erp-mini" data-act="drop" data-i="' + i + '">' + (step.dropped ? '恢复' : '删掉') + '</button>'
        + '</div>';
    }).join('');
    box.onclick = function (event) {
      var btn = event.target.closest ? event.target.closest('button[data-act="drop"]') : null;
      if (!btn) return;
      var i = Number(btn.getAttribute('data-i'));
      var step = state.record.steps[i];
      if (!step) return;
      step.dropped = !step.dropped;
      renderRecSteps();
      var kept = (state.record.steps || []).filter(function (s) { return !s.dropped; }).length;
      recNotice('留下 ' + kept + ' 步（删掉的不进场景，也不会回放）。');
    };
  }

  function openRecDialog() {
    var rec = state.record;
    var now = new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes());
    $('#recName').value = 'scene-' + stamp;
    $('#recTitle').value = '';
    $('#recDesc').value = '';
    $('#recVer').textContent = (rec.windows && rec.windows[0]) ? rec.windows[0] : '旁边看，不动手';
    renderRecSteps();
    recNotice(rec.summary ? rec.summary + '（核对完再存）' : '');
    var notes = $('#recNotes');
    if (notes) {
      notes.textContent = (rec.notes || []).length ? '录制时没抄到的：\n' + (rec.notes || []).map(function (n) { return '· ' + n; }).join('\n') : '';
    }
    $('#recPage').classList.remove('hidden');
    if (!(rec.steps || []).length) $('#recName').focus();
  }

  function closeRecDialog() {
    $('#recPage').classList.add('hidden');
    recNotice('');
  }

  async function startRecord() {
    try {
      // 不写死秒数（0.49.0）：服务端按设置 → 运行参数「录屏教学时长」录（默认 300 s，5 分钟）
      var res = await api('/api/teach/record/start', { method: 'POST', body: '{}' });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      state.record.on = true;
      state.record.steps = [];
      state.record.notes = [];
      state.record.windows = [];
      state.record.summary = '';
      recButton(true, 0);
      // 1.1.36：设置里把「录屏教学时长」填 0 = 不限时，录到人点「停下」为止
      recBar('正在旁边看：你照平常那样操作，做完点「停下」（'
        + (Number(data.totalMs) > 0 ? '最多等到 ' + Math.round(data.totalMs / 1000) + ' s' : '不限时长') + '）');
      addNote('开始录：你照平常那样自己操作（点、填、换窗口），它只读屏幕状态、不点不抢前台。做完点「停下」，再核对抄到的步骤。', '', 'record');
      pollRecord();
    } catch (e) {
      recButton(false);
      recBar('');
      // 网络层抛的英文（Failed to fetch）不给人看，翻成人话
      var why = e && e.message ? String(e.message) : String(e || '');
      if (/failed to fetch|networkerror|load failed/i.test(why)) why = '连不上本机服务 —— 重启 AI见行再试';
      addNote('没能开始录：' + why, 'error', 'record');
    }
  }

  function pollRecord() {
    if (state.record.timer) clearTimeout(state.record.timer);
    state.record.timer = setTimeout(async function () {
      state.record.timer = null;
      if (!state.record.on) return;
      try {
        var res = await api('/api/teach/record');
        var data = await res.json();
        if (data.status === 'recording') {
          // 1.1.36：totalMs 0（或不是正数）= 不限时，别算出「−Ns 就快到头了」
          var unlimited = !(Number(data.totalMs) > 0);
          var left = unlimited ? 0 : Math.max(0, Math.round((data.totalMs - data.elapsedMs) / 1000));
          recButton(true, Math.round(data.elapsedMs / 1000));
          recBar('正在旁边看 ' + Math.round(data.elapsedMs / 1000) + 's'
            + (unlimited ? '／不限时' : '／' + Math.round(data.totalMs / 1000) + 's')
            + (data.hint ? ' · ' + data.hint : '')
            + (!unlimited && left <= 10 ? ' · 快到头了，点「停下」或接着录' : ''));
          pollRecord();
          return;
        }
        if (data.status === 'error') {
          state.record.on = false;
          recButton(false);
          recBar('');
          addNote('录制出错了：' + (data.error || '未知原因'), 'error', 'record');
          return;
        }
        // done：攒进草稿并摊开给人核
        state.record.on = false;
        state.record.steps = (data.steps || []).map(function (s) { return { ...s, dropped: false }; });
        state.record.notes = data.notes || [];
        state.record.windows = data.windows || [];
        state.record.summary = data.summary || '';
        recButton(false);
        recBar('');
        openRecDialog();
      } catch (e) {
        pollRecord();
      }
    }, REC_TICK_MS);
  }

  async function stopRecord() {
    if (!state.record.on) return;
    state.record.on = false;
    if (state.record.timer) { clearTimeout(state.record.timer); state.record.timer = null; }
    recBar('收尾，正在把这遍推成步骤……');
    try {
      var res = await api('/api/teach/record/stop', { method: 'POST', body: '{}' });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      state.record.steps = (data.steps || []).map(function (s) { return { ...s, dropped: false }; });
      state.record.notes = data.notes || [];
      state.record.windows = data.windows || [];
      state.record.summary = data.summary || '';
      recButton(false);
      recBar('');
      if (!state.record.steps.length) {
        addNote('这一遍没抄到可回放的动作（没看到点击 / 打字 / 换窗口）。可以再录一次，或者改用「分步教学」：你指挥，它动手。', 'error', 'record');
        return;
      }
      openRecDialog();
    } catch (e) {
      recButton(false);
      recBar('');
      addNote('收尾失败：' + (e && e.message ? e.message : e), 'error', 'record');
    }
  }

  async function saveRecord() {
    var btn = $('#recSave');
    var kept = (state.record.steps || []).filter(function (s) { return !s.dropped; });
    var payload = {
      name: $('#recName').value.trim(),
      title: $('#recTitle').value.trim(),
      description: $('#recDesc').value.trim(),
      steps: kept,
      notes: state.record.notes || [],
      windows: state.record.windows || []
    };
    if (!kept.length) { recNotice('一步都没留，存了也是空壳', 'bad'); return; }
    if (!payload.name) { recNotice('任务ID 还没填', 'bad'); return; }
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(payload.name)) {
      recNotice('任务ID 只能用小写字母 / 数字 / 点 / 下划线，且以字母开头', 'bad');
      return;
    }
    btn.disabled = true;
    recNotice('正在存……');
    try {
      var res = await api('/api/teach/save', { method: 'POST', body: JSON.stringify(payload) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      closeRecDialog();
      var trigger = (data.triggers || [])[0] || data.title || data.name;
      addNote('已存成场景技能「' + (data.title || data.name) + '」：' + data.steps + ' 步（你亲手做的那一遍）。'
        + '以后说「' + trigger + '」我会先照它问齐再动手。');
    } catch (e) {
      recNotice('没存上：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  /* 知识包（0.43.0；0.72.0 改成列表 + 检索 + 翻页 + 点开看明细）：
     客户 2026-11-18：「知识包也要做成列表，分页，可检索，简要显示可展开。」
     以前一个包一张卡片，收件箱堆到十几个 zip 就翻不到底。现在一行一个包（包名 · 版本 · 场景数 · 大小 · 状态），
     点行展开明细（标题 / 说明 / 最低版本 / 这台机器已装哪一版 / 出处 / zip 文件名与时间 / 装不了的原因全文）。
     检索认包名、版本、标题、说明、zip 文件名、出处 —— 都是人记得住的东西。
     GET /api/kb 一趟带回两份：packages = 收件箱 zip（先校验，装不了就说为什么），installed = 已装场景。 */
  var cfgKbPackages = [];
  var cfgKbQuery = '';
  var cfgKbPage = 0;
  var cfgKbSize = 10;
  /* 收件箱怎么排：默认「最新在前」（按 zip 的修改时间倒序）—— 刚上传 / 刚放进收件箱的那一份排最上面，
     不然按文件名排会把「旧包-2026.11.1.zip」排在「新包-2026.11.17.zip」前面（2026-11-18 客户要的）。*/
  var cfgKbSort = 'time';
  var cfgOpenKb = '';       // 展开的是哪个 zip（按文件名；同一个 zip 只有一份）

  function kbBytes(bytes) {
    var n = Number(bytes) || 0;
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (Math.round((n / 1048576) * 10) / 10) + ' MB';
  }

  /** 版本号按数字段比：「2026.11.2」<「2026.11.17」（字典序会反过来，所以别用字符串比）。*/
  function kbCompareVersion(a, b) {
    var pick = function (text) {
      var m = String(text || '').match(/\d+/g) || [];
      return m.map(Number);
    };
    var left = pick(a);
    var right = pick(b);
    var len = Math.max(left.length, right.length);
    for (var i = 0; i < len; i += 1) {
      var x = left[i] || 0;
      var y = right[i] || 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  /** 这一行怎么标：装不了 / 没装过 / 已装同版本 / 能更新 / 比已装旧。*/
  function kbState(pkg) {
    if (!pkg.ok) return { tag: '装不了', cls: 'write', hint: '这个 zip 打不开或缺 manifest.json，装不进去（点开看原因）' };
    var have = String(pkg.installedVersion || '');
    if (!have) return { tag: '没装过', cls: '', hint: '导入后这些场景就进下面的「已有场景技能」' };
    var cmp = kbCompareVersion(pkg.version, have);
    if (cmp === 0) return { tag: '已装同版本', cls: 'off', hint: '这一版已经装过了，再导一次不会变（文件没改就不动）' };
    if (cmp > 0) return { tag: '能更新', cls: '', hint: '比已装的 ' + have + ' 新，导入即替换旧版场景' };
    return { tag: '比已装旧', cls: 'off', hint: '这台机器上已装的是 ' + have + '，导进去等于回退' };
  }

  /** 收起时那一行的小字：版本 · 场景数 · 大小（坏包只写 zip 与大小）。*/
  function kbSub(pkg) {
    var bits = [];
    if (pkg.ok) {
      if (pkg.version) bits.push(pkg.version);
      bits.push(pkg.scenes + ' 个场景');
    } else {
      bits.push('zip');
    }
    var size = kbBytes(pkg.size);
    if (size) bits.push(size);
    return bits.join(' · ');
  }

  function kbDetailHtml(pkg) {
    var rows = [];
    if (pkg.ok) {
      rows.push(['标题', pkg.title || '（包没写标题）', '']);
      rows.push(['说明', pkg.description || '（包没写说明）', '']);
      if (pkg.minSeeAct) rows.push(['最低版本', 'AI见行 ' + pkg.minSeeAct + ' 及以上', '']);
      rows.push(['已装', pkg.installedVersion ? ('已装 ' + pkg.installedVersion) : '这台机器上没装过这个包', '']);
      var source = pkg.source || [];
      if (source.length) rows.push(['出处', source.slice(0, 3).join(' / '), '']);
      if (pkg.warning) rows.push(['提醒', pkg.warning, '']);
    } else {
      rows.push(['装不了', String(pkg.error || '未知原因'), '']);
    }
    rows.push(['zip 文件', pkg.name + (kbBytes(pkg.size) ? ' · ' + kbBytes(pkg.size) : '') + (pkg.mtime ? ' · ' + sceneTime(pkg.mtime) : ''), 'mono']);
    return rows.map(function (row) {
      return '<div class="scene-kv wide"><span class="k">' + row[0] + '</span>'
        + '<span class="v ' + row[2] + '">' + esc(row[1]) + '</span></div>';
    }).join('');
  }

  function kbItemHtml(pkg) {
    var open = cfgOpenKb === pkg.name;
    var state = kbState(pkg);
    var name = pkg.ok && pkg.pkg ? pkg.pkg : pkg.name;
    var one = pkg.ok ? (pkg.title || '') : ('装不了：' + String(pkg.error || '未知原因').split('\n')[0]);
    return '<div class="scene-item' + (open ? ' open' : '') + '" data-file="' + esc(pkg.name) + '">'
      + '<div class="scene-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '" title="点开看明细">'
      + '<span class="scene-caret">' + (open ? '▾' : '▸') + '</span>'
      + '<div class="scene-main">'
      + '<div class="scene-title"><span class="scene-name">' + esc(name) + '</span>'
      + '<span class="scene-sub">' + esc(kbSub(pkg)) + '</span>'
      + '<span class="erp-tag ' + state.cls + '" title="' + esc(state.hint) + '">' + esc(state.tag) + '</span>'
      + '</div>'
      + '<div class="scene-one">' + esc(one) + '</div>'
      + '</div>'
      + '<div class="scene-acts">'
      + (pkg.ok ? '<button class="erp-mini" data-act="import" data-file="' + esc(pkg.name) + '" title="' + esc(state.hint) + '">导入</button>' : '')
      + '</div>'
      + '</div>'
      + '<div class="scene-detail"' + (open ? '' : ' hidden') + '>' + kbDetailHtml(pkg) + '</div>'
      + '</div>';
  }

  /** 按 cfgOpenKb 把各行摆成展开 / 收起（只改类与 hidden，不重画整张清单）。*/
  function paintKbOpen(box) {
    var items = box.querySelectorAll('.scene-item');
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var open = cfgOpenKb !== '' && item.getAttribute('data-file') === cfgOpenKb;
      if (open) item.classList.add('open'); else item.classList.remove('open');
      var head = item.querySelector('.scene-head');
      var detail = item.querySelector('.scene-detail');
      var caret = item.querySelector('.scene-caret');
      if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (caret) caret.textContent = open ? '▾' : '▸';
      if (detail) detail.hidden = !open;
    }
  }

  /** 一条包能不能被这句检索命中：包名 / zip 文件名 / 版本 / 标题 / 说明 / 出处 / 已装版本 / 装不了的原因。*/
  function kbHits(pkg, q) {
    if (!q) return true;
    var hay = [pkg.pkg, pkg.name, pkg.version, pkg.title, pkg.description, pkg.installedVersion,
      pkg.error, (pkg.source || []).join(' ')].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  /** 排序：默认按 zip 的修改时间倒序（最新的在最前），另一个是文件名。
      时间读不出来的（坏包）当 0，掉到最后，别让它在最上面冒充最新的；时间一样时按文件名，翻页才稳定。*/
  function kbSorted(rows) {
    var list = rows.slice();
    if (cfgKbSort === 'name') {
      list.sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
      return list;
    }
    list.sort(function (a, b) {
      var ta = Date.parse(a.mtime || '') || 0;
      var tb = Date.parse(b.mtime || '') || 0;
      if (ta !== tb) return tb - ta;
      return String(a.name).localeCompare(String(b.name));
    });
    return list;
  }

  /** 当前检索 + 排序 + 分页的结果（页号越界自己夹回来，导完一包不会停在空页）。*/
  function kbSlice() {
    var q = cfgKbQuery.trim().toLowerCase();
    var rows = kbSorted(q ? cfgKbPackages.filter(function (pkg) { return kbHits(pkg, q); }) : cfgKbPackages);
    var size = cfgKbSize > 0 ? cfgKbSize : 10;
    var pages = Math.max(1, Math.ceil(rows.length / size));
    if (cfgKbPage > pages - 1) cfgKbPage = pages - 1;
    if (cfgKbPage < 0) cfgKbPage = 0;
    var from = cfgKbPage * size;
    return {
      rows: rows.slice(from, from + size), total: rows.length, all: cfgKbPackages.length,
      from: from, pages: pages, page: cfgKbPage, q: q,
    };
  }

  /** 把这一页画出来：检索 / 翻页 / 改每页几条 / 导入完都走这里（只重画清单，不重读盘）。
      点行展开、点「导入」都在这一个委托里 —— 两个 onclick 抢同一个盒子，后绑的会把先绑的顶掉。*/
  function renderKbList() {
    var box = $('#cfgKbInbox');
    if (!box) return;
    var bar = $('#cfgKbBar');
    var pager = $('#cfgKbPager');
    var count = $('#cfgKbCount');
    var pageText = $('#cfgKbPageText');
    if (!cfgKbPackages.length) {
      box.innerHTML = '<div class="scene-empty">收件箱里没有知识包。点上面的「上传知识包」选一个，或把 zip 拖到按钮上。</div>';
      if (bar) bar.hidden = true;
      return;
    }
    if (bar) bar.hidden = false;
    var part = kbSlice();
    if (count) count.textContent = part.q ? ('搜到 ' + part.total + ' / 共 ' + part.all) : ('共 ' + part.all + ' 个');
    var sortBtn = $('#cfgKbSort');
    if (sortBtn) {
      var byTime = cfgKbSort !== 'name';
      sortBtn.textContent = byTime ? '最新在前' : '按文件名';
      sortBtn.title = byTime
        ? '当前按导入时间排序，最新在前；点一下改为按文件名排序。'
        : '当前按文件名排序；点一下改回按时间排序（最新在前）。';
    }
    box.innerHTML = part.total
      ? part.rows.map(kbItemHtml).join('')
      : '<div class="scene-empty">没有匹配的知识包：把检索词删掉，或者换一个 —— 包名、版本、说明、zip 文件名都认。</div>';
    if (pager) {
      pager.hidden = !part.total;
      var prev = pager.querySelector('button[data-page="-1"]');
      var next = pager.querySelector('button[data-page="1"]');
      if (prev) prev.disabled = part.page <= 0;
      if (next) next.disabled = part.page >= part.pages - 1;
    }
    if (pageText) {
      pageText.textContent = part.total
        ? ('第 ' + (part.page + 1) + ' / ' + part.pages + ' 页 · 第 ' + (part.from + 1) + '–' + (part.from + part.rows.length) + ' 个')
        : '';
    }
    box.onclick = function (event) {
      var target = event.target;
      var btn = target.closest ? target.closest('button[data-act="import"]') : null;
      if (btn) {
        var file = btn.getAttribute('data-file');
        for (var i = 0; i < cfgKbPackages.length; i += 1) {
          if (cfgKbPackages[i].name === file) { importKbPackage(btn, cfgKbPackages[i]); break; }
        }
        return;
      }
      var head = target.closest ? target.closest('.scene-head') : null;
      if (!head) return;
      var item = head.parentNode;
      cfgOpenKb = item.classList.contains('open') ? '' : item.getAttribute('data-file');
      paintKbOpen(box);
    };
    box.onkeydown = function (event) {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
      var head = event.target.closest ? event.target.closest('.scene-head') : null;
      if (!head) return;
      event.preventDefault();
      head.click();
    };
  }

  /** 服务端交回收件箱之后：存起来、回第 1 页、收起上一次展开的那一行。*/
  function renderKbInbox(box, packages) {
    cfgKbPackages = packages || [];
    cfgKbPage = 0;
    cfgOpenKb = '';
    renderKbList();
  }

  /* 场景清单（0.38.0；0.49.0 改成「紧凑列表 + 点开看明细」）：
     客户 2026-11-16 截图：「在这边展示明细是不是太多了，做成列表？点进去看明细？」
     以前一行把说明 / 触发词 / 出处全摊开，两个场景就占满一屏。
     现在一行只留「名字 + 一句话（截断）+ 状态 + 停用/删除」，明细收在行下面；
     一次只展开一行（清单本来就图短）；停用的排成灰字 + 胶囊「已停用」。
     一个知识包就带十几个场景，一屏摊不下 —— 上面一条工具条（搜场景 / 共几个 / 翻页 / 每页几条），
     清单自己限高滚动；检索认名字 / 目录 / 说明 / 触发词 / 包名（都是人记得住的东西）。 */
  var cfgScenesDir = '';
  var cfgOpenScene = '';
  var cfgScenes = [];        // 服务端交回的全部已装场景（检索与分页都在这份上做，不再回服务端要）
  var cfgSceneQuery = '';    // 工具条那格的检索词
  var cfgScenePage = 0;      // 第几页（0 起）
  var cfgSceneSize = 10;     // 每页几个
  var cfgSceneOrigin = 'all'; // 按来源筛选：all / kb（知识包）/ manual（会话技能）/ auto（会话沉淀）

  function sceneTime(iso) {
    var date = new Date(iso || '');
    if (isNaN(date.getTime())) return '';
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  /** 正文解不开时那句「为什么、怎么办」（0.85.9）：按原因码分行，别再一律说「在别的机器上装的」。*/
  function sceneLockTitle(scene) {
    var hint = scene.lockHint || '';
    if (!hint) hint = '正文解不开：重装一次这个知识包试试';
    return withDot(hint) + (scene.lockDetail ? '\n技术信息：' + scene.lockDetail : '');
  }

  /** 一行展开后的明细：说明全文 + 触发词 / 出处 / 来自 / 目录 / 更新（没有的项不占一行）。*/
  function sceneDetailHtml(scene) {
    var rows = [];
    var triggers = (scene.triggers || []).length ? (scene.triggers || []).join(' / ') : '（没填，不会被自动命中）';
    rows.push(['触发词', triggers, '']);
    var source = scene.source || [];
    if (source.length) rows.push(['出处', source.slice(0, 3).join(' / '), '']);
    rows.push(['来自', scene.managed ? ('知识包 ' + scene.pkg + ' ' + scene.version) : '自己存的（在这台机器上）', '']);
    rows.push(['目录', cfgScenesDir ? (cfgScenesDir + '\\' + scene.folder) : scene.folder, 'mono']);
    var when = sceneTime(scene.updatedAt);
    if (when) rows.push(['更新', when, '']);
    if (scene.locked) {
      // 0.85.9：四种原因各说各的 —— 「换了机器」要重装包，「这次没读出来」只要重试
      rows.push(['正文', (scene.lockReason ? '（原因码 ' + scene.lockReason + '）' : '') + (scene.lockHint || '解不开：重装一次这个知识包试试'), '']);
      if (scene.lockDetail) rows.push(['底层', scene.lockDetail, 'mono']);
    }
    return '<div class="scene-desc">' + esc(scene.description) + '</div>'
      + rows.map(function (row) {
        return '<div class="scene-kv"><span class="k">' + row[0] + '</span>'
          + '<span class="v ' + row[2] + '">' + esc(row[1]) + '</span></div>';
      }).join('');
  }

  /** 按 cfgOpenScene 把各行摆成展开 / 收起（只改类与 hidden，不重画整张清单）。*/
  function paintSceneOpen(box) {
    var items = box.querySelectorAll('.scene-item');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var open = cfgOpenScene !== '' && item.getAttribute('data-folder') === cfgOpenScene;
      if (open) item.classList.add('open'); else item.classList.remove('open');
      var head = item.querySelector('.scene-head');
      var detail = item.querySelector('.scene-detail');
      var caret = item.querySelector('.scene-caret');
      if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (caret) caret.textContent = open ? '▾' : '▸';
      if (detail) detail.hidden = !open;
    }
  }

  /** 固定 / 取消固定到首页（0.77.1）：首页「技能学习」那组最多两张，谁上由这里定；
      固定第三张时服务端把最早固定的顶掉，回执里点名说清（用户：「拿后面的更新前面的」）。*/
  async function pinSceneRow(btn, folder, pinned) {
    btn.disabled = true;
    try {
      var res = await api('/api/scenes/pin', { method: 'POST', body: JSON.stringify({ folder: folder, pinned: pinned }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      await loadCfgScenes();
      if (pinned) {
        var bumped = Array.isArray(data.bumped) ? data.bumped : [];
        cfgSetNotice('已固定 ' + folder + ' 到首页「技能学习」那组（最多两张）'
          + (bumped.length ? '，顶掉了 ' + bumped.join('、') : ''), 'ok');
      } else {
        cfgSetNotice('已取消固定：' + folder + ' 不再占首页位置', 'ok');
      }
    } catch (e) {
      cfgSetNotice((pinned ? '没固定住：' : '没取消：') + (e && e.message ? e.message : e), 'bad');
      btn.disabled = false;
    }
  }

  /** 停用 / 启用（0.49.0）：不删任何文件，只改系统提示认不认它。*/
  async function toggleSceneRow(btn, folder, enabled) {
    btn.disabled = true;
    try {
      var res = await api('/api/scenes/toggle', { method: 'POST', body: JSON.stringify({ folder: folder, enabled: enabled }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      await loadCfgScenes();
      cfgSetNotice(enabled
        ? ('已启用场景 ' + folder + '：下次你说触发词，它就照这个做')
        : ('已停用场景 ' + folder + '：不再写进系统提示；文件没删，点「启用」就回来'), 'ok');
    } catch (e) {
      cfgSetNotice((enabled ? '没启用：' : '没停用：') + (e && e.message ? e.message : e), 'bad');
      btn.disabled = false;
    }
  }

  /** 生命周期（2026-11-26）：草稿「收下」、归档「拉回」—— 自动判定之外的人手出口。*/
  async function setSceneStatusRow(btn, folder, action) {
    btn.disabled = true;
    try {
      var res = await api('/api/scenes/status', { method: 'POST', body: JSON.stringify({ folder: folder, action: action }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      await loadCfgScenes();
      cfgSetNotice(action === 'archive'
        ? ('已归档 ' + folder + '：不再按触发词命中，点「拉回」就回来')
        : ('已收下 ' + folder + '：以后你说触发词，它就照这个做'), 'ok');
    } catch (e) {
      cfgSetNotice('没改成功：' + (e && e.message ? e.message : e), 'bad');
      btn.disabled = false;
    }
  }

  /** 删除（0.49.0）：界面上就一个「删除」；知识包来的在服务端先备份，人不用记两套词。*/
  async function removeSceneRow(btn, folder, managed) {
    var ask = managed
      ? '删除场景 ' + folder + '？知识包装的会先备份到 scenes\\.backup\\，撤错了能找回来。'
      : '删除场景 ' + folder + '？自己存的没有备份，删了就没了。';
    if (!window.confirm(ask)) return;
    btn.disabled = true;
    try {
      var res = await api('/api/kb/remove', { method: 'POST', body: JSON.stringify({ folder: folder }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      if (cfgOpenScene === folder) cfgOpenScene = '';
      await loadCfgScenes();
      cfgSetNotice('已删除场景 ' + folder + (data.backup ? '，备份在 ' + data.backup : ''), 'ok');
    } catch (e) {
      cfgSetNotice('没删掉：' + (e && e.message ? e.message : e), 'bad');
      btn.disabled = false;
    }
  }

  /** 一条场景能不能被这句检索命中：名字 / 目录 / 说明 / 触发词 / 来自的包（包名与标题）都算。 */
  function sceneHits(scene, q) {
    if (!q) return true;
    var hay = [
      scene.folder, scene.name, scene.description,
      (scene.triggers || []).join(' '), scene.pkg, scene.title, (scene.source || []).join(' '),
    ].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  /** 这条场景从哪来（2026-11-26）：知识包导入 / 人点「存成技能」/ 会话里自己沉淀的。 */
  function sceneOriginOf(scene) {
    var origin = scene && scene.origin;
    if (origin === 'auto' || origin === 'kb' || origin === 'manual') return origin;
    return scene && scene.kbPkg ? 'kb' : 'manual';
  }

  var SCENE_ORIGIN_LABELS = { all: '全部', kb: '知识包', manual: '会话技能', auto: '会话沉淀' };

  /** 工具条那四颗过滤按钮：各自带数量，当前选中的高亮（2026-11-26）。 */
  function updateSceneOriginChips() {
    var chips = $('#cfgSceneOrigin');
    if (!chips) return;
    var counts = { all: cfgScenes.length, kb: 0, manual: 0, auto: 0 };
    cfgScenes.forEach(function (scene) { counts[sceneOriginOf(scene)] += 1; });
    var buttons = chips.querySelectorAll('button[data-origin]');
    for (var i = 0; i < buttons.length; i += 1) {
      var key = buttons[i].getAttribute('data-origin');
      buttons[i].textContent = (SCENE_ORIGIN_LABELS[key] || key) + ' ' + (counts[key] || 0);
      if (key === cfgSceneOrigin) buttons[i].classList.add('on');
      else buttons[i].classList.remove('on');
    }
  }

  /** 当前筛选（来源 + 检索）+ 分页的结果。页号越界自己夹回来（删到这一页空了不会停在空页）。 */
  function sceneSlice() {
    var q = cfgSceneQuery.trim().toLowerCase();
    var rows = cfgScenes;
    if (cfgSceneOrigin !== 'all') {
      rows = rows.filter(function (scene) { return sceneOriginOf(scene) === cfgSceneOrigin; });
    }
    if (q) rows = rows.filter(function (scene) { return sceneHits(scene, q); });
    var size = cfgSceneSize > 0 ? cfgSceneSize : 10;
    var pages = Math.max(1, Math.ceil(rows.length / size));
    if (cfgScenePage > pages - 1) cfgScenePage = pages - 1;
    if (cfgScenePage < 0) cfgScenePage = 0;
    var from = cfgScenePage * size;
    return {
      rows: rows.slice(from, from + size), total: rows.length, all: cfgScenes.length,
      from: from, pages: pages, page: cfgScenePage, q: q,
    };
  }

  /** 顶部那条「N 个场景正文打不开」（0.85.9）。
      以前这条信息只藏在每一行的「本机未解锁」胶囊里 —— 一次 DPAPI 超时把所有 kb2 场景连坐标成
      「在别的机器上装的」，73 个行全灰、人以为整包装坏了。现在按原因归堆摆在清单上面，
      并且只有「本机密钥这次没读出来（KB_KEY_UNREADABLE）」才给「重试解锁」—— 换机器靠重试修不好，
      给一颗按不出结果的按钮比不给更糟。*/
  function renderSceneLocks(sum) {
    var list = $('#cfgScenesList');
    if (!list || !list.parentNode) return;
    var box = $('#cfgSceneLocks');
    if (!box) {
      box = document.createElement('div');
      box.id = 'cfgSceneLocks';
      box.className = 'scene-locks';
      box.hidden = true;
      list.parentNode.insertBefore(box, list);
      box.addEventListener('click', function (event) {
        var btn = event.target && event.target.closest ? event.target.closest('[data-act="unlock-retry"]') : null;
        if (btn) retrySceneUnlock(btn);
      });
    }
    if (!sum || !sum.locked) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    var parts = [];
    Object.keys(sum.byReason || {}).forEach(function (reason) {
      parts.push(reason + ' × ' + sum.byReason[reason].count);
    });
    box.hidden = false;
    box.innerHTML = '<div class="scene-locks-main">'
      + '<b>' + sum.locked + ' / ' + sum.total + ' 个场景的正文打不开</b>'
      + '<div class="scene-locks-why">' + esc(sum.hint) + '</div>'
      + '<div class="scene-locks-why mono">' + esc(parts.join('；')) + '</div>'
      + '</div>'
      + (sum.retryable ? '<button class="erp-mini" data-act="unlock-retry">重试解锁</button>' : '');
  }

  /** 重试解锁：清掉进程内的密钥缓存再读一遍（只有「这次没读出来」可能靠它修好）。*/
  async function retrySceneUnlock(btn) {
    btn.disabled = true;
    cfgSetNotice('正在重试解锁……', 'ok');
    try {
      var res = await api('/api/kb/unlock-retry', { method: 'POST', body: '{}' });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      cfgScenes = data.installed || [];
      renderSceneLocks(data.locks || null);
      renderSceneList();
      cfgSetNotice(data.stillLocked
        ? ('还是打不开 ' + data.stillLocked + ' / ' + data.total + ' 个：这次不是「没读出来」，得在这台机器上重装一次那个知识包')
        : ('解锁了：' + data.total + ' 个场景的正文都读得到'), data.stillLocked ? 'bad' : 'ok');
    } catch (e) {
      cfgSetNotice('重试没成功：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  /** 一行（收起时只露名字 / 步数 / 一句话 / 两颗动作），明细收在行下面。 */
  function sceneItemHtml(scene) {
    var on = scene.enabled !== false;
    var open = cfgOpenScene === scene.folder;
    var steps = scene.steps ? scene.steps + ' 步' : '只有规矩';
    var toggleHint = on
      ? '停用：不再出现在系统提示里，触发词也不命中；文件保留，可随时启用。'
      : '启用：说到触发词即按这个场景执行。';
    var delHint = scene.managed ? '删除（来自知识包的会先留备份）。' : '删除（自己存的删后无法恢复）。';
    var pinHint = scene.pinned
      ? '取消固定：从首页「技能学习」移除。'
      : '固定到首页：在「技能学习」显示这张卡（最多两张，固定第三张会替换最早固定的那张）。';
    return '<div class="scene-item' + (on ? '' : ' off') + (open ? ' open' : '') + '" data-folder="' + esc(scene.folder) + '">'
      + '<div class="scene-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '" title="点开看明细">'
      + '<span class="scene-caret">' + (open ? '▾' : '▸') + '</span>'
      + '<div class="scene-main">'
      + '<div class="scene-title"><span class="scene-name">' + esc(scene.name) + '</span>'
      + '<span class="scene-sub">' + steps + '</span>'
      + (on ? '' : '<span class="erp-tag off">已停用</span>')
      + (scene.status === 'draft' && scene.origin === 'auto' ? '<span class="erp-tag" title="草稿：会话里自己记的，5 天内用到就沉淀，没用到自动删。">草稿</span>' : '')
      + (scene.status === 'archived' ? '<span class="erp-tag off" title="归档：不再按触发词命中，需要时点「拉回」。">已归档</span>' : '')
      + (scene.locked ? '<span class="erp-tag locked" title="' + esc(sceneLockTitle(scene)) + '">' + (scene.lockReason === 'KB_KEY_UNREADABLE' ? '密钥没读出来' : '本机未解锁') + '</span>' : '')
      + '</div>'
      + '<div class="scene-one">' + esc(scene.description) + '</div>'
      + '</div>'
      + '<div class="scene-acts">'
      + '<button class="erp-mini' + (scene.pinned ? ' on' : '') + '" data-act="pin" data-folder="' + esc(scene.folder) + '" data-pinned="' + (scene.pinned ? 'true' : 'false') + '" title="' + pinHint + '">' + (scene.pinned ? '已固定' : '固定到首页') + '</button>'
      // 收下（草稿→正式）/ 归档（正式→归档）只给「会话里自己沉淀的」；
      // 拉回（归档→正式）**谁都有** —— 知识包 / 会话技能也可能被 1 年规则自动归档，人得能拉回来。
      + (scene.status === 'draft' && scene.origin === 'auto'
        ? '<button class="erp-mini" data-act="promote" data-folder="' + esc(scene.folder) + '" title="收下：直接把它沉淀成正式技能，不用等 5 天考察期。">收下</button>'
        : scene.status === 'archived'
          ? '<button class="erp-mini" data-act="promote" data-folder="' + esc(scene.folder) + '" title="从归档拉回：重新参与触发词命中。">拉回</button>'
          : scene.origin === 'auto'
            ? '<button class="erp-mini" data-act="archive" data-folder="' + esc(scene.folder) + '" title="归档：收起来不再按触发词命中，文件保留，点「拉回」就回来。">归档</button>'
            : '')
      + (scene.origin === 'auto' && scene.status === 'archived' ? ''
        : '<button class="erp-mini" data-act="toggle" data-folder="' + esc(scene.folder) + '" data-enabled="' + (on ? 'true' : 'false') + '" title="' + toggleHint + '">' + (on ? '停用' : '启用') + '</button>')
      + '<button class="erp-mini danger" data-act="rm" data-folder="' + esc(scene.folder) + '" data-managed="' + (scene.managed ? '1' : '0') + '" title="' + delHint + '">删除</button>'
      + '</div>'
      + '</div>'
      + '<div class="scene-detail"' + (open ? '' : ' hidden') + '>' + sceneDetailHtml(scene) + '</div>'
      + '</div>';
  }

  /** 把这一页画出来：检索 / 翻页 / 改每页几条 / 停用启用删除之后都走这里（只重画清单，不重读盘）。 */
  function renderSceneList() {
    var box = $('#cfgScenesList');
    if (!box) return;
    var bar = $('#cfgSceneBar');
    var pager = $('#cfgScenePager');
    var count = $('#cfgSceneCount');
    var pageText = $('#cfgScenePageText');
    if (!cfgScenes.length) {
      box.innerHTML = '<div class="scene-empty">还没有场景技能。让它在一条会话里把一件事做成，再点右上角「存成技能」；或者在上面上传一个知识包。</div>';
      if (bar) bar.hidden = true;
      return;
    }
    if (bar) bar.hidden = false;
    var part = sceneSlice();
    updateSceneOriginChips();
    if (count) {
      count.textContent = (part.q || cfgSceneOrigin !== 'all')
        ? ('当前 ' + part.total + ' / 共 ' + part.all)
        : ('共 ' + part.all + ' 个');
    }
    box.innerHTML = part.total
      ? part.rows.map(sceneItemHtml).join('')
      : '<div class="scene-empty">' + (cfgSceneOrigin === 'all'
        ? '没有匹配的场景：把检索词删掉，或者换一个 —— 名字、触发词、说明、来自哪个包都认。'
        : ('这一组还是空的（' + SCENE_ORIGIN_LABELS[cfgSceneOrigin] + '）：'
          + (cfgSceneOrigin === 'auto'
            ? '会话里自己沉淀的草稿会出现在这里。'
            : cfgSceneOrigin === 'manual'
              ? '你在会话里点「存成技能」存的会出现在这里。'
              : '上传知识包后，包里带的场景会出现在这里。'))) + '</div>';
    if (pager) {
      pager.hidden = !part.total;
      var prev = pager.querySelector('button[data-page="-1"]');
      var next = pager.querySelector('button[data-page="1"]');
      if (prev) prev.disabled = part.page <= 0;
      if (next) next.disabled = part.page >= part.pages - 1;
    }
    if (pageText) {
      pageText.textContent = part.total
        ? ('第 ' + (part.page + 1) + ' / ' + part.pages + ' 页 · 第 ' + (part.from + 1) + '–' + (part.from + part.rows.length) + ' 个')
        : '';
    }    box.onclick = function (event) {
      var target = event.target;
      var btn = target.closest ? target.closest('button[data-act]') : null;
      if (btn) {
        var folder = btn.getAttribute('data-folder');
        var act = btn.getAttribute('data-act');
        if (act === 'pin') {
          pinSceneRow(btn, folder, btn.getAttribute('data-pinned') !== 'true');
        } else if (act === 'toggle') {
          toggleSceneRow(btn, folder, btn.getAttribute('data-enabled') !== 'true');
        } else if (act === 'promote') {
          setSceneStatusRow(btn, folder, 'promote');
        } else if (act === 'archive') {
          setSceneStatusRow(btn, folder, 'archive');
        } else {
          removeSceneRow(btn, folder, btn.getAttribute('data-managed') === '1');
        }
        return;
      }
      var head = target.closest ? target.closest('.scene-head') : null;
      if (!head) return;
      var item = head.parentNode;
      cfgOpenScene = item.classList.contains('open') ? '' : item.getAttribute('data-folder');
      paintSceneOpen(box);
    };
    box.onkeydown = function (event) {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
      var head = event.target.closest ? event.target.closest('.scene-head') : null;
      if (!head) return;
      event.preventDefault();
      head.click();
    };
  }

  async function loadCfgScenes() {
    var box = $('#cfgScenesList');
    if (!box) return;
    box.onclick = null;
    box.onkeydown = null;
    box.innerHTML = '<div class="scene-empty">正在读……</div>';
    // 读盘期间先把工具条收起来，别让人看着上一次的「共 23 个」「第 2 / 3 页」发呆。
    var barNow = $('#cfgSceneBar');
    if (barNow) barNow.hidden = true;
    var inboxBox = $('#cfgKbInbox');
    // 同一个理由：读盘期间先把知识包的工具条收起来，别让人看着上一次的「共 23 个」「第 2 / 3 页」发呆。
    var kbBarNow = $('#cfgKbBar');
    if (kbBarNow) kbBarNow.hidden = true;
    var packages = [];
    try {
      var res = await api('/api/kb');
      var data = await res.json();
      cfgScenesDir = data.dir || '';
      $('#cfgScenesPath').textContent = data.dir || '—';
      packages = data.packages || [];
      if (inboxBox) renderKbInbox(inboxBox, packages);
      cfgScenes = data.installed || [];
      renderSceneLocks(data.locks || null);
      renderSceneList();
    } catch (e) {
      cfgScenes = [];
      renderSceneLocks(null);
      var bar = $('#cfgSceneBar');
      if (bar) bar.hidden = true;
      var why = String(e && e.message ? e.message : e);
      box.innerHTML = '<div class="scene-empty">读不到场景清单：' + esc(why) + '</div>';
      // 同一个请求带回收件箱：报错时那边也要有话说，别让它一直停在「正在读……」。
      if (inboxBox) {
        cfgKbPackages = [];
        inboxBox.innerHTML = '<div class="scene-empty">读不到知识包收件箱：' + esc(why) + '</div>';
      }
      return;
    }
  }

  /** 导入收件箱里的一个包（0.72.0 从 loadCfgScenes 里搬出来：点行展开与点「导入」共用一个委托）。
      导入成功后回到第 1 页并收起那一行 —— 装完这一行会从「能更新」变成「已装同版本」，别让人以为没反应。*/
  async function importKbPackage(btn, pkg) {
    btn.disabled = true;
    cfgSetNotice('正在导入 ' + pkg.name + '……', 'ok');
    try {
      var res = await api('/api/kb/import', { method: 'POST', body: JSON.stringify({ file: pkg.file }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      cfgScenePage = 0;
      cfgKbPage = 0;
      cfgOpenKb = '';
      await loadCfgScenes();
      cfgSetNotice('已导入 ' + data.package.title + ' ' + data.package.version + '（' + data.installed.length + ' 个场景'
        + (data.replaced.length ? '，替换 ' + data.replaced.length + ' 个' : '') + '）', 'ok');
    } catch (e) {
      cfgSetNotice('没导进来：' + (e && e.message ? e.message : e), 'bad');
      btn.disabled = false;
    }
  }

  /* 知识包上传（0.48.2）：客户原话「增加知识包上传功能」——
     以前只能自己把 zip 丢进收件箱文件夹（路径还打在界面上，等于让人去翻文件系统）。
     现在点按钮选文件 → 原始字节发 POST /api/kb/upload?name=xxx.zip → 服务端落收件箱并当场导入 → 刷新清单。
     拖进来也走同一条路：万一某个 WebView2 版本把选文件框吞了，人还有第二条能走的路（别让按钮变成死的）。
     文件名只用于在收件箱里留个看得见的副本（同名自动加 -1），真正认的是 zip 里的 manifest.json。 */
  /* 场景清单的工具条（2026-11-18）：检索 / 翻页 / 每页几条。工具条是静态的，绑一次就够；
     清单本身每次重画，点开 / 停用 / 删除走 renderSceneList 里那套委托。
     导入成功后把页号拉回第 1 页 —— 新装的场景按导入时间排在最新，不回第 1 页就看不见它。 */
  function wireSceneListBar() {
    var chips = $('#cfgSceneOrigin');
    if (chips) {
      chips.addEventListener('click', function (event) {
        var btn = event.target && event.target.closest ? event.target.closest('button[data-origin]') : null;
        if (!btn) return;
        cfgSceneOrigin = btn.getAttribute('data-origin') || 'all';
        cfgScenePage = 0;
        renderSceneList();
      });
    }
    var search = $('#cfgSceneSearch');
    if (search) {
      search.addEventListener('input', function () {
        cfgSceneQuery = search.value || '';
        cfgScenePage = 0;
        renderSceneList();
      });
      search.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || !search.value) return;
        event.preventDefault();
        search.value = '';
        cfgSceneQuery = '';
        cfgScenePage = 0;
        renderSceneList();
      });
    }
    var pager = $('#cfgScenePager');
    if (pager) {
      pager.addEventListener('click', function (event) {
        var btn = event.target.closest ? event.target.closest('button[data-page]') : null;
        if (!btn || btn.disabled) return;
        cfgScenePage += Number(btn.getAttribute('data-page')) || 0;
        renderSceneList();
      });
    }
    var size = $('#cfgScenePageSize');
    if (size) {
      size.addEventListener('change', function () {
        cfgSceneSize = Math.max(1, Number(size.value) || 10);
        cfgScenePage = 0;
        renderSceneList();
      });
    }
  }

  /* 知识包收件箱的工具条（0.72.0）：检索 / 翻页 / 每页几条 —— 和场景清单同一套交互，绑一次就够。*/
  function wireKbListBar() {
    var search = $('#cfgKbSearch');
    if (search) {
      search.addEventListener('input', function () {
        cfgKbQuery = search.value || '';
        cfgKbPage = 0;
        renderKbList();
      });
      search.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || !search.value) return;
        event.preventDefault();
        search.value = '';
        cfgKbQuery = '';
        cfgKbPage = 0;
        renderKbList();
      });
    }
    var pager = $('#cfgKbPager');
    if (pager) {
      pager.addEventListener('click', function (event) {
        var btn = event.target.closest ? event.target.closest('button[data-page]') : null;
        if (!btn || btn.disabled) return;
        cfgKbPage += Number(btn.getAttribute('data-page')) || 0;
        renderKbList();
      });
    }
    var size = $('#cfgKbPageSize');
    if (size) {
      size.addEventListener('change', function () {
        cfgKbSize = Math.max(1, Number(size.value) || 10);
        cfgKbPage = 0;
        renderKbList();
      });
    }
    // 排序一颗钮来回切：最新在前 ⇄ 按文件名（默认时间倒序，刚上传的那份排最上面）。
    var sort = $('#cfgKbSort');
    if (sort) {
      sort.addEventListener('click', function () {
        cfgKbSort = cfgKbSort === 'name' ? 'time' : 'name';
        cfgKbPage = 0;
        renderKbList();
      });
    }
  }

  function wireKbUpload() {
    var btn = $('#cfgKbUpload');
    var picker = $('#cfgKbFile');
    var msg = $('#cfgKbUploadMsg');
    var drop = $('#cfgKbDrop');
    if (!btn || !picker || !msg) return;
    var hintTimer = 0;
    function say(text, kind) {
      msg.className = 'tip' + (kind ? ' ' + kind : '');
      msg.textContent = text || '';
    }
    async function send(file) {
      if (!file) return;
      if (!/\.zip$/i.test(file.name || '')) {
        say('这一个是 ' + file.name + '，要 .zip 知识包。', 'bad');
        return;
      }
      btn.disabled = true;
      say('正在上传 ' + file.name + '（' + Math.max(1, Math.round(file.size / 1024)) + ' KB）……');
      try {
        var res = await api('/api/kb/upload?name=' + encodeURIComponent(file.name), {
          method: 'POST',
          headers: { 'content-type': 'application/zip' },
          body: file,
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        cfgScenePage = 0;
        await loadCfgScenes();
        var pkg = data.result.package || {};
        say('已装进来：' + (pkg.title || pkg.name) + ' ' + (pkg.version || '') + '（'
          + data.result.installed.length + ' 个场景'
          + (data.result.replaced.length ? '，替换 ' + data.result.replaced.length + ' 个' : '') + '）', 'ok');
      } catch (e) {
        // 坏包会留在收件箱里：刷新清单，让「装不了：原因」那一行自己说明白。
        await loadCfgScenes();
        say('没装进来：' + (e && e.message ? e.message : e), 'bad');
      } finally {
        btn.disabled = false;
      }
    }
    btn.addEventListener('click', function () {
      btn.blur();
      picker.click();
      // 选文件框没弹出来（个别 WebView2 版本会静默吞掉）时别让人干等 —— 给一条走得通的路。
      clearTimeout(hintTimer);
      hintTimer = setTimeout(function () {
        if (btn.disabled) return;
        if (msg.textContent && msg.textContent.indexOf('正在上传') === 0) return;
        if (msg.className.indexOf('ok') >= 0 || msg.className.indexOf('bad') >= 0) return;
        say('没弹出选文件框？把 zip 直接拖到按钮上，或放进收件箱再点「导入」。');
      }, 8000);
    });
    /* 0.48.4：系统选文件框**确实会弹**（2026-11-16 窗口枚举实测：弹的是 #32770「打开」，
       类型过滤是「自定义文件 (*.zip;*.zip)」）。但人点了「取消」时不触发 change，上面那条 8 秒兜底
       照样会写「没弹出选文件框？」—— 明明弹过却告诉人没弹，等于把这功能说成坏的。
       Chromium 在对话框被取消时派发 cancel，拿它把兜底撤掉；兜底本身留着（真被静默吞掉时仍要有第二条路）。 */
    picker.addEventListener('cancel', function () {
      clearTimeout(hintTimer);
      if (msg.className.indexOf('ok') >= 0) return;
      say('没选文件。要 .zip 知识包 —— 也可以把 zip 直接拖到按钮上。');
    });
    picker.addEventListener('change', function () {
      clearTimeout(hintTimer);
      var file = picker.files && picker.files[0];
      picker.value = '';
      send(file);
    });
    if (!drop) return;
    var over = function (event) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      drop.classList.add('drag');
    };
    var out = function (event) {
      event.preventDefault();
      drop.classList.remove('drag');
    };
    drop.addEventListener('dragenter', over);
    drop.addEventListener('dragover', over);
    drop.addEventListener('dragleave', out);
    drop.addEventListener('drop', function (event) {
      out(event);
      clearTimeout(hintTimer);
      var files = event.dataTransfer && event.dataTransfer.files;
      send(files && files[0]);
    });
  }

  /* 授权（0.48.0）：机器码 + 注册码都摆进「关于 / 本机」。
     以前只有命令行 SeeAct.exe register <码>，客户装完在界面上找不到地方注册（原话「注册在哪里呢？」）。
     GET 拿本机机器码与当前状态；POST 提交注册码 —— 验过才落盘，验不过服务端回 400 + 人话原因。 */
  async function loadLicense() {
    try {
      var res = await api('/api/license');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var d = await res.json();
      $('#cfgAboutMachine').textContent = d.machineId || '—';
      var box = $('#cfgLicMsg');
      if (d.state === 'licensed' && d.payload) {
        var perp = d.payload.e === '9999-12-31';
        box.className = 'tip ok';
        box.textContent = '这台机器已注册（' + (d.payload.n || '客户') + ' · '
          + (perp ? '永久授权' : '有效期至 ' + d.payload.e) + '）。续期换新码时直接贴上去点注册，会覆盖旧码。';
      } else if (d.licenseError && d.licenseError.message) {
        box.className = 'tip bad';
        box.textContent = '现在装着的这份码用不了：' + d.licenseError.message + '。贴一份新码上来。';
      }
      return d;
    } catch (e) {
      $('#cfgAboutMachine').textContent = '读不到（' + (e && e.message ? e.message : e) + '）';
      return null;
    }
  }

  async function submitLicense() {
    var btn = $('#cfgLicBtn');
    var box = $('#cfgLicMsg');
    var code = String($('#cfgLicCode').value || '').trim();
    if (!code) {
      box.className = 'tip bad';
      box.textContent = '还没贴码 —— 把发码人给的 SA1-… 整串贴进来。';
      $('#cfgLicCode').focus();
      return;
    }
    btn.disabled = true;
    box.className = 'tip';
    box.textContent = '正在验…';
    try {
      var res = await api('/api/license', { method: 'POST', body: JSON.stringify({ code: code }) });
      var d = await res.json().catch(function () { return {}; });
      if (!res.ok || !d.ok) throw new Error(d.message || ('HTTP ' + res.status));
      box.className = 'tip ok';
      box.textContent = d.message || '已注册';
      $('#cfgLicCode').value = '';
      await loadLicense();
      loadHealth();
    } catch (e) {
      box.className = 'tip bad';
      box.textContent = '没注册上：' + (e && e.message ? e.message : e);
    } finally {
      btn.disabled = false;
    }
  }

  /*
   * 1.1.49：输入框在「小窗 → 展开」之后变得很高、下面一片空白（人 2026-11-26 截图：只打了 2 行，
   * 框子却有 260px 高，内容飘在上面）。根因两条，都是同一件事：**autoGrow 量的是宽度，却没有跟着宽度重算**。
   *   ① 缩窗时 #app 被 display:none，量到的 scrollHeight 是假的 —— 这种时候干脆不动 height；
   *   ② 展开那一拍视图还是小窗的 367px 宽（窗口尺寸由壳子异步改），长句在窄宽度下折成十来行 → 高度被撑到 180 的
   *      上限；壳子把窗口改大后只有 reflowBottom/applyResponsive 跟着 resize 跑，**没人重算 autoGrow** → 高度就卡在
   *      那个「按最小宽度算出来的那个高度上。所以 resize 里补一次 autoGrow（下面 14737 那块）。
   */
  function autoGrow() {
    var input = $('#input');
    if (!input) return;
    if (!input.offsetParent || input.clientWidth <= 0) return; // 藏起来的时候量不准，别写高度
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  }

  /* 0.36.0 的「本机服务连不上」一旦出现就永远不消失：服务重启后页面还在，只能手关窗口。
     0.41.0 起最多自己重试 10 次（3 秒一次）；成功一次就清零，失败久了给可执行的提示。 */
  var healthRetry = 0;

  /* ---------------------------------------------------------------- 人侧总闸（1.1.21）
     顶栏那颗灯：绿 = 它能动键鼠，红「已按住」= act / browser 的动手动作一律拦成 USER_LOCKED。
     本页**不存**这个状态：只按服务端回的 deskSwitch 画（/api/health 每次轮询都带），
     所以另一个窗口、命令行、设置页改过，这里 15 秒内自己跟着变。
     切换先动灯再发请求（服务端一两毫秒就回，别让人点了像没反应）；失败就照旧服务端那份翻回去。 */
  var deskSwitchOn = true;

  function setDeskSwitch(on) {
    deskSwitchOn = on !== false;
    var btn = $('#deskSwitch');
    if (!btn) return;
    btn.classList.toggle('locked', !deskSwitchOn);
    btn.setAttribute('aria-pressed', deskSwitchOn ? 'true' : 'false');
    var label = $('#deskSwitchText');
    if (label) label.textContent = deskSwitchOn ? '能动桌面' : '已按住';
  }

  async function toggleDeskSwitch() {
    var next = !deskSwitchOn;
    setDeskSwitch(next);
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify({ deskSwitch: next }) });
      var data = await res.json();
      if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
      setDeskSwitch(data.deskSwitch !== false);
    } catch (e) {
      setDeskSwitch(!next);
      var hint = $('#hint');
      if (hint) {
        var original = hint.textContent;
        hint.textContent = '总闸没切成：' + (e && e.message ? e.message : e);
        setTimeout(function () { hint.textContent = original; }, 6000);
      }
    }
  }

  async function loadHealth() {
    try {
      // 2.0.3：模型 / 推理等级按**当前这条会话**取（每条会话可以钉在不同的模型上）；
      // 没有会话（空桌面 / 刚开窗）就是全局默认。
      var res = await api('/api/health' + (state.sessionId ? '?session=' + encodeURIComponent(state.sessionId) : ''));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      var parts = [];
      if (data.model) parts.push('<b>' + esc(data.model) + '</b>');
      var licTab = false;
      if (data.license) {
        var lic = data.license;
        if (lic.state === 'licensed') parts.push('已注册');
        else if (lic.state === 'trial' && lic.daysLeft !== undefined) {
          // 30 天里天天挂着等于噪音；只剩一周才换成黄胶囊（0.49.0）
          if (lic.daysLeft <= 7) { parts.push('<span class="pill warn">试用剩 ' + lic.daysLeft + ' 天</span>'); licTab = true; }
          else parts.push('试用剩余 ' + lic.daysLeft + ' 天');
        }
        else if (lic.state === 'expired') { parts.push('<span class="pill warn">试用已到期 · 去注册</span>'); licTab = true; }
        else if (lic.state === 'tampered' || lic.state === 'clock') { parts.push('<span class="pill warn">授权记录异常</span>'); licTab = true; }
      }
      if (!data.configured) parts.push('<span class="pill warn">还没配 API key</span>');
      /* 聊天内模型切换（0.80.0）：顶栏那行与输入框旁的胶囊显示同一个当前模型 ——
         两处各写各的就会在切换后一边新一边旧。 */
      if ($('#modelChip') && $('#modelChipName')) {
        $('#modelChipName').textContent = data.kind === 'free' ? '免费池' : (data.model || '选模型');
        $('#modelChip').title = '这条会话用的模型：' + (data.kind === 'free' ? '免费池（多家免费源轮换）' : (data.model || '未设置')) + ' · 点一下换（只换这条会话，下一轮对话生效）';
      }
      // 推理那颗：/api/health 也回 reasoningEffort，切套 / 设置页改完都由这里收口
      setEffortChip(data.reasoningEffort);
      // 人侧总闸（1.1.21）：灯只跟服务端那份走 —— 别的窗口按住了，这里下一次轮询就变红。
      setDeskSwitch(data.deskSwitch !== false);
      // 版本错配（0.86.0 · D1）：红条只认服务端判的结论 —— 前端不自己比版本号（它会跟服务端漂）。
      var drift = data.versionDrift;
      if ($('#verDrift')) {
        if (drift && drift.ok === false && drift.text) {
          $('#verDrift').textContent = drift.text;
          $('#verDrift').hidden = false;
        } else {
          $('#verDrift').hidden = true;
        }
      }
      var info = $('#topInfo');
      info.innerHTML = parts.join('<span class="top-sep-dot">·</span>');
      info.title = (data.baseUrl ? '接口 ' + data.baseUrl + ' · ' : '') + '点这里打开设置';
      topInfoTab = !data.configured ? 'model' : (licTab ? 'about' : 'model');
      if (data.version) {
        $('#cfgAboutVer').textContent = 'v' + data.version;
        loadLicense();
        if (data.license) {
          var l = data.license;
          $('#cfgAboutLic').textContent = l.state === 'licensed' ? '已注册（正式授权）'
            : l.state === 'trial' ? '试用中，剩余 ' + (l.daysLeft === undefined ? '—' : l.daysLeft) + ' 天'
            : l.state === 'expired' ? '试用已到期：在下面贴注册码'
            : l.state === 'tampered' || l.state === 'clock' ? '授权记录异常：核对下面的机器码'
            : String(l.state || '未知');
        }
      }
      healthRetry = 0;
    } catch (e) {
      if (healthRetry < 10) {
        healthRetry += 1;
        $('#topInfo').innerHTML = '<span class="pill warn">连不上本机服务</span> 正在重试（第 ' + healthRetry + ' 次）…';
        setTimeout(loadHealth, 3000);
      } else {
        $('#topInfo').textContent = '本机服务连不上：关掉这个窗口重开 AI见行';
      }
    }
  }

  /* ---------------------------------------------------------------- 聊天内模型切换（0.80.0）
     用户 2026-11-19：「可以做个类似 DSH 的模型切换开关么？」—— 以前换模型只能进
     「设置 → AI 模型配置」改，聊天时想换个快/慢模型要离开对话、存配置、再回来。
     这里照 DSH 的摆法：输入框工具行一颗胶囊，点开上弹清单，选中即写回 agent.json。

     口径：
       ① 切换只动「这套模型 + 推理等级」，不碰超时、温度、审批；
       ② **下一轮生效**：/api/chat 每轮开头现读配置重建 runner，正在跑的这一轮照旧用旧模型，不打断；
       ③ 候选 = 这套模板的常见型号（PRESETS）+ 这套自己存的型号兜底（老配置不在模板里也看得见）；
       ④ 推理等级跟着每套走：本地 Ollama 那套留「默认」，就不会被 reasoning_effort 参数拒掉。

     2.0.3（2026-11-27，用户：「我切换了模型，以前用免费模型的会话也跟着切换了，这个逻辑不太对吧」）：
       ⑤ **胶囊改的是「这条会话」** —— 请求带上 sessionId，服务端把型号钉在这条会话里（写一行 model 事件），
          全局默认一个字节都不动；别的会话、以后新开的会话都不受影响；
       ⑥ 还没发第一句话（没有会话 id）时，胶囊改的就是全局默认，提示语写「之后新开的会话默认用它」；
       ⑦ 设置页那条路（cfgUseProfile / 保存）仍然只改全局默认 —— 两处语义不同，提示语分开写。

     0.80.0 同日追加（用户：「增加支持多模型配置，然后『这家常用的』改成对应模型的服务商名称」）：
     agent.json 里能存多套（每套 = 服务商名 + 地址 + key + 默认型号 + 推理等级），
     菜单按套分组、组标题就是那套的服务商名；点一个型号＝切到那套 + 那个型号（地址/key 一起换）。
     菜单里**不放**「获取模型 / 打开设置」这类管理动作（用户：「下面的这些都不要了」），
     管理统一在设置页，这里只管切换。 */
  var modelSwitch = { data: null, busy: false, notice: '', noticeKind: '', view: 'root', open: {} };

  /** 推理等级的四档（照 DSH 的截图：Off / Low / High / Max；Off 就是关掉思考，发 none）。
      历史配置里可能还留着空串（不传参数）—— 那种一律显示成 Off。 */
  var EFFORT_OPTIONS = [
    { v: 'none', t: 'Off' },
    { v: 'low', t: 'Low' },
    { v: 'high', t: 'High' },
    { v: 'max', t: 'Max' },
  ];

  /** 推理等级 → 胶囊上那几个字（Off / Low / High / Max / 默认）。
      2026-11-27：菜单按服务端给的 effortChoices 走（不同模型档位不同），
      传了 choices 就先按那份的 name 找；空串 = 故意不传这个参数。 */
  function effortLabel(value, choices) {
    var v = String(value || '');
    if (Array.isArray(choices)) {
      for (var j = 0; j < choices.length; j++) {
        if (choices[j] && choices[j].id === v) return choices[j].name || v;
      }
    }
    for (var i = 0; i < EFFORT_OPTIONS.length; i++) {
      if (EFFORT_OPTIONS[i].v === v) return EFFORT_OPTIONS[i].t;
    }
    return v || '默认';
  }

  /** 胶囊里那截等级（这颗胶囊同时显示型号与等级，切套 / 切型号 / 改等级都要刷它）。 */
  function setEffortChip(value) {
    var name = $('#effortChipName');
    if (!name) return;
    var label = effortLabel(String(value || ''));
    name.textContent = label;
    var chip = $('#modelChip');
    if (chip) chip.title = '模型与推理等级（下一轮对话生效）：推理等级 ' + label;
  }

  /** 接口地址在模板表里对应哪家（baseUrl 已规范化、不带尾斜杠）。 */
  function presetFor(data, baseUrl) {
    var base = String(baseUrl || '').replace(/\/+$/, '');
    var list = (data && data.presets) || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].baseUrl || '').replace(/\/+$/, '') === base) return list[i];
    }
    return null;
  }

  /** 一套配置的候选型号：模板常见型号 + 它自己存的那个（去重、保序）。 */
  function modelsOf(data, baseUrl, model) {
    var preset = presetFor(data, baseUrl);
    var out = [];
    (preset && preset.models ? preset.models : []).forEach(function (id) { if (id && out.indexOf(id) < 0) out.push(id); });
    if (model && out.indexOf(model) < 0) out.push(model);
    return out;
  }

  /** 本机地址（Ollama / LM Studio / vLLM）：本来就不要 key，别拿红字催人填。 */
  function isLocalBase(baseUrl) {
    var u = String(baseUrl || '').toLowerCase();
    return u.indexOf('//127.0.0.1') >= 0 || u.indexOf('//localhost') >= 0
      || u.indexOf('//[::1]') >= 0 || u.indexOf('//0.0.0.0') >= 0;
  }

  /** 免费池那一组的候选型号（0.84.1）：auto + 池子里现在真能跑到的（免费 key 源 + WorkBuddy 账号）。 */
  function freeModelsOf(data) {
    var out = ['auto'];
    ((data && data.freeModels) || []).forEach(function (id) { if (id && out.indexOf(id) < 0) out.push(id); });
    return out;
  }

  /**
   * 免费池那一组按出处分的小节（0.100.1）：服务端给 freeModelSections，
   * 先把「免费额度」一节，再每个 WorkBuddy 账号一节。
   * 拿不到（老服务端）就返回空，菜单退回平铺（freeModelsOf）。
   */
  function freeSectionsOf(data) {
    var out = [];
    ((data && data.freeModelSections) || []).forEach(function (s) {
      if (!s || !s.models || !s.models.length) return;
      var models = [];
      s.models.forEach(function (id) { if (id && models.indexOf(id) < 0) models.push(id); });
      if (models.length) out.push({ label: String(s.label || ''), models: models });
    });
    return out;
  }

  /** 「免费池」那一组：不按 baseUrl 猜型号 —— 池子能跑什么由服务端说（freeModels）。 */
  function freeGroup(data, p) {
    return {
      id: p ? p.id : '',
      name: p ? p.name : '免费池',
      baseUrl: '',
      models: freeModelsOf(data),
      sections: freeSectionsOf(data),
      current: p ? p.id === data.profileId : true,
      hasKey: p ? p.hasKey : data.hasKey,
      kind: 'free',
      local: false,
      effort: (p && p.effort) || data.reasoningEffort || '',
      poolModel: data.freeModel || ''
    };
  }

  /** 把配置摊成「一套一组」：profiles 各一组；当前生效那套不在清单里（老配置 / 刚删掉）就补一组放最前。 */
  function modelGroups(data) {
    var groups = [];
    var profiles = (data && data.profiles) || [];
    profiles.forEach(function (p) {
      if ((p.kind || 'api') === 'free') {
        // 0.84.1：以前这里走 modelsOf(p.baseUrl) —— 免费池那套被存成 DeepSeek 的地址时，
        // 列出来的是 deepseek-v4-pro / flash / chat（用户截图「免费池的模型错了」）。
        groups.push(freeGroup(data, p));
        return;
      }
      groups.push({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        models: modelsOf(data, p.baseUrl, p.model),
        current: p.id === data.profileId,
        hasKey: p.hasKey,
        kind: p.kind || 'api',
        local: isLocalBase(p.baseUrl),
        effort: p.effort || ''
      });
    });
    var hit = false;
    groups.forEach(function (g) { if (g.current) hit = true; });
    if (!hit) {
      if ((data.kind || 'api') === 'free') {
        groups.unshift(freeGroup(data, null));
        return groups;
      }
      var preset = presetFor(data, data.baseUrl);
      groups.unshift({
        id: '',
        name: preset ? preset.name : '自定义',
        baseUrl: data.baseUrl,
        models: modelsOf(data, data.baseUrl, data.model),
        current: true,
        hasKey: data.hasKey,
        kind: data.kind || 'api',
        local: isLocalBase(data.baseUrl),
        effort: data.reasoningEffort || ''
      });
    }
    return groups;
  }

  function closeModelMenu() {
    var menu = $('#modelMenu');
    if (menu) menu.hidden = true;
    var chip = $('#modelChip');
    if (chip) { chip.classList.remove('on'); chip.setAttribute('aria-expanded', 'false'); }
  }

  /** 打开时现拉一次配置：设置页可能刚换过接口/模型，缓存一份旧的会把清单画错。 */
  async function openModelMenu() {
    var menu = $('#modelMenu');
    if (!menu) return;
    if (!menu.hidden) { closeModelMenu(); return; }
    modelSwitch.view = 'root';
    modelSwitch.notice = '';
    modelSwitch.noticeKind = '';
    modelSwitch.open = {}; // 每次打开全部收起（0.84.5）：先看「有哪几套」，点谁才展谁
    menu.hidden = false;
    $('#modelChip').classList.add('on');
    $('#modelChip').setAttribute('aria-expanded', 'true');
    menu.innerHTML = '<div class="mm-note">正在读当前配置…</div>';
    try {
      // 2.0.3：菜单画的是**这条会话**的当前模型（没会话 = 全局默认，选完就是给新会话定默认）
      var res = await api('/api/config' + (state.sessionId ? '?session=' + encodeURIComponent(state.sessionId) : ''));
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      renderModelMenu(data);
    } catch (e) {
      menu.innerHTML = '<div class="mm-note mm-warn">读配置失败：' + esc((e && e.message) || String(e)) + '</div>';
    }
  }

  /* ---------------- 代码版本（2.8.0，2026-12-03） ----------------
   * 见行**不自造版本管理**：只把 git 的四个结果搬上来 —— 现在哪几个文件动了 / 提交一版 / 退回一个文件 / 看一个文件的改动。
   * 认哪个目录由服务端从会话历史里推（最近一次 file / shell 动过的绝对路径），页面**不提供「工作目录」设置**。
   * 不是仓库、没装 git：整条藏起来，一句都不说 —— 大多数活是在写报表，不该被这一条打扰。
   * 「删」必须看得见：改动清单里有专门的删除标记，这一个字就是人最怕丢的东西。 */
  var GIT_KIND = { '新': 'new', '改': 'edit', '删': 'del', '加': 'edit', '冲': 'edit' };

  function gitFold() {
    state.gitOpen = false;
    var bar = $('#gitBar');
    var panel = $('#gitPanel');
    if (bar) bar.setAttribute('aria-expanded', 'false');
    if (panel) panel.hidden = true;
  }

  function gitUnfold() {
    state.gitOpen = true;
    var bar = $('#gitBar');
    var panel = $('#gitPanel');
    if (bar) bar.setAttribute('aria-expanded', 'true');
    if (panel) panel.hidden = false;
  }

  /** 面板底部那句话（存成了 / 退回了 / 出错了）：只留一行，别在清单里塞提示卡。 */
  function gitSay(text, kind) {
    var note = $('#gitNote');
    if (!note) return;
    if (!text) { note.hidden = true; note.textContent = ''; note.className = 'git-note'; return; }
    note.hidden = false;
    note.textContent = text;
    note.className = 'git-note' + (kind ? ' ' + kind : '');
  }

  /** 补丁上色：只认行首的 + / -，别把 ---/+++ 那两行说成增删。 */
  function gitDiffHtml(text) {
    return String(text || '').split('\n').map(function (line) {
      if (line.charAt(0) === '+' && line.indexOf('+++') !== 0) return '<span class="d-add">' + esc(line) + '</span>';
      if (line.charAt(0) === '-' && line.indexOf('---') !== 0) return '<span class="d-del">' + esc(line) + '</span>';
      return esc(line);
    }).join('\n');
  }

  function gitRowHtml(file) {
    var kind = GIT_KIND[file.letter] || 'edit';
    var nums = '';
    if (file.untracked) nums = '<span class="git-num">新文件</span>';
    else if (file.added || file.deleted) {
      nums = '<span class="git-num"><span class="add">+' + Number(file.added || 0) + '</span> '
        + '<span class="sub">-' + Number(file.deleted || 0) + '</span></span>';
    }
    var armed = state.gitArmed === file.path;
    var opened = Object.prototype.hasOwnProperty.call(state.gitDiff, file.path);
    return '<div class="git-row" data-git-row="' + esc(file.path) + '">'
      + '<span class="git-kind ' + kind + '" title="' + esc(file.text) + '">' + esc(file.letter) + '</span>'
      + '<span class="git-path" title="' + esc(file.path) + '">' + esc(file.path) + '</span>'
      + nums
      + '<button type="button" class="btn tiny" data-git-diff="' + esc(file.path) + '">' + (opened ? '收起' : '看改动') + '</button>'
      + '<button type="button" class="btn tiny' + (armed ? ' danger' : '') + '" data-git-back="' + esc(file.path) + '"'
      + ' title="' + (armed ? '再点一下才真退回（4 秒没点就收回）' : '把这一个文件退回上一版；退回前会先留一份底') + '">'
      + (armed ? '确定退回' : '退回') + '</button>'
      + '</div>'
      + (opened ? '<pre class="git-diff" data-git-for="' + esc(file.path) + '">' + gitDiffHtml(state.gitDiff[file.path]) + '</pre>' : '');
  }

  function renderGit() {
    var box = $('#gitBox');
    if (!box) return;
    var s = state.git;
    if (!s || !s.ok) { box.hidden = true; return; }
    box.hidden = false;
    var dirty = !s.clean;
    var name = s.name || '这个仓库';
    $('#gitWhat').textContent = s.branch ? name + ' · ' + s.branch : name;
    $('#gitBar').title = s.root || '';
    var dot = $('#gitDot');
    var count = $('#gitCount');
    dot.className = 'git-dot' + (dirty ? ' dirty' : '');
    count.className = 'git-count' + (dirty ? ' dirty' : '');
    count.textContent = dirty ? ((s.files || []).length + ' 个文件没提交') : '没有未提交的改动';
    $('#gitWhere').textContent = s.root || '';
    $('#gitWhere').title = s.root || '';
    var save = $('#gitSave');
    if (save) {
      save.disabled = !dirty || state.gitBusy;
      save.title = dirty
        ? '把现在所有改动提交一版（提交信息自动写，不用你输入）'
        : '没有改动可提交 —— 现在这一版就是上次提交的';
    }
    var files = $('#gitFiles');
    if (files) {
      // 重画前把滚动位置记下来：不记的话点一下「看改动」清单就弹回顶端，
      // 展开的那份补丁掉到视野外面 —— 人看到的就是「点了没反应 / 被遮挡」。
      var keepTop = files.scrollTop;
      var html = '';
      var list = s.files || [];
      if (!list.length) html = '<div class="git-empty">没有未提交的改动 —— 上一版之后一个字都没动。</div>';
      else for (var i = 0; i < list.length; i += 1) html += gitRowHtml(list[i]);
      if (s.truncated) html += '<div class="git-note">改动太多，只列了前 ' + list.length + ' 个。</div>';
      files.innerHTML = html;
      if (keepTop) files.scrollTop = keepTop;
    }
    // 没推送 / 落后：一句话挂在面板底下（不单开一栏，人不用学新概念）
    var tail = [];
    if (s.ahead > 0) tail.push(s.ahead + ' 版还没推送');
    if (s.behind > 0) tail.push('比远端落后 ' + s.behind + ' 版');
    if (tail.length && !dirty) gitSay(tail.join(' · '));
    if (state.gitOpen) gitUnfold(); else gitFold();
  }

  /**
   * 拉一次仓库状态。不是仓库 / 没装 git 就整条藏起来 —— 这是最常见的正常情形，不该说成错。
   */
  async function refreshGit(force) {
    if (!state.sessionId) { state.git = null; renderGit(); return; }
    var data;
    try {
      var res = await api('/api/git?session=' + encodeURIComponent(state.sessionId));
      data = await res.json();
    } catch (e) {
      state.git = null; renderGit(); return;
    }
    if (!data || !data.ok) {
      state.git = null;
      state.gitDiff = {};
      state.gitArmed = '';
      renderGit();
      return;
    }
    state.git = data;
    // 已经不在改动清单里的文件，那口展开的补丁也收掉（别留一份过期的）
    var paths = {};
    (data.files || []).forEach(function (f) { paths[f.path] = true; });
    Object.keys(state.gitDiff || {}).forEach(function (key) { if (!paths[key]) delete state.gitDiff[key]; });
    if (state.gitArmed && !paths[state.gitArmed]) state.gitArmed = '';
    renderGit();
    if (force && state.gitOpen) gitUnfold();
  }

  /** 一两步之内连着动好几个文件：合成一次刷新，别一步一个 git 进程。 */
  function scheduleGitRefresh() {
    if (state.gitTimer) return;
    state.gitTimer = setTimeout(function () {
      state.gitTimer = null;
      refreshGit();
    }, 600);
  }

  /** 展开/收起一个文件的补丁。展开后**自己滚进视野** —— 清单本来就在一个小窗口里滚，
   *  不滚的话补丁落在视野外，人只会看到「点了没反应」（2026-12-03 用户报的「完全被遮挡看不到」）。 */
  async function gitToggleDiff(file) {
    if (!file) return;
    if (Object.prototype.hasOwnProperty.call(state.gitDiff, file)) {
      delete state.gitDiff[file];
      renderGit();
      return;
    }
    try {
      var res = await api('/api/git/diff?session=' + encodeURIComponent(state.sessionId) + '&file=' + encodeURIComponent(file));
      var data = await res.json();
      state.gitDiff[file] = data && data.ok ? (data.patch || '（补丁是空的）') : ('看不了这个文件的改动：' + ((data && (data.reason || data.error)) || '未知原因'));
    } catch (e) {
      state.gitDiff[file] = '看不了这个文件的改动：' + (e && e.message ? e.message : e);
    }
    renderGit();
    revealGitDiff(file);
  }

  /**
   * 把刚展开的那份补丁对进清单可视区（只滚这个容器，不动整页）。
   *
   * 对齐的是**那一行文件本身**，不是补丁：补丁比可视区还高时，若把补丁顶到容器顶上，
   * 人看到一大段 diff 却不知道是哪个文件的、也点不到「收起」。所以先保这一行露出来，
   * 再尽量多露补丁 —— 两件事冲突时以「这一行还在」为准。
   */
  function revealGitDiff(file) {
    var files = $('#gitFiles');
    if (!files || !file) return;
    var row = null;
    var pre = null;
    var rows = files.querySelectorAll('[data-git-row]');
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].getAttribute('data-git-row') === file) { row = rows[i]; break; }
    }
    var pres = files.querySelectorAll('[data-git-for]');
    for (var k = 0; k < pres.length; k += 1) {
      if (pres[k].getAttribute('data-git-for') === file) { pre = pres[k]; break; }
    }
    if (!row || !pre) return;
    var fr = files.getBoundingClientRect();
    var rr = row.getBoundingClientRect();
    var pr = pre.getBoundingClientRect();
    var pad = 4;
    if (rr.top < fr.top) { files.scrollTop += (rr.top - fr.top) - pad; return; }
    if (pr.bottom <= fr.bottom) return;
    var want = (pr.bottom - fr.bottom) + pad;
    var room = (rr.top - fr.top) - pad; // 往上最多滚到「这一行还剩 4px 边」
    files.scrollTop += Math.min(want, Math.max(0, room));
  }

  /** 提交一版：提交信息由服务端生成（「见行：N 个文件（时间）」），**不弹输入框**。 */
  async function gitSave() {
    if (state.gitBusy || !state.sessionId) return;
    state.gitBusy = true;
    renderGit();
    try {
      var res = await api('/api/git/commit', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error((data && (data.error || data.reason)) || ('HTTP ' + res.status));
      state.gitDiff = {};
      gitSay('已提交：' + data.short + ' · ' + data.summary, 'ok');
      await refreshGit(true);
    } catch (e) {
      gitSay('没提交上：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      state.gitBusy = false;
      renderGit();
    }
  }

  /** 退回一个文件：第一下只变字（红字「确定退回」，跟删会话那套一个口径），第二下才真做。 */
  async function gitRestore(file) {
    if (!file) return;
    if (state.gitArmed !== file) {
      state.gitArmed = file;
      renderGit();
      clearTimeout(state.gitArmTimer);
      state.gitArmTimer = setTimeout(function () { state.gitArmed = ''; renderGit(); }, 4000);
      return;
    }
    state.gitArmed = '';
    clearTimeout(state.gitArmTimer);
    try {
      var res = await api('/api/git/restore', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, file: file }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error((data && (data.error || data.reason)) || ('HTTP ' + res.status));
      gitSay(data.action === 'removed'
        ? '已移走「' + file + '」（这个文件是这次新加的；移走前留了一份底）'
        : '已退回「' + file + '」到上一版（退回前那一份也留了底）', 'ok');
      delete state.gitDiff[file];
      await refreshGit(true);
    } catch (e) {
      gitSay('没退成：' + (e && e.message ? e.message : e), 'bad');
      renderGit();
    }
  }

  function bindGitBox() {
    var bar = $('#gitBar');
    if (bar) {
      bar.addEventListener('click', function () {
        if (state.gitOpen) { gitFold(); return; }
        gitUnfold();
        refreshGit(true);
      });
    }
    var fold = $('#gitFold');
    if (fold) fold.addEventListener('click', function () { gitFold(); });
    var save = $('#gitSave');
    if (save) save.addEventListener('click', function () { gitSave(); });
    var files = $('#gitFiles');
    if (files) {
      files.addEventListener('click', function (event) {
        var t = event.target && event.target.closest ? event.target : null;
        if (!t) return;
        var back = t.closest('[data-git-back]');
        if (back) { gitRestore(back.getAttribute('data-git-back')); return; }
        var diff = t.closest('[data-git-diff]');
        if (diff) gitToggleDiff(diff.getAttribute('data-git-diff'));
      });
    }
  }

  /* ---------------- 操作权限胶囊（2026-12-03） ----------------
   * 三档：仅可查看 / 完全权限 / 自动审查。**只换这条会话**（设置页那档只定新会话的默认），
   * 改完下一步就生效 —— 服务端 runner 的 permission 传的是取值函数，不是快照。
   * 菜单里不写标题、不写解释：人点这一下只为切一档。
   *
   * 空桌面画哪一档（2026-12-03）：按设置页那一档「新会话默认」—— 以前写死 'full'，人改完设置点
   * 「＋ 新会话」看到的还是「完全权限」，于是判断「新增会话的权限不跟着走」（用户 2026-12-03 报障）。
   * 服务端其实一直跟着走（会话第一行就落了那一档、动作照拦），错的只是空桌面上这颗胶囊。 */
  var cfgPermDefault = 'full';
  /** 灌一次默认档。空桌面上没有会话自己那一档，就立刻按它重画（保存设置后要当场变，不等重开窗口）。 */
  function setPermDefault(raw) {
    cfgPermDefault = PERMISSION_IDS.indexOf(raw) >= 0 ? raw : 'full';
    if (!state.sessionId) {
      state.permission = cfgPermDefault;
      renderPermChip();
    }
  }
  function loadPermDefault() {
    api('/api/config').then(function (res) { return res.json(); })
      .then(function (data) { setPermDefault(data && data.permissionDefault); })
      .catch(function () {});
  }

  function permModeNow() {
    return PERMISSION_IDS.indexOf(state.permission) >= 0 ? state.permission : 'full';
  }

  function renderPermChip() {
    var chip = $('#permChip');
    if (!chip) return;
    var mode = permModeNow();
    chip.setAttribute('data-mode', mode);
    $('#permChipName').textContent = PERMISSION_LABEL[mode];
    chip.title = '操作权限：' + PERMISSION_LABEL[mode] + '；只换这条会话，下一步就生效';
  }

  function closePermMenu() {
    var menu = $('#permMenu');
    if (menu) menu.hidden = true;
    var chip = $('#permChip');
    if (chip) { chip.classList.remove('on'); chip.setAttribute('aria-expanded', 'false'); }
  }

  function renderPermMenu() {
    var menu = $('#permMenu');
    if (!menu) return;
    var mode = permModeNow();
    var html = '';
    PERMISSION_IDS.forEach(function (id) {
      html += '<button type="button" class="mm-item' + (id === mode ? ' cur' : '') + '" role="menuitemradio"'
        + ' aria-checked="' + (id === mode ? 'true' : 'false') + '" data-perm="' + id + '">'
        + '<span class="mm-name">' + esc(PERMISSION_LABEL[id]) + '</span>'
        + (id === mode ? '<span class="mm-check">✓</span>' : '') + '</button>';
    });
    menu.innerHTML = html;
  }

  function openPermMenu() {
    var menu = $('#permMenu');
    if (!menu) return;
    if (!menu.hidden) { closePermMenu(); return; }
    closeModelMenu();
    renderPermMenu();
    menu.hidden = false;
    var chip = $('#permChip');
    chip.classList.add('on');
    chip.setAttribute('aria-expanded', 'true');
  }

  /** 落一档：服务端写一条 permission 事件；成功后就地改界面（不等下一轮）。 */
  async function setPermissionMode(mode) {
    if (!state.sessionId) {
      // 还没会话：先只改眼前这份 + 记着，等第一条消息建会话时由服务端按默认档钉。
      // 不假装存上了 —— 提示一句，别让人以为切了整条会话。
      state.permission = PERMISSION_IDS.indexOf(mode) >= 0 ? mode : 'full';
      state.permissionIntent = state.permission;
      renderPermChip();
      flashHint('这条会话还没发过消息：已按「' + PERMISSION_LABEL[permModeNow()] + '」记着，发第一句时生效');
      closePermMenu();
      return;
    }
    try {
      var res = await api('/api/permission', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, mode: mode }) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      state.permission = data.permission || mode;
      renderPermChip();
      closePermMenu();
      flashHint('操作权限已切到「' + PERMISSION_LABEL[permModeNow()] + '」，下一步就生效');
    } catch (e) {
      renderPermMenu();
      var note = $('#permMenu .mm-note.mm-warn');
      if (!note) {
        note = document.createElement('div');
        note.className = 'mm-note mm-warn';
        $('#permMenu').appendChild(note);
      }
      note.textContent = (e && e.message) || String(e);
    }
  }

  /** 出错 / 回执那一行（三个视图共用，贴在底部）。 */
  function menuNotice() {    if (!modelSwitch.notice) return '';
    return '<div class="mm-note' + (modelSwitch.noticeKind === 'warn' ? ' mm-warn' : '') + '">' + esc(modelSwitch.notice) + '</div>';
  }

  /**
   * 画浮层。view：
   *   root   —— 第一层，两行「模型 / 推理等级」（照 DSH 那张面板）
   *   model  —— 型号清单（按套分组，组标题是服务商名，当前项贴右打勾）
   *   effort —— 推理等级四档（Off / Low / High / Max）
   */
  function renderModelMenu(data) {
    if (data) modelSwitch.data = data;
    var menu = $('#modelMenu');
    if (!menu) return;
    var d = modelSwitch.data || {};
    if (modelSwitch.view === 'model') { menu.innerHTML = renderModelList(d); return; }
    if (modelSwitch.view === 'effort') { menu.innerHTML = renderEffortList(d); return; }
    menu.innerHTML = renderMenuRoot(d);
  }

  function renderMenuRoot(d) {
    var modelText = d.kind === 'free'
      ? '免费池 · ' + (d.freeModel ? d.freeModel : '自动轮换')
      : (d.model || '还没选');
    var html = '<button type="button" class="mm-row" role="menuitem" data-mm="model">'
      + '<span class="mm-row-k">模型</span>'
      + '<span class="mm-row-v">' + esc(modelText) + '</span>'
      + '<span class="mm-chev">›</span></button>';
    // 2026-11-27：这个模型没有可调的档（目录/内置声明为空）就不画这一行 —— 别给用户一个假菜单
    var choices = Array.isArray(d.effortChoices) ? d.effortChoices : EFFORT_OPTIONS.map(function (o) { return { id: o.v, name: o.t }; });
    if (choices.length) {
      html += '<button type="button" class="mm-row" role="menuitem" data-mm="effort">'
        + '<span class="mm-row-k">推理等级</span>'
        + '<span class="mm-row-v">' + esc(effortLabel(d.reasoningEffort, choices)) + '</span>'
        + '<span class="mm-chev">›</span></button>';
    }
    return html + menuNotice();
  }

  function renderModelList(d) {
    var groups = modelGroups(d);
    var html = '<button type="button" class="mm-back" role="menuitem" data-mm="back">‹ 模型</button>';
    if (!groups.length) {
      html += '<div class="mm-note">还没配过模型 —— 打开「设置 → AI 模型配置」填一家。</div>';
    }
    // 0.84.5（用户 2026-11-19：「只显示已配置KEY的，然后默认折叠起来」）：
    //   ① 没填 key 的那几套不列 —— 点进去也只有 401，纯噪音；本机地址（Ollama / LM Studio）本来不要 key，照留；
    //      当前生效那一套**永远留着**，不然人会以为自己的配置丢了。
    //   ② 每组默认**收起**，组标题上直接写这一组现在用的是哪个型号；点标题才展开 —— 21 个型号一屏列不完。
    var hidden = 0;
    groups.forEach(function (group) {
      if (group.hasKey === false && !group.local && !group.current) { hidden += 1; return; }
      var open = Boolean(modelSwitch.open && modelSwitch.open[group.id]);
      var currentModel = group.kind === 'free' ? (group.poolModel || 'auto') : String(d.model || '');
      var suffix = '';
      if (group.hasKey === false && !group.local) {
        // 只有「当前那套却没 key」才走到这里（没 key 的别套已经藏了）：照旧标红，别让人以为配好了
        suffix = group.kind === 'free'
          ? ' · <span class="mm-nokey">免费额度里还没填 key</span>'
          : ' · <span class="mm-nokey">没填 key（去设置里填）</span>';
      }
      html += '<button type="button" class="mm-group" role="menuitem" aria-expanded="' + (open ? 'true' : 'false') + '"'
        + ' data-mm="group" data-gid="' + esc(group.id) + '">'
        + '<span class="mm-gname">' + esc(group.name) + '</span>' + suffix
        + (group.current ? '<span class="mm-gcur">' + esc(modelLabel(currentModel, group.kind)) + '</span>' : '')
        + '<span class="mm-folding">' + (open ? '▾' : '▸') + '</span></button>';
      if (!open) return;
      if (!group.models.length) {
        html += '<div class="mm-note">这套还没填型号 —— 去「设置 → AI 模型配置」里填。</div>';
        return;
      }
      // 0.100.1（用户「workbuddy 还是选不到啊，只有免费池和 deepseek」）：免费池按出处分节画 ——
      // 「自动」不属于任何一节、永远排最前，其余分「免费额度」和每个 WorkBuddy 账号。
      if (group.kind === 'free' && group.models.indexOf('auto') >= 0) html += modelItemHtml(group, 'auto', currentModel);
      if (group.sections && group.sections.length) {
        group.sections.forEach(function (section) {
          if (!section.models.length) return;
          if (section.label) html += '<div class="mm-sec">' + esc(section.label) + '</div>';
          section.models.forEach(function (id) { html += modelItemHtml(group, id, currentModel); });
        });
      } else {
        group.models.forEach(function (id) {
          if (group.kind === 'free' && id === 'auto') return; // 上面已经画过
          html += modelItemHtml(group, id, currentModel);
        });
      }
    });
    if (hidden) {
      html += '<div class="mm-note">另外 ' + hidden + ' 套还没填 key，没列出来 —— 要填去「设置 → AI 模型配置」。</div>';
    }
    return html + menuNotice();
  }

  /** 菜单里的一项型号（0.100.1：分段渲染要复用同一份按钮结构）。 */
  function modelItemHtml(group, id, currentModel) {
    var cur = group.current && id === currentModel;
    return '<button type="button" class="mm-item' + (cur ? ' cur' : '') + '" role="menuitem"'
      + ' data-model="' + esc(id) + '" data-gid="' + esc(group.id) + '" data-gkind="' + esc(group.kind) + '">'
      + '<span class="mm-name">' + esc(modelLabel(id, group.kind)) + '</span>'
      + '<span class="mm-check">' + (cur ? '✓' : '') + '</span></button>';
  }

  /** 清单里的型号名：免费池的 auto 得说清是「轮换」，不然像个坏值。
      0.100.4（用户要求把菜单里 auto 那项改短）：就写「自动轮换」四个字。 */
  function modelLabel(id, kind) {
    if (kind === 'free' && id === 'auto') return '自动轮换';
    return id;
  }

  function renderEffortList(d) {
    var current = String((d && d.reasoningEffort) || '');
    // 2026-11-27：菜单跟着「这个模型真有哪些档」走（服务端 effortChoices）；老服务端没有就退回四档
    var choices = Array.isArray(d.effortChoices) ? d.effortChoices : EFFORT_OPTIONS.map(function (o) { return { id: o.v, name: o.t }; });
    var html = '<button type="button" class="mm-back" role="menuitem" data-mm="back">‹ 推理等级</button>';
    if (!choices.length) {
      var src = (d.effortAbility && d.effortAbility.source) || '';
      html += '<div class="mm-note">这个模型没有可调的推理等级'
        + (src === 'declared' ? '（接口目录里没给档位）' : '') + ' —— 不用选。' + '</div>';
      return html + menuNotice();
    }
    // 当前值不属于这个模型的档（空串老配置 / 从别的模型带过来的记忆）：单列一行，别让人以为没选中
    var hasCurrent = false;
    for (var k = 0; k < choices.length; k++) if (choices[k].id === current) hasCurrent = true;
    if (!hasCurrent) {
      html += '<button type="button" class="mm-item cur" role="menuitem" data-effort="">'
        + '<span class="mm-name">' + (current ? esc(effortLabel(current, choices)) : '默认（不传这个参数）') + '</span>'
        + '<span class="mm-check">✓</span></button>';
    }
    choices.forEach(function (opt) {
      var cur = opt.id === current;
      html += '<button type="button" class="mm-item' + (cur ? ' cur' : '') + '" role="menuitem"'
        + ' data-effort="' + esc(opt.id) + '">'
        + '<span class="mm-name">' + esc(opt.name || opt.id) + '</span>'
        + '<span class="mm-check">' + (cur ? '✓' : '') + '</span></button>';
    });
    return html + menuNotice();
  }

  /** 点清单里的一项：切到那套 + 那个型号（一次 POST，服务端把地址/key/等级的镜像一起同步）。
      同一套里换型号也走这条 —— 服务端会把型号写回那一套，并把这个型号自己的推理等级带上。 */
  async function switchModel(id, gid, gkind) {
    if (!id || modelSwitch.busy) return;
    modelSwitch.busy = true;
    modelSwitch.notice = '';
    var menu = $('#modelMenu');
    if (menu) {
      var btns = menu.querySelectorAll('[data-model]');
      for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
    }
    try {
      var body = { model: id };
      if (gid) body.profileId = gid;
      // 免费池那一组选的是「池子挑哪个型号」（服务端存进 free.json），不是普通配置的 model。
      var toFree = gkind === 'free'
        || (!gkind && modelSwitch.data && modelSwitch.data.kind === 'free' && !gid);
      if (toFree) body.poolModel = true;
      // 2.0.3：在这条会话里换 = **只换这条会话**（服务端写一行 model 事件，全局默认一个字节不动）。
      // 没有会话（还没发第一句话）就是给「之后新开的会话」定默认。
      if (state.sessionId) body.sessionId = state.sessionId;
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      closeModelMenu();
      modelSwitch.data = data;
      var shown = data.kind === 'free' ? (data.freeModel || '自动') : (data.model || '选模型');
      // 胶囊一次刷新：型号 + 等级（换型号时等级会回到这个型号自己的默认）
      $('#modelChipName').textContent = data.kind === 'free' ? '免费池' : (data.model || '选模型');
      setEffortChip(data.reasoningEffort);
      // 余额卡（0.84.1）：换一套就是换了另一家的 key —— 缓存 60 秒不清，切到 DeepSeek 还挂着
      // 「免费池 · 不查余额」（用户截图「DeepSeek 的余额切换了出不来」）。
      refreshUsageMeta();
      loadHealth();
      var hit = null;
      (data.profiles || []).forEach(function (p) { if (p.id === data.profileId) hit = p; });
      var who = hit ? hit.name + ' · ' : '';
      var scope = state.sessionId ? '只换这条会话' : '之后新开的会话默认用它';
      flashHint('已切到 ' + who + shown + ' · 推理 ' + effortLabel(data.reasoningEffort)
        + ' · ' + scope + (state.running ? ' · 这一轮跑完后生效' : ' · 下一轮对话生效'));
    } catch (e) {
      modelSwitch.notice = '切换失败：' + ((e && e.message) || String(e));
      modelSwitch.noticeKind = 'warn';
    } finally {
      modelSwitch.busy = false;
      if (modelSwitch.data && menu && !menu.hidden) renderModelMenu(modelSwitch.data);
    }
  }

  /** 推理等级：只写 reasoningEffort（服务端同时记进「这个型号」的记忆里），下一轮生效。 */
  async function switchEffort(value) {
    if (modelSwitch.busy) return;
    modelSwitch.busy = true;
    modelSwitch.notice = '';
    try {
      var body = { reasoningEffort: value };
      // 2.0.3：推理等级同样只对这一条会话生效（全局默认在设置页改）。
      if (state.sessionId) body.sessionId = state.sessionId;
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      modelSwitch.data = data;
      closeModelMenu();
      setEffortChip(data.reasoningEffort);
      flashHint('推理等级：' + effortLabel(data.reasoningEffort)
        + ' · ' + (state.sessionId ? '只换这条会话' : '之后新开的会话默认用它')
        + (state.running ? ' · 这一轮跑完后生效' : ' · 下一轮对话生效'));
    } catch (e) {
      modelSwitch.notice = '没改成：' + ((e && e.message) || String(e));
      modelSwitch.noticeKind = 'warn';
    } finally {
      modelSwitch.busy = false;
      if (modelSwitch.data && $('#modelMenu') && !$('#modelMenu').hidden) renderModelMenu(modelSwitch.data);
    }
  }

  /** 输入框提示行上闪一句结果（4 秒后恢复；这期间被 progress / 审批改写就让它赢）。 */
  var hintFlashTimer = null;
  function flashHint(text) {
    var node = $('#hint');
    if (!node) return;
    node.textContent = text;
    clearTimeout(hintFlashTimer);
    hintFlashTimer = setTimeout(function () {
      if (node.textContent !== text) return;
      if (state.running) return;
      node.textContent = IDLE_HINT;
    }, 4000);
  }

  /* ---------------------------------------------------------------- 全局参数（0.26.0）
     摆法照客户 EDI 那套「全局参数」页：一行工具栏（搜索 / 保存 / 重新载入）+ 页签 + 卡片式设置项。
     三件事必须成立：
       ① 每个控件都对应一个真能改的字段（不摆样子）；
       ② 保存不关窗（调完接着看），错误写在页脚不弹 alert；
       ③ 「获取模型」真去问服务商（走服务端，不在浏览器里带 key 跨域）。 */

  var cfgState = { data: null, tab: 'model', clearing: false, profileBusy: false, delArm: '', adding: false, freeMode: false };
  /* 「获取模型」拿到的清单：只在本页有效（换模板或关页就丢）—— 0.34.0 */
  var cfgModelFetched = [];

  /** 推理等级给人看的写法（菜单、设置页、回执共用一套字）。 */
  var EFFORT_TEXT = { '': '默认', low: '低', high: '高', max: '最大', none: '关思考' };

  /**
   * 设置页顶部「已存的模型配置」清单（0.80.0）：一行一套 —— 名字 · 地址 · 型号 · key · 推理等级。
   * 整行可点 = 切到那套（服务端把地址/key/型号/等级一起镜像过去）；
   * 「删」两段确认（第一次点变「确定删」，再点才真删），和工坊那套一致，不用 confirm()。
   */
  function renderCfgProfiles(data) {
    var box = $('#cfgProfiles');
    if (!box) return;
    var list = (data && data.profiles) || [];
    var countNode = $('#cfgProfileCount');
    if (countNode) countNode.textContent = list.length ? '（' + list.length + '/' + (data.profilesMax || 12) + '）' : '';
    if (!list.length) {
      box.innerHTML = '<div class="p-empty">还没添加过。点下面的「＋ 添加模型提供商」，挑一家、填好，'
        + '它就会出现在这里；聊天输入框旁点一下就能整套切过去。</div>';
      cfgRenderAddState();
      return;
    }
    var html = '';
    list.forEach(function (p) {
      var cur = p.id === data.profileId;
      var eff = EFFORT_TEXT[p.effort || ''] || '';
      // 免费池（0.82.4）：没有自己的地址和 key，别把空地址画成「 · 没填型号」、把 key 画成「没 key」。
      var isFree = p.kind === 'free';
      var metaText = isFree
        ? '免费池 · ' + (data.freeModel ? data.freeModel : '自动轮换')
        : (String(p.baseUrl || '').replace(/^https?:\/\//, '') + ' · ' + (p.model || '没填型号'));
      var keyText = isFree
        ? (p.hasKey ? '有可用源' : '还没填 key')
        : (p.hasKey ? 'key ' + p.apiKeyMasked : '没 key');
      html += '<div class="p-row' + (cur ? ' cur' : '') + '" data-pid="' + esc(p.id) + '"'
        + ' title="' + (cur ? '当前正在用；点它打开这扇配置窗' : '点这一行切到这套，并打开它的配置窗') + '">'
        + '<span class="p-dot"></span>'
        + '<span class="p-name">' + esc(p.name) + '</span>'
        + '<span class="p-meta">' + esc(metaText) + '</span>'
        + (eff && eff !== '默认' ? '<span class="p-eff">推理' + esc(eff) + '</span>' : '')
        + '<span class="p-key">' + esc(keyText) + '</span>'
        + (cur ? '<span class="p-cur">当前</span>' : '')
        + '<button class="erp-link" type="button" data-pdel="' + esc(p.id) + '">删</button>'
        + '</div>';
    });
    box.innerHTML = html;
    cfgRenderAddState();
  }

  /* ---------------------------------------------------------------- 模型配置窗（0.85.2）
     用户 2026-11-19 圈着「模型」清单与「＋ 添加模型提供商」说「这个修改改成弹出窗。不要混在当前界面了。」
     地址 / 型号 / key / 超时 / 推理等级这张表从设置页整块搬进一扇独立的窗（跟「连接金蝶云星空」
     「自定义连接器」同一套 .erp-mask > .erp-edit：可拖、可缩、记大小）。清单仍留在设置页：
     点一行 = 切到那套并开这扇窗；虚线按钮 = 添加，先在窗里挑一家服务商。 */
  var cfgDlg = { open: false };

  /** 开窗。kind: 'edit'（编辑当前那套，detail = 名字）/ 'add'（添加，先摊服务商清单）。 */
  function cfgShowModelDlg(kind, detail) {
    var mask = $('#modelMask');
    if (!mask) return;
    var adding = kind === 'add';
    $('#modelDlgTitle').textContent = adding ? '添加模型提供商' : '模型配置';
    $('#modelDlgSub').textContent = detail ? String(detail) : '';
    var picker = $('#cfgProfilePicker');
    if (picker) {
      if (adding) cfgRenderProfilePicker();
      picker.classList.toggle('hidden', !adding);
    }
    var note = $('#modelDlgNotice');
    if (note) { note.className = 'notice'; note.textContent = ''; }
    mask.classList.remove('hidden');
    cfgDlg.open = true;
    cfgRenderEditor();
    dlgShow($('#modelEdit'), 'modelEdit');
  }

  /**
   * 关窗。opts.quiet = 跟着设置页一起关（不提示、不回填）；opts.keepForm = 刚保存成功（表单就是最新值）。
   * 默认关法 = 当作「不保存」：半改的值不能留在表单里，否则下一次页头「保存」会顺手把它存进去。
   */
  function cfgCloseModelDlg(opts) {
    opts = opts || {};
    var mask = $('#modelMask');
    if (!mask) return;
    var wasAdding = cfgState.adding;
    var wasOpen = !mask.classList.contains('hidden');
    mask.classList.add('hidden');
    cfgDlg.open = false;
    cfgState.adding = false;
    var picker = $('#cfgProfilePicker');
    if (picker) picker.classList.add('hidden');
    if (opts.quiet || !wasOpen) return;
    if (!opts.keepForm && cfgState.data) fillCfgModelForm(cfgState.data);
    cfgRenderAddState();
    if (wasAdding) cfgSetNotice('取消添加了，什么都没存');
  }

  /** 窗里的表单：挑服务商那一步收着，挑完（或编辑某套）才摊开。 */
  function cfgRenderEditor() {
    var box = $('#cfgEditor');
    if (!box) return;
    var picker = $('#cfgProfilePicker');
    var picking = Boolean(picker && !picker.classList.contains('hidden'));
    box.classList.toggle('hidden', picking);
    // 还在挑服务商时把「保存」按住（0.85.2）：这时表单是收着的，按下去存的会是上一套的值 ——
    // 清单里就多出一行跟原来一样的。挑完一家（cfgBeginAdd）表单摊开，这颗才活。
    var saveBtn = $('#modelDlgSave');
    if (saveBtn) saveBtn.disabled = picking;
  }

  /**
   * 免费池模式（0.85.1）：当前那套的 kind = free 时，底下这张表单不该再摆「服务商模板 / 地址 / 型号 / key」——
   * 那四行是普通 API 那套的字段，免费池没有自己的地址和 key（存的是空串，readConfig 还会拿 DeepSeek 默认地址补上，
   * 于是点「免费池」跳出的是一张 DeepSeek 空表单，用户截图问「为什么跳出来的也是填写 deepseek 的页面？」）。
   * 免费池只用两样东西：推理等级 / 调用超时（这两行照留），外加一句「去免费额度配」。
   */
  function cfgFreeMode(on) {
    cfgState.freeMode = on === true;
    var note = $('#cfgFreeNote');
    if (note) note.classList.toggle('hidden', !cfgState.freeMode);
    var rows = document.querySelectorAll('#cfgEditor .cfg-api-row');
    for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('hidden', cfgState.freeMode);
  }

  /**
   * 添加中的界面态（0.82.1，照 DSH）：清单底下那颗「＋ 添加模型提供商」收起来，
   * 换成一行「正在添加：X —— 填好点保存」+ 取消；不在添加时反过来。
   */
  function cfgRenderAddState() {
    var hint = $('#cfgAddHint');
    var addBtn = $('#cfgProfileAdd');
    var picker = $('#cfgProfilePicker');
    if (!hint) return;
    if (picker) picker.classList.add('hidden');
    if (cfgState.adding) {
      var name = $('#cfgPreset').value;
      // 0.85.2：这句跟页脚回执挨在一起（一个在窗头、一个在窗脚），别把「怎么填、怎么存」说两遍
      $('#cfgAddName').textContent = '正在添加：' + (name || '自定义');
      hint.classList.remove('hidden');
      if (addBtn) addBtn.classList.add('hidden');
      return;
    }
    hint.classList.add('hidden');
    if (addBtn) {
      addBtn.classList.remove('hidden');
      var list = (cfgState.data && cfgState.data.profiles) || [];
      addBtn.disabled = list.length >= ((cfgState.data && cfgState.data.profilesMax) || 12);
    }
  }

  /** 服务商清单（DSH 那颗「＋ 添加模型提供商」点开就是它）：自定义在最前，其余是模板表。 */
  function cfgRenderProfilePicker() {
    var box = $('#cfgProfilePicker');
    if (!box) return;
    var list = (cfgState.data && cfgState.data.presets) || [];
    var html = '<div class="p-row" data-pick=""><span class="p-dot"></span>'
      + '<span class="p-name">自定义</span><span class="p-meta">自己填地址和模型名</span></div>';
    list.forEach(function (p) {
      html += '<div class="p-row" data-pick="' + esc(p.name) + '" title="' + esc(p.note || p.baseUrl) + '">'
        + '<span class="p-dot"></span><span class="p-name">' + esc(p.name) + '</span>'
        + '<span class="p-meta">' + esc(String(p.baseUrl || '').replace(/^https?:\/\//, '')) + '</span></div>';
    });
    box.innerHTML = html;
  }

  /** 点「＋ 添加模型提供商」：开窗、先摊一张服务商清单（挑完才动表单，点错不算）。 */
  function cfgToggleProfilePicker() {
    if (cfgDlg.open) {
      // 已经开着（不太可能点到，遮罩盖着设置页）：收起清单 = 回到编辑那张表
      var picker = $('#cfgProfilePicker');
      if (picker) picker.classList.add('hidden');
      cfgRenderEditor();
      return;
    }
    cfgState.adding = false;
    cfgShowModelDlg('add');
    cfgSetNotice('挑一家服务商；挑完在窗里把它填好，点「保存」才落成清单里的一行');
  }

  /** 挑中一家 = 表单变成这一家的空白编辑器；还不落盘，点「保存」才建。 */
  function cfgBeginAdd(name) {
    if (!cfgState.data) return;
    cfgState.adding = true;
    cfgState.clearing = false;
    cfgState.delArm = '';
    // 添加的是一套普通 API 配置：把免费池那套收起来的四行放回来
    cfgFreeMode(false);
    $('#cfgPreset').value = name || '';
    $('#cfgBase').value = '';
    $('#cfgModel').value = '';
    $('#cfgKey').value = '';
    $('#cfgKeyEdit').classList.remove('hidden');
    // 等级默认 high（2026-11-19 用户定的口径：默认就是 high）
    resetCfgEffortStatic();
    $('#cfgEffort').value = 'high';
    cfgModelFetched = [];
    $('#cfgModelWarn').classList.add('hidden');
    $('#cfgModelsHint').classList.add('hidden');
    cfgRebuildModelPick();
    cfgPresetChanged();
    // 徽标是「当前那套」的 key，添加时不该拿它冒充这一套的
    $('#cfgKeyBadge').className = 'erp-badge none';
    $('#cfgKeyText').textContent = '给这一套填 key（本机地址可不填）';
    cfgRenderAddState();
    if (name) $('#cfgKey').focus();
    else $('#cfgBase').focus();
    cfgRenderEditor();
    cfgSetNotice('正在添加「' + (name || '自定义') + '」：填好点「保存」，它就出现在上面的清单里');
  }

  /** 取消添加：关窗，表单回到当前那套，什么都不落盘。 */
  function cfgCancelAdd() {
    cfgCloseModelDlg();
  }

  /** 切到清单里的某一套（地址 / key / 型号 / 推理等级一起换），并开窗编辑它。 */
  async function cfgUseProfile(id) {
    if (!id || cfgState.profileBusy) return;
    if (cfgState.adding) { cfgState.adding = false; cfgRenderAddState(); }
    cfgState.profileBusy = true;
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify({ profileId: id }) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      cfgState.data = data;
      cfgState.delArm = '';
      fillCfgModelForm(data);
      renderCfgProfiles(data);
      var hit = null;
      (data.profiles || []).forEach(function (p) { if (p.id === data.profileId) hit = p; });
      cfgSetNotice('已切到「' + (hit ? hit.name : '这套') + '」· '
        + (data.kind === 'free' ? '自动轮换' : data.model)
        + ' · 之后新开的会话默认用它（老会话各用各的；当前这条要换就在输入框旁的模型胶囊里切）', 'ok');
      // 点一行 = 切过去 + 打开这扇窗改它（0.85.2：窗里改，别再摊在设置页里）
      cfgShowModelDlg('edit', hit ? hit.name : '');
      // 2.0.3：设置页改的是**新会话的默认**，当前这条会话钉着自己那份 ——
      // 顶栏 / 胶囊按**当前会话**重刷，别让设置页一改就把胶囊带跑。
      refreshUsageMeta();
      loadHealth();
    } catch (e) {
      cfgSetNotice('没切过去：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      cfgState.profileBusy = false;
    }
  }

  /** 删一套（两段确认）。删的正好是当前那套时，顶层设置原样保留，只是不再属于任何一套。 */
  async function cfgDeleteProfile(id) {
    if (!id || cfgState.profileBusy) return;
    if (cfgState.delArm !== id) {
      cfgState.delArm = id;
      var row = $('#cfgProfiles .p-row[data-pid="' + id + '"]');
      var btn = row ? row.querySelector('[data-pdel]') : null;
      if (btn) btn.textContent = '确定删';
      cfgSetNotice('再点一次「确定删」就删掉这套（只删这一条配置，不动当前正在用的设置）', '');
      return;
    }
    cfgState.delArm = '';
    cfgState.profileBusy = true;
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify({ removeProfileId: id }) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      cfgState.data = data;
      fillCfgModelForm(data);
      renderCfgProfiles(data);
      cfgSetNotice('删掉了这套', 'ok');
    } catch (e) {
      cfgSetNotice('没删成：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      cfgState.profileBusy = false;
    }
  }

  /* ---------------------------------------------------------------- 免费额度（0.82.0）
     服务端 GET/POST /api/free；key 只进服务端（加密落 data\free.json），页面只见打码。
     这一页只做四件事：填 / 清 key、开关、排序、试一家；「用免费池」= 把当前生效配置切成池子那套。
     试一下 / 用免费池都会改服务端状态，所以按钮点完一律以服务端回的那份 view 重画（别在本地猜）。 */
  // busy 是**在飞的动作数**（不是开关）：2026-11-19 起「填 key 保存」允许跟别的动作并行（用户在跑着的
  // 「试一下」最多能挂 30 秒，那时候点保存以前什么都不发生），并行时计数才不会被谁提前清零。
  var freeState = { view: null, busy: 0, saving: false, editing: '', wb: null, wbPoll: null, showAll: false, pick: '', wbPick: '' };

  /** 冷却到几点（只到分钟，够人看懂就行）。 */
  function freeClock(ms) {
    var d = new Date(Number(ms) || 0);
    var h = String(d.getHours());
    var m = String(d.getMinutes());
    return (h.length < 2 ? '0' + h : h) + ':' + (m.length < 2 ? '0' + m : m);
  }

  /* ── 型号勾选（1.1.7）────────────────────────────────────────────────────────
     用户拿着两张截图点单：「这个地方加个勾选，这个地方只显示已经勾选的模型。」
     左边 = 设置 → 免费额度里那一串型号；右边 = 聊天输入框旁的模型菜单。
     所以勾选在设置页（每家免费源 / 每个 WorkBuddy 账号各一份），聊天菜单只列勾中的。
     口径：picked 不是数组 = 没配过（全显示，老配置照旧）；数组 = 只显示勾中的（空数组 = 一个都不显示）。
     它是**显示用的白名单**：勾掉不影响池子「自动」时用这一家，只是聊天里点不到它。 */
  function pickedOf(entity) {
    if (Array.isArray(entity && entity.picked)) return entity.picked;
    return (entity && entity.models) || [];
  }

  /** 那颗按钮上的字：没配过就只写「模型」，配过写成「模型 3/17」（1.1.8 用户指着这颗按钮：「改成模型。」）。 */
  function pickedTag(entity) {
    var all = (entity && entity.models) || [];
    if (!Array.isArray(entity && entity.picked)) return '模型';
    return '模型 ' + entity.picked.length + '/' + all.length;
  }

  function pickedPanelHtml(entity) {
    var on = pickedOf(entity);
    var html = '';
    ((entity && entity.models) || []).forEach(function (id) {
      html += '<label class="pick-item"><input type="checkbox" data-pick="' + esc(id) + '"'
        + (on.indexOf(id) >= 0 ? ' checked' : '') + '>' + esc(id) + '</label>';
    });
    return html + '<span class="pick-acts">'
      + '<button class="erp-link" type="button" data-pickall="1">全选</button>'
      + '<button class="erp-link" type="button" data-pickall="0">清空</button></span>';
  }

  /** 面板里现在勾了哪些（按目录顺序）—— 每次改都把整份发上去，服务端只收它认得的。 */
  // 免费源声明档位（2026-11-27 P1）：下拉只有几种常见组合，空 = 不发（免费池默认口径）
  function sourceEffortValue(s) {
    var list = s && s.reasoning && Array.isArray(s.reasoning.efforts) ? s.reasoning.efforts : [];
    if (!list.length) return '';
    if (list.length === 4) return 'none,low,high,max';
    if (list.length === 3 && list.indexOf('low') >= 0) return 'low,high,max';
    if (list.length === 2) return 'low,high';
    return list[0];
  }

  function sourceEffortOptions(s) {
    var cur = sourceEffortValue(s);
    var combos = [
      ['', '不发档位（默认）'],
      ['low', '只有低'],
      ['high', '只有高'],
      ['low,high', '低 · 高'],
      ['low,high,max', '低 · 高 · 最大'],
      ['none,low,high,max', '四档（含关思考）']
    ];
    return combos.map(function (one) {
      return '<option value="' + one[0] + '"' + (one[0] === cur ? ' selected' : '') + '>' + one[1] + '</option>';
    }).join('');
  }

  function pickChecked(row) {
    var out = [];
    var boxes = row ? row.querySelectorAll('[data-pick]') : [];
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(boxes[i].getAttribute('data-pick'));
    return out;
  }

  function freeRender(data) {
    if (data && data.sources) freeState.view = data;
    var view = freeState.view || { sources: [], enabled: true, ready: 0 };
    var box = $('#freeList');
    if (!box) return;
    $('#freePoolOn').checked = view.enabled !== false;
    var sum = $('#freeSummary');
    if (sum) sum.textContent = '（可用 ' + (view.ready || 0) + ' 家 / 共 ' + (view.sources || []).length + ' 家）';
    var html = '';
    // 0.84.5（用户 2026-11-19：「只显示已配置KEY的，然后默认折叠起来」）：
    // 这一页只先列**配了 key 的那几家**（真参与轮换的），没 key 的收进下面一行「另外 N 家」，
    // 点那行才展开 —— 8 家全铺出来时，真正在用的 3 家被 5 行「没 key」淹了。
    var showAll = freeState.showAll === true;
    var hiddenRows = 0;
    var keyless = 0;
    (view.sources || []).forEach(function (s) {
      if (!s.hasKey) keyless += 1;
      var visible = s.hasKey || showAll || freeState.editing === s.id;
      if (!visible) { hiddenRows += 1; return; }
      var editing = freeState.editing === s.id;
      var picking = freeState.pick === s.id;
      var keyText;
      if (!s.hasKey) keyText = s.keyBroken ? 'key 解不开（重新填）' : '没 key';
      else if (s.cooling) keyText = '冷却到 ' + freeClock(s.cooldownUntil);
      else keyText = 'key ' + s.keyMasked;
      html += '<div class="p-row' + (s.enabled ? '' : ' off') + (editing || picking ? ' free-editing' : '') + '"'
        + ' data-fid="' + esc(s.id) + '" title="' + esc(s.lastError || s.freeNote ? withDot('上次失败：' + (s.lastError || s.freeNote)) : '') + '">'
        + '<span class="p-dot"></span>'
        + '<span class="p-name">' + esc(s.label) + '</span>'
        + '<span class="p-meta">' + esc(s.freeNote) + '</span>'
        + '<span class="p-key">' + esc(keyText) + '</span>'
        + '<button class="erp-link" type="button" data-fact="key">' + (s.hasKey ? '换 key' : '填 key') + '</button>'
        + (s.hasKey ? '<button class="erp-link" type="button" data-fact="clear">清掉</button>' : '')
        + '<button class="erp-link" type="button" data-fact="test">试一下</button>'
        + '<button class="erp-link" type="button" data-fact="up" title="往前排">↑</button>'
        + '<button class="erp-link" type="button" data-fact="down" title="往后排">↓</button>'
        + '<label class="free-check" title="这家服务参与轮换。"><input type="checkbox" data-fact="on"'
        + (s.enabled ? ' checked' : '') + '></label>'
        + '<button class="erp-link" type="button" data-fact="copy" title="' + esc(s.keyPage) + '">取 key 地址</button>'
        + '<button class="erp-link' + (picking ? ' on' : '') + '" type="button" data-fact="pick"'
        + ' title="聊天里的模型菜单只列勾中的模型（不影响轮换）">' + pickedTag(s) + '</button>'
        + '<select class="free-effort" data-fact="effort"'
        + ' title="这家接口支持哪些推理档位。免费源都没实测过，默认不发；确认支持再选（选错会被 400 拒，之后自动不再发）">'
        + sourceEffortOptions(s) + '</select>'
        + (editing
          ? '<div class="free-edit"><input type="password" id="freeKeyInput" placeholder="把 key 贴在这里（sk-…）"'
            + ' autocomplete="off" spellcheck="false"><button class="erp-mini" type="button" data-fact="save">保存</button>'
            + '<button class="erp-mini" type="button" data-fact="cancel">取消</button></div>'
          : '')
        + (picking ? '<div class="free-edit pick-panel">' + pickedPanelHtml(s) + '</div>' : '')
        + '</div>';
    });
    if (hiddenRows || (showAll && keyless)) {
      html += '<button class="erp-link free-more" type="button" data-fact="more">'
        + (showAll ? '▾ 收起未填Key模型' : '▸ 展开未填Key模型')
        + '</button>';
    }
    if (!html) html = '<div class="p-empty">没有可配的免费源 —— 目录写在代码里（src\\free\\sources.mjs）。</div>';
    box.innerHTML = html;
    if (freeState.editing) {
      var input = $('#freeKeyInput');
      if (input) input.focus();
    }
    // 免费 key 与 WorkBuddy 账号在同一页、同一份响应里；这里一起画，切页/动作后都不会一半新一半旧。
    wbRender(data && data.workbuddy ? data.workbuddy : null);
  }

  async function freeLoad() {
    try {
      var res = await api('/api/free');
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      freeRender(data);
    } catch (e) {
      cfgSetNotice('免费额度没读到：' + (e && e.message ? e.message : e), 'bad');
    }
  }

  /**
   * 发一个动作，服务端回的 view 直接重画；「用免费池」还要把设置页表单跟着换过去。
   *
   * opts.force：不走「忙就挡」那道闸（2026-11-19 用户那条）。填 key 是独立的一次写，别的动作在跑也该照发。
   * 忙的时候**不许再静默丢掉点击**（用户 2026-11-19：「这个保存按钮有的时候按了不起效果」）——
   * 挡下来就当场说一句，人知道是"在等上一个"，不是按钮坏了。
   */
  async function freeAction(action, payload, opts) {
    var force = Boolean(opts && opts.force);
    if (freeState.busy > 0 && !force) {
      cfgSetNotice('上一个动作还没回来（「试一下」最多要等 30 秒）—— 稍等一下再按', 'warn');
      return null;
    }
    freeState.busy += 1;
    try {
      var body = { action: action };
      for (var k in (payload || {})) body[k] = payload[k];
      var res = await api('/api/free', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
      if (action === 'use') {
        cfgState.data = data.config;
        fillCfgModelForm(data.config);
        renderCfgProfiles(data.config);
        cfgSetNotice('已切到「免费池」—— 聊天从下一轮起按顺序用各家免费源', 'ok');
        refreshUsageMeta();
        loadHealth();
      } else if (action === 'test') {
        cfgSetNotice('「' + (payload && payload.label ? payload.label : '这一家') + '」通了：'
          + data.ms + ' 毫秒，回话「' + (data.reply || '') + '」', 'ok');
      }
      freeRender(data);
      return data;
    } catch (e) {
      cfgSetNotice('操作失败：' + (e && e.message ? e.message : e), 'bad');
      return null;
    } finally {
      freeState.busy = Math.max(0, freeState.busy - 1);
    }
  }

  /**
   * 把填 key 那一行收起来存掉（回车和「保存」都走这里）。
   *
   * 2026-11-19 两条口径（用户：「保存按钮有的时候按了不起效果」）：
   *   ① 不被别的动作挡住 —— 带 force 发，界面上立刻变「保存中…」并按住那颗按钮（有反馈 ≠ 没反应）；
   *   ② **没存成要把输入框和刚贴的值还回来** —— 以前失败时 editing 已经清空、下一次重画就把输入框
   *      收掉，人以为"按了没效果"，还得重新贴一遍 key。
   */
  async function freeSaveKey(id) {
    var input = $('#freeKeyInput');
    var value = input ? String(input.value || '').trim() : '';
    if (!value) {
      cfgSetNotice('先贴一下 key 再保存；要清掉请按「清掉」', 'warn');
      return;
    }
    if (freeState.saving) return; // 同一颗按钮别重复提交；上一次的结果马上会重画
    freeState.saving = true;
    var btn = input && input.parentNode ? input.parentNode.querySelector('[data-fact="save"]') : null;
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    freeState.editing = '';
    var data = await freeAction('key', { id: id, apiKey: value }, { force: true });
    freeState.saving = false;
    if (!data) {
      // 没成：DOM 还停在那一行就地还回去；已经被别的动作重画掉了就重开这一行、把值填回去
      freeState.editing = id;
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = '保存';
        return;
      }
      freeRender();
      var again = $('#freeKeyInput');
      if (again) { again.value = value; again.focus(); }
      return;
    }
    var hit = (data.sources || []).filter(function (s) { return s.id === id; })[0];
    cfgSetNotice('「' + (hit ? hit.label : id) + '」的 key 存好了（加密存在本机）—— 点「试一下」验一遍', 'ok');
  }

  function freeClick(event) {
    // 型号面板里的「全选 / 清空」（1.1.7）：它们不是 [data-fact]，得先于动判定处理
    var all = event.target.closest ? event.target.closest('[data-pickall]') : null;
    if (all) {
      var prow = all.closest ? all.closest('[data-fid]') : null;
      if (!prow) return;
      var on = all.getAttribute('data-pickall') === '1';
      var boxes = prow.querySelectorAll('[data-pick]');
      for (var i = 0; i < boxes.length; i++) boxes[i].checked = on;
      freeAction('pick', { id: prow.getAttribute('data-fid'), models: pickChecked(prow) }, { force: true });
      return;
    }
    var btn = event.target.closest ? event.target.closest('[data-fact]') : null;
    if (!btn || btn.tagName === 'INPUT') return;
    var fact = btn.getAttribute('data-fact');
    // 「另外 N 家没填 key —— 展开」那颗（0.84.5）：不在任何一家的行里，得先于 row 判定处理
    if (fact === 'more') {
      freeState.showAll = freeState.showAll !== true;
      freeRender();
      return;
    }
    var row = btn.closest ? btn.closest('[data-fid]') : null;
    var id = row ? row.getAttribute('data-fid') : '';
    if (!id) return;
    var source = null;
    ((freeState.view && freeState.view.sources) || []).forEach(function (s) { if (s.id === id) source = s; });
    if (fact === 'key') { freeState.editing = id; freeState.pick = ''; freeRender(); return; }
    if (fact === 'pick') { freeState.pick = freeState.pick === id ? '' : id; freeState.editing = ''; freeRender(); return; }
    if (fact === 'cancel') { freeState.editing = ''; freeRender(); return; }
    if (fact === 'save') { freeSaveKey(id); return; }
    if (fact === 'clear') { freeState.editing = ''; freeAction('key', { id: id, apiKey: '' }); return; }
    if (fact === 'test') {
      cfgSetNotice('正在试「' + (source ? source.label : id) + '」……', '');
      freeAction('test', { id: id, label: source ? source.label : id });
      return;
    }
    if (fact === 'up') { freeAction('move', { id: id, delta: -1 }); return; }
    if (fact === 'down') { freeAction('move', { id: id, delta: 1 }); return; }
    if (fact === 'copy') {
      var url = source ? source.keyPage : '';
      if (!url) return;
      var done = function () { cfgSetNotice('取 key 的地址已复制：' + url, 'ok'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { cfgSetNotice('复制不了，地址是：' + url, 'warn'); });
      } else cfgSetNotice('地址：' + url, '');
    }
  }

  function freeToggle(event) {
    var box = event.target;
    if (!box || !box.getAttribute) return;
    // 型号勾选（1.1.7）：改一格就把整份勾选发上去（服务端只收它认得的、按目录顺序落盘）
    if (box.getAttribute('data-pick')) {
      var pickedRow = box.closest ? box.closest('[data-fid]') : null;
      if (!pickedRow) return;
      freeAction('pick', { id: pickedRow.getAttribute('data-fid'), models: pickChecked(pickedRow) }, { force: true });
      return;
    }
    // 推理档位声明（2026-11-27 P1）：空值 = 删掉声明（回到「这家不发」）
    if (box.getAttribute('data-fact') === 'effort') {
      var effortRow = box.closest ? box.closest('[data-fid]') : null;
      if (!effortRow) return;
      var pickedEfforts = String(box.value || '').split(',').filter(function (v) { return v; });
      freeAction('reasoning', { id: effortRow.getAttribute('data-fid'), efforts: pickedEfforts });
      return;
    }
    if (box.getAttribute('data-fact') !== 'on') return;
    var row = box.closest ? box.closest('[data-fid]') : null;
    if (!row) return;
    freeAction('toggle', { id: row.getAttribute('data-fid'), enabled: box.checked });
  }

  /* ── WorkBuddy 账号（0.82.0）：登录 / 测一下 / 签到 / 排序 / 型号 ──────────────────
     登录是"申请 → 浏览器里登 → 轮询"三段：浏览器那一屏是人家的，我们只轮询自己这个 state，
     所以不用把主请求挂住 5 分钟，关掉设置页也不会留下死连接。 */
  function wbRender(wb) {
    if (wb) freeState.wb = wb;
    var view = freeState.wb || { enabled: false, accounts: [] };
    var box = $('#wbList');
    if (!box) return;
    if ($('#wbOn')) $('#wbOn').checked = view.enabled === true;
    var list = view.accounts || [];
    var ready = list.filter(function (a) { return a.enabled && !a.needsLogin && !a.cooling; }).length;
    var sum = $('#wbSummary');
    if (sum) sum.textContent = list.length ? '（可用 ' + ready + ' 个 / 共 ' + list.length + ' 个）' : '';
    var html = '';
    list.forEach(function (a) {
      var state;
      if (a.needsLogin) state = '登录失效，请重新登录';
      else if (a.cooling) state = '冷却到 ' + freeClock(a.cooldownUntil);
      else if (a.expired) state = '登录过期（点「测一下」续期）';
      else state = a.expiresAt ? '登录有效到 ' + freeClock(a.expiresAt) : '已登录';
      // 1.1.7：型号不再用下拉单选，改成「勾选哪些型号」——聊天里的菜单只列勾中的（用户截图点单）
      var picking = freeState.wbPick === a.id;
      html += '<div class="p-row' + (a.enabled ? '' : ' off') + (picking ? ' free-editing' : '') + '" data-wbid="' + esc(a.id) + '" title="' + esc(a.lastError ? withDot('上次失败：' + a.lastError) : '') + '">'
        + '<span class="p-dot"></span>'
        + '<span class="p-name">' + esc(a.label) + '</span>'
        + '<span class="p-meta">' + esc(a.regionLabel) + '</span>'
        + '<span class="p-key">' + esc(state) + '</span>'
        + ((a.models || []).length ? '<button class="erp-link' + (picking ? ' on' : '') + '" type="button" data-wfact="pick"'
          + ' title="聊天里的模型菜单只列勾中的模型">' + pickedTag(a) + '</button>' : '')
        + '<button class="erp-link" type="button" data-wfact="test">测一下</button>'
        + (a.region === 'cn' ? '<button class="erp-link" type="button" data-wfact="checkin">签到</button>' : '')
        + '<button class="erp-link" type="button" data-wfact="up" title="往前排">↑</button>'
        + '<button class="erp-link" type="button" data-wfact="down" title="往后排">↓</button>'
        + '<label class="free-check" title="这个账号参与轮换。"><input type="checkbox" data-wfact="on"'
        + (a.enabled ? ' checked' : '') + '></label>'
        + '<button class="erp-link" type="button" data-wfact="remove">删除</button>'
        + (picking ? '<div class="free-edit pick-panel">' + pickedPanelHtml(a) + '</div>' : '')
        + '</div>';
    });
    if (!html) html = '<div class="p-empty">还没有账号：点上面「登录国内版」或「登录国际版」。</div>';
    box.innerHTML = html;
    var hint = $('#wbHint');
    if (hint) {
      var ck = view.checkin || {};
      hint.textContent = ck.lastAt
        ? '上次签到 ' + freeClock(Date.parse(ck.lastAt) || 0) + (ck.lastResult ? '，结果已记下' : '')
          + (ck.lastError ? '，失败原因：' + ck.lastError : '')
        : '还没登录账号。登录后这里会显示昵称、登录状态和可选型号。';
    }
  }

  /** 只给账号区用的动作：返回 data，不碰免费源那份 busy 锁（登录轮询要连发几十次）。 */
  async function wbAction(action, payload) {
    var body = { action: action };
    for (var k in (payload || {})) body[k] = payload[k];
    var res = await api('/api/free', { method: 'POST', body: JSON.stringify(body) });
    var data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
    if (data.workbuddy) wbRender(data.workbuddy);
    return data;
  }

  async function wbDo(action, payload, done) {
    try {
      var data = await wbAction(action, payload);
      if (typeof done === 'function') done(data);
      return data;
    } catch (e) {
      cfgSetNotice('操作失败：' + (e && e.message ? e.message : e), 'bad');
      return null;
    }
  }

  async function wbLogin(region) {
    var label = region === 'intl' ? '国际版' : '国内版';
    cfgSetNotice('正在申请' + label + '登录地址……', '');
    try {
      var started = await wbAction('wb-start', { region: region });
      if (!started.loginUrl) throw new Error('上游没给登录地址');
      window.open(started.loginUrl, '_blank');
      cfgSetNotice('浏览器已打开：在里面登好，这里等一两秒会自动出现账号', '');
      freeState.wbPoll = { state: started.state, region: region, left: 200 };
      setTimeout(wbPollOnce, 1500);
    } catch (e) {
      cfgSetNotice('登录没起来：' + (e && e.message ? e.message : e), 'bad');
    }
  }

  /** 每 1.5 秒问一次自己这个 state；浏览器那一步没登完时服务端回 pending。 */
  async function wbPollOnce() {
    var poll = freeState.wbPoll;
    if (!poll || poll.left <= 0) { freeState.wbPoll = null; return; }
    var data = null;
    try {
      data = await wbAction('wb-poll', { state: poll.state, region: poll.region });
    } catch (e) {
      freeState.wbPoll = null;
      cfgSetNotice('登录失败：' + (e && e.message ? e.message : e), 'bad');
      return;
    }
    if (data && data.status === 'ready') {
      freeState.wbPoll = null;
      cfgSetNotice('账号加好了 —— 点「测一下」验一遍，或直接开始聊天', 'ok');
      freeLoad();
      return;
    }
    poll.left -= 1;
    setTimeout(wbPollOnce, 1500);
  }

  function wbClick(event) {
    // 型号面板里的「全选 / 清空」（1.1.7）
    var all = event.target.closest ? event.target.closest('[data-pickall]') : null;
    if (all) {
      var prow = all.closest ? all.closest('[data-wbid]') : null;
      if (!prow) return;
      var on = all.getAttribute('data-pickall') === '1';
      var boxes = prow.querySelectorAll('[data-pick]');
      for (var i = 0; i < boxes.length; i++) boxes[i].checked = on;
      wbDo('wb-pick', { id: prow.getAttribute('data-wbid'), models: pickChecked(prow) });
      return;
    }
    var btn = event.target.closest ? event.target.closest('[data-wfact]') : null;
    if (!btn || btn.tagName === 'INPUT' || btn.tagName === 'SELECT') return;
    var fact = btn.getAttribute('data-wfact');
    var row = btn.closest ? btn.closest('[data-wbid]') : null;
    var id = row ? row.getAttribute('data-wbid') : '';
    if (!id) return;
    if (fact === 'pick') { freeState.wbPick = freeState.wbPick === id ? '' : id; wbRender(); return; }
    if (fact === 'test') {
      cfgSetNotice('正在读模型目录（顺带验一下登录）……', '');
      wbDo('wb-test', { id: id }, function (data) {
        cfgSetNotice('通了：' + data.ms + ' 毫秒，目录里 ' + ((data.models || []).length) + ' 个型号', 'ok');
      });
      return;
    }
    if (fact === 'checkin') {
      wbDo('wb-checkin', { id: id }, function (data) {
        cfgSetNotice(data.already ? '今天已经签过了' : ('签到成功：+' + ((data.result && data.result.credit) || 0) + ' 积分'), 'ok');
      });
      return;
    }
    if (fact === 'up') { wbDo('wb-move', { id: id, delta: -1 }, freeLoad); return; }
    if (fact === 'down') { wbDo('wb-move', { id: id, delta: 1 }, freeLoad); return; }
    if (fact === 'remove') { wbDo('wb-remove', { id: id }, function () { cfgSetNotice('账号已删掉（本机不再留它的 token）', 'ok'); }); return; }
  }

  function wbChange(event) {
    var box = event.target;
    if (!box || !box.getAttribute) return;
    // 型号勾选（1.1.7）：这一格改了就整份发上去，回来重画账号区
    if (box.getAttribute('data-pick')) {
      var prow = box.closest ? box.closest('[data-wbid]') : null;
      if (!prow) return;
      wbDo('wb-pick', { id: prow.getAttribute('data-wbid'), models: pickChecked(prow) }, function () {
        cfgSetNotice('模型勾选存好了 —— 聊天里的模型菜单只列勾中的这些', 'ok');
      });
      return;
    }
    var fact = box.getAttribute('data-wfact');
    if (fact === 'model') {
      var row = box.closest ? box.closest('[data-wbid]') : null;
      if (!row) return;
      wbDo('wb-model', { id: row.getAttribute('data-wbid'), model: box.value }, function () {
        cfgSetNotice(box.value ? ('这个账号改用 ' + box.value) : '这个账号改回自动选型号', 'ok');
      });
      return;
    }
    if (fact !== 'on') return;
    var hit = box.closest ? box.closest('[data-wbid]') : null;
    if (!hit) return;
    wbDo('wb-toggle', { id: hit.getAttribute('data-wbid'), enabled: box.checked });
  }

  function cfgSetNotice(text, kind) {
    var node = $('#cfgNotice');
    if (node) {
      node.className = 'notice' + (kind ? ' ' + kind : '');
      node.textContent = text || '';
    }
    // 模型配置窗（0.85.2）：窗盖着设置页的页脚，回执得在窗里也看得到一份
    var dlgNote = $('#modelDlgNotice');
    if (dlgNote && cfgDlg.open) {
      dlgNote.className = 'notice' + (kind ? ' ' + kind : '');
      dlgNote.textContent = text || '';
    }
  }

  /** 当前模板给的常见型号（没有模板就是空）。*/
  function cfgPresetModels() {
    var name = $('#cfgPreset').value;
    var list = (cfgState.data && cfgState.data.presets) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].name !== name) continue;
      var known = list[i].models || [];
      if (!known.length && list[i].model) known = [list[i].model];
      return known;
    }
    return [];
  }

  /**
   * 模型名下拉（0.34.0 起；0.82.2 收干净；0.82.3 去掉分组标题）：只列**这一家能给出的型号** —— 模板里常见的 + 接口当前返回的。
   * 用户 2026-11-19 两次截图：占位项（「选一个模型」那张）、「自定义…（自己填）」和手填框都不需要，
   * 「配置就直接取能获取到的模型就行了」；同一天第三次截图圈着分组标题「这家常用的」：「这几个字也不好，
   * 直接列出来有哪些模型就可以了」—— 所以两个 optgroup 都撤了，型号按「常见的在前、接口给的在后」
   * 平铺成一列（同一个名字只出现一次）。为什么不再用 datalist：WebView2 里 datalist 只有输入时才弹、
   * 还没有下拉箭头，用户根本不知道能选 —— 2026-11-15 用户实测「获取模型后也没法选择模型」就是它。
   */
  function cfgRebuildModelPick() {
    var pick = $('#cfgModelPick');
    var preset = cfgPresetModels();
    var fetched = cfgModelFetched || [];
    var model = $('#cfgModel').value.trim();
    var seen = {};
    function option(id) {
      if (!id || seen[id]) return '';
      seen[id] = true;
      return '<option value="' + esc(id) + '">' + esc(id) + '</option>';
    }
    var html = (preset || []).map(option).join('') + (fetched || []).map(option).join('');
    if (!html) {
      // 一个都还没拿到：给一条不能选的说明，指着「获取模型」那颗按钮
      html = '<option value="" disabled>还没有型号：点右边「获取模型」列出来</option>';
    } else if (model && !seen[model]) {
      // 老配置里的名字不在清单上：把它自己列出来，别让人面对一个空下拉（保存时照旧用它）
      html = '<option value="' + esc(model) + '">' + esc(model) + '</option>' + html;
    }
    pick.innerHTML = html;
    cfgSyncModelPick();
  }

  /**
   * 下拉与「当前生效的模型名」对齐（0.35.2 起；0.82.2 去掉自定义那条路）：
   * 值在选项里 → 选中它；值不在 → 不选（cfgRebuildModelPick 已经把它自己列进去了）；空 → 也不选。
   * 手填框永远收着，它只是值的落脚处。
   */
  function cfgSyncModelPick() {
    var pick = $('#cfgModelPick');
    var input = $('#cfgModel');
    if (!pick || !input) return;
    var value = input.value.trim();
    var found = false;
    for (var i = 0; i < pick.options.length; i++) {
      if (value && pick.options[i].value === value) { found = true; break; }
    }
    if (found) pick.value = value;
    else if (pick.options.length === 1 && !pick.options[0].value) pick.selectedIndex = 0;
    else pick.selectedIndex = -1;
    input.classList.add('hidden');
  }

  /** 型号校验：只在「问过接口」之后才有意义——清单里没有它，就给一句提示（不拦保存）。*/
  function cfgCheckModelKnown() {
    var warn = $('#cfgModelWarn');
    var value = $('#cfgModel').value.trim();
    if (!warn) return;
    if (!cfgModelFetched.length || !value || cfgModelFetched.indexOf(value) >= 0) {
      warn.classList.add('hidden');
      warn.textContent = '';
      return;
    }
    warn.classList.remove('hidden');
    warn.className = 'tip warn';
    warn.textContent = '「' + value + '」不在接口刚报的清单里 —— 可能已下线或名字写错。';
  }

  function cfgKeyState(data) {
    var badge = $('#cfgKeyBadge');
    var text = $('#cfgKeyText');
    if (cfgState.clearing) {
      badge.className = 'erp-badge none';
      text.textContent = '保存后清掉已存的 key';
      return;
    }
    if (data && data.kind === 'free') {
      badge.className = 'erp-badge' + (data.hasKey ? '' : ' none');
      text.textContent = data.hasKey ? '免费池：按顺序用各家免费源' : '免费池：免费额度里还没填可用的 key';
      return;
    }
    if (data && data.hasKey) {
      badge.className = 'erp-badge';
      text.textContent = '已保存：' + data.apiKeyMasked;
    } else {
      badge.className = 'erp-badge none';
      text.textContent = '还没录 key';
    }
  }

  function renderCfgAbout(data) {
    $('#cfgAboutVer').textContent = 'v' + (data.version || '—');
    loadLicense();
    $('#cfgAboutModel').textContent = (data.model || '未配置') + ' · ' + (data.baseUrl || '未配置接口');
  }

  /**
   * 更新渠道那两行（B5）：三档从服务端来（updateChannels，id 只有一份真源）；
   * 状态话由服务端算好（updateStatus.text），页面只负责摆出来 —— 版本比较别在页面里再写一遍。
   */
  function renderCfgUpdate(data) {
    var box = $('#cfgUpdateChannel');
    if (!box) return;
    var list = (data && data.updateChannels) || [];
    var want = (data && data.updateChannel) || 'stable';
    if (box.options.length !== list.length) {
      box.textContent = '';
      list.forEach(function (one) {
        var opt = document.createElement('option');
        opt.value = one.id;
        opt.textContent = one.name;
        if (one.hint) opt.title = one.hint;
        box.appendChild(opt);
      });
    }
    box.value = want;
    var status = (data && data.updateStatus) || {};
    var state = $('#cfgUpdateState');
    if (state) {
      state.textContent = status.text || '—';
      state.classList.toggle('warn', status.state === 'newer' || status.state === 'ahead');
    }
    var check = $('#cfgUpdateCheck');
    if (check) {
      check.disabled = !status.canCheck;
      check.title = status.canCheck ? '去拉一次远程配置（60 秒内连点只算一次）' : '先填上面的更新地址';
    }
  }

  /** 搜索：命中行留下、整块没命中的页签区块收起；清空搜索就回到当前页签。 */
  /**
   * 运行状态面板（B6）：六块全由服务端 /api/panel 算好（只读聚合），页面只负责摆。
   * 别在页面里再拼一遍「谁新谁旧、谁连着」—— 两处算法一定会漂。
   */
  function panelRow(key, value, warn) {
    return '<div class="panel-line"><span class="panel-k">' + key + '</span><span class="panel-v' + (warn ? ' warn' : '') + '">' + (value || '—') + '</span></div>';
  }

  function panelBlock(title, rows) {
    var body = '';
    for (var i = 0; i < rows.length; i += 1) body += rows[i];
    return '<div class="panel-block"><h4>' + title + '</h4>' + body + '</div>';
  }

  function minsText(sec) {
    var n = Number(sec) || 0;
    if (n < 60) return n + ' 秒';
    if (n < 3600) return Math.round(n / 60) + ' 分钟';
    return (Math.round(n / 360) / 10) + ' 小时';
  }

  function renderPanel(data) {
    var body = $('#panelBody');
    if (!body) return;
    if (!data || data.ok === false) {
      body.textContent = '读不到运行状态：' + ((data && data.error) || '服务端没回话');
      return;
    }
    var eng = data.engine || {};
    var lic = data.license || {};
    var desk = data.desktop || {};
    var mcp = data.mcp || {};
    var sch = data.schedule || {};
    var ses = data.sessions || {};
    var up = data.update || {};
    var html = '';

    html += panelBlock('引擎', [
      panelRow('版本', 'v' + (eng.version || '—') + ' · PID ' + (eng.pid || '—') + ' · 已开 ' + minsText(eng.uptimeSec)),
      panelRow('模型', (eng.model || '未配置') + (eng.kind === 'free' || eng.pool ? '（免费池）' : '')),
      panelRow('数据目录', eng.dataDir || ''),
      panelRow('授权', lic.state === 'licensed' ? '已授权' : ('试用' + (lic.daysLeft !== null && lic.daysLeft !== undefined ? '剩 ' + lic.daysLeft + ' 天' : '')), lic.state !== 'licensed' && lic.daysLeft !== null && lic.daysLeft !== undefined && lic.daysLeft <= 7),
    ]);

    html += panelBlock('桌面', [
      panelRow('桌面占用', desk.held ? ('正在被 PID ' + (desk.holderPid || '?') + (desk.mine ? '（这条会话）' : '') + (desk.holderTool ? ' · ' + desk.holderTool : '')) : (desk.enabled === false ? '已关（不排队）' : '空闲'), desk.held && !desk.mine),
      panelRow('排队', String(desk.queued || 0) + ' 个'),
      panelRow('防休眠', (data.noSleep && data.noSleep.text) || (data.noSleep && data.noSleep.mode) || '—'),
    ]);

    html += panelBlock('后台任务（定时）', [
      panelRow('条数', String(sch.count || 0) + ' 条（暂停 ' + (sch.paused || 0) + ' · 正在跑 ' + (sch.running || 0) + '）'),
      panelRow('下次', sch.nextAt ? (sch.nextName + ' · ' + sch.nextAt) : '没有排队的'),
      panelRow('最近一次', sch.lastRun ? (sch.lastRun.name + ' · ' + (sch.lastRun.ok ? '成功' : '失败') + (sch.lastRun.reason ? '（' + sch.lastRun.reason + '）' : '')) : '还没跑过'),
    ]);

    var mcpRows = [panelRow('连接器', String(mcp.count || 0) + ' 条（按需加载 ' + (mcp.lazy || 0) + ' 条）')];
    var errs = mcp.errors || [];
    for (var mi = 0; mi < errs.length; mi += 1) mcpRows.push(panelRow('读坏的', errs[mi], true));
    html += panelBlock('MCP 连接器', mcpRows);

    var sesRows = [panelRow('会话', String(ses.count || 0) + ' 条（已归档 ' + (ses.archived || 0) + '）')];
    var recent = ses.recent || [];
    for (var si = 0; si < recent.length; si += 1) {
      sesRows.push(panelRow(recent[si].title || recent[si].id, recent[si].messages + ' 条消息 · ' + (recent[si].updatedAt || '')));
    }
    html += panelBlock('会话（侧栏）', sesRows);

    html += panelBlock('更新', [panelRow(up.channel || '渠道', up.text || '—')]);
    body.innerHTML = html;
    $('#panelAt').textContent = ' · ' + new Date(data.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false }) + ' 查的';
  }

  function panelLoad() {
    var notice = $('#panelNotice');
    if (notice) notice.textContent = '正在读…';
    // api() 回的是 Response（不是解析好的对象）：先 .json() 再摆
    api('/api/panel').then(function (res) {
      return res.json();
    }).then(function (data) {
      renderPanel(data);
      if (notice) notice.textContent = '';
    }).catch(function (error) {
      if (notice) notice.textContent = '读不到：' + ((error && error.message) || error);
    });
  }

  /* ---------------------------------------------------------------- 管理员重启（第二纵切）
     页面只信服务端 /api/elevation 与 tool_result.elevation：
     高权限目标被拦下 → 说清「没有点击、没有重试」→ 人点按钮 → 等 UAC → 重启后复核。
     不自动重试、不自动重放；阻断与结果都走顶部内联告警，不用 toast。 */
  var elevState = {
    data: null, busy: false, waitingUac: false, restarting: false,
    error: '', errorFromLoad: false, dismissedKey: '', bannerKey: ''
  };
  var ELEV_REPORT_TEXT = {
    SELF_UNKNOWN: '没能读到重启后见行的权限级别；先不发送动作。',
    SELF_NOT_ELEVATED: '重启回来的见行仍是普通权限；先不发送动作。',
    SELF_ELEVATED: '重启后见行已是管理员权限。',
    TARGET_OK: '重启后见行已是管理员权限；目标进程仍在运行，但没有比见行更高的权限。需要继续的动作由人重新说明，系统不会自动重放。',
    TARGET_STILL_HIGHER: '重启后见行已是管理员权限，但目标进程权限仍更高；先不发送动作。',
    TARGET_GONE: '重启后见行已是管理员权限；原来的目标进程已经不在。需要操作时请重新打开目标，系统不会自动重放。',
    TARGET_UNKNOWN: '重启后见行已是管理员权限；但没能确认目标进程的权限（目标可能已关闭，或探测失败），先不发送动作。'
  };

  function elevationReportText(report) {
    var code = report && report.code;
    return ELEV_REPORT_TEXT[code] || '重启后复核没有得到明确结果；先不发送动作。';
  }

  function elevationSelfOk(data) {
    return Boolean(data && data.self && data.self.ok === true);
  }

  function elevationSelfElevated(data) {
    return elevationSelfOk(data) && data.self.elevated === true;
  }

  function elevationLastTarget(data) {
    var target = data && data.lastRequest;
    return target && Number(target.pid) > 0 ? target : null;
  }

  function elevationTargetText(target) {
    if (!target) return '';
    var name = target.process || '那个程序';
    return name + '（PID ' + target.pid + '）';
  }

  function renderElevation() {
    var data = elevState.data || {};
    var report = data.restartReport || null;
    var target = elevationLastTarget(data);
    var selfOk = elevationSelfOk(data);
    var selfElevated = elevationSelfElevated(data);
    var bar = $('#elevBar');
    var textEl = $('#elevBarText');
    var restartBtn = $('#elevBarRestart');
    var dismissBtn = $('#elevBarDismiss');
    if (textEl && restartBtn && dismissBtn && bar) {
      var text = '';
      var key = '';
      var showRestart = false;
      var restartLabel = '以管理员身份重启见行';
      var restartDisabled = false;
      var showDismiss = false;
      if (elevState.busy || elevState.waitingUac) {
        text = '已发起重启请求，等你在 Windows UAC 里点“是”；点“否”则保持原样。';
        key = 'busy';
        showRestart = true;
        restartLabel = '等你在 UAC 里确认…';
        restartDisabled = true;
      } else if (elevState.restarting || data.restarting) {
        text = '新实例已获得管理员权限；旧页面即将断开。重启后不会自动重放刚才的动作。';
        key = 'restarting';
        showRestart = true;
        restartLabel = '正在重启…';
        restartDisabled = true;
      } else if (elevState.error) {
        text = elevState.error;
        key = 'error:' + elevState.error;
        showRestart = Boolean(target && selfOk && !selfElevated);
        restartLabel = '再试一次';
        showDismiss = true;
      } else if (report && report.code) {
        text = elevationReportText(report);
        key = 'report:' + (report.at || '') + ':' + report.code;
        showRestart = Boolean(target && selfOk && !selfElevated);
        restartLabel = '再试一次';
        showDismiss = true;
      } else if (target && selfOk && !selfElevated) {
        if (target.source === 'launch') {
          text = '刚启动的 ' + elevationTargetText(target) + ' 以管理员权限运行，见行当前是普通权限。这一步还没有点击、没有重试。要继续，需要你同意后以管理员身份重启见行。';
          key = 'request:launch:' + (target.at || String(target.pid));
        } else if (target.source === 'bind') {
          text = '刚绑定的窗口 ' + elevationTargetText(target) + ' 以管理员权限运行，见行当前是普通权限。这一步还没有点击、没有重试。要继续，需要你同意后以管理员身份重启见行。';
          key = 'request:bind:' + (target.at || String(target.pid));
        } else {
          text = '目标 ' + elevationTargetText(target) + ' 以管理员权限运行，见行当前是普通权限。这条动作已被拦下：没有点击、没有重试。要继续，需要你同意后以管理员身份重启见行。';
          key = 'request:blocked:' + (target.at || String(target.pid));
        }
        showRestart = true;
        showDismiss = true;
      }
      elevState.bannerKey = key;
      var hidden = !text || (key && elevState.dismissedKey === key && key !== 'busy' && key !== 'restarting');
      bar.hidden = hidden;
      if (!hidden) {
        textEl.textContent = text;
        restartBtn.hidden = !showRestart;
        restartBtn.disabled = restartDisabled || elevState.busy;
        restartBtn.textContent = restartLabel;
        dismissBtn.hidden = !showDismiss;
      }
    }
    renderElevPanel();
  }

  function renderElevPanel() {
    var body = $('#elevPanelBody');
    var button = $('#elevPanelRestart');
    if (!body) return;
    var data = elevState.data;
    if (!data) {
      body.textContent = '还没读到权限状态。';
      if (button) button.hidden = true;
      return;
    }
    var self = data.self || {};
    var selfText = self.ok === true
      ? (self.elevated === true ? '管理员权限' : '普通权限') + (self.integrity ? '（' + self.integrity + '）' : '')
      : '没读到（' + (self.error || '权限探测失败') + '）';
    var target = elevationLastTarget(data);
    var targetText = target
      ? elevationTargetText(target) + (target.integrity ? ' · ' + target.integrity : '')
      : '还没有';
    var reportText = data.verifying
      ? '正在复核…'
      : (data.restartReport ? elevationReportText(data.restartReport) : '还没做过');
    var rows = [
      panelRow('见行当前权限', esc(selfText), self.ok !== true),
      panelRow('最近高权限目标', esc(targetText)),
      panelRow('重启后复核', esc(reportText)),
    ];
    if (elevState.error) rows.push(panelRow('最近一次请求', esc(elevState.error), true));
    body.innerHTML = panelBlock('权限', rows);
    var canRestart = Boolean(target && self.ok === true && self.elevated !== true && !elevState.busy && !elevState.restarting && !data.restarting && !data.inFlight);
    if (button) {
      button.hidden = !canRestart;
      button.disabled = !canRestart;
    }
  }

  function loadElevationStatus() {
    return api('/api/elevation').then(function (res) {
      return res.json();
    }).then(function (data) {
      if (!data || data.ok === false) throw new Error((data && data.error) || '服务端没回话');
      elevState.data = data;
      if (elevState.errorFromLoad) {
        elevState.error = '';
        elevState.errorFromLoad = false;
      }
      renderElevation();
    }).catch(function (error) {
      if (!elevState.data) {
        elevState.data = { self: { ok: false, elevated: false, integrity: 'unknown' }, lastRequest: null, restartReport: null };
      }
      if (!elevState.error || elevState.errorFromLoad) {
        elevState.error = '读不到权限状态：' + ((error && error.message) || error);
        elevState.errorFromLoad = true;
      }
      renderElevation();
    });
  }

  function noteElevationTarget(target, source) {
    if (!target || !(Number(target.pid) > 0)) return;
    if (!elevState.data) {
      elevState.data = { self: { ok: false, elevated: false, integrity: 'unknown' }, lastRequest: null, restartReport: null };
    }
    elevState.data.lastRequest = {
      pid: Number(target.pid),
      ...(target.process ? { process: target.process } : {}),
      ...(target.integrity ? { integrity: target.integrity } : {}),
      source: source === 'launch' ? 'launch' : 'blocked',
      at: new Date().toISOString(),
    };
    elevState.data.restartReport = null;
    elevState.dismissedKey = '';
    elevState.error = '';
    elevState.errorFromLoad = false;
    elevState.restarting = false;
    renderElevation();
    loadElevationStatus();
  }

  function requestElevationRestart() {
    if (elevState.busy || elevState.restarting) return;
    var target = elevationLastTarget(elevState.data);
    elevState.busy = true;
    elevState.waitingUac = true;
    elevState.error = '';
    elevState.errorFromLoad = false;
    elevState.dismissedKey = '';
    renderElevation();
    api('/api/elevation/restart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: target ? { pid: target.pid, process: target.process, integrity: target.integrity } : null,
        force: false,
        source: target && target.source === 'launch' ? 'launch' : 'blocked',
        sessionId: state.sessionId || '',
      }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok && !data.message) data.message = '服务端返回 ' + res.status;
        return data;
      });
    }).then(function (data) {
      if (data && data.ok === true && data.code === 'RESTARTING') {
        elevState.busy = false;
        elevState.waitingUac = false;
        elevState.restarting = true;
        elevState.error = '';
        elevState.errorFromLoad = false;
        renderElevation();
        return;
      }
      elevState.busy = false;
      elevState.waitingUac = false;
      elevState.error = (data && data.message) || '重启请求没有完成；旧实例保持原样。';
      elevState.errorFromLoad = false;
      renderElevation();
      loadElevationStatus();
    }).catch(function (error) {
      elevState.busy = false;
      elevState.waitingUac = false;
      elevState.error = '重启请求没有发出去：' + ((error && error.message) || error) + '；旧实例保持原样。';
      elevState.errorFromLoad = false;
      renderElevation();
      loadElevationStatus();
    });
  }

  function dismissElevationBanner() {
    if (elevState.busy || elevState.restarting) return;
    elevState.dismissedKey = elevState.bannerKey || '';
    renderElevation();
  }

  /* ---------------------------------------------------------------- 外观（0.52.0）
     三档：浅色 / 深色 / 跟随系统；字号只作用于会话内容（#messages 里那三档）。
     存在 localStorage（本机、不上传）：这是纯界面偏好，不进 agent.json，不归「保存」按钮管 ——
     改一下当场生效，设置页只是它的入口。 */
  var LOOK_KEY = 'seeact.look';
  var lookState = { theme: 'system', fontSize: 14 };

  function readLook() {
    try {
      var raw = localStorage.getItem(LOOK_KEY);
      if (!raw) return;
      var obj = JSON.parse(raw);
      if (obj && (obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system')) lookState.theme = obj.theme;
      var n = Number(obj && obj.fontSize);
      if (n >= 12 && n <= 18) lookState.fontSize = Math.round(n);
    } catch (e) {}
  }

  function lookDark() {
    if (lookState.theme === 'dark') return true;
    if (lookState.theme === 'light') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function applyLook() {
    var root = document.documentElement;
    var dark = lookDark();
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.style.setProperty('--fs-content', lookState.fontSize + 'px');
    /* 顶上那条标题栏是 Windows 画的、不归 CSS 管（2026-11-17 用户看图：切了深色，标题栏还是白的）。
       壳子那边用 DWM 的 immersive dark 改，这里每次主题一变（含「跟随系统」跟随切换）通知它一声；
       没有壳子（--browser 回退）时 shellSend 自己返回 false，什么都不做。 */
    shellSend({ type: 'ui:theme', dark: dark });
    syncLookUI();
  }

  function saveLook() {
    try { localStorage.setItem(LOOK_KEY, JSON.stringify(lookState)); } catch (e) {}
  }

  function syncLookUI() {
    var btns = document.querySelectorAll('#cfgTheme button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-look') === lookState.theme);
    }
    var sel = $('#cfgFontSize');
    if (sel) sel.value = String(lookState.fontSize);
    syncMiniAutoUI();
  }

  function wireLook() {
    var btns = document.querySelectorAll('#cfgTheme button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function (ev) {
        lookState.theme = ev.currentTarget.getAttribute('data-look');
        saveLook();
        applyLook();
      });
    }
    $('#cfgFontSize').addEventListener('change', function (ev) {
      lookState.fontSize = Number(ev.currentTarget.value) || 14;
      saveLook();
      applyLook();
    });
    // 执行时缩窗（0.66.0）：真源是 MINI_AUTO_KEY（小窗那块的 miniAutoOn() 每次现读，所以改完即时生效）。
    // 放这里是因为它在人心里属于「界面怎么动」，和主题/字号同一组。
    var miniBtns = document.querySelectorAll('#cfgMiniAuto button');
    for (var k = 0; k < miniBtns.length; k++) {
      miniBtns[k].addEventListener('click', function (ev) {
        writePref(MINI_AUTO_KEY, ev.currentTarget.getAttribute('data-mini') === 'off' ? 'off' : 'on');
        syncMiniAutoUI();
      });
    }
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () { if (lookState.theme === 'system') applyLook(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
    syncMiniAutoUI();
  }

  /* 「执行时缩窗」那颗分段控件的高亮（0.66.0）：和主题/字号一起在设置页开的时候刷一次。 */
  function syncMiniAutoUI() {
    var btns = document.querySelectorAll('#cfgMiniAuto button');
    var on = miniAutoOn();
    for (var i = 0; i < btns.length; i++) {
      var pick = btns[i].getAttribute('data-mini');
      btns[i].classList.toggle('on', (pick === 'on') === on);
    }
  }

  /* ---------------- 远程知识源（票 10） ----------------
   * 字段、状态与提示和 DSH 里的 seeact-kb 组件同一套；这里只做设置与登录会话，
   * 远程知识包进入目录 / 取用 / 仅远程隐藏本地包由下一票接。
   * 页面从不拿会话令牌：登录成功后令牌只在服务端凭据库里，页面只显示摘要。
   */
  var kbRemoteSnap = null;
  var kbRemoteBusy = false;
  var kbRemoteForm = '';
  var kbRemoteConfirmAction = '';

  function kbRemoteShow(id, on) {
    var el = $(id);
    if (el) el.classList.toggle('hidden', !on);
  }

  function kbRemoteSetNotice(text, kind) {
    var box = $('#cfgKbRemoteNotice');
    if (!box) return;
    var msg = String(text == null ? '' : text).split('\n')[0].trim().slice(0, 220);
    if (!msg) {
      box.textContent = '';
      box.className = 'cfg-kb-remote-notice hidden';
      return;
    }
    box.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
    box.setAttribute('aria-live', kind === 'bad' ? 'assertive' : 'polite');
    box.className = 'cfg-kb-remote-notice' + (kind ? ' ' + kind : '');
    box.textContent = msg;
  }

  /** 只显示服务端给的一句中文，不把堆栈 / 原始异常摊到界面上。 */
  function kbRemoteErrorMessage(error) {
    var raw = typeof error === 'string' ? error : (error && error.message != null ? String(error.message) : '');
    var one = raw.split('\n')[0].trim().slice(0, 200);
    return one || '操作失败，请稍后重试';
  }

  function kbRemoteUpdateOnlyHint(on) {
    var hint = $('#cfgKbRemoteOnlyHint');
    if (!hint) return;
    hint.textContent = on
      ? '只列出和使用远程知识包；本机知识包不删除，关闭后恢复。未配置服务地址时，本机知识包照常可用。'
      : '本机知识包照常可用；配置远程知识源并打开开关后，只列出和使用远程知识包。';
  }

  function clearKbRemoteSecrets() {
    var ids = [
      '#cfgKbRemotePassword', '#cfgKbRemoteForcedNew', '#cfgKbRemoteForcedConfirm',
      '#cfgKbRemoteCurrent', '#cfgKbRemoteNew', '#cfgKbRemoteConfirmNew', '#cfgKbRemoteSwitchPassword'
    ];
    for (var i = 0; i < ids.length; i++) {
      var el = $(ids[i]);
      if (el) el.value = '';
    }
  }

  /** 远程目录：只画元数据（标题 / 版本 / 场景数 / 触发词），正文由模型按需向远程知识源取，页面不落。 */
  function renderKbRemoteCatalog(state, kind) {
    var box = $('#cfgKbRemoteCatalog');
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    var catalog = (state && state.catalog) || {};
    var configured = !!(state && state.configured);
    if (!configured) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    var make = function (tag, cls, text) {
      var el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text != null) el.textContent = String(text);
      return el;
    };
    var head = make('div', 'cfg-kb-remote-catalog-head');
    if (kind === 'user') {
      var packCount = Number(catalog.count) || (Array.isArray(catalog.packs) ? catalog.packs.length : 0);
      var sceneCount = Number(catalog.scenes) || 0;
      head.textContent = packCount > 0
        ? '远程知识目录：' + packCount + ' 个包 / ' + sceneCount + ' 条场景'
        : '远程知识目录';
    } else {
      head.textContent = '远程知识目录';
    }
    box.appendChild(head);

    var addNote = function (text, kindOf) {
      box.appendChild(make('div', 'cfg-kb-remote-catalog-note' + (kindOf ? ' ' + kindOf : ''), text));
    };
    if (kind !== 'user') {
      if (kind === 'expired') addNote('登录已过期：远程目录与远程取用已停止，重新登录后会重新同步。', 'bad');
      else if (kind === 'change') addNote('首次登录还需设置新密码；设置完成后才会同步远程目录。');
      else addNote('登录后自动同步远程目录；目录只含标题、版本、场景数和触发词，不含正文。');
      return;
    }
    var syncedAt = Number(catalog.syncedAt) || 0;
    if (syncedAt > 0) {
      var stamp = '';
      try { stamp = new Date(syncedAt).toLocaleString('zh-CN', { hour12: false }); } catch (e) { stamp = ''; }
      if (stamp) addNote('上次同步：' + stamp);
    }
    if (catalog.syncing) addNote('正在同步远程知识目录…');
    if (catalog.error) addNote('目录同步失败：' + kbRemoteErrorMessage(catalog.error), 'bad');
    if (catalog.empty) addNote('已登录，但当前没有授权知识包；请联系管理员授权。', 'bad');
    if (!syncedAt && !catalog.error && !catalog.syncing && !catalog.empty) addNote('等待同步远程知识目录…');

    var packs = Array.isArray(catalog.packs) ? catalog.packs : [];
    if (packs.length) {
      var list = make('ul', 'cfg-kb-remote-packs');
      for (var i = 0; i < packs.length; i++) {
        var pack = packs[i] || {};
        var scenes = Array.isArray(pack.scenes) ? pack.scenes : [];
        var item = make('li', 'cfg-kb-remote-pack');
        var title = make('div', 'cfg-kb-remote-pack-name');
        title.textContent = (pack.title ? String(pack.title) : String(pack.name || '')) + '（@' + String(pack.name || '') + '）';
        item.appendChild(title);
        var meta = make('div', 'cfg-kb-remote-pack-meta');
        meta.textContent = '版本 ' + String(pack.version || '未标注') + ' · ' + scenes.length + ' 条场景 · 正文按需从远程知识源取';
        item.appendChild(meta);
        var triggers = [];
        var seen = {};
        for (var s = 0; s < scenes.length && triggers.length < 8; s++) {
          var listOfTriggers = Array.isArray(scenes[s] && scenes[s].triggers) ? scenes[s].triggers : [];
          for (var t = 0; t < listOfTriggers.length && triggers.length < 8; t++) {
            var word = String(listOfTriggers[t] || '').trim();
            if (!word || seen[word]) continue;
            seen[word] = true;
            triggers.push(word);
          }
        }
        if (triggers.length) {
          item.appendChild(make('div', 'cfg-kb-remote-pack-triggers', '触发词：' + triggers.join(' / ')));
        }
        list.appendChild(item);
      }
      box.appendChild(list);
    }
  }

  function renderKbRemote() {
    var snap = kbRemoteSnap;
    var card = $('#cfgKbRemoteCard');
    if (!snap || !card) return;
    var state = snap.state || {};
    var config = snap.config || {};
    var kind = state.state || 'none';
    var loginForm = $('#cfgKbRemoteLoginForm');
    var forcedForm = $('#cfgKbRemoteForcedForm');
    var changeForm = $('#cfgKbRemoteChangeForm');
    var switchForm = $('#cfgKbRemoteSwitchForm');
    var signed = $('#cfgKbRemoteSignedActions');
    var line = $('#cfgKbRemoteLine');
    var url = String(state.url || config.remoteUrl || '').trim();
    var account = String(state.account || config.remoteAccount || '').trim();
    var user = state.user || null;
    var display = user ? String(user.displayName || user.username || '') : account;
    var username = user ? String(user.username || '') : '';
    var summary = display && username
      ? display + '（' + username + '）@ ' + url
      : (display ? display + ' @ ' + url : url);
    var form = kind === 'user' ? kbRemoteForm : '';

    if (kind === 'user') {
      line.textContent = '已登录：' + summary;
      line.className = 'cfg-kb-remote-line on';
    } else if (kind === 'change') {
      line.textContent = '首次登录：' + summary + '，请先设置新密码。';
      line.className = 'cfg-kb-remote-line';
    } else if (kind === 'expired') {
      line.textContent = '登录已过期' + (summary ? '：' + summary : '') + '，请重新登录。';
      line.className = 'cfg-kb-remote-line bad';
    } else {
      line.textContent = summary ? ('还没登录远程知识源。上次登录：' + summary) : '还没登录远程知识源。';
      line.className = 'cfg-kb-remote-line';
    }

    kbRemoteShow('#cfgKbRemoteSignedActions', (kind === 'user' && form === '') || kind === 'change');
    kbRemoteShow('#cfgKbRemoteTestActive', kind === 'user');
    kbRemoteShow('#cfgKbRemoteChangeOpen', kind === 'user');
    kbRemoteShow('#cfgKbRemoteLogout', kind === 'user' || kind === 'change');
    kbRemoteShow('#cfgKbRemoteSwitchOpen', kind === 'user' || kind === 'change');
    kbRemoteShow('#cfgKbRemoteLoginForm', kind === 'none' || kind === 'expired');
    kbRemoteShow('#cfgKbRemoteForcedForm', kind === 'change');
    kbRemoteShow('#cfgKbRemoteChangeForm', kind === 'user' && form === 'change');
    kbRemoteShow('#cfgKbRemoteSwitchForm', kind === 'user' && form === 'switch');

    var urlInput = $('#cfgKbRemoteUrl');
    if (urlInput && (kind === 'none' || kind === 'expired')) urlInput.value = url;

    var only = $('#cfgKbRemoteOnly');
    if (only) {
      only.disabled = false;
      only.checked = config.remoteOnly === true || state.remoteOnly === true;
      kbRemoteUpdateOnlyHint(only.checked);
    }
    renderKbRemoteCatalog(state, kind);
  }

  async function kbRemoteReadState() {
    var res;
    try {
      res = await api('/api/kb/remote/state');
    } catch (e) {
      kbRemoteReadFailed();
      return false;
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || data.ok !== true) {
      kbRemoteReadFailed(data && data.error);
      return false;
    }
    kbRemoteSnap = data;
    kbRemoteForm = '';
    renderKbRemote();
    var err = data.state && data.state.error;
    kbRemoteSetNotice(err ? kbRemoteErrorMessage(err) : '', err ? 'bad' : '');
    return true;
  }

  function kbRemoteReadFailed(error) {
    var line = $('#cfgKbRemoteLine');
    if (line) {
      line.textContent = '暂时读不到远程知识源状态。';
      line.className = 'cfg-kb-remote-line bad';
    }
    kbRemoteSetNotice(error ? kbRemoteErrorMessage(error) : '读取远程知识源登录状态失败，请稍后重试', 'bad');
  }

  async function loadKbRemoteState() {
    return kbRemoteReadState();
  }

  async function kbRemotePost(path, body) {
    var res;
    try {
      res = await api(path, { method: 'POST', body: JSON.stringify(body || {}) });
    } catch (e) {
      return { ok: false, error: { code: 'KB_REMOTE_UNREACHABLE', message: '连不上本机界面服务，请稍后重试' } };
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: { code: 'KB_REMOTE_INTERNAL', message: '操作失败，请稍后重试' } };
    }
    return data;
  }

  async function kbRemoteRun(task) {
    if (kbRemoteBusy) return;
    kbRemoteBusy = true;
    try {
      await task();
    } catch (e) {
      kbRemoteSetNotice('操作失败，请稍后重试', 'bad');
    } finally {
      kbRemoteBusy = false;
    }
  }

  async function kbRemoteDoTest(active) {
    var body;
    if (active) {
      var current = kbRemoteSnap && kbRemoteSnap.state;
      if (!current || !current.url) {
        kbRemoteSetNotice('要填服务地址', 'bad');
        return;
      }
      body = { url: current.url };
    } else {
      var url = $('#cfgKbRemoteUrl').value.trim();
      var name = $('#cfgKbRemoteAccount').value.trim();
      var secret = $('#cfgKbRemotePassword').value;
      if (!url && !name && !secret) {
        kbRemoteSetNotice('要填服务地址、账号和密码', 'bad');
        return;
      }
      if (!url) {
        kbRemoteSetNotice('要填服务地址', 'bad');
        return;
      }
      body = { url: url, username: name, password: secret };
    }
    var data = await kbRemotePost('/api/kb/remote/test', body);
    if (!data.ok) {
      kbRemoteSetNotice(kbRemoteErrorMessage(data.error), 'bad');
      return;
    }
    var msg;
    if (data.initialized === false) {
      msg = '服务可用，但还没初始化；请部署方在服务所在机器上初始化';
    } else if (data.checkedAccount) {
      var user = data.user || null;
      var who = user ? String(user.displayName || user.username || '') : '';
      msg = (data.mustChangePassword ? '账号可登录，首次登录需设置新密码' : '账号可登录') + (who ? '（' + who + '）' : '');
    } else {
      msg = '服务可用';
    }
    kbRemoteSetNotice(msg, 'ok');
  }

  async function kbRemoteDoLogin() {
    var url = $('#cfgKbRemoteUrl').value.trim();
    var name = $('#cfgKbRemoteAccount').value.trim();
    var secret = $('#cfgKbRemotePassword').value;
    if (!url || !name || !secret) {
      kbRemoteSetNotice('要填服务地址、账号和密码', 'bad');
      return;
    }
    var data = await kbRemotePost('/api/kb/remote/login', { url: url, username: name, password: secret });
    if (!data.ok) {
      var message = kbRemoteErrorMessage(data.error);
      if (data.error && data.error.code === 'KB_REMOTE_SESSION_ACTIVE') {
        await kbRemoteReadState();
      }
      kbRemoteSetNotice(message, 'bad');
      return;
    }
    var mustChange = data.mustChangePassword === true || (data.state && data.state.state === 'change');
    clearKbRemoteSecrets();
    await kbRemoteReadState();
    kbRemoteSetNotice(mustChange ? '登录成功，请先设置新密码' : '已登录', 'ok');
  }

  async function kbRemoteDoForcedChange() {
    var fresh = $('#cfgKbRemoteForcedNew').value;
    var again = $('#cfgKbRemoteForcedConfirm').value;
    if (!fresh || !again) {
      kbRemoteSetNotice('要填两次新密码', 'bad');
      return;
    }
    var data = await kbRemotePost('/api/kb/remote/change-password', { newPassword: fresh, confirmPassword: again });
    if (!data.ok) {
      var message = kbRemoteErrorMessage(data.error);
      if (data.error && data.error.code === 'KB_SESSION_EXPIRED') {
        await kbRemoteReadState();
      }
      kbRemoteSetNotice(message, 'bad');
      return;
    }
    clearKbRemoteSecrets();
    await kbRemoteReadState();
    kbRemoteSetNotice('新密码已设置，已登录', 'ok');
  }

  async function kbRemoteDoChange() {
    var current = $('#cfgKbRemoteCurrent').value;
    var fresh = $('#cfgKbRemoteNew').value;
    var again = $('#cfgKbRemoteConfirmNew').value;
    if (!current || !fresh || !again) {
      kbRemoteSetNotice('要填当前密码和两次新密码', 'bad');
      return;
    }
    var data = await kbRemotePost('/api/kb/remote/change-password', {
      currentPassword: current,
      newPassword: fresh,
      confirmPassword: again
    });
    if (!data.ok) {
      var message = kbRemoteErrorMessage(data.error);
      if (data.error && data.error.code === 'KB_SESSION_EXPIRED') {
        await kbRemoteReadState();
      }
      kbRemoteSetNotice(message, 'bad');
      return;
    }
    clearKbRemoteSecrets();
    await kbRemoteReadState();
    kbRemoteSetNotice('密码已修改', 'ok');
  }

  async function kbRemoteDoLogout() {
    var data = await kbRemotePost('/api/kb/remote/logout', {});
    if (!data.ok) {
      kbRemoteSetNotice(kbRemoteErrorMessage(data.error), 'bad');
      return;
    }
    clearKbRemoteSecrets();
    await kbRemoteReadState();
    kbRemoteSetNotice(
      data.reachable === false ? '已退出登录；服务暂时连不上，服务端会话未能撤销' : '已退出登录',
      'ok'
    );
  }

  async function kbRemoteDoSwitch() {
    if (!kbRemoteSnap || kbRemoteSnap.state.state !== 'user') return;
    var url = $('#cfgKbRemoteSwitchUrl').value.trim();
    var name = $('#cfgKbRemoteSwitchAccount').value.trim();
    var secret = $('#cfgKbRemoteSwitchPassword').value;
    if (!url || !name || !secret) {
      kbRemoteSetNotice('要填服务地址、账号和密码', 'bad');
      return;
    }
    kbRemoteOpenConfirm('switch');
  }

  async function kbRemoteDoSwitchConfirmed() {
    var url = $('#cfgKbRemoteSwitchUrl').value.trim();
    var name = $('#cfgKbRemoteSwitchAccount').value.trim();
    var secret = $('#cfgKbRemoteSwitchPassword').value;
    if (!url || !name || !secret) {
      kbRemoteSetNotice('要填服务地址、账号和密码', 'bad');
      return;
    }
    var out = await kbRemotePost('/api/kb/remote/logout', {});
    if (!out.ok) {
      var outMessage = kbRemoteErrorMessage(out.error);
      await kbRemoteReadState();
      kbRemoteSetNotice(outMessage, 'bad');
      return;
    }
    var data = await kbRemotePost('/api/kb/remote/login', { url: url, username: name, password: secret });
    if (!data.ok) {
      var loginMessage = kbRemoteErrorMessage(data.error);
      clearKbRemoteSecrets();
      await kbRemoteReadState();
      var urlInput = $('#cfgKbRemoteUrl');
      var nameInput = $('#cfgKbRemoteAccount');
      if (urlInput) urlInput.value = url;
      if (nameInput) nameInput.value = name;
      kbRemoteSetNotice(loginMessage, 'bad');
      return;
    }
    var mustChange = data.mustChangePassword === true || (data.state && data.state.state === 'change');
    clearKbRemoteSecrets();
    await kbRemoteReadState();
    kbRemoteSetNotice(mustChange ? '已换到新账号，请先设置新密码' : '已换到新账号或服务', 'ok');
  }

  async function kbRemoteDoToggleOnly() {
    var box = $('#cfgKbRemoteOnly');
    if (!box) return;
    var next = box.checked === true;
    box.disabled = true;
    var res;
    var data = null;
    try {
      res = await api('/api/config', { method: 'POST', body: JSON.stringify({ remoteOnly: next }) });
      try { data = await res.json(); } catch (e) { data = null; }
    } catch (e) {
      res = null;
    }
    if (!res || !res.ok || !data) {
      box.checked = !next;
      box.disabled = false;
      kbRemoteSetNotice('仅远程模式没保存上：' + kbRemoteErrorMessage(data && data.error), 'bad');
      return;
    }
    box.disabled = false;
    box.checked = data.remoteOnly === true;
    if (kbRemoteSnap) {
      if (!kbRemoteSnap.config) kbRemoteSnap.config = {};
      kbRemoteSnap.config.remoteOnly = box.checked;
      if (kbRemoteSnap.state) kbRemoteSnap.state.remoteOnly = box.checked;
    }
    if (cfgState.data) cfgState.data.remoteOnly = box.checked;
    kbRemoteUpdateOnlyHint(box.checked);
    kbRemoteSetNotice(box.checked ? '已打开仅远程模式' : '已关闭仅远程模式', 'ok');
  }

  function kbRemoteOpenChange() {
    kbRemoteForm = 'change';
    renderKbRemote();
    var current = $('#cfgKbRemoteCurrent');
    if (current) current.focus();
  }

  function kbRemoteOpenSwitch() {
    if (!kbRemoteSnap || kbRemoteSnap.state.state !== 'user') return;
    kbRemoteForm = 'switch';
    $('#cfgKbRemoteSwitchUrl').value = kbRemoteSnap.state.url || '';
    $('#cfgKbRemoteSwitchAccount').value = '';
    $('#cfgKbRemoteSwitchPassword').value = '';
    renderKbRemote();
    var urlInput = $('#cfgKbRemoteSwitchUrl');
    if (urlInput) urlInput.focus();
  }

  function kbRemoteCancelForm() {
    kbRemoteForm = '';
    clearKbRemoteSecrets();
    kbRemoteSetNotice('', '');
    renderKbRemote();
  }

  function kbRemoteOpenConfirm(action) {
    var dlg = $('#cfgKbRemoteConfirm');
    if (!dlg) return;
    kbRemoteConfirmAction = action;
    var title = $('#cfgKbRemoteConfirmTitle');
    var body = $('#cfgKbRemoteConfirmBody');
    var ok = $('#cfgKbRemoteConfirmOk');
    if (action === 'switch') {
      title.textContent = '换账号或换服务';
      body.textContent = '换账号或换服务后，当前会话会结束；确认后会先退出登录，再登录新的账号或服务。';
      ok.textContent = '确认更换';
    } else {
      title.textContent = '退出登录';
      body.textContent = '退出登录后，当前会话会结束，本机保存的登录凭据也会清除。';
      ok.textContent = '退出登录';
    }
    dlg.showModal();
  }

  function cfgFilter() {    var q = ($('#cfgSearch').value || '').trim().toLowerCase();
    var sections = document.querySelectorAll('#cfgBody .cfg-sec');
    var total = 0;
    for (var i = 0; i < sections.length; i++) {
      var section = sections[i];
      var rows = section.querySelectorAll('.erp-row');
      var hits = 0;
      for (var j = 0; j < rows.length; j++) {
        var row = rows[j];
        var text = ((row.getAttribute('data-key') || '') + ' ' + row.textContent).toLowerCase();
        var hit = !q || text.indexOf(q) >= 0;
        // 0.85.1：免费池模式下，地址/型号/key 四行不受搜索影响 —— 它们本来就不属于这一套
        if (cfgState.freeMode && row.classList.contains('cfg-api-row')) hit = false;
        row.classList.toggle('hidden', !hit);
        if (hit) hits += 1;
      }
      var show = q ? hits > 0 : section.getAttribute('data-tab') === cfgState.tab;
      section.classList.toggle('hidden', !show);
      if (show) total += hits;
    }
    $('#cfgSearchHint').textContent = q ? ('搜到 ' + total + ' 项') : '';
  }

  function cfgShowTab(tab) {
    cfgState.tab = tab;
    var btns = document.querySelectorAll('#cfgTabs button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-tab') === tab);
    }
    cfgFilter();
    // 场景清单要读盘，切到这一页才拉（0.38.0）；桌面占用切到「运行参数」时现查一次（0.52.0 ⑤）
    if (tab === 'scenes') {
      loadCfgScenes();
      loadKbRemoteState();
        }
    if (tab === 'run') renderCfgLease();
    if (tab === 'panel') panelLoad();
    if (tab === 'panel') loadElevationStatus();
    // 免费额度同理（0.82.0）：没有 key 就只画一张空清单，切过来才读 free.json
    if (tab === 'free') freeLoad();
  }

  /**
   * 桌面占用（0.52.0 ⑤）：显示「现在谁在用这张桌子」，并给一个人工通道「收回桌面」。
   *
   * 数据面就是 desktopLeaseStatus()（与 act status / BUSY_QUEUED 同一份），所以界面上看到的
   * 名字跟模型收到的回执是同一个；「收回桌面」= revokeDesktopLease()，只作废标记、**不掐正在跑的那一下**。
   */
  async function renderCfgLease() {
    var text = $('#cfgLeaseText');
    var badge = $('#cfgLeaseBadge');
    if (!text || !badge) return;
    try {
      var res = await api('/api/desktop/lease');
      var st = await res.json();
      var holder = st && st.holder;
      if (!(st && st.enabled !== false)) {
        text.textContent = '桌面租约已关（SEEACT_DESKTOP_OFF=1）';
        badge.className = 'erp-badge none';
        return;
      }
      if (holder) {
        var who = holder.owner || ('pid:' + holder.pid);
        var what = (holder.tool || '桌面') + (holder.action ? ' ' + holder.action : '');
        text.textContent = '正在用：' + who + '（' + what + '）' + (st.mine ? ' · 本窗口' : '');
        badge.className = 'erp-badge warn';
      } else {
        text.textContent = '空着（没人占用）';
        badge.className = 'erp-badge';
      }
    } catch (error) {
      text.textContent = '查不到：' + (error && error.message ? error.message : error);
      badge.className = 'erp-badge none';
    }
  }

  /* ---------------- 定时任务（0.70.0 有页面；0.72.0 搬成侧栏独立一页；0.73.0 照 DSH 改；
   *   0.74.0 页签按用户截图定稿 + 详情抽屉「没选中就收起，点一条才摊开」）
   * 「状态页签 + 搜索」左列表 + 右详情抽屉。这一页只有三件事，和 CLI 同一份数据
   * （state\schedules\*.json 与 runs.jsonl）：
   *   ① 看：每条现在的状态（跑没跑、暂停没、下次几点、上次成没成）；
   *   ② 按：暂停 / 启动 / 试跑一次 / 删除；
   *   ③ 改：节奏、空闲门槛、连败上限、通知方式、审批口径 —— 在右边抽屉里改，
   *      改一半点「放弃」就照旧，点「保存修改」才落盘（跟 DSH 那个面板同一套手感）；
   *      「＋ 新建」0.89.1 起开独立一扇弹出窗（用户：「新建定时任务也改成弹出窗」），不再占抽屉。
   * 服务端跑完动作会把**新的整份快照**带回来，界面就地重画 —— 不做局部更新，少一处对不上的机会。
   * 页签口径（0.74.0，照用户给的截图）：已开启 / 已暂停 / 已结束 / 全部，默认落在「已开启」；
   * ended > paused > on 三档互斥，加起来正好等于「全部」。
   * 「已结束」= 系统里那条计划任务已经查不到（taskExists=false）—— 它不会再被叫醒，只剩登记；
   * 旧页签名已撤，页签与状态标签统一叫「已结束」；上一拍跑成功**不算**结束（那种仍在「已开启」里，只是状态标「上次成了」）。 */
  /* 定时任务页的状态（0.70.0 起；0.89.1 去掉 mode —— 「新建」不再是一种抽屉状态，它是独立一扇窗） */
  var schedState = {
    dir: '', tasks: [], filter: 'on', q: '', sel: '', dirty: false, rmArm: '',
    sleep: null,      // 0.99.0：当前电源方案的睡眠设置（/api/power/sleep 的返回，读不到是 null）
    recipes: [],      // 0.99.0：场景目录里能当例程跑的 routine.json（/api/recipes）
    recipeDir: '',
  };

  /** 列表行右边那一句「多久跑一次」（0.100.0：一天多个点就照服务端 label 说）。 */
  function schedCadenceText(row) {
    var every = row.cadence && row.cadence.every;
    if (every) return every % 60 === 0 ? '每 ' + (every / 60) + ' 小时' : '每 ' + every + ' 分钟';
    if (row.label) return row.label;
    var times = (row.cadence && row.cadence.times) || [];
    return times.length ? times.join('、') : (row.cadence && row.cadence.daily ? '每天 ' + row.cadence.daily : '—');
  }

  function schedTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /** 运行记录的阶段说明（2026-11-24 起用书面语：「全部执行完成」而不是「跑完了」）。 */
  function schedPhaseText(phase) {
    var map = {
      done: '全部执行完成', ok: '全部执行完成', failed: '执行失败', error: '执行失败',
      'needs-human': '等待人工确认', stopped: '已停止',
      idle: '跳过（人正在用）', locked: '跳过（屏幕已锁）', paused: '任务已暂停',
      validate: '校验未通过', params: '参数不完整', license: '授权异常', config: '配置缺失',
      preconditions: '前置条件未满足', preflight: '前置条件未满足',
      postcondition: '结果校验未通过', step: '中途中断'
    };
    return map[phase] || (phase || '—');
  }

  function schedStatus(row) {
    if (row.running && row.running.running) return { text: '正在跑', cls: 'run' };
    if (row.paused) return { text: '已暂停', cls: 'off' };
    if (!row.taskExists) return { text: '已结束', cls: 'bad' };
    var last = row.history && row.history[0];
    if (last && last.ok === true) return { text: '上次执行成功', cls: 'on' };
    if (last && last.skipped) return { text: '上次跳过', cls: '' };
    if (last && last.ok === false) return { text: '上次执行失败', cls: 'bad' };
    return { text: '还没跑过', cls: '' };
  }

  function schedBucket(row) {
    if (!row.taskExists) return 'ended';
    if (row.paused) return 'paused';
    return 'on';
  }

  /** 这条记录的开始时刻。新记录带 startAt；老记录只存了收尾时刻 at，用 at - ms 倒推。 */
  function schedRunStart(rec) {
    if (rec.startAt) return schedTime(rec.startAt);
    var ms = Number(rec.ms);
    if (rec.at && isFinite(ms) && ms >= 0) {
      var t = Date.parse(rec.at);
      if (!isNaN(t)) return schedTime(new Date(t - ms).toISOString());
    }
    return schedTime(rec.at);
  }

  /** 一次运行的结果词：任务成功 / 任务未执行（跳过、被停）/ 任务失败。 */
  function schedRunOutcome(rec) {
    if (rec.ok === true) return '任务成功';
    if (rec.skipped) return '任务未执行';
    return '任务失败';
  }

  function schedHistHtml(row) {
    var rows = (row.history || []).slice(0, 6);
    if (!rows.length) {
      return '<div class="sched-hist empty">还没有运行记录。点「试跑一次」跑一遍；之后每一拍（成功 / 跳过 / 失败）都会记在这里。</div>';
    }
    return '<div class="sched-hist">' + rows.map(function (rec) {
      var bits = [];
      var start = schedRunStart(rec);
      bits.push(start ? start + ' 开始' : '—');
      var span = fmtDuration(rec.ms);
      if (span) bits.push('用时 ' + span);
      bits.push(schedRunOutcome(rec));
      if (rec.phase) bits.push(schedPhaseText(rec.phase));
      if (rec.step) bits.push('第 ' + rec.step + ' 步');
      if (rec.text) bits.push(String(rec.text).slice(0, 80));
      return '<div class="sched-hrow ' + (rec.ok ? 'ok' : (rec.skipped ? 'skip' : 'bad')) + '">' + esc(bits.join(' · ')) + '</div>';
    }).join('') + '</div>';
  }

  function schedRow(name) {
    for (var i = 0; i < schedState.tasks.length; i++) {
      if (schedState.tasks[i].name === name) return schedState.tasks[i];
    }
    return null;
  }

  function schedMatch(row) {
    var f = schedState.filter;
    if (f !== 'all' && schedBucket(row) !== f) return false;
    var q = schedState.q.trim().toLowerCase();
    if (!q) return true;
    var hay = [row.name, row.task || '', row.routinePath || '', schedCadenceText(row), row.kindLabel || ''].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  function schedItemHtml(row) {
    var status = schedStatus(row);
    var one = row.kind === 'agent' ? row.task : row.routinePath;
    var bits = [schedCadenceText(row)];
    if (!row.taskExists) bits.push('系统里那条计划任务已经没了，点右边「删除」清掉登记');
    else if (row.paused) bits.push('不会跑，等你按「启动」');
    else if (row.nextAt) bits.push('下次 ' + schedTime(row.nextAt));
    var sel = schedState.sel === row.name;
    return '<div class="sched-item' + (row.paused ? ' off' : '') + (sel ? ' sel' : '') + '" data-name="' + esc(row.name) + '"'
      + ' tabindex="0" role="button" aria-pressed="' + (sel ? 'true' : 'false') + '">'
      + '<div class="sched-head">'
      + '<span class="sched-badge' + (row.kind === 'agent' ? '' : ' routine') + '">' + esc(row.kindLabel) + '</span>'
      + '<span class="sched-name">' + esc(row.name) + '</span>'
      + '<span class="sched-tag ' + status.cls + '">' + esc(status.text) + '</span>'
      + '</div>'
      + '<div class="sched-one">' + esc(one || '') + '</div>'
      + '<div class="sched-meta">' + esc(bits.join(' · ')) + '</div>'
      + '</div>';
  }

  function renderSchedList() {
    var box = $('#schedList');
    if (!box) return;
    // 0.74.0：选中的那条被页签 / 搜索筛掉了 → 取消选中，右栏跟着收起（别让右栏挂着别的档里的任务）
    if (schedState.sel) {
      var selRow = schedRow(schedState.sel);
      if (!selRow || !schedMatch(selRow)) schedState.sel = '';
    }
    var all = schedState.tasks;
    ['all', 'on', 'paused', 'ended'].forEach(function (key) {
      var el = document.getElementById('schedN-' + key);
      if (!el) return;
      el.textContent = all.length
        ? String(all.filter(function (row) { return key === 'all' || schedBucket(row) === key; }).length)
        : '';
      el.style.visibility = all.length ? 'visible' : 'hidden';
    });
    if (!all.length) {
      box.innerHTML = '<div class="scene-empty">还没有定时任务。点右上「＋ 新建」，填一句话或一个例程路径。</div>';
      return;
    }
    var list = all.filter(schedMatch);
    if (!list.length) {
      box.innerHTML = '<div class="scene-empty">' + (schedState.q.trim()
        ? '没搜到「' + esc(schedState.q.trim()) + '」。'
        : '这一档里没有任务。') + '</div>';
      return;
    }
    box.innerHTML = list.map(schedItemHtml).join('');
  }

  function schedPolicyHtml(kind, policy) {
    if (kind !== 'agent') return '<span class="erp-hint">例程按项目设置里的审批规矩走</span>';
    var known = ['deny', 'allow', 'allow:shell,write'];
    var cur = policy || 'deny';
    return '<select data-f="policy">'
      + '<option value="deny"' + (cur === 'deny' ? ' selected' : '') + '>写操作拒绝</option>'
      + '<option value="allow"' + (cur === 'allow' ? ' selected' : '') + '>写操作放行</option>'
      + '<option value="allow:shell,write"' + (cur === 'allow:shell,write' ? ' selected' : '') + '>只放行 shell / 写文件</option>'
      + (known.indexOf(cur) < 0 ? '<option value="' + esc(cur) + '" selected>' + esc(cur) + '</option>' : '')
      + '</select>';
  }

  /* ── 什么时候跑（0.100.0）───────────────────────────────────────────────
   * 版式照用户 2026-11-24 圈的 A：频率一行；每周 / 每月时先选「哪几天 / 哪几号」一组，
   * 再选「几点」一组（两件事分开摆，别挤在同一行）；状态挂在 .sched-cad 这个盒子上（el._cad），
   * 胶囊一律从状态重画 —— 新建窗和详情抽屉共用同一份 HTML 与同一套点击规矩，别各写一遍。 */
  var SCHED_WEEK_CN = ['一', '二', '三', '四', '五', '六', '日'];
  var SCHED_TIME_QUICK = [
    ['早 中 晚', '08:00,12:00,18:00'],
    ['早晚', '09:00,18:00'],
    ['上班整点', '09:00,10:00,11:00,13:00,14:00,15:00,16:00,17:00'],
  ];

  /** 一组的 HTML（新建窗与详情抽屉共用）；idle 跟着这一格走，所以由调用方给值（默认 0 = 不查空闲，0.100.3）。
   *  0.100.2：「连败 N 次暂停」从这一行挪进「失败提醒」 —— 它是失败口径，不是「几点跑」的一部分。
   *  0.100.4：空闲门槛挪到「执行定时」最下面单独一行（用户：放到最后去）—— 先定节奏与时间点，再看要不要等人走开。
   *  0.100.6：删掉最下面那句「N 次（09:00、18:00）」汇总（用户指着它说「这个去掉吧」）——
   *  上面胶囊与「每隔/分钟」已经把节奏说全了；真一个时间点都没选，存的时候会当场说。 */
  function schedCadHtml(opts) {
    var o = opts || {};
    return '<div class="sched-line">'
      + '<select data-f="freq" aria-label="多久跑一次">'
      + '<option value="daily">每天</option><option value="weekly">每周的某几天</option>'
      + '<option value="monthly">每月的某几天</option><option value="every">每隔</option></select>'
      + '<input data-f="every" class="sched-num hidden" type="number" min="1" max="1440" value="' + (o.every || 30) + '" aria-label="每隔多少分钟">'
      + '<span class="qnote hidden" data-f="everyUnit">分钟</span>'
      + '</div>'
      + '<div class="cgroup hidden" data-f="daysGroup">'
      + '<span class="cgroup-cap" data-f="daysCap">哪几天</span>'
      + '<div class="chiprow" data-f="dayChips"></div>'
      + '<div class="quickrow" data-f="dayQuick"></div>'
      + '</div>'
      + '<div class="cgroup" data-f="timesGroup">'
      + '<span class="cgroup-cap">几点</span>'
      + '<div class="chiprow" data-f="timeChips"></div>'
      + '<div class="sched-line">'
      + '<input data-f="newAt" type="time" step="60" value="09:30" aria-label="再加一个时间点">'
      + '<button type="button" class="btn tiny" data-f="addTime">加一个</button>'
      + '</div>'
      + '<div class="quickrow" data-f="timeQuick"></div>'
      + '</div>'
      + '<div class="sched-line">'
      + '<label class="erp-hint">空闲 ≥<input data-f="idle" class="sched-num" type="number" min="0" max="600" value="' + (o.idle == null ? 0 : o.idle) + '">分钟开跑</label>'
      + '<label class="erp-hint" title="错过的执行，在下次开机或登录时补跑一次。"><input type="checkbox" data-f="catchup"' + (o.catchup === true ? ' checked' : '') + '>开机后补一次</label>'
      + '</div>'
      + '<div class="tip warn hidden" data-f="offHoursTip"></div>';
  }

  /** 从服务端给的 cadence 反推一套可编辑状态（新窗口 / 抽屉各一份）。 */
  function schedCadSeed(el) {
    var seed = { freq: 'daily', times: ['09:30'], weekdays: [], monthDays: [], every: 30 };
    var raw = el && el.getAttribute ? el.getAttribute('data-cad') : '';
    if (!raw) return seed;
    try {
      var c = JSON.parse(raw) || {};
      if (c.every) {
        seed.freq = 'every';
        seed.every = Number(c.every) || 30;
        return seed;
      }
      var times = Array.isArray(c.times) && c.times.length ? c.times.slice() : (c.daily ? [c.daily] : ['09:30']);
      seed.times = times.sort();
      var days = c.days || {};
      if (days.mode === 'weekly' && (days.weekdays || []).length) {
        seed.freq = 'weekly';
        seed.weekdays = (days.weekdays || []).toSorted(function (a, b) { return a - b; });
      } else if (days.mode === 'monthly' && (days.monthDays || []).length) {
        seed.freq = 'monthly';
        seed.monthDays = (days.monthDays || []).toSorted(function (a, b) { return a - b; });
      }
    } catch (error) {
      /* 读不回来就按每天 09:30 起步 */
    }
    return seed;
  }

  function schedCadOf(el) {
    if (!el) return null;
    if (!el._cad) el._cad = schedCadSeed(el);
    return el._cad;
  }

  /** 「每天 / 工作日 / 周末 / 每周一、三、五 / 每月 1、15 号」—— 跟服务端 meta.label 同一套说法。 */
  function schedDaysText(days) {
    var mode = (days && days.mode) || 'daily';
    var asc = function (a, b) { return a - b; };
    if (mode === 'weekly') {
      var wd = (days.weekdays || []).toSorted(asc);
      if (wd.length === 7) return '每天';
      if (wd.join(',') === '1,2,3,4,5') return '工作日';
      if (wd.join(',') === '6,7') return '周末';
      return '每周' + wd.map(function (n) { return SCHED_WEEK_CN[n - 1]; }).join('、');
    }
    if (mode === 'monthly') return '每月 ' + (days.monthDays || []).toSorted(asc).join('、') + ' 号';
    return '每天';
  }

  function schedCadDayChipsHtml(st) {
    var out = '';
    var i;
    if (st.freq === 'weekly') {
      for (i = 1; i <= 7; i += 1) {
        out += '<button type="button" class="chip' + (st.weekdays.indexOf(i) >= 0 ? ' on' : '') + '" data-wday="' + i + '">周' + SCHED_WEEK_CN[i - 1] + '</button>';
      }
    } else if (st.freq === 'monthly') {
      for (i = 1; i <= 31; i += 1) {
        out += '<button type="button" class="chip mday' + (st.monthDays.indexOf(i) >= 0 ? ' on' : '') + '" data-mday="' + i + '">' + i + '</button>';
      }
    }
    return out;
  }

  function schedCadDayQuickHtml(st) {
    var list = st.freq === 'monthly'
      ? [['1 号', '1'], ['1 号和 15 号', '1,15'], ['1、10、20', '1,10,20'], ['一个不选', '']]
      : [['工作日', '1,2,3,4,5'], ['周末', '6,7'], ['每天', '1,2,3,4,5,6,7'], ['一个不选', '']];
    return list.map(function (item) {
      return '<button type="button" class="qlink" data-dayquick="' + item[1] + '">' + item[0] + '</button>';
    }).join('');
  }

  function schedCadTimeChipsHtml(st) {
    if (!st.times.length) return '<span class="qnote">还没选 —— 用「加一个」，或点下面的常用时间。</span>';
    return st.times.map(function (t) {
      return '<button type="button" class="chip on" data-tchip="' + esc(t) + '" title="点一下去掉">' + esc(t) + '</button>';
    }).join('');
  }

  /** 把状态画回 DOM：新建窗与详情抽屉都走这一处（别各自改 class）。 */
  function schedCadPaint(el) {
    if (!el) return;
    var st = schedCadOf(el);
    var pick = function (f) { return el.querySelector('[data-f="' + f + '"]'); };
    var freq = pick('freq');
    if (freq && freq.value !== st.freq) freq.value = st.freq;
    var every = pick('every');
    if (every && st.freq === 'every') every.value = st.every;
    if (every) every.classList.toggle('hidden', st.freq !== 'every');
    if (pick('everyUnit')) pick('everyUnit').classList.toggle('hidden', st.freq !== 'every');
    var twoGroups = st.freq === 'weekly' || st.freq === 'monthly';
    if (pick('daysGroup')) pick('daysGroup').classList.toggle('hidden', !twoGroups);
    if (pick('daysCap')) pick('daysCap').textContent = st.freq === 'monthly' ? '哪几号' : '哪几天';
    if (pick('dayChips')) pick('dayChips').innerHTML = schedCadDayChipsHtml(st);
    if (pick('dayQuick')) pick('dayQuick').innerHTML = schedCadDayQuickHtml(st);
    if (pick('timesGroup')) pick('timesGroup').classList.toggle('hidden', st.freq === 'every');
    if (pick('timeChips')) pick('timeChips').innerHTML = schedCadTimeChipsHtml(st);
    if (pick('timeQuick')) {
      pick('timeQuick').innerHTML = SCHED_TIME_QUICK.map(function (q) {
        return '<button type="button" class="qlink" data-timequick="' + q[1] + '">' + q[0] + '</button>';
      }).join('');
    }
    schedPaintOffHoursTip(pick('offHoursTip'), st.freq === 'every' ? [] : st.times);
  }

  function schedCadPaintAll(root) {
    var box = root || document;
    var els = box.querySelectorAll ? box.querySelectorAll('.sched-cad') : [];
    for (var i = 0; i < els.length; i += 1) schedCadPaint(els[i]);
  }

  function schedToggleNum(list, n) {
    return list.indexOf(n) >= 0 ? list.filter(function (x) { return x !== n; }) : list.concat([n]);
  }

  /** 胶囊的唯一点击规矩：选中 / 取消；快捷条整组替换；「加一个」从时刻框加。返回 true = 这一下归它管。 */
  function schedCadClick(el, target) {
    if (!el || !target || !target.getAttribute) return false;
    var st = schedCadOf(el);
    var tchip = target.getAttribute('data-tchip');
    if (tchip) {
      st.times = st.times.filter(function (x) { return x !== tchip; });
      schedCadPaint(el);
      return true;
    }
    var wday = target.getAttribute('data-wday');
    if (wday) {
      st.weekdays = schedToggleNum(st.weekdays, Number(wday)).sort(function (a, b) { return a - b; });
      schedCadPaint(el);
      return true;
    }
    var mday = target.getAttribute('data-mday');
    if (mday) {
      st.monthDays = schedToggleNum(st.monthDays, Number(mday)).sort(function (a, b) { return a - b; });
      schedCadPaint(el);
      return true;
    }
    if (target.hasAttribute && target.hasAttribute('data-dayquick')) {
      var list = String(target.getAttribute('data-dayquick') || '').split(',').filter(Boolean).map(Number);
      if (st.freq === 'monthly') st.monthDays = list;
      else st.weekdays = list;
      schedCadPaint(el);
      return true;
    }
    var timeQuick = target.getAttribute('data-timequick');
    if (timeQuick) {
      st.times = timeQuick.split(',').filter(Boolean).sort();
      schedCadPaint(el);
      return true;
    }
    if (target.getAttribute('data-f') === 'addTime') {
      var input = el.querySelector('[data-f="newAt"]');
      var m = /^(\d{1,2}):(\d{2})$/.exec(String((input && input.value) || '').trim());
      if (!m) return true;
      var at = ('0' + Number(m[1])).slice(-2) + ':' + m[2];
      if (st.times.indexOf(at) < 0) st.times = st.times.concat([at]).sort();
      schedCadPaint(el);
      return true;
    }
    return false;
  }

  /** 状态 → /api/schedule 的节奏字段；不合规矩就回一句人话（当场拦，不发给服务端）。 */
  function schedCadBody(el) {
    var st = schedCadOf(el);
    if (st.freq === 'every') return { body: { every: Number(st.every) || 30 } };
    if (!st.times.length) return { error: '还没选时间点：用「加一个」加一个时刻，或点一行常用时间。' };
    var days = { mode: 'daily', weekdays: [], monthDays: [] };
    if (st.freq === 'weekly') {
      if (!st.weekdays.length) return { error: '每周跑要选星期几：点一下「周一」这些胶囊。' };
      days = { mode: 'weekly', weekdays: st.weekdays.slice(), monthDays: [] };
    } else if (st.freq === 'monthly') {
      if (!st.monthDays.length) return { error: '每月跑要选几号：点一下日期胶囊。' };
      days = { mode: 'monthly', weekdays: [], monthDays: st.monthDays.slice() };
    }
    return { body: { times: st.times.slice(), days: days } };
  }

  /** 详情抽屉里那一格（新建窗是空壳，打开时现填，见 resetSchedNew）。 */
  function schedCadenceLine(row) {
    var cad = (row && row.cadence) || {};
    return '<div class="sched-cad" data-cad="' + esc(JSON.stringify(cad)) + '">'
      + schedCadHtml({ idle: row ? row.idleMin : 0, catchup: row ? row.catchup === true : false })
      + '</div>';
  }

  /** 试跑判定的那一刻，写成「08-12 20:14」（人只关心最近一次）。 */
  function schedProbeAt(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(iso || ''));
    return m ? m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] : '';
  }

  /**
   * 「屏幕解锁」这一行（0.99.1）：只报**真跑过**的结论，不猜任务语义。
   * 例程是录下来的界面步骤，天生要解锁、不用试跑；自由任务先「还没试过」，试跑一次才落结论。
   * 动作只有一个（头部那颗「试跑一次」），这里不再放第二颗同名按钮 —— 同一件事两个按钮只会让人猜哪个更狠。
   */
  function schedScreenNeedText(row) {
    if (row && row.kind !== 'agent') return '例程装的是界面步骤：需要解锁，锁屏时到点不跑（不用试跑）。';
    var at = schedProbeAt(row && row.screenProbedAt);
    if (row && row.needsScreen === true) {
      return '需要解锁：上一次跑动过界面' + (at ? '（' + at + ' 试跑判定）' : '') + '。锁屏时到点不跑，会记一条「已锁屏」。';
    }
    if (row && row.needsScreen === false) {
      return '不需要解锁：上一次跑只走数据与文件' + (at ? '（' + at + ' 试跑判定）' : '') + '。锁着屏也能跑。';
    }
    return '还没试过 —— 点右上「试跑一次」跑一遍，见行记下它动没动界面（会真的跑一遍，可能生成或改动数据）。';
  }

  function schedScreenNeedBlock(row) {
    return '<div class="sched-box" data-f="screenNeed">' + esc(schedScreenNeedText(row)) + '</div>';
  }

  function schedDetailViewHtml(row) {
    var status = schedStatus(row);
    var notify = (row.notify && row.notify.mode) || 'toast';
    var cmd = (row.notify && row.notify.cmd) || '';
    var one = row.kind === 'agent' ? row.task : row.routinePath;
    var tail = row.paused
      ? '<button type="button" class="btn tiny primary" data-sact="resume">启动</button>'
      : '<button type="button" class="btn tiny" data-sact="pause">暂停</button>';
    // 手动跑一次就叫「试跑」：它既是「现在就试一下」，也是判「屏幕解锁」的唯一办法 —— 一个动作只留一个名字。
    tail += '<button type="button" class="btn tiny" data-sact="run"'
      + (row.running && row.running.running ? ' disabled' : '')
      + ' title="试跑一次：实际执行这条任务，结束后记录「屏幕解锁」；可能产生业务数据。">'
      + (row.running && row.running.running ? '正在跑…' : '试跑一次') + '</button>';
    return '<div class="sched-dhead">'
      + '<span class="sched-dtitle">' + esc(row.name) + '</span>'
      + '<span class="sched-badge' + (row.kind === 'agent' ? '' : ' routine') + '">' + esc(row.kindLabel) + '</span>'
      + '<span class="sched-tag ' + status.cls + '">' + esc(status.text) + '</span>'
      + '<span class="grow"></span>'
      + tail
      + '<button type="button" class="btn tiny" data-sact="collapse" title="收起详情">✕</button>'
      + '</div>'
      + '<div class="sched-drow"><label>任务内容</label><div class="ctl">'
      + '<div class="sched-box">' + esc(one || '（空）') + '</div>'
      + (row.failures ? '<div class="tip bad">已连败 ' + row.failures + ' 次；到上限会自动暂停。</div>' : '')
      + '</div></div>'
      + '<div class="sched-drow"><label>屏幕解锁</label><div class="ctl">'
      + schedScreenNeedBlock(row)
      + '</div></div>'
      + '<div class="sched-drow"><label>执行定时</label><div class="ctl">'
      + schedCadenceLine(row)
      + '</div></div>'
      + '<div class="sched-drow"><label>失败提醒</label><div class="ctl"><div class="sched-line">'
      + '<select data-f="notify">'
      + '<option value="toast"' + (notify === 'toast' ? ' selected' : '') + '>失败弹窗</option>'
      + '<option value="cmd"' + (notify === 'cmd' ? ' selected' : '') + '>失败跑命令</option>'
      + '<option value="off"' + (notify === 'off' ? ' selected' : '') + '>失败不通知</option></select>'
      + '<input data-f="notifyCmd" value="' + esc(cmd) + '" placeholder="失败时跑的命令"' + (notify === 'cmd' ? '' : ' class="hidden"') + '>'
      + schedPolicyHtml(row.kind, row.approvePolicy)
      + '</div><div class="sched-line">'
      + '<label class="erp-hint">连续失败<input data-f="maxFailures" class="sched-num" type="number" min="1" max="100" value="' + (row.maxFailures || 3) + '">次后自动暂停</label>'
      + '</div></div></div>'
      + '<div class="sched-drow"><label>执行位置</label><div class="ctl">'
      + '<div class="sched-ro">本机桌面 · 每次新起一轮（见行没有「复用某个会话」这一档，每拍都是从零判断）</div>'
      + '</div></div>'
      + '<div class="sched-drow"><label>最近运行</label><div class="ctl">' + schedHistHtml(row) + '</div></div>';
  }

  function renderSchedActions() {
    var box = $('#schedActions');
    if (!box) return;
    if (!schedState.sel) { box.replaceChildren(); return; }
    box.innerHTML = '<button type="button" class="btn tiny danger" data-sact="rm">删除</button>'
      + '<button type="button" class="btn tiny" data-sact="discard"' + (schedState.dirty ? '' : ' disabled') + '>放弃</button>'
      + '<button type="button" class="btn tiny primary" data-sact="save"' + (schedState.dirty ? '' : ' disabled') + '>保存修改</button>';
  }

  /** 详情抽屉（0.74.0）：没选中就整个收起，列表铺满；选中才摊开（0.89.1 起「新建」改走弹出窗，不再借这块）。 */
  function schedDetailOpen() {
    return !!(schedState.sel && schedRow(schedState.sel));
  }

  function renderSchedDetail() {
    var box = $('#schedDetail');
    if (!box) return;
    var open = schedDetailOpen();
    box.classList.toggle('open', open);
    var body = $('#schedBody');
    if (body) body.classList.toggle('detail-open', open);
    var row = schedRow(schedState.sel);
    box.innerHTML = row ? schedDetailViewHtml(row) : '';
    // 胶囊是画完 DOM 才填的（0.100.0）：这里补一遍，别让抽屉里空着一排
    if (row) schedCadPaintAll(box);
    renderSchedActions();
  }

  function applySched(data) {
    if (!data) return;
    schedState.tasks = data.tasks || [];
    schedState.dir = data.dir || '';
    schedState.dirty = false;
    schedState.rmArm = '';
    if (schedState.sel && !schedRow(schedState.sel)) schedState.sel = '';
    renderSchedList();
    renderSchedDetail();
  }

  async function loadSchedPage() {
    var box = $('#schedList');
    if (!box) return;
    box.innerHTML = '<div class="scene-empty">正在读……</div>';
    try {
      var res = await api('/api/schedule');
      var data = await res.json();
      applySched(data);
    } catch (error) {
      box.innerHTML = '<div class="scene-empty">读不到：' + esc(error && error.message ? error.message : error) + '</div>';
    }
  }

  /** 侧栏「定时任务」（0.72.0）：开页时现拉一次清单 —— 每条状态都要问 Windows 计划任务，
   *  不在启动时预取（那会让开窗多等几百毫秒，而多数人这天不点这一页）。 */
  function openSchedPage() {
    schedState.dirty = false;
    schedState.sel = ''; // 0.74.0：进来先收起详情，点一条才摊开
    schedMsg('');
    closeSchedNew(); // 上一次没加完的那份不留着
    $('#schedPage').classList.remove('hidden');
    renderSchedDetail();
    loadSchedPage();
    loadSchedPower(); // 0.99.0：详情里那块夜间提示要用它；读不到只是不显示具体分钟
  }

  function closeSchedPage() {
    schedState.dirty = false;
    schedMsg('');
    closeSchedNew();
    $('#schedPage').classList.add('hidden');
  }

  /* ---------------- 新建窗（0.89.1） ----------------
   * 用户 2026-11-21 圈着「＋ 新建」和右边那块说「新建定时任务也改成弹出窗」：表单不再挤进详情抽屉。
   * 窗每次打开都回到默认（不带上次填了一半的内容）；只有「加一条」那一下才写盘，取消 / Esc / 点遮罩都只是关上。 */

  /* ---------------- 定时任务的三件前提（0.99.0 / 0.99.1） ----------------
   * ① 例程去哪找：例程就是场景目录里的 routine.json（「录屏教学」/「存成技能」存的），
   *    列表由 /api/recipes 现扫，空的时候把目录路径写在框下面 —— 不许让人凭记忆敲路径。
   * ② 到点电脑醒不醒：计划任务唤不醒睡着的机器（WakeToRun=false），到点没跑只能等开机补跑；
   *    排在工作时段（早 9 晚 6）之外就当场说清，并给一键「到点别睡」（只动插电那一档）。
   * ③ 到点桌面锁没锁（0.99.1）：锁着屏时要点界面的任务跑不了，会在到点跳过这一拍；
   *    这条和 ② 放在同一句里提醒 —— 用户要的是「这个点跑，别睡、也别锁」。 */

  var SCHED_DAY_FROM = 9;  // 工作时段起（含）
  var SCHED_DAY_TO = 18;   // 工作时段止（不含）—— 这个区间外出提示，用户 2026-11-23 定的口径

  /** 18:00 之后、9:00 之前算「非工作时段」；「每隔」那条路不看（它的到点时间会漂，说不清是哪一分钟）。 */
  function schedIsOffHours(at) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(at || '').trim());
    if (!m) return false;
    var h = Number(m[1]);
    if (!(h >= 0 && h <= 23)) return false;
    return h < SCHED_DAY_FROM || h >= SCHED_DAY_TO;
  }

  /** 非工作时段提示的整段 HTML（对话框与详情抽屉共用）。电源状态还没回来时只说前提，不先喊「读不到」。 */
  function schedOffHoursTipHtml() {
    var sleep = schedState.sleep;
    var loaded = sleep !== null && sleep !== undefined;
    var known = loaded && sleep.ok === true;
    var acMin = known ? sleep.sleepAcMin : null;
    /* 一句话说清两件事（用户 2026-11-23 收的口径）：**不提「早 9 晚 6」** —— 这段话只在时间点落
     * 在工作时段外时才画，时段本身是判定条件，不该写进提示语；留给提示的是用户真正要知道的两件后果。 */
    var why = '电脑休眠时不跑；锁屏时跳过需要点击部分（记一条「已锁屏」）。';
    if (!loaded) return '<span>' + esc(why) + '</span>';
    var state = !known
      ? '没读到电源方案，请到系统电源设置里确认睡眠时间。'
      : (acMin === 0
        ? '当前电源方案：插电不进入睡眠'
        : '当前电源方案：插电 ' + acMin + ' 分钟进入睡眠');
    var fix = known && acMin === 0 ? '' : '<button type="button" class="btn tiny" data-sleepfix="1" title="把插电时的睡眠与休眠设为「永不」（电池档不动）">关闭插电睡眠</button>';
    return '<span>' + esc(why) + '</span>'
      + '<div class="nstate">' + esc(state) + fix + '</div>';
  }

  /** 该提示就画上：只要选的时间点里有一个落在工作时段外（0.100.0 起按整组时间点判）。 */
  function schedPaintOffHoursTip(el, times) {
    if (!el) return;
    var list = times || [];
    var off = list.some(function (t) { return schedIsOffHours(t); });
    if (!off) {
      el.classList.add('hidden');
      el.replaceChildren();
      return;
    }
    el.classList.remove('hidden');
    el.innerHTML = schedOffHoursTipHtml();
  }

  function schedRepaintOffHoursTips() {
    schedCadPaintAll(document);
  }

  /** 一键「到点别睡」（0.99.0）：服务端走 powercfg 改当前方案，只动插电那一档。 */
  async function schedNoSleep(btn) {
    if (btn) btn.disabled = true;
    try {
      var data = await schedPost('/api/power/no-sleep', { enable: true });
      schedState.sleep = data;
      schedRepaintOffHoursTips();
      var note = data.note || data.text || '插电时不再睡眠';
      schedMsg('电源已改：' + note, 'ok');
      // 按钮就在新建窗里，回话也得在窗里 —— 别只在页面底部那条说
      var mask = $('#schedNewMask');
      if (mask && !mask.classList.contains('hidden')) schedNewMsg('电源已改：' + note + '（电池档没动）', 'ok');
    } catch (error) {
      var why = String((error && error.message) || error);
      schedMsg('没改成：' + why + '（可以自己去「电源和电池 › 屏幕和睡眠」把睡眠设成「从不」）', 'bad');
      if (btn) btn.disabled = false;
    }
  }

  /** 读一次当前电源方案（页面一开就读；读不到按「不知道」画，别当「不睡眠」）。 */
  async function loadSchedPower() {
    try {
      var res = await api('/api/power/sleep');
      var data = await res.json();
      if (data && data.ok) schedState.sleep = data;
    } catch { /* 探不到就探不到：提示照出，按钮照给 */ }
    schedRepaintOffHoursTips();
  }

  /** 现扫一遍例程（/api/recipes）：场景目录里带 routine.json 的都在。 */
  async function loadSchedRecipes() {
    var sel = schedNewField('routinePick');
    if (sel && !sel.options.length) sel.innerHTML = '<option value="">（正在读例程……）</option>';
    try {
      var res = await api('/api/recipes');
      var data = await res.json();
      schedState.recipes = (data && data.recipes) || [];
      schedState.recipeDir = (data && data.dir) || '';
    } catch (error) {
      schedState.recipes = [];
      schedState.recipeDir = '';
    }
    renderSchedRecipes();
  }

  /** 例程下拉：真有的列出来 + 一条「手动填路径…」；没有的把人指到「录屏教学 / 存成技能」。 */
  function renderSchedRecipes() {
    var sel = schedNewField('routinePick');
    var items = schedState.recipes || [];
    if (sel) {
      // 第一项是说明不是选项：disabled 让人选不中（否则能选出一条空路径，加一条才报错）
      var html = items.length
        ? '<option value="" disabled>选一条例程（共 ' + items.length + ' 条）</option>'
        : '<option value="" disabled>（还没有例程）</option>';
      items.forEach(function (item) {
        // 原生下拉不会折行，长描述一律截掉 —— 说明在选中后写到下面那行提示里
        // 2026-11-24：写「任务名称」（存场景时人填的那个），目录名只在没填名称时兜底
        html += '<option value="' + esc(item.path) + '">' + esc((item.title || item.name) + ' · ' + item.steps + ' 步') + '</option>';
      });
      html += '<option value="__manual">手动填路径…</option>';
      sel.innerHTML = html;
      sel.selectedIndex = 0;
    }
    schedRecipeTip('');
  }

  /** 例程那一行下面的提示：没选时讲目录在哪，选中一条就写清「跑的是哪个文件」。 */
  function schedRecipeTip(path) {
    var tip = schedNewField('routineDir');
    if (!tip) return;
    var items = schedState.recipes || [];
    var dir = schedState.recipeDir || '';
    var hit = null;
    items.forEach(function (item) { if (hit === null && item.path === path) hit = item; });
    if (hit) {
      var desc = String(hit.description || '').replace(/\s+/g, ' ').trim();
      tip.innerHTML = '「' + esc(hit.title || hit.name) + '」' + (desc ? '：' + esc(desc) : '') + ' · ' + hit.steps + ' 步'
        + '<br>它会跑这个文件：<code>' + esc(hit.path) + '</code>';
      return;
    }
    var code = '<code>' + esc(dir || '（读不到场景目录）') + '</code>';
    tip.innerHTML = items.length
      ? '例程就是这里的 routine.json（「录屏教学」/「存成技能」存的）：' + code
      : '还没有例程：「录屏教学」录一遍，或在聊天里点「存成技能」存一份 —— 都会落在这里：' + code;
  }

  function schedNewField(name) {
    var box = $('#schedNewEdit');
    return box ? box.querySelector('[data-f="' + name + '"]') : null;
  }

  function schedNewMode() {
    var radio = document.querySelector('#schedNewEdit input[name="schedNewMode"]:checked');
    return radio ? radio.value : 'task';
  }

  /** 自由任务 / 例程两种填法切换；「写操作口径」不归例程管（走项目设置），跟着停用。 */
  function schedNewModeChanged() {
    var task = schedNewMode() === 'task';
    var t = schedNewField('task');
    var box = schedNewField('routineBox');
    var r = schedNewField('routine');
    if (t) t.classList.toggle('hidden', !task);
    if (box) box.classList.toggle('hidden', task);
    // 例程那一格：选「手动填路径…」才露出输入框，从清单里选中的直接把路径填进去
    if (r && task) r.classList.add('hidden');
    var pol = schedNewField('policy');
    if (pol) pol.disabled = !task;
  }

  /** 新建窗里那块「什么时候跑」（0.100.0）：整块 HTML 现填，状态在这块的 _cad 上。 */
  function schedNewCadEl() {
    return $('#schedCadNew');
  }

  function schedNewCadenceChanged() {
    schedCadPaint(schedNewCadEl());
  }

  function schedNewNotifyChanged() {
    var cmd = schedNewField('notifyCmd');
    if (cmd) cmd.classList.toggle('hidden', schedNewField('notify').value !== 'cmd');
  }

  function schedNewMsg(text, kind) {
    var el = $('#schedNewMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'notice' + (kind === 'bad' ? ' bad' : kind === 'ok' ? ' ok' : '');
  }

  /** 名字那一行下面的就地报错（保存时才露，改了名字就收）。 */
  function schedNewErr(text) {
    var el = schedNewField('nameErr');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }

  function resetSchedNew() {
    schedNewField('name').value = '';
    schedNewField('task').value = '';
    schedNewField('routine').value = '';
    schedNewField('routine').classList.add('hidden');
    var pick = schedNewField('routinePick');
    // 第一项是 disabled 的说明项，赋 value='' 会让下拉变空白 —— 一律按序号回第一项
    if (pick) pick.selectedIndex = 0;
    schedRecipeTip('');
    schedNewField('notifyCmd').value = '';
    // 执行定时：整块现画，默认「每天 09:30」（0.100.0：老版那一行下拉 / 时刻框已被频率 + 两组胶囊替掉）
    var cadEl = schedNewCadEl();
    if (cadEl) {
      cadEl._cad = null;
      cadEl.removeAttribute('data-cad');
      cadEl.innerHTML = schedCadHtml({ idle: 0 });
      schedCadOf(cadEl);
    }
    // 0.100.2：连败上限在「失败提醒」那一格里，跟着窗一起回默认值
    var maxF = schedNewField('maxFailures');
    if (maxF) maxF.value = '3';
    schedNewField('notify').value = 'toast';
    schedNewField('policy').value = 'deny';
    var taskRadio = document.querySelector('#schedNewEdit input[name="schedNewMode"][value="task"]');
    if (taskRadio) taskRadio.checked = true;
    schedNewModeChanged();
    schedNewCadenceChanged();
    schedNewNotifyChanged();
    schedNewErr('');
    schedNewMsg('');
    var addBtn = $('#schedNewAdd');
    if (addBtn) addBtn.disabled = false;
  }

  function openSchedNew() {
    if (!$('#schedNewEdit')) return;
    resetSchedNew();
    $('#schedNewMask').classList.remove('hidden');
    var task = schedNewField('task');
    if (task && task.focus) task.focus();
    // 0.99.0：例程清单现扫（可能刚存过一条）、电源设置读一次 —— 都不挡开窗
    loadSchedRecipes();
    loadSchedPower();
  }

  function closeSchedNew() {
    var mask = $('#schedNewMask');
    if (!mask) return;
    mask.classList.add('hidden');
  }

  function schedMsg(text, kind) {
    var el = $('#schedMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'notice' + (kind === 'bad' ? ' bad' : kind === 'ok' ? ' ok' : '');
  }

  async function schedPost(path, body) {
    var res = await api(path, { method: 'POST', body: JSON.stringify(body || {}) });
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
  }

  function schedField(name) {
    var box = $('#schedDetail');
    return box ? box.querySelector('[data-f="' + name + '"]') : null;
  }

  /** 名字口径与 src\skill\schedule.mjs 的 normalizeName() 同一套：字母 / 数字 / 中文 / 点 / 下划线 / 连字符，
   *  其它字符收成连字符，首尾的连字符去掉，最多 60 字；收完不合规就返回空串（交给服务端判）。 */
  function schedNormName(text) {
    var cleaned = String(text == null ? '' : text).trim()
      .replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    return /^[A-Za-z0-9._\-\u4e00-\u9fa5]{1,60}$/.test(cleaned) ? cleaned : '';
  }

  /** 登记表里有没有这个名字（登记落成 <名字>.json，Windows 文件名不分大小写，这里也不分）。 */
  function schedNameTaken(name) {
    var key = String(name || '').toLowerCase();
    if (!key) return '';
    for (var i = 0; i < schedState.tasks.length; i++) {
      if (String(schedState.tasks[i].name || '').toLowerCase() === key) return schedState.tasks[i].name;
    }
    return '';
  }

  function schedMarkDirty() {
    if (schedState.dirty) return;
    schedState.dirty = true;
    renderSchedActions();
  }

  async function addSchedTask(btn) {
    var mode = schedNewMode();
    var body = {
      mode: mode,
      idleMin: Number(schedNewField('idle').value),
      maxFailures: Number(schedNewField('maxFailures').value),
      notify: schedNewField('notify').value,
      catchup: !!(schedNewField('catchup') && schedNewField('catchup').checked),
      name: (schedNewField('name').value || '').trim()
    };
    // 节奏（0.100.0）：频率 + 哪几天 + 时间点，整组从胶囊状态里取；不合规矩当场拦
    var cad = schedCadBody(schedNewCadEl());
    if (cad.error) {
      schedNewErr('');
      schedNewMsg(cad.error, 'bad');
      return;
    }
    for (var cadKey in cad.body) {
      if (Object.prototype.hasOwnProperty.call(cad.body, cadKey)) body[cadKey] = cad.body[cadKey];
    }
    if (body.notify === 'cmd') body.notifyCmd = (schedNewField('notifyCmd').value || '').trim();
    if (mode === 'routine') {
      body.routinePath = (schedNewField('routine').value || '').trim();
      // 空路径当场拦（0.99.0）：以前这里只有一行灰字让人自己敲，交上去才报错
      if (!body.routinePath) {
        schedNewErr('');
        schedNewMsg('例程路径还是空的：在上面下拉里选一条；一条都没有就点「打开文件夹」看看那个目录，或先用「录屏教学」录一遍。', 'bad');
        return;
      }
    } else {
      body.task = (schedNewField('task').value || '').trim();
      body.approvePolicy = schedNewField('policy').value;
    }
    // 重名当场拦（0.89.1）：保存不覆盖 —— 名字撞上已有任务就在名字那一行说清，不发请求。
    // 空名字按服务端的取法算一遍（自由任务取任务头 24 字；例程的名字在 routine.json 里，界面算不出，留给服务端兜底）。
    var draftName = schedNormName(body.name) || (mode === 'task' ? schedNormName(body.task.slice(0, 24)) : '');
    var taken = draftName ? schedNameTaken(draftName) : '';
    if (taken) {
      schedNewMsg('');
      schedNewErr('这个名字已经有了：「' + taken + '」—— 换一个再保存（保存不会覆盖旧的那条）。');
      var nameBox = schedNewField('name');
      if (nameBox && nameBox.focus) nameBox.focus();
      return;
    }
    schedNewErr('');
    if (btn) btn.disabled = true;
    schedNewMsg('');
    try {
      var data = await schedPost('/api/schedule/add', body);
      closeSchedNew();
      schedState.dirty = false;
      schedState.sel = data.name;
      applySched(data);
      schedMsg('已加：' + data.name + (body.mode === 'task' ? '。屏幕解锁现在还不知道 —— 在详情里点「试跑一次」，跑一遍它就记下了（会真的跑一遍，可能生成数据）。' : ''), 'ok');
    } catch (error) {
      var why = String((error && error.message) || error);
      var dup = /已经有同名定时任务：([^（]+)/.exec(why);
      if (dup) {
        // 服务端兜底那一路（例程按 routine.json 的名字自动取）：同一句就地报在名字那一行
        schedNewErr('这个名字已经有了：「' + dup[1] + '」—— 换一个再保存（保存不会覆盖旧的那条）。');
        var again = schedNewField('name');
        if (again && again.focus) again.focus();
      } else {
        schedNewMsg('没加成：' + why, 'bad');
      }
      if (btn) btn.disabled = false;
    }
  }

  /**
   * 试跑之后，隔几秒把清单拉一次（0.99.1）：跑完「屏幕解锁」那行才会变。
   * 人在改参数（dirty）时不刷 —— 别把没保存的输入冲掉；离开这一页就停。
   */
  function schedWatchRun() {
    if (schedState.watchTimer) clearInterval(schedState.watchTimer);
    var tries = 0;
    schedState.watchTimer = setInterval(async function () {
      tries += 1;
      var page = $('#schedPage');
      if (tries > 24 || !page || page.classList.contains('hidden')) {
        clearInterval(schedState.watchTimer);
        schedState.watchTimer = 0;
        return;
      }
      if (schedState.dirty) return;
      try {
        var res = await api('/api/schedule');
        applySched(await res.json());
      } catch (error) {
        /* 这一拍没读到就等下一拍 */
      }
    }, 5000);
  }

  async function schedAction(btn) {
    var act = btn.getAttribute('data-sact');
    var name = schedState.sel;
    if (act === 'collapse') {
      schedState.dirty = false;
      schedState.sel = '';
      schedState.rmArm = '';
      renderSchedList();
      renderSchedDetail();
      return;
    }
    if (act === 'discard') { schedState.dirty = false; renderSchedDetail(); return; }
    if (!name) return;
    if (act === 'save') {
      var patch = {
        name: name,
        idleMin: Number(schedField('idle').value),
        maxFailures: Number(schedField('maxFailures').value),
        notify: schedField('notify').value
      };
      var catchupBox = schedField('catchup');
      if (catchupBox) patch.catchup = !!catchupBox.checked;
      // 节奏（0.100.0）：从抽屉里那块胶囊的状态取；不合规矩当场回话，不发请求
      var cadBox = $('#schedDetail .sched-cad');
      var cad = schedCadBody(cadBox);
      if (cad.error) { schedMsg(cad.error, 'bad'); return; }
      for (var cadKey in cad.body) {
        if (Object.prototype.hasOwnProperty.call(cad.body, cadKey)) patch[cadKey] = cad.body[cadKey];
      }
      var cmdInput = schedField('notifyCmd');
      if (cmdInput && !cmdInput.classList.contains('hidden')) patch.notifyCmd = cmdInput.value;
      var policyInput = schedField('policy');
      if (policyInput && !policyInput.classList.contains('hidden')) patch.approvePolicy = policyInput.value;
      btn.disabled = true;
      try {
        var saved = await schedPost('/api/schedule/update', patch);
        schedState.dirty = false;
        applySched(saved);
        schedMsg('已改「' + name + '」：下一拍按新参数走', 'ok');
      } catch (error) {
        schedMsg('没改成：' + (error.message || error), 'bad');
        btn.disabled = false;
      }
      return;
    }
    if (act === 'rm' && schedState.rmArm !== name) {
      schedState.rmArm = name;
      btn.textContent = '确定删';
      var arm = btn;
      setTimeout(function () {
        if (schedState.rmArm === name) {
          schedState.rmArm = '';
          if (arm.isConnected) arm.textContent = '删除';
        }
      }, 4000);
      return;
    }
    var path = act === 'pause' ? '/api/schedule/pause'
      : act === 'resume' ? '/api/schedule/resume'
        : act === 'run' ? '/api/schedule/run'
          : act === 'rm' ? '/api/schedule/remove' : '';
    if (!path) return;
    btn.disabled = true;
    try {
      var data = await schedPost(path, { name: name });
      if (act === 'rm') schedState.sel = '';
      applySched(data);
      var tip = act === 'pause' ? '已暂停「' + name + '」：计划任务还在，只是不会跑'
        : act === 'resume' ? '已启动「' + name + '」' + (data.fromStep ? '（从第 ' + data.fromStep + ' 步接着跑）' : '')
          : act === 'run' ? '开始试跑「' + name + '」（pid ' + data.pid + '），跑完自动刷新试跑结果'
            : '已删除「' + name + '」';
      schedMsg(tip, 'ok');
      if (act === 'run') schedWatchRun();
    } catch (error) {
      schedMsg('操作失败：' + (error.message || error), 'bad');
      btn.disabled = false;
    }
  }

  function bindSchedPage() {
    var tabs = $('#schedTabs');
    if (tabs) {
      tabs.addEventListener('click', function (event) {
        var btn = event.target.closest ? event.target.closest('button[data-stab]') : null;
        if (!btn) return;
        schedState.filter = btn.getAttribute('data-stab');
        var all = tabs.querySelectorAll('button');
        for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === btn);
        renderSchedList();
        renderSchedDetail();
      });
    }
    var q = $('#schedQ');
    if (q) q.addEventListener('input', function () { schedState.q = q.value; renderSchedList(); renderSchedDetail(); });
    var list = $('#schedList');
    if (list) {
      var pick = function (item) {
        if (!item) return;
        var name = item.getAttribute('data-name');
        if (!name) return;
        schedState.dirty = false;
        // 0.74.0：再点一次同一条 = 收起详情（列表铺满）
        schedState.sel = schedState.sel === name ? '' : name;
        schedMsg('');
        renderSchedList();
        renderSchedDetail();
      };
      list.addEventListener('click', function (event) {
        pick(event.target.closest ? event.target.closest('.sched-item') : null);
      });
      list.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        var item = event.target.closest ? event.target.closest('.sched-item') : null;
        if (!item) return;
        event.preventDefault();
        pick(item);
      });
    }
    var detail = $('#schedDetail');
    if (detail) {
      detail.addEventListener('click', function (event) {
        var fix = event.target.closest ? event.target.closest('[data-sleepfix]') : null;
        if (fix) { schedNoSleep(fix); return; }
        // 什么时候跑（0.100.0）：胶囊 / 快捷条 / 「加一个」都归这一处，改完标脏等「保存修改」
        var cad = event.target.closest ? event.target.closest('.sched-cad') : null;
        if (cad && schedCadClick(cad, event.target)) { schedMarkDirty(); return; }
        var btn = event.target.closest ? event.target.closest('button[data-sact]') : null;
        if (btn) schedAction(btn);
      });
      detail.addEventListener('input', function () {
        schedMarkDirty();
      });
      detail.addEventListener('change', function (event) {
        var target = event.target;
        var f = target && target.getAttribute ? target.getAttribute('data-f') : '';
        if (f === 'freq') {
          var cadEl = target.closest ? target.closest('.sched-cad') : null;
          schedCadOf(cadEl).freq = target.value;
          schedCadPaint(cadEl);
        }
        if (f === 'notify') {
          var cmd = detail.querySelector('[data-f="notifyCmd"]');
          if (cmd) cmd.classList.toggle('hidden', target.value !== 'cmd');
        }
        schedMarkDirty();
      });
    }
    var acts = $('#schedActions');
    if (acts) {
      acts.addEventListener('click', function (event) {
        var btn = event.target.closest ? event.target.closest('button[data-sact]') : null;
        if (btn) schedAction(btn);
      });
    }
    var newBtn = $('#schedNew');
    if (newBtn) newBtn.addEventListener('click', openSchedNew);

    /* 新建窗（0.89.1） */
    var newMask = $('#schedNewMask');
    if (newMask) {
      newMask.addEventListener('click', function (event) {
        if (event.target === newMask) closeSchedNew();
      });
      var newClose = $('#schedNewClose');
      if (newClose) newClose.addEventListener('click', closeSchedNew);
      var newCancel = $('#schedNewCancel');
      if (newCancel) newCancel.addEventListener('click', closeSchedNew);
      var newAdd = $('#schedNewAdd');
      if (newAdd) newAdd.addEventListener('click', function () { addSchedTask(newAdd); });
      var newBody = $('#schedNewEdit');
      newBody.addEventListener('click', function (event) {
        var target = event.target;
        if (!target || !target.closest) return;
        if (target.closest('[data-sleepfix]')) { schedNoSleep(target.closest('[data-sleepfix]')); return; }
        // 什么时候跑（0.100.0）：胶囊 / 快捷条 / 「加一个」都归这一处
        var cad = target.closest('.sched-cad');
        if (cad && schedCadClick(cad, target)) return;
        if (target.closest('[data-f="routineRefresh"]')) { loadSchedRecipes(); return; }
        if (target.closest('[data-f="routineOpen"]')) {
          schedPost('/api/recipes/open', {}).then(function (data) {
            schedNewMsg('已在资源管理器里打开：' + (data.dir || ''), 'ok');
          }).catch(function (error) {
            schedNewMsg('没打开：' + String((error && error.message) || error), 'bad');
          });
        }
      });
      newBody.addEventListener('input', function (event) {
        // 改了名字就收掉上一次「这个名字已经有了」—— 那一句只在「加一条」那一下说
        var f = event.target && event.target.getAttribute ? event.target.getAttribute('data-f') : '';
        if (f === 'name') schedNewErr('');
      });
      newBody.addEventListener('change', function (event) {
        var target = event.target;
        var f = target && target.getAttribute ? target.getAttribute('data-f') : '';
        if (f === 'freq') {
          var cadEl = schedNewCadEl();
          schedCadOf(cadEl).freq = target.value;
          schedNewCadenceChanged();
        }
        if (f === 'notify') schedNewNotifyChanged();
        // 例程下拉：选中一条就把路径填进隐藏输入框；选「手动填路径…」才露出来
        if (f === 'routinePick') {
          var input = schedNewField('routine');
          var manual = target.value === '__manual';
          if (input) {
            if (!manual) input.value = target.value;
            input.classList.toggle('hidden', !manual);
            if (manual && input.focus) input.focus();
          }
          schedRecipeTip(manual ? '' : target.value);
          schedNewMsg('');
        }
        if (target && target.name === 'schedNewMode') schedNewModeChanged();
      });
      // 回车 = 加一条（名字框 / 例程路径 / 数字框里都算）；多行任务里回车仍是换行，下拉里回车留给它自己；
      // 「时间点」那个框里回车是「加一个」（0.100.0：那儿回车不该把整条任务交出去）
      newBody.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey) return;
        if (!event.target || event.target.tagName !== 'INPUT') return;
        event.preventDefault();
        if (event.target.getAttribute('data-f') === 'newAt') {
          var cadEl = schedNewCadEl();
          if (cadEl) schedCadClick(cadEl, cadEl.querySelector('[data-f="addTime"]'));
          return;
        }
        addSchedTask($('#schedNewAdd'));
      });
    }
  }

  /**
   * 把一份配置填进「AI 模型配置」表单（首次打开 / 切套 / 存新套后共用）。
   * 0.80.0 抽出这层：多套之后同一个表单要能被「另一套」重填，别把填表的逻辑抄三遍。
   */
  /**
   * 推理档位（2026-11-27 P1）：下拉只列**这个模型真有的档**，下面一行写清「支持哪些 / 从哪知道的」。
   * 服务端回的 effortChoices 是按能力表算好的；老服务端没这个字段时保持静态五档，什么都不动。
   * 空集合 = 这个模型一档都没有：只留「不传」，并告诉人不会发这个参数。
   */
  /** 回到「还没选型号」的静态五档（添加配置时用；避免上一次收窄后的清单漏掉要设的档）。 */
  function resetCfgEffortStatic() {
    var sel = $('#cfgEffort');
    if (!sel) return;
    sel.innerHTML = '<option value="">不传这个参数（最兼容）</option>'
      + '<option value="low">低（快）</option><option value="high">高（默认）</option>'
      + '<option value="max">最大（最慢、最准）</option><option value="none">关掉思考</option>';
    var off = $('#cfgEffortOff');
    if (off) off.checked = false;
    var hint = $('#cfgEffortHint');
    if (hint) hint.textContent = '';
    applyCfgEffortOff();
  }

  function renderCfgEffortOptions(data) {
    var sel = $('#cfgEffort');
    var hint = $('#cfgEffortHint');
    var off = $('#cfgEffortOff');
    if (!sel) return;
    var choices = data && Array.isArray(data.effortChoices) ? data.effortChoices : null;
    if (!choices) { if (hint) hint.textContent = ''; return; }
    var ability = (data && data.effortAbility) || {};
    var cur = (data && data.reasoningEffort) || '';
    var markedOff = choices.length === 0 && ability.source === 'declared';
    cfgState.effortWasOff = markedOff;
    var html = '<option value="">' + (choices.length ? '默认（不传这个参数）' : '不使用档位（不发这个参数）') + '</option>';
    choices.forEach(function (choice) {
      html += '<option value="' + esc(choice.id) + '">' + esc(choice.name) + '</option>';
    });
    sel.innerHTML = html;
    var known = false;
    for (var i = 0; i < choices.length; i += 1) if (choices[i].id === cur) { known = true; break; }
    if (cur && !known) {
      var extra = document.createElement('option');
      extra.value = cur;
      extra.textContent = cur + '（这个模型没有这一档，保存后改成不传）';
      sel.appendChild(extra);
    }
    sel.value = cur;
    if (off) off.checked = markedOff;
    applyCfgEffortOff();
    if (!hint) return;
    if (!choices.length) {
      hint.textContent = markedOff
        ? '已标记「不使用推理档位」：请求里不会带这个参数，聊天菜单里也不显示这一行。'
        : '这个模型没有可调的推理档位（接口目录没给）—— 不选，也不会发这个参数。';
      return;
    }
    var names = choices.map(function (c) { return c.name; }).join(' / ');
    var from = { declared: '你声明过', builtin: '内置表', fallback: '兜底猜的（没查到这家目录）', rejected: '接口曾拒绝过' }[ability.source] || '';
    hint.textContent = '这个模型支持：' + names + '（来源：' + from + '）'
      + (cur && !known ? '；当前存的「' + cur + '」它没有，保存时会改成不传' : '');
  }

  /** 「这个模型不使用推理档位」：勾上 = 下拉禁用（保存时写一条空集合声明）；取消 = 回到目录/内置识别。 */
  function applyCfgEffortOff() {
    var off = $('#cfgEffortOff');
    var sel = $('#cfgEffort');
    if (!off || !sel) return;
    sel.disabled = off.checked;
    if (off.checked) sel.value = '';
  }

  // 换地址 / 换型号时现问服务端（防抖 350ms）。拿不到就静默 —— 这只是提示，不挡保存。
  var cfgEffortTimer = 0;
  function scheduleCfgEffort() {
    if (cfgEffortTimer) clearTimeout(cfgEffortTimer);
    cfgEffortTimer = setTimeout(function () {
      cfgEffortTimer = 0;
      refreshCfgEffort();
    }, 350);
  }

  async function refreshCfgEffort() {
    var baseUrl = $('#cfgBase') ? $('#cfgBase').value.trim() : '';
    var model = $('#cfgModel') ? $('#cfgModel').value.trim() : '';
    var keep = $('#cfgEffort') ? $('#cfgEffort').value : '';
    try {
      var res = await api('/api/effort?baseUrl=' + encodeURIComponent(baseUrl) + '&model=' + encodeURIComponent(model));
      var data = await res.json();
      if (!res.ok || !data.ok) return;
      data.reasoningEffort = keep;
      renderCfgEffortOptions(data);
    } catch (e) { /* 静默：提示不到就算了，不打断填表 */ }
  }

  function fillCfgModelForm(data) {
    // 服务商模板：当前配置命中了哪家就选哪家，否则「自定义」
    var sel = $('#cfgPreset');
    sel.innerHTML = '<option value="">自定义（自己填地址和模型）</option>';
    var matched = '';
    (data.presets || []).forEach(function (preset) {
      var option = document.createElement('option');
      option.value = preset.name;
      option.textContent = preset.name;
      option.title = preset.note || preset.baseUrl;
      sel.appendChild(option);
      if (preset.baseUrl === data.baseUrl) matched = preset.name;
    });
    sel.value = matched;
    $('#cfgBase').value = data.baseUrl || '';
    $('#cfgModel').value = data.model || '';
    renderCfgEffortOptions(data);
    $('#cfgBaseList').innerHTML = (data.presets || []).map(function (preset) {
      return '<option value="' + esc(preset.baseUrl) + '"></option>';
    }).join('');
    cfgModelFetched = [];
    $('#cfgModelWarn').classList.add('hidden');
    $('#cfgModelsHint').classList.add('hidden');
    cfgRebuildModelPick();
    $('#cfgKey').value = '';
    $('#cfgKeyEdit').classList.add('hidden');
    cfgKeyState(data);
    // 0.85.1：切到免费池那套时收掉 API 四行（地址/key 都不是它的）
    cfgFreeMode(data.kind === 'free');
  }

  /**
   * 云端转写兜底的状态话（B4）：配全了没、缺哪一项。
   * 为什么要有：这一项要三样（地址 / 密钥 / 模型名）才成立，缺一样时人点麦克风只会「什么都没发生」——
   * 与其让人猜，不如在设置里就写明缺哪个。服务端只报 ok / url / model / why 四样，密钥不下来。
   */
  function renderCfgVoiceState(data) {
    var box = $('#cfgVoiceState');
    if (!box) return;
    if (!data || data.voiceCloud !== true) {
      box.textContent = '本地听写是 Windows 自带引擎：离线、不要 key；认不准时才走下面这条云端接口。';
      return;
    }
    var ready = data.voiceReady || {};
    box.textContent = ready.ok
      ? '云端兜底已配好：' + ready.url + ' · ' + ready.model + '（本地没出字时自动再转一遍）'
      : '还没配全：' + (ready.why || '转写地址 / 密钥 / 模型名要填全');
  }

  async function openSettings(tab) {
    // 老链接兼容（0.72.0）：#settings-schedule 以前开的是设置里那个 tab，现在定时任务搬成独立一页。
    if (tab === 'schedule') { openSchedPage(); return; }
    var res = await api('/api/config');
    var data = await res.json();
    cfgState.data = data;
    cfgState.clearing = false;
    cfgState.delArm = '';
    cfgState.adding = false;
    // 0.85.2：模型那张表在独立的窗里，打开设置页时它一定是关着的（不收着就不会带着上次的窗进来）
    cfgCloseModelDlg({ quiet: true });
    kbRemoteForm = '';
    clearKbRemoteSecrets();
    fillCfgModelForm(data);
    renderCfgProfiles(data);

    $('#cfgTimeout').value = String(Math.round((Number(data.timeoutMs) || 120000) / 1000));
    // 1.1.36：0 是「不设上限」这个明确的值，不能再被 Number(x) || 200 吃掉
    $('#cfgSteps').value = String(Number.isFinite(Number(data.maxSteps)) ? Number(data.maxSteps) : 200);
    $('#cfgWallClock').value = String(Math.round((Number.isFinite(Number(data.wallClockMs)) ? Number(data.wallClockMs) : 2 * 3600_000) / 60000));
    $('#cfgRecordSec').value = String(Number.isFinite(Number(data.recordSeconds)) ? Number(data.recordSeconds) : 300);
    renderCfgArchiveOrigins(data);
    // 两个期限（2026-11-26）：草稿到期清、正式技能到期归档；空 / 0 / 非数字一律回显示默认，别让人误存一个 0 天。
    $('#cfgDraftTtl').value = String(Number.isFinite(Number(data.draftTtlDays)) && Number(data.draftTtlDays) > 0 ? Number(data.draftTtlDays) : 5);
    $('#cfgArchiveAfter').value = String(Number.isFinite(Number(data.archiveAfterDays)) && Number(data.archiveAfterDays) > 0 ? Number(data.archiveAfterDays) : 365);
    // 操作权限（2026-12-03）：下拉 = 新会话默认；审批层拆成单独一个勾选（同一条「操作权限」行太挤）。
    $('#cfgPermission').value = PERMISSION_IDS.indexOf(data.permissionDefault) >= 0 ? data.permissionDefault : 'full';
    // 顺手把默认档记进缓存：关掉设置回空桌面时，胶囊画的就是这一档（2026-12-03）
    setPermDefault(data.permissionDefault);
    $('#cfgApprovals').checked = data.approvals === true;
    // 打字守卫（2026-12-04）：开关 + 两个毫秒数。服务端没给（老配置）就按默认 开 / 1200 / 2500 显示，
    // 与 agent.json、core\settings.mjs 的默认值同一个口径 —— 三处不能各说各的。
    $('#cfgTypingGuard').checked = data.typingGuard !== false;
    $('#cfgTypingQuiet').value = String(Number.isFinite(Number(data.typingGuardQuietMs)) ? Number(data.typingGuardQuietMs) : 1200);
    $('#cfgTypingWait').value = String(Number.isFinite(Number(data.typingGuardWaitMs)) ? Number(data.typingGuardWaitMs) : 2500);
    $('#cfgWebSearch').value = data.webSearch === 'free' ? 'free' : 'auto';
    $('#cfgWebFetch').value = data.webFetch === 'free' ? 'free' : 'auto';
    $('#cfgVoiceHotkey').value = data.voiceHotkey || '';
    // 云端转写兜底（B4）：开关 + 地址 + 模型名直填；密钥只显示打码后的样子（有 = 已填过）
    $('#cfgVoiceCloud').checked = data.voiceCloud === true;
    $('#cfgVoiceBaseUrl').value = data.voiceBaseUrl || '';
    $('#cfgVoiceModel').value = data.voiceModel || '';
    $('#cfgVoiceApiKey').value = '';
    $('#cfgVoiceApiKey').placeholder = data.voiceApiKeyMasked
      ? '已填（' + data.voiceApiKeyMasked + '）· 要换就重填，留空 = 保持原来那个'
      : '转写密钥（留空 = 用主模型的 key）';
    renderCfgVoiceState(data);
    // 更新渠道 / 更新地址（B5）也在这一屏：地址空 = 不联网，状态话讲的是「上次拉到的」还是「没拉到」
    $('#cfgUpdateUrl').value = data.updateUrl || '';
    renderCfgUpdate(data);
    renderCfgAbout(data);
    renderCfgLease();
    cfgSetNotice('');
    $('#cfgSearch').value = '';
    cfgShowTab(tab || cfgState.tab || 'model');
    $('#cfgPage').classList.remove('hidden');
  }

  function closeSettings() {
    // 模型配置窗（0.85.2）骑在设置页上：设置页收起来时它不能留在屏幕上
    cfgCloseModelDlg({ quiet: true });
    var kbDlg = $('#cfgKbRemoteConfirm');
    if (kbDlg && kbDlg.open) kbDlg.close('cancel');
    kbRemoteConfirmAction = '';
    kbRemoteForm = '';
    clearKbRemoteSecrets();
    $('#cfgPage').classList.add('hidden');
    cfgState.clearing = false;
  }

  /**
   * 数字项读数（1.1.36）：空 = 用默认值；**0 = 用户明确填的「不设上限」** ——
   * 以前写成 Number(x) || 默认值，0 被当成没填，填 0 反而回到默认，等于没有「不限」这一档。
   */
  /**
   * 「到限自动归档」的三个勾选框 + 两个期限（2026-11-26）。
   *
   * 三个来源：manual 会话技能（人点「存成技能」）/ auto 会话沉淀（模型自己记）/ kb 知识包（导入的）。
   * 默认口径（用户定的）：**只有会话技能和会话沉淀自动归档**，知识包要人自己勾。
   * 全不勾 = 空数组 = 都不自动归档（人自己按「归档」），不是「回默认」。
   * 服务端没给值（老配置）就按 auto + manual 勾 —— 与 agent 配置的默认值同一口径。
   */
  function renderCfgArchiveOrigins(data) {
    var box = $('#cfgArchiveOrigins');
    if (!box) return;
    var picked = Array.isArray(data && data.archiveOrigins) ? data.archiveOrigins : ['auto', 'manual'];
    var inputs = box.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < inputs.length; i += 1) inputs[i].checked = picked.indexOf(inputs[i].value) >= 0;
  }
  function pickedArchiveOrigins() {
    var box = $('#cfgArchiveOrigins');
    if (!box) return ['auto', 'manual'];
    var out = [];
    var inputs = box.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < inputs.length; i += 1) if (inputs[i].checked) out.push(inputs[i].value);
    return out;
  }

  function cfgNumber(sel, fallback) {
    var el = $(sel);
    var raw = el ? String(el.value == null ? '' : el.value).trim() : '';
    if (raw === '') return fallback;
    var num = Number(raw);
    return Number.isFinite(num) ? Math.max(0, Math.round(num)) : fallback;
  }

  /**
   * 保存（0.34.0 起两种入口）：
   *   saveSettings()                    —— 页头「保存」：把这一页的改动全存下来（老行为）；
   *   saveSettings({ keyOnly: true })   —— key 行里的「保存」（0.35.2 从「存进本机」改名）：只发 key，别把半改的其它字段一起存。
   *
   * 为什么加 keyOnly（2026-11-15 用户实测）：旧界面里粘完 key 只有「取消」，唯一的保存入口是页头那颗，
   * 用户不知道 key 也要靠它 —— 于是「API KEY 不知道怎么保存」。现在就在原地存、原地给回执。
   */
  async function saveSettings(opts) {
    var keyOnly = Boolean(opts && opts.keyOnly);
    // 添加中（0.82.1）：key 行那颗「保存」也是整张表单的保存，不能只发 key ——
    // 否则这一套还没建出来，key 先盖到当前那套头上。
    if (keyOnly && cfgState.adding) keyOnly = false;
    var key = $('#cfgKey').value.trim();
    if (keyOnly && !key && !cfgState.clearing) {
      cfgSetNotice('还没粘 key', 'bad');
      $('#cfgKey').focus();
      return;
    }
    var patch;
    if (keyOnly) {
      patch = {};
      if (key) patch.apiKey = key;
      // 转写密钥（B4）：留空 = 保持原来那个（服务端收到空串会把它清掉，所以没填就不发这一项）
      var voiceKey = $('#cfgVoiceApiKey').value.trim();
      if (voiceKey) patch.voiceApiKey = voiceKey;
      if (cfgState.clearing) patch.clearKey = true;
    } else {
      var effortOffNow = $('#cfgEffortOff') && $('#cfgEffortOff').checked;
      patch = {
        baseUrl: $('#cfgBase').value.trim(),
        model: $('#cfgModel').value.trim(),
        // 推理等级（0.80.0）：空 = 不传这个参数，服务商自己定。
        // 2026-11-27 P1：勾了「不使用档位」→ 存空串，并让服务端写一条空集合声明（effortDisable）。
        reasoningEffort: effortOffNow ? '' : $('#cfgEffort').value,
        maxSteps: cfgNumber('#cfgSteps', 200),
        // 整轮墙钟预算（1.1.36）：页面按分钟，服务端收毫秒；0 = 不限（别当成没填）
        wallClockMs: cfgNumber('#cfgWallClock', 120) * 60000,
        timeoutMs: Math.round((Number($('#cfgTimeout').value) || 120) * 1000),
        // 操作权限（2026-12-03）：四档默认档 + 单独的审批层勾选
        permissionDefault: $('#cfgPermission').value,
        approvals: $('#cfgApprovals').checked === true,
        // 打字守卫（2026-12-04）：开关 + 安静线 + 最多等。0 是有意义的值（不等待），用 cfgNumber 保留它。
        typingGuard: $('#cfgTypingGuard').checked === true,
        typingGuardQuietMs: cfgNumber('#cfgTypingQuiet', 1200),
        typingGuardWaitMs: cfgNumber('#cfgTypingWait', 2500),
        // 联网通道（0.81.0）：auto = 有 key 走 DeepSeek；free = 只用免费那条
        webSearch: $('#cfgWebSearch').value,
        webFetch: $('#cfgWebFetch').value,
        voiceHotkey: $('#cfgVoiceHotkey').value.trim(),
        // 云端转写兜底（B4）：密钥留空 = 不改（服务端只在给了值时才动那一项，空串会清掉 —— 所以这里不发空）
        voiceCloud: $('#cfgVoiceCloud').checked === true,
        voiceBaseUrl: $('#cfgVoiceBaseUrl').value.trim(),
        voiceModel: $('#cfgVoiceModel').value.trim(),
        // 更新渠道 / 地址（B5）：地址清空 = 以后不再出网检查（保留本机已有那份快照，不删）
        updateChannel: $('#cfgUpdateChannel').value || 'stable',
        updateUrl: $('#cfgUpdateUrl').value.trim(),
        recordSeconds: cfgNumber('#cfgRecordSec', 300),
        // 到限自动归档（2026-11-26）：三个勾选 + 两个期限；全不勾 = []（都不自动归档）
        archiveOrigins: pickedArchiveOrigins(),
        draftTtlDays: cfgNumber('#cfgDraftTtl', 5),
        archiveAfterDays: cfgNumber('#cfgArchiveAfter', 365)
      };
      if (key) patch.apiKey = key;
      if (cfgState.clearing) patch.clearKey = true;
      // 2026-11-27 P1：勾上就写声明、取消就撤掉（只有真改过这一项才发，别把老配置的声明顺手清了）
      if (effortOffNow || cfgState.effortWasOff === true) patch.effortDisable = Boolean(effortOffNow);
      // 添加中（0.82.1）：保存 = 按这张表建一条并切过去（服务端负责名字与顶层镜像）。
      // 地址都没填时服务端回 400「还没有接口地址」，不落半条。
      if (cfgState.adding) {
        patch.addProfile = {
          baseUrl: patch.baseUrl,
          model: patch.model,
          effort: patch.reasoningEffort,
          apiKey: key || ''
        };
      }
    }
    var saveBtn = $('#cfgSave');
    var keyBtn = $('#cfgKeySave');
    saveBtn.disabled = true;
    if (keyBtn) keyBtn.disabled = true;
    try {
      var res = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      var wasAdding = cfgState.adding;
      cfgState.data = data;
      // 存完这一下就把「新会话默认档」换成新的：人还在空桌面上，胶囊要当场变（2026-12-03）
      if (!keyOnly) setPermDefault(data.permissionDefault);
      cfgState.clearing = false;
      cfgState.adding = false;
      $('#cfgKey').value = '';
      $('#cfgKeyEdit').classList.add('hidden');
      cfgKeyState(data);
      if (keyOnly) {
        cfgSetNotice('已存进本机 · key ' + data.apiKeyMasked, 'ok');
      } else if (wasAdding) {
        // 添加（0.82.1）：回执说清「加的是哪一家、现在在用它」
        var added = null;
        (data.profiles || []).forEach(function (p) { if (p.id === data.profileId) added = p; });
        cfgSetNotice('已添加「' + (added ? added.name : '这一套') + '」并切过去 · ' + data.model
          + (data.hasKey ? '' : '（还没填 key）') + ' · 下一轮对话生效', data.hasKey ? 'ok' : '');
        shellSend({ type: 'ui:hotkey', value: data.voiceHotkey || '' });
      } else {
        // 回执里带上联网通道（0.81.0）：用户最关心的就是「我这一格改了到底生效没」。
        const webText = (data.webSearch === 'free' ? '搜索免费' : '搜索自动')
          + (data.webFetch === 'free' ? ' · 抓取免费' : ' · 抓取自动');
        cfgSetNotice('已保存 · ' + data.model + ' · 联网 ' + webText + ' · key ' + data.apiKeyMasked, 'ok');
        shellSend({ type: 'ui:hotkey', value: data.voiceHotkey || '' });
      }
      renderCfgProfiles(data);
      renderCfgAbout(data);
      // 更新那两行也当场对齐（B5）：地址改了，「检查更新」按钮能不能按、状态话是什么，都得立刻对
      renderCfgUpdate(data);
      // 语音那几项刚存进去：按钮露不露脸、状态话当场更新，别等人刷新页面（B4）
      voiceApplyConfig(data);
      refreshUsageMeta();
      loadHealth();
      if (!data.hasKey && !wasAdding) cfgSetNotice('已保存，但还没有 API key', 'bad');
      // 0.85.2：保存完把这扇窗收起来（清单那一行已经是新值）；key 行那颗只存 key 的「保存」例外，
      // 原地留着继续看回执。收窗不丢话 —— 回执同时写进了设置页页脚。
      if (!keyOnly) cfgCloseModelDlg({ keepForm: true });
    } catch (e) {
      cfgSetNotice('没保存上：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      saveBtn.disabled = false;
      if (keyBtn) keyBtn.disabled = false;
    }
  }

  async function cfgFetchModels() {
    var btn = $('#cfgFetchModels');
    var hint = $('#cfgModelsHint');
    /**
     * 没 key 就**先不发请求**（0.27.3，2026-11-14 用户实测）。
     *
     * 为什么：旧代码没 key 也照样问服务商，DeepSeek 回 401 「Authentication Fails (governor)」，
     * 界面上就出现一串英文，读起来像"功能坏了"；而实际只是"还没填 key"。
     * 要不要拦取决于地址：本机 Ollama 这类不需要 key，云端没有 key 必然 401。
     */
    var base = $('#cfgBase').value.trim();
    var typed = $('#cfgKey').value.trim();
    var isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/i.test(base);
    var keyReady = Boolean(typed) || !$('#cfgKeyBadge').classList.contains('none');
    if (!keyReady && !isLocal) {
      hint.className = 'tip warn';
      hint.innerHTML = '先填 API Key 再获取模型 —— 云端服务商没有 key 一律拒绝。'
        + '在下面「API Key」点 <b>更换</b> 把 key 粘进去并保存，回来再点「获取模型」。'
        + '（连本机 Ollama 的话不用 key，把地址填成 <code>http://127.0.0.1:11434/v1</code> 就行）';
      $('#cfgKeyChange').focus();
      return;
    }
    btn.disabled = true;
    hint.className = 'tip';
    hint.textContent = '正在问服务商要模型列表……';
    try {
      var res = await api('/api/models', {
        method: 'POST',
        body: JSON.stringify({
          baseUrl: base,
          apiKey: typed || undefined
        })
      });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      cfgModelFetched = Array.isArray(data.models) ? data.models : [];
      cfgRebuildModelPick();
      hint.className = 'tip';
      hint.innerHTML = data.count
        ? '拿到 <b>' + data.count + '</b> 个模型，下拉里挑一个。'
        : '接口通了，但它一个模型都没报（本地服务可能还没拉模型）。';
      // 名字空着 = 帮它选第一个；已经有名字就留着（再按「不在清单里」提示一次）
      if (data.count && !$('#cfgModel').value.trim()) {
        $('#cfgModel').value = data.models[0];
        cfgSetNotice('已填入：' + data.models[0], 'ok');
      }
      cfgSyncModelPick();
      cfgCheckModelKnown();
    } catch (e) {
      hint.className = 'tip bad';
      hint.textContent = '没拿到模型列表：' + (e && e.message ? e.message : e);
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * 选模板 = 填地址 + 该家的常见型号（0.34.0：型号列表也一起换掉；key 不动）。
   * 换模板会把「获取模型」的旧清单清掉 —— 上家的型号对下家没有意义。
   */
  function cfgPresetChanged() {
    var name = $('#cfgPreset').value;
    var list = (cfgState.data && cfgState.data.presets) || [];
    cfgModelFetched = [];
    $('#cfgModelWarn').classList.add('hidden');
    for (var i = 0; i < list.length; i++) {
      if (list[i].name !== name) continue;
      $('#cfgBase').value = list[i].baseUrl;
      var known = list[i].models && list[i].models.length ? list[i].models : (list[i].model ? [list[i].model] : []);
      if (known.length) $('#cfgModel').value = known[0];
      cfgRebuildModelPick();
      cfgSetNotice('已按「' + list[i].name + '」填好接口' + (list[i].note ? ' · ' + list[i].note : ''));
      if (cfgState.adding) cfgRenderAddState();
      scheduleCfgEffort();
      return;
    }
    // 选了「自定义」这种没有型号清单的服务商：地址不动，下拉只留「点获取模型」那一句
    cfgRebuildModelPick();
    if (cfgState.adding) cfgRenderAddState();
    scheduleCfgEffort();
  }


  /* ---------------------------------------------------------------- 系统集成 / 自定义连接器 */

  var mcpCache = { servers: [], presets: [] };
  /** 已接的连接那行（命令行 · 凭据）默认折叠，哪些摊开了记在这儿（0.82.1） */
  var mcpHowOpen = {};

  function mcpModeTag(mode) {
    return mode === 'write' ? '<span class="tag write">可写</span>' : '<span class="tag">只读</span>';
  }

  function renderMcpRows() {
    var box = $('#mcpList');
    box.replaceChildren();
    var list = mcpCache.servers || [];
    if (!list.length) {
      box.innerHTML = '<div class="none">还没接。选下面的「金蝶云星空」→ 点「保存并试连」就行。</div>';
      return;
    }
    list.forEach(function (server) {
      var row = document.createElement('div');
      row.className = 'mcp-row';
      row.setAttribute('data-name', server.name);
      // 0.82.1（2026-11-19 用户：「这一串折叠不显示，可以展开即可」）：命令行 + 凭据那一长串
      // 默认折成一行省略号，点「展开」或点那行字自己才摊开；展开状态记在 mcpHowOpen，重画不丢。
      var howOpen = Boolean(mcpHowOpen[server.name]);
      row.innerHTML =
        '<div class="head"><span class="name">' + esc(server.name) + '</span>' + mcpModeTag(server.mode) +
        '<span class="tag">' + esc(server.transport) + '</span>' +
        '<button class="erp-link how-more" type="button" data-act="how">' + (howOpen ? '收起' : '展开') + '</button></div>' +
        '<div class="how' + (howOpen ? ' open' : '') + '" title="点一下' + (howOpen ? '收起' : '展开') + '">' + esc(server.how) +
        (server.envKeys && server.envKeys.length ? ' · 凭据：' + esc(server.envKeys.join('、')) : '') + '</div>' +
        '<div class="acts"><button data-act="test">试连</button>' +
        '<button data-act="mode">切成' + (server.mode === 'read' ? '可写' : '只读') + '</button>' +
        '<button data-act="lazy" title="按需加载：只把 list_tools / call_tool 交给模型，工具名由它自己问（接了几十个工具时省上下文）">' +
        (server.lazy ? '改回全量' : '改成按需') + '</button>' +
        '<button data-act="remove">删除</button></div>' +
        '<div class="result"></div>';
      function toggleHow() {
        var how = row.querySelector('.how');
        var open = how.classList.toggle('open');
        mcpHowOpen[server.name] = open;
        row.querySelector('[data-act="how"]').textContent = open ? '收起' : '展开';
        how.setAttribute('title', '点一下' + (open ? '收起' : '展开'));
      }
      row.querySelector('[data-act="how"]').addEventListener('click', toggleHow);
      row.querySelector('.how').addEventListener('click', toggleHow);
      row.querySelector('[data-act="test"]').addEventListener('click', function () { mcpTest(server.name, row); });
      row.querySelector('[data-act="mode"]').addEventListener('click', function () {
        mcpSetMode(server.name, server.mode === 'read' ? 'write' : 'read');
      });
      row.querySelector('[data-act="lazy"]').addEventListener('click', function () {
        mcpSetLazy(server.name, !server.lazy);
      });
      row.querySelector('[data-act="remove"]').addEventListener('click', function () { mcpRemove(server.name); });
      box.appendChild(row);
    });
  }

  async function loadMcp() {
    var res = await api('/api/mcp');
    var data = await res.json();
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    mcpCache = data;
    var sel = $('#mcpPreset');
    sel.replaceChildren();
    var custom = document.createElement('option');
    custom.value = '';
    custom.textContent = '自定义（自己填命令 / 地址）';
    sel.appendChild(custom);
    (data.presets || []).forEach(function (preset) {
      var option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.label;
      option.title = preset.note || '';
      sel.appendChild(option);
    });
    renderMcpRows();
    mcpPresetChanged();
  }

  function mcpPresetChanged() {
    var preset = $('#mcpPreset').value;
    $('#mcpCustom').hidden = Boolean(preset);
    if (!preset) $('#mcpName').value = $('#mcpName').value || '';
    if (preset === 'kingdee') {
      $('#mcpEnv').placeholder = 'KD_ACCT_ID=…\nKD_USERNAME=…\nKD_APP_ID=…\nKD_APP_SEC=…\n（本机设过就不用填）';
    }
  }

  async function openMcp() {
    $('#mcpNotice').textContent = '';
    $('#mcpNotice').className = 'notice';
    $('#mcpMask').classList.remove('hidden');
    dlgShow($('#mcpEdit'), 'mcpEdit');
    try {
      await loadMcp();
    } catch (e) {
      var notice = $('#mcpNotice');
      notice.className = 'notice bad';
      notice.textContent = '读配置失败：' + (e && e.message ? e.message : e);
    }
  }

  function closeMcp() {
    $('#mcpMask').classList.add('hidden');
  }

  function mcpRow(name) {
    return document.querySelector('.mcp-row[data-name="' + String(name).replace(/"/g, '') + '"]');
  }

  async function mcpTest(name, row) {
    var target = row || mcpRow(name);
    var result = target ? target.querySelector('.result') : null;
    if (result) {
      result.className = 'result';
      result.textContent = '正在连……（首次拉包可能要十几秒）';
    }
    try {
      var res = await api('/api/mcp/test', { method: 'POST', body: JSON.stringify({ name: name }) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      if (!data.ok) {
        if (result) {
          result.className = 'result bad';
          result.textContent = '连不上：' + data.error + (data.stderr && data.stderr.length ? '\n' + data.stderr.join('\n') : '');
        }
        return;
      }
      var line = '✓ ' + (data.peer ? data.peer + ' · ' : '') + data.tools + ' 个工具（读 ' + data.read + ' / 写 ' + data.write + '）';
      if (data.mode === 'read') line += ' · 只读接入：' + data.hidden + ' 个写工具不暴露给模型';
      if (result) {
        result.className = 'result ok';
        result.textContent = line;
      }
      var notice = $('#mcpNotice');
      notice.className = 'notice ok';
      notice.textContent = line;
    } catch (e) {
      if (result) {
        result.className = 'result bad';
        result.textContent = '试连失败：' + (e && e.message ? e.message : e);
      }
    }
  }

  async function mcpAdd() {
    var notice = $('#mcpNotice');
    var body = { env: $('#mcpEnv').value, mode: $('#mcpMode').value };
    var preset = $('#mcpPreset').value;
    if (preset) {
      body.preset = preset;
    } else {
      body.name = $('#mcpName').value.trim();
      body.transport = $('#mcpTransport').value;
      body.command = $('#mcpCommand').value.trim();
      body.args = $('#mcpArgs').value.trim();
      body.url = $('#mcpUrl').value.trim();
      if (!body.name) {
        notice.className = 'notice bad';
        notice.textContent = '先给它起个名字（字母开头，比如 erp）';
        return;
      }
    }
    notice.className = 'notice';
    notice.textContent = '正在保存……';
    try {
      var res = await api('/api/mcp/add', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      notice.className = 'notice ok';
      notice.textContent = '已保存：' + data.line + (data.missing && data.missing.length
        ? '\n⚠ 还缺环境变量：' + data.missing.join('、') + '（填在上面的框里再点一次保存）' : '');
      $('#mcpEnv').value = '';
      await loadMcp();
      mcpTest(data.server.name);
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没保存上：' + (e && e.message ? e.message : e);
    }
  }

  async function mcpRemove(name) {
    var notice = $('#mcpNotice');
    try {
      var res = await api('/api/mcp/remove', { method: 'POST', body: JSON.stringify({ name: name }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没删掉');
      notice.className = 'notice ok';
      notice.textContent = '已删除 ' + name;
      await loadMcp();
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没删掉：' + (e && e.message ? e.message : e);
    }
  }

  async function mcpSetMode(name, mode) {
    var notice = $('#mcpNotice');
    try {
      var res = await api('/api/mcp/mode', { method: 'POST', body: JSON.stringify({ name: name, mode: mode }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没改成');
      notice.className = mode === 'write' ? 'notice bad' : 'notice ok';
      notice.textContent = mode === 'write'
        ? '⚠ ' + name + ' 现在是可写：模型能改 ERP 数据了'
        : name + ' 已切成只读，写工具不再暴露';
      await loadMcp();
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没改成：' + (e && e.message ? e.message : e);
    }
  }

  // 按需加载（B3）：工具多的 server 只给模型 list_tools / call_tool 两颗门，工具名与参数由它自己问。
  async function mcpSetLazy(name, lazy) {
    var notice = $('#mcpNotice');
    try {
      var res = await api('/api/mcp/lazy', { method: 'POST', body: JSON.stringify({ name: name, lazy: lazy }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没改成');
      notice.className = 'notice ok';
      notice.textContent = lazy
        ? name + ' 改为按需：模型先问有哪些工具，再挑一个调（省上下文）'
        : name + ' 改回全量：只读工具都直接给模型看';
      await loadMcp();
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没改成：' + (e && e.message ? e.message : e);
    }
  }

  // ---------------- 系统集成（0.76.0 起；原「连 ERP」） ----------------
  var ERP_COLUMNS = [
    { id: 'code', label: '环境编码', always: true },
    { id: 'preset', label: '对接模式' },
    { id: 'url', label: '服务地址' },
    { id: 'acct', label: '账套 / 账号' },
    { id: 'mode', label: '权限' },
    { id: 'enabled', label: '启用' },
    { id: 'selfcheck', label: '自检' },
  ];
  var ERP_COLS_KEY = 'seeact.erp.columns';
  var erpState = {
    meta: null, envs: [], checks: {}, editing: null, clearing: false, loaded: false,
    // 0.41.0：登录式表单的临时状态（都不落盘）
    accounts: [], acctBusy: false, acctForUrl: '', acctError: '', manualAcct: false, codeTouched: false, savedAcct: '',
    secretSaved: false,
  };

  function erpVisibleCols() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(ERP_COLS_KEY) || 'null'); } catch (e) { saved = null; }
    if (!Array.isArray(saved) || !saved.length) {
      return ERP_COLUMNS.filter(function (c) { return c.id !== 'selfcheck'; }).map(function (c) { return c.id; });
    }
    return ERP_COLUMNS.filter(function (c) { return c.always || saved.indexOf(c.id) >= 0; }).map(function (c) { return c.id; });
  }

  function erpSetCols(ids) {
    try { localStorage.setItem(ERP_COLS_KEY, JSON.stringify(ids)); } catch (e) { /* 存不了也不影响这次 */ }
    renderErpTable();
  }

  // 表格尺寸（列宽 + 高度）只有一处可写：localStorage 的 seeact.erp.table = {h, w:{列:px}}
  var ERP_TABLE_KEY = 'seeact.erp.table';
  function erpTablePrefs() {
    try { return JSON.parse(localStorage.getItem(ERP_TABLE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function erpSaveTablePrefs(prefs) {
    try { localStorage.setItem(ERP_TABLE_KEY, JSON.stringify(prefs)); } catch (e) { /* 存不了不影响这次 */ }
  }
  function erpApplyTableHeight() {
    var prefs = erpTablePrefs();
    var body = $('#erpBody');
    if (!body) return;
    if (prefs.h) { body.style.flex = 'none'; body.style.height = prefs.h + 'px'; }
  }

  function renderErpHead() {
    var ids = erpVisibleCols();
    var widths = erpTablePrefs().w || {};
    var cols = '';
    var head = '<tr>';
    function add(id, label) {
      var w = widths[id];
      cols += '<col data-col="' + id + '"' + (w ? ' style="width:' + w + 'px"' : '') + '>';
      head += '<th>' + esc(label) + '<span class="erp-thgrip" data-col="' + id + '"></span></th>';
    }
    for (var i = 0; i < ERP_COLUMNS.length; i++) {
      var col = ERP_COLUMNS[i];
      if (ids.indexOf(col.id) < 0) continue;
      add(col.id, col.label);
    }
    add('acts', '操作');
    head += '</tr>';
    $('#erpColGroup').innerHTML = cols;
    $('#erpHead').innerHTML = head;
  }

  /** 拖表头右缘改列宽、拖底部拖条改高度；双击复位。 */
  function erpBindTableDrag() {
    var body = $('#erpBody');
    var grip = $('#erpGrip');
    if (!body || !grip) return;

    grip.addEventListener('mousedown', function (event) {
      event.preventDefault();
      var startY = event.clientY;
      var startH = body.clientHeight;
      var moved = false;
      grip.classList.add('on');
      function move(e) {
        moved = true;
        var h = Math.max(96, Math.min(startH + e.clientY - startY, window.innerHeight - 220));
        body.style.flex = 'none';
        body.style.height = h + 'px';
      }
      function up() {
        grip.classList.remove('on');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (!moved) return;
        var prefs = erpTablePrefs();
        prefs.h = body.clientHeight;
        erpSaveTablePrefs(prefs);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    grip.addEventListener('dblclick', function () {
      var prefs = erpTablePrefs();
      delete prefs.h;
      erpSaveTablePrefs(prefs);
      body.style.flex = '';
      body.style.height = '';
    });

    $('#erpTable').addEventListener('mousedown', function (event) {
      var node = event.target.closest ? event.target.closest('.erp-thgrip') : null;
      if (!node) return;
      event.preventDefault();
      var id = node.getAttribute('data-col');
      var th = node.parentNode;
      var startX = event.clientX;
      var startW = th.getBoundingClientRect().width;
      var moved = false;
      node.classList.add('on');
      function move(e) {
        moved = true;
        var w = Math.round(Math.max(48, startW + e.clientX - startX));
        var col = $('#erpColGroup').querySelector('col[data-col="' + id + '"]');
        if (col) col.style.width = w + 'px';
        node.setAttribute('data-w', String(w));
      }
      function up() {
        node.classList.remove('on');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (!moved) return;
        var prefs = erpTablePrefs();
        prefs.w = prefs.w || {};
        prefs.w[id] = Number(node.getAttribute('data-w')) || Math.round(th.getBoundingClientRect().width);
        erpSaveTablePrefs(prefs);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    $('#erpTable').addEventListener('dblclick', function (event) {
      var node = event.target.closest ? event.target.closest('.erp-thgrip') : null;
      if (!node) return;
      event.preventDefault();
      var id = node.getAttribute('data-col');
      var prefs = erpTablePrefs();
      if (prefs.w) delete prefs.w[id];
      erpSaveTablePrefs(prefs);
      node.parentNode.style.width = '';
      renderErpHead();
    });
  }

  function erpSecretText(env) {
    return env.hasSecret ? '已保存' : '没录';
  }

  function erpCheckCell(env) {
    var check = erpState.checks[env.code];
    if (!check) return '<span class="erp-dot"><i></i>未自检</span>';
    if (check.busy) return '<span class="erp-dot busy"><i></i>自检中…</span>';
    if (check.ok) {
      return '<span class="erp-dot ok" title="' + esc((check.peer || '') + ' · ' + (check.toolNames || []).length + ' 个工具') + '"><i></i>' +
        esc((check.tools || 0) + ' 个工具') + '</span>';
    }
    return '<span class="erp-dot bad" title="' + esc(check.error || '连不上') + '"><i></i>连不上</span>';
  }

  function renderErpTable() {
    renderErpHead();
    var ids = erpVisibleCols();
    var rows = [];
    for (var i = 0; i < erpState.envs.length; i++) {
      var env = erpState.envs[i];
      var tds = [];
      for (var j = 0; j < ERP_COLUMNS.length; j++) {
        var id = ERP_COLUMNS[j].id;
        if (ids.indexOf(id) < 0) continue;
        if (id === 'code') {
          tds.push('<td><span class="code" data-edit="' + esc(env.code) + '">' + esc(env.code) + '</span>' +
            (env.missing && env.missing.length ? ' <span class="erp-tag off" title="还缺：' + esc(env.missing.join('、')) + '">待补全</span>' : '') +
            // 0.94.0：备注和对接模式同名（SQL Server（只读）这类自动值）时不显示小字 —— 否则看起来像重复了一行。
            (env.note && env.note !== env.presetLabel ? '<div class="dim">' + esc(env.note) + '</div>' : '') + '</td>');
        } else if (id === 'preset') {
          tds.push('<td>' + esc(env.presetLabel) + '</td>');
        } else if (id === 'url') {
          tds.push('<td class="mono">' + esc(env.serverUrl || '—') + '</td>');
        } else if (id === 'acct') {
          tds.push('<td class="mono">' + esc(env.acctId || env.user || '—') + '</td>');
        } else if (id === 'mode') {
          tds.push('<td><span class="erp-tag ' + (env.mode === 'write' ? 'write' : '') + '">' + (env.mode === 'write' ? '可写' : '只读') + '</span></td>');
        } else if (id === 'enabled') {
          tds.push('<td><button class="erp-switch ' + (env.enabled ? 'on' : '') + '" data-toggle="' + esc(env.code) + '" type="button" aria-pressed="' + (env.enabled ? 'true' : 'false') + '"></button></td>');
        } else if (id === 'selfcheck') {
          tds.push('<td>' + erpCheckCell(env) + '</td>');
        }
      }
      tds.push('<td><div class="acts">' +
        '<button class="erp-mini" data-edit="' + esc(env.code) + '">编辑</button>' +
        '<button class="erp-mini" data-check="' + esc(env.code) + '">自检</button>' +
        '<button class="erp-mini danger" data-del="' + esc(env.code) + '">删除</button>' +
        '</div></td>');
      rows.push('<tr>' + tds.join('') + '</tr>');
    }
    $('#erpRows').innerHTML = rows.join('');
    $('#erpEmpty').classList.toggle('hidden', erpState.envs.length > 0);
    $('#erpTable').classList.toggle('hidden', erpState.envs.length === 0);
    if (!erpState.envs.length) {
      $('#erpEmpty').innerHTML = '<b>还没有接系统</b>点上面那张卡片 —— 选一种接法（金蝶云星空 / 自定义 HTTP 接口 / SQL Server / Oracle / 没有接口的系统）。<br>' +
        '命令行也能一条命令搞定：<code>seeact erp save --code KD-TEST …</code>';
    }
    var meta = erpState.meta || {};
    // 页脚只在真有配置读不了的时候出现（路径 / 密钥保护方式这类技术细节不摆给人看）
    var errs = meta.errors || [];
    var foot = $('#erpFoot');
    foot.hidden = errs.length === 0;
    foot.innerHTML = errs.length
      ? '⚠ ' + errs.length + ' 条读不了：' + esc(errs.map(function (e) { return e.code + ' ' + e.error; }).join('；'))
      : '';
  }

  async function loadErp(keepHint) {
    try {
      var res = await api('/api/erp');
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      erpState.meta = data;
      erpState.envs = data.envs || [];
      erpState.loaded = true;
      renderErpTable();
      if (!keepHint) $('#erpHint').textContent = '共 ' + erpState.envs.length + ' 个连接';
      erpApplyHash();
    } catch (e) {
      $('#erpHint').textContent = '读不到环境配置：' + (e && e.message ? e.message : e);
    }
  }

  /* 系统集成（0.76.0）：目录里每一条都是**真能用的接入方式**，不是占位卡。
     「没有接口的系统」那颗不新建连接 —— 那种情况本来就该走屏幕，接个假接口反而是骗人。 */
  var ERP_CARDS = [
    { key: 'kingdee-password', ico: 'K3', name: '金蝶云星空 · 账号密码', desc: '服务地址 + 账套 + 账号', tag: '只读' },
    { key: 'kingdee-secret', ico: 'K3', name: '金蝶云星空 · 应用密钥', desc: '第三方应用登录，工具更全', tag: '可写' },
    { key: 'http', ico: 'HTTP', name: '自定义 HTTP 接口', desc: '任何 REST / 自研系统', tag: '通用' },
    { key: 'sql-server', ico: 'SQL', name: 'SQL Server · 只读查数', desc: '地址 + 库 + 只读账号', tag: '报表' },
    { key: 'oracle', ico: 'ORA', name: 'Oracle · 只读查数', desc: '地址 + 服务名 + 只读账号', tag: '报表' },
    { key: 'gui', ico: '屏幕', name: '没有接口的系统', desc: '不用接：见行直接看屏幕点', tag: '走屏幕' },
  ];

  function renderErpCards() {
    var box = $('#erpCards');
    if (!box || box.getAttribute('data-done')) return;
    box.setAttribute('data-done', '1');
    box.innerHTML = ERP_CARDS.map(function (card) {
      return '<div class="erp-card' + (card.key === 'gui' ? ' plain' : '') + '" data-card="' + esc(card.key) + '" role="button" tabindex="0">' +
        '<span class="ico">' + esc(card.ico) + '</span>' +
        '<span class="tx"><span class="nm">' + esc(card.name) + '</span><span class="ds">' + esc(card.desc) + '</span></span>' +
        '<span class="erp-tag">' + esc(card.tag) + '</span></div>';
    }).join('');
  }

  function erpCardClick(key) {
    if (key === 'kingdee-password') { openErpEdit(null, 'password'); return; }
    if (key === 'kingdee-secret') { openErpEdit(null, 'secret'); return; }
    if (key === 'http') { openConnEdit(null); return; }
    if (key === 'sql-server') { openSqlEdit('sqlserver', null); return; }
    if (key === 'oracle') { openSqlEdit('oracle', null); return; }
    $('#erpHint').textContent = '这类系统不用配连接器：直接让见行看屏幕点软件（see / act）。等它有接口了再来这里接。';
  }

  /** 按编码找一条连接（表里的行、深链、卡片都可能用）。 */
  function erpEnvOf(code) {
    for (var i = 0; i < erpState.envs.length; i++) if (erpState.envs[i].code === code) return erpState.envs[i];
    return null;
  }

  function openErp() {
    $('#erpPage').classList.remove('hidden');
    renderErpCards();
    renderErpTable();
    loadErp();
    loadHealth();
  }

  /** 深链：#erp 直接到环境列表，#erp-new 顺带打开新建，#erp-edit-<编码> 打开编辑。 */
  function erpApplyHash() {
    if (erpState.hashApplied) return;
    var hash = String(location.hash || '').replace(/^#/, '');
    if (hash.indexOf('erp') !== 0) return;
    erpState.hashApplied = true;
    var rest = hash.slice(3);
    if (rest === '-new') setTimeout(function () { openErpEdit(null); }, 60);
    else if (rest.indexOf('-edit-') === 0) {
      var code = decodeURIComponent(rest.slice(6));
      setTimeout(function () {
        var env = erpEnvOf(code);
        if (env && env.preset === 'http') openConnEdit(code);
        else if (env && (env.preset === 'sqlserver' || env.preset === 'oracle')) openSqlEdit(env.preset, code);
        else openErpEdit(code);
      }, 60);
    }
  }

  /* 登录方式（0.46.0）：账号密码 / 应用密钥。这一档只决定「露哪些格子、怎么措辞」，
     真登录由服务端按 loginType 分派到 ValidateUser 或 LoginByAppSecret。 */
  function erpLoginTypeOf() {
    return $('#erpLoginType').value === 'secret' ? 'secret' : 'password';
  }

  function erpWord() {
    return erpLoginTypeOf() === 'secret' ? '密钥' : '口令';
  }

  function erpApplyLoginType(type) {
    var secret = type === 'secret';
    $('#erpAppIdRow').classList.toggle('hidden', !secret);
    $('#erpSecretLabel').textContent = secret ? '应用密钥' : '登录口令';
    if (erpState) erpSetSecretState();
  }

  function erpSyncSecretBadge() {
    var node = $('#erpSecretState');
    if ($('#erpSecret').value.length) {
      node.className = 'erp-badge warn';
      node.innerHTML = '<i></i>待保存';
    } else if (erpState.secretSaved) {
      node.className = 'erp-badge';
      node.innerHTML = '<i></i>已加密保存（留空 = 不修改）';
    } else {
      node.className = 'erp-badge none';
      node.innerHTML = '<i></i>还没录' + erpWord();
    }
  }

  function erpSetSecretState(env) {
    var has = !!(env && env.hasSecret);
    erpState.secretSaved = has;
    $('#erpSecret').placeholder = has ? '已保存（留空 = 不修改）' : (erpLoginTypeOf() === 'secret' ? '应用密钥' : '金蝶登录口令');
    $('#erpClearSecret').style.display = has ? '' : 'none';
    erpSyncSecretBadge();
  }

  function erpSetEnabled(on) {
    var btn = $('#erpEnabled');
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  /* ---------- 登录式表单（0.41.0）：账套下拉 + 自动编码 + 试登录 ---------- */

  function erpFindAccount(id) {
    for (var i = 0; i < erpState.accounts.length; i++) if (erpState.accounts[i].id === id) return erpState.accounts[i];
    return null;
  }

  function erpCurrentAcctId() {
    return erpState.manualAcct ? $('#erpAcct').value.trim() : $('#erpAcctPick').value;
  }

  function erpFillAcctPick(selected) {
    var html = '<option value="">— 请选择账套 —</option>';
    for (var i = 0; i < erpState.accounts.length; i++) {
      var acct = erpState.accounts[i];
      var label = (acct.name || acct.id) + (acct.number ? '（' + acct.number + '）' : '');
      html += '<option value="' + esc(acct.id) + '">' + esc(label) + '</option>';
    }
    // 已保存的账套可能不在当前列表里（服务地址改了 / 列表读不到）—— 留着它，别静默丢配置。
    if (selected && !erpFindAccount(selected)) html += '<option value="' + esc(selected) + '">' + esc(selected) + '（不在列表）</option>';
    var pick = $('#erpAcctPick');
    pick.innerHTML = html;
    pick.value = selected || '';
  }

  function erpSetManual(on) {
    erpState.manualAcct = !!on;
    $('#erpAcctPick').classList.toggle('hidden', !!on);
    $('#erpAcct').classList.toggle('hidden', !on);
    var link = document.getElementById('erpAcctManual');
    if (link) link.textContent = on ? '从列表选' : '手动填 Id';
    if (on) {
      if (!$('#erpAcct').value) $('#erpAcct').value = $('#erpAcctPick').value || erpState.savedAcct || '';
      erpAutoCode();
      $('#erpAcct').focus();
    } else {
      var current = $('#erpAcct').value.trim();
      if (current && !erpFindAccount(current)) erpFillAcctPick(current);
      else $('#erpAcctPick').value = current;
    }
  }

  /** 列表读成功后一律回到下拉：用户点的是「读取账套」，就该看到列表。
   *  手填过的 Id 若不在列表里，保留成一个「（不在列表）」选项，不静默丢掉。 */
  function erpShowPick(value) {
    erpState.manualAcct = false;
    $('#erpAcctPick').classList.remove('hidden');
    $('#erpAcct').classList.add('hidden');
    var link = document.getElementById('erpAcctManual');
    if (link) link.textContent = '手动填 Id';
    erpFillAcctPick(value || '');
  }

  /** 账套 → 环境编码（KD-01）；重名时加 -2，长度守 32。人自己改过编码就不再覆盖。 */
  function erpAutoCode() {
    if (erpState.editing || erpState.codeTouched) return;
    var input = $('#erpCode');
    var acctId = erpCurrentAcctId();
    if (!acctId) { input.value = ''; return; }
    var acct = erpFindAccount(acctId);
    var seed = String(acct && acct.number ? acct.number : acctId.slice(0, 8)).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!seed) { input.value = ''; return; }
    var base = ('KD-' + seed).slice(0, 28);
    var taken = {};
    for (var i = 0; i < erpState.envs.length; i++) taken[erpState.envs[i].code.toLowerCase()] = true;
    var candidate = base;
    var n = 2;
    while (taken[candidate.toLowerCase()]) { candidate = base + '-' + n; n += 1; }
    input.value = candidate;
  }

  function erpAcctMsg(text) {
    var node = document.getElementById('erpAcctMsg');
    if (node) node.textContent = text;
  }

  async function erpLoadAccounts() {
    if (erpState.acctBusy) return;
    var url = $('#erpUrl').value.trim();
    if (!url) { erpAcctMsg('先填服务地址'); $('#erpUrl').focus(); return; }
    erpState.acctBusy = true;
    $('#erpLoadAcct').disabled = true;
    $('#erpAcctPick').disabled = true;
    erpAcctMsg('正在读取账套…');
    try {
      var res = await api('/api/erp/datacenters', { method: 'POST', body: JSON.stringify({ serverUrl: url }) });
      var data = await res.json();
      if (!data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      erpState.accounts = data.accounts || [];
      erpState.acctForUrl = data.serverUrl || url;
      erpState.acctError = '';
      var typed = erpState.manualAcct ? $('#erpAcct').value.trim() : '';
      var selected = typed || erpState.savedAcct ||
        (erpState.accounts.length === 1 ? erpState.accounts[0].id : '');
      erpShowPick(selected);
      erpAutoCode();
      erpAcctMsg('服务器上 ' + erpState.accounts.length + ' 个账套' + (erpState.accounts.length === 1 ? '，已选好' : ''));
    } catch (e) {
      erpState.accounts = [];
      erpState.acctError = String(e && e.message ? e.message : e);
      erpFillAcctPick(erpState.savedAcct);
      erpAcctMsg('读不到账套：' + erpState.acctError);
      // 读不到就直接转手动，别让人对着一个空下拉框猜（0.36.0 那三个空下拉就是这么来的）。
      erpSetManual(true);
    } finally {
      erpState.acctBusy = false;
      $('#erpLoadAcct').disabled = false;
      $('#erpAcctPick').disabled = false;
    }
  }

  function erpLoginResult(cls, text) {
    var notice = $('#erpLoginNotice');
    notice.className = 'notice' + (cls ? ' ' + cls : '');
    notice.textContent = text;
    // 表单比对话框高时回执在下面，点完页脚按钮要能看见它。
    if (notice.scrollIntoView) notice.scrollIntoView({ block: 'nearest' });
  }

  async function erpTestLogin() {
    // 回执写在「应用密钥」下面（整行宽、能换行）；按钮在页脚，所以点完把它滚进视野。
    var btn = $('#erpTestLogin');
    var acctId = erpCurrentAcctId();
    if (!acctId) {
      erpLoginResult('bad', '先选账套');
      return;
    }
    var body = {
      serverUrl: $('#erpUrl').value.trim(),
      acctId: acctId,
      user: $('#erpUser').value.trim(),
      loginType: erpLoginTypeOf(),
      appId: $('#erpAppId').value.trim(),
      secret: $('#erpSecret').value,
      lcid: $('#erpLcid').value,
    };
    // 编辑已有环境且密钥框留空 = 用已存的那份（服务端解）；不会把密文回传到页面。
    if (erpState.editing && !body.secret) body.code = erpState.editing;
    erpLoginResult('', '正在登录…');
    btn.disabled = true;
    try {
      var res = await api('/api/erp/login', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!data.ok) throw new Error(data.error || '登录没通过');
      erpLoginResult('ok', '登录成功：' + (data.acctName || '账套') + ' · ' + (data.userName || '用户'));
    } catch (e) {
      erpLoginResult('bad', '没登进去：' + (e && e.message ? e.message : e));
    } finally {
      btn.disabled = false;
    }
  }

  /* 系统（产品线）下拉：表来自 /api/erp 的 products（后端 ERP_PRODUCTS 是唯一真源，界面不抄一份） */
  function erpFillProducts(selected) {
    var box = $('#erpProduct');
    if (!box) return;
    var list = (erpState.meta && erpState.meta.products) || [];
    var html = '<option value="">— 没指定（按资料自己认） —</option>';
    for (var i = 0; i < list.length; i++) {
      html += '<option value="' + esc(list[i].id) + '">' + esc(list[i].label) + '</option>';
    }
    box.innerHTML = html;
    box.value = selected || '';
    // 表里没有的那条（老配置写了已删掉的产品线）：照原样留着，别悄悄改成「没指定」
    if (selected && box.value !== selected) {
      var extra = document.createElement('option');
      extra.value = selected;
      extra.textContent = selected + '（表里没有这条，重新选一条）';
      box.appendChild(extra);
      box.value = selected;
    }
  }

  function openErpEdit(code, loginType) {
    var env = null;
    for (var i = 0; i < erpState.envs.length; i++) if (erpState.envs[i].code === code) env = erpState.envs[i];
    if (!code) env = null;
    // 从目录卡片进来时带「想用哪种登录」：新建就按它，编辑已有环境仍照原来那档。
    var wantLogin = env ? (env.loginType || 'secret') : (loginType === 'secret' ? 'secret' : 'password');
    erpState.editing = env ? env.code : '';
    erpState.clearing = false;
    erpState.accounts = [];
    erpState.acctBusy = false;
    erpState.acctForUrl = '';
    erpState.acctError = '';
    erpState.manualAcct = false;
    erpState.codeTouched = false;
    erpState.savedAcct = env ? env.acctId || '' : '';
    $('#erpEditTitle').textContent = env ? '编辑连接' : (wantLogin === 'secret' ? '连接金蝶云星空（应用密钥）' : '连接金蝶云星空（账号密码）');
    $('#erpEditNotice').textContent = '';
    $('#erpEditNotice').className = 'notice';
    $('#erpLoginNotice').textContent = '';
    $('#erpLoginNotice').className = 'notice';
    $('#erpCode').value = env ? env.code : '';
    $('#erpCode').disabled = !!env;
    $('#erpAcct').value = env ? env.acctId || '' : '';
    $('#erpUrl').value = env ? env.serverUrl || '' : 'http://127.0.0.1/K3Cloud/';
    $('#erpAppId').value = env ? env.appId || '' : '';
    $('#erpUser').value = env ? env.user || '' : '';
    $('#erpSecret').value = '';
    // 登录方式：编辑已有环境就照它原来那档；新建跟着卡片来（默认「账号密码登录」，客户最熟的那个）。
    $('#erpLoginType').value = wantLogin;
    erpApplyLoginType(wantLogin);
    erpFillProducts(env ? env.product || '' : '');
    $('#erpLcid').value = env ? env.lcid || '2052' : '2052';
    $('#erpConc').value = String(env ? env.concurrency || 2 : 2);
    erpSetEnabled(env ? env.enabled : true);
    $('#erpNote').value = env ? env.note || '' : '';
    $('#erpMode').value = env ? env.mode : 'read';
    $('#erpProjection').textContent = env ? env.line : '（保存后这里显示它会投影成哪条 MCP 配置）';
    $('#erpUpdated').textContent = env ? (env.updatedAt || '—') : '—';
    $('#erpDeleteBtn').style.display = env ? '' : 'none';
    erpSetSecretState(env);
    erpFillAcctPick(env ? env.acctId || '' : '');
    erpSetManual(false);
    erpAcctMsg(env && env.acctId ? '已保存的账套（重新读取可换）' : '点「读取账套」从服务器拉列表');
    erpSetTab('conn');
    $('#erpEditMask').classList.remove('hidden');
    dlgShow($('#erpEdit'), 'erpEdit');
    setTimeout(function () { $('#erpUrl').focus(); }, 30);
    // 和客户端一样：地址一有就去问账套列表；读不到会明确报错并转手动，不留空下拉。
    if ($('#erpUrl').value.trim()) setTimeout(erpLoadAccounts, 80);
  }

  function closeErpEdit() {
    $('#erpEditMask').classList.add('hidden');
    $('#erpEdit').classList.remove('full');
  }

  /* ---------- 自定义 HTTP 连接器（0.76.0） ----------
     一条连接 = 地址 + 认证 + 操作清单。保存走**同一份** /api/erp/save（preset=http）：
     投影、只读闸、密钥打码都复用「系统集成」那套，不另开一条口子。 */
  var CONN_TEMPLATE = [
    { name: 'query_orders', method: 'GET', path: '/api/orders', description: '查订单（只读）',
      query: [{ name: 'status', type: 'string', description: '按状态过滤' }] },
    { name: 'create_order', method: 'POST', path: '/api/orders', description: '建一张订单（会改数据）',
      body: [{ name: 'customer', type: 'string', required: true }, { name: 'amount', type: 'number' }] },
  ];

  function connAuthOf() { return $('#connAuth').value; }

  function connApplyAuth() {
    var type = connAuthOf();
    $('#connHeaderRow').classList.toggle('hidden', type !== 'apikey');
    $('#connSecretRow').classList.toggle('hidden', type === 'none');
  }

  function connSetSecretBadge(env) {
    var badge = $('#connSecretBadge');
    var has = !!(env && env.hasSecret);
    badge.textContent = has ? '已保存' : '没录';
    badge.className = 'erp-tag' + (has ? '' : ' off');
  }

  function openConnEdit(code) {
    var env = code ? erpEnvOf(code) : null;
    if (env && env.preset !== 'http') return;
    $('#connTitle').textContent = env ? '编辑连接（HTTP 接口）' : '新建连接（HTTP 接口）';
    $('#connNotice').textContent = '';
    $('#connNotice').className = 'notice';
    $('#connCode').value = env ? env.code : '';
    $('#connCode').disabled = !!env;
    $('#connUrl').value = env ? env.serverUrl || '' : '';
    $('#connAuth').value = env ? env.authType || 'none' : 'none';
    $('#connHeader').value = env ? env.authHeader || 'X-API-Key' : 'X-API-Key';
    $('#connSecret').value = '';
    $('#connSecret').placeholder = env && env.hasSecret ? '已存过凭据；留空＝不改' : '只存本机（加密），不会写进配置或日志';
    $('#connOps').value = env ? JSON.stringify(env.operations || [], null, 2) : JSON.stringify(CONN_TEMPLATE, null, 2);
    $('#connMode').value = env ? env.mode : 'read';
    $('#connProjection').textContent = env ? env.line : '（保存后这里显示它会投影成哪条 MCP 配置）';
    connApplyAuth();
    connSetSecretBadge(env);
    $('#connMask').classList.remove('hidden');
    dlgShow($('#connEdit'), 'connEdit');
    setTimeout(function () { (env ? $('#connOps') : $('#connCode')).focus(); }, 30);
  }

  function closeConnEdit() {
    $('#connMask').classList.add('hidden');
  }

  async function connSave() {
    var notice = $('#connNotice');
    var ops;
    try {
      ops = JSON.parse($('#connOps').value || '[]');
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '操作清单不是合法 JSON：' + (e && e.message ? e.message : e);
      return;
    }
    var body = {
      code: $('#connCode').value.trim(),
      preset: 'http',
      serverUrl: $('#connUrl').value.trim(),
      authType: connAuthOf(),
      authHeader: $('#connHeader').value.trim(),
      operations: ops,
      secret: $('#connSecret').value,
      mode: $('#connMode').value,
      enabled: true,
      note: 'HTTP 连接器',
    };
    if (!body.code) {
      notice.className = 'notice bad';
      notice.textContent = '先填编码（字母开头，会进工具名 mcp__编码__操作）';
      return;
    }
    notice.className = 'notice';
    notice.textContent = '保存中…';
    try {
      var res = await api('/api/erp/save', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      $('#connProjection').textContent = data.line || data.server.line || '';
      await loadErp(true);
      notice.textContent = '已保存 ' + data.env.code + '，正在试连…';
      var check = await api('/api/erp/test', { method: 'POST', body: JSON.stringify({ code: data.env.code }) });
      var tested = await check.json();
      erpState.checks[data.env.code] = tested;
      renderErpTable();
      if (tested.ok) {
        notice.className = 'notice ok';
        notice.textContent = '✓ ' + (tested.peer ? tested.peer + ' · ' : '') + tested.tools + ' 个工具（读 ' + tested.read + ' / 写 ' + tested.write + '）' +
          (tested.mode === 'read' && tested.hidden ? ' · 只读接入：' + tested.hidden + ' 个写工具不暴露给模型' : '');
      } else {
        notice.className = 'notice bad';
        notice.textContent = '保存了，但试连没通：' + (tested.error || '（没回错因）');
      }
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没保存上：' + (e && e.message ? e.message : e);
    }
  }

  /* ---------- 只读数据库（0.77.0）：SQL Server / Oracle ----------
     给模型的只有三个工具（query / list_tables / describe_table），程序侧拦写语句；
     底线只有一个 —— 用只读账号（这句只留在账号框的 placeholder 里，2026-11-18 用户
     「这些提示都删掉」：对话框里不再挂一条条说明带）。 */
  var SQL_INFO = {
    sqlserver: {
      label: 'SQL Server',
      port: '1433',
      dbLabel: '数据库名',
      dbPlaceholder: 'AIS202401',
      schemaPlaceholder: '留空 = dbo',
      userPlaceholder: '只读账号（别用 sa）',
    },
    oracle: {
      label: 'Oracle',
      port: '1521',
      dbLabel: '服务名',
      dbPlaceholder: 'ORCL',
      schemaPlaceholder: '留空 = 当前账号',
      userPlaceholder: '只读账号（别用 system / sys）',
    },
  };

  function sqlPresetOf() {
    return $('#sqlMask').getAttribute('data-preset') === 'oracle' ? 'oracle' : 'sqlserver';
  }

  function sqlInfo() { return SQL_INFO[sqlPresetOf()]; }

  function sqlApplyPreset(preset) {
    var kind = preset === 'oracle' ? 'oracle' : 'sqlserver';
    var info = SQL_INFO[kind];
    $('#sqlMask').setAttribute('data-preset', kind);
    $('#sqlPort').placeholder = info.port;
    $('#sqlDbLabel').textContent = info.dbLabel;
    $('#sqlDb').placeholder = info.dbPlaceholder;
    $('#sqlSchema').placeholder = info.schemaPlaceholder;
    $('#sqlUser').placeholder = info.userPlaceholder;
    $('#sqlInstanceRow').classList.toggle('hidden', kind === 'oracle');
    $('#sqlEncryptRow').classList.toggle('hidden', kind === 'oracle');
  }

  function sqlSetSecretBadge(env) {
    var badge = $('#sqlSecretBadge');
    var has = !!(env && env.hasSecret);
    badge.textContent = has ? '已保存' : '没录';
    badge.className = 'erp-tag' + (has ? '' : ' off');
  }

  function openSqlEdit(preset, code) {
    var env = code ? erpEnvOf(code) : null;
    var kind = env ? (env.preset === 'oracle' ? 'oracle' : 'sqlserver') : (preset === 'oracle' ? 'oracle' : 'sqlserver');
    sqlApplyPreset(kind);
    $('#sqlTitle').textContent = (env ? '编辑连接（' : '新建连接（') + SQL_INFO[kind].label + ' 只读）';
    $('#sqlNotice').textContent = '';
    $('#sqlNotice').className = 'notice';
    $('#sqlCode').value = env ? env.code : '';
    $('#sqlCode').disabled = !!env;
    $('#sqlHost').value = env ? env.host || '' : '';
    $('#sqlPort').value = env ? env.port || '' : '';
    $('#sqlDb').value = env ? env.database || '' : '';
    $('#sqlInstance').value = env ? env.instance || '' : '';
    $('#sqlUser').value = env ? env.user || '' : '';
    $('#sqlSchema').value = env ? env.schema || '' : '';
    $('#sqlMaxRows').value = env && env.maxRows ? String(env.maxRows) : '2000';
    $('#sqlEncrypt').value = env && env.encrypt ? 'yes' : 'no';
    $('#sqlSecret').value = '';
    $('#sqlSecret').placeholder = env && env.hasSecret ? '已存过口令；留空＝不改' : '只存本机（DPAPI 加密），不会写进配置或日志';
    $('#sqlProjection').textContent = env ? env.line : '（保存后这里显示它会投影成哪条 MCP 配置）';
    sqlSetSecretBadge(env);
    $('#sqlMask').classList.remove('hidden');
    dlgShow($('#sqlEdit'), 'sqlEdit');
    setTimeout(function () { (env ? $('#sqlHost') : $('#sqlCode')).focus(); }, 30);
  }

  function closeSqlEdit() {
    $('#sqlMask').classList.add('hidden');
  }

  function sqlFormBody() {
    var body = {
      preset: sqlPresetOf(),
      code: $('#sqlCode').value.trim(),
      host: $('#sqlHost').value.trim(),
      port: $('#sqlPort').value.trim(),
      database: $('#sqlDb').value.trim(),
      instance: $('#sqlInstance').value.trim(),
      user: $('#sqlUser').value.trim(),
      schema: $('#sqlSchema').value.trim(),
      maxRows: $('#sqlMaxRows').value.trim(),
      encrypt: $('#sqlEncrypt').value === 'yes',
      mode: 'read',
      enabled: true,
      // 0.94.0：不再自动填「SQL Server（只读）」这种和对接模式同名的备注 —— 表里会多出一行一样的字，看着像重复。
      note: '',
    };
    if (body.preset === 'oracle') body.instance = '';
    if ($('#sqlSecret').value) body.secret = $('#sqlSecret').value;
    return body;
  }

  /** 「测试连接」：用表单里这份配置真连一次（还没保存也能测），不落盘。 */
  async function sqlTest() {
    var notice = $('#sqlNotice');
    var body = sqlFormBody();
    if (!body.host) { notice.className = 'notice bad'; notice.textContent = '先填数据库地址'; return; }
    if (!body.database) { notice.className = 'notice bad'; notice.textContent = '先填' + sqlInfo().dbLabel; return; }
    if (!body.user) { notice.className = 'notice bad'; notice.textContent = '先填账号（建议用只读账号）'; return; }
    notice.className = 'notice';
    notice.textContent = '正在连 ' + body.host + '…';
    try {
      var res = await api('/api/erp/sql-test', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      notice.className = 'notice ok';
      notice.textContent = '✓ ' + data.label + ' ' + data.host + ':' + data.port + '/' + data.database +
        ' · ' + data.ms + ' ms' + (data.version ? ' · ' + data.version : '');
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没连上：' + (e && e.message ? e.message : e);
    }
  }

  async function sqlSave() {
    var notice = $('#sqlNotice');
    var body = sqlFormBody();
    if (!body.code) {
      notice.className = 'notice bad';
      notice.textContent = '先填编码（字母开头，会进工具名 mcp__编码__query）';
      return;
    }
    if (!body.host) { notice.className = 'notice bad'; notice.textContent = '先填数据库地址'; return; }
    if (!body.database) { notice.className = 'notice bad'; notice.textContent = '先填' + sqlInfo().dbLabel; return; }
    if (!body.user) { notice.className = 'notice bad'; notice.textContent = '先填账号（建议用只读账号）'; return; }
    notice.className = 'notice';
    notice.textContent = '保存中…';
    try {
      var res = await api('/api/erp/save', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      $('#sqlProjection').textContent = data.line || (data.server && data.server.line) || '';
      await loadErp(true);
      if (data.missing && data.missing.length) {
        notice.className = 'notice bad';
        notice.textContent = '已保存，但还缺：' + data.missing.join('、') + '（补齐后再点保存）';
        return;
      }
      closeSqlEdit();
      $('#erpHint').textContent = '已保存 ' + data.env.code + '：点「自检」真连一次看看，然后用 mcp__' + data.env.code.toLowerCase() + '__query 出报表';
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没保存上：' + (e && e.message ? e.message : e);
    }
  }

  function erpSetTab(name) {
    var tabs = document.querySelectorAll('#erpEditMask .erp-tabs button');
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('on', tabs[i].getAttribute('data-tab') === name);
    $('#erpTabConn').classList.toggle('hidden', name !== 'conn');
    $('#erpTabAdv').classList.toggle('hidden', name !== 'adv');
  }

  async function erpSave() {
    var notice = $('#erpEditNotice');
    var acctId = erpCurrentAcctId();
    var body = {
      code: $('#erpCode').value.trim(),
      preset: 'kingdee',
      acctId: acctId,
      serverUrl: $('#erpUrl').value.trim(),
      loginType: erpLoginTypeOf(),
      appId: $('#erpAppId').value.trim(),
      user: $('#erpUser').value.trim(),
      secret: $('#erpSecret').value,
      lcid: $('#erpLcid').value,
      product: $('#erpProduct').value,
      concurrency: Number($('#erpConc').value),
      enabled: $('#erpEnabled').classList.contains('on'),
      mode: $('#erpMode').value,
      note: $('#erpNote').value,
    };
    if (erpState.clearing) body.clearSecret = true;
    if (!body.acctId) {
      notice.className = 'notice bad';
      notice.textContent = '先选账套（读不到列表就点「手动填 Id」）';
      return;
    }
    if (!body.code) erpAutoCode();
    body.code = $('#erpCode').value.trim();
    if (!body.code) {
      // 人把自动生成的编码删了：允许再生成一次，别拿「没生成出来」挡人。
      erpState.codeTouched = false;
      erpAutoCode();
      body.code = $('#erpCode').value.trim();
    }
    if (!body.code) {
      notice.className = 'notice bad';
      notice.textContent = '环境编码没生成出来 —— 切到「高级」自己填一个（字母开头）';
      return;
    }
    notice.className = 'notice';
    notice.textContent = '保存中…';
    try {
      var res = await api('/api/erp/save', { method: 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      notice.className = data.missing && data.missing.length ? 'notice bad' : 'notice ok';
      notice.textContent = '已保存 ' + data.env.code + ' → ' + data.server.name +
        (data.missing && data.missing.length ? '\n⚠ 还缺：' + data.missing.join('、') + '（补齐后再点自检）' : '');
      await loadErp(true);
      if (!data.missing || !data.missing.length) {
        closeErpEdit();
        $('#erpHint').textContent = '已保存 ' + data.env.code + '：点「自检」验一遍能不能连上';
      }
    } catch (e) {
      notice.className = 'notice bad';
      notice.textContent = '没保存上：' + (e && e.message ? e.message : e);
    }
  }

  async function erpTest(code) {
    erpState.checks[code] = { busy: true };
    renderErpTable();
    try {
      var res = await api('/api/erp/test', { method: 'POST', body: JSON.stringify({ code: code }) });
      var data = await res.json();
      erpState.checks[code] = data;
      $('#erpHint').textContent = data.ok
        ? (data.label
          ? data.code + '：连上了 ' + data.label + ' ' + data.host + ':' + data.port + '/' + data.database + '（' + data.ms + ' ms）· 3 个只读工具'
          : data.code + '：连上了')
        : data.code + '：没连上 —— ' + (data.error || '未知原因');
    } catch (e) {
      erpState.checks[code] = { ok: false, error: String(e && e.message ? e.message : e) };
      $('#erpHint').textContent = code + '：自检请求失败';
    }
    renderErpTable();
  }

  async function erpToggle(code, enabled) {
    try {
      var res = await api('/api/erp/toggle', { method: 'POST', body: JSON.stringify({ code: code, enabled: enabled }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没改成');
      $('#erpHint').textContent = code + (enabled ? ' 已启用' : ' 已停用（工具不再给模型）');
      await loadErp(true);
    } catch (e) {
      $('#erpHint').textContent = '改启用状态失败：' + (e && e.message ? e.message : e);
      await loadErp(true);
    }
  }

  async function erpRemove(code) {
    if (!window.confirm('删掉环境 ' + code + '？密钥和它投影出来的 MCP server 会一起删，模型那边的工具立刻消失。')) return;
    try {
      var res = await api('/api/erp/remove', { method: 'POST', body: JSON.stringify({ code: code }) });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '没删掉');
      $('#erpHint').textContent = '已删除 ' + code;
      closeErpEdit();
      await loadErp(true);
    } catch (e) {
      $('#erpHint').textContent = '没删掉：' + (e && e.message ? e.message : e);
    }
  }

  function renderErpColsPanel() {
    var ids = erpVisibleCols();
    var box = $('#erpCols');
    box.innerHTML = ERP_COLUMNS.filter(function (c) { return !c.always; }).map(function (c) {
      return '<label><input type="checkbox" value="' + esc(c.id) + '"' + (ids.indexOf(c.id) >= 0 ? ' checked' : '') + '>' + esc(c.label) + '</label>';
    }).join('');
    box.classList.toggle('hidden');
  }

  /* 技能输入（0.75.0）：输入框打斜杠弹出本机所有能点名的技能。
     T3（2026-12-15）起发现统一：非知识包场景也进菜单（知识包一装 70+ 条，仍只经 kb-<包> 出现）；
     场景与文件技能存储、生命周期仍分开，菜单只是统一列出。
     口径：主机侧认「小写 kebab、前后是空白或行首」的斜杠名字，大小写都收（见 src\scenes.mjs 的 SLASH_RE），
     菜单只负责把名字插进框里（一律写成小写规范名「/名字 」），不改写用户已经在框里的内容。 */
  var slash = { rows: [], shown: [], active: 0, open: false, loading: false };

  /** 整条消息恰好是「/前缀」才开菜单；「/名字 后面还有活」不开（那时人已经在打字了）。
      正则挂 i：打 /PPT 也开菜单（主机侧 SLASH_RE 同样大小写都认），插进框里的一律是小写规范名。 */
  function slashQuery() {
    var hit = /^\/([a-z0-9-]*)$/i.exec(String($('#input').value || ''));
    return hit ? hit[1] : null;
  }

  async function loadSlashRows() {
    if (slash.rows.length || slash.loading) return slash.rows;
    slash.loading = true;
    try {
      var res = await api('/api/skills');
      var data = await res.json();
      slash.rows = data && Array.isArray(data.skills) ? data.skills : [];
    } catch (e) {
      slash.rows = [];
    } finally {
      slash.loading = false;
    }
    return slash.rows;
  }

  function hideSlashMenu() {
    slash.open = false;
    slash.active = 0;
    $('#slashMenu').hidden = true;
  }

  function showSlashRows(query) {
    var q = String(query || '').toLowerCase();
    var rows = slash.rows.filter(function (row) {
      var name = String(row.name || '').toLowerCase();
      return !q || name.indexOf(q) === 0 || name.indexOf('-' + q) >= 0;
    });
    if (!rows.length) { hideSlashMenu(); return; }
    if (slash.active >= rows.length) slash.active = 0;
    slash.shown = rows;
    slash.open = true;
    var menu = $('#slashMenu');
    menu.replaceChildren();
    var title = document.createElement('div');
    title.className = 'slash-title';
    title.textContent = '技能：↑↓ 选，Enter / Tab 插进输入框，Esc 关；也可以直接打 /名字 再空格';
    menu.appendChild(title);
    rows.forEach(function (row, i) {
      var el = document.createElement('div');
      el.className = 'slash-item' + (i === slash.active ? ' sel' : '');
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', i === slash.active ? 'true' : 'false');
      el.dataset.index = String(i);
      var name = document.createElement('span');
      name.className = 'si-name';
      name.textContent = '/' + row.name;
      var desc = document.createElement('span');
      desc.className = 'si-desc';
      desc.textContent = row.description || '（没写说明）';
      el.appendChild(name);
      el.appendChild(desc);
      if (row.modelInvocable === false) {
        var own = document.createElement('span');
        own.className = 'si-own';
        own.textContent = '只给用户';
        el.appendChild(own);
      }
      menu.appendChild(el);
    });
    menu.hidden = false;
  }

  function showSlashLoading() {
    var menu = $('#slashMenu');
    menu.innerHTML = '<div class="slash-empty">读技能清单…</div>';
    menu.hidden = false;
    slash.open = true;
  }

  function refreshSlashMenu() {
    if (slashQuery() === null) { hideSlashMenu(); return; }
    if (!slash.rows.length) {
      if (slash.loading) return;
      showSlashLoading();
      loadSlashRows().then(function () { refreshSlashMenu(); });
      return;
    }
    showSlashRows(slashQuery());
  }

  function pickSlash() {
    var row = slash.shown[slash.active];
    if (!row) return;
    var input = $('#input');
    input.value = '/' + row.name + ' ';
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    autoGrow();
    hideSlashMenu();
  }

  /* ================= @ 引用当前页 / PPT 页选区（2026-12-07 · P1/P2） =================
   * 输入框里打 @ 弹出两项：「当前浏览器页」把这一页读成一段文字插进光标处；
   * 「PPT 页选区」开页选区窗（点一页、点一段文字插进输入框）。界面这边只调现成动作
   * （context / ppt），不自己拼提示词、也不自己算页面坐标以外的东西。
   *
   * 2026-12-08：原来第三行的「标注当前页」整条撤掉（只能在带调试端口的 Edge 上用，本机默认浏览器是
   * 华为浏览器 → 基本用不了）。能力留在执行核的 browser annotate 动作，由随包技能
   * skills\web-annotate\SKILL.md 教 agent 自己调，界面不再出按钮。
   *
   * 手势判据：@ 必须在词首（行首或前面是空白），且 @ 到光标之间没有空白 ——
   * 所以 a@b.com 这种邮箱、以及在已经打完的字后面补 @，都不会弹菜单、也不会吃掉已打的字。
   */
  var mention = { open: false, active: 0, items: [], page: null, pageAt: 0, err: '', errAt: 0, loading: false };
  var MENTION_PAGE_TTL = 120000;   // 取到的标题 / 指纹留 2 分钟：够人打完一句引用
  var MENTION_ERR_TTL = 60000;     // 失败原因留 1 分钟：免得每敲一个字都重连一次浏览器

  /** 光标前的「词首 @」：在词首就返回 { at: @ 的下标, typed: @ 后已打的字 }，否则 null。 */
  function mentionQuery() {
    var input = $('#input');
    if (!input) return null;
    var text = String(input.value || '');
    var caret = input.selectionStart == null ? text.length : input.selectionStart;
    if (input.selectionEnd != null && input.selectionEnd !== caret) return null;
    var hit = /(^|\s)@([^\s@]{0,8})$/.exec(text.slice(0, caret));
    return hit ? { at: caret - hit[2].length - 1, typed: hit[2] } : null;
  }

  function hideMentionMenu() {
    mention.open = false;
    mention.active = 0;
    var menu = $('#mentionMenu');
    if (menu) { menu.hidden = true; menu.replaceChildren(); }
  }

  function mentionRows() {
    var page = mention.page;
    var down = mention.err;
    return [
      {
        id: 'page',
        name: '当前浏览器页',
        desc: page
          ? String(page.title || '(无标题)') + ' · ' + String(page.fingerprint || '')
          : (down || (mention.loading ? '正在取当前页…' : '点一下取当前页')),
        off: Boolean(down) && !page,
      },
      {
        id: 'ppt',
        name: 'PPT 选区',
        desc: '选一页、点一段文字或图表，把它写进输入框',
        off: false,
      },
    ];
  }

  function showMentionMenu() {
    var menu = $('#mentionMenu');
    if (!menu) return;
    var rows = mentionRows();
    mention.items = rows;
    if (mention.active >= rows.length) mention.active = 0;
    mention.open = true;
    menu.replaceChildren();
    var title = document.createElement('div');
    title.className = 'slash-title';
    title.textContent = '引用：↑↓ 选，Enter 用，Esc 关';
    menu.appendChild(title);
    rows.forEach(function (row, i) {
      var el = document.createElement('div');
      el.className = 'slash-item mention-item' + (i === mention.active ? ' sel' : '') + (row.off ? ' off' : '');
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', i === mention.active ? 'true' : 'false');
      el.dataset.index = String(i);
      var name = document.createElement('span');
      name.className = 'si-name';
      name.textContent = row.name;
      var desc = document.createElement('span');
      desc.className = 'si-desc';
      desc.textContent = row.desc;
      el.appendChild(name);
      el.appendChild(desc);
      menu.appendChild(el);
    });
    menu.hidden = false;
  }

  /** 取当前页。budget 给菜单预取用小的（只要标题 / 指纹），真插进框里要正文就用 8000。 */
  function fetchMentionPage(budget) {
    mention.loading = true;
    showMentionMenu();
    function settle(d) {
      mention.loading = false;
      if (d && d.ok) {
        mention.page = d;
        mention.pageAt = Date.now();
        mention.err = '';
        mention.errAt = 0;
      } else {
        mention.err = (d && d.reason) || '没取到当前页';
        mention.errAt = Date.now();
      }
      if (mention.open) showMentionMenu();
      return d && d.ok ? d : null;
    }
    var body = JSON.stringify({ action: 'context', budget: budget });
    return api('/api/browser/page', { method: 'POST', body: body }).then(
      function (res) { return res.json().catch(function () { return null; }); },
      function () { return null; },
    ).then(settle, function () { return settle(null); });
  }

  function refreshMentionMenu() {
    if (!mentionQuery()) { hideMentionMenu(); return; }
    var now = Date.now();
    if (mention.page && now - mention.pageAt > MENTION_PAGE_TTL) mention.page = null;
    if (mention.err && now - mention.errAt > MENTION_ERR_TTL) { mention.err = ''; mention.errAt = 0; }
    showMentionMenu();
    if (!mention.page && !mention.err && !mention.loading) fetchMentionPage(1200);
  }

  /** 插进输入框：from 给了就替换掉那里到光标的半截 @ 词；插在句中间时前后各补一个换行。 */
  function insertIntoComposer(text, from) {
    var input = $('#input');
    if (!input) return;
    var value = String(input.value || '');
    var caret = input.selectionStart == null ? value.length : input.selectionStart;
    var start = typeof from === 'number' && from >= 0 && from <= caret ? from : caret;
    var before = value.slice(0, start);
    var after = value.slice(caret);
    var block = String(text == null ? '' : text);
    if (before && before.charAt(before.length - 1) !== '\n') block = '\n' + block;
    if (after && after.charAt(0) !== '\n' && block.charAt(block.length - 1) !== '\n') block = block + '\n';
    input.value = before + block + after;
    var pos = before.length + block.length;
    input.focus();
    input.setSelectionRange(pos, pos);
    autoGrow();
  }

  /** 「【当前页 指纹】标题 / 地址 / 正文前 1200 字」—— 给人看得懂，也给模型认得出是哪一页。 */
  function mentionBlock(d) {
    return '【当前页 ' + String(d.fingerprint || '') + '】' + String(d.title || '')
      + '\n' + String(d.url || '')
      + '\n' + String(d.text || '').slice(0, 1200) + '\n';
  }

  async function pickMention() {
    var row = mention.items[mention.active];
    if (!row) return;
    if (row.id === 'ppt') {
      var qp = mentionQuery();
      hideMentionMenu();
      if (qp) insertIntoComposer('', qp.at);
      pptOpen_();
      return;
    }
    hideMentionMenu();
    // 每次真用都重取一次：人可能已经翻过页，菜单里那行只是预取的旧标题。
    var d = await fetchMentionPage(8000);
    if (!d) { showMentionMenu(); return; }   // 灰态 + 原因，框里的字一个不动
    var q2 = mentionQuery();
    insertIntoComposer(mentionBlock(d), q2 ? q2.at : undefined);
  }

  /* ---------------- PPT 页选区 + 动画时间轴（2026-12-07 · P2） ----------------
   * 用户口径：他只想「指着说」和「提意见」，具体改动由 agent 做。所以这一窗**只读**：
   *   · 选项目目录（含 deck.json 或 预览\layout.json）→ 左栏页缩略图；
   *   · 点一页 → 大图 + 图上元素框（layout.json 有坐标时；文字框与图表/图片这些对象都能点）+ 右栏按行拆开的文字；
   *   · 点一行 / 一个框 → 把「【第 N 页 · 这一段】」插进输入框，可带标题与动画摘要；
   *   · 时间轴只画 duration / delay / stagger / targets 与「声明几条 / 实测几条」；
   *   · 没有保存按钮，也不回写 deck.json —— 要改动画说一句，agent 改完再重跑渲染。
   * 数据来源：deck.json（这一页写了什么）+ render.json（声明条数）+ 预览\layout.json（实测条数）。
   */
  var PPT_DIR_KEY = 'seeact.ppt.dir';
  /* 2.9.9：batch = 待发清单（跨页攒着，最后一次性发）；toastTimer = 回执那句自己走开的定时器。 */
  var ppt = { open: false, dir: '', data: null, pages: [], page: 0, picking: false, edit: null, batch: [], toastTimer: 0 };

  function setPptTip(text, bad) {
    var tip = $('#pptTip');
    if (!tip) return;
    tip.textContent = String(text || '');
    tip.classList.toggle('bad', bad === true);
  }

  /** 地址框显示当前项目目录（空就是那句提示），只显示不改写。 */
  function pptShowDir(dir) {
    var box = $('#pptDir');
    var nm = $('#pptDirText');
    if (!box || !nm) return;
    var value = String(dir || '');
    nm.textContent = value || '选 PPT 项目里的 deck.json';
    box.classList.toggle('bare', !value);
    box.title = value || '点这里选 PPT 项目里的 deck.json（选它就是选这个项目）';
  }

  function pptImageUrl(page) {
    return '/api/ppt/shot?dir=' + encodeURIComponent(ppt.dir || '') + '&page=' + encodeURIComponent(page)
      + '&t=' + encodeURIComponent(TOKEN);
  }

  async function pptGet(path, params) {
    var q = [];
    for (var k in params) {
      if (!Object.prototype.hasOwnProperty.call(params, k)) continue;
      if (params[k] == null || params[k] === '') continue;
      q.push(k + '=' + encodeURIComponent(params[k]));
    }
    var res = await api(path + (q.length ? '?' + q.join('&') : ''));
    var d = null;
    try { d = await res.json(); } catch (e) { d = null; }
    if (!res.ok || !d || !d.ok) {
      var err = new Error((d && d.error) || ('这个接口没回数据（HTTP ' + res.status + '）'));
      err.code = d && d.code;
      throw err;
    }
    return d;
  }

  function pptOpen_() {
    ppt.open = true;
    $('#pptMask').classList.remove('hidden');
    ppt.data = null;
    ppt.pages = [];
    ppt.page = 0;
    ppt.dir = '';
    $('#pptWhere').textContent = '';
    pptShowDir('');
    pptRenderAll();
    pptBatchRender();
    var last = '';
    try { last = localStorage.getItem(PPT_DIR_KEY) || ''; } catch (e) { last = ''; }
    if (last) {
      setPptTip('正在读项目…', false);
      pptLoad(last);
    } else {
      setPptTip('点右上「选择PPT源稿」挑项目里那份 deck.json（选 .pptx 也会找到同项目的 deck.json）。', false);
      var pick = $('#pptPick');
      if (pick) pick.focus();
    }
  }

  /**
   * 2.12.0：正文里 deck.json / .pptx 后面那颗「改PPT」—— 一键把面板开在**这个**项目上。
   * 用户 2026-12-08：「出来 deck.json，应该有地方让我点击一键跳转进入修改意见界面。」
   * 口径：同一目录就是它的项目（deck.json 与渲染件 .pptx 放在一起）；已经开着这一份就只把它抬到眼前，
   * 不重读、不清人已经点了的意见。
   */
  function pptOpenAt(file) {
    var p = String(file || '').trim();
    var dir = p.replace(/[\\/][^\\/]*$/, '');
    if (!dir) { pptOpen_(); return; }
    var same = ppt.open && ppt.dir && ppt.dir.toLowerCase() === dir.toLowerCase() && ppt.data;
    if (same) {
      var stage = $('#pptStage');
      if (stage) stage.scrollTop = 0;
      setPptTip('就开着这一份。点页面里的字或图上的对象，写下要改什么。', false);
      return;
    }
    try { localStorage.setItem(PPT_DIR_KEY, dir); } catch (e) { /* 记不住也能看这一次 */ }
    pptOpen_();
  }

  /** 弹 Windows 原生选择框（服务端弹，页面里不再造目录树）：选完自动读一次这个项目。 */
  async function pickPptDir() {
    if (ppt.picking) return;
    ppt.picking = true;
    var btn = $('#pptPick');
    var path = $('#pptDir');
    if (btn) btn.disabled = true;
    if (path) path.disabled = true;
    setPptTip('正在等系统选择框…', false);
    var d = null;
    var res = null;
    try {
      res = await api('/api/ppt/pick', { method: 'POST', body: JSON.stringify({ dir: ppt.dir || '' }) });
      try { d = await res.json(); } catch (e) { d = null; }
    } catch (err) {
      res = null;
      d = null;
    }
    ppt.picking = false;
    if (btn) btn.disabled = false;
    if (path) path.disabled = false;
    if (!res || !d) {
      setPptTip('选择框没弹出来（服务端没回话），关掉这扇再点一次。', true);
      return;
    }
    if (!d.ok && d.cancelled) { setPptTip('没选文件，还是原来那个。', false); return; }
    if (!d.ok) { setPptTip(String(d.error || '这个目录选不了'), true); return; }
    await pptLoad(d.dir);
    if (d.viaPptx) setPptTip('这份 .pptx 的同项目里有 deck.json，已经打开它 —— 面板改的是 deck.json，.pptx 是渲染结果。', false);
  }

  function closePpt() {
    ppt.open = false;
    $('#pptMask').classList.add('hidden');
    $('#pptStage').replaceChildren();
    $('#pptChips').replaceChildren();
    $('#pptAnim').replaceChildren();
    $('#pptPages').replaceChildren();
    pptClearEdit();
    setPptTip('', false);
    var input = $('#input');
    if (input) input.focus();
  }

  function pptBuildPages() {
    var d = ppt.data;
    if (!d) return [];
    var byIndex = {};
    (d.deck && d.deck.pages ? d.deck.pages : []).forEach(function (p) { byIndex[p.index] = byIndex[p.index] || {}; byIndex[p.index].deck = p; });
    (d.render && d.render.pages ? d.render.pages : []).forEach(function (p) { byIndex[p.index] = byIndex[p.index] || {}; byIndex[p.index].render = p; });
    (d.layout && d.layout.slides ? d.layout.slides : []).forEach(function (p) { byIndex[p.page] = byIndex[p.page] || {}; byIndex[p.page].layout = p; });
    (d.images || []).forEach(function (img) { byIndex[img.page] = byIndex[img.page] || {}; byIndex[img.page].image = img; });
    var total = Math.max(Number(d.pageCount) || 0, Object.keys(byIndex).length);
    var out = [];
    for (var i = 1; i <= total; i += 1) {
      var row = byIndex[i] || {};
      out.push({ index: i, deck: row.deck || null, render: row.render || null, layout: row.layout || null, image: row.image || null });
    }
    return out;
  }

  function pptPageData() {
    for (var i = 0; i < ppt.pages.length; i += 1) {
      if (ppt.pages[i].index === ppt.page) return ppt.pages[i];
    }
    return null;
  }

  function pptAppendEmpty(box, text) {
    var el = document.createElement('div');
    el.className = 'ppt-empty';
    el.textContent = text;
    box.appendChild(el);
  }

  function pptRenderPages() {
    var box = $('#pptPages');
    box.replaceChildren();
    if (!ppt.data) { pptAppendEmpty(box, '还没有打开项目。'); return; }
    if (!ppt.pages.length) { pptAppendEmpty(box, '这个项目没有页。'); return; }
    ppt.pages.forEach(function (p) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'ppt-thumb' + (p.index === ppt.page ? ' sel' : '');
      b.setAttribute('data-page', String(p.index));
      b.title = '第 ' + p.index + ' 页';
      var img = document.createElement('img');
      img.alt = '第 ' + p.index + ' 页缩略图';
      img.loading = 'lazy';
      img.src = pptImageUrl(p.index);
      img.onerror = function () {
        if (img.parentNode) img.parentNode.removeChild(img);
        var miss = document.createElement('span');
        miss.className = 'miss';
        miss.textContent = '第 ' + p.index + ' 页没有预览图';
        b.appendChild(miss);
      };
      b.appendChild(img);
      var no = document.createElement('span');
      no.className = 'no';
      no.textContent = String(p.index);
      b.appendChild(no);
      b.addEventListener('click', function () { pptSelectPage(p.index); });
      box.appendChild(b);
    });
  }

  /** 没有文字的对象叫什么：preview.ps1 会给 label（图表1），老 layout.json 只有 kind，这里兜底。 */
  var PPT_OBJECT_NAMES = { chart: '图表', picture: '图片', table: '表格', group: '形状组', smartart: '图示', freeform: '形状', shape: '形状' };
  function pptObjectName(o) { return PPT_OBJECT_NAMES[(o && o.kind) || ''] || '对象'; }
  /** 「图表1 / 图片2 / 形状组1」这类标签 = 图上对象，不是文字段（编辑行的提示语与句子都按这个分岔）。 */
  function pptIsObjectLabel(label) { return /^(图表|图片|表格|形状组|图示|形状|对象)\d+$/.test(String(label || '')); }

  /** layout.json 的坐标是 pt（16:9 = 960×540），按百分比贴到大图上，跟显示尺寸无关。 */
  function pptRenderHits(p) {
    var stage = $('#pptStage');
    var frame = stage ? stage.querySelector('.ppt-frame') : null;
    if (!frame || !p || !p.layout) return;
    var n = 0;
    function put(b, label, text, isObject) {
      if (!b || b.width < 10 || b.height < 6) return;
      n += 1;
      if (n > 40) return;
      var left = Math.max(0, Math.min(100, b.left / 960 * 100));
      var top = Math.max(0, Math.min(100, b.top / 540 * 100));
      var w = Math.max(0.5, Math.min(100 - left, b.width / 960 * 100));
      var h = Math.max(0.5, Math.min(100 - top, b.height / 540 * 100));
      var el = document.createElement('div');
      el.className = isObject ? 'ppt-hit obj' : 'ppt-hit';
      el.style.left = left + '%';
      el.style.top = top + '%';
      el.style.width = w + '%';
      el.style.height = h + '%';
      el.title = '插入「第 ' + p.index + ' 页 · ' + (label || text) + '」';
      var no = document.createElement('b');
      no.textContent = String(n);
      el.appendChild(no);
      el.addEventListener('click', function () { pptSetEdit(p, isObject ? label : null, text); });
      frame.appendChild(el);
    }
    (p.layout.boxes || []).forEach(function (b) {
      if (!b.text || b.text.length < 2) return;
      put(b, null, b.text, false);
    });
    // 2.11.0：图表 / 图片 / 表格 / 形状组 —— 点它跟点一段文字一样，只是「原文」是空的
    (p.layout.objects || []).forEach(function (o) {
      put(o, o.label || pptObjectName(o), '', true);
    });
  }

  /* 2.10.0：框选一块 → 裁成 PNG → 存成附件。
     为什么必须走截图：layout.json 只报文字框，图表、图片、形状在面板上一个可点的点都没有
     （用户原话「这个只能选文字么？不能选图表？…或者可以框选后自动变成截图，配合文字发过去」）。
     存的落点跟 📎 贴进来的图完全一样（/api/attach），所以发送时只要把它塞进 attachments 就行。 */
  async function pptCropAttach(img, box, name) {
    var nw = img.naturalWidth || 0;
    var nh = img.naturalHeight || 0;
    var rect = img.getBoundingClientRect();
    if (!nw || !nh || !rect.width || !rect.height) throw new Error('预览图还没显示出来');
    // 显示尺寸 → 原图尺寸：框是按屏幕像素量的，裁要裁原图，否则图糊
    var sx = box.x / rect.width * nw;
    var sy = box.y / rect.height * nh;
    var sw = box.w / rect.width * nw;
    var sh = box.h / rect.height * nh;
    var cw = Math.max(1, Math.round(sw));
    var ch = Math.max(1, Math.round(sh));
    var canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);
    // 清单行里那张小图直接从这块画，不再向服务端要一遍
    var tw = Math.min(88, cw);
    var th = Math.max(1, Math.round(ch * tw / cw));
    var small = document.createElement('canvas');
    small.width = tw;
    small.height = th;
    small.getContext('2d').drawImage(canvas, 0, 0, tw, th);
    var thumb = small.toDataURL('image/png');
    var blob = await new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { if (b) resolve(b); else reject(new Error('canvas 没给出图')); }, 'image/png');
    });
    var res = await fetch('/api/attach?name=' + encodeURIComponent(name), {
      method: 'POST',
      headers: { 'x-seeact-token': TOKEN, 'content-type': 'image/png' },
      body: blob,
    });
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok || !data.ok || !data.file) throw new Error((data && data.error) || ('存图失败 HTTP ' + res.status));
    data.file.thumb = thumb;
    return data.file;
  }

  /** 框里那块：先留着框当反馈，裁好就把它钉成实线框，并让「改成什么」那一行进入「选区」模式。 */
  async function pptPickRegion(img, box, el) {
    var p = pptPageData();
    if (!p) return;
    setPptTip('正在把框里那块裁成图…', false);
    var name = '见行预览-第' + p.index + '页-选区-' + Date.now().toString(36) + '.png';
    try {
      var file = await pptCropAttach(img, box, name);
      if (el && el.parentNode) el.className = 'ppt-marquee on';
      pptSetEdit(p, '选区', '', file);
      setPptTip('这块已截好（' + file.name + '）：写下要改什么再回车；留空回车 = 只把这张图发过去。不想要这张图就点「不要这张图」', false);
    } catch (err) {
      if (el && el.parentNode) el.parentNode.removeChild(el);
      setPptTip('这块没截成：' + ((err && err.message) || err), true);
    }
  }

  /**
   * 预览图上按住拖 = 框一块。只按不动（<4px）仍旧是点文字块开编辑行 —— 两条路不打架：
   * 拖过 4px 才给 frame 加 picking，那一刻文字块让开，松手不会误开编辑行。
   */
  function pptWireMarquee(frame, img) {
    var drag = null;
    function point(e) {
      var rect = img.getBoundingClientRect();
      return {
        x: Math.min(Math.max(0, e.clientX - rect.left), rect.width),
        y: Math.min(Math.max(0, e.clientY - rect.top), rect.height),
        rect: rect,
      };
    }
    function boxOf(a, b) {
      return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
    }
    function move(e) {
      if (!drag) return;
      drag.to = point(e);
      var box = boxOf(drag.from, drag.to);
      if (!drag.on && (box.w > 4 || box.h > 4)) {
        drag.on = true;
        frame.classList.add('picking');
        drag.el = document.createElement('div');
        drag.el.className = 'ppt-marquee';
        frame.appendChild(drag.el);
      }
      if (!drag.on) return;
      drag.el.style.left = box.x + 'px';
      drag.el.style.top = box.y + 'px';
      drag.el.style.width = box.w + 'px';
      drag.el.style.height = box.h + 'px';
      e.preventDefault();
    }
    function up() {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      var got = drag;
      drag = null;
      if (!got) return;
      frame.classList.remove('picking');
      var box = got.to ? boxOf(got.from, got.to) : { x: 0, y: 0, w: 0, h: 0 };
      // 太小当误触：框删掉，什么都不做（点文字块那条路照旧）
      if (!got.on || box.w < 12 || box.h < 12) {
        if (got.el && got.el.parentNode) got.el.parentNode.removeChild(got.el);
        return;
      }
      pptPickRegion(img, box, got.el);
    }
    frame.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var at = point(e);
      if (at.rect.width < 24 || at.rect.height < 24) return;
      drag = { from: at, to: null, on: false, el: null };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  function pptRenderStage() {
    var stage = $('#pptStage');
    if (!stage) return;
    stage.replaceChildren();
    var p = pptPageData();
    if (!p) { pptAppendEmpty(stage, ppt.data ? '还没有选页。' : '还没有打开项目。'); return; }
    var frame = document.createElement('div');
    frame.className = 'ppt-frame';
    var img = document.createElement('img');
    img.alt = '第 ' + p.index + ' 页预览';
    img.src = pptImageUrl(p.index);
    img.draggable = false;
    img.onload = function () { if (pptPageData() === p) pptRenderHits(p); };
    img.onerror = function () {
      stage.replaceChildren();
      var e = document.createElement('div');
      e.className = 'empty';
      e.textContent = '第 ' + p.index + ' 页没有预览图。先跑 preview.ps1 生成预览，或换一个项目。';
      stage.appendChild(e);
    };
    frame.appendChild(img);
    stage.appendChild(frame);
    pptWireMarquee(frame, img);
  }

  function pptRenderChips() {
    var box = $('#pptChips');
    if (!box) return;
    box.replaceChildren();
    var p = pptPageData();
    var count = $('#pptSideN');
    if (!p) { if (count) count.textContent = ''; pptAppendEmpty(box, ppt.data ? '还没有选页。' : '还没有打开项目。'); return; }
    if (!p.deck) {
      if (count) count.textContent = '';
      pptAppendEmpty(box, '这个项目没有 deck.json，读不到这一页的文字。');
      return;
    }
    var blocks = p.deck.blocks || [];
    if (count) count.textContent = blocks.length + ' 段';
    if (!blocks.length) { pptAppendEmpty(box, '这一页 deck.json 里没有文字。'); return; }
    blocks.forEach(function (b, i) {
      var el = document.createElement('button');
      el.type = 'button';
      el.className = 'ppt-chip';
      el.title = '插入「第 ' + p.index + ' 页 · 这一段」';
      var no = document.createElement('span');
      no.className = 'no';
      no.textContent = String(i + 1);
      var lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = b.label;
      var tx = document.createElement('span');
      tx.className = 'tx';
      tx.textContent = b.text;
      el.appendChild(no);
      el.appendChild(lbl);
      el.appendChild(tx);
      el.addEventListener('click', function () { pptSetEdit(p, b.label, b.text); });
      box.appendChild(el);
    });
  }

  function pptAnimFamilies(p) {
    var anim = p && p.deck && p.deck.animations;
    if (!anim) return [];
    return ['enter', 'exit'].filter(function (fam) { return Boolean(anim[fam]); });
  }

  /** 单族时 render.json 的条数就是这一族；两族都有时只有数组那族数得清，all / text 不猜。 */
  function pptFamilyCount(p, fam) {
    var anim = p && p.deck && p.deck.animations;
    var spec = anim && anim[fam];
    if (!spec) return null;
    if (Array.isArray(spec.targets)) return spec.targets.length;
    var known = p.render && Number.isFinite(p.render.animations) && p.render.animations >= 0 ? p.render.animations : null;
    return pptAnimFamilies(p).length === 1 && known != null ? known : null;
  }

  function pptDeclared(p) {
    if (p && p.render && Number.isFinite(p.render.animations) && p.render.animations >= 0) return p.render.animations;
    var fams = pptAnimFamilies(p);
    if (!fams.length) return 0;
    var sum = 0;
    for (var i = 0; i < fams.length; i += 1) {
      var spec = p.deck.animations[fams[i]];
      if (!Array.isArray(spec.targets)) return null;
      sum += spec.targets.length;
    }
    return sum;
  }

  function pptMeasured(p) {
    if (!p || !p.layout) return null;
    var n = Number(p.layout.animations);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function pptTargetsText(spec, count) {
    if (Array.isArray(spec.targets)) return '形状 ' + spec.targets.join(', ');
    var label = spec.targets === 'text' ? '全部文字' : '全部';
    return count == null ? label : label + '（' + count + ' 个）';
  }

  function pptRenderAnim() {
    var box = $('#pptAnim');
    if (!box) return;
    box.replaceChildren();
    var p = pptPageData();
    var head = document.createElement('div');
    head.className = 'ppt-anim-head';
    var h = document.createElement('h3');
    h.textContent = '动画时间轴';
    head.appendChild(h);
    var decl = pptDeclared(p);
    var meas = pptMeasured(p);
    var consist = document.createElement('span');
    consist.className = 'ppt-consist';
    if (decl == null && meas == null) consist.textContent = '声明 — / 实测 —';
    else if (decl == null) consist.textContent = '声明 — / 实测 ' + meas + ' 条';
    else if (meas == null) consist.textContent = '声明 ' + decl + ' 条 / 实测 —';
    else {
      consist.textContent = '声明 ' + decl + ' 条 / 实测 ' + meas + ' 条 · ' + (decl === meas ? '一致' : '不一致');
      if (decl !== meas) consist.classList.add('warn');
    }
    head.appendChild(consist);
    box.appendChild(head);

    var note = document.createElement('div');
    note.className = 'ppt-anim-note';
    note.textContent = p
      ? '只读：不拖动、不改 deck.json。要改说一句，由 agent 改完再重跑渲染。'
      : '打开一页后，这里列这一页每族动画的时长、延迟、交错与目标。';
    box.appendChild(note);
    if (!p) return;

    var anim = p.deck && p.deck.animations;
    var fams = pptAnimFamilies(p);
    if (!fams.length) {
      pptAppendEmpty(box, p.deck ? '这一页 deck.json 没有配动画。' : '没有 deck.json，读不到动画配置。');
    }
    fams.forEach(function (fam) {
      var spec = anim[fam];
      var label = fam === 'enter' ? '进入' : '退出';
      var count = pptFamilyCount(p, fam);
      var rows = count == null ? 1 : Math.max(1, count);
      var total = spec.delay + Math.max(0, rows - 1) * spec.stagger + spec.duration;
      var span = Math.max(600, total);

      var thead = document.createElement('div');
      thead.className = 'ppt-track-head';
      var tn = document.createElement('span');
      tn.className = 'tn';
      tn.textContent = label;
      var tval = document.createElement('span');
      tval.className = 'val';
      tval.textContent = spec.duration + ' ms · 延迟 ' + spec.delay + ' ms · 交错 ' + spec.stagger + ' ms · 目标 ' + pptTargetsText(spec, count);
      thead.appendChild(tn);
      thead.appendChild(tval);
      box.appendChild(thead);

      var track = document.createElement('div');
      track.className = 'ppt-track';
      var lane = document.createElement('div');
      lane.className = 'ppt-lane';
      var rowH = rows > 12 ? 7 : 9;
      lane.style.height = Math.max(38, rows * rowH + 10) + 'px';
      for (var i = 0; i < rows; i += 1) {
        var blk = document.createElement('div');
        blk.className = 'ppt-blk' + (fam === 'exit' ? ' exit' : '');
        var start = spec.delay + i * spec.stagger;
        var left = Math.min(99, start / span * 100);
        blk.style.left = left + '%';
        blk.style.width = Math.max(1, Math.min(100 - left, spec.duration / span * 100)) + '%';
        blk.style.top = (5 + i * rowH) + 'px';
        blk.style.height = count == null ? '14px' : (rowH - 2) + 'px';
        if (count == null) {
          blk.title = label + ' · 目标 ' + (spec.targets === 'text' ? '全部文字' : '全部')
            + ' · 时长 ' + spec.duration + ' ms · 延迟 ' + spec.delay + ' ms · 交错 ' + spec.stagger + ' ms';
        } else if (Array.isArray(spec.targets)) {
          blk.title = '形状 ' + spec.targets[i] + ' · 时长 ' + spec.duration + ' ms · 延迟 ' + start + ' ms';
        } else {
          blk.title = '第 ' + (i + 1) + ' 个 · 时长 ' + spec.duration + ' ms · 延迟 ' + start + ' ms';
        }
        lane.appendChild(blk);
      }
      track.appendChild(lane);
      box.appendChild(track);

      var axis = document.createElement('div');
      axis.className = 'ppt-axis';
      var a0 = document.createElement('span');
      a0.textContent = '0 ms';
      var a1 = document.createElement('span');
      a1.textContent = '跨度 ' + Math.round(span) + ' ms';
      axis.appendChild(a0);
      axis.appendChild(a1);
      box.appendChild(axis);
    });

    if (p.layout && p.layout.available === false) {
      var off = document.createElement('div');
      off.className = 'ppt-anim-note';
      off.textContent = '预览没接上 PowerPoint 或 WPS，实测条数读不到。';
      box.appendChild(off);
    }
    if (decl != null && meas != null && decl !== meas) {
      var warn = document.createElement('div');
      warn.className = 'ppt-warn';
      warn.textContent = '声明 ' + decl + ' 条、实测 ' + meas + ' 条，对不上。先重跑 render，再看 targets 的形状序号是否超了本页形状数。';
      box.appendChild(warn);
    }
  }

  function pptRenderAll() {
    ppt.pages = pptBuildPages();
    var d = ppt.data;
    $('#pptWhere').textContent = d
      ? ((d.deck && d.deck.title ? d.deck.title + ' · ' : '') + d.pageCount + ' 页')
      : '';
    pptRenderPages();
    pptRenderStage();
    pptRenderChips();
    pptRenderAnim();
  }

  function pptSelectPage(index) {
    var before = ppt.page;
    ppt.page = Number(index) || 0;
    if (before !== ppt.page) pptClearEdit();
    var thumbs = $('#pptPages').children;
    for (var i = 0; i < thumbs.length; i += 1) {
      thumbs[i].classList.toggle('sel', Number(thumbs[i].getAttribute('data-page')) === ppt.page);
    }
    pptRenderStage();
    pptRenderChips();
    pptRenderAnim();
  }

  /** 定位行之后那一行：该页标题 + 动画现状（agent 看这两行就知道改哪儿，不用再问人）。 */
  function pptBlockNote(p, text, withDeck) {
    var extra = [];
    /* 2.9.8：整句必须自带「改哪一份」—— 用户原话「这样交过去的话，系统自动是哪个文件么？」。
       2.9.9：改成清单一起发之后，源稿只在整段开头写一次（每条后面再重复一遍，句子就没法读了）。 */
    if (withDeck !== false && ppt.dir) extra.push('源稿：' + ppt.dir.replace(/[\\/]+$/, '') + '\\deck.json');
    if (p.deck && p.deck.title && p.deck.title !== text) extra.push('标题：' + p.deck.title);
    var anim = p.deck && p.deck.animations;
    if (anim) {
      var parts = [];
      ['enter', 'exit'].forEach(function (fam) {
        var spec = anim[fam];
        if (!spec) return;
        var count = pptFamilyCount(p, fam);
        parts.push((fam === 'enter' ? '进入' : '退出') + ' ' + spec.duration + 'ms/延迟' + spec.delay
          + '/交错' + spec.stagger + '/目标' + pptTargetsText(spec, count));
      });
      if (parts.length) {
        var decl = pptDeclared(p);
        var meas = pptMeasured(p);
        parts.push('声明 ' + (decl == null ? '—' : decl) + ' 条 · 实测 ' + (meas == null ? '—' : meas) + ' 条');
        extra.push('动画：' + parts.join('；'));
      }
    }
    return extra.length ? '\n（' + extra.join('；') + '）' : '';
  }

  /** 插入口径：【第 N 页 · 这一段】，后跟该页标题与动画现状。留空「改成什么」时走这条只引用。 */
  function pptInsertBlock(text) {
    var p = pptPageData();
    if (!p) return;
    var line = '【第 ' + p.index + ' 页 · ' + String(text || '') + '】';
    pptBatchPush(line, pptBlockNote(p, text, false), p.index, String(text || '这一段'), '');
    setPptTip('已加入清单：第 ' + p.index + ' 页 · ' + String(text || '').slice(0, 24), false);
    var input = $('#pptEditText');
    if (input && $('#pptEdit') && !$('#pptEdit').hidden) { input.value = ''; input.focus(); }
  }

  /* 2.9.9：**先攒后发**。用户原话「我有可能几个页面汇总发送，能不能先不发，先汇总所有的页面信息，
     最后统一发送」—— 所以每条意见不再直接塞进输入框，先落进这张清单；底部那颗按钮随清单变：
     0 条 = 关闭，有内容 = 发送 N 条（primary）。发送是真的调 sendMessage，不是往输入框塞字。 */
  function pptBatchPush(line, note, page, label, body, shot, from) {
    ppt.batch.push({ page: page, label: label, line: line, note: note || '', text: String(body || ''),
      shot: shot || null, from: String(from || '') });
    pptBatchRender();
  }

  /** 一条意见拼成一句，三种落点同一个说法：人写的那句话永远是「改动意见：「新文字」」。
      2.12.0 起「加进清单」和「改某一条」共用它，两条路不会拼不一样；
      2.12.1 起不再把原文整段抄进句子（用户 2026-12-08：「这个改成是不是应该改成：改动意见？」
      「其他点具体字段的是不是也是改动意见？」）—— 页 + 段名 / 对象名已能定位，原文一长句子就没法读了；
      from 仍随条目存着，只是不再拼进来。 */
  function pptLineFor(page, label, from, next, shot) {
    if (shot) {
      return next ? '【第 ' + page + ' 页 · 选区】改动意见：「' + next + '」（附图：' + shot.name + '）'
        : '【第 ' + page + ' 页 · 选区】（附图：' + shot.name + '）';
    }
    return '【第 ' + page + ' 页 · ' + label + '】改动意见：「' + next + '」';
  }

  /** 清单 → 面板上的那几行（每条可单独去掉）+ 底部按钮与提示的状态。 */
  function pptBatchRender() {
    var rows = $('#pptBatchRows');
    var box = $('#pptBatch');
    if (!rows) return;
    rows.replaceChildren();
    ppt.batch.forEach(function (item, i) {
      var row = document.createElement('div');
      row.className = 'row';
      if (ppt.edit && ppt.edit.index === i) row.classList.add('on');
      // 2.12.0：整行是按钮 —— 点一下把这条拿回「改成什么」去改（× 仍然只负责删）
      var main = document.createElement('button');
      main.type = 'button';
      main.className = 'main';
      main.title = '改这条：点一下拿回下面的「改成什么」';
      main.setAttribute('aria-label', '改第 ' + (i + 1) + ' 条');
      var where = document.createElement('span');
      where.className = 'where';
      where.textContent = '第 ' + item.page + ' 页 · ' + item.label;
      if (item.shot && item.shot.thumb) {
        var shot = document.createElement('img');
        shot.className = 'shot';
        shot.src = item.shot.thumb;
        shot.alt = '这条意见带的截图';
        shot.title = item.shot.name || '截图';
        main.append(shot);
      }
      var body = document.createElement('span');
      body.className = 't';
      body.textContent = item.text || (item.shot ? '（只贴图）' : '（只引用，不改）');
      body.title = body.textContent;
      main.append(where, body);
      main.addEventListener('click', function () { pptBatchEdit(i); });
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'x';
      x.textContent = '×';
      x.title = '从清单里去掉这条';
      x.setAttribute('aria-label', '去掉第 ' + (i + 1) + ' 条');
      x.addEventListener('click', function () {
        ppt.batch.splice(i, 1);
        // 删掉的正好是手里正在改的那条 → 编辑行收起来（别让人对着空气写）
        if (ppt.edit && ppt.edit.index != null) {
          if (ppt.edit.index === i) pptClearEdit();
          else if (ppt.edit.index > i) ppt.edit.index -= 1;
        }
        pptBatchRender();
      });
      row.append(main, x);
      rows.append(row);
    });
    var count = ppt.batch.length;
    if (box) box.hidden = count === 0;
    var n = $('#pptBatchN');
    if (n) n.textContent = count + ' 条';
    var done = $('#pptDone');
    if (done) {
      done.textContent = count ? '发送 ' + count + ' 条' : '关闭';
      done.classList.toggle('primary', count > 0);
    }
    var hint = $('#pptHint');
    if (hint) {
      var pages = {};
      ppt.batch.forEach(function (item) { pages[item.page] = 1; });
      var pageCount = Object.keys(pages).length;
      hint.textContent = count
        ? '已收集 ' + count + ' 条（' + pageCount + ' 页）：点某条可以改，点右侧一次性交给见行'
        : '点文字、图表或「整页」，写下改成什么，回车加进清单';
    }
  }

  /** 清单 → 一段话：源稿只写一次（2.9.8 的口径不变），每条一行。 */
  function pptBatchText() {
    var head = ['【PPT 页选区】共 ' + ppt.batch.length + ' 条'];
    if (ppt.dir) head.push('源稿：' + ppt.dir.replace(/[\\/]+$/, '') + '\\deck.json');
    var lines = ppt.batch.map(function (item) { return item.line + (item.note || ''); });
    return head.join('\n') + '\n' + lines.join('\n');
  }

  /* 一句底部回执（B7）：和 PPT 那条共用同一个浮层与同一个定时器 —— 同一刻只该有一句，
     不再长第二套样式（那个元素带 role="status" aria-live="polite"，读屏也念得到）。 */
  function toast(text) {
    var el = $('#pptToast');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(ppt.toastTimer);
    ppt.toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2600);
  }

  /* PPT 审阅面板那几条回执照旧走这个名（B7 起它只是 toast 的别名，时长统一 2.6 秒）。 */
  function pptToast(text) { toast(text); }

  /**
   * 真发：空闲时走输入框同一条 sendMessage，气泡立刻出现；面板随即自己关（用户「发送完应该自动关闭」）。
   * 见行还在跑时不再拦着人「等它停手」：和输入框一样排进队列，这一轮收尾自动发（共用 enqueuePayload）。
   * 2.10.0：框选出来的截图跟着这条消息一起发；排队那条也带 text / files，不必先往输入框里塞文件。
   */
  function pptSendBatch() {
    if (!ppt.batch.length) return;
    var running = state.running;
    var count = ppt.batch.length;
    var text = pptBatchText();
    var files = [];
    ppt.batch.forEach(function (item) { if (item.shot) files.push(item.shot); });
    if (running) {
      if (!enqueuePayload(text, files)) return;
      $('#hint').textContent = queueHint();
    }
    ppt.batch = [];
    pptBatchRender();
    closePpt();
    if (running) {
      pptToast('已排队：' + count + ' 条意见' + (files.length ? ' · ' + files.length + ' 张图' : '') + '（这一轮跑完自动发）');
      return;
    }
    try {
      var sent = sendMessage({ value: text }, { text: text, files: files });
      if (sent && typeof sent.catch === 'function') {
        sent.catch(function (err) { pptToast('没发出去：' + ((err && err.message) || err)); });
      }
    } catch (err) {
      pptToast('没发出去：' + ((err && err.message) || err));
      return;
    }
    pptToast('已交给见行：' + count + ' 条意见' + (files.length ? ' · ' + files.length + ' 张图' : ''));
  }

  /** 把预览图上那个框（截图时画的）擦掉：取消选区 / 改完 / 换页都该擦。 */
  function pptDropMarquee() {
    var stage = $('#pptStage');
    if (!stage) return;
    var boxes = stage.querySelectorAll('.ppt-marquee');
    for (var i = 0; i < boxes.length; i += 1) if (boxes[i].parentNode) boxes[i].parentNode.removeChild(boxes[i]);
  }

  function pptClearEdit() {
    ppt.edit = null;
    var bar = $('#pptEdit');
    var input = $('#pptEditText');
    var go = $('#pptEditGo');
    if (bar) bar.hidden = true;
    if (input) input.value = '';
    if (go) go.textContent = '加入';
    var cancel = $('#pptEditCancel');
    if (cancel) cancel.hidden = true;
    var drop = $('#pptEditDrop');
    if (drop) drop.hidden = true;
    pptDropMarquee();
    var whole = $('#pptWhole');
    if (whole) whole.classList.remove('on');
    // 清单里「正在改」的标记跟着走
    var rows = $('#pptBatchRows');
    if (rows) {
      for (var i = 0; i < rows.children.length; i += 1) rows.children[i].classList.remove('on');
    }
  }

  /**
   * 点了一行：记下「改哪一段」，把「改成什么」那一行亮出来并聚焦 —— 定位由面板补全，人只写新文字。
   * 2.12.0：多两个可选参数 —— index = 改清单里的第几条（保存时替换，不再新加一条）；
   * prefill = 把那一条已有的话先填进输入框（改，不是重写）。
   */
  function pptSetEdit(p, label, from, shot, index, prefill) {
    if (!p) return;
    var editing = index == null ? null : Number(index);
    ppt.edit = {
      page: p.index, label: String(label || '这一段'), from: String(from || ''),
      shot: shot || null, index: editing,
    };
    var bar = $('#pptEdit');
    var where = $('#pptEditWhere');
    var input = $('#pptEditText');
    var go = $('#pptEditGo');
    if (bar) bar.hidden = false;
    if (where) {
      where.textContent = '第 ' + p.index + ' 页 · ' + (label || '这一段')
        + (editing == null ? '' : ' · 改第 ' + (editing + 1) + ' 条');
    }
    if (input) {
      input.value = prefill == null ? '' : String(prefill);
      input.placeholder = label === '选区' ? '这块要改什么（留空=只把这张图发过去）'
        : label === '整页' ? '整页的问题（留白、字号、版式）'
        : pptIsObjectLabel(label) ? '这个' + String(label).replace(/\d+$/, '') + '要改什么（留空=只引用它）'
        : '这段改成什么（留空=只引用这一段）';
      input.focus();
      if (input.value) input.setSelectionRange(input.value.length, input.value.length);
    }
    if (go) go.textContent = editing == null ? '加入' : '保存修改';
    var cancel = $('#pptEditCancel');
    if (cancel) cancel.hidden = editing == null;
    var drop = $('#pptEditDrop');
    if (drop) drop.hidden = !ppt.edit.shot;
    var whole = $('#pptWhole');
    if (whole) whole.classList.toggle('on', label === '整页');
    pptBatchRender();
  }

  /** 清单里的一条 → 拿回编辑行：先切到它那一页，再把定位、原文、那句话都摆好。 */
  function pptBatchEdit(i) {
    var item = ppt.batch[i];
    if (!item) return;
    var page = null;
    ppt.pages.forEach(function (pg) { if (pg.index === item.page) page = pg; });
    if (!page) { setPptTip('第 ' + item.page + ' 页已经不在这一版里了：只能删掉这条。', true); return; }
    pptSelectPage(item.page);          // 换页会把编辑行收掉，所以放在设置之前
    pptSetEdit(page, item.label, item.from, item.shot || null, i, item.text);
    setPptTip('正在改第 ' + (i + 1) + ' 条：写完回车就替换掉它（Esc 或「取消」放弃）。', false);
  }

  /** 「不要这张图」：把已经截好的那块撤掉，回到没有选区的状态（可以重新拖一次）。 */
  function pptCancelShot() {
    if (!ppt.edit) return;
    pptClearEdit();
    setPptTip('这张图不要了：可以重新拖一个框，或者直接点文字块。', false);
  }

  /** 拼一句：把「第 N 页 · 这一段」的原文改成什么；输入空就退化成只引用这一段。 */
  function pptApplyEdit() {
    var p = pptPageData();
    if (!p) return;
    var input = $('#pptEditText');
    var next = String((input && input.value) || '').trim();
    var target = ppt.edit && ppt.edit.page === p.index ? ppt.edit : null;
    var shot = target && target.shot ? target.shot : null;
    var editing = target && target.index != null ? target.index : null;
    if (!next && !shot) {
      if (editing != null) { setPptTip('改这条要写清改成什么：空着等于没改（不想改就点「取消」）。', true); return; }
      if (target && target.label === '整页') { setPptTip('整页要写一句问题，比如「留白太多、标题偏小」。', true); return; }
      if (target && pptIsObjectLabel(target.label)) {
        setPptTip('这个' + String(target.label).replace(/\d+$/, '') + '要写一句问题，比如「数字标签看不清、配色太淡」。', true);
        return;
      }
      if (target) { pptInsertBlock(target.from); pptClearEdit(); return; }
      setPptTip('先点一段文字、图上的图表、点「整页」，或在预览图上拖一个框。', true);
      return;
    }
    var label = target ? target.label : '这一选区';
    var from = target ? target.from : '';
    var line = pptLineFor(p.index, label, from, next, shot);
    var note = pptBlockNote(p, from, false);
    /* 改清单里那一条：原地替换，条数与顺序不动；加一条才走 push。 */
    if (editing != null && ppt.batch[editing]) {
      ppt.batch[editing] = { page: p.index, label: label, line: line, note: note,
        text: next, shot: shot, from: from };
      var at = editing;
      pptClearEdit();
      pptBatchRender();
      setPptTip('已改第 ' + (at + 1) + ' 条：' + line, false);
      return;
    }
    pptBatchPush(line, note, p.index, label, next, shot, from);
    setPptTip('已加入清单：第 ' + p.index + ' 页 · ' + label + '（还可以接着写，或换页继续）', false);
    if (shot) {
      // 一张图只配一句：加进清单就把这行收掉，免得下一句又贴上同一张图
      pptClearEdit();
      return;
    }
    // 输入框清空但**留在原地**：同一页要连着改好几段时不用重新点
    if (input) { input.value = ''; input.focus(); }
  }

  async function pptLoad(dir) {
    var value = String(dir || '').trim();
    if (!value) { setPptTip('先选一个项目目录。', true); return; }
    setPptTip('正在读 deck.json 与预览…', false);
    try {
      var d = await pptGet('/api/ppt/project', { dir: value });
      ppt.data = d;
      ppt.dir = d.dir;
      ppt.page = 0;
      try { localStorage.setItem(PPT_DIR_KEY, d.dir); } catch (e) { /* 记不住就下次再选 */ }
      pptShowDir(d.dir);
      setPptTip(d.warnings && d.warnings.length ? d.warnings.join('；') : '', Boolean(d.warnings && d.warnings.length));
      pptRenderAll();
      if (ppt.pages.length) pptSelectPage(ppt.pages[0].index);
      $('#pptStage').scrollTop = 0;
    } catch (err) {
      ppt.data = null;
      ppt.pages = [];
      ppt.page = 0;
      ppt.dir = '';
      pptShowDir(value);   // 地址框留着：让人看清是哪一个目录没读成
      pptRenderAll();
      setPptTip((err && err.message) || '这个目录打不开', true);
    }
  }

  /* ================= 会话内查找（1.1.0 · Ctrl+F） =================
   * 用户要的是「这条会话里刚才那句话在哪」。口径照浏览器 / DSH：
   *   · 窗口里任何地方按 Ctrl+F 都打开（焦点在输入框里也算），再按一次只把光标放回查找框；
   *   · 边打边找：命中就地包成 <mark class="find-hit">，Enter 下一个、Shift+Enter 上一个、Esc 关掉；
   *   · 关掉时逐个换回文本并 normalize —— 会话 DOM 回到「没查过」的样子，不留一次性节点；
   *   · 只搜给人看的字：跳过头像（「AI」「你」每行都有，搜「AI」会满屏命中）与图标 SVG 里的 <title>；
   *   · 设置页 / 系统集成 / 定时任务 / 弹窗开着时不接：那上面按 Ctrl+F 开一条被遮住的条等于没反应。
   * 不碰服务端：只在这条会话已经画出来的 DOM 上做。
   */
  var find = { open: false, query: '', hits: [], cur: -1, timer: 0, rescan: 0, prevFocus: null };

  /** 全页浮层开着吗？各页/各弹窗的隐藏方式两种都有（hidden 属性 / .hidden 类），两种都认。 */
  function findBlocked() {
    var ids = ['cfgPage', 'erpPage', 'schedPage', 'schedNewMask', 'skillPage', 'mcpMask', 'connMask', 'sqlMask', 'erpEditMask', 'modelMask', 'imgBox', 'pptMask'];
    for (var i = 0; i < ids.length; i += 1) {
      var el = document.getElementById(ids[i]);
      if (el && !el.hidden && !el.classList.contains('hidden')) return true;
    }
    return false;
  }

  /** 会话区里能搜的文本节点（文档顺序）。 */
  function findTextNodes() {
    var box = $('#messages');
    var out = [];
    if (!box || typeof document.createTreeWalker !== 'function') return out;
    var walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        var el = node.parentElement;
        if (!el || el.closest('.avatar, svg, script, style, textarea')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (var n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
    return out;
  }

  /** 把现存的 mark 全部换回文本节点，再把相邻文本合并回去（父节点各 normalize 一次）。 */
  function clearFindMarks() {
    var box = $('#messages');
    if (!box) return;
    var marks = box.querySelectorAll('mark.find-hit');
    var parents = [];
    for (var i = 0; i < marks.length; i += 1) {
      var m = marks[i];
      var parent = m.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      if (parents.indexOf(parent) < 0) parents.push(parent);
    }
    for (var j = 0; j < parents.length; j += 1) parents[j].normalize();
  }

  /** 一个文本节点里把所有出现包成 mark。倒序 splitText：前面的索引不会因为后面的拆分而错位。 */
  function markFindHits(node, q, hits) {
    var text = node.nodeValue || '';
    var lower = text.toLowerCase();
    var qLower = q.toLowerCase();
    var at = lower.indexOf(qLower);
    if (at < 0) return;
    var positions = [];
    while (at >= 0) {
      positions.push(at);
      at = lower.indexOf(qLower, at + qLower.length);
    }
    var parent = node.parentNode;
    if (!parent) return;
    var local = [];
    for (var i = positions.length - 1; i >= 0; i -= 1) {
      node.splitText(positions[i] + qLower.length); // 匹配后面的那截先切出来，node 仍是前半段
      var hitText = node.splitText(positions[i]);   // 匹配那一段独立成节点
      var m = document.createElement('mark');
      m.className = 'find-hit';
      parent.insertBefore(m, hitText);
      m.appendChild(hitText);
      local.push(m);
    }
    for (var k = local.length - 1; k >= 0; k -= 1) hits.push(local[k]); // 回到文档顺序
  }

  function findCount() {
    var el = $('#findCount');
    if (!el) return;
    var n = find.hits.length;
    if (!find.query) { el.textContent = ''; el.classList.remove('none'); return; }
    if (!n) { el.textContent = '无匹配'; el.classList.add('none'); return; }
    el.classList.remove('none');
    el.textContent = (find.cur + 1) + ' / ' + n;
  }

  /** 高亮当前那一处并让它露出来（已经完整可见就不动滚动，别跟人抢）。 */
  function findReveal(el) {
    var box = $('#messages');
    if (!box || !el) return;
    var b = box.getBoundingClientRect();
    var r = el.getBoundingClientRect();
    if (r.top >= b.top && r.bottom <= b.bottom) return;
    box.scrollTop += r.top - b.top - box.clientHeight / 2 + r.height / 2;
  }

  function findPaint(scroll) {
    for (var i = 0; i < find.hits.length; i += 1) {
      if (i === find.cur) find.hits[i].classList.add('cur');
      else find.hits[i].classList.remove('cur');
    }
    findCount();
    if (scroll && find.cur >= 0) findReveal(find.hits[find.cur]);
  }

  /** 重扫：keep = 尽量停在原来那一处（流式重画 / 重扫时用），否则回到第一个。 */
  function findRun(keep) {
    var oldCur = find.cur;
    clearFindMarks();
    find.hits = [];
    find.cur = -1;
    if (!find.query) { findCount(); return; }
    var nodes = findTextNodes();
    for (var i = 0; i < nodes.length; i += 1) markFindHits(nodes[i], find.query, find.hits);
    find.cur = find.hits.length ? Math.max(0, Math.min(keep ? oldCur : 0, find.hits.length - 1)) : -1;
    findCount();
    findPaint(true);
  }

  function findStep(delta) {
    if (!find.hits.length) return;
    find.cur = (find.cur + delta + find.hits.length) % find.hits.length;
    findPaint(true);
  }

  function openFind() {
    if (document.documentElement.classList.contains('compact')) return; // 小窗里没有对话区
    var bar = $('#findBar');
    if (!bar || findBlocked()) return;
    var opening = !find.open;
    if (opening) {
      find.open = true;
      find.prevFocus = document.activeElement;
      bar.hidden = false;
      // 条子占掉一行高，消息区跟着变矮：原本贴着底的就还贴着底（不贴底的人在翻旧消息，别动他）。
      if (followTail.on) scrollBottom(true);
      // 选中一段字再按 Ctrl+F：把它填进查找框（浏览器同款手感）。只认落在对话区里的选区。
      var sel = window.getSelection ? String(window.getSelection()) : '';
      var anchor = window.getSelection && window.getSelection().anchorNode;
      var box = $('#messages');
      var host = anchor ? (anchor.nodeType === 1 ? anchor : anchor.parentNode) : null;
      find.query = (sel && box && host && box.contains(host)) ? sel.trim().slice(0, 80) : '';
    }
    var input = $('#findInput');
    if (input) {
      if (input.value !== find.query) input.value = find.query;
      try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (e2) { /* 老引擎 */ } }
      try { input.select(); } catch (e3) { /* 没有 select 就算了 */ }
    }
    // 第一次打开回到第一处；已经开着时再按 Ctrl+F 只回焦，别把当前这一处弄丢。
    findRun(!opening);
  }

  function closeFind() {
    var bar = $('#findBar');
    if (bar) bar.hidden = true;
    // 条子收掉、消息区又长回来：原本贴底的还贴底，别在底下留一片空。
    if (bar && followTail.on) scrollBottom(true);
    clearFindMarks();
    if (find.timer) { clearTimeout(find.timer); find.timer = 0; }
    if (find.rescan) { clearTimeout(find.rescan); find.rescan = 0; }
    find.open = false;
    find.query = '';
    find.hits = [];
    find.cur = -1;
    var input = $('#findInput');
    if (input) input.value = '';
    findCount();
    var prev = find.prevFocus;
    find.prevFocus = null;
    if (prev && prev.focus && prev !== document.body && document.contains(prev)) {
      try { prev.focus({ preventScroll: true }); } catch (e) { /* 原来那个已经不在了 */ }
    }
    var box = $('#messages');
    if (box) followTail.on = nearBottom(box);
    syncJumpBtn();
  }

  function findOnInput() {
    var input = $('#findInput');
    find.query = input ? String(input.value || '') : '';
    if (find.timer) clearTimeout(find.timer);
    find.timer = setTimeout(function () { find.timer = 0; findRun(false); }, 120);
  }

  /** 流式 / 工具回执把气泡重画了 —— 高亮会被一起冲掉，节流重扫一次（25 帧/秒的重排不能每帧都扫）。 */
  function scheduleFindRescan() {
    if (!find || !find.open || find.rescan) return;
    find.rescan = setTimeout(function () {
      find.rescan = 0;
      if (find.open && find.query) findRun(true);
    }, 300);
  }

  function wireFind() {
    var bar = $('#findBar');
    var input = $('#findInput');
    if (!bar || !input) return;
    $('#findClose').addEventListener('click', closeFind);
    $('#findPrev').addEventListener('click', function () { findStep(-1); });
    $('#findNext').addEventListener('click', function () { findStep(1); });
    input.addEventListener('input', findOnInput);
    input.addEventListener('keydown', function (event) {
      // 中文输入法组词中按回车是「选词/上屏」，不是「找下一个」（2026-12-07）
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (find.timer) { clearTimeout(find.timer); find.timer = 0; }
        findRun(true); // 还没落的高亮先补上，再往前走一格
        findStep(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeFind();
      }
    });
    // 全局 Ctrl+F：任何地方都开（输入框里也开）—— WebView2 没有内建查找条，不接就真的没反应。
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (String(event.key || '').toLowerCase() !== 'f') return;
      if (document.documentElement.classList.contains('compact')) return;
      if (findBlocked()) return;
      event.preventDefault();
      openFind();
    });
    // Esc 兜底：焦点不在查找框里（点过别处）也要能关；上面还有一层浮层时让那一层先关。
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || !find.open) return;
      if (findBlocked()) return;
      closeFind();
    });
  }

  /* ---------------------------------------------------------------- 交互小抄（B7 · 2026-12-14 · 照 DSH 0.3.0）
     ① ↑ 召回：空输入框按 ↑ 把这条会话上一条**发出去的话**填回来，↑↓ 翻，走出最新一条就恢复你原来打的草稿
        （起手那一刻框里有什么，记在 state.recall.draft 里 —— 所以「召回」永远不覆盖草稿）。
     每会话一份、只留最近 50 条、只在内存里（重开窗口就没了，DSH 也一样）。
     会话 id 还没有时（新会话的第一条消息发出前）先记在 '' 名下，id 到了再挪过去（adoptPendingKeys）。 */
  var RECALL_MAX = 50;

  function recallKey() { return state.sessionId || ''; }

  function sentList(key) {
    var k = key === undefined ? recallKey() : key;
    var list = state.sent[k];
    return Array.isArray(list) ? list : [];
  }

  /** 真发出去一条才记（排队那条真发出时也走这儿）。挨着的两句一样只留一条。 */
  function rememberSent(text) {
    var one = String(text || '').trim();
    if (!one) return;
    var k = recallKey();
    var list = sentList(k).slice();
    if (list[list.length - 1] !== one) list.push(one);
    if (list.length > RECALL_MAX) list = list.slice(list.length - RECALL_MAX);
    state.sent[k] = list;
    state.recall.on = false;
    state.recall.index = list.length;
  }

  /** ↑/↓ 交给召回：返回 true = 这一下归它管（光标别动），false = 让输入框自己走。 */
  function recallStep(direction) {
    var input = $('#input');
    if (!input) return false;
    var list = sentList();
    var r = state.recall;
    if (!r.on) {
      // 只在「框是空的、没选字、往上翻」时起手 —— 框里有字时 ↑ 是多行里挪光标，不能抢。
      if (direction > 0 || String(input.value || '') !== '') return false;
      if (!list.length) return false;
      if (input.selectionStart !== input.selectionEnd) return false;
      r.on = true;
      r.draft = String(input.value || '');
      r.index = list.length;
    }
    var next = r.index + direction;
    if (next >= list.length) {
      // 走出最新一条：回到起手时那份草稿，并退出召回
      r.on = false;
      r.index = list.length;
      input.value = r.draft;
    } else {
      r.index = Math.max(0, next);
      input.value = list[r.index];
    }
    if (typeof autoGrow === 'function') autoGrow();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
    return true;
  }

  /* ③ 每条会话一份草稿：切走时把框里的字和附件存下来，切回来还给人 —— 附件跟会话走，不串门。 */
  function saveDraft(key) {
    var k = key === undefined ? recallKey() : key;
    var input = $('#input');
    var text = input ? String(input.value || '') : '';
    var files = (state.attachments || []).slice();
    if (!text && !files.length) { delete state.drafts[k]; return; }
    state.drafts[k] = { text: text, files: files };
  }

  /** 取走这条会话的草稿（取走即删：它已经回到输入框里了，不该在账上再存一份）。 */
  function takeDraft(key) {
    var k = key === undefined ? recallKey() : key;
    var draft = state.drafts[k];
    delete state.drafts[k];
    return draft || null;
  }

  function restoreDraft(draft) {
    var input = $('#input');
    if (input) {
      input.value = draft ? String(draft.text || '') : '';
      if (typeof autoGrow === 'function') autoGrow();
    }
    state.attachments = draft && Array.isArray(draft.files) ? draft.files.slice() : [];
    renderAttachments();
    state.recall.on = false;
    state.recall.index = sentList().length;
  }

  function clearDraft(key) {
    var k = key === undefined ? recallKey() : key;
    delete state.drafts[k];
  }

  /** 新会话的 id 是第一条消息发出去之后才有的：把挂在 '' 名下的召回记录与草稿挪到它名下。 */
  function adoptPendingKeys(id) {
    if (!id) return;
    if (state.sent[''] && state.sent[''].length) {
      var list = (state.sent[id] || []).concat(state.sent['']);
      state.sent[id] = list.length > RECALL_MAX ? list.slice(list.length - RECALL_MAX) : list;
      delete state.sent[''];
    }
    if (state.drafts['']) { state.drafts[id] = state.drafts['']; delete state.drafts['']; }
  }

  /* ---------------------------------------------------------------- 实时预览浮卡（B1 · 2026-12-14 · 照 DSH 0.3.0 的 app-cast）
     它回答的是一件很具体的事：**它现在在看 / 点哪一屏**。
     来路：跑着的这一轮里，see / browser 每一步回执都带截图（evidenceShots 早把路径挑出来了），
           浮卡直接跟最新那一张 —— 不新开采集、不多截一张、不碰桌面、服务端零改动。
     规矩：① 只在跑着的时候露脸（setRunning(true) → 有第一屏才出现；setRunning(false) → 自己收）；
           ② 收起只是一条小条（.lp-min），点 ▾ 回来；③ 拖到哪儿记 localStorage，下次动手还在那儿；
           ④ 点图开大图（复用 #imgBox）；⑤ 默认开 —— 一个只在干活时露一会儿的东西，
              先给「收起」，不给一个要翻设置才能找回的开关（彻底关见 docs\客户端-桌面UI.md §4f）。
     作用域：这几个函数必须留在 bind() 外面 —— 调用方 toolDone（7040 行附近）/ setRunning 都在顶层。 */

  var PEEK_POS_KEY = 'seeact.ui.livePeekPos';
  var peekBound = false;

  /** 浮卡头上那句话：这一步的人话标题（toolCard 里的 .tbrief），没有就退工具名。 */
  function livePeekCaption(card) {
    if (!card || !card.querySelector) return '';
    var brief = card.querySelector('.tbrief');
    var name = card.querySelector('.tname');
    var text = (brief && brief.textContent) || (name && name.textContent) || '';
    return String(text).trim().slice(0, 40);
  }

  function peekNode() {
    return $('#livePeek');
  }

  /** 拖到哪个位置：[left, top] 存 localStorage；没有就 null（用 CSS 给的默认右下角）。 */
  function readPeekPos() {
    try {
      var raw = JSON.parse(localStorage.getItem(PEEK_POS_KEY) || 'null');
      if (!raw || typeof raw.left !== 'number' || typeof raw.top !== 'number') return null;
      return raw;
    } catch (e) { return null; }
  }

  function applyPeekPos(box, pos) {
    if (!box || !pos) return;
    // 窗口缩了 / 换了显示器：别让它跑到看不见的地方（那就等于被关掉了，人还找不回来）。
    var maxLeft = Math.max(0, window.innerWidth - 120);
    var maxTop = Math.max(0, window.innerHeight - 60);
    box.style.left = Math.min(Math.max(0, pos.left), maxLeft) + 'px';
    box.style.top = Math.min(Math.max(0, pos.top), maxTop) + 'px';
    box.style.right = 'auto';
    box.style.bottom = 'auto';
  }

  /**
   * 换一屏。
   * @param {string} src       /api/shot?… 的地址
   * @param {string} caption   一句话：哪一步（工具名 + 动作标题）
   */
  function peekShow(src, caption) {
    var box = peekNode();
    if (!box || !src) return;
    if (!state.running) return;   // 回放旧会话时 toolDone 也会跑：那不是「它现在在看哪一屏」，别弹
    if (!peekBound) { peekBound = true; bindPeek(); }   // 这段脚本跑在浮卡那几行 HTML 之前，第一次用才装事件
    var img = $('#livePeekImg');
    if (img && img.getAttribute('src') !== src) img.src = src;
    var name = $('#livePeekName');
    if (name) name.textContent = caption || '正在操作的那一屏';
    box.hidden = false;
    applyPeekPos(box, readPeekPos());
  }

  /** 一轮收完：卡片收起来。位置记得，下一轮还在原处。 */
  function peekHide() {
    var box = peekNode();
    if (!box) return;
    box.hidden = true;
    box.classList.add('lp-min');
    var img = $('#livePeekImg');
    if (img) img.removeAttribute('src');   // 别让上一轮的图一直占着内存
  }

  function peekMinToggle(min) {
    var box = peekNode();
    if (!box) return;
    box.classList.toggle('lp-min', min === undefined ? !box.classList.contains('lp-min') : Boolean(min));
  }

  /** 指针拖动：只动 .lp-head，且从按钮上按下时不拖（点 ▾ / × 要能点）。 */
  function installPeekDrag() {
    var box = peekNode();
    var head = $('#livePeekHead');
    if (!box || !head) return;
    var drag = null;
    head.addEventListener('pointerdown', function (event) {
      if (event.button !== 0) return;
      if (event.target && event.target.closest && event.target.closest('.lp-btn')) return;
      var rect = box.getBoundingClientRect();
      drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      head.setPointerCapture(event.pointerId);
    });
    head.addEventListener('pointermove', function (event) {
      if (!drag) return;
      var pos = { left: event.clientX - drag.dx, top: event.clientY - drag.dy };
      applyPeekPos(box, pos);
    });
    head.addEventListener('pointerup', function (event) {
      if (!drag) return;
      drag = null;
      try { head.releasePointerCapture(event.pointerId); } catch (e) { /* 没捕获也没关系 */ }
      var rect = box.getBoundingClientRect();
      writePref(PEEK_POS_KEY, JSON.stringify({ left: Math.round(rect.left), top: Math.round(rect.top) }));
    });
  }

  function bindPeek() {
    installPeekDrag();
    var min = $('#livePeekMin');
    if (min) min.addEventListener('click', function () { peekMinToggle(); });
    var close = $('#livePeekClose');
    if (close) close.addEventListener('click', function () { peekMinToggle(true); });
    var img = $('#livePeekImg');
    if (img) {
      // 点图开大图：直接借 #imgBox 那一层（它的图源是 /api/attach/file，这里换成这张截图的地址）。
      img.addEventListener('click', function () {
        var box = $('#imgBox');
        var src = img.getAttribute('src');
        if (!box || !src) return;
        var name = $('#livePeekName');
        $('#imgBoxName').textContent = name ? name.textContent : '实时预览';
        var big = $('#imgBoxImg');
        big.alt = '实时预览';
        big.src = src;
        box.hidden = false;
      });
      // 截图被清理 / 会话被搬过：别留破图标
      img.addEventListener('error', function () { peekHide(); });
    }
  }

  function bind() {
    // 这里原来还有一份 clearScreen —— 0.74.1 提到外面了（归档当前会话也要用它），别在这儿再写一份。
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (String(event.key).toLowerCase() !== 'l') return;
      event.preventDefault();
      clearScreen();
    });
    $('#newBtn').addEventListener('click', clearScreen);
    $('#schedBtn').addEventListener('click', openSchedPage);
    $('#schedClose').addEventListener('click', closeSchedPage);
    $('#schedPage').addEventListener('click', function (event) {
      if (event.target === $('#schedPage')) closeSchedPage();
    });
    $('#settingsBtn').addEventListener('click', function () { openSettings(); });
    // 顶栏「模型 · 授权」那行：点一下进设置（缺 key → AI 模型；到期 / 授权异常 → 关于）
    $('#topInfo').addEventListener('click', function () { openSettings(topInfoTab); });

    // 输入框旁那颗胶囊（0.80.0；0.80.4 照 DSH 收成一颗）：点开 = 上弹两层面板。
    $('#modelChip').addEventListener('click', function (event) {
      event.stopPropagation();
      openModelMenu();
    });
    $('#modelMenu').addEventListener('click', function (event) {
      // 菜单点击时自己会重绘 innerHTML，旧按钮节点脱离 DOM；若事件继续冒到下面的 document
      // 收起逻辑，menu.contains(target) 就变 false 把菜单误关（2026-11-19 实测踩到）。
      event.stopPropagation();
      var t = event.target && event.target.closest ? event.target : null;
      if (!t) return;
      // 第一层那两行：点「模型」进型号清单，点「推理等级」进四档
      var row = t.closest('[data-mm]');
      if (row && !modelSwitch.busy) {
        var kind = row.getAttribute('data-mm');
        modelSwitch.notice = '';
        if (kind === 'group') {
          // 组标题点一下展开/收起（0.84.5，默认全收起）
          var gid = row.getAttribute('data-gid') || '';
          if (!modelSwitch.open) modelSwitch.open = {};
          modelSwitch.open[gid] = !modelSwitch.open[gid];
          renderModelMenu(modelSwitch.data);
          return;
        }
        if (kind === 'model' || kind === 'effort') {
          modelSwitch.view = kind;
          renderModelMenu(modelSwitch.data);
        } else if (kind === 'back') {
          modelSwitch.view = 'root';
          renderModelMenu(modelSwitch.data);
        }
        return;
      }
      var item = t.closest('[data-model]');
      if (item) {
        var id = item.getAttribute('data-model');
        var gid = item.getAttribute('data-gid') || '';
        var gkind = item.getAttribute('data-gkind') || '';
        if (id) switchModel(id, gid, gkind);
        return;
      }
      var eff = t.closest('[data-effort]');
      if (eff) switchEffort(eff.getAttribute('data-effort'));
    });
    // 操作权限胶囊（2026-12-03）：四档 + 会话工作目录。菜单点击自己重绘，必须 stopPropagation，
    // 否则冒到下面 document 的收起逻辑时节点已换、menu.contains(target) 变 false 把菜单误关。
    bindGitBox();
    $('#permChip').addEventListener('click', function (event) {
      event.stopPropagation();
      openPermMenu();
    });
    $('#permMenu').addEventListener('click', function (event) {
      event.stopPropagation();
      var t = event.target && event.target.closest ? event.target : null;
      if (!t) return;
      var row = t.closest('[data-perm]');
      if (row) { setPermissionMode(row.getAttribute('data-perm')); return; }
    });
    // 点别处 / Esc 收起菜单（菜单是浮层，不收起会一直挡着输入区）
    document.addEventListener('click', function (event) {
      var menu = $('#modelMenu');
      if (menu && !menu.hidden && !menu.contains(event.target)
        && !(event.target.closest && event.target.closest('#modelChip'))) closeModelMenu();
      var pmenu = $('#permMenu');
      if (pmenu && !pmenu.hidden && !pmenu.contains(event.target)
        && !(event.target.closest && event.target.closest('#permChip'))) closePermMenu();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      var pmenu = $('#permMenu');
      if (pmenu && !pmenu.hidden) { closePermMenu(); return; }
      var menu = $('#modelMenu');
      if (menu && !menu.hidden) {
        // 子层里按 Esc 先回上一层（跟系统菜单一个手感），在第一层才整个收起
        if (modelSwitch.view !== 'root') {
          modelSwitch.view = 'root';
          renderModelMenu(modelSwitch.data);
        } else closeModelMenu();
      }
    });

    // 费用（0.64.0）：点胶囊开明细；点别处收起；弹层里「刷新余额」重新查一次。
    $('#usageChip').addEventListener('click', function (event) { event.stopPropagation(); toggleUsagePop(); });
    // 人侧总闸（1.1.21）：一颗灯，点一下就按住 / 放开。状态只有服务端判（/api/health + /api/config），
    // 页面不自己记 —— 否则另一个窗口按住了这里还亮着绿，人就以为它没被按住。
    $('#deskSwitch').addEventListener('click', function (event) {
      event.stopPropagation();
      toggleDeskSwitch();
    });
  $('#balanceCard').addEventListener('click', function () { loadUsageMeta(true); });
    $('#usagePop').addEventListener('click', function (event) {
      var target = event.target;
      if (target && target.id === 'usageRefreshBtn') { state.usageMeta = null; loadUsageMeta(); }
    });
    document.addEventListener('click', function (event) {
      var pop = $('#usagePop');
      if (!pop || pop.hidden) return;
      if (pop.contains(event.target) || event.target === $('#usageChip')) return;
      pop.hidden = true;
    });
    window.addEventListener('resize', closeUsagePop);

    // ---- 场景技能（0.38.0）----
    $('#skillBtn').addEventListener('click', openSkillDialog);
    $('#teachBtn').addEventListener('click', function () { setTeach(!state.teach); });
    $('#skillClose').addEventListener('click', closeSkillDialog);
    $('#skillCancel').addEventListener('click', closeSkillDialog);
    $('#skillSave').addEventListener('click', saveSkill);
    $('#skillToSched').addEventListener('click', saveSkillAsSchedule);
    $('#skillPage').addEventListener('click', function (event) {
      if (event.target === $('#skillPage')) closeSkillDialog();
    });
    // 2026-11-24：触发词那一格撤了，Enter 存下来的手势挪到整扇窗上（任一格按 Enter 都算「保存」）
    $('#skillPage').addEventListener('keydown', function (event) {
      // 组词中回车是上屏，别当成「保存技能」（2026-12-07）
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && event.target && event.target.tagName === 'INPUT') { event.preventDefault(); saveSkill(); }
    });

    // ---- 录屏教学（0.42.0 · A）：你在软件里自己操作，它在旁边看 ----
    $('#recBtn').addEventListener('click', function () {
      if (state.record.on) stopRecord();
      else startRecord();
    });
    $('#recStopBtn').addEventListener('click', stopRecord);
    $('#recClose').addEventListener('click', closeRecDialog);
    $('#recCancel').addEventListener('click', closeRecDialog);
    $('#recSave').addEventListener('click', saveRecord);
    $('#recPage').addEventListener('click', function (event) {
      if (event.target === $('#recPage')) closeRecDialog();
    });
    // 同上：触发词那一格撤了，Enter 存下来的手势挪到整扇窗上
    $('#recPage').addEventListener('keydown', function (event) {
      // 同上：组词中回车是上屏，别当成「保存」（2026-12-07）
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && event.target && event.target.tagName === 'INPUT') { event.preventDefault(); saveRecord(); }
    });

    // ---- 摘要 / 全部（0.29.0 · F）----
    $('#allToggle').addEventListener('click', function () { setSummaryMode(!summaryOn()); });

    // ---- 侧栏收起/展开（0.27.5）----
    /*
     * 为什么记到 localStorage 而不是每次重开都展开：侧栏是**屏幕空间**的取舍，
     * 客户收起一次就是"我不常看会话列表"，下次打开还弹回来等于没记住。
     * 键名前缀见 UI_PREFS_KEY，和其它界面偏好放一起。
     */
    /* 一个图标两用（0.89.x）：顶栏那颗按当前状态翻面，Ctrl+B 走同一条路 */
    $('#sideToggle').addEventListener('click', function () { setSidebarCollapsed(!isSidebarCollapsed()); });

    // ---- 聊天区缩放（0.27.5）----
    // Ctrl+= / Ctrl+- / Ctrl+0：和浏览器、编辑器的习惯一致，不用另教
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key === 'b' || event.key === 'B') {
        event.preventDefault();
        setSidebarCollapsed(!isSidebarCollapsed());
        return;
      }
      if (event.key === '=' || event.key === '+') { event.preventDefault(); stepZoom(1); return; }
      if (event.key === '-') { event.preventDefault(); stepZoom(-1); return; }
      if (event.key === '0') { event.preventDefault(); stepZoom(0); return; }
    });
    // Ctrl+滚轮：鼠标在手边时最自然
    $('#messages').addEventListener('wheel', function (event) {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      stepZoom(event.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    // 顶栏那颗比例胶囊（1.1.27）：点一下就是 Ctrl+0，不用记快捷键
    $('#zoomChip').addEventListener('click', function () { stepZoom(0); });

    // ---- 全局参数（0.26.0）----
    $('#cfgClose').addEventListener('click', closeSettings);
    $('#cfgPage').addEventListener('click', function (event) {
      if (event.target === $('#cfgPage')) closeSettings();
    });
    $('#cfgSave').addEventListener('click', saveSettings);
    // ---- 远程知识源（票 10）----
    $('#cfgKbRemoteLoginForm').addEventListener('submit', function (event) {
      event.preventDefault();
      kbRemoteRun(kbRemoteDoLogin);
    });
    $('#cfgKbRemoteTest').addEventListener('click', function () {
      kbRemoteRun(function () { return kbRemoteDoTest(false); });
    });
    $('#cfgKbRemoteTestActive').addEventListener('click', function () {
      kbRemoteRun(function () { return kbRemoteDoTest(true); });
    });
    $('#cfgKbRemoteForcedForm').addEventListener('submit', function (event) {
      event.preventDefault();
      kbRemoteRun(kbRemoteDoForcedChange);
    });
    $('#cfgKbRemoteChangeForm').addEventListener('submit', function (event) {
      event.preventDefault();
      kbRemoteRun(kbRemoteDoChange);
    });
    $('#cfgKbRemoteChangeOpen').addEventListener('click', kbRemoteOpenChange);
    $('#cfgKbRemoteChangeCancel').addEventListener('click', kbRemoteCancelForm);
    $('#cfgKbRemoteSwitchForm').addEventListener('submit', function (event) {
      event.preventDefault();
      kbRemoteRun(kbRemoteDoSwitch);
    });
    $('#cfgKbRemoteSwitchOpen').addEventListener('click', kbRemoteOpenSwitch);
    $('#cfgKbRemoteSwitchCancel').addEventListener('click', kbRemoteCancelForm);
    $('#cfgKbRemoteLogout').addEventListener('click', function () {
      kbRemoteOpenConfirm('logout');
    });
    $('#cfgKbRemoteOnly').addEventListener('change', function () {
      kbRemoteRun(kbRemoteDoToggleOnly);
    });
    var kbRemoteDlg = $('#cfgKbRemoteConfirm');
    if (kbRemoteDlg) {
      $('#cfgKbRemoteConfirmCancel').addEventListener('click', function () {
        kbRemoteConfirmAction = '';
        kbRemoteDlg.close('cancel');
      });
      $('#cfgKbRemoteConfirmOk').addEventListener('click', function () {
        var action = kbRemoteConfirmAction;
        kbRemoteConfirmAction = '';
        kbRemoteDlg.close('ok');
        if (action === 'switch') kbRemoteRun(kbRemoteDoSwitchConfirmed);
        else if (action === 'logout') kbRemoteRun(kbRemoteDoLogout);
      });
      kbRemoteDlg.addEventListener('cancel', function () { kbRemoteConfirmAction = ''; });
      kbRemoteDlg.addEventListener('close', function () { kbRemoteConfirmAction = ''; });
    }
    // 云端转写兜底（B4）：勾/取消只是先换一句提示，真生效要点保存（免得人以为已经开了）
    var voiceCloudBox = $('#cfgVoiceCloud');
    if (voiceCloudBox) {
      voiceCloudBox.addEventListener('change', function () {
        var state = $('#cfgVoiceState');
        if (!state) return;
        state.textContent = voiceCloudBox.checked
          ? '点「保存」后生效：本地没出字时，会用这段录音走下面这条云端接口。'
          : '本地听写是 Windows 自带引擎：离线、不要 key；认不准时才走下面这条云端接口。';
      });
    }
    // 多套模型配置（0.80.0；0.82.1 照 DSH 改成「添加 → 挑 → 填 → 清单 → 选行编辑」）：
    // 整行 = 选中那套（切过去）并在下面编辑；行尾「删」两段确认；虚线按钮 = 添加入口。
    // 清单和服务商表都是 innerHTML 重画的，所以走事件委托。
    var profilesBox = $('#cfgProfiles');
    if (profilesBox) {
      profilesBox.addEventListener('click', function (event) {
        var del = event.target.closest ? event.target.closest('[data-pdel]') : null;
        if (del) {
          event.stopPropagation();
          if (cfgState.adding) { cfgState.adding = false; cfgRenderAddState(); }
          cfgDeleteProfile(del.getAttribute('data-pdel'));
          return;
        }
        var row = event.target.closest ? event.target.closest('.p-row') : null;
        if (row) cfgUseProfile(row.getAttribute('data-pid'));
      });
    }
    var profileAddBtn = $('#cfgProfileAdd');
    if (profileAddBtn) profileAddBtn.addEventListener('click', cfgToggleProfilePicker);
    var profilePicker = $('#cfgProfilePicker');
    if (profilePicker) {
      profilePicker.addEventListener('click', function (event) {
        var hit = event.target.closest ? event.target.closest('[data-pick]') : null;
        if (!hit) return;
        cfgBeginAdd(hit.getAttribute('data-pick') || '');
      });
    }
    var addCancelBtn = $('#cfgAddCancel');
    if (addCancelBtn) addCancelBtn.addEventListener('click', cfgCancelAdd);
    // 模型配置窗（0.85.2）：✕ / 取消 / 点遮罩空白都关窗（Esc 在全局那条链里，排在设置页前面）；
    // 窗里的「保存」就是设置页那颗保存的同一套逻辑（saveSettings 自己知道保存成功要收窗）。
    $('#modelDlgClose').addEventListener('click', function () { cfgCloseModelDlg(); });
    $('#modelDlgCancel').addEventListener('click', function () { cfgCloseModelDlg(); });
    $('#modelDlgSave').addEventListener('click', function () { saveSettings(); });
    $('#modelMask').addEventListener('click', function (event) {
      if (event.target === $('#modelMask')) cfgCloseModelDlg();
    });
    $('#cfgReload').addEventListener('click', function () {
      openSettings().then(function () { cfgSetNotice('已重新载入：没保存的改动都扔了'); });
    });
    $('#cfgPreset').addEventListener('change', cfgPresetChanged);
    $('#cfgFetchModels').addEventListener('click', cfgFetchModels);
    // 模型下拉（0.34.0 起；0.82.2 只剩「挑一个能获取到的型号」这一条路）：
    // 选了就直接定下来，点保存才生效。手填框已经撤掉（用户「这个又出来了。删掉。」），值仍落进 #cfgModel。
    $('#cfgModelPick').addEventListener('change', function () {
      var value = $('#cfgModelPick').value;
      var input = $('#cfgModel');
      if (!value) {
        input.value = '';
        cfgCheckModelKnown();
        return;
      }
      input.value = value;
      cfgSetNotice('已选：' + value + '（点保存才生效）');
      cfgCheckModelKnown();
    });
    $('#cfgModel').addEventListener('input', function () {
      cfgCheckModelKnown();
    });
    // 推理档位（2026-11-27 P1）：换型号 / 换地址就现问「这个模型有哪些档」，下拉跟着收窄。
    $('#cfgModelPick').addEventListener('change', scheduleCfgEffort);
    $('#cfgBase').addEventListener('change', scheduleCfgEffort);
    $('#cfgEffortOff').addEventListener('change', applyCfgEffortOff);
    // key 行的「保存」（0.35.2 从「存进本机」改名）：只发 key（0.34.0 加，用户实测原来只有「取消」，不知道去哪存）
    $('#cfgKeySave').addEventListener('click', function () { saveSettings({ keyOnly: true }); });
    // 桌面占用 · 收回桌面（0.52.0 ⑤）：只作废标记，让下一位立刻能上；正在跑的那一下不掐断。
    $('#cfgLeaseRevoke').addEventListener('click', async function () {
      var btn = $('#cfgLeaseRevoke');
      btn.disabled = true;
      try {
        var res = await api('/api/desktop/revoke', { method: 'POST' });
        var out = await res.json();
        cfgSetNotice(out && out.revoked ? '已收回桌面：下一位可以立刻动手。' : (out && out.reason ? out.reason : '桌面本来就空着。'));
      } catch (error) {
        cfgSetNotice('收回失败：' + (error && error.message ? error.message : error));
      } finally {
        btn.disabled = false;
        renderCfgLease();
      }
    });
    $('#cfgKey').addEventListener('keydown', function (event) {
      // 组词中回车是上屏，别提前提交 key（2026-12-07）
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); saveSettings({ keyOnly: true }); }
    });
    $('#cfgKeyChange').addEventListener('click', function () {
      cfgState.clearing = false;
      cfgKeyState(cfgState.data);
      $('#cfgKeyEdit').classList.remove('hidden');
      $('#cfgKey').focus();
    });
    $('#cfgKeyCancel').addEventListener('click', function () {
      $('#cfgKey').value = '';
      $('#cfgKeyEdit').classList.add('hidden');
    });
    $('#cfgKeyClear').addEventListener('click', function () {
      cfgState.clearing = true;
      cfgKeyState(cfgState.data);
      $('#cfgKey').value = '';
      $('#cfgKeyEdit').classList.add('hidden');
    });
    $('#cfgSearch').addEventListener('input', cfgFilter);
    // 检查更新（B5）：这一颗才真出网；状态话由服务端算（版本比较不在这里再写一遍）
    if ($('#cfgUpdateCheck')) {
      $('#cfgUpdateCheck').addEventListener('click', async function () {
        var state = $('#cfgUpdateState');
        var btn = $('#cfgUpdateCheck');
        if (state) state.textContent = '正在拉远程配置……';
        btn.disabled = true;
        try {
          var res = await api('/api/update/check', { method: 'POST' });
          var data = await res.json();
          var view = data && data.updateStatus;
          if (!view) throw new Error((data && data.error) || ('HTTP ' + res.status));
          if (state) {
            state.textContent = (data.waitSec ? '刚拉过（' + data.waitSec + ' 秒后可以再拉）· ' : '')
              + (view.text || '');
            state.classList.toggle('warn', view.state === 'newer' || view.state === 'ahead');
          }
        } catch (e) {
          if (state) state.textContent = '检查失败：' + (e && e.message ? e.message : e);
        } finally {
          btn.disabled = false;
        }
      });
    }
    // 免费池那句里的「去免费额度」：切页签，并顺手把这一页的清单拉出来（freeLoad 在 cfgShowTab 里）
    if ($('#cfgFreeGo')) {
      $('#cfgFreeGo').addEventListener('click', function () {
        cfgCloseModelDlg({ quiet: true });
        $('#cfgSearch').value = '';
        cfgShowTab('free');
        cfgSetNotice('在「免费额度」里填 key / 登录账号；聊天里选「免费池」就按顺序用它们', '');
      });
    }
    var cfgTabs = document.querySelectorAll('#cfgTabs button');
    for (var ci = 0; ci < cfgTabs.length; ci++) {
      cfgTabs[ci].addEventListener('click', function (event) {
        $('#cfgSearch').value = '';
        cfgShowTab(event.currentTarget.getAttribute('data-tab'));
      });
    }
    // 免费额度（0.82.0）：清单是脚本画的，点/勾一律走事件委托；「用免费池」把当前配置切到池子
    if ($('#panelRefresh')) $('#panelRefresh').addEventListener('click', function () { panelLoad(); loadElevationStatus(); });
    if ($('#elevBarRestart')) $('#elevBarRestart').addEventListener('click', requestElevationRestart);
    if ($('#elevBarDismiss')) $('#elevBarDismiss').addEventListener('click', dismissElevationBanner);
    if ($('#elevPanelRestart')) $('#elevPanelRestart').addEventListener('click', requestElevationRestart);
    if ($('#freeUseBtn')) $('#freeUseBtn').addEventListener('click', function () { freeAction('use'); });
    if ($('#freePoolOn')) $('#freePoolOn').addEventListener('change', function () { freeAction('pool', { enabled: $('#freePoolOn').checked }); });
    if ($('#freeList')) {
      $('#freeList').addEventListener('click', freeClick);
      $('#freeList').addEventListener('change', freeToggle);
      $('#freeList').addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || !event.target || event.target.id !== 'freeKeyInput') return;
        event.preventDefault();
        var row = event.target.closest ? event.target.closest('[data-fid]') : null;
        if (row) freeSaveKey(row.getAttribute('data-fid'));
      });
    }
    // WorkBuddy 账号（0.82.0）：行也是脚本画的，同样走事件委托；两个「登录」按钮分区域
    if ($('#wbOn')) $('#wbOn').addEventListener('change', function () {
      wbDo('wb-enabled', { enabled: $('#wbOn').checked }, function (data) { wbRender(data.workbuddy); });
    });
    if ($('#wbLoginCn')) $('#wbLoginCn').addEventListener('click', function () { wbLogin('cn'); });
    if ($('#wbLoginIntl')) $('#wbLoginIntl').addEventListener('click', function () { wbLogin('intl'); });
    if ($('#wbList')) {
      $('#wbList').addEventListener('click', wbClick);
      $('#wbList').addEventListener('change', wbChange);
    }
    bindSchedPage();
    $('#mcpBtn').addEventListener('click', openErp);

    // ---- ERP 环境配置 ----
    erpApplyTableHeight();
    erpBindTableDrag();
    $('#erpCloseBtn').addEventListener('click', function () { $('#erpPage').classList.add('hidden'); });
    $('#erpPage').addEventListener('click', function (event) {
      if (event.target === $('#erpPage')) $('#erpPage').classList.add('hidden');
    });
    // 目录卡片（0.76.0）：一张卡就是一个真实入口，点了直接开对应的表单
    // （工具栏那颗「＋ 新建连接」2026-11-18 撤了：卡片就是新建入口，见 CSS 那段的说明）
    $('#erpCards').addEventListener('click', function (event) {
      var card = event.target.closest ? event.target.closest('[data-card]') : null;
      if (card) erpCardClick(card.getAttribute('data-card'));
    });
    $('#erpCards').addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      var card = event.target.closest ? event.target.closest('[data-card]') : null;
      if (!card) return;
      event.preventDefault();
      erpCardClick(card.getAttribute('data-card'));
    });
    $('#erpRefreshBtn').addEventListener('click', function () { loadErp(); });
    $('#erpResetBtn').addEventListener('click', function () {
      try { localStorage.removeItem(ERP_COLS_KEY); } catch (e) { /* 一样 */ }
      renderErpTable();
      $('#erpCols').classList.add('hidden');
      $('#erpHint').textContent = '列已恢复默认（自检列默认不显示）';
    });
    $('#erpColsBtn').addEventListener('click', function (event) {
      event.stopPropagation();
      renderErpColsPanel();
    });
    $('#erpCols').addEventListener('click', function (event) {
      event.stopPropagation();
      var box = event.target;
      if (box && box.tagName === 'INPUT') {
        var ids = erpVisibleCols();
        if (box.checked) { if (ids.indexOf(box.value) < 0) ids.push(box.value); }
        else ids = ids.filter(function (id) { return id !== box.value; });
        erpSetCols(ids);
      }
    });
    document.addEventListener('click', function (event) {
      if (!event.target.closest || !event.target.closest('.erp-cols-wrap')) $('#erpCols').classList.add('hidden');
    });
    $('#erpRows').addEventListener('click', function (event) {
      var node = event.target.closest ? event.target.closest('[data-edit],[data-check],[data-del],[data-toggle]') : null;
      if (!node) return;
      var code = node.getAttribute('data-edit') || node.getAttribute('data-check') || node.getAttribute('data-del') || node.getAttribute('data-toggle');
      if (node.hasAttribute('data-edit')) {
        var editEnv = erpEnvOf(code);
        if (editEnv && editEnv.preset === 'http') openConnEdit(code);
        else if (editEnv && (editEnv.preset === 'sqlserver' || editEnv.preset === 'oracle')) openSqlEdit(editEnv.preset, code);
        else openErpEdit(code);
      }
      else if (node.hasAttribute('data-check')) erpTest(code);
      else if (node.hasAttribute('data-del')) erpRemove(code);
      else if (node.hasAttribute('data-toggle')) erpToggle(code, !node.classList.contains('on'));
    });
    $('#erpMcpBtn').addEventListener('click', openMcp);
    $('#erpEditClose').addEventListener('click', closeErpEdit);
    $('#erpCancelBtn').addEventListener('click', closeErpEdit);
    $('#erpEditMask').addEventListener('click', function (event) {
      if (event.target === $('#erpEditMask')) closeErpEdit();
    });
    // 全屏（⛶）：进全屏时先把记住的大小 / 位置摘下来（inline 的 width / height 会压过 .full 的 CSS），
    // 退出时原样还回去（2026-11-19 加拖动缩放后必须这么做，不然一按全屏还是原来那块大小）。
    $('#erpEditFull').addEventListener('click', function () {
      var panel = $('#erpEdit');
      var on = panel.classList.toggle('full');
      if (on) {
        panel._dlgW = panel.style.width;
        panel._dlgH = panel.style.height;
        panel.style.width = '';
        panel.style.height = '';
        panel.style.maxHeight = '';
        panel.style.transform = '';
      } else {
        panel.style.width = panel._dlgW || '';
        panel.style.height = panel._dlgH || '';
        panel.style.maxHeight = panel._dlgH ? 'none' : '';
        panel.style.transform = (panel._dlgDx || panel._dlgDy)
          ? 'translate(' + panel._dlgDx + 'px,' + panel._dlgDy + 'px)' : '';
      }
    });
    $('#erpSaveBtn').addEventListener('click', erpSave);
    // 自定义 HTTP 连接器（0.76.0）
    $('#connClose').addEventListener('click', closeConnEdit);
    $('#connCancel').addEventListener('click', closeConnEdit);
    $('#connMask').addEventListener('click', function (event) {
      if (event.target === $('#connMask')) closeConnEdit();
    });
    $('#connSave').addEventListener('click', connSave);
    $('#connAuth').addEventListener('change', connApplyAuth);
    $('#connSecret').addEventListener('input', function () {
      var badge = $('#connSecretBadge');
      badge.textContent = $('#connSecret').value ? '待保存' : '没录';
      badge.className = 'erp-tag';
    });
    // 只读数据库（0.77.0）
    $('#sqlClose').addEventListener('click', closeSqlEdit);
    $('#sqlCancel').addEventListener('click', closeSqlEdit);
    $('#sqlMask').addEventListener('click', function (event) {
      if (event.target === $('#sqlMask')) closeSqlEdit();
    });
    $('#sqlSave').addEventListener('click', sqlSave);
    $('#sqlTest').addEventListener('click', sqlTest);
    $('#sqlSecret').addEventListener('input', function () {
      var badge = $('#sqlSecretBadge');
      badge.textContent = $('#sqlSecret').value ? '待保存' : '没录';
      badge.className = 'erp-tag';
    });
    // 登录式表单（0.41.0）
    $('#erpLoadAcct').addEventListener('click', erpLoadAccounts);
    $('#erpUrl').addEventListener('change', function () {
      // 换了地址，旧账套列表就不算数了；不自动发请求，避免边打字边打服务器。
      erpState.accounts = [];
      erpState.acctForUrl = '';
      erpFillAcctPick(erpState.savedAcct);
      erpAcctMsg('地址改过了，点「读取账套」重新拉列表');
    });
    $('#erpAcctPick').addEventListener('change', function () {
      erpState.savedAcct = '';
      erpAutoCode();
    });
    $('#erpAcct').addEventListener('input', erpAutoCode);
    $('#erpLoginType').addEventListener('change', function () {
      erpApplyLoginType(erpLoginTypeOf());
      // 换登录方式＝换一套凭据，之前试登录的结果不算数了
      $('#erpLoginNotice').textContent = '';
      $('#erpLoginNotice').className = 'notice';
    });
    $('#erpSecret').addEventListener('input', erpSyncSecretBadge);
    $('#erpCode').addEventListener('input', function () { erpState.codeTouched = true; });
    $('#erpAcctManual').addEventListener('click', function (event) {
      event.preventDefault();
      erpSetManual(!erpState.manualAcct);
    });
    $('#erpTestLogin').addEventListener('click', erpTestLogin);
    $('#erpDeleteBtn').addEventListener('click', function () { if (erpState.editing) erpRemove(erpState.editing); });
    $('#erpEnabled').addEventListener('click', function () { erpSetEnabled(!$('#erpEnabled').classList.contains('on')); });
    $('#erpClearSecret').addEventListener('click', function () {
      erpState.clearing = true;
      erpState.secretSaved = false;
      var node = $('#erpSecretState');
      node.className = 'erp-badge none';
      node.innerHTML = '<i></i>保存时会清掉已存' + erpWord();
      $('#erpSecret').value = '';
    });
    var tabs = document.querySelectorAll('#erpEditMask .erp-tabs button');
    for (var ti = 0; ti < tabs.length; ti++) {
      tabs[ti].addEventListener('click', function (event) {
        erpSetTab(event.currentTarget.getAttribute('data-tab'));
      });
    }
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      // 原生 <dialog> 的 Esc 由浏览器自己关（取消事件不发请求）；别顺手把整页设置也关了。
      if (document.querySelector('dialog[open]')) return;
      // PPT 页选区（2026-12-07 · P2）同理
      if (ppt.open) { closePpt(); return; }
      if (!$('#skillPage').classList.contains('hidden')) { closeSkillDialog(); return; }
      // 新建定时任务窗骑在定时任务页上（0.89.1）：Esc 先关它，别把整页一起关掉
      if (!$('#schedNewMask').classList.contains('hidden')) { closeSchedNew(); return; }
      if (!$('#schedPage').classList.contains('hidden')) { closeSchedPage(); return; }
      // 模型配置窗（0.85.2）骑在设置页上，Esc 先关它，别把整页设置一起关掉
      if (!$('#modelMask').classList.contains('hidden')) { cfgCloseModelDlg(); return; }
      if (!$('#cfgPage').classList.contains('hidden')) { closeSettings(); return; }
      // MCP 现在是和另外三个同级的弹出窗（0.82.2），Esc 先关最上这一层
      if (!$('#mcpMask').classList.contains('hidden')) { closeMcp(); return; }
      if (!$('#connMask').classList.contains('hidden')) { closeConnEdit(); return; }
      if (!$('#sqlMask').classList.contains('hidden')) { closeSqlEdit(); return; }
      if (!$('#erpEditMask').classList.contains('hidden')) { closeErpEdit(); return; }
      if (!$('#erpPage').classList.contains('hidden')) $('#erpPage').classList.add('hidden');
    });

    $('#mcpCloseBtn').addEventListener('click', closeMcp);
    $('#mcpClose').addEventListener('click', closeMcp);
    $('#mcpMask').addEventListener('click', function (event) {
      if (event.target === $('#mcpMask')) closeMcp();
    });
    $('#mcpPreset').addEventListener('change', mcpPresetChanged);
    $('#mcpTransport').addEventListener('change', function () {
      var http = $('#mcpTransport').value === 'http';
      $('#mcpStdioField').hidden = http;
      $('#mcpArgsField').hidden = http;
      $('#mcpUrlField').hidden = !http;
    });
    $('#mcpAddBtn').addEventListener('click', mcpAdd);
    $('#stopBtn').addEventListener('click', stopTask);
    // 小窗里那颗「停止」（0.50.2）：它动手时窗口自动缩成小窗，人不用再展开大窗才能按停。
    if ($('#miniStop')) $('#miniStop').addEventListener('click', stopTask);
    $('#composer').addEventListener('submit', function (event) {
      event.preventDefault();
      sendMessage();
    });
    /* 关于 / 本机：复制机器码 + 提交注册码（0.48.0） */
  $('#cfgMachineCopy').addEventListener('click', async function () {
    var text = $('#cfgAboutMachine').textContent || '';
    if (!text || text === '—') return;
    try {
      await navigator.clipboard.writeText(text);
      $('#cfgMachineCopy').textContent = '已复制';
      setTimeout(function () { $('#cfgMachineCopy').textContent = '复制'; }, 1500);
    } catch (e) {
      $('#cfgLicMsg').className = 'tip bad';
      $('#cfgLicMsg').textContent = '复制不了，手动选中那行机器码复制：' + text;
    }
  });
  $('#cfgLicBtn').addEventListener('click', submitLicense);
  $('#cfgLicCode').addEventListener('keydown', function (e) {
    // 组词中回车是上屏，别提前提交授权码（2026-12-07）
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); submitLicense(); }
  });
  /* 诊断包（0.82.2）：报障时客户不用开终端 —— 点这颗就在「文档\见行诊断」出一份 zip，发给支持人员。
     口径与 SeeAct.exe support 同一条（都走 buildSupportBundle），界面只负责说清「打到哪了、多大」。 */
  var supportZipPath = '';
  function supportSay(text, bad) {
    var box = $('#cfgSupportMsg');
    box.className = 'tip' + (bad ? ' bad' : '');
    box.textContent = text;
  }
  $('#cfgSupportBtn').addEventListener('click', async function () {
    var btn = $('#cfgSupportBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '正在收集…';
    supportSay('正在收集最近 30 分钟的工具日志、体检和引擎状态，几秒钟……');
    try {
      var res = await api('/api/support', { method: 'POST', body: JSON.stringify({ lastMinutes: 30 }) });
      var d = await res.json().catch(function () { return {}; });
      if (!res.ok || !d.ok) throw new Error(d.error || ('HTTP ' + res.status));
      supportZipPath = d.path || '';
      var kb = Math.max(1, Math.round((d.size || 0) / 1024));
      supportSay('已生成：' + supportZipPath + '（' + kb + ' KB，工具调用 ' + ((d.counts && d.counts.experience) || 0) + ' 条）—— 把这个 zip 发给支持人员。');
      if (supportZipPath) $('#cfgSupportOpen').classList.remove('hidden');
    } catch (e) {
      supportSay('没打出来：' + (e && e.message ? e.message : e), true);
    } finally {
      btn.disabled = false;
      btn.textContent = '导出诊断包';
    }
  });
  $('#cfgSupportOpen').addEventListener('click', async function () {
    if (!supportZipPath) return;
    try {
      var res = await api('/api/support/reveal', { method: 'POST', body: JSON.stringify({ path: supportZipPath }) });
      var d = await res.json().catch(function () { return {}; });
      if (!res.ok || !d.ok) throw new Error(d.error || ('HTTP ' + res.status));
    } catch (e) {
      supportSay('打不开：' + (e && e.message ? e.message : e), true);
    }
  });
  /* 知识包上传（0.48.2） */
  wireKbUpload();
  wireKbListBar();
  wireSceneListBar();
  /* 附件入口（0.51.0）：📎 选文件 / 拖进来 / 资源管理器复制后 Ctrl+V */
  wireAttachments();


  // 技能输入（0.75.0）：输入框一变成「/前缀」就开菜单；↑↓ 选、Enter/Tab 插入、Esc 关。
  // 菜单没开时 Enter 照旧发送 —— 所以「/名字 空格 + 任务」这种照打不点菜单的写法也不受影响。
  $('#input').addEventListener('input', function () {
    // 一动笔就退出「↑ 召回」：召回填进来的那句被改了，接下来 ↑↓ 该按普通光标走（B7）。
    if (state.recall.on) state.recall.on = false;
    autoGrow();
    refreshSlashMenu();
    refreshMentionMenu();
  });
  $('#input').addEventListener('keydown', function (event) {
    // 输入法在选字时按 Enter 是「上屏」，不是发送（0.91.0）。小窗那格 0.35.0 起就有这一行，
    // 大窗口这边一直没补 —— 中文输入法里上屏会顺手把半句话发出去。
    if (event.isComposing || event.keyCode === 229) return;
    if (mention.open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        var mn = mention.items.length;
        if (mn) {
          mention.active = (mention.active + (event.key === 'ArrowDown' ? 1 : mn - 1)) % mn;
          showMentionMenu();
        }
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        pickMention();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideMentionMenu();
        return;
      }
      // 光标挪开了就不是「在 @ 一个东西」了：收菜单，别让它挡着人接着打字
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
        hideMentionMenu();
      }
    }
    if (slash.open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        var n = slash.shown.length;
        if (n) {
          slash.active = (slash.active + (event.key === 'ArrowDown' ? 1 : n - 1)) % n;
          showSlashRows(String($('#input').value || '').slice(1));
        }
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        pickSlash();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideSlashMenu();
        return;
      }
    }
    // ① 空框 ↑ 召回已发过的话（B7 · 照 DSH 0.3.0）：菜单关着、没有修饰键、手不是在 IME 选字里才归它管；
    //    框里有字 / 有选区 / 往下翻一律放行给输入框自己（多行里挪光标是人家本来该干的事）。
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown')
      && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (recallStep(event.key === 'ArrowUp' ? -1 : 1)) { event.preventDefault(); return; }
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
      // 插话（1.1.25 起改键）：运行中 Ctrl+Enter 立刻塞给它；普通 Enter 是排队（本轮跑完再发）。
      // Shift+Enter 不再兼管插话 —— 它本来就是换行，两个手势压同一个键时人按下去分不清（用户报「放不出来」）。
      // 1.1.26：有排队的先一口气把它们都插进去（照 DSH 那句「Cmd/Ctrl+Enter 插话发送全部排队消息」）。
      if (state.queue.length) { event.preventDefault(); steerQueueAll(); return; }
      if (state.running) { event.preventDefault(); steerMessage($('#input')); return; }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  // 点选：用 mousedown + preventDefault，别让输入框先失焦再选（失焦后菜单会收，点了个空）。
  $('#slashMenu').addEventListener('mousedown', function (event) {
    var el = event.target && event.target.closest ? event.target.closest('.slash-item') : null;
    if (!el) return;
    event.preventDefault();
    slash.active = Number(el.dataset.index) || 0;
    pickSlash();
  });
  // @ 引用当前页（2026-12-07 · P1）：同一个 mousedown 手法；点别处就收菜单。
  $('#mentionMenu').addEventListener('mousedown', function (event) {
    var el = event.target && event.target.closest ? event.target.closest('.slash-item') : null;
    if (!el) return;
    event.preventDefault();
    mention.active = Number(el.dataset.index) || 0;
    pickMention();
  });
  document.addEventListener('mousedown', function (event) {
    if (!mention.open) return;
    var t = event.target;
    if (t === $('#input') || (t && t.closest && t.closest('#mentionMenu'))) return;
    hideMentionMenu();
  });
  /* PPT 页选区（2026-12-07 · P2）：同一行的按钮，和 @ 菜单第二项同一个入口。只读。 */
  $('#pptBtn').addEventListener('click', function () { pptOpen_(); });

  /* 2.9.8：SeeAct.exe ui --ppt <目录> 起的产品页直接把预览摊开在这个项目上 ——
     用户口径「用户自己打开源稿的方式不是常用方式」，所以由见行把预览推到他面前，他只管看和说。 */
  (function pptFromUrl() {
    var dir = '';
    try { dir = new URLSearchParams(location.search).get('ppt') || ''; } catch (e) { dir = ''; }
    if (!dir) return;
    try { localStorage.setItem(PPT_DIR_KEY, dir); } catch (e) { /* 记不住也能看这一次 */ }
    setTimeout(function () { pptOpen_(); }, 80);
  })();
  $('#pptClose').addEventListener('click', closePpt);
  /* 2.9.9：一颗按钮两种身份 —— 清单空就是「关闭」，有内容就是「发送 N 条」。 */
  $('#pptDone').addEventListener('click', function () {
    if (ppt.batch.length) pptSendBatch(); else closePpt();
  });
  $('#pptBatchClear').addEventListener('click', function () {
    ppt.batch = [];
    pptBatchRender();
    setPptTip('清单已清空。', false);
  });
  $('#pptMask').addEventListener('click', function (event) {
    if (event.target === $('#pptMask')) closePpt();
  });
  /* 地址框与「选择目录」是同一件事：都由服务端弹 Windows 原生选择框，选完自动读一次
     （2026-12-08 用户：「文件地址框做成类似截图3这种选择式的」）。 */
  $('#pptPick').addEventListener('click', function () { pickPptDir(); });
  $('#pptDir').addEventListener('click', function () { pickPptDir(); });
  /* 2.9.5：「改成什么」那一行的三件事 —— 回车交给见行、按钮同效、Esc 收起不插入。
     2.12.0：多两颗 —— 「不要这张图」（撤掉已截好的那块）与「取消」（改到一半不想要了）。 */
  (function bindPptEdit() {
    var go = $('#pptEditGo');
    var whole = $('#pptWhole');
    if (whole) whole.addEventListener('click', function () { pptSetEdit(pptPageData(), '整页', ''); });
    var box = $('#pptEditText');
    if (go) go.addEventListener('click', function () { pptApplyEdit(); });
    var drop = $('#pptEditDrop');
    if (drop) drop.addEventListener('click', function () { pptCancelShot(); });
    var cancel = $('#pptEditCancel');
    if (cancel) cancel.addEventListener('click', function () {
      pptClearEdit();
      setPptTip('这条不改了，清单没动。', false);
    });
    if (box) box.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); pptApplyEdit(); return; }
      if (e.key === 'Escape') { e.preventDefault(); pptClearEdit(); }
    });
  })();
  }

  bind();
  syncSkillBtn();
  // ---- 小窗（0.28.0）----
  // 透明度先恢复再 bindMini：bindMini 会把值回填到滑杆上。
  mini.opacity = Math.max(0.35, Math.min(1, Number(readPref(MINI_OPACITY_KEY, '0.92')) || 0.92));
  bindMini();
  // ---- 气泡附件（0.80.1）----
  // 历史消息会整段重画，所以走 document 委托，别绑在节点上。
  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    // 小窗附件条上的 ×（1.1.42）：和大窗附件卡那颗同一个 removeAttachment
    var maX = target.closest('[data-ma-x]');
    if (maX) { removeAttachment(Number(maX.getAttribute('data-ma-x'))); return; }
    var qEdit = target.closest('[data-q-edit]');
    if (qEdit) { editQueueItem(qEdit.getAttribute('data-q-edit')); return; }
    var qDel = target.closest('[data-q-del]');
    if (qDel) { deleteQueueItem(qDel.getAttribute('data-q-del')); return; }
    var qNow = target.closest('[data-q-now]');
    if (qNow) { steerQueueItem(qNow.getAttribute('data-q-now')); return; }
    // 排队卡的标题行：点一下折叠 / 再点展开（DSH 那颗箭头的口径；排着队又不想看它时省地方）
    if (target.closest('#queueHead')) { state.queueOpen = !state.queueOpen; renderQueue(); return; }
    // 小窗那条窄版排队条同理，折叠状态各存各的（大窗折了不该把小窗也折掉）
    if (target.closest('#miniQueueHead')) { state.queueOpenMini = !state.queueOpenMini; renderQueue(); return; }
    var pic = target.closest('[data-att-img]');
    if (pic) { openImageBox(pic.getAttribute('data-att-img'), pic.getAttribute('data-att-name')); return; }
    var open = target.closest('[data-att-open]');
    if (open) { openAttachment(open.getAttribute('data-att-open'), open.getAttribute('data-att-name')); return; }
    // 2026-11-24：正文里那条路径本身 / 它后面的「位置」—— 打开文件、在资源管理器里定位
    var fpOpen = target.closest('[data-fp]');
    if (fpOpen) { hitLocalFile('open', fpOpen.getAttribute('data-fp')); return; }
    var fpLoc = target.closest('[data-fp-loc]');
    if (fpLoc) { hitLocalFile('reveal', fpLoc.getAttribute('data-fp-loc')); return; }
    // 2.12.0：deck.json / .pptx 后面那颗「改PPT」—— 面板直接开在这个项目上，不用再挑目录
    var fpPpt = target.closest('[data-fp-ppt]');
    if (fpPpt) { pptOpenAt(fpPpt.getAttribute('data-fp-ppt')); return; }
    if (target.id === 'imgBoxClose' || target.id === 'imgBox') closeImageBox();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closeImageBox();
  });

  /* ---- 右键菜单与复制 / 粘贴（0.85.1；粘贴 0.85.4）----
   *
   * 壳子把 WebView2 的默认右键菜单关了（理由见 CONTRACT：这页当应用用，不该冒出「刷新 / 打印 / 检查」），
   * 可人在一段字上右键，要的就是「复制」—— 以前右键一点动静都没有，只能靠 Ctrl+C。
   * 现在自己画一张小的（复制 / 粘贴 / 全选，点在消息上多一条「复制这条消息」），键盘路径也补一道：
   * Ctrl+C 时页面上有选区就直接 execCommand('copy')，不指望浏览器层那条命令一定接得住。
   *
   * 0.85.4（用户「见行右键只有复制，没有粘贴」）：输入框里右键多一条「粘贴」。**读剪贴板走服务端**
   * （POST /api/clipboard/read）—— 壳子没接 WebView2 的剪贴板权限，页面自己 readText() 会被拒；
   * 服务端用 PowerShell 读同一块剪贴板，顺带把「有没有文件」带回来（文件继续走 /api/attach/clipboard）。
   */
  (function wireCopy() {
    var menu = $('#ctxMenu');
    if (!menu) return;

    function hideCtx() { if (menu && !menu.hidden) menu.hidden = true; }
    function inEditable(el) { return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'); }
    /** 光标能落进去的框才给「粘贴」—— disabled / readonly / 勾选框这些贴不进去，不摆一条假的。 */
    function canPaste(el) {
      if (!inEditable(el) || el.disabled || el.readOnly) return false;
      if (el.tagName === 'INPUT') {
        var type = String(el.type || 'text').toLowerCase();
        return ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].indexOf(type) >= 0;
      }
      return true;
    }
    /** 把文字贴到光标处（有选区就替换）。execCommand 保住撤销栈；不成再改 value + 手工派 input。 */
    function insertAtCaret(el, text) {
      if (!canPaste(el)) return false;
      var value = String(el.value || '');
      var start = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
      var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      try { el.focus(); el.setSelectionRange(start, end); } catch (e) { /* 老引擎没有也照贴 */ }
      var ok = false;
      try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
      if (!ok) {
        el.value = value.slice(0, start) + text + value.slice(end);
        try { el.setSelectionRange(start + text.length, start + text.length); } catch (e) { /* 同上 */ }
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 同上 */ }
      }
      return true;
    }
    /**
     * 读剪贴板里的文字：先问浏览器自己，拿不到再退回服务端（0.91.0）。
     * 壳子 0.91.0 起放行了 ClipboardRead，readText() 是毫秒级；万一碰上没放行的旧壳子，
     * 这个 promise 会一直挂着 —— 所以自己上 700 ms 闹钟，超时就当没有，走下面那条服务端的老路
     * （老路慢但正确，混装也不会坏）。
     */
    function readClipboardTextFast() {
      if (!(navigator.clipboard && navigator.clipboard.readText)) return Promise.resolve('');
      return Promise.race([
        navigator.clipboard.readText().then(function (t) { return String(t || ''); }).catch(function () { return ''; }),
        new Promise(function (r) { setTimeout(function () { r(''); }, 700); })
      ]);
    }

    // 一次粘贴没走完之前不再接第二下：连点两下「粘贴」时，两个回调各有一次 insertAtCaret，
    // 插入点都在末尾 → 同一段字直接接在一起（用户 2026-11-21 报的「一句话变成两遍」就是这么来的）。
    var pasteBusy = false;

    /**
     * 读剪贴板并贴进去。
     * 文字优先；剪贴板里是文件时，大窗口走附件那条（小窗不收附件，说清往哪贴）。
     * 结果为空 / 失败都只闪一句提示 —— 粘贴是常用动作，不该每次都往对话里写一条红字。
     */
    async function pasteFromClipboard(target) {
      if (pasteBusy) return;
      pasteBusy = true;
      try {
        // 快路（0.91.0）：文字直接问浏览器，毫秒级 —— 以前无条件走服务端 PowerShell 读，
        // 每次 ~1.4 秒（剪贴板里是断掉的网络路径时更久），点下去没反馈，人会再点一次。
        var fast = await readClipboardTextFast();
        if (fast) { insertAtCaret(target, fast); return; }
        var res;
        var data;
        try {
          res = await api('/api/clipboard/read', { method: 'POST', body: '{}' });
          data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        } catch (e) {
          flashHint('粘贴失败：' + ((e && e.message) || e));
          return;
        }
        var text = String((data && data.text) || '');
        if (text) { insertAtCaret(target, text); return; }
        if (data && data.hasFiles) {
          if (target && target.id === 'input') {
            var added = await attachFromClipboard();
            if (!added) flashHint('剪贴板里的文件没能贴进来');
          } else {
            flashHint('小窗里不收附件：把文件贴到展开后的输入框');
          }
          return;
        }
        flashHint('剪贴板里没有可粘贴的内容');
      } finally {
        pasteBusy = false;
      }
    }
    function selectedText() {
      var sel = window.getSelection ? window.getSelection() : null;
      return sel ? String(sel) : '';
    }
    /** 复制当前选区：先走 execCommand（保住字体/换行，元素是原生选区），不成再用剪贴板接口。 */
    function copySelection() {
      var text = selectedText();
      if (!text) return false;
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      if (!ok && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(function () {});
        ok = true;
      }
      return ok;
    }
    function copyText(text) {
      var value = String(text || '');
      if (!value) return false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).catch(function () {});
        return true;
      }
      return false;
    }
    /** 点在这一行消息上：把这条消息的正文整段拿走（不进 Markdown 记号，所见即所得）。 */
    function msgTextOf(el) {
      var row = el && el.closest ? el.closest('.msg') : null;
      if (!row) return '';
      var bubble = row.querySelector('.bubble');
      return bubble ? String(bubble.innerText || bubble.textContent || '') : '';
    }
    function selectAllIn(el) {
      var scope = el && el.closest ? el.closest('#messages') : null;
      var sel = window.getSelection();
      if (!sel) return;
      var range = document.createRange();
      range.selectNodeContents(scope || document.getElementById('messages') || document.body);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    function showCtx(x, y, target) {
      var hasSel = !!selectedText();
      var msgText = msgTextOf(target);
      var editable = inEditable(target);
      var rows = [];
      rows.push({ key: 'copy', label: '复制', hint: 'Ctrl+C', disabled: !hasSel && !editable });
      if (canPaste(target)) rows.push({ key: 'paste', label: '粘贴', hint: 'Ctrl+V' });
      if (msgText) rows.push({ key: 'copy-msg', label: '复制这条消息', hint: '' });
      rows.push({ sep: true });
      rows.push({ key: 'select-all', label: '全选', hint: 'Ctrl+A', disabled: false });

      menu.innerHTML = rows.map(function (row) {
        if (row.sep) return '<div class="ctx-sep"></div>';
        return '<button type="button" class="ctx-item" data-ctx="' + row.key + '"'
          + (row.disabled ? ' disabled' : '') + '>' + esc(row.label)
          + (row.hint ? '<span class="ctx-hint">' + esc(row.hint) + '</span>' : '') + '</button>';
      }).join('');
      menu.hidden = false;
      // 先摆出来量一下尺寸再夹进窗口，别让菜单贴边时被切掉半截
      var box = menu.getBoundingClientRect();
      var left = Math.min(x, window.innerWidth - box.width - 8);
      var top = Math.min(y, window.innerHeight - box.height - 8);
      menu.style.left = Math.max(8, left) + 'px';
      menu.style.top = Math.max(8, top) + 'px';
      menu.__target = target && target.closest ? target : null;
      menu.__msgText = msgText;
    }

    document.addEventListener('contextmenu', function (event) {
      // 一页都是自己的内容，默认菜单本来也没有（壳子关了）；这里连「关掉」都不靠浏览器
      event.preventDefault();
      showCtx(event.clientX, event.clientY, event.target);
    });

    // 用 mousedown 接：点了菜单不该把页面上的选区弄没（按钮抢焦点会丢选区）
    menu.addEventListener('mousedown', function (event) {
      var item = event.target.closest ? event.target.closest('[data-ctx]') : null;
      if (item) event.preventDefault();
    });
    menu.addEventListener('click', function (event) {
      var item = event.target.closest ? event.target.closest('[data-ctx]') : null;
      if (!item) return;
      var act = item.getAttribute('data-ctx');
      var target = menu.__target;
      var msgText = menu.__msgText;
      hideCtx();
      if (act === 'copy') {
        // 焦点在输入框里、选区也在框里：走浏览器原生那条（execCommand 复制不了输入框的选区）；
        // 其它情况优先按页面选区复制。
        if (inEditable(target) && target.selectionStart !== target.selectionEnd) {
          copyText(String(target.value || '').slice(target.selectionStart, target.selectionEnd));
        } else if (!copySelection()) {
          flashHint('没有选中文字');
          return;
        }
        flashHint('已复制');
        return;
      }
      if (act === 'paste') {
        pasteFromClipboard(target);
        return;
      }
      if (act === 'copy-msg') {
        if (copyText(msgText)) flashHint('已复制这条消息');
        else flashHint('复制失败：没有剪贴板权限');
        return;
      }
      if (act === 'select-all') {
        if (inEditable(target)) { target.select(); return; }
        selectAllIn(target);
        return;
      }
    });

    document.addEventListener('mousedown', function (event) {
      if (menu.hidden) return;
      if (menu.contains(event.target)) return;
      hideCtx();
    }, true);
    document.addEventListener('scroll', hideCtx, true);
    window.addEventListener('resize', hideCtx);
    window.addEventListener('blur', hideCtx);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') hideCtx();
    });

    // Ctrl+C：页面上有选区就自己复制（壳子那层浏览器快捷键不一定接得住，接了也是同一份内容）
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (String(event.key || '').toLowerCase() !== 'c') return;
      var target = event.target;
      // 输入框自己会复制（框里那段选区），别插一脚
      if (inEditable(target) && target.selectionStart !== target.selectionEnd) return;
      if (!selectedText()) return;
      if (copySelection()) event.preventDefault();
    }, true);
  })();

  bindVoice();
  // 会话内查找（1.1.0）：Ctrl+F 一条口令，接线在页面末尾一次装好。
  wireFind();
  // 手动小窗是「人让它缩」，auto 只在不处于手动态时才自动收。
  // ---- 外观（0.52.0）----
  // 主题在 <head> 里已经先挂过（防闪），这里补字号与接线；本脚本在 body 末尾，DOM 已就绪。
  readLook();
  applyLook();
  wireLook();
  // ---- 界面偏好恢复（0.27.5）----
  // 顺序要紧：先套缩放（影响排版），再恢复侧栏（影响可用宽度），最后跑一次自适应（
  // 它会看"用户有没有手动选过"，所以必须在恢复侧栏之后）。
  applyZoom(currentZoom());
  setSidebarCollapsed(readPref(UI_PREFS_KEY.sidebar, '') === 'collapsed', false);
  // 侧栏拖宽（0.74.0）：接线要在 applyResponsive 之前 —— 那次调用会把存下的比例套上去
  wireSideSplit();
  // 摘要模式（0.29.0 · F）：默认开 —— 业务用户要的是「在干嘛 / 卡在哪」，不是每一步的 JSON。
  // 展不展开是个人的阅读习惯，所以记住（seeact.ui.summary：'on' | 'off'）。
  setSummaryMode(readPref(UI_PREFS_KEY.summary, 'on') !== 'off');
  applyResponsive();
  window.addEventListener('resize', applyResponsive);
  // 1.1.49：输入框高度是按「当前宽度」量出来的，窗口一变宽窄就得重量 —— 否则小窗展开后
  // 卡在按 367px 宽算出的那个高度上（打 2 行、框子却有 260px 高）。合并到一拍里量，别跟 resize 抢。
  var growRaf = 0;
  window.addEventListener('resize', function () {
    if (growRaf) cancelAnimationFrame(growRaf);
    growRaf = requestAnimationFrame(function () { growRaf = 0; autoGrow(); });
  });
  // 四个弹出窗的拖动 / 缩放 / 记大小（0.82.2）：装一次就都吃到，见 installDialogs()
  installDialogs();
  // 窗口一变宽窄，这组的可用宽就变（0.77.2）—— 量一次决定摆几张卡，别等重画空态
  window.addEventListener('resize', function () { fitSkillRow(); fitPlainRows(); });
  showEmpty();
  // 操作权限胶囊（2026-12-03）：空桌面按设置里那一档「新会话默认」画（2026-12-03：以前写死「完全权限」）；
  // 有会话时 openSession / SSE 首个 session 事件会用会话自己那一档覆盖。
  loadPermDefault();
  renderPermChip();
  loadHealth();
  loadElevationStatus();
  // 2.27.0：管理员重启后把原会话带回来。只认一次性的 ?session= 参数，读完就从地址栏去掉，
  // 之后刷新页面仍按寻常方式进默认视图；会话已被删掉时只提示一句，不阻断启动。
  var bootSession = '';
  try { bootSession = new URLSearchParams(location.search).get('session') || ''; } catch (e) { bootSession = ''; }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(bootSession)) bootSession = '';
  loadSessions().then(function (all) {
    if (!bootSession) return;
    try {
      var here = new URL(location.href);
      here.searchParams.delete('session');
      history.replaceState(null, '', here.pathname + here.search + here.hash);
    } catch (e) { /* 地址栏改不了也不影响接续 */ }
    if ((all || []).some(function (s) { return s && s.id === bootSession; })) {
      openSession(bootSession);
    } else {
      toast('重启前的会话已经不在了，已回到默认视图。');
    }
  });
  loadUsageMeta();
  if (String(location.hash || '').indexOf('#schedule') === 0) openSchedPage();
  else if (String(location.hash || '').indexOf('#settings') === 0) openSettings(location.hash.replace('#settings', '').replace(/^-/, '') || 'model');
  else if (String(location.hash || '').indexOf('#erp') === 0) openErp();
  
  /* 开窗焦点（0.98.1）：双击进来，光标直接落在输入框。
   *
   * 为什么不能只在末尾调一次 focus()：WebView2 要等窗口**真被激活**才把键盘焦点交给页面，
   * 那一下会把焦点交给 DOM 里第一个可聚焦元素 —— 大窗时是侧栏的「定时任务」（用户 2026-11-23
   * 截图：开窗就是定时任务被框住、打字没反应）；缩成小窗后是顶栏的「置顶」（人报：点击小窗，
   * 焦点跳到置顶，打字没反应）。启动时那次 focus() 发生在激活之前，已经被顶掉了。
   *
   * 做法：加载后补拍几次；窗口每次激活后再补几拍（激活后的自动聚焦可能比脚本还晚）。
   * 只有焦点掉在 body 或那个自动落点（大窗「定时任务」/ 小窗「置顶」）上时才收回来 ——
   * 落在输入框 / 别的按钮 / 卡片上都不动。大窗保留原口径：人一旦点过或打过字就彻底收手；
   * 小窗每次激活都要收（每次激活浏览器都会重新落回置顶），只避开「这次激活是点了某个控件」。
   */
  (function composerStartFocus() {
    var touched = false;
    var pointerTarget = null;
    var pointerAt = 0;
    function stop() { touched = true; }
    function editable(el) {
      return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable);
    }
    function control(node) {
      return !!node && typeof node.closest === 'function'
        && !!node.closest('button, input, textarea, select, a, [contenteditable]');
    }
    function put() {
      var compact = !!mini.compact;
      var el = compact ? $('#miniInput') : $('#input');
      if (!el || el.disabled) return;
      var active = document.activeElement;
      if (active === el || editable(active)) return;      // 人已经在写字，别打断
      if (!compact && touched) return;                    // 大窗：人点过/打过字就彻底收手
      var landing = compact ? $('#miniLock') : $('#schedBtn');
      if (active && active !== document.body && active !== landing) return; // 焦点在人点的别处，不碰
      if (compact && pointerTarget && control(pointerTarget) && Date.now() - pointerAt < 900) return; // 这次激活是点了控件
      try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { return; } }
      try { var n = el.value.length; el.setSelectionRange(n, n); } catch (e3) { /* 老引擎没有就算了 */ }
    }
    document.addEventListener('pointerdown', function (event) {
      pointerTarget = event && event.target;
      pointerAt = Date.now();
      stop();
    }, true);
    document.addEventListener('keydown', stop, true);
    [0, 120, 360, 900, 1800].forEach(function (ms) { setTimeout(put, ms); });
    window.addEventListener('focus', function () {
      [0, 120, 360, 800, 1500].forEach(function (ms) { setTimeout(put, ms); });
    }, { passive: true });
  })();
})();


</script>

<!-- 实时预览浮卡（B1）：跑着的时候跟着最新一屏，可拖、可收起、点图开大图 -->
<div id="livePeek" hidden>
  <div class="lp-head" id="livePeekHead">
    <span class="lp-dot"></span>
    <span class="lp-name" id="livePeekName">实时预览</span>
    <button type="button" class="lp-btn" id="livePeekMin" title="收起 / 展开">▾</button>
    <button type="button" class="lp-btn" id="livePeekClose" title="这一轮收起来">×</button>
  </div>
  <img id="livePeekImg" alt="正在操作的那一屏">
</div>

<!-- 截图预览（0.80.1）：点气泡里的缩略图弹这一层 -->
<div id="imgBox" hidden>
  <div class="ib-bar">
    <span class="ib-name" id="imgBoxName"></span>
    <button type="button" class="ib-close" id="imgBoxClose">关闭（Esc）</button>
  </div>
  <img id="imgBoxImg" alt="">
</div>

</body>
</html>
`;
