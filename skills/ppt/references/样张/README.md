# 审美锚点：先看几张好稿，再动手写 deck.json

这不是模板库，也不是素材库。**它是拍板用的参照**：写 deck.json 之前先看一遍，
让自己的密度、字号、颜色、边距往这几张上靠；出完样张再拿回来对照。

## 怎么用

1. 动手前读这张目录（4 张基线 + 2 张变体对照 + 1 张视觉四档 + 2 张设计四套），心里过一遍：
   一页有多少字、标题多大、留白多宽、强调色用几次。
2. 写 deck.json，跑 `sample_deck.py` 出样张。
3. 样张和锚点对照。差得远就改 deck.json 的选页/字数/`layout`/`vibe`，
   **不要改锚点去迁就自己**。

## 目录约定

| 前缀 | 放什么 |
| --- | --- |
| `cover-*` | 封面：标题放多大、色块放哪一侧、年份怎么摆 |
| `section-*` | 章节页：编号字号、深底还是浅底、要不要一句说明 |
| `body-*` | 正文页：条目密度、卡片的栏数、表格的线 |
| `变体对比.png` | 本渲染器全部 `layout` 变体，一格一个，标了名字（`sample_deck.py` 产物） |
| `骨架对照.png` | 同一批页去色后的样子，只看版式轮廓。**选变体先看这张**：去色还分不开 = 没换版式 |
| `视觉四档.png` | 同一份 deck 的 `vibe` 四档（素/带/卡/伟），行首标档名。**选密度看这张** |
| `设计四套.png` | 四套设计语言（咨询/提案/发布会/数据），版式与配色都不同。**第一次给人选版式看这张** |
| `设计四套-换配色.png` | 同一批页换成提案配色后的样子。用来证明「版式 × 配色」可交叉、换色不动骨架 |

## 自带的 9 张是什么

4 张基线从 `examples\annual-report.deck.json` 渲出来，代表**当前渲染器的默认水准**
（`cover-year` / `section-split` / `body-bullets-aside` / `body-comparison`）；
`变体对比.png` 与 `骨架对照.png` 是全部 `layout` 变体的全景图（彩色一份、去色一份）；
`视觉四档.png` 是 `vibe` 四档的对照（素/带/卡/伟，每档只比上一档多一层装饰）；
`设计四套.png` 与 `设计四套-换配色.png` 是 `meta.design` 四套设计语言，以及同一批版式换配色后的组合效果。
它们会随渲染器改动过时，重跑即可：

```powershell
python "<技能目录>\scripts\sample_deck.py" "<任意 deck.json>" "<输出目录>"
python "<技能目录>\scripts\sample_deck.py" "<任意 deck.json>" "<输出目录>" --vibes
python "<技能目录>\scripts\sample_deck.py" "<任意 deck.json>" "<输出目录>" --designs
python "<技能目录>\scripts\sample_deck.py" "<任意 deck.json>" "<输出目录>" --designs --palette proposal
```

## 补充方法

用户自己收藏的高级截图放进来即可，**整窗截图、不要裁**，命名按上面的前缀。
一张图只回答一个问题：这张好在哪（密度？留白？配色？），答案写进文件名后面的短词，
比如 `body-consulting-dense.png`、`cover-photo-fullbleed.png`。

真稿的图不要放这里：那是交付物，走 `02、市场推广` 或各项目自己的目录。
