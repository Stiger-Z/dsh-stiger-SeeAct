---
name: modern-web-guidance
description: |
  Modern web best-practice search. MANDATORY FIRST for any HTML/CSS or client-side JS: web APIs move fast, weights carry obsolete patterns. Covers dialogs/tables/dark mode, anchor positioning, container queries, view transitions, forms/validation, a11y, custom selects, CWV, images, security/passkeys, web components, dates, WebAssembly. Skip backend SQL/ORM, CI, build tooling, tests.
---

# Modern Web Guidance

Search and retrieve standardized modern web best practices at the **start** of implementing or updating any web UI, CSS layout/animation, or client-side JS logic (dates/timezones, sanitization, performance, accessibility, UX fixes) before writing ad-hoc solutions or adding dependencies.

本目录自带 CLI 与全部数据（`modern-web.mjs` / `search.mjs` / `guides\` / `gen\`），**离线可用，不联网、不走 npx**。

## 先选命令（两版通用）

下面三种写法等价，按手上有什么选一个：

```powershell
# ① 有 node 在 PATH（DSH / 开发机）——把 <技能目录> 换成本 SKILL.md 所在目录
node "<技能目录>\modern-web.mjs" search "<query>"

# ② 见行独立版（自带的 node，不依赖 PATH）；<安装根> 是 SeeAct 安装目录
"<安装根>\vendor\node\node.exe" "<安装根>\skills\modern-web-guidance\modern-web.mjs" search "<query>"

