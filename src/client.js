// dsh-stiger-SeeAct — browser half.
//
// 只做一件事：插件详情页的「版本」卡（plugins.detail.section）。
// 宿主自带的「版本」卡只对**注册表安装**的组合包渲染（按 updatable 判定），本包是 `link:`
// 依赖，那块永远不会出现；`pluginManager.listVersions()` 对 link:/path 包直接拒绝，
// 包也没发布到 npm —— 所以数据面自己实现：src/version-check.js 在宿主侧挂两条只服务
// 本机的 HTTP 路由，这里用相对 fetch 调它们（浏览器半侧拿不到 host.call）。
//
//   GET  /dsh-stiger-SeeAct/version/check    只读：比版本
//   POST /dsh-stiger-SeeAct/version/update   git pull --ff-only，成功要重启才换进当前会话
//
// 约束：不引第三方依赖，只用宿主提供的 require("react") / require("react-dom")；
// 样式走 --dsw-* 主题变量（明暗自动跟随）。固定浮层必须 portal 到 document.body（槽位文档原话：
// 宿主的 docked composer 会裁掉就地渲染的浮层）。

window.__ModuleLoader__.load({
	id: 'dsh-stiger-SeeAct',
	factory: (require) => {
		const module = { exports: {} };
		const exports = module.exports;

		const react = require('react');
		const h = react.createElement;
		const { useState, useEffect, useMemo, useRef } = react;
		// portal 只在宿主真给了 react-dom 时才用；拿不到就退回就地渲染（自检的假 loader 就走这条）。
		const createPortal = (() => {
			try {
				const reactDom = require('react-dom');
				return reactDom !== null && typeof reactDom.createPortal === 'function' ? reactDom.createPortal : null;
			} catch {
				return null;
			}
		})();

		const inject = ['slots'];
		const PKG = 'dsh-stiger-SeeAct';

		// ------------------------------------------------------------------
		// 样式（全部走主题变量；固定数值只是排版）
		// ------------------------------------------------------------------
		const BRAND = 'var(--dsw-alias-brand-primary, #4f7cff)';
		// 深色主题里 brand-primary 是近白色（宿主的「添加插件」主按钮就是白底深字），
		// 所以落在品牌底色上的文字/圆点必须用 bg-base 反色，不能写死 #fff，否则白底白字。
		const ON_BRAND = 'var(--dsw-alias-bg-base, #ffffff)';
		const LABEL = 'var(--dsw-alias-label-primary, inherit)';
		const MUTED = 'var(--dsw-alias-label-secondary, inherit)';
		const LINE = 'var(--dsw-alias-border-l1, #8883)';
		const LINE_STRONG = 'var(--dsw-alias-border-l2, #8886)';
		const SURFACE = 'var(--dsw-alias-bg-layer-1, transparent)';
		const SURFACE_2 = 'var(--dsw-alias-bg-layer-2, transparent)';
		const OK = 'var(--dsw-alias-state-success-primary, #22c55e)';
		const IDLE = 'var(--dsw-alias-state-idle-primary, #94a3b8)';
		const WARN = 'var(--dsw-alias-state-warn-primary, #d97706)';
		const ERR = 'var(--dsw-alias-state-error-primary, #dc2626)';

		// ------------------------------------------------------------------
		// 插件页「版本」卡（plugins.detail.section）
		// ------------------------------------------------------------------
		// 宿主自带那块「版本」卡只对**注册表安装**的组合包渲染（宿主按 updatable 判定），
		// 本包是 link: 依赖，永远不会出现 ⇒ 自己补一块，数据面是同包的宿主半侧
		// （lib/version-check.js 挂的两条本机路由，路径必须逐字一致）。
		const VERSION_API = '/dsh-stiger-SeeAct/version';
		const VERSION_CELL_ID = `${PKG}-version`;

		const pad2 = (value) => String(value).padStart(2, '0');

		/** 本地 24 小时制 HH:MM（与宿主那句「上次检查于 16:01」同格式）。 */
		const formatClock = (timestamp) => {
			const date = new Date(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now());
			return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
		};

		/** 失败原因的中文短句（宿主返回的 problem 码 → 人话）。 */
		const PROBLEM_TEXT = {
			forbidden: '只允许本机访问',
			offline: '连不上本机服务',
			'route-missing': '宿主没有挂上版本路由',
			'no-git': '宿主进程找不到 git',
			'not-a-repo': '插件目录不是 git 仓库',
			'no-repo': '没有配置安装源',
			'no-tags': '安装源还没有版本 tag',
			'no-manifest': '安装源读不到版本清单',
			'no-package': '读不到插件版本',
			auth: '无法连接安装源（鉴权失败）',
			network: '无法连接安装源',
			timeout: '连接安装源超时',
			dirty: '本地有未提交改动，不能快进',
			diverged: '本地分支和远端已分叉',
			'no-upstream': '当前分支没有跟踪上游',
			unknown: '无法检查更新',
		};

		/** 截断一行动态文本（git 的英文报错可能很长）。 */
		const clip = (text, limit = 90) => {
			const value = typeof text === 'string' ? text.trim() : '';
			return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
		};

		/** 一次检查/更新的失败文案：短句优先，细节只在能提供信息时补在括号里。 */
		const failureText = (payload) => {
			const source = payload && typeof payload === 'object' ? payload : {};
			const base = PROBLEM_TEXT[source.problem] === undefined ? '无法检查更新' : PROBLEM_TEXT[source.problem];
			const detail = clip(source.message);
			if (detail.length === 0 || detail === base) return base;
			if (source.problem === 'network' || source.problem === 'timeout' || source.problem === 'offline') return base;
			return `${base}（${detail}）`;
		};

		/**
		 * 状态 → 卡片文字（纯函数：自检直接喂各种 payload，不必渲染 React）。
		 *
		 * @param {{phase: string, payload?: object}} state - `idle` / `checking` / `ready` / `failed`。
		 * @param {{installedVersion?: string, busy?: boolean}} [options]
		 * @returns {{tone: 'idle'|'success'|'warn'|'error', glyph: string, title: string, sub: string, canUpdate: boolean, canRetry: boolean}}
		 */
		const describeVersion = (state, options = {}) => {
			const phase = state && state.phase;
			const payload = (state && state.payload) || {};
			if (options.busy) {
				const target = payload.latest === undefined ? '' : ` v${payload.latest}`;
				return { tone: 'idle', glyph: '·', title: `正在更新${target}…`, sub: '只做快进（git pull --ff-only），不动本地改动', canUpdate: false, canRetry: false };
			}
			if (phase === 'idle' || phase === 'checking') {
				return { tone: 'idle', glyph: '·', title: '正在检查更新', sub: '连接安装源…', canUpdate: false, canRetry: false };
			}
			if (phase === 'failed') {
				const installed = typeof options.installedVersion === 'string' && options.installedVersion.length > 0 ? `当前 v${options.installedVersion} · ` : '';
				return { tone: 'error', glyph: '!', title: '无法检查更新', sub: `${installed}${failureText(payload)}`, canUpdate: false, canRetry: true };
			}
			const checkedAt = `上次检查于 ${formatClock(payload.checkedAt)}`;
			if (payload.upToDate === true) {
				const remoteName = payload.source === 'github-manifest' ? '远端清单' : '远端 tag';
				const sub = payload.ahead === true ? `本地 v${payload.current} 高于${remoteName} v${payload.latest} · ${checkedAt}` : checkedAt;
				return { tone: 'success', glyph: '✓', title: '已是最新版本', sub, canUpdate: false, canRetry: false };
			}
			// 插件市场/GitHub 装的副本没有 .git，宿主标明不能一键 git pull：藏掉更新按钮，改指插件管理。
			const canUpdate = payload.canUpdate !== false;
			const hint = clip(payload.updateHint);
			return {
				tone: 'warn',
				glyph: '↑',
				title: `可更新到 v${payload.latest}`,
				sub: canUpdate || hint.length === 0 ? `当前 v${payload.current} · ${checkedAt}` : `当前 v${payload.current} · ${hint}`,
				canUpdate,
				canRetry: false,
			};
		};

		/** 解析 fetch 响应；非 JSON/非对象一律折成失败 payload。 */
		const readPayload = async (response) => {
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				payload = null;
			}
			if (payload !== null && typeof payload === 'object') return payload;
			// 宿主对自己没挂的路径回的是**非 JSON 的 404**（版本路由没挂上时就是这样）。
			// 单列一个 problem：卡片才能说清「是路由没挂上」而不是笼统的「无法检查更新（HTTP 404）」。
			const problem = response.status === 403 ? 'forbidden' : response.status === 404 ? 'route-missing' : 'unknown';
			return { ok: false, problem, message: `HTTP ${response.status}` };
		};

		/** 检查更新（只读）。fetch 抛错（宿主没起来/路由没挂上）也算失败，不 throw。 */
		const requestCheck = async () => {
			try {
				const response = await fetch(`${VERSION_API}/check`, {
					method: 'GET',
					headers: { accept: 'application/json' },
					cache: 'no-store',
					credentials: 'same-origin',
				});
				return await readPayload(response);
			} catch (error) {
				return { ok: false, problem: 'offline', message: error instanceof Error ? error.message : String(error) };
			}
		};

		/** 执行更新（POST：宿主跑 git pull --ff-only）。 */
		const requestUpdate = async () => {
			try {
				const response = await fetch(`${VERSION_API}/update`, {
					method: 'POST',
					headers: { accept: 'application/json', 'content-type': 'application/json' },
					body: '{}',
					cache: 'no-store',
					credentials: 'same-origin',
				});
				return await readPayload(response);
			} catch (error) {
				return { ok: false, problem: 'offline', message: error instanceof Error ? error.message : String(error) };
			}
		};

		const VERSION_STYLE_TEXT = `
			.seeact-version-btn:not(:disabled):hover { background: color-mix(in srgb, ${LABEL} 7%, transparent); color: ${LABEL}; }
			.seeact-version-btn:disabled { opacity: .45; cursor: default; }
			.seeact-version-btn:focus-visible, .seeact-version-primary:focus-visible { outline: 2px solid ${BRAND}; outline-offset: 2px; }
			.seeact-version-primary:not(:disabled):hover { filter: brightness(1.06); }
			.seeact-version-primary:disabled { opacity: .5; cursor: default; }
		`;

		const VERSION_CSS = {
			section: { display: 'flex', flexDirection: 'column', gap: 8, padding: '6px 0 2px' },
			head: { display: 'flex', alignItems: 'center', gap: 8 },
			title: { margin: 0, fontSize: 13, fontWeight: 600, color: LABEL }, // 2026-12-03：去掉 letterSpacing 0.01em —— 规范只许 0（竖排标签 4px）
			spacer: { flex: '1 1 auto' },
			panel: {
				border: `1px solid ${LINE}`,
				borderRadius: 12,
				background: SURFACE,
				padding: '13px 16px',
				display: 'flex',
				flexDirection: 'column',
				gap: 8,
			},
			summary: { display: 'flex', alignItems: 'flex-start', gap: 10 },
			glyph: {
				width: 18,
				height: 18,
				flex: '0 0 auto',
				display: 'inline-flex',
				alignItems: 'center',
				justifyContent: 'center',
				borderRadius: 6,
				fontSize: 11,
				fontWeight: 700,
				lineHeight: 1,
				marginTop: 1,
			},
			text: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 auto' },
			summaryTitle: { fontSize: 13, fontWeight: 600, color: LABEL }, // 2026-12-03：500 → 600（规范只许 400/600/700）
			summarySub: { fontSize: 12, lineHeight: 1.55, color: MUTED, wordBreak: 'break-word' },
			actions: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' },
			button: {
				display: 'inline-flex',
				alignItems: 'center',
				gap: 5,
				height: 26,
				padding: '0 8px',
				border: 'none',
				borderRadius: 6,
				background: 'transparent',
				color: MUTED,
				fontSize: 12,
				font: 'inherit',
				cursor: 'pointer',
			},
			primary: {
				display: 'inline-flex',
				alignItems: 'center',
				height: 28,
				padding: '0 12px',
				borderRadius: 7,
				border: `1px solid ${BRAND}`,
				background: BRAND,
				color: ON_BRAND,
				fontSize: 13, // 2026-12-03：12.5 → 13（七档整数，别用半像素档）
				font: 'inherit',
				cursor: 'pointer',
			},
			noticeOk: { fontSize: 12, lineHeight: 1.6, color: OK },
			noticeError: { fontSize: 12, lineHeight: 1.6, color: ERR },
			repo: { fontSize: 12, lineHeight: 1.5, color: MUTED, opacity: 0.85, wordBreak: 'break-all' }, // 11.5 → 12
		};

		const TONE_STYLE = {
			idle: { background: `color-mix(in srgb, ${IDLE} 18%, transparent)`, color: IDLE },
			success: { background: `color-mix(in srgb, ${OK} 18%, transparent)`, color: OK },
			warn: { background: `color-mix(in srgb, ${WARN} 18%, transparent)`, color: WARN },
			error: { background: `color-mix(in srgb, ${ERR} 16%, transparent)`, color: ERR },
		};

		/** 刷新图标（13px，和宿主那颗 ghost 按钮同量级）。 */
		const RefreshIcon = () =>
			h(
				'svg',
				{
					width: 13,
					height: 13,
					viewBox: '0 0 16 16',
					fill: 'none',
					stroke: 'currentColor',
					strokeWidth: 1.6,
					strokeLinecap: 'round',
					strokeLinejoin: 'round',
					'aria-hidden': 'true',
					style: { display: 'block' },
				},
				h('path', { key: 'arc', d: 'M13.4 8A5.4 5.4 0 1 1 11.7 4.1' }),
				h('path', { key: 'head', d: 'M13.4 2.6v2.9h-2.9' }),
			);

		/**
		 * 「版本」卡本体。
		 *
		 * 只在**本包自己的**组合包详情页出现；别的 subject（别人的包、单个组件行、官方插件）
		 * 一律返回 null —— 槽位约定：没自己的事就别占位置。
		 */
		const VersionSection = (props) => {
			const subject = props && props.subject;
			const pkg = subject && subject.kind === 'bundle' && subject.pkg ? subject.pkg : null;
			const installedVersion = pkg && typeof pkg.version === 'string' ? pkg.version : '';

			const [state, setState] = useState({ phase: 'idle' });
			const [busy, setBusy] = useState(false);
			const [notice, setNotice] = useState(null);
			const alive = useRef(true);
			useEffect(
				() => () => {
					alive.current = false;
				},
				[],
			);

			const runCheck = async () => {
				setState({ phase: 'checking' });
				const payload = await requestCheck();
				if (alive.current !== true) return;
				setState(payload.ok === true ? { phase: 'ready', payload } : { phase: 'failed', payload });
			};

			// 打开页面自动检查一次（与宿主那张卡的行为一致），之后只有点按钮才再查。
			useEffect(() => {
				runCheck();
			}, []);

			if (pkg === null || pkg.name !== PKG) return null;

			const view = describeVersion(state, { installedVersion, busy });
			const payload = state.payload || null;

			const runUpdate = async () => {
				setBusy(true);
				setNotice(null);
				const result = await requestUpdate();
				if (alive.current !== true) return;
				setBusy(false);
				if (result.ok === true) {
					setNotice({
						kind: 'ok',
						text:
							result.unchanged === true
								? '源码没有变化（已是最新）'
								: `已从 v${result.from} 更新到 v${result.to}：刷新页面后生效；宿主半侧代码要重启 DSH 或 toggle 一次本包`,
					});
					await runCheck();
				} else {
					setNotice({ kind: 'error', text: `更新失败：${failureText(result)}` });
				}
			};

			const checking = state.phase === 'idle' || state.phase === 'checking';
			const children = [];
			children.push(h('style', { key: 'style' }, VERSION_STYLE_TEXT));
			children.push(
				h(
					'div',
					{ key: 'head', style: VERSION_CSS.head },
					h('h4', { style: VERSION_CSS.title }, '版本'),
					h('span', { key: 'spacer', style: VERSION_CSS.spacer }),
					h(
						'button',
						{
							key: 'recheck',
							type: 'button',
							className: 'seeact-version-btn',
							style: VERSION_CSS.button,
							disabled: checking || busy,
							title: '重新检查更新',
							onClick: () => {
								void runCheck();
							},
						},
						h(RefreshIcon, { key: 'icon' }),
						busy ? '正在更新…' : '重新检查',
					),
				),
			);
			children.push(
				h(
					'div',
					{ key: 'panel', style: VERSION_CSS.panel },
					h(
						'div',
						{ style: VERSION_CSS.summary, role: 'status', 'aria-live': 'polite' },
						h('span', { key: 'glyph', style: { ...VERSION_CSS.glyph, ...(TONE_STYLE[view.tone] || TONE_STYLE.idle) } }, view.glyph),
						h(
							'div',
							{ key: 'text', style: VERSION_CSS.text },
							h('span', { style: VERSION_CSS.summaryTitle }, view.title),
							h('span', { style: VERSION_CSS.summarySub }, view.sub),
						),
						h(
							'div',
							{ key: 'actions', style: VERSION_CSS.actions },
							view.canUpdate
								? h(
										'button',
										{
											key: 'update',
											type: 'button',
											className: 'seeact-version-primary',
											style: VERSION_CSS.primary,
											disabled: busy,
											onClick: () => {
												void runUpdate();
											},
										},
										`更新到 v${payload.latest}`,
									)
								: null,
							view.canRetry
								? h(
										'button',
										{
											key: 'retry',
											type: 'button',
											className: 'seeact-version-btn',
											style: VERSION_CSS.button,
											disabled: busy,
											onClick: () => {
												void runCheck();
											},
										},
										'重试',
									)
								: null,
						),
					),
					notice === null
						? null
						: h('div', { key: 'notice', style: notice.kind === 'error' ? VERSION_CSS.noticeError : VERSION_CSS.noticeOk }, notice.text),
					payload !== null && typeof payload.repo === 'string' && payload.ok === true
						? h('div', { key: 'repo', style: VERSION_CSS.repo }, `安装源：${payload.repo}`)
						: null,
				),
			);

			return h('section', { className: 'seeact-version-card', style: VERSION_CSS.section, 'data-dsh-plugin-version': PKG }, ...children);
		};

		// ------------------------------------------------------------------
		// 输入框上方的审批卡：「见行」要动你的屏幕，等你点头（0.36.0，conversation.input.dock）
		// ------------------------------------------------------------------
		// 为什么要有它：引擎（或插件自己）判「这一步不可逆」时就停下来等人，但 0.35.x 里这口气只落在对话里 ——
		// 模型问一句、人答一句，工具调用早就结束了，**人点的头传不回引擎**。这张卡把那一棒接上：
		//   · 宿主半侧挂着 `/dsh-stiger-SeeAct/approval`（src/approval-desk.mjs），待批的调用在那儿排队等决定；
		//   · 这里每 1.5 s 问一次有没有待批的；人点「允许 / 拒绝」POST 回去，那个工具调用才继续（或就此收手）。
		// 没有待批时**整块不渲染** —— 不给每次对话留一条常驻噪音。
		const APPROVAL_API = '/dsh-stiger-SeeAct/approval';
		const APPROVAL_CELL_ID = `${PKG}-approval-card`;
		const APPROVAL_SLOT = 'conversation.input.dock';
		const APPROVAL_ORDER = 30;
		/** 轮询间隔：卡片要早于人点（宿主那侧只等 40 s），也比胶囊勤。 */
		const APPROVAL_POLL_MS = 1500;
		/** 最多同时显示几张（正常人机上只有一张；多张时先来先显示）。 */
		const APPROVAL_MAX_ITEMS = 3;
		/** 「审阅 PPT」按钮的探针间隔：只为「组件被关掉后又打开」能自己亮回来，和版本卡同一节奏。 */
		const REVIEW_PROBE_MS = 15000;

		/**
		 * 待批队列 → 渲染用的形态（纯函数：自检直接喂 payload，不必渲染 React）。
		 *
		 * @param {object} payload 宿主 GET 回来的 `{ ok, pending[], waitMs }`
		 * @returns {{ok: boolean, items: Array, waitSec: number}}
		 */
		const approvalView = (payload) => {
			const source = payload !== null && typeof payload === 'object' ? payload : {};
			const waitMs = typeof source.waitMs === 'number' && source.waitMs > 0 ? source.waitMs : 40000;
			const raw = Array.isArray(source.pending) ? source.pending : [];
			const items = raw
				.slice(0, APPROVAL_MAX_ITEMS)
				.map((item) => {
					const entry = item !== null && typeof item === 'object' ? item : {};
					const lines = Array.isArray(entry.lines)
						? entry.lines.filter((line) => typeof line === 'string' && line.trim().length > 0).slice(0, 4)
						: [];
					return {
						id: typeof entry.id === 'string' ? entry.id : '',
						title: clip(entry.title, 60) || 'AI见行要动你的屏幕',
						lines,
						irreversible: entry.irreversible === true,
						waitSec: Math.round(waitMs / 1000),
					};
				})
				.filter((item) => item.id.length > 0);
			return { ok: source.ok === true, items, waitSec: Math.round(waitMs / 1000) };
		};

		/** GET 待批队列；失败把 reason 交回去（卡片不渲染，宿主那边会退回「在对话里问」）。 */
		const requestApprovals = (fetchImpl) => {
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, problem: 'offline', message: '这个环境没有 fetch' });
			let pending;
			try {
				pending = doFetch(`${APPROVAL_API}`, { cache: 'no-store', headers: { accept: 'application/json' } });
			} catch (error) {
				return Promise.resolve({ ok: false, problem: 'offline', message: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					if (status === 403) return { ok: false, problem: 'forbidden', message: PROBLEM_TEXT.forbidden };
					if (status === 404) return { ok: false, problem: 'route-missing', message: '宿主没有挂上审批路由' };
					if (!response || response.ok === false) return { ok: false, problem: 'offline', message: `HTTP ${status}` };
					return Promise.resolve(response.json()).then(
						(body) => (body && body.ok === true ? { ...body } : { ok: false, problem: 'unknown', message: clip(body?.message) }),
						() => ({ ok: false, problem: 'offline', message: '宿主回的不是 JSON' }),
					);
				},
				(error) => ({ ok: false, problem: 'offline', message: String(error?.message ?? error) }),
			);
		};

		/** POST 人的决定（allow / deny）；宿主把新的待批队列一起回过来，省一次轮询。 */
		const requestDecision = (id, decision, fetchImpl) => {
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, problem: 'offline', message: '这个环境没有 fetch' });
			let pending;
			try {
				pending = doFetch(`${APPROVAL_API}`, {
					method: 'POST',
					headers: { accept: 'application/json', 'content-type': 'application/json' },
					body: JSON.stringify({ id, decision }),
				});
			} catch (error) {
				return Promise.resolve({ ok: false, problem: 'offline', message: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					if (status === 403) return { ok: false, problem: 'forbidden', message: PROBLEM_TEXT.forbidden };
					if (status === 404) return { ok: false, problem: 'not-found', message: '这张卡不在了（已过期或已经点过）' };
					if (!response || response.ok === false) return { ok: false, problem: 'offline', message: `HTTP ${status}` };
					return Promise.resolve(response.json()).then(
						(body) => (body && body.ok === true ? { ...body } : { ok: false, problem: 'unknown', message: clip(body?.message) }),
						() => ({ ok: false, problem: 'offline', message: '宿主回的不是 JSON' }),
					);
				},
				(error) => ({ ok: false, problem: 'offline', message: String(error?.message ?? error) }),
			);
		};

		const APPROVAL_CSS = {
			card: {
				width: '100%',
				boxSizing: 'border-box',
				display: 'flex',
				flexDirection: 'column',
				gap: '8px',
				padding: '10px 12px',
				border: `1px solid ${LINE}`,
				borderLeft: `3px solid ${WARN}`,
				borderRadius: '10px',
				background: SURFACE,
				color: LABEL,
				fontSize: '13px',
				lineHeight: '1.5',
			},
			head: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: MUTED },
			dot: { width: '6px', height: '6px', borderRadius: '50%', background: WARN, flex: '0 0 auto' },
			item: { display: 'flex', flexDirection: 'column', gap: '4px' },
			titleRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
			title: { fontSize: '13px', fontWeight: '600', color: LABEL },
			badge: {
				padding: '0 6px',
				borderRadius: '999px',
				border: `1px solid ${LINE_STRONG}`,
				color: WARN,
				fontSize: '11px',
				lineHeight: '18px',
			},
			line: { fontSize: '12px', color: MUTED, wordBreak: 'break-word' },
			row: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '2px' },
			hint: { fontSize: '12px', color: MUTED, marginRight: 'auto' },
			allow: {
				height: '28px',
				padding: '0 14px',
				borderRadius: '8px',
				border: 'none',
				background: BRAND,
				color: ON_BRAND,
				fontSize: '13px',
				cursor: 'pointer',
			},
			deny: {
				height: '28px',
				padding: '0 14px',
				borderRadius: '8px',
				border: `1px solid ${LINE_STRONG}`,
				background: 'transparent',
				color: ERR,
				fontSize: '13px',
				cursor: 'pointer',
			},
		};

		/** 审批卡本体：只渲染宿主说有的那些（人点完立刻按宿主的回执重画）。 */
		const ApprovalCard = () => {
			const initial = { phase: 'loading', items: [], busyId: null };
			const [view, setView] = useState(initial);
			const busyRef = useRef(false);
			const aliveRef = useRef(true);

			const applyPayload = (payload) => {
				const next = approvalView(payload);
				// 宿主连不上 / 路由没了 / 不是本机：把卡撤掉。留一张点不动的卡比没有卡更糟（人以为还能批）。
				setView({ phase: 'ready', items: next.ok ? next.items : [], busyId: null });
			};

			const load = () => {
				requestApprovals().then((payload) => {
					if (!aliveRef.current || busyRef.current) return;
					applyPayload(payload);
				});
			};

			useEffect(() => {
				aliveRef.current = true;
				load();
				if (typeof window === 'undefined') {
					return () => {
						aliveRef.current = false;
					};
				}
				const tick = () => {
					// 页面在后台时不轮询：没人在看屏幕，宿主那边就不该挂人（它会立刻回 no-client）。
					const hidden =
						typeof document !== 'undefined' && document !== null && document.visibilityState === 'hidden';
					if (hidden || busyRef.current) return;
					load();
				};
				const timer = typeof window.setInterval === 'function' ? window.setInterval(tick, APPROVAL_POLL_MS) : null;
				const onWake = () => tick();
				if (typeof window.addEventListener === 'function') {
					window.addEventListener('focus', onWake);
					window.addEventListener('visibilitychange', onWake);
				}
				return () => {
					aliveRef.current = false;
					if (timer !== null && typeof window.clearInterval === 'function') window.clearInterval(timer);
					if (typeof window.removeEventListener === 'function') {
						window.removeEventListener('focus', onWake);
						window.removeEventListener('visibilitychange', onWake);
					}
				};
			}, []);

			const decide = (id, decision) => {
				if (busyRef.current) return;
				busyRef.current = true;
				setView((previous) => ({ ...previous, busyId: id }));
				requestDecision(id, decision).then((payload) => {
					busyRef.current = false;
					if (!aliveRef.current) return;
					if (payload && payload.ok === true) {
						// 宿主把新队列一起回了：直接照它画，别再等下一拍（waitMs 缺省时 approvalView 用 40 s）。
						applyPayload({ ok: true, pending: Array.isArray(payload.pending) ? payload.pending : [], waitMs: payload.waitMs });
						return;
					}
					// 卡不在了 / 连不上：刷新一次，让界面跟宿主对齐（别把人卡在一张点不动的卡上）。
					load();
				});
			};

			return renderApprovalCard(view, decide);
		};

		/**
		 * 卡片长什么样（纯函数：`view` + 一个「人点了什么」的回调 → 元素树；没有待批就回 null）。
		 * 拆出来是为了自检能直接断言渲染，不必造 React 状态；也让「空队列不渲染」这条一眼可验。
		 */
		const renderApprovalCard = (view, decide) => {
			if (view === null || typeof view !== 'object' || !Array.isArray(view.items) || view.items.length === 0) return null;
			return h(
				'div',
				{
					className: `${PKG}-approval-card`,
					role: 'group',
					'aria-label': 'AI见行：等你确认的动作',
					style: APPROVAL_CSS.card,
				},
				h(
					'div',
					{ style: APPROVAL_CSS.head },
					h('span', { style: APPROVAL_CSS.dot }),
					h('span', null, 'AI见行要动你的屏幕，等你点头'),
				),
				...view.items.map((item) =>
					h(
						'div',
						{ key: item.id, style: APPROVAL_CSS.item },
						h(
							'div',
							{ style: APPROVAL_CSS.titleRow },
							h('span', { style: APPROVAL_CSS.title }, item.title),
							item.irreversible ? h('span', { style: APPROVAL_CSS.badge }, '不可逆') : null,
						),
						item.lines.length === 0 ? null : h('div', { style: APPROVAL_CSS.line }, item.lines.join(' · ')),
						h(
							'div',
							{ style: APPROVAL_CSS.row },
							h('span', { style: APPROVAL_CSS.hint }, `${item.waitSec} 秒不点＝不做`),
							h(
								'button',
								{
									type: 'button',
									style: APPROVAL_CSS.deny,
									disabled: view.busyId !== null,
									title: '这一步不执行，也不许模型换个姿势重试',
									onClick: () => decide(item.id, 'deny'),
								},
								'拒绝',
							),
							h(
								'button',
								{
									type: 'button',
									style: APPROVAL_CSS.allow,
									disabled: view.busyId !== null,
									title: '执行这一步（不再多问）',
									onClick: () => decide(item.id, 'allow'),
								},
								'允许',
							),
						),
					),
				),
			);
		};


		// ------------------------------------------------------------------
		// 输入框下方的「审阅 PPT」按钮（2.13.0，conversation.composer.dock）
		// ------------------------------------------------------------------
		// 要解决的事：人拿到一版 PPT，最自然的说法是「第 3 页那句太长」——但对着对话说，
		// 模型得靠猜是哪句、哪一页。这里给一个看得见的页面：点句子、写「改成什么」、提交，
		// 清单直接落成 `_review\feedback.json`，模型读文件改，不用人复述。
		//
		// 页面由本包宿主在同源 webServer 上直接服务（src\review\routes.mjs）：
		//   GET  /dsh-stiger-SeeAct/review/decks          有哪些 deck 能审
		//   GET  /dsh-stiger-SeeAct/review/page?deck=<id> 审阅页（HTML，宿主注入桥）
		// 同源 ⇒ 不加 CORS、不另起端口、认证跟宿主一致；弹窗里的 iframe 也同源。
		//
		// 提交后**真的交给当前会话**：composer.dock 会把当前 sessionId 传进来，弹窗收到页面的
		// `seeact-review-submitted` 后带着它再打 `/wake`；宿主用 `sessionController.prompt`
		// 把意见送进会话（排队）。拿不到 sessionId / 宿主没有会话服务时照实说没交出去。
		const REVIEW_API = '/dsh-stiger-SeeAct/review';
		const REVIEW_CELL_ID = `${PKG}-review-button`;
		const REVIEW_SLOT = 'conversation.composer.dock';
		const REVIEW_ORDER = -1000;

		/** 宿主 /decks → 渲染用清单（纯函数：自测直接喂 payload，不必渲染 React）。 */
		const reviewDecks = (payload) => {
			const source = payload !== null && typeof payload === 'object' ? payload : {};
			const raw = Array.isArray(source.decks) ? source.decks : [];
			const decks = raw
				.map((item) => {
					const entry = item !== null && typeof item === 'object' ? item : {};
					return {
						id: typeof entry.id === 'string' ? entry.id : '',
						title: clip(entry.title, 48) || '未命名',
						pages: typeof entry.pages === 'number' && Number.isFinite(entry.pages) ? Math.max(0, Math.round(entry.pages)) : 0,
						at: typeof entry.at === 'string' ? entry.at : '',
					};
				})
				.filter((deck) => deck.id.length > 0);
			return { ok: source.ok === true, decks };
		};

		/** 清单上一行小字：`3 页 · 12-09 11:53`（最近打开时间，没打开过用登记时间；读不出就只写页数）。 */
		const reviewMeta = (deck) => {
			if (deck === null || typeof deck !== 'object') return '';
			const parts = [];
			if (deck.pages > 0) parts.push(`${deck.pages} 页`);
			const at = typeof deck.at === 'string' ? deck.at.replace('T', ' ').trim() : '';
			if (at.length >= 16) parts.push(at.slice(5, 16));
			else if (at.length > 0) parts.push(at);
			return parts.join(' · ');
		};

		/** GET 清单；失败把 reason 交回去（弹窗里说清，不静默空着）。 */
		const requestDecks = (fetchImpl) => {
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, problem: 'offline', message: '这个环境没有 fetch' });
			let pending;
			try {
				pending = doFetch(`${REVIEW_API}/decks`, { cache: 'no-store', headers: { accept: 'application/json' } });
			} catch (error) {
				return Promise.resolve({ ok: false, problem: 'offline', message: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					if (status === 403) return { ok: false, problem: 'forbidden', message: '只允许本机访问' };
					if (status === 404) return { ok: false, problem: 'route-missing', message: '宿主没有挂上审阅路由（插件要重启一次）' };
					if (!response || response.ok === false) return { ok: false, problem: 'offline', message: `HTTP ${status}` };
					return Promise.resolve(response.json()).then(
						(body) => {
							const parsed = reviewDecks(body);
							return parsed.ok ? parsed : { ok: false, problem: 'unknown', message: '宿主回的清单对不上' };
						},
						() => ({ ok: false, problem: 'offline', message: '宿主回的不是 JSON' }),
					);
				},
				(error) => ({ ok: false, problem: 'offline', message: String(error?.message ?? error) }),
			);
		};

		/**
		 * 页面里引用了、但「选择文件…」带不过来的同目录资源（相对路径的 src / href）。
		 *
		 * 一次只能收一个文件，`<link href="./x.css">`、`<img src="logo.svg">` 这类
		 * 相对引用会 404 —— 页面打开是白板 / 缺图。这里只负责数出来，好让人知道
		 * 不是「没打开」，而是「少了几个文件」。
		 */
		const REVIEW_REL_REF = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
		const reviewMissingAssets = (html) => {
			if (typeof html !== 'string' || html === '') return [];
			const found = [];
			REVIEW_REL_REF.lastIndex = 0;
			let match = REVIEW_REL_REF.exec(html);
			while (match !== null) {
				const url = String(match[1]).trim();
				// 绝对地址、锚点、协议自带的（http: / data: / blob: / mailto:…）都不缺。
				if (url !== '' && !/^(?:#|\/\/|\/|[a-z][a-z0-9+.-]*:)/i.test(url) && found.indexOf(url) < 0) found.push(url);
				match = REVIEW_REL_REF.exec(html);
			}
			return found;
		};

		/**
		 * POST /upload：「选择文件…」把一份本地 HTML 审阅页交给宿主 —— 宿主把它存到
		 * `%LOCALAPPDATA%\AiSeeAct\review-uploads\<id>\index.html`、注入桥、登记成 deck，
		 * 回一个 deckId。这样外部生成/同事发来的审阅页也能在弹窗里打开并提交。
		 */
		const uploadReviewPage = (file, fetchImpl) => {
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, message: '这个环境没有 fetch' });
			if (file === null || typeof file !== 'object' || typeof file.text !== 'function') {
				return Promise.resolve({ ok: false, message: '没读到文件' });
			}
			const name = typeof file.name === 'string' ? file.name : '';
			return Promise.resolve(file.text()).then((html) => {
				let pending;
				try {
					pending = doFetch(`${REVIEW_API}/upload`, {
						method: 'POST',
						headers: { 'content-type': 'application/json', accept: 'application/json' },
						body: JSON.stringify({ name, html }),
					});
				} catch (error) {
					return { ok: false, message: String(error?.message ?? error) };
				}
				return Promise.resolve(pending).then(
					(response) => {
						const status = typeof response?.status === 'number' ? response.status : 0;
						return Promise.resolve(response.json()).then(
							(body) => {
								const payload = body !== null && typeof body === 'object' ? body : {};
								if (payload.ok === true && typeof payload.deckId === 'string' && payload.deckId !== '') {
									return {
										ok: true,
										deckId: payload.deckId,
										title: typeof payload.title === 'string' ? payload.title : name,
										feedback: typeof payload.feedback === 'string' ? payload.feedback : '',
										reviewable: payload.reviewable !== false,
										assets: reviewMissingAssets(html),
									};
								}
								return { ok: false, message: typeof payload.error === 'string' ? payload.error : `HTTP ${status}` };
							},
							() => ({ ok: false, message: `宿主回的不是 JSON（HTTP ${status}）` }),
						);
					},
					(error) => ({ ok: false, message: String(error?.message ?? error) }),
				);
			}, (error) => ({ ok: false, message: String(error?.message ?? error) }));
		};

		/** 提交后的意见交给当前会话：带 sessionId 打 /wake，宿主用 sessionController 送进会话。 */
		const requestReviewWake = (target, fetchImpl) => {
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, state: 'undelivered', error: '这个环境没有 fetch' });
			const source = target !== null && typeof target === 'object' ? target : {};
			const deck = typeof source.deck === 'string' ? source.deck : '';
			const sessionId = typeof source.sessionId === 'string' ? source.sessionId.trim() : '';
			const count =
				typeof source.count === 'number' && Number.isFinite(source.count) && source.count > 0 ? Math.round(source.count) : 0;
			if (deck === '') return Promise.resolve({ ok: false, state: 'undelivered', error: '没有选中的审阅面' });
			if (sessionId === '') return Promise.resolve({ ok: false, state: 'undelivered', error: '没拿到当前会话 id' });
			let pending;
			try {
				pending = doFetch(`${REVIEW_API}/wake`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', accept: 'application/json' },
					body: JSON.stringify({ deck, unit: 'deck', sessionId, count }),
				});
			} catch (error) {
				return Promise.resolve({ ok: false, state: 'undelivered', error: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					return Promise.resolve(response.json()).then(
						(body) => {
							const payload = body !== null && typeof body === 'object' ? body : {};
							const state = typeof payload.state === 'string' ? payload.state : '';
							if (payload.ok === true && (state === 'queued' || state === 'in-turn')) {
								return {
									ok: true,
									state,
									delivered: payload.delivered !== false,
									count: typeof payload.count === 'number' ? payload.count : count,
									note: typeof payload.note === 'string' ? payload.note : '',
								};
							}
							if (payload.ok === true && state === 'file-only') {
								return {
									ok: false,
									state,
									error:
										typeof payload.note === 'string' && payload.note !== ''
											? payload.note
											: '宿主只落了盘，没有交给会话',
								};
							}
							return {
								ok: false,
								state: state === '' ? 'undelivered' : state,
								error:
									typeof payload.error === 'string' && payload.error !== '' ? payload.error : `HTTP ${status}`,
							};
						},
						() => ({ ok: false, state: 'undelivered', error: `宿主回的不是 JSON（HTTP ${status}）` }),
					);
				},
				(error) => ({ ok: false, state: 'undelivered', error: String(error?.message ?? error) }),
			);
		};

		const REVIEW_CSS = {
			notice: {
				padding: '8px 16px',
				borderBottom: `1px solid ${LINE}`,
				color: MUTED,
				fontSize: '12px',
				lineHeight: '1.5',
			},
			button: {
				height: '26px',
				padding: '0 10px',
				margin: '2px 0',
				marginRight: 'auto',
				borderRadius: '13px',
				border: `1px solid ${LINE_STRONG}`,
				background: 'transparent',
				color: MUTED,
				fontSize: '12px',
				lineHeight: '1',
				cursor: 'pointer',
				whiteSpace: 'nowrap',
			},
			overlay: {
				position: 'fixed',
				left: 0,
				right: 0,
				bottom: 0,
				zIndex: 2147483000,
				background: 'var(--dsw-alias-bg-mask, rgba(15, 18, 25, 0.45))',
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'center',
				padding: '24px',
			},
			dialog: {
				position: 'fixed',
				display: 'flex',
				flexDirection: 'column',
				background: SURFACE_2,
				color: LABEL,
				border: `1px solid ${LINE_STRONG}`,
				borderRadius: '12px',
				boxShadow: '0 24px 64px rgba(0, 0, 0, 0.35)',
				overflow: 'hidden',
				boxSizing: 'border-box',
			},
			head: {
				display: 'flex',
				alignItems: 'center',
				flexWrap: 'wrap',
				gap: '12px',
				padding: '12px 16px',
				borderBottom: `1px solid ${LINE}`,
				flex: '0 0 auto',
			},
			title: { fontSize: '14px', fontWeight: 600, lineHeight: '1.4' },
			subtitle: { fontSize: '12px', color: MUTED, lineHeight: '1.5' },
			grow: { flex: '1 1 auto', minWidth: '0' },
			toolbar: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', flex: '0 0 auto' },
			select: {
				height: '28px',
				maxWidth: '260px',
				padding: '0 8px',
				borderRadius: '8px',
				border: `1px solid ${LINE_STRONG}`,
				background: SURFACE,
				color: LABEL,
				fontSize: '13px',
				cursor: 'default',
			},
			ghost: {
				height: '28px',
				padding: '0 12px',
				borderRadius: '8px',
				border: `1px solid ${LINE_STRONG}`,
				background: 'transparent',
				color: LABEL,
				fontSize: '13px',
				cursor: 'pointer',
			},
			frame: { flex: '1 1 auto', width: '100%', border: 'none', background: 'transparent' },
			state: {
				flex: '1 1 auto',
				display: 'flex',
				flexDirection: 'column',
				alignItems: 'center',
				justifyContent: 'center',
				gap: '8px',
				padding: '40px 24px',
				textAlign: 'center',
			},
			stateTitle: { fontSize: '14px', fontWeight: 600 },
			stateBody: { fontSize: '12px', color: MUTED, lineHeight: '1.6', maxWidth: '460px' },
			foot: {
				display: 'flex',
				alignItems: 'center',
				gap: '8px',
				padding: '8px 16px',
				borderTop: `1px solid ${LINE}`,
				fontSize: '12px',
				color: MUTED,
				flex: '0 0 auto',
			},
			bad: { color: ERR },
		};

		/** 审阅弹窗外边框的缩放手柄：四条边 + 四个角，拖哪儿改哪儿；最小 600×400。 */
		const REVIEW_MIN_W = 600;
		const REVIEW_MIN_H = 400;
		const REVIEW_RESIZERS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
		/** 上一次拖好的大小 / 位置：同一会话里关掉再开还按这个来。 */
		let REVIEW_LAST_BOX = null;
		/** 方向键一次移动多少像素。 */
		const REVIEW_MOVE_STEP = 15;
		/** 鼠标移动超过这么多像素才算拖动，单击 / 双击标题栏不抖。 */
		const REVIEW_DRAG_MIN = 4;

		const REVIEW_STYLE_TEXT = `
			.seeact-review-grip { position: absolute; touch-action: none; z-index: 5; border-radius: 4px; }
			.seeact-review-grip[data-resize="n"], .seeact-review-grip[data-resize="s"] { left: 14px; right: 14px; height: 8px; cursor: ns-resize; }
			.seeact-review-grip[data-resize="n"] { top: 0; }
			.seeact-review-grip[data-resize="s"] { bottom: 0; }
			.seeact-review-grip[data-resize="e"], .seeact-review-grip[data-resize="w"] { top: 14px; bottom: 14px; width: 8px; cursor: ew-resize; }
			.seeact-review-grip[data-resize="e"] { right: 0; }
			.seeact-review-grip[data-resize="w"] { left: 0; }
			.seeact-review-grip[data-resize="nw"], .seeact-review-grip[data-resize="ne"],
			.seeact-review-grip[data-resize="sw"], .seeact-review-grip[data-resize="se"] { width: 14px; height: 14px; }
			.seeact-review-grip[data-resize="nw"] { top: 0; left: 0; cursor: nwse-resize; }
			.seeact-review-grip[data-resize="ne"] { top: 0; right: 0; cursor: nesw-resize; }
			.seeact-review-grip[data-resize="sw"] { bottom: 0; left: 0; cursor: nesw-resize; }
			.seeact-review-grip[data-resize="se"] { bottom: 0; right: 0; cursor: nwse-resize; }
			.seeact-review-grip:hover { background: color-mix(in srgb, ${BRAND} 28%, transparent); }
			.seeact-review-grip[data-resize="se"]::after {
				content: ''; position: absolute; right: 3px; bottom: 3px; width: 7px; height: 7px;
				border-right: 2px solid ${MUTED}; border-bottom: 2px solid ${MUTED};
				border-radius: 0 0 3px 0; opacity: .5; pointer-events: none;
			}
			.seeact-review-move:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, ${BRAND} 28%, transparent); }
		`;

		/**
		 * 宿主窗口最上面那条是不是系统的？DSH 桌面端在 Windows 上把 40px 的标题栏
		 * 交给系统窗口按钮（min / max / close）和左上角的菜单，macOS 是红绿灯那一条。
		 * 那条区域永远画在网页之上；弹窗的「全屏 / 关闭」如果顶到那里，就会被系统按钮
		 * 盖住、点不到。所以弹窗的可用区域要减掉这条，和 DSH 自己的浮层用同一个口径。
		 */
		const reviewTitlebarInset = () => {
			if (typeof document === 'undefined' || document === null || !document.documentElement) return 0;
			const root = document.documentElement;
			if (root.hasAttribute('data-fullscreen')) return 0;
			const windowsTitlebar = root.hasAttribute('data-windows-titlebar');
			const darwin = root.getAttribute('data-platform') === 'darwin';
			if (!windowsTitlebar && !darwin) return 0;
			if (typeof getComputedStyle === 'function') {
				try {
					const clearance = Number.parseFloat(getComputedStyle(root).getPropertyValue('--dsh-frame-top-clearance'));
					if (Number.isFinite(clearance) && clearance > 0) return clearance;
				} catch {
					/* 拿不到 CSS 变量就走下面的常量兜底 */
				}
			}
			if (windowsTitlebar) {
				const caption = Number.parseFloat(root.style.getPropertyValue('--dsh-windows-titlebar-height'));
				if (Number.isFinite(caption) && caption > 0) return caption;
				return 40;
			}
			return 48;
		};

		/** 弹窗可用的矩形：w / h 是减掉系统标题栏后的内容区大小，top 是那条标题栏的高度。 */
		const reviewViewport = () => {
			const w = Math.max(320, (typeof window !== 'undefined' && window.innerWidth) || 1280);
			const height = Math.max(240, (typeof window !== 'undefined' && window.innerHeight) || 800);
			const top = Math.min(reviewTitlebarInset(), Math.max(0, height - 240));
			return { w, h: height - top, top };
		};

		/** 把弹窗矩形收进视口：最小 600×400（视口更小时按视口），不跑出窗口。 */
		const clampReviewBox = (box) => {
			const { w: vw, h: vh } = reviewViewport();
			const w = Math.min(vw, Math.max(Math.min(REVIEW_MIN_W, vw), Math.round(Number(box.w) || 0)));
			const h = Math.min(vh, Math.max(Math.min(REVIEW_MIN_H, vh), Math.round(Number(box.h) || 0)));
			const x = Math.max(0, Math.min(Math.round(Number(box.x) || 0), vw - w));
			const y = Math.max(0, Math.min(Math.round(Number(box.y) || 0), vh - h));
			return { x, y, w, h };
		};

		/** 移动后的矩形：拖动和方向键共用一道夹取，不让窗体的边跑出可用区。 */
		const moveReviewBox = (box, dx, dy) =>
			clampReviewBox({ ...box, x: (Number(box.x) || 0) + dx, y: (Number(box.y) || 0) + dy });

		/** 标题栏上的按钮 / 下拉 / 输入框：在这些东西上按下不启动窗口拖动。 */
		const reviewHeaderControl = (target) => {
			if (target === null || typeof target !== 'object') return false;
			const tag = target.tagName ? String(target.tagName).toLowerCase() : '';
			if (tag === 'button' || tag === 'select' || tag === 'input' || tag === 'option' || tag === 'textarea' || tag === 'a') return true;
			return typeof target.closest === 'function' && target.closest('button, select, input, option, textarea, a') !== null;
		};

		/** 开弹窗时的矩形：沿用上次拖好的大小；第一次是 min(1080, 94vw) × min(900, 86vh) 居中。 */
		const initialReviewBox = () => {
			if (REVIEW_LAST_BOX !== null) return clampReviewBox(REVIEW_LAST_BOX);
			const { w: vw, h: vh } = reviewViewport();
			const w = Math.min(1080, Math.round(vw * 0.94));
			const h = Math.min(900, Math.round(vh * 0.86));
			return clampReviewBox({ x: Math.round((vw - w) / 2), y: Math.round((vh - h) / 2), w, h });
		};

		/** 空态 / 加载 / 出错共用的一块：一行标题 + 一句「下一步怎么办」。 */
		const reviewState = (title, body, extra) =>
			h(
				'div',
				{ style: REVIEW_CSS.state },
				h('div', { style: REVIEW_CSS.stateTitle }, title),
				body === '' ? null : h('div', { style: REVIEW_CSS.stateBody }, body),
				extra === undefined ? null : extra,
			);

		/** 审阅页提交成功后发给父窗口的消息 type（页面 → 弹窗，只用来关窗）。 */
		const REVIEW_SUBMITTED = 'seeact-review-submitted';

		/**
		 * 这条 message 是不是「iframe 里的审阅页提交完了」。
		 * 来源是我们那个 iframe、同源、type 对、形状是对象 —— 别的页面/扩展插进来的消息一律不理。
		 * 浏览器派发的 MessageEvent 都带 origin；带 origin 就校同源（测试替身没带时不强求）。
		 */
		function isReviewSubmitted(event, frame) {
			if (event === null || typeof event !== 'object') return false;
			if (frame === null || typeof frame !== 'object') return false;
			if (event.source !== frame.contentWindow) return false;
			if (typeof event.origin === 'string' && window.location !== undefined) {
				const here = typeof window.location.origin === 'string' ? window.location.origin : '';
				if (here === '' || event.origin !== here) return false;
			}
			const data = event.data;
			if (data === null || typeof data !== 'object') return false;
			return data.type === REVIEW_SUBMITTED;
		}

		/** 弹窗本体：清单 + 选中的那个 deck 的审阅页（iframe，同源）。 */
		const ReviewDialog = ({ onClose, sessionId }) => {
			const [view, setView] = useState({ phase: 'loading', decks: [], activeId: '', message: '', frameKey: 0, notice: '', busy: false });
			const aliveRef = useRef(true);
			const closeRef = useRef(null);
			const fileRef = useRef(null);
			const frameRef = useRef(null);
			const sessionIdRef = useRef('');
			const activeIdRef = useRef('');
			const wakeRef = useRef({ token: 0, busy: false });
			const [box, setBox] = useState(initialReviewBox);
			const [full, setFull] = useState(false);
			const [moving, setMoving] = useState(false);
			const dragCleanupRef = useRef(null);

			function load() {
				setView((previous) => ({ ...previous, phase: 'loading', message: '' }));
				requestDecks().then((payload) => {
					if (!aliveRef.current) return;
					if (payload.ok !== true) {
						setView({ phase: 'error', decks: [], activeId: '', message: payload.message || '原因不明', frameKey: 0, notice: '', busy: false });
						return;
					}
					setView((previous) => {
						const decks = payload.decks;
						const keep = decks.some((deck) => deck.id === previous.activeId) ? previous.activeId : decks.length > 0 ? decks[0].id : '';
						return { ...previous, phase: 'ready', decks, activeId: keep, message: '' };
					});
				});
			}

			/** 重载：清单重读 + 页面重开（页面里的图/清单改了，人点一下就能看见）。 */
			function reload() {
				load();
				setView((previous) => ({ ...previous, frameKey: previous.frameKey + 1, notice: '' }));
			}

			/** 选择文件…：本地 HTML 审阅页交给宿主存一份并登记，然后直接打开它。 */
			function onPickFile(event) {
				const file = event.target && event.target.files ? event.target.files[0] : null;
				if (event.target) event.target.value = '';
				if (!file) return;
				setView((previous) => ({ ...previous, busy: true, notice: `正在收下「${file.name}」…` }));
				uploadReviewPage(file).then((result) => {
					if (!aliveRef.current) return;
					if (result.ok !== true) {
						setView((previous) => ({ ...previous, busy: false, notice: `这份文件打不开：${result.message}` }));
						return;
					}
					// 先把它塞进清单再选中：后端只回 deckId，标题/落点都按回执说。
					const missing = Array.isArray(result.assets) ? result.assets : [];
					const lack =
						missing.length === 0
							? ''
							: ` · 这页还要 ${missing.length} 个同目录文件（${missing.slice(0, 2).join('、')}${missing.length > 2 ? '…' : ''}），「选择文件…」一次只带一个，它们会缺`;
					setView((previous) => {
						const decks = previous.decks.some((deck) => deck.id === result.deckId)
							? previous.decks
							: previous.decks.concat([{ id: result.deckId, title: result.title, pages: 0, at: '' }]);
						return {
							...previous,
							phase: 'ready',
							decks,
							activeId: result.deckId,
							frameKey: previous.frameKey + 1,
							busy: false,
							notice:
								result.feedback === ''
									? `已打开「${result.title}」${lack}`
									: result.reviewable === false
										? `已打开「${result.title}」 · 这份只有页面本体，没有批注层（不能写意见）。要写意见：让模型对 deck 目录跑 make_review.py 生成「PPT 页选区」，再从清单里选它。${lack}`
										: `已打开「${result.title}」 · 意见落在 ${result.feedback}${lack}`,
						};
					});
				});
			}

			// 弹窗里的消息监听只挂一次，所以当前会话 / 当前审阅面都走 ref（避免读到旧闭包）。
			useEffect(() => {
				sessionIdRef.current = typeof sessionId === 'string' ? sessionId.trim() : '';
			}, [sessionId]);
			useEffect(() => {
				activeIdRef.current = view.activeId;
			}, [view.activeId]);
			// 换审阅面 / 重载页面后，上一次还在路上的投递作废。
			useEffect(() => {
				wakeRef.current.token += 1;
				wakeRef.current.busy = false;
			}, [view.frameKey, view.activeId]);

			useEffect(() => {
				aliveRef.current = true;
				load();
				if (closeRef.current !== null && typeof closeRef.current.focus === 'function') closeRef.current.focus();
				if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
					return () => {
						aliveRef.current = false;
					};
				}
				const onKey = (event) => {
					if (event.key !== 'Escape') return;
					event.stopPropagation();
					onClose();
				};
				window.addEventListener('keydown', onKey);
				// 页面把清单交上去了 → 带当前 sessionId 再打一次 /wake，真正交给当前会话；
				// 回执说送达了才关窗（否则把原因留在弹窗上，不假装已经收到）。
				const onMessage = (event) => {
					if (!isReviewSubmitted(event, frameRef.current)) return;
					const deck = activeIdRef.current;
					const sid = sessionIdRef.current;
					const rawCount = event.data && typeof event.data === 'object' ? Number(event.data.count) : 0;
					const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 0;
					if (deck === '') {
						setView((previous) => ({ ...previous, notice: '意见已保存，但没找到当前审阅面，没能自动交给模型。' }));
						return;
					}
					if (sid === '') {
						setView((previous) => ({
							...previous,
							notice: '意见已保存，但没拿到当前会话 id，没能自动交给模型。回到对话里说一声「按意见改」。',
						}));
						return;
					}
					const guard = wakeRef.current;
					if (guard.busy) return;
					guard.busy = true;
					const token = guard.token;
					setView((previous) => ({ ...previous, notice: '意见已保存，正在交给当前会话…' }));
					requestReviewWake({ deck, sessionId: sid, count }).then((payload) => {
						if (wakeRef.current.token !== token) return;
						wakeRef.current.busy = false;
						if (!aliveRef.current) return;
						if (payload.ok === true && payload.delivered !== false) {
							const total = typeof payload.count === 'number' && payload.count > 0 ? payload.count : count;
							setView((previous) => ({
								...previous,
								notice: `已交给当前会话${total > 0 ? `（${total} 条）` : ''}，模型会按意见处理。`,
							}));
							setTimeout(() => {
								if (aliveRef.current) onClose();
							}, 900);
							return;
						}
						const reason =
							typeof payload.error === 'string' && payload.error !== '' ? payload.error : '宿主没有给出原因';
						setView((previous) => ({
							...previous,
							notice: `意见已保存，但没能交给当前会话：${reason}。回到对话里说一声「按意见改」。`,
						}));
					});
				};
				window.addEventListener('message', onMessage);
				return () => {
					aliveRef.current = false;
					window.removeEventListener('keydown', onKey);
					window.removeEventListener('message', onMessage);
					if (dragCleanupRef.current !== null) {
						dragCleanupRef.current();
						dragCleanupRef.current = null;
					}
				};
			}, []);

			// 窗口一变大小，弹窗跟着收进视口（拖好的相对位置不动，只夹住大小和位置）。
			useEffect(() => {
				const onWindowResize = () => setBox((previous) => clampReviewBox(previous));
				window.addEventListener('resize', onWindowResize);
				return () => window.removeEventListener('resize', onWindowResize);
			}, []);

			/** 全屏 = 铺满宿主窗口（再点或双击标题栏退回上次拖好的大小 / 位置）。 */
			function toggleFull() {
				if (full) setBox((previous) => clampReviewBox(previous));
				setFull((previous) => !previous);
			}

			/** 拖边 / 拖角：对边保持不动；pointer capture + 临时让 iframe 不吃指针，拖过页面也不断。 */
			function startResize(edge, event) {
				if (full) return;
				if (event.pointerType === 'mouse' && event.button !== 0) return;
				event.preventDefault();
				event.stopPropagation();
				if (typeof window === 'undefined') return;
				const startX = event.clientX;
				const startY = event.clientY;
				const startBox = { ...box };
				const target = event.currentTarget;
				try {
					if (target && typeof target.setPointerCapture === 'function') target.setPointerCapture(event.pointerId);
				} catch {
					/* 捕捉不到就退回 window 监听 */
				}
				const body = typeof document !== 'undefined' ? document.body : null;
				const frame = frameRef.current;
				const previousSelect = body ? body.style.userSelect : '';
				const previousFramePointer = frame ? frame.style.pointerEvents : '';
				if (body) body.style.userSelect = 'none';
				if (frame) frame.style.pointerEvents = 'none';
				const onMove = (moveEvent) => {
					const { w: vw, h: vh } = reviewViewport();
					const minW = Math.min(REVIEW_MIN_W, vw);
					const minH = Math.min(REVIEW_MIN_H, vh);
					const dx = moveEvent.clientX - startX;
					const dy = moveEvent.clientY - startY;
					let { x, y, w, h } = startBox;
					if (edge.includes('e')) w = Math.max(minW, Math.min(w + dx, vw - x));
					if (edge.includes('s')) h = Math.max(minH, Math.min(h + dy, vh - y));
					if (edge.includes('w')) {
						const right = x + w;
						const nextW = Math.max(minW, Math.min(w - dx, right));
						x = right - nextW;
						w = nextW;
					}
					if (edge.includes('n')) {
						const bottom = y + h;
						const nextH = Math.max(minH, Math.min(h - dy, bottom));
						y = bottom - nextH;
						h = nextH;
					}
					const next = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
					REVIEW_LAST_BOX = next;
					setBox(next);
				};
				const finish = () => {
					window.removeEventListener('pointermove', onMove);
					window.removeEventListener('pointerup', finish);
					window.removeEventListener('pointercancel', finish);
					if (body) body.style.userSelect = previousSelect;
					if (frame) frame.style.pointerEvents = previousFramePointer;
					dragCleanupRef.current = null;
					try {
						if (target && typeof target.releasePointerCapture === 'function') target.releasePointerCapture(event.pointerId);
					} catch {
						/* 指针已经自己释放了 */
					}
				};
				dragCleanupRef.current = finish;
				window.addEventListener('pointermove', onMove);
				window.addEventListener('pointerup', finish);
				window.addEventListener('pointercancel', finish);
			}

			/** 拖标题栏移动窗体：避开控件，整窗夹在标题栏以下的可用区里；拖过 iframe 也不断。 */
			function startMove(event) {
				if (full) return;
				if (event.pointerType === 'mouse' && event.button !== 0) return;
				if (event.isPrimary === false) return;
				if (reviewHeaderControl(event.target)) return;
				if (typeof window === 'undefined') return;
				const startX = event.clientX;
				const startY = event.clientY;
				const startBox = { ...box };
				const target = event.currentTarget;
				try {
					if (target && typeof target.setPointerCapture === 'function') target.setPointerCapture(event.pointerId);
				} catch {
					/* 捕捉不到就退回 window 监听 */
				}
				const body = typeof document !== 'undefined' ? document.body : null;
				const frame = frameRef.current;
				const previousSelect = body ? body.style.userSelect : '';
				const previousCursor = body ? body.style.cursor : '';
				const previousFramePointer = frame ? frame.style.pointerEvents : '';
				if (body) body.style.userSelect = 'none';
				if (frame) frame.style.pointerEvents = 'none';
				let started = false;
				const onMove = (moveEvent) => {
					const dx = moveEvent.clientX - startX;
					const dy = moveEvent.clientY - startY;
					if (!started) {
						if (dx * dx + dy * dy < REVIEW_DRAG_MIN * REVIEW_DRAG_MIN) return;
						started = true;
						setMoving(true);
						if (body) body.style.cursor = 'grabbing';
					}
					const next = moveReviewBox(startBox, dx, dy);
					REVIEW_LAST_BOX = next;
					setBox(next);
				};
				const finish = () => {
					window.removeEventListener('pointermove', onMove);
					window.removeEventListener('pointerup', finish);
					window.removeEventListener('pointercancel', finish);
					if (body) {
						body.style.userSelect = previousSelect;
						body.style.cursor = previousCursor;
					}
					if (frame) frame.style.pointerEvents = previousFramePointer;
					setMoving(false);
					dragCleanupRef.current = null;
					try {
						if (target && typeof target.releasePointerCapture === 'function') target.releasePointerCapture(event.pointerId);
					} catch {
						/* 指针已经自己释放了 */
					}
				};
				dragCleanupRef.current = finish;
				window.addEventListener('pointermove', onMove);
				window.addEventListener('pointerup', finish);
				window.addEventListener('pointercancel', finish);
			}

			/** 标题聚焦后用方向键移动，一次 15px；仍收在可用区里。 */
			function moveTitleBy(dx, dy) {
				if (full) return;
				const next = moveReviewBox(box, dx, dy);
				if (next.x === box.x && next.y === box.y) return;
				REVIEW_LAST_BOX = next;
				setBox(next);
			}

			/** 标题上的方向键：避免页面跟着滚，只移动窗体。 */
			function onTitleKeyDown(event) {
				const key = event.key;
				if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown') return;
				event.preventDefault();
				moveTitleBy(
					key === 'ArrowLeft' ? -REVIEW_MOVE_STEP : key === 'ArrowRight' ? REVIEW_MOVE_STEP : 0,
					key === 'ArrowUp' ? -REVIEW_MOVE_STEP : key === 'ArrowDown' ? REVIEW_MOVE_STEP : 0,
				);
			}

			const decks = view.decks;
			const active = decks.find((deck) => deck.id === view.activeId) || null;

			let body;
			if (view.phase === 'loading') {
				body = reviewState('正在找登记过的 PPT…', '');
			} else if (view.phase === 'error') {
				body = reviewState(
					'取不到审阅清单',
					view.message,
					h(
						'button',
						{ type: 'button', style: REVIEW_CSS.ghost, onClick: load },
						'重试',
					),
				);
			} else if (active === null) {
				body = reviewState(
					'还没有做好的 PPT',
					'在对话里让模型做一版（/ppt），做完这里就会出现。',
					h(
						'button',
						{ type: 'button', style: REVIEW_CSS.ghost, onClick: load },
						'刷新',
					),
				);
			} else {
				body = h('iframe', {
					key: `${active.id}:${view.frameKey}`,
					ref: frameRef,
					title: `审阅 ${active.title}`,
					src: `${REVIEW_API}/page?deck=${encodeURIComponent(active.id)}&v=${view.frameKey}&host=composer`,
					// 审阅页自己的「全屏」按钮调 requestFullscreen()：iframe 不放行全屏权限会被权限策略拒掉。
					allowFullScreen: true,
					allow: 'fullscreen',
					style: REVIEW_CSS.frame,
				});
			}

			const { top: titlebarTop } = reviewViewport();
			const dialog = h(
				'div',
				{
					className: `${PKG}-review-dialog`,
					role: 'dialog',
					'aria-modal': 'true',
					'aria-label': '审阅 PPT',
					style: full
						? { ...REVIEW_CSS.dialog, left: 0, top: titlebarTop, right: 0, bottom: 0, border: 'none', borderRadius: '0', boxShadow: 'none' }
						: { ...REVIEW_CSS.dialog, left: box.x, top: titlebarTop + box.y, width: box.w, height: box.h },
				},
				h(
					'div',
					{
						style: full
							? REVIEW_CSS.head
							: {
									...REVIEW_CSS.head,
									cursor: moving ? 'grabbing' : 'grab',
									touchAction: 'none',
									userSelect: 'none',
									WebkitUserSelect: 'none',
								},
						onPointerDown: full ? undefined : startMove,
						// 双击标题栏（不是按钮 / 下拉框）也能全屏 ↔ 还原。
						onDoubleClick: (event) => {
							if (reviewHeaderControl(event.target)) return;
							toggleFull();
						},
					},
					h(
						'div',
						{ style: REVIEW_CSS.grow },
						h(
							'div',
							{
								className: 'seeact-review-move',
								style: REVIEW_CSS.title,
								role: full ? undefined : 'button',
								tabIndex: full ? -1 : 0,
								'aria-label': full ? undefined : '移动审阅窗口（拖动标题栏，或用方向键）',
								title: full ? undefined : '拖动标题栏移动窗口；聚焦后可用方向键',
								onKeyDown: full ? undefined : onTitleKeyDown,
							},
							'审阅 PPT',
						),
						h('div', { style: REVIEW_CSS.subtitle }, '点页面上的句子，写下要改成什么'),
					),
					h(
						'div',
						{ style: REVIEW_CSS.toolbar },
						decks.length > 1
							? h(
									'select',
									{
										style: REVIEW_CSS.select,
										value: view.activeId,
										'aria-label': '换一版 PPT',
										onChange: (event) => setView((previous) => ({ ...previous, activeId: event.target.value, frameKey: previous.frameKey + 1 })),
									},
									...decks.map((deck) =>
										h(
											'option',
											{ key: deck.id, value: deck.id },
											reviewMeta(deck) === '' ? deck.title : `${deck.title}（${reviewMeta(deck)}）`,
										),
									),
								)
							: null,
						h('input', {
							type: 'file',
							accept: '.html,.htm,text/html',
							ref: fileRef,
							style: { display: 'none' },
							onChange: onPickFile,
						}),
						h(
							'button',
							{
								type: 'button',
								style: REVIEW_CSS.ghost,
								title: '打开一份本机的 HTML 审阅页（宿主会存一份并注入桥）',
								disabled: view.busy === true,
								onClick: () => {
									if (fileRef.current !== null && typeof fileRef.current.click === 'function') fileRef.current.click();
								},
							},
							'选择文件…',
						),
						h(
							'button',
							{ type: 'button', style: REVIEW_CSS.ghost, title: '重读清单并重开页面', onClick: reload },
							'重载',
						),
						h(
							'button',
							{
								type: 'button',
								style: REVIEW_CSS.ghost,
								title: full ? '退出全屏，回到上次的大小' : '全屏（铺满这个窗口）',
								'aria-pressed': full,
								onClick: toggleFull,
							},
							full ? '退出全屏' : '全屏',
						),
						h(
							'button',
							{ type: 'button', style: REVIEW_CSS.ghost, ref: closeRef, title: '关闭（Esc）', onClick: onClose },
							'关闭',
						),
					),
				),
				view.notice === '' ? null : h('div', { style: REVIEW_CSS.notice }, view.notice),
				body,
				active === null
					? null
					: h(
							'div',
							{ style: REVIEW_CSS.foot },
							'提交后会直接交给当前会话；模型按这份清单改，改完再编译一版。',
						),
				h('style', { key: 'review-style' }, REVIEW_STYLE_TEXT),
				full
					? null
					: h(
							react.Fragment,
							null,
							...REVIEW_RESIZERS.map((edge) =>
								h('div', {
									key: `review-grip-${edge}`,
									className: 'seeact-review-grip',
									'data-resize': edge,
									'aria-hidden': true,
									onPointerDown: (event) => startResize(edge, event),
								}),
							),
						),
			);

			const overlay = h(
				'div',
				{
					// 系统标题栏那条留出来：不盖住窗口按钮，也点不到它（不会误关弹窗）。
					style: { ...REVIEW_CSS.overlay, top: titlebarTop },
					onClick: (event) => {
						if (event.target === event.currentTarget) onClose();
					},
				},
				dialog,
			);
			// 浮层必须 portal 到 body：输入框那一片有 overflow / transform，就地渲染会被裁掉。
			if (createPortal !== null && typeof document !== 'undefined' && document !== null && document.body) {
				return createPortal(overlay, document.body);
			}
			return overlay;
		};

		/**
		 * 这颗按钮要不要藏起来。
		 *
		 * 只有一种情形藏：宿主根本没挂审阅路由（`problem === 'route-missing'`）—— 那是
		 * 「审阅 PPT」组件被关掉了。别的错（离线 / 403 / 清单对不上）留着按钮，点开会有具体说法，
		 * 免得让人以为功能被删了。
		 */
		const reviewButtonHidden = (payload) =>
			payload !== null && typeof payload === 'object' && payload.ok !== true && payload.problem === 'route-missing';

		/** 输入框下方那颗按钮：不占地方、没有 deck 也能点（点开是空态，告诉人下一步）。 */
		const ReviewButton = (props) => {
			const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';
			const [open, setOpen] = useState(false);
			const [mounted, setMounted] = useState(true);
			useEffect(() => {
				let live = true;
				// 组件被关掉 → 宿主不挂路由 → 藏；用户又把组件打开时，不该还要人去刷新页面才找回来。
				// 所以这个探针不是一次性的：15 s 一次（和版本卡同一节奏），路由回来了按钮自己亮。
				const probe = () => requestDecks().then((payload) => {
					if (live) setMounted(!reviewButtonHidden(payload));
				});
				probe();
				const timer = typeof window.setInterval === 'function'
					? window.setInterval(probe, REVIEW_PROBE_MS)
					: null;
				return () => {
					live = false;
					if (timer !== null && typeof window.clearInterval === 'function') window.clearInterval(timer);
				};
			}, []);
			if (!mounted) return null;
			return h(
				react.Fragment,
				null,
				h(
					'button',
					{
						type: 'button',
						className: `${PKG}-review-button`,
						style: REVIEW_CSS.button,
						title: '看一版做好的 PPT，点着一句话提意见',
						onClick: () => setOpen(true),
					},
					'审阅 PPT',
				),
				open ? h(ReviewDialog, { onClose: () => setOpen(false), sessionId }) : null,
			);
		};

		// ------------------------------------------------------------------
		// 小窗输入框 ↔ DSH 输入框：共享草稿客户端半侧
		// ------------------------------------------------------------------
		// 协议全在 src/dsh-mini/input-sync.mjs（宿主半侧）；这里只当“最后一公里”：
		// 长轮询拿小窗的文本/附件/发送请求，落到 DSH 当前会话的 SessionInput 上；
		// 再把 DSH 的草稿、附件、阶段推回宿主。宿主不把 sessionId 给小窗页面，
		// 所以客户端必须先 poll 到 sessionId，再按这个会话绑定；绑不上时绝不 push。
		const INPUT_SYNC_API = '/dsh-stiger-SeeAct/input-sync/client';
		const INPUT_SYNC_DEPS = ['sessions', 'conversation'];
		const INPUT_SYNC_POLL_MS = 2000;
		const INPUT_SYNC_ROUTE_RETRY_MS = 5000;
		const INPUT_SYNC_NETWORK_RETRY_MS = 1500;
		const INPUT_SYNC_PUSH_DEBOUNCE_MS = 35;
		const INPUT_SYNC_ACK_FALLBACK_MS = 350;
		const INPUT_SYNC_SUBMIT_WAIT_MS = 3000;
		const INPUT_SYNC_SUBMIT_POLL_MS = 60;
		const INPUT_SYNC_UPLOAD_WAIT_MS = 30000;
		const INPUT_SYNC_ATTACH_WAIT_MS = 15000;
		const INPUT_SYNC_UPLOAD_POLL_MS = 80;
		const INPUT_SYNC_REMOVE_WAIT_MS = 15000;
		const INPUT_SYNC_REMOVE_POLL_MS = 120;
		const INPUT_SYNC_REMOVE_RETRY_MS = 1500;
		const INPUT_SYNC_BIND_RETRY_MS = 350;
		const INPUT_SYNC_PUSH_RETRY_MS = 1500;

		const inputSyncSleep = (ms, signal) => new Promise((resolve) => {
			if (signal && signal.aborted) {
				resolve();
				return;
			}
			let timer = null;
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				if (timer !== null) clearTimeout(timer);
				if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', finish);
				resolve();
			};
			timer = setTimeout(finish, ms > 0 ? ms : 0);
			if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', finish, { once: true });
		});

		const inputSyncClientId = () => {
			try {
				if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return `seeact-mini-${crypto.randomUUID()}`;
			} catch {
				/* 没有 crypto 就退回时间 + 随机数 */
			}
			return `seeact-mini-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		};

		const inputSyncBytes = (data) => {
			const text = typeof data === 'string' ? data : '';
			if (typeof atob === 'function') {
				const binary = atob(text);
				const bytes = new Uint8Array(binary.length);
				for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
				return bytes;
			}
			if (typeof Buffer === 'function') return Uint8Array.from(Buffer.from(text, 'base64'));
			throw new Error('这个界面没法解码附件。');
		};

		/** 把宿主转来的 base64 还原成浏览器 File。测试可注入 FileCtor。 */
		const inputSyncFile = (item, FileCtor) => {
			const source = item && typeof item === 'object' ? item : {};
			let bytes;
			try {
				bytes = inputSyncBytes(source.data);
			} catch {
				throw new Error('附件数据不是合法的图片或文件。');
			}
			const name = typeof source.name === 'string' && source.name.trim() ? source.name : '附件';
			const type = typeof source.type === 'string' ? source.type : '';
			const lastModified = Number.isFinite(source.lastModified) ? source.lastModified : Date.now();
			const Maker = typeof FileCtor === 'function' ? FileCtor : (typeof File === 'function' ? File : null);
			if (Maker) return new Maker([bytes], name, { type, lastModified });
			if (typeof Blob === 'function') {
				const blob = new Blob([bytes], { type });
				try {
					Object.defineProperty(blob, 'name', { value: name });
					Object.defineProperty(blob, 'lastModified', { value: lastModified });
				} catch {
					/* 某些环境不让给 Blob 加属性，name 会退回占位 */
				}
				return blob;
			}
			throw new Error('这个界面没法创建文件对象。');
		};

		/** DSH 当前附件列表 → 小窗能看懂的附件描述（只读，不碰上传）。 */
		const inputSyncDescribeAttachments = (input, conversation, originByAttachment, uploadImages) => {
			let state = null;
			try {
				state = input && input.state && typeof input.state.getSnapshot === 'function' ? input.state.getSnapshot() : null;
			} catch {
				state = null;
			}
			const ids = state && Array.isArray(state.attachmentIds) ? state.attachmentIds : [];
			const resolved = new Map();
			try {
				const list = conversation && typeof conversation.resolveDraftAttachments === 'function'
					? conversation.resolveDraftAttachments(ids)
					: [];
				if (Array.isArray(list)) for (const item of list) if (item && item.id) resolved.set(String(item.id), item);
			} catch {
				/* 解析不到就退成占位，至少还能显示与删除 */
			}
			let uploads = null;
			try {
				uploads = conversation && conversation.fileUploads && typeof conversation.fileUploads.getSnapshot === 'function'
					? conversation.fileUploads.getSnapshot()
					: null;
			} catch {
				uploads = null;
			}
			const out = [];
			for (const rawId of ids) {
				const id = String(rawId);
				const item = resolved.get(id);
				const file = item && item.file ? item.file : null;
				const kind = item && item.kind === 'image' ? 'image' : 'file';
				const upload = uploads && typeof uploads === 'object' ? uploads[id] : null;
				let uploading = false;
				let error = '';
				if (!(kind === 'image' && uploadImages === false) && upload) {
					if (upload.status === 'uploading') uploading = true;
					if (upload.status === 'error') error = String(upload.message || '附件上传失败');
				}
				out.push({
					id,
					originId: originByAttachment.get(id) || '',
					kind,
					name: file && file.name ? String(file.name) : (kind === 'image' ? '图片' : '附件'),
					type: file && file.type ? String(file.type) : '',
					size: file && Number.isFinite(file.size) ? Number(file.size) : 0,
					uploading,
					error,
				});
			}
			return out;
		};

		const inputSyncPost = async (fetchImpl, url, body, signal) => {
			if (typeof fetchImpl !== 'function') throw new Error('当前界面没有 fetch，连不上 DSH 主窗。');
			const response = await fetchImpl(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify(body),
				signal,
				credentials: 'same-origin',
				cache: 'no-store',
			});
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				/* 非 JSON 只按 HTTP 状态处理 */
			}
			if (!response.ok) {
				const error = new Error(payload && typeof payload.message === 'string' && payload.message ? payload.message : `连不上 DSH 主窗（HTTP ${response.status}）。`);
				error.status = response.status;
				throw error;
			}
			if (!payload || typeof payload !== 'object') throw new Error('DSH 主窗回了一份看不懂的响应。');
			return payload;
		};

		const inputSyncSameIds = (left, right) => {
			const a = Array.isArray(left) ? left.map(String) : [];
			const b = Array.isArray(right) ? right.map(String) : [];
			if (a.length !== b.length) return false;
			for (const id of a) if (!b.includes(id)) return false;
			return true;
		};

		/**
		 * 创建客户端半侧。默认只创建、不启动，apply 里再 start()；测试可以直接喂 handlePayload。
		 */
		const createInputSyncClient = (options = {}) => {
			const sessions = options.sessions || null;
			const conversation = options.conversation || null;
			const fetchImpl = options.fetchImpl
				|| (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null);
			const FileCtor = options.FileCtor || null;
			const now = typeof options.now === 'function' ? options.now : () => Date.now();
			const log = typeof options.log === 'function' ? options.log : null;
			const random = typeof options.random === 'function' ? options.random : Math.random;
			const clientId = typeof options.clientId === 'string' && options.clientId ? options.clientId : inputSyncClientId();
			const pollWaitMs = Number.isFinite(options.pollWaitMs) ? options.pollWaitMs : INPUT_SYNC_POLL_MS;
			const pushDebounceMs = Number.isFinite(options.pushDebounceMs) ? options.pushDebounceMs : INPUT_SYNC_PUSH_DEBOUNCE_MS;
			const ackFallbackMs = Number.isFinite(options.ackFallbackMs) ? options.ackFallbackMs : INPUT_SYNC_ACK_FALLBACK_MS;
			const submitWaitMs = Number.isFinite(options.submitWaitMs) ? options.submitWaitMs : INPUT_SYNC_SUBMIT_WAIT_MS;
			const submitPollMs = Number.isFinite(options.submitPollMs) ? options.submitPollMs : INPUT_SYNC_SUBMIT_POLL_MS;
			const uploadWaitMs = Number.isFinite(options.uploadWaitMs) ? options.uploadWaitMs : INPUT_SYNC_UPLOAD_WAIT_MS;
			const attachWaitMs = Number.isFinite(options.attachWaitMs) ? options.attachWaitMs : INPUT_SYNC_ATTACH_WAIT_MS;
			const uploadPollMs = Number.isFinite(options.uploadPollMs) ? options.uploadPollMs : INPUT_SYNC_UPLOAD_POLL_MS;
			const removeWaitMs = Number.isFinite(options.removeWaitMs) ? options.removeWaitMs : INPUT_SYNC_REMOVE_WAIT_MS;
			const removePollMs = Number.isFinite(options.removePollMs) ? options.removePollMs : INPUT_SYNC_REMOVE_POLL_MS;
			const removeRetryMs = Number.isFinite(options.removeRetryMs) ? options.removeRetryMs : INPUT_SYNC_REMOVE_RETRY_MS;
			const bindRetryMs = Number.isFinite(options.bindRetryMs) ? options.bindRetryMs : INPUT_SYNC_BIND_RETRY_MS;
			const pushRetryMs = Number.isFinite(options.pushRetryMs) ? options.pushRetryMs : INPUT_SYNC_PUSH_RETRY_MS;

			const seenLogs = new Set();
			const logError = (key, error) => {
				if (seenLogs.has(key)) return;
				seenLogs.add(key);
				try {
					if (log) log(key, error);
					else if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
						console.warn(`[${PKG}] 小窗输入同步：${key}`, error);
					}
				} catch {
					/* 日志没了也不能拖垮同步 */
				}
			};

			let stopped = false;
			let started = false;
			const abort = typeof AbortController === 'function'
				? new AbortController()
				: { signal: undefined, abort: () => {} };
			let bound = null;
			let miniEpoch = 0;
			let ackSeq = 0;
			let pendingText = null;
			let offeredSubmit = null;
			let ownerBlockedUntil = 0;
			const originByAttachment = new Map();
			let uploadResults = new Map();
			let uploadStarted = new Set();
			let currentUploadIds = new Set();
			let removeResults = new Map();
			let removeStarted = new Set();
			let removeRetryAt = new Map();
			let currentRemoveIds = new Set();
			let submitResults = new Map();
			let submitOps = new Map();
			let pushTimer = null;
			let pushRetryTimer = null;
			let pushChain = Promise.resolve();

			const snapshotOf = (input) => {
				try {
					return input && input.state && typeof input.state.getSnapshot === 'function' ? input.state.getSnapshot() : null;
				} catch {
					return null;
				}
			};

			const resetEpoch = (next) => {
				miniEpoch = next;
				ackSeq = 0;
				pendingText = null;
				offeredSubmit = null;
				originByAttachment.clear();
				uploadResults = new Map();
				uploadStarted = new Set();
				currentUploadIds = new Set();
				removeResults = new Map();
				removeStarted = new Set();
				removeRetryAt = new Map();
				currentRemoveIds = new Set();
				submitResults = new Map();
				submitOps = new Map();
			};

			const unbind = () => {
				if (!bound) return;
				const old = bound;
				bound = null;
				try {
					if (typeof old.offState === 'function') old.offState();
				} catch {
					/* 取消订阅失败也不影响解绑 */
				}
				try {
					if (typeof old.offUploads === 'function') old.offUploads();
				} catch {
					/* 同上 */
				}
			};

			const schedulePush = (immediate) => {
				if (stopped || !bound) return;
				if (pushTimer !== null) return;
				pushTimer = setTimeout(() => {
					pushTimer = null;
					void flushPush();
				}, immediate === true ? 0 : pushDebounceMs);
			};

			const schedulePushRetry = () => {
				if (stopped || !bound || pushRetryTimer !== null) return;
				pushRetryTimer = setTimeout(() => {
					pushRetryTimer = null;
					if (!stopped && bound) void flushPush();
				}, pushRetryMs);
			};

			const acknowledge = (seq) => {
				if (seq > ackSeq) {
					ackSeq = seq;
					schedulePush();
				}
				if (pendingText && pendingText.seq <= ackSeq) pendingText = null;
			};

			const maybeApplyPending = () => {
				if (!bound || !pendingText) return;
				const pending = pendingText;
				if (pending.seq <= ackSeq) {
					if (pendingText === pending) pendingText = null;
					return;
				}
				const epoch = miniEpoch;
				const input = bound.input;
				let state = snapshotOf(input);
				if (!state || state.phase !== 'plain') return;
				if (!pending.applied) {
					// 先记“已应用”再调 setDraft：它会同步通知订阅者，不先记会递归回来。
					pending.applied = true;
					pending.setAt = now();
					try {
						input.setDraft(pending.text);
					} catch (error) {
						pending.applied = false;
						pending.failed = (pending.failed || 0) + 1;
						logError('draft', error);
						if (pending.failed >= 3) acknowledge(pending.seq);
						return;
					}
				}
				state = snapshotOf(input);
				if (!state || miniEpoch !== epoch || !bound) return;
				if (state.draft === pending.text) {
					acknowledge(pending.seq);
					return;
				}
				if (state.phase === 'plain' && now() - pending.setAt >= ackFallbackMs) acknowledge(pending.seq);
			};

			const handleMini = (mini) => {
				if (!bound || !mini || typeof mini !== 'object') return;
				const seq = Number(mini.seq);
				if (!Number.isFinite(seq)) return;
				if (Number.isFinite(Number(mini.epoch)) && Number(mini.epoch) !== miniEpoch) return;
				if (seq <= ackSeq) return;
				if (pendingText && pendingText.seq > seq) return;
				if (!pendingText || pendingText.seq !== seq) {
					pendingText = { seq, text: typeof mini.text === 'string' ? mini.text : '', applied: false, setAt: 0 };
				}
				maybeApplyPending();
			};

			const finishSubmit = (id, ack) => {
				if (stopped || !offeredSubmit || offeredSubmit.id !== id) return;
				submitResults.set(id, ack);
				schedulePush();
			};

			const processSubmit = async (id, mode, source, before) => {
				const epoch = miniEpoch;
				const sid = bound ? bound.sessionId : null;
				const input = bound ? bound.input : null;
				if (!input || !sid) {
					submitOps.delete(id);
					return;
				}
				try {
					input.submit(mode, source);
				} catch (error) {
					logError('submit', error);
					submitOps.delete(id);
					finishSubmit(id, { ok: false, message: '主窗没有接受这次发送。' });
					return;
				}
				let sawNonPlain = false;
				const deadline = now() + submitWaitMs;
				while (!stopped && miniEpoch === epoch && bound && bound.sessionId === sid && offeredSubmit && offeredSubmit.id === id) {
					await inputSyncSleep(submitPollMs, abort.signal);
					if (stopped || miniEpoch !== epoch || !bound || offeredSubmit.id !== id) {
						submitOps.delete(id);
						return;
					}
					if (now() >= deadline) break;
					const state = snapshotOf(input);
					if (!state) {
						submitOps.delete(id);
						return;
					}
					if (state.phase !== 'plain') {
						sawNonPlain = true;
						continue;
					}
					const draftChanged = String(state.draft || '') !== before.draft;
					const attachmentsChanged = !inputSyncSameIds(state.attachmentIds, before.attachmentIds);
					if (draftChanged || attachmentsChanged) {
						submitOps.delete(id);
						finishSubmit(id, { ok: true, cleared: true });
						return;
					}
					if (sawNonPlain) {
						submitOps.delete(id);
						finishSubmit(id, { ok: false, message: '主窗没有把这条消息发出去，草稿还在。' });
						return;
					}
				}
				submitOps.delete(id);
				if (stopped || miniEpoch !== epoch || !bound || !offeredSubmit || offeredSubmit.id !== id) return;
				const state = snapshotOf(input);
				if (state && state.phase !== 'plain') {
					finishSubmit(id, { ok: true, cleared: false, message: '主窗还在处理这条消息，暂时不能确认。' });
				} else {
					finishSubmit(id, { ok: false, message: '主窗没有把这条消息发出去，草稿还在。' });
				}
			};

			const maybeStartSubmit = () => {
				if (!bound || !offeredSubmit) return;
				const id = offeredSubmit.id;
				if (submitResults.has(id) || submitOps.has(id)) return;
				const state = snapshotOf(bound.input);
				if (!state || state.phase !== 'plain') return;
				const currentIds = Array.isArray(state.attachmentIds) ? state.attachmentIds.slice() : [];
				if (offeredSubmit.before
					&& String(state.draft || '') === ''
					&& currentIds.length === 0
					&& (offeredSubmit.before.draft !== '' || offeredSubmit.before.attachmentIds.length > 0)) {
					finishSubmit(id, { ok: true, cleared: true });
					return;
				}
				const before = { draft: String(state.draft || ''), attachmentIds: currentIds };
				submitOps.set(id, true);
				void processSubmit(id, offeredSubmit.mode, offeredSubmit.source, before);
			};

			const processUpload = async (item, id, epoch) => {
				const sid = bound ? bound.sessionId : null;
				const input = bound ? bound.input : null;
				const uploadImages = bound ? bound.uploadImages : false;
				if (!sid || !input) return;
				let attachment = null;
				let added = false;
				try {
					const file = inputSyncFile(item, FileCtor);
					if (!conversation || typeof conversation.createDrafts !== 'function') throw new Error('DSH 主窗没有提供附件接口。');
					const drafts = conversation.createDrafts(sid, [file], uploadImages);
					const list = Array.isArray(drafts) ? drafts : (drafts && typeof drafts.length === 'number' ? Array.from(drafts) : []);
					attachment = list[0];
					if (!attachment || !attachment.id) throw new Error('DSH 主窗没有接住这个附件。');
					const attachmentId = String(attachment.id);
					originByAttachment.set(attachmentId, id);
					const attachDeadline = now() + attachWaitMs;
					while (!stopped && miniEpoch === epoch && currentUploadIds.has(id) && now() < attachDeadline) {
						const state = snapshotOf(input);
						if (state && state.phase === 'plain') {
							let ok = false;
							try {
								ok = input.addAttachments([attachmentId]);
							} catch (error) {
								logError('upload-attach', error);
							}
							if (ok) {
								added = true;
								break;
							}
						}
						await inputSyncSleep(uploadPollMs, abort.signal);
					}
					if (!added) throw new Error(currentUploadIds.has(id) ? 'DSH 主窗的输入框正忙，附件没有挂上。' : '附件已被移走。');
					const inline = attachment.kind === 'image' && uploadImages === false;
					if (!inline) {
						const readyDeadline = now() + uploadWaitMs;
						let ready = false;
						while (!stopped && miniEpoch === epoch && now() < readyDeadline) {
							let uploads = null;
							try {
								uploads = conversation.fileUploads && typeof conversation.fileUploads.getSnapshot === 'function'
									? conversation.fileUploads.getSnapshot()
									: null;
							} catch {
								uploads = null;
							}
							const entry = uploads ? uploads[attachmentId] : undefined;
							if (!entry) {
								ready = true;
								break;
							}
							if (entry.status === 'error') throw new Error(entry.message || '附件上传失败。');
							if (entry.status === 'ready') {
								ready = true;
								break;
							}
							await inputSyncSleep(uploadPollMs, abort.signal);
						}
						if (!ready) throw new Error('附件上传超时。');
					}
					if (stopped || miniEpoch !== epoch) return;
					if (currentUploadIds.has(id)) {
						uploadResults.set(id, { ok: true });
						schedulePush();
					}
				} catch (error) {
					if (attachment && !added) {
						try {
							if (conversation && typeof conversation.releaseDraftAttachment === 'function') conversation.releaseDraftAttachment(attachment.id);
						} catch {
							/* 释放失败不盖掉原始错误 */
						}
					}
					if (stopped || miniEpoch !== epoch) return;
					if (currentUploadIds.has(id)) {
						uploadResults.set(id, { ok: false, message: error && error.message ? String(error.message) : '附件没有传上去。' });
						schedulePush();
					}
				}
			};

			const processRemove = async (id, epoch) => {
				const input = bound ? bound.input : null;
				if (!input) return;
				let removed = false;
				const deadline = now() + removeWaitMs;
				while (!stopped && miniEpoch === epoch && currentRemoveIds.has(id) && now() < deadline) {
					const state = snapshotOf(input);
					if (!state) break;
					const ids = Array.isArray(state.attachmentIds) ? state.attachmentIds.map(String) : [];
					if (!ids.includes(id)) {
						removed = true;
						break;
					}
					if (state.phase === 'plain') {
						let ok = false;
						try {
							ok = input.removeAttachment(id);
						} catch (error) {
							logError('remove', error);
						}
						if (ok) {
							try {
								if (conversation && typeof conversation.releaseDraftAttachment === 'function') conversation.releaseDraftAttachment(id);
							} catch {
								/* 对象释放失败，列表已经移除 */
							}
							originByAttachment.delete(id);
							removed = true;
							break;
						}
					}
					await inputSyncSleep(removePollMs, abort.signal);
				}
				removeStarted.delete(id);
				if (stopped || miniEpoch !== epoch) return;
				if (removed) {
					if (currentRemoveIds.has(id)) {
						removeResults.set(id, true);
						schedulePush();
					}
				} else if (currentRemoveIds.has(id)) {
					removeRetryAt.set(id, now() + removeRetryMs);
				}
			};

			const handlePayload = async (payload) => {
				if (stopped || !payload || typeof payload !== 'object') return false;
				if (payload.replaced === true) {
					const retry = Number(payload.retryMs) > 0 ? Number(payload.retryMs) : 3000;
					ownerBlockedUntil = now() + retry + Math.floor(random() * 400);
					unbind();
					return false;
				}
				if (payload.idle === true || !payload.sessionId) {
					unbind();
					return false;
				}
				if (Number.isFinite(Number(payload.miniEpoch)) && Number(payload.miniEpoch) !== miniEpoch) resetEpoch(Number(payload.miniEpoch));
				if (!bindSession(payload.sessionId)) return false;

				const uploads = Array.isArray(payload.uploads) ? payload.uploads.filter((item) => item && item.id) : [];
				const nextUploadIds = new Set(uploads.map((item) => String(item.id)));
				for (const id of Array.from(uploadStarted)) if (!nextUploadIds.has(id)) uploadStarted.delete(id);
				for (const id of Array.from(uploadResults.keys())) if (!nextUploadIds.has(id)) uploadResults.delete(id);
				currentUploadIds = nextUploadIds;
				for (const item of uploads) {
					const id = String(item.id);
					if (uploadStarted.has(id) || uploadResults.has(id)) continue;
					uploadStarted.add(id);
					void processUpload(item, id, miniEpoch);
				}

				const removes = Array.isArray(payload.removes) ? payload.removes.map(String).filter(Boolean) : [];
				const nextRemoveIds = new Set(removes);
				for (const id of Array.from(removeStarted)) if (!nextRemoveIds.has(id)) removeStarted.delete(id);
				for (const id of Array.from(removeResults.keys())) if (!nextRemoveIds.has(id)) removeResults.delete(id);
				for (const id of Array.from(removeRetryAt.keys())) if (!nextRemoveIds.has(id)) removeRetryAt.delete(id);
				currentRemoveIds = nextRemoveIds;
				for (const id of removes) {
					if (removeStarted.has(id) || removeResults.has(id)) continue;
					if (now() < (removeRetryAt.get(id) || 0)) continue;
					removeStarted.add(id);
					void processRemove(id, miniEpoch);
				}

				handleMini(payload.mini);

				const submit = payload.submit && typeof payload.submit === 'object' && payload.submit.id ? payload.submit : null;
				if (!submit) {
					if (offeredSubmit) {
						submitResults.delete(offeredSubmit.id);
						submitOps.delete(offeredSubmit.id);
						offeredSubmit = null;
					}
				} else {
					const id = String(submit.id);
					if (!offeredSubmit || offeredSubmit.id !== id) {
						if (offeredSubmit) {
							submitResults.delete(offeredSubmit.id);
							submitOps.delete(offeredSubmit.id);
						}
						const state = snapshotOf(bound.input);
						offeredSubmit = {
							id,
							mode: submit.mode === 'steer' ? 'steer' : 'queue',
							source: submit.source === 'enter' ? 'enter' : 'click',
							sawAt: now(),
							before: state
								? { draft: String(state.draft || ''), attachmentIds: Array.isArray(state.attachmentIds) ? state.attachmentIds.slice() : [] }
								: null,
						};
					}
					maybeStartSubmit();
				}
				schedulePush();
				return true;
			};

			function bindSession(sessionId) {
				if (bound && bound.sessionId === sessionId) return true;
				if (bound) unbind();
				let binding = null;
				let scope = null;
				try {
					if (sessions && typeof sessions.binding === 'function') binding = sessions.binding(sessionId);
					if (sessions && typeof sessions.scope === 'function') scope = sessions.scope(sessionId);
				} catch (error) {
					logError('bind', error);
				}
				if (!scope || !conversation || !conversation.input || typeof conversation.input.for !== 'function') return false;
				let input = null;
				try {
					input = conversation.input.for(scope);
				} catch (error) {
					logError('input', error);
				}
				if (!input || !input.state) return false;
				let uploadImages = false;
				try {
					const snapshot = binding && binding.session && typeof binding.session.getSnapshot === 'function'
						? binding.session.getSnapshot()
						: null;
					uploadImages = snapshot ? snapshot.subagent === null : false;
				} catch {
					uploadImages = false;
				}
				let offState = null;
				let offUploads = null;
				try {
					if (typeof input.state.subscribe === 'function') {
						const dispose = input.state.subscribe(() => {
							if (!bound || bound.input !== input) return;
							maybeApplyPending();
							maybeStartSubmit();
							schedulePush();
						});
						if (typeof dispose === 'function') offState = dispose;
					}
				} catch (error) {
					logError('subscribe', error);
				}
				try {
					if (conversation.fileUploads && typeof conversation.fileUploads.subscribe === 'function') {
						const dispose = conversation.fileUploads.subscribe(() => {
							if (bound && bound.input === input) schedulePush();
						});
						if (typeof dispose === 'function') offUploads = dispose;
					}
				} catch (error) {
					logError('subscribe', error);
				}
				bound = {
					sessionId,
					scope,
					input,
					uploadImages,
					offState,
					offUploads,
				};
				schedulePush();
				return true;
			}

			async function sendPushNow() {
				if (stopped || !bound || now() < ownerBlockedUntil) return;
				const oldBound = bound;
				const epoch = miniEpoch;
				const state = snapshotOf(oldBound.input);
				if (!state) return;
				const uploadIds = Array.from(currentUploadIds).filter((id) => uploadResults.has(id));
				const uploadAck = uploadIds.filter((id) => uploadResults.get(id).ok === true);
				const uploadErrors = uploadIds
					.filter((id) => uploadResults.get(id).ok === false)
					.map((id) => ({ id, message: uploadResults.get(id).message || '附件没有传上去。' }));
				const removeAck = Array.from(currentRemoveIds).filter((id) => removeResults.has(id));
				const submitAck = offeredSubmit && submitResults.has(offeredSubmit.id)
					? { id: offeredSubmit.id, ...submitResults.get(offeredSubmit.id) }
					: null;
				const body = {
					clientId,
					sessionId: oldBound.sessionId,
					miniEpoch: epoch,
					ackSeq,
					text: String(state.draft || ''),
					draftRev: state.draftRev,
					phase: state.phase,
					attachments: inputSyncDescribeAttachments(oldBound.input, conversation, originByAttachment, oldBound.uploadImages),
					uploadAck,
					uploadErrors,
					removeAck,
					submitAck,
				};
				let response = null;
				try {
					response = await inputSyncPost(fetchImpl, `${INPUT_SYNC_API}/push`, body, abort.signal);
				} catch (error) {
					logError('push', error);
					schedulePushRetry();
					return;
				}
				if (stopped || bound !== oldBound || miniEpoch !== epoch) return;
				if (response.replaced === true) {
					const retry = Number(response.retryMs) > 0 ? Number(response.retryMs) : 3000;
					ownerBlockedUntil = now() + retry + Math.floor(random() * 400);
					unbind();
					return;
				}
				if (response.idle === true || response.wrongSession === true || response.staleEpoch === true) {
					unbind();
					return;
				}
				if (response.ok !== true) {
					schedulePushRetry();
					return;
				}
				for (const id of uploadAck) {
					const current = uploadResults.get(id);
					if (current && current.ok === true) uploadResults.delete(id);
				}
				for (const item of uploadErrors) {
					const current = uploadResults.get(item.id);
					if (current && current.ok === false) uploadResults.delete(item.id);
				}
				for (const id of removeAck) removeResults.delete(id);
				seenLogs.delete('push');
			}

			function flushPush() {
				if (pushTimer !== null) {
					clearTimeout(pushTimer);
					pushTimer = null;
				}
				if (stopped || !bound || now() < ownerBlockedUntil) return Promise.resolve();
				pushChain = pushChain.then(sendPushNow).catch((error) => {
					logError('push', error);
					schedulePushRetry();
				});
				return pushChain;
			}

			const pollLoop = async () => {
				while (!stopped) {
					const blocked = ownerBlockedUntil - now();
					if (blocked > 0) {
						await inputSyncSleep(Math.min(blocked, 1000), abort.signal);
						continue;
					}
					let payload = null;
					try {
						payload = await inputSyncPost(fetchImpl, INPUT_SYNC_API, { clientId, waitMs: pollWaitMs }, abort.signal);
					} catch (error) {
						if (stopped) break;
						const status = error && error.status;
						logError('poll', error);
						await inputSyncSleep(status === 404 || status === 403 ? INPUT_SYNC_ROUTE_RETRY_MS : INPUT_SYNC_NETWORK_RETRY_MS, abort.signal);
						continue;
					}
					if (stopped) break;
					if (payload.replaced === true) {
						const retry = Number(payload.retryMs) > 0 ? Number(payload.retryMs) : 3000;
						ownerBlockedUntil = now() + retry + Math.floor(random() * 400);
						unbind();
						continue;
					}
					if (payload.idle === true || !payload.sessionId) {
						unbind();
						await inputSyncSleep(50, abort.signal);
						continue;
					}
					let boundNow = false;
					try {
						boundNow = await handlePayload(payload);
					} catch (error) {
						logError('payload', error);
					}
					if (stopped) break;
					if (!boundNow) {
						await inputSyncSleep(bindRetryMs, abort.signal);
						continue;
					}
					await flushPush();
					await inputSyncSleep(30, abort.signal);
				}
			};

			const start = () => {
				if (started || stopped) return;
				started = true;
				void pollLoop();
			};

			const stop = () => {
				if (stopped) return;
				stopped = true;
				try {
					abort.abort();
				} catch {
					/* 已中止 */
				}
				if (pushTimer !== null) {
					clearTimeout(pushTimer);
					pushTimer = null;
				}
				if (pushRetryTimer !== null) {
					clearTimeout(pushRetryTimer);
					pushRetryTimer = null;
				}
				unbind();
			};

			return {
				start,
				stop,
				handlePayload,
				flushPush,
				get clientId() { return clientId; },
				get boundSessionId() { return bound ? bound.sessionId : null; },
				get connected() { return Boolean(bound); },
				get ackSeq() { return ackSeq; },
				get miniEpoch() { return miniEpoch; },
			};
		};

		// ------------------------------------------------------------------
		// 输入栏左侧的三态控件：关 / 自动 / 开（2.25.0，conversation.input.left）
		// ------------------------------------------------------------------
		// 「关 / 自动」是自动小窗的持久档位：「开」只是为当前会话立即手动开一次小窗，
		// 不改档位。数据面是同包宿主半侧的 `/dsh-stiger-SeeAct/mini-control`：
		//   · 换档与手动开窗都只接受本机请求；响应里不回传 sessionId；
		//   · 关档不强关已经开着的小窗；工具照常执行；
		//   · 写配置失败时仍立即生效，回 persisted:false，这里显示「未保存」。
		const MINI_CONTROL_API = '/dsh-stiger-SeeAct/mini-control';
		const MINI_CONTROL_CELL_ID = `${PKG}-mini-control`;
		const MINI_CONTROL_SLOT = 'conversation.input.left';
		const MINI_CONTROL_ORDER = 25;
		const MINI_CONTROL_POLL_MS = 8000;
		const MINI_CONTROL_ACTIONS = [
			{ key: 'off', label: '关', title: '不自动开小窗；真实动作照常执行' },
			{ key: 'auto', label: '自动', title: '真实动作时打开小窗并收起主窗' },
			{ key: 'on', label: '开', title: '为当前会话立即打开一次小窗（不改关/自动设置）' },
		];

		const MINI_CONTROL_STYLE_TEXT = `
			.seeact-mini-control { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; min-width: 0; font-size: 11px; line-height: 1.35; color: ${MUTED}; }
			.seeact-mini-control-label { font-weight: 600; white-space: nowrap; }
			.seeact-mini-control-group { display: inline-flex; align-items: center; padding: 2px; border: 1px solid ${LINE}; border-radius: 999px; background: ${SURFACE}; }
			.seeact-mini-control-btn { flex: 0 0 auto; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: transparent; color: ${MUTED}; font: inherit; font-weight: 400; cursor: pointer; transition: background-color .12s ease, border-color .12s ease, color .12s ease; }
			.seeact-mini-control-btn:not(:disabled):hover { background: ${SURFACE_2}; color: ${LABEL}; }
			.seeact-mini-control-btn:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, ${BRAND} 28%, transparent); }
			.seeact-mini-control-btn[aria-pressed="true"] { border-color: ${BRAND}; background: ${BRAND}; color: ${ON_BRAND}; font-weight: 600; }
			.seeact-mini-control-btn:disabled { opacity: .5; cursor: default; }
			.seeact-mini-control-note { display: inline-block; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: middle; color: ${WARN}; }
			.seeact-mini-control-note.is-error { color: ${ERR}; }
		`;

		/**
		 * 宿主回执 / 组件状态 → 渲染用形态（纯函数）。
		 * 已开小窗时 selected 是「开」；否则跟当前档位（关 / 自动）。
		 */
		const miniControlView = (payload) => {
			const source = payload !== null && typeof payload === 'object' ? payload : {};
			const mode = source.mode === 'off' ? 'off' : 'auto';
			const open = source.open === true;
			const persisted = source.persisted === true ? true : source.persisted === false ? false : null;
			const message = typeof source.message === 'string' && source.message.trim().length > 0
				? clip(source.message.trim(), 160)
				: '';
			const errorText = typeof source.error === 'string' && source.error.trim().length > 0
				? clip(source.error.trim(), 160)
				: source.ok === false
					? clip(source.message || '没成功', 160)
					: '';
			const phase = source.phase === 'loading'
				? 'loading'
				: source.phase === 'error' || source.ok === false || errorText
					? 'error'
					: 'ready';
			return {
				phase,
				mode,
				open,
				selected: open ? 'on' : mode,
				persisted,
				message,
				error: errorText,
				busy: source.busy === true,
			};
		};

		/** 三颗按钮的状态（纯函数：标题里带未保存 / 上次失败的原因）。 */
		const miniControlItems = (view) => {
			const source = view !== null && typeof view === 'object' ? view : {};
			const selected = source.selected === 'on'
				? 'on'
				: source.selected === 'off'
					? 'off'
					: source.open === true
						? 'on'
						: source.mode === 'off'
							? 'off'
							: 'auto';
			const disabled = source.busy === true || source.phase === 'loading';
			const notes = [];
			if (source.persisted === false) {
				notes.push(clip(source.message || '没写进配置：这次运行有效，重启后回到默认', 120));
			}
			if (source.error) notes.push(`上次操作没成功：${clip(source.error, 120)}`);
			const suffix = notes.length > 0 ? ` · ${notes.join(' · ')}` : '';
			return MINI_CONTROL_ACTIONS.map((item) => ({
				...item,
				selected: selected === item.key,
				pressed: selected === item.key,
				disabled,
				title: item.title + suffix,
			}));
		};

		const miniControlFailureText = (payload) => {
			const source = payload !== null && typeof payload === 'object' ? payload : {};
			return clip(source.message || source.error || '', 160);
		};

		/** GET 当前档位 + 这个会话的小窗是否开着；失败回中文原因。 */
		const requestMiniControl = (sessionId, fetchImpl) => {
			const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
			if (!sid) return Promise.resolve({ ok: false, problem: 'bad-session', error: '没认准当前会话。' });
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, problem: 'offline', error: '这个环境没有 fetch' });
			let pending;
			try {
				pending = doFetch(`${MINI_CONTROL_API}?sessionId=${encodeURIComponent(sid)}`, {
					cache: 'no-store',
					headers: { accept: 'application/json' },
				});
			} catch (error) {
				return Promise.resolve({ ok: false, problem: 'offline', error: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					if (status === 403) return { ok: false, problem: 'forbidden', error: PROBLEM_TEXT.forbidden };
					if (status === 404) return { ok: false, problem: 'route-missing', error: '宿主没有挂上三态控件路由' };
					if (!response || response.ok === false) {
						return { ok: false, problem: 'offline', error: `HTTP ${status}` };
					}
					return Promise.resolve(response.json()).then(
						(body) => {
							if (body && body.ok === true) return { ...body };
							const message = miniControlFailureText(body) || '读不到小窗开关状态';
							return { ok: false, problem: 'unknown', error: message, message };
						},
						() => ({ ok: false, problem: 'offline', error: '宿主回的不是 JSON' }),
					);
				},
				(error) => ({ ok: false, problem: 'offline', error: String(error?.message ?? error) }),
			);
		};

		/** POST 换档或手动开窗；宿主确认后的状态才是真源。 */
		const requestMiniControlAction = (sessionId, body, fetchImpl) => {
			const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
			if (!sid) return Promise.resolve({ ok: false, problem: 'bad-session', error: '没认准当前会话。' });
			const doFetch = typeof fetchImpl === 'function' ? fetchImpl : typeof fetch === 'function' ? fetch : null;
			if (doFetch === null) return Promise.resolve({ ok: false, problem: 'offline', error: '这个环境没有 fetch' });
			let pending;
			try {
				pending = doFetch(`${MINI_CONTROL_API}?sessionId=${encodeURIComponent(sid)}`, {
					method: 'POST',
					headers: { accept: 'application/json', 'content-type': 'application/json' },
					body: JSON.stringify(body),
				});
			} catch (error) {
				return Promise.resolve({ ok: false, problem: 'offline', error: String(error?.message ?? error) });
			}
			return Promise.resolve(pending).then(
				(response) => {
					const status = typeof response?.status === 'number' ? response.status : 0;
					if (status === 403) return { ok: false, problem: 'forbidden', error: PROBLEM_TEXT.forbidden };
					if (status === 404) return { ok: false, problem: 'route-missing', error: '宿主没有挂上三态控件路由' };
					if (!response) return { ok: false, problem: 'offline', error: `HTTP ${status}` };
					return Promise.resolve(response.json()).then(
						(body) => {
							if (response.ok !== false && body && body.ok === true) return { ...body };
							const message = miniControlFailureText(body) || (status === 400 ? '宿主没认这个操作' : '没成功');
							return {
								...(body !== null && typeof body === 'object' ? body : {}),
								ok: false,
								problem: status === 400 ? 'bad-action' : 'unknown',
								error: message,
								message,
							};
						},
						() => {
							if (response.ok === false) return { ok: false, problem: 'offline', error: `HTTP ${status}` };
							return { ok: false, problem: 'offline', error: '宿主回的不是 JSON' };
						},
					);
				},
				(error) => ({ ok: false, problem: 'offline', error: String(error?.message ?? error) }),
			);
		};

		/** 输入栏左侧那颗三态控件：宿主是唯一真源，失败保留旧状态并给中文短提示。 */
		const MiniWindowControls = (props) => {
			const sessionId = typeof props?.sessionId === 'string' ? props.sessionId.trim() : '';
			const initial = {
				phase: 'loading',
				mode: 'auto',
				open: false,
				persisted: null,
				message: '',
				error: '',
				busy: false,
			};
			const [view, setView] = useState(initial);
			const busyRef = useRef(false);
			const aliveRef = useRef(true);
			const sessionRef = useRef(sessionId);
			const seqRef = useRef(0);

			const applyHost = (payload) => {
				setView({
					phase: 'ready',
					mode: payload.mode === 'off' ? 'off' : 'auto',
					open: payload.open === true,
					persisted: payload.persisted === true ? true : payload.persisted === false ? false : null,
					message: typeof payload.message === 'string' && payload.message.trim().length > 0
						? clip(payload.message.trim(), 160)
						: '',
					error: '',
					busy: false,
				});
			};

			useEffect(() => {
				aliveRef.current = true;
				sessionRef.current = sessionId;
				busyRef.current = false;
				seqRef.current += 1;
				if (!sessionId) {
					setView(initial);
					return () => { aliveRef.current = false; };
				}
				setView(initial);
				const load = () => {
					if (busyRef.current || sessionRef.current !== sessionId) return;
					const seq = seqRef.current + 1;
					seqRef.current = seq;
					requestMiniControl(sessionId).then((payload) => {
						if (!aliveRef.current || busyRef.current || sessionRef.current !== sessionId || seq !== seqRef.current) return;
						if (payload && payload.ok === true) {
							applyHost(payload);
							return;
						}
						setView((previous) => ({
							...previous,
							phase: 'error',
							busy: false,
							error: payload?.error || payload?.message || '读不到小窗开关状态',
						}));
					});
				};
				load();
				if (typeof window === 'undefined') return () => { aliveRef.current = false; };
				const timer = typeof window.setInterval === 'function'
					? window.setInterval(() => { load(); }, MINI_CONTROL_POLL_MS)
					: null;
				const onFocus = () => { load(); };
				if (typeof window.addEventListener === 'function') window.addEventListener('focus', onFocus);
				return () => {
					aliveRef.current = false;
					if (timer !== null && typeof window.clearInterval === 'function') window.clearInterval(timer);
					if (typeof window.removeEventListener === 'function') window.removeEventListener('focus', onFocus);
				};
			}, [sessionId]);

			if (!sessionId) return null;

			const visual = miniControlView(view);
			const items = miniControlItems(visual);
			const perform = (key) => {
				if (busyRef.current || sessionRef.current !== sessionId || visual.phase === 'loading') return;
				const body = key === 'on'
					? { action: 'open', sessionId }
					: { action: 'mode', mode: key };
				const seq = seqRef.current + 1;
				seqRef.current = seq;
				busyRef.current = true;
				setView((previous) => ({ ...previous, busy: true, error: '' }));
				requestMiniControlAction(sessionId, body).then((payload) => {
					if (!aliveRef.current || sessionRef.current !== sessionId || seq !== seqRef.current) return;
					busyRef.current = false;
					if (payload && payload.ok === true) {
						applyHost(payload);
						return;
					}
					setView((previous) => ({
						...previous,
						busy: false,
						error: payload?.error || payload?.message || '没成功，原样保留。',
					}));
				});
			};

			const children = [
				h('style', { key: 'style' }, MINI_CONTROL_STYLE_TEXT),
				h(
					'div',
					{
						key: 'control',
						className: 'seeact-mini-control',
						'data-mini-mode': visual.mode,
						'data-mini-open': visual.open ? 'true' : 'false',
						'data-mini-selected': visual.selected,
					},
					h('span', { key: 'label', className: 'seeact-mini-control-label' }, '小窗：'),
					h(
						'span',
						{ key: 'group', className: 'seeact-mini-control-group', role: 'group', 'aria-label': 'AI见行小窗' },
						items.map((item) =>
							h(
								'button',
								{
									key: item.key,
									type: 'button',
									className: 'seeact-mini-control-btn',
									'data-mini-action': item.key,
									'aria-pressed': item.pressed,
									'aria-label': `${item.label}：${item.title}`,
									title: item.title,
									disabled: item.disabled,
									onClick: () => perform(item.key),
								},
								item.label,
							),
						),
					),
				),
			];
			if (visual.error) {
				children.push(
					h(
						'span',
						{
							key: 'error',
							className: 'seeact-mini-control-note is-error',
							role: 'status',
							'aria-live': 'polite',
							title: visual.error,
						},
						visual.error,
					),
				);
			}
			if (visual.persisted === false) {
				children.push(
					h(
						'span',
						{
							key: 'unsaved',
							className: 'seeact-mini-control-note',
							title: visual.message || '没写进配置：这次运行有效，重启后回到默认。',
						},
						'未保存',
					),
				);
			}
			return h(react.Fragment, null, ...children);
		};

		// ------------------------------------------------------------------
		// 「知识包」设置页里的远程知识源（账号会话模型）
		// ------------------------------------------------------------------
		const KB_REMOTE_API = '/dsh-stiger-SeeAct/kb/remote';
		const KB_REMOTE_ROW_SLOT = 'plugins.row.config';
		const KB_REMOTE_ROW_KEY = `${PKG}#seeact-kb`;
		const KB_REMOTE_ACCOUNT_HINT = '账号由知识服务管理员开通';
		const KB_REMOTE_PACKS_EMPTY = '请联系管理员授权';
		const KB_REMOTE_STALE_TEXT = '设置页已变化，请刷新页面后重试';
		const KB_REMOTE_CONFIRM = Object.freeze({
			logout: {
				title: '退出登录',
				body: '退出登录后，当前会话会结束，本机保存的登录凭据也会清除。',
				label: '退出登录',
			},
			'switch': {
				title: '换账号或换服务',
				body: '换账号或换服务后，当前会话会结束；确认后会先退出登录，再登录新的账号或服务。',
				label: '确认更换',
			},
		});
		const KB_REMOTE_FIXED_ERRORS = Object.freeze({
			KB_REMOTE_BAD_URL: '连不上服务：请检查地址、网络或端口',
			KB_REMOTE_UNAVAILABLE: '连不上服务：请检查地址、网络或端口',
			KB_REMOTE_UNREACHABLE: '连不上服务：请检查地址、网络或端口',
			KB_REMOTE_CERT: '服务证书不受信任，请联系部署方管理员处理服务证书',
			KB_NOT_INITIALIZED: '该服务还没初始化，请部署方在服务所在机器上初始化',
			KB_BAD_CREDENTIALS: '账号或密码不对',
			KB_ACCOUNT_DISABLED: '账号已停用',
			KB_SESSION_EXPIRED: '登录已过期，请重新登录',
			KB_CHANGE_ONLY: '登录后请先设置新密码',
			KB_REMOTE_SESSION_ACTIVE: '当前已登录，请先退出登录后再换账号或服务',
			KB_REMOTE_NOT_SIGNED_IN: '还没有登录远程知识源，请先在知识包设置里登录',
			KB_BAD_CURRENT_PASSWORD: '当前密码不对',
			KB_PASSWORD_MISMATCH: '两次输入的新口令不一致',
		});

		const KB_REMOTE_CSS = {
			wrap: { display: 'grid', gap: '10px', padding: '12px 0', maxWidth: '620px', fontSize: '13px', color: LABEL },
			title: { margin: 0, fontSize: '14px', fontWeight: 600, color: LABEL },
			line: { margin: 0, color: LABEL, overflowWrap: 'anywhere' },
			form: { display: 'grid', gap: '8px' },
			field: { display: 'grid', gap: '4px' },
			label: { color: MUTED, fontSize: '12px' },
			input: {
				boxSizing: 'border-box', width: '100%', padding: '6px 8px', borderRadius: '6px',
				border: `1px solid ${LINE_STRONG}`, background: SURFACE, color: LABEL, font: 'inherit',
			},
			row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
			actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
			primary: {
				padding: '6px 12px', borderRadius: '6px', border: 'none', cursor: 'pointer',
				background: BRAND, color: ON_BRAND, font: 'inherit', fontWeight: 600,
			},
			ghost: {
				padding: '6px 12px', borderRadius: '6px', border: `1px solid ${LINE_STRONG}`,
				cursor: 'pointer', background: 'transparent', color: LABEL, font: 'inherit',
			},
			disabled: { opacity: 0.55, cursor: 'not-allowed' },
			hint: { color: MUTED, fontSize: '12px', margin: 0 },
			ok: { color: OK, fontSize: '12px', margin: 0 },
			error: { color: ERR, fontSize: '12px', margin: 0 },
			overlay: {
				position: 'fixed', inset: 0, zIndex: 2147483000, padding: '24px',
				display: 'flex', alignItems: 'center', justifyContent: 'center',
				background: 'var(--dsw-alias-bg-mask, rgba(15, 18, 25, 0.45))',
			},
			dialog: {
				width: 'min(420px, 100%)', boxSizing: 'border-box', padding: '16px', borderRadius: '10px',
				background: `var(--dsw-alias-bg-layer-1, ${SURFACE})`, color: LABEL,
				border: `1px solid ${LINE}`, boxShadow: '0 18px 50px #0006', display: 'grid', gap: '12px',
			},
			dialogTitle: { margin: 0, fontSize: '14px', fontWeight: 600, color: LABEL },
			dialogBody: { margin: 0, fontSize: '13px', lineHeight: 1.6, color: LABEL },
		};

		/** 页面拿到的错误码 → 固定中文；其余用服务端给的说明。 */
		const remoteKbErrorText = (error) => {
			const code = String(error?.code ?? '').trim();
			if (code && KB_REMOTE_FIXED_ERRORS[code]) return KB_REMOTE_FIXED_ERRORS[code];
			const message = String(error?.message ?? '').trim();
			return message || '操作失败，请稍后重试';
		};

		/** 同源相对路径调宿主半侧路由；网络或非 JSON 返回转成可展示的错误。 */
		const remoteKbRequest = async (action, body = undefined, fetchImpl = globalThis.fetch) => {
			if (typeof fetchImpl !== 'function') throw new Error('当前环境不能发起请求');
			const method = action === 'state' ? 'GET' : 'POST';
			const init = { method, headers: { accept: 'application/json' }, cache: 'no-store' };
			if (method === 'POST') {
				init.headers['content-type'] = 'application/json';
				init.body = JSON.stringify(body ?? {});
			}
			let response;
			try {
				response = await fetchImpl(`${KB_REMOTE_API}/${action}`, init);
			} catch {
				throw new Error('连不上本机知识服务，请稍后重试');
			}
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				payload = null;
			}
			if (!response.ok) {
				if (payload !== null && typeof payload === 'object') return payload;
				throw new Error(`知识服务返回了错误（${response.status}）`);
			}
			if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
				throw new Error('知识服务返回的内容无法识别');
			}
			return payload;
		};

		/** 服务端 publicState() + 配置 → 页面模式。change 不是已登录。 */
		const remoteKbView = (server) => {
			const state = server && typeof server === 'object' ? server.state : null;
			const config = server && typeof server === 'object' ? server.config : null;
			const phase = typeof state?.state === 'string' ? state.state : 'none';
			const user = state?.user && typeof state.user === 'object' ? state.user : null;
			const packs = Array.isArray(state?.packs) ? state.packs : [];
			const url = String(state?.url || config?.remoteUrl || '').trim();
			const account = String(state?.account || config?.remoteAccount || '').trim();
			const base = { phase, user, packs, url, account, error: state?.error ?? null };
			if (phase === 'user') {
				const username = String(user?.username || '').trim();
				const displayName = String(user?.displayName || username || account).trim();
				return {
					...base,
					mode: 'signed-in',
					line: `已登录：${displayName}${username ? `（${username}）` : ''}@ ${url}`,
				};
			}
			if (phase === 'change') {
				return { ...base, mode: 'change', line: '首次登录，请先设置新密码' };
			}
			return {
				...base,
				mode: 'signed-out',
				line: phase === 'expired' ? '登录已过期，请重新登录' : '',
			};
		};

		/** 登录成功后只管服务地址与账号显示名；仅远程开关由开关自己写。 */
		const remoteKbConfigOps = (current, next, keys = ['remoteUrl', 'remoteAccount']) => {
			const before = current && typeof current === 'object' ? current : {};
			const after = next && typeof next === 'object' ? next : {};
			const ops = [];
			for (const key of keys) {
				const value = after[key] ?? '';
				if ((before[key] ?? '') !== value) ops.push({ op: 'set', path: [key], value });
			}
			return ops;
		};

		const RemoteKbConfigPage = (props) => {
			const form = props?.form;
			const snapshot = form && typeof form === 'object' ? form.state : undefined;
			const value = snapshot && typeof snapshot.value === 'object' && snapshot.value !== null ? snapshot.value : {};
			const formStatus = typeof snapshot?.status === 'string' ? snapshot.status : 'ready';
			const writable = snapshot?.writable !== false;
			const baseline = {
				remoteUrl: typeof value.remoteUrl === 'string' ? value.remoteUrl : '',
				remoteAccount: typeof value.remoteAccount === 'string' ? value.remoteAccount : '',
				remoteOnly: value.remoteOnly === true,
			};
			const [server, setServer] = useState(props?.initialServer ?? null);
			const [loadError, setLoadError] = useState('');
			const [busy, setBusy] = useState('');
			const [notice, setNotice] = useState(null);
			const [url, setUrl] = useState(baseline.remoteUrl);
			const [username, setUsername] = useState('');
			const [password, setPassword] = useState('');
			const [remoteOnlyDraft, setRemoteOnlyDraft] = useState(baseline.remoteOnly);
			const [showLoginFields, setShowLoginFields] = useState(false);
			const [showChange, setShowChange] = useState(false);
			const [currentPassword, setCurrentPassword] = useState('');
			const [newPassword, setNewPassword] = useState('');
			const [confirmPassword, setConfirmPassword] = useState('');
			const [pending, setPending] = useState(null);
			const aliveRef = useRef(true);

			const showNotice = (kind, text) => setNotice({ kind, text });
			const failFrom = (error) => {
				const text = error instanceof Error ? error.message : remoteKbErrorText(error);
				showNotice('error', text);
			};

			const applyServer = (payload, { syncUrl = false } = {}) => {
				if (!payload || payload.ok === false) {
					const text = payload ? remoteKbErrorText(payload.error) : '取不到远程知识源状态';
					if (payload && payload.state) {
						setServer({ state: payload.state, config: payload.config });
						setLoadError('');
					} else {
						setLoadError(text);
					}
					return false;
				}
				const next = { state: payload.state, config: payload.config };
				setServer(next);
				setLoadError('');
				const nextUrl = String(payload.config?.remoteUrl || payload.state?.url || '').trim();
				if (syncUrl) setUrl((current) => current || nextUrl);
				const nextUsername = String(payload.state?.user?.username || '').trim();
				if (nextUsername) setUsername(nextUsername);
				return true;
			};

			const loadState = async () => {
				try {
					const payload = await remoteKbRequest('state');
					if (aliveRef.current) applyServer(payload, { syncUrl: true });
				} catch (error) {
					if (aliveRef.current) {
						setLoadError(error instanceof Error ? error.message : '取不到远程知识源状态');
					}
				}
			};

			useEffect(() => {
				aliveRef.current = true;
				void loadState();
				return () => {
					aliveRef.current = false;
				};
			}, []);

			useEffect(() => {
				setRemoteOnlyDraft(baseline.remoteOnly);
			}, [baseline.remoteOnly]);

			const persistConfig = async (next, keys) => {
				if (!form || typeof form.mutate !== 'function') return true;
				const current = form.state?.value && typeof form.state.value === 'object' ? form.state.value : baseline;
				const ops = remoteKbConfigOps(current, next, keys);
				if (ops.length === 0) return true;
				let accepted = true;
				try {
					accepted = await form.mutate(ops, form.state?.revision);
				} catch {
					accepted = false;
				}
				if (accepted === false) {
					showNotice('error', KB_REMOTE_STALE_TEXT);
					return false;
				}
				return true;
			};

			const testConnection = async () => {
				if (busy !== '') return;
				setBusy('test');
				showNotice(null, '');
				try {
					const currentPhase = server?.state?.state;
					const body = currentPhase === 'user' || currentPhase === 'change'
						? { url: server?.state?.url || url }
						: { url, username, password };
					const payload = await remoteKbRequest('test', body);
					if (payload.ok !== true) {
						showNotice('error', remoteKbErrorText(payload.error));
						return;
					}
					if (payload.initialized === false) {
						showNotice('error', KB_REMOTE_FIXED_ERRORS.KB_NOT_INITIALIZED);
						return;
					}
					const parts = ['连接成功'];
					if (payload.checkedAccount) {
						parts.push(payload.mustChangePassword ? '账号可登录，首次登录需设置新密码' : '账号可登录');
					} else {
						parts.push('服务可用');
					}
					if (payload.user?.displayName) parts.push(`账号：${payload.user.displayName}`);
					showNotice('ok', parts.join('，'));
				} catch (error) {
					failFrom(error);
				} finally {
					setBusy('');
				}
			};

			const completeLogin = async (payload) => {
				applyServer(payload);
				const next = {
					remoteUrl: String(payload.config?.remoteUrl || payload.state?.url || url).trim(),
					remoteAccount: String(payload.config?.remoteAccount || payload.user?.displayName || '').trim(),
				};
				if (next.remoteUrl) setUrl(next.remoteUrl);
				if (payload.user?.username) setUsername(payload.user.username);
				setPassword('');
				setShowLoginFields(false);
				await persistConfig(next, ['remoteUrl', 'remoteAccount']);
			};

			const login = async () => {
				if (busy !== '') return;
				if (!String(url).trim() || !String(username).trim() || !password) {
					showNotice('error', '要填服务地址、账号和密码');
					return;
				}
				setBusy('login');
				showNotice(null, '');
				try {
					const payload = await remoteKbRequest('login', { url, username, password });
					if (payload.ok !== true) {
						applyServer(payload);
						showNotice('error', remoteKbErrorText(payload.error));
						return;
					}
					await completeLogin(payload);
				} catch (error) {
					failFrom(error);
				} finally {
					setBusy('');
				}
			};

			const changePassword = async () => {
				if (busy !== '') return;
				setBusy('change-password');
				showNotice(null, '');
				try {
					const forced = server?.state?.state === 'change';
					const body = forced
						? { newPassword, confirmPassword }
						: { currentPassword, newPassword, confirmPassword };
					const payload = await remoteKbRequest('change-password', body);
					if (payload.ok !== true) {
						applyServer(payload);
						showNotice('error', remoteKbErrorText(payload.error));
						return;
					}
					applyServer(payload);
					setCurrentPassword('');
					setNewPassword('');
					setConfirmPassword('');
					setShowChange(false);
					showNotice('ok', forced ? '新密码已设置，已登录' : '密码已修改');
				} catch (error) {
					failFrom(error);
				} finally {
					setBusy('');
				}
			};

			const logout = async () => {
				setBusy('logout');
				try {
					const payload = await remoteKbRequest('logout', {});
					if (payload.ok !== true) {
						applyServer(payload);
						showNotice('error', remoteKbErrorText(payload.error));
						return;
					}
					applyServer(payload);
					setPassword('');
					setCurrentPassword('');
					setNewPassword('');
					setConfirmPassword('');
					setShowChange(false);
					setShowLoginFields(false);
					showNotice('ok', '已退出登录');
				} catch (error) {
					failFrom(error);
				} finally {
					setBusy('');
				}
			};

			const switchAccount = async () => {
				setBusy('switch');
				try {
					const out = await remoteKbRequest('logout', {});
					if (out.ok !== true) {
						applyServer(out);
						showNotice('error', remoteKbErrorText(out.error));
						return;
					}
					applyServer(out);
					const payload = await remoteKbRequest('login', { url, username, password });
					if (payload.ok !== true) {
						applyServer(payload);
						showNotice('error', remoteKbErrorText(payload.error));
						return;
					}
					await completeLogin(payload);
					showNotice('ok', '已换到新账号或服务');
				} catch (error) {
					failFrom(error);
				} finally {
					setBusy('');
				}
			};

			const confirmPending = async () => {
				const kind = pending?.kind;
				if (!kind || busy !== '') return;
				setPending(null);
				if (kind === 'logout') await logout();
				if (kind === 'switch') await switchAccount();
			};

			const toggleRemoteOnly = async (next) => {
				if (!writable || busy !== '') return;
				setRemoteOnlyDraft(next);
				const accepted = await persistConfig({ remoteOnly: next }, ['remoteOnly']);
				if (!accepted) setRemoteOnlyDraft(baseline.remoteOnly);
			};

			const view = remoteKbView(server);
			const signedIn = view.mode === 'signed-in';
			const changing = view.mode === 'change';
			const disabled = busy !== '' || !writable;
			const field = (id, label, input) => h(
				'div',
				{ style: KB_REMOTE_CSS.field },
				h('label', { htmlFor: id, style: KB_REMOTE_CSS.label }, label),
				input,
			);
			const textInput = (id, valueNow, setter, options = {}) => h('input', {
				id,
				type: options.type || 'text',
				value: valueNow,
				required: true,
				disabled,
				autoComplete: options.autoComplete,
				spellCheck: false,
				style: KB_REMOTE_CSS.input,
				onChange: (event) => setter(event.target.value),
			});
			const button = (label, onClick, style = KB_REMOTE_CSS.ghost, options = {}) => h(
				'button',
				{
					type: options.type || 'button',
					style: disabled ? { ...style, ...KB_REMOTE_CSS.disabled } : style,
					disabled: disabled || options.disabled === true,
					onClick: options.type === 'submit' ? undefined : onClick,
				},
				label,
			);
			const noticeNode = notice && notice.text
				? h(
					'p',
					{
						style: notice.kind === 'error' ? KB_REMOTE_CSS.error : KB_REMOTE_CSS.ok,
						role: notice.kind === 'error' ? 'alert' : 'status',
						'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
					},
					notice.text,
				)
				: null;

			const remoteOnlyNode = h(
				'div',
				{ style: { display: 'grid', gap: '2px' } },
				h(
					'label',
					{ style: KB_REMOTE_CSS.row },
					h('input', {
						type: 'checkbox',
						checked: remoteOnlyDraft,
						disabled,
						onChange: (event) => void toggleRemoteOnly(event.target.checked),
					}),
					'仅远程模式',
				),
				h('p', { style: KB_REMOTE_CSS.hint }, remoteOnlyDraft
					? '只列出和使用远程知识包；本机知识包不删除，关闭后恢复。未配置服务地址时，本机知识包照常可用'
					: '本机知识包照常可用；配置远程知识源并打开开关后，只列出和使用远程知识包'),
			);

			const portalConfirm = pending === null || !KB_REMOTE_CONFIRM[pending.kind]
				? null
				: h(
					'div',
					{ style: KB_REMOTE_CSS.overlay },
					h(
						'div',
						{
							role: 'dialog',
							'aria-modal': 'true',
							'aria-label': KB_REMOTE_CONFIRM[pending.kind].title,
							style: KB_REMOTE_CSS.dialog,
						},
						h('h4', { style: KB_REMOTE_CSS.dialogTitle }, KB_REMOTE_CONFIRM[pending.kind].title),
						h('p', { style: KB_REMOTE_CSS.dialogBody }, KB_REMOTE_CONFIRM[pending.kind].body),
						h(
							'div',
							{ style: { ...KB_REMOTE_CSS.actions, justifyContent: 'flex-end' } },
							h(
								'button',
								{
									type: 'button',
									style: KB_REMOTE_CSS.ghost,
									disabled: busy !== '',
									onClick: () => setPending(null),
								},
								'取消',
							),
							h(
								'button',
								{
									type: 'button',
									style: KB_REMOTE_CSS.primary,
									disabled: busy !== '',
									onClick: () => void confirmPending(),
								},
								KB_REMOTE_CONFIRM[pending.kind].label,
							),
						),
					),
				);
			const withPortal = (node) => {
				if (node === null) return null;
				if (createPortal !== null && typeof document !== 'undefined' && document !== null && document.body) {
					return createPortal(node, document.body);
				}
				return node;
			};

			if (formStatus === 'loading') {
				return h('section', { style: KB_REMOTE_CSS.wrap }, h('p', { style: KB_REMOTE_CSS.hint }, '正在读取插件设置…'));
			}
			if (formStatus === 'unavailable') {
				return h('section', { style: KB_REMOTE_CSS.wrap }, h('p', { style: KB_REMOTE_CSS.hint }, '当前宿主无法读写插件设置。'));
			}
			if (!server && !loadError) {
				return h('section', { style: KB_REMOTE_CSS.wrap }, h('p', { style: KB_REMOTE_CSS.hint }, '正在读取远程知识源状态…'));
			}
			if (!server && loadError) {
				return h(
					'section',
					{ style: KB_REMOTE_CSS.wrap, 'data-seeact-kb-remote': 'error' },
					h('h4', { style: KB_REMOTE_CSS.title }, '远程知识源'),
					h('p', { style: KB_REMOTE_CSS.error, role: 'alert' }, loadError),
					h('button', { type: 'button', style: KB_REMOTE_CSS.ghost, onClick: () => void loadState() }, '重试'),
				);
			}

			const content = [h('h4', { key: 'title', style: KB_REMOTE_CSS.title }, '远程知识源')];
			if (view.line) content.push(h('p', { key: 'line', style: KB_REMOTE_CSS.line }, view.line));
			if (signedIn) {
				content.push(
					h(
						'div',
						{ key: 'signed-actions', style: KB_REMOTE_CSS.actions },
						button('测试连接', () => void testConnection(), KB_REMOTE_CSS.ghost, { disabled: disabled }),
						button(
							showChange ? '取消修改密码' : '修改密码',
							() => {
								setShowChange((previous) => !previous);
								setCurrentPassword('');
								setNewPassword('');
								setConfirmPassword('');
								showNotice(null, '');
							},
							KB_REMOTE_CSS.ghost,
							{ disabled: disabled },
						),
						button('退出登录', () => setPending({ kind: 'logout' }), KB_REMOTE_CSS.ghost, { disabled: disabled }),
						button(
							showLoginFields ? '取消换账号' : '换账号或换服务',
							() => {
								setShowLoginFields((previous) => !previous);
								setPassword('');
								showNotice(null, '');
							},
							KB_REMOTE_CSS.ghost,
							{ disabled: disabled },
						),
					),
				);
				if (view.packs.length === 0) {
					content.push(h('p', { key: 'packs-empty', style: KB_REMOTE_CSS.hint }, `还没有已授权的知识包，${KB_REMOTE_PACKS_EMPTY}`));
				}
				if (showChange) {
					content.push(
						h(
							'form',
							{
								key: 'change-form',
								style: KB_REMOTE_CSS.form,
								onSubmit: (event) => {
									event.preventDefault();
									void changePassword();
								},
							},
							field('seeact-kb-remote-current', '当前密码', textInput('seeact-kb-remote-current', currentPassword, setCurrentPassword, { type: 'password', autoComplete: 'current-password' })),
							field('seeact-kb-remote-new', '新密码', textInput('seeact-kb-remote-new', newPassword, setNewPassword, { type: 'password', autoComplete: 'new-password' })),
							field('seeact-kb-remote-confirm', '再输一次新密码', textInput('seeact-kb-remote-confirm', confirmPassword, setConfirmPassword, { type: 'password', autoComplete: 'new-password' })),
							h('div', { style: KB_REMOTE_CSS.actions }, button('保存新密码', undefined, KB_REMOTE_CSS.primary, { type: 'submit', disabled: disabled })),
						),
					);
				}
				if (showLoginFields) {
					content.push(
						h(
							'form',
							{
								key: 'switch-form',
								style: KB_REMOTE_CSS.form,
								onSubmit: (event) => {
									event.preventDefault();
									if (!String(url).trim() || !String(username).trim() || !password) {
										showNotice('error', '要填服务地址、账号和密码');
										return;
									}
									setPending({ kind: 'switch' });
								},
							},
							h('p', { style: KB_REMOTE_CSS.hint }, '换账号或换服务会结束当前会话，提交后需要确认。'),
							field('seeact-kb-switch-url', '服务地址', textInput('seeact-kb-switch-url', url, setUrl, { type: 'url', autoComplete: 'url' })),
							field('seeact-kb-switch-account', '账号', textInput('seeact-kb-switch-account', username, setUsername, { autoComplete: 'username' })),
							field('seeact-kb-switch-password', '密码', textInput('seeact-kb-switch-password', password, setPassword, { type: 'password', autoComplete: 'current-password' })),
							h('div', { style: KB_REMOTE_CSS.actions }, button('登录并更换', undefined, KB_REMOTE_CSS.primary, { type: 'submit', disabled: disabled })),
						),
					);
				}
			} else if (changing) {
				content.push(
					h(
						'form',
						{
							key: 'forced-change-form',
							style: KB_REMOTE_CSS.form,
							onSubmit: (event) => {
								event.preventDefault();
								void changePassword();
							},
						},
						h('p', { style: KB_REMOTE_CSS.hint }, '这个账号首次登录，请先设置新密码。'),
						field('seeact-kb-forced-new', '新密码', textInput('seeact-kb-forced-new', newPassword, setNewPassword, { type: 'password', autoComplete: 'new-password' })),
						field('seeact-kb-forced-confirm', '再输一次新密码', textInput('seeact-kb-forced-confirm', confirmPassword, setConfirmPassword, { type: 'password', autoComplete: 'new-password' })),
						h('div', { style: KB_REMOTE_CSS.actions }, button('设置新密码', undefined, KB_REMOTE_CSS.primary, { type: 'submit', disabled: disabled })),
					),
				);
			} else {
				content.push(
					h(
						'form',
						{
							key: 'login-form',
							style: KB_REMOTE_CSS.form,
							onSubmit: (event) => {
								event.preventDefault();
								void login();
							},
						},
						h('p', { style: KB_REMOTE_CSS.hint }, KB_REMOTE_ACCOUNT_HINT),
						field('seeact-kb-remote-url', '服务地址', textInput('seeact-kb-remote-url', url, setUrl, { type: 'url', autoComplete: 'url' })),
						field('seeact-kb-remote-account', '账号', textInput('seeact-kb-remote-account', username, setUsername, { autoComplete: 'username' })),
						field('seeact-kb-remote-password', '密码', textInput('seeact-kb-remote-password', password, setPassword, { type: 'password', autoComplete: 'current-password' })),
						h(
							'div',
							{ style: KB_REMOTE_CSS.actions },
							button('测试连接', () => void testConnection(), KB_REMOTE_CSS.ghost, { disabled: disabled }),
							button('登录', undefined, KB_REMOTE_CSS.primary, { type: 'submit', disabled: disabled }),
						),
					),
				);
			}
			content.push(h('div', { key: 'remote-only' }, remoteOnlyNode));
			if (noticeNode) content.push(h('div', { key: 'notice' }, noticeNode));

			return h(
				react.Fragment,
				null,
				h(
					'section',
					{
						style: KB_REMOTE_CSS.wrap,
						'data-seeact-kb-remote': view.mode,
						'aria-busy': busy !== '',
					},
					...content,
				),
				portalConfirm === null ? null : withPortal(portalConfirm),
			);
		};

		const apply = (ctx) => {
			// 组合包详情页的「版本」卡：排在宿主「来源信息」之前（那块是 order 90），与宿主自己的版式一致。
			ctx.slots.inject('plugins.detail.section', () =>
				ctx.slots.register({ name: 'plugins.detail.section', id: VERSION_CELL_ID, order: 85 }, VersionSection),
			);
			// 审批卡（0.36.0）：输入框卡片正上方一条通栏（宿主文档：Full-width entries above the composer card）。
			// 槽位拿不到只等于没人能点这张卡 —— 工具照旧可用（宿主会退回「模型在对话里问」）。
			try {
				ctx.slots.inject(APPROVAL_SLOT, () =>
					ctx.slots.register({ name: APPROVAL_SLOT, id: APPROVAL_CELL_ID, order: APPROVAL_ORDER }, ApprovalCard),
				);
			} catch (error) {
				try {
					console.error(`[${PKG}] approval card registration failed:`, error);
				} catch {
					/* 控制台都没了就算了 */
				}
			}
			// PPT 审阅按钮（2.13.0）：输入框下方一排，靠左。挂不上只等于没人能点那颗按钮。
			try {
				ctx.slots.inject(REVIEW_SLOT, () =>
					ctx.slots.register({ name: REVIEW_SLOT, id: REVIEW_CELL_ID, order: REVIEW_ORDER }, ReviewButton),
				);
			} catch (error) {
				try {
					console.error(`[${PKG}] review button registration failed:`, error);
				} catch {
					/* 控制台都没了就算了 */
				}
			}
			// 输入栏左侧的三态控件（2.25.0）：关 / 自动 / 开。挂不上只等于少一个控件，小窗默认照常工作。
			try {
				ctx.slots.inject(MINI_CONTROL_SLOT, () =>
					ctx.slots.register({ name: MINI_CONTROL_SLOT, id: MINI_CONTROL_CELL_ID, order: MINI_CONTROL_ORDER }, MiniWindowControls),
				);
			} catch (error) {
				try {
					console.error(`[${PKG}] mini control registration failed:`, error);
				} catch {
					/* 控制台都没了就算了 */
				}
			}
			// 「知识包」组件行的配置页（账号会话模型）：宿主按 `<包名>#<行 id>` 找页。
			try {
				ctx.slots.inject(KB_REMOTE_ROW_SLOT, () =>
					ctx.slots.register(
						{ name: KB_REMOTE_ROW_SLOT, key: KB_REMOTE_ROW_KEY },
						(props) => (props && props.view === 'summary' ? null : h(RemoteKbConfigPage, { form: props && props.form })),
					),
				);
			} catch (error) {
				try {
					console.error(`[${PKG}] remote kb config page registration failed:`, error);
				} catch {
					/* 控制台都没了就算了 */
				}
			}
			// 小窗输入框 ↔ DSH 输入框（2.26 共享草稿）：只负责把当前会话的草稿桥出去，
			// 挂不上依赖（关掉了会话/输入框组件）就整块不启用，小窗那边会显示未连接。
			try {
				if (typeof ctx.inject === 'function') {
					ctx.inject(INPUT_SYNC_DEPS, (child) => {
						const sessions = child && typeof child.get === 'function' ? child.get('sessions') : (child && child.sessions);
						const conversation = child && typeof child.get === 'function' ? child.get('conversation') : (child && child.conversation);
						if (!sessions || !conversation) return;
						const client = createInputSyncClient({ sessions, conversation });
						let disposed = false;
						const dispose = () => {
							if (disposed) return;
							disposed = true;
							client.stop();
						};
						try {
							if (child && typeof child.effect === 'function') child.effect(() => () => dispose());
							else if (child && typeof child.on === 'function') child.on('dispose', dispose);
						} catch (error) {
							try {
								console.error(`[${PKG}] input sync cleanup failed:`, error);
							} catch {
								/* 控制台都没了就算了 */
							}
						}
						client.start();
					});
				}
			} catch (error) {
				try {
					console.error(`[${PKG}] input sync registration failed:`, error);
				} catch {
					/* 控制台都没了就算了 */
				}
			}
		};

		exports.apply = apply;
		exports.inject = inject;
		// 纯函数透出（供 tools/test-version-client.mjs 做确定性断言，不必渲染 React）。
		exports.__internals = {
			VERSION_API,
			VERSION_CELL_ID,
			formatClock,
			failureText,
			describeVersion,
			PROBLEM_TEXT,
			requestCheck,
			requestUpdate,
			VersionSection,
			// 审批卡（0.36.0）
			APPROVAL_API,
			APPROVAL_CELL_ID,
			APPROVAL_SLOT,
			APPROVAL_ORDER,
			APPROVAL_POLL_MS,
			approvalView,
			requestApprovals,
			requestDecision,
			renderApprovalCard,
			ApprovalCard,
			// PPT 审阅按钮（2.13.0）
			REVIEW_API,
			REVIEW_CELL_ID,
			REVIEW_SLOT,
			REVIEW_ORDER,
			reviewDecks,
			reviewMeta,
			requestDecks,
			uploadReviewPage,
			requestReviewWake,
			REVIEW_SUBMITTED,
			isReviewSubmitted,
			reviewButtonHidden,
			ReviewButton,
			ReviewDialog,
			// 小窗输入框 ↔ DSH 输入框（2.26）
			INPUT_SYNC_API,
			INPUT_SYNC_DEPS,
			createInputSyncClient,
			inputSyncFile,
			inputSyncDescribeAttachments,
			// 输入栏三态控件（2.25.0）
			MINI_CONTROL_API,
			MINI_CONTROL_CELL_ID,
			MINI_CONTROL_SLOT,
			MINI_CONTROL_ORDER,
			MINI_CONTROL_POLL_MS,
			MINI_CONTROL_ACTIONS,
			miniControlView,
			miniControlItems,
			requestMiniControl,
			requestMiniControlAction,
			MiniWindowControls,
			// 「知识包」远程知识源设置页（票 09，账号会话模型）
			KB_REMOTE_API,
			KB_REMOTE_ROW_SLOT,
			KB_REMOTE_ROW_KEY,
			KB_REMOTE_ACCOUNT_HINT,
			KB_REMOTE_PACKS_EMPTY,
			KB_REMOTE_STALE_TEXT,
			KB_REMOTE_CONFIRM,
			KB_REMOTE_FIXED_ERRORS,
			remoteKbErrorText,
			remoteKbRequest,
			remoteKbView,
			remoteKbConfigOps,
			RemoteKbConfigPage,
		};
		return module.exports;
	},
});
