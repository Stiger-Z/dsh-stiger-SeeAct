# -*- coding: utf-8 -*-
"""比两份 html2pptx 的 layout.json，报「这一轮改稿动了哪些元素」。

用来证明改一处只动一处：改完 HTML 重编译，拿新旧两份 layout.json 比，
元素数量、每个元素的坐标与尺寸、文字内容逐项对。

    python diff_layout.py 旧.layout.json 新.layout.json
    python diff_layout.py 旧.layout.json 新.layout.json --quiet

退出码：0 = 只有目标元素变了（或完全没变）；1 = 有元素数量变化 / 坐标位移（可能是改稿改崩了）；
        2 = 文件读不了。
"""
import json
import sys


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def flat(doc):
    out = []
    for pi, page in enumerate(doc.get("pages", [])):
        for it in page.get("items", []):
            txt = "".join(r.get("t", "") for r in it.get("runs", []))
            geo = (
                pi + 1,
                it.get("k", "?"),
                round(float(it.get("x", 0)), 1),
                round(float(it.get("y", 0)), 1),
                round(float(it.get("w", 0)), 1),
                round(float(it.get("h", 0)), 1),
            )
            out.append((geo, txt))
    return out


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--")]
    quiet = "--quiet" in argv
    if len(args) != 2:
        print("用法：python diff_layout.py 旧.layout.json 新.layout.json [--quiet]")
        return 2
    try:
        a, b = flat(load(args[0])), flat(load(args[1]))
    except Exception as exc:  # noqa: BLE001
        print(f"读不了 layout.json：{exc}")
        return 2

    print(f"元素：{len(a)} -> {len(b)}")
    if len(a) != len(b):
        print("  元素数量变了。改稿只该改文字或样式；数量变化说明结构被动了，")
        print("  逐页核对是不是误删/误增了块。")
        return 1

    moved, text_only = [], []
    for i, (x, y) in enumerate(zip(a, b)):
        if x[0] != y[0]:
            moved.append((i, x, y))
        elif x[1] != y[1]:
            text_only.append((i, x, y))

    for i, x, y in moved:
        print(f"  位移 #{i}  {x[0]}: {x[1]}  {x[0][2:]}  ->  {y[0][2:]}")
    if not quiet:
        for i, x, y in text_only:
            print(f"  改字 #{i}  {x[0]}: {x[1]!r} -> {y[1]!r}")

    print(f"结论：改字 {len(text_only)} 个，位移 {len(moved)} 个，其余 {len(a) - len(text_only) - len(moved)} 个没动")
    if moved:
        print("  有位移 = 版式跟着动了。如果用户只让改文字，这就是改崩了。")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
