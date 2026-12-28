#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""操作手册交稿自检（kingdee-manual 技能）。

用法：
    python check_manual.py "<章文件.docx>" ["<另一章.docx>" ...]

对每份 docx 跑一组可判定的断言（对应《02-操作手册编写规范》F3/F4/F9 与《16-铺章作业标准》§5）。
全部 PASS → exit 0；有 FAIL → exit 1（可直接当交稿闸门）。

脚本查不出来的：红框是否切字、说明项是否压原文、图内状态是否与正文一致 —— 这三项仍要人眼过。
"""
import re
import sys
from pathlib import Path

import docx
from docx.oxml.ns import qn

BAN_WORDS = [
    "必录项", "做到哪一步", "完成状态", "附件与输出", "（他方系统）", "※",
    "重点字段标红", "待补图", "审核中", "待审", "非财务应付", "落库", "二次开发",
]
HEAD6 = ["部门/岗位", "所属系统", "活动编号", "操作路径", "信息来源", "活动说明"]  # F3.6／J-39（默认六行，活动编号要写）
BAN_TP = ["实施方", "本节点由", "待××系统补齐"]  # F5.3：他方节点不写边界句
BILL_NO = re.compile(r"[A-Z]{2,6}[_\-]?\d{6,}")
IMG_W_CM = 14.92
IMG_W_TOL = 1.0


def _toc_has_one_level(document):
    try:
        body = document.element.body.xml
    except Exception:
        return False
    return 'TOC \\o "1-1"' in body or 'TOC \\o \\"1-1\\"' in body


def check_file(path):
    rows = []

    def add(name, ok, detail=""):
        rows.append((name, None if ok is None else bool(ok), detail))

    p = Path(path)
    try:
        d = docx.Document(str(p))
    except Exception as exc:  # noqa: BLE001
        return p, [("打开 docx", False, str(exc))]

    paras = [x.text.strip() for x in d.paragraphs]
    text = "\n".join(paras)

    # 1 禁词
    hits = {w: text.count(w) for w in BAN_WORDS if text.count(w)}
    add("13 个禁词 = 0", not hits, "、".join(f"{k}×{v}" for k, v in hits.items()))

    # 2 附录 / 速查表
    n_app, n_quick = text.count("附录"), text.count("速查表")
    add("附录 / 速查表 = 0", n_app == 0 and n_quick == 0, f"附录×{n_app} 速查表×{n_quick}")

    # 3 动作行 = 操作：
    acts = sum(1 for x in paras if re.match(r"^\d+）", x))
    ops = sum(1 for x in paras if x.startswith("操作："))
    add("动作行 = 操作：行", acts == ops and acts > 0, f"动作 {acts} / 操作 {ops}")

    # 4 图题 = 图片数
    caps = text.count("图：")
    imgs = len(d.inline_shapes)
    add("图题数 = 图片数", caps == imgs, f"图题 {caps} / 图片 {imgs}")

    # 4b 每个「金蝶」步骤：动作数 = 图数（F4.1 续 —— 一个 N）＝一个界面动作＝一张图）
    #    他方系统步骤（OA / SRM / 资金 / 网银 / 税务）不出图，不参与判。
    steps, ch = [], ""
    for x in d.paragraphs:
        st = x.style.name or ""
        t = x.text.strip()
        if st == "Heading 1":
            m = re.match(r"^(\d{1,2})", t)
            ch = m.group(1) if m else ch
            steps.append(None)
            continue
        if st == "Heading 3" and t:
            steps.append({"ch": ch, "name": t, "sys": "", "acts": 0, "imgs": 0})
            continue
        if not steps or steps[-1] is None:
            continue
        s = steps[-1]
        if t.startswith("所属系统："):
            s["sys"] = t.split("：", 1)[1].strip()
        if re.match(r"^\d+）", t):
            s["acts"] += 1
        s["imgs"] += len(x._p.findall(".//" + qn("w:drawing"))) + len(x._p.findall(".//" + qn("w:pict")))
    steps = [s for s in steps if s]
    jin = [s for s in steps if "金蝶" in s["sys"]]
    need = [s for s in jin if s["acts"] > s["imgs"]]
    miss = sum(s["acts"] - s["imgs"] for s in need)
    head = "；".join(f"第{s['ch']}章 {s['name'][:12]} 动作{s['acts']}/图{s['imgs']}" for s in need[:5])
    add("每个金蝶步骤 动作数 = 图数（F4.1 续）", not need,
        (f"缺图 {len(need)} 步 / {miss} 张 —— " + head + (" …" if len(need) > 5 else ""))
        if need else f"金蝶步骤 {len(jin)} 个，动作与图全部相符")

    # 5 六行头齐全；第 1 章基础资料不写 `活动编号`（J-30 已登记特殊情况），其余五项应与步骤数等数
    counts = {k: sum(1 for x in paras if x.startswith(k)) for k in HEAD6}
    h3 = [x for x in d.paragraphs if x.style.name == "Heading 3" and x.text.strip()]
    # 第 1 章（基础资料）下的步骤数
    ch1_steps, chap = 0, 0
    for x in d.paragraphs:
        if x.style.name == "Heading 1":  # noqa: SIM102
            m = re.match(r"^(\d{1,2})", x.text.strip())
            chap = int(m.group(1)) if m else 0
        elif x.style.name == "Heading 3" and chap == 1 and x.text.strip():
            ch1_steps += 1
    five = [v for k, v in counts.items() if k != "活动编号"]
    same = len(set(five)) == 1 and five[0] > 0 and counts["活动编号"] == five[0] - ch1_steps
    add("六行头齐全且等数", same,
        " ".join(f"{k}={v}" for k, v in counts.items()) + f"（第 1 章 {ch1_steps} 步不写编号）")
    add("六行头数 = 步骤数", five[0] == len(h3), f"{five[0]} / H3 {len(h3)}")
    add("活动编号 行数 = 非基础资料步骤数", counts["活动编号"] == len(h3) - ch1_steps,
        f"{counts['活动编号']} / {len(h3) - ch1_steps}")

    # 5c 他方节点不写边界句（F5.3／J-36）
    tp_hits = {w: text.count(w) for w in BAN_TP if text.count(w)}
    add("他方边界句 = 0", not tp_hits, "、".join(f"{k}×{v}" for k, v in tp_hits.items()))

    # 6 正文 / 图题里的具体单据编号
    nos = BILL_NO.findall(text)
    add("正文/图题 单据编号 = 0", not nos, "、".join(nos[:5]))

    # 7 路径符号：不许混用半角 ->
    arrow = text.count("->")
    add("半角 -> = 0（只许全角 －>）", arrow == 0, f"×{arrow}")

    # 8 图宽
    widths = sorted({round(s.width.cm, 2) for s in d.inline_shapes if s.width})
    bad_w = [w for w in widths if abs(w - IMG_W_CM) > IMG_W_TOL]
    add(f"图宽 = {IMG_W_CM}±{IMG_W_TOL} cm", not bad_w, f"实测 {widths}")

    # 9 页眉页脚
    hdr = d.sections[0].header.paragraphs[0].text if d.sections[0].header.paragraphs else ""
    ftr = d.sections[0].footer.paragraphs[0].text if d.sections[0].footer.paragraphs else ""
    add("页眉页脚为空", not hdr.strip() and not ftr.strip(), f"页眉 {hdr!r} 页脚 {ftr!r}")

    # 10 章标题格式
    h1 = [x.text.strip() for x in d.paragraphs if x.style.name == "Heading 1" and x.text.strip()]
    bad_h1 = [t for t in h1 if not re.match(r"^\d+\s{2,}\S", t)]
    add("章标题形如「4  应付款管理流程」", h1 and not bad_h1, "、".join(bad_h1[:3]) or f"{len(h1)} 个")

    # 11 文件名（整册不适用 → 只提示）
    name_ok = bool(re.match(r"^\d+-第\d+章", p.name))
    add("文件名 NN-第N章 xxx.docx（单章才判）", None if len(h1) > 1 else name_ok, p.name)

    # 12 目录域（单章没有 TOC 属正常 → 只提示）
    add("目录域 TOC \\o \"1-1\"（整册才有）", True if _toc_has_one_level(d) else None,
        "有" if _toc_has_one_level(d) else "无（单章可缺）")

    return p, rows


def main(argv):
    if not argv:
        print("用法: python check_manual.py <docx> [更多 docx]")
        return 2
    failed = 0
    for path in argv:
        p, rows = check_file(path)
        print(f"\n== {p.name}")
        for name, ok, detail in rows:
            flag = "PASS" if ok is True else ("WARN" if ok is None else "FAIL")
            if ok is False:
                failed += 1
            line = f"  [{flag}] {name}"
            if detail:
                line += f"  —  {detail}"
            print(line)
    print(f"\n合计 FAIL {failed} 项")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
