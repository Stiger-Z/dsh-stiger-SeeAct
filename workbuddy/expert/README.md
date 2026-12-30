# 金蝶云星空 BOS 运维专家（SeeAct）

> 付费专家包 · 依赖连接器 `seeact-desktop`（见行（SeeAct）金蝶云星空桌面自动化）· 仅支持 Windows + WorkBuddy 本地任务「这台电脑」。

## 这个专家做什么

面向金蝶云星空（Kingdee Cloud Galaxy）实施方与 IT 管理员，提供三件事：

1. **BOS 加字段 / 建单**：在 BOS 集成开发平台里给已有单据成批加字段，或新建单据对象（优先用 FKERNELXML 元数据模板替换，GUI 驱动兜底；改完要验证画布与元数据）。
2. **客户端现场操作与排障**：在金蝶云星空 Windows 客户端里看屏、点准、录单、F7 选值、必录提示、弹窗排障。
3. **操作手册出册**：写客户 ERP 操作手册，截整窗图、画红框角标与说明块，并按机检口径出册（一步一图、动作数＝图数等）。

## 包内结构

```
kingdee-bos-ops-expert/
├── .codebuddy-plugin/plugin.json
├── agents/kingdee-ops.md
├── avatars/expert.png
├── skills/
│   ├── kingdee-bos-build/SKILL.md        # BOS 加字段与建单
│   ├── kingdee-client-ops/SKILL.md       # 客户端现场操作与排障
│   └── kingdee-manual-book/SKILL.md      # 操作手册出册（截图与机检）
└── README.md
```

## 依赖的连接器

`plugin.json` 声明 `dependencies.connectors: ["seeact-desktop"]`。用户在 WorkBuddy 召唤本专家时，会弹出内联连接引导卡片，指向「见行（SeeAct）金蝶云星空桌面自动化」连接器；连接完成后进入对话。

连接器提供的工具：

- 桌面：`see` / `act` / `browser` / `routine`（看屏、操作本机 Windows 桌面应用与网页）。
- 金蝶只读：`whoami` / `query_metadata` / `query_bill` / `query_bill_json` / `view_bill`。

金蝶凭据（服务地址、账套 Id、用户名、登录口令，可选应用 Id 与应用密钥）由用户在连接器的「连接 / 配置」表单里自行填写，只保存在本机 `~/.workbuddy` 下；**连接器没有金蝶写接口**，本专家包内也不含任何真实凭据。

## 边界与安全口径

- **仅 Windows 本机**：不承诺 macOS / Linux / 云电脑。
- **金蝶只读**：查单据、查字段、看单用只读工具；保存 / 提交 / 审核 / 删除 / 下推与 BOS 保存、客户端录单等写操作都走本机界面，且**先经用户明确确认**再做。
- **三条硬禁**：退出类确认框永不按 Enter；永不为「重置」结束别人的客户端进程；业务单据用户明确要求才保存 / 提交 / 审核，没要求不主动动数据。
- 本专家只包含上面的 3 个技能；不包含其他与金蝶实施运维无关的技能或内容。

## 版本

- 专家版本：1.0.0
- 作者：AI见行
- 许可证：MIT
