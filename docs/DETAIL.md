# SeeAct

## What it is

SeeAct is a desktop and web UI operation plugin for AI agents. It provides screen perception and interface operation for steps that can only be completed through a graphical interface. The tool surface consists of `see` (screen perception), `act` (Windows desktop operation) and `browser` (browser page operation).

Beyond the tools, the package ships a set of skills and Kingdee knowledge packs: the Kingdee client, the BOS platform, operating manuals, and PPT review and authoring are distilled from field practice; what a first look at an unfamiliar application settles on is recorded as a skill automatically and reused in later sessions.

## What it is for

- **Screen perception (see)**: window or full-screen screenshots, local offline OCR (text and coordinates), template matching, visual change detection and conditional waits; full-resolution single-window capture when small text or exact coordinates matter.
- **Desktop operation (act)**: locate controls via UI Automation and click, type, press keys, scroll, drag or wait; when no control information is available, locate by visible text or coordinates, with coordinate clicks verified against the intended target first. Each action is followed by a check that the interface changed as expected.
- **Browser page operation (browser)**: drive a foreground, visible Edge/Chrome through the browser debugging interface; locate elements by CSS selector, visible text or snapshot id, without screenshots or coordinate guessing. It operates business systems running in a browser and does not perform web search or scraping.
- **Kingdee client (`/kingdee-uia-annotate`)**: a five-step calibration on entering a window (pin the window, calibrate coordinates, check occlusion, probe UIA, confirm focus), with separate locating techniques for the sidebar, function bar and bill body; grid rows into edit mode, F7 lookup selection, required-field prompts and red-box screenshot annotation all follow fixed procedures.
- **BOS platform (`/kingdee-bos-drive`)**: add or change fields, edit extension objects and set control properties in the BOS integration development platform, locating property cells by OCR, dragging with a slow template and covering dialogs with fallbacks, then confirming in the UI through a verification protocol. Creating bill objects or adding fields in bulk uses `T_META_OBJECTTYPE.FKERNELXML` (`/kingdee-bos-bill-build`); deployment package generation and rebuilds use `/kingdee-kdpkg-packaging`.
- **Operating manuals (`/kingdee-manual` + `/manual-shot`)**: one process per chapter and one figure per step, with a mechanical check that the action count and figure count match for every Kingdee step; figures are full-window captures framed by ink coverage, complete with red boxes, numbered callouts and white-background red-border description blocks, then checked by three mechanical gates; a whole manual moves through batch figures, batch verification and reinsertion.
- **PPT (`/ppt` + "Review PPT")**: proceeds through content → copy → layout → compile → revision. Content first: the page count and one claim per page are confirmed and land in `content.md` as the single content source. Copy is written in plain language, every supporting point traceable and every number carrying its basis, and `check_prose.py` must report an empty "needs revision" list before moving on. Layout is done in HTML by default (HTML is the source; pptx is the compile product): the first round produces 4 versions × 3 pages across the density, light/dark, emphasis and typeface axes, compiled into a contact sheet to choose a direction, after which the same sub-agent fills the rest. Compiling goes through `html2pptx.py`, with warnings fixed in the HTML; a revision touches only the target element and recompiles, and `diff_layout.py` proves nothing else moved. Once final, "Review PPT" collects sentence-level comments into `<deck>\_review\feedback.json`, changes only those spots and regenerates the review page; an existing .pptx that keeps its design and changes only text is edited in place, not rebuilt.
- **Knowledge packs**: Kingdee knowledge packs ship with the package (bill lookup, BOS platform and secondary development, client operations, financial period-end, supply chain, manufacturing, retail, messaging, system operations, deployment packages, operating manuals); each pack becomes one `kb-<pack>` skill whose body is the pack index plus a scene index, fetched on demand.
- **Skill accumulation**: accumulation is automatic, with no need to ask for it each time. An unfamiliar application is explored in five tiers (API, named controls, OCR, self-verified coordinates, keyboard, hand to human), stopping at the first hit, and which tier works for which zone is recorded as that application's skill; archiving a session distils a draft automatically. A lifecycle then maintains it: a draft unused for 5 days is dropped, a used one is promoted, one unused for a year is archived, and a same-named draft or archived skill that reappears is reactivated.
- **Boundaries**: enable it only when a step truly requires reading screen pixels or operating a window the agent does not host; work that can be done through MCP, HTTP APIs, the command line or file access should use those channels first. While operating, the screen shows a working frame and a stop hint; press Esc to stop at any time. Irreversible business actions are confirmed by a human before execution; credentials such as passwords never enter the model context.

## How to use it

It is on by default and needs no configuration. The agent calls it when a step requires GUI operation; read-only inspection, screenshots and troubleshooting can also use it directly.

- To take the capability back: adjust the SeeAct enablement level in the plugin settings.
- To stop immediately: press Esc.
- Invoke skills by name: `/kingdee-uia-annotate` (Kingdee client), `/kingdee-bos-drive` (BOS designer), `/kingdee-manual` + `/manual-shot` (operating manuals), `/ppt` (PPT), `/gui-learn-loop` (explore a new application and settle the result as a skill).
- Kingdee queries, document creation, exports and reconciliation go through MCP tools, not SeeAct.

## Common scenarios

- Capturing and annotating Kingdee client screens for operating manuals
- Adding fields or editing extension objects in the BOS designer, then confirming in the UI
- Reviewing a PPT sentence by sentence, revising from the saved comments
- Opening and checking pages in self-drawn ERP, WPF or Electron applications
- Clicking buttons and filling forms in browser-based business systems
- Installers, system dialogs and file pickers that can only be operated by hand