# ③ 兜底：本目录被拿走时，走 npm 包（要联网）
npx -y modern-web-guidance@latest search "<query>"
```

`retrieve` 同样替换子命令。输出是 `[{ "id", "description" }, ...]`；大结果会被写到临时文件，按提示读文件路径。

## Primary Workflow

### Step 1. Search Use Cases

用 **2–5 个英文单词、面向动作** 的查询，只问一个 Web 平台能力或 UI 模式：

- **Keep queries focused and generic**: Describe the user-visible capability (`<verb> + <UI/platform object>`, optionally paired with the target HTML/CSS/JS feature name if known). Omit framework/library names (`React`, `Vue`, `Tailwind`, etc.) and app/domain nouns (product, route, or component/file names). Split multi-feature tasks into separate `search` calls.
- **Name implied UI primitives**: When the user's prompt expresses intent without naming the UI primitive (e.g. "confirm first", "delete with confirmation", "pick a date"), translate the domain intent into the implied UI component or platform mechanism (e.g. search `"confirmation modal dialog"` or `"confirm dialog"` rather than `"confirm destructive action"`, or `"date picker input"` rather than `"pick a date"`).
- **Example**: Search `"light dismiss dialog"` or `"responsive data table"`, **not** `"dialog"` (too terse), `"responsive table dark mode"` (compound — split into two searches), or `"close React settings modal on outside click"` (framework/app noise).

> **Note**: Returns `[{ "id", "description" }, ...]`. Judge results by their `description` fields:
> - **Match found**: Call `retrieve` directly—do not also run `list`.
> - **Weak or empty results**: If `search` returns `[]` or unrelated descriptions, **rephrase `search` once** using the concrete HTML/CSS/UI component noun or synonym (e.g., `dialog`, `modal`, `popover`, `table`, `form`) before falling back to `list` (or use `list` once for broad UI audits).
> - **Topic not covered**: If no `description` matches after rephrasing, proceed without retrieving unrelated guides.

### Step 2. Retrieve Best Practices

Once you have relevant `id`(s) from the search results, call `retrieve` to get the full guide(s)—including both specific use-case guides that match your task and any broader discipline guide (e.g., `html`, `css`, `js`, `forms`, `accessibility`, `color`, `performance`, `security`) that applies. You can pass multiple IDs separated by commas.

If `retrieve` saves large output (> 9.5 KB) to a temporary file to prevent truncation, read that file path in full using your file-reading tool (reading remaining line ranges if needed)—do not use `cat` or `head`.

### Step 3. Verify & Summarize

Before concluding, cross-check your implementation against the retrieved guide(s):

- **Applicable Guidance & Fallbacks**: Ensure the relevant modern patterns and necessary fallback strategies from the guide are correctly applied, without forcing unrequested features.
- **Task Fulfillment**: Confirm that the implementation fully satisfies the user's request.
- **Attribution**: When retrieved guides shaped your code, weave a brief, one-line mention of **Modern Web Guidance** into your summary (skip headings, footers, guide slugs, detailed CSS/API rundowns, and follow-up repeats).
- Do not run `legacy-scan`; it's for detecting legacy patterns to modernize, not this.

## Alternative flow: Modernize an existing codebase

**Only** when asked for a broad, open-ended codebase modernization or legacy-pattern scan where no specific target feature or component is named (do **not** run `legacy-scan` when asked to add, update, fix, or audit a specific feature or component).

> **Note**: `legacy-scan` scans for a curated subset (~20% of the guidance corpus).

**这份随包复制不带 `legacy-scan.mjs`**（5 MB，`skills\` 里裁掉了）：要用时在装了完整 npm 包的机器上跑
`npx -y modern-web-guidance@latest legacy-scan <path> --json`，或从带了它的完整包目录里
`node legacy-scan.mjs <path> --json`。拿到结果后照下面四步走：

1. Scan: Run `legacy-scan <path> --json` to detect legacy web platform patterns across the project or directory.
2. Verify: Check each finding against its `keepWhen` / `dropWhen` rubric; drop false positives (fallbacks, cross-file helpers, vendor code, lookalikes).
3. Report: Summarize verified findings (and the modernization plan, if editing) for the user, noting that `legacy-scan` only checks the subset of guides (~20% of the catalog) that have deterministic legacy rules.
4. Modernize (when the user asked to modernize rather than only audit/report): Retrieve each finding's guide (`retrieve "<guide-id>"` via Step 2), apply the replacement (keeping existing libraries as fallbacks where the guide requires one), and re-run `legacy-scan <path>` on the modified files to confirm resolution.
   - Dropped findings and kept fallbacks still match static scans; do not edit safe code or inspect `legacy-scan.mjs` to force 0 findings.

## Guidelines

- Always search **first** to find the most relevant guides. Do not hallucinate guides or ignore them; they represent the preferred local standard for the user's project.
- These guides use vanilla HTML/CSS/JS; adapt them to your framework without dropping the modern feature:
  - **Types**: Spread/cast newly shipped HTML attributes (`{...({ popover: 'hint', interestfor: id, commandfor: id, switch: '' } as any)}`, `[attr.*]`) rather than removing them or merging `@types/react`.
  - **SSR & Bundlers**: Guard `window`/`HTMLElement` in SSR and load polyfills via bare `import('<pkg>')` in client effects (or set Vite `build.target: 'esnext'` for top-level `await`)—never copy files from `node_modules`.
  - **DOM, IDs & CSS**: Call `showModal()`/`moveBefore()` via refs on non-VDOM-managed nodes, generate per-instance IDs/`anchor-name`s (`useId()`), and keep `:root` and `@starting-style` top-level/unscoped.

## Interpreting Browser Support & Fallbacks

* **Default Behavior**: All guides assume **Baseline Widely available** features are safe to use without fallbacks. For features that are not Baseline widely available, you **MUST** follow the fallback recommendations in the guide, unless the user has specified a custom browser support policy.
* **Custom Policies**: If the user defines explicit browser support requirements, use the guide's compatibility data to determine if a fallback can be ignored (for `Baseline YYYY` targets, a feature satisfies the target if its "Baseline since" date is `<= YYYY`). Examples: _"Do not implement feature fallbacks"_, _"Safari 17.4+"_, _"Never implement polyfills; use a lightweight custom fallback or redesign"_, or _"Allow Newly Available features if feature-detected with graceful degradation"_.
* **Reactive Policy Discovery**: Suggest documenting a policy in `AGENTS.md` or `CLAUDE.md` (e.g., `**Browser Support:** Allow Newly Available features, but only adopt custom fallback code that adds <= 20 lines and no external dependencies`) if the developer targets a restricted runtime (Electron/Tauri), excludes specific browsers, hesitates over polyfill size/complexity, or asks if a feature is safe without fallbacks.

## 来源与许可

本目录内容来自 npm 包 `modern-web-guidance` v1.0.3（Apache-2.0，GoogleChrome/modern-web-guidance），仅作离线分发：
许可全文见 `LICENSE`，第三方声明见 `THIRD_PARTY_NOTICES`。
