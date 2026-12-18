# -*- coding: utf-8 -*-
"""批量渲染 + 自动校验。

用法：
    python render_batch.py <spec目录> [--no-verify]

- 遍历目录下所有 spec-*.json，逐个调用 render() 出图；
- 对每个 spec 校验：每条 box 的顶边是否真的画上了红框（红像素覆盖率 ≥ 80%）；
- 结尾打印汇总：OK / FAIL 清单。
"""
import glob
import json
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from render import render  # noqa: E402

from PIL import Image  # noqa: E402

RED = (228, 0, 43)


def is_red(p):
    r, g, b = p
    return r > 170 and g < 100 and b < 110


def verify(spec, path):
    im = Image.open(path).convert("RGB")
    px = im.load()
    ox, oy = spec.get("origin", [0, 0])
    results = []
    for b in spec.get("boxes", []):
        x, y, w, h = b["rect"]
        x, y = x - ox, y - oy
        found = 0
        for xx in range(x + 3, x + w - 3):
            hit = False
            for yy in range(y - 3, y + 4):
                if 0 <= xx < im.width and 0 <= yy < im.height and is_red(px[xx, yy]):
                    hit = True
                    break
            if hit:
                found += 1
        total = max(1, w - 6)
        results.append((b.get("num"), found / total))
    return results


def main():
    d = sys.argv[1] if len(sys.argv) > 1 else "."
    do_verify = "--no-verify" not in sys.argv
    specs = sorted(glob.glob(os.path.join(d, "spec-*.json")))
    if not specs:
        print("no spec-*.json found in", d)
        return
    ok_list, fail_list = [], []
    raw_dir = os.path.join(os.path.dirname(d), "..", "截图样例", "_原图")
    raw_dir = os.path.abspath(raw_dir)
    for sp in specs:
        spec = json.load(open(sp, encoding="utf-8"))
        try:
            render(spec)
        except Exception as e:  # noqa: BLE001
            print("RENDER_FAIL", os.path.basename(sp), e)
            fail_list.append(os.path.basename(sp))
            continue
        # 留底干净原图（按输出文件名同样命名）
        try:
            os.makedirs(raw_dir, exist_ok=True)
            name = os.path.basename(spec["out"])
            if os.path.abspath(spec["src"]) != os.path.abspath(os.path.join(raw_dir, name)):
                shutil.copyfile(spec["src"], os.path.join(raw_dir, name))
        except Exception as e:  # noqa: BLE001
            print("RAW_COPY_FAIL", os.path.basename(sp), e)
        if not do_verify:
            ok_list.append(os.path.basename(sp))
            continue
        res = verify(spec, spec["out"])
        bad = [n for n, r in res if r < 0.8]
        line = " ".join(f"#{n}:{r:.0%}" for n, r in res)
        if bad:
            print(f"VERIFY_FAIL {os.path.basename(sp)} -> {line}  bad={bad}")
            fail_list.append(os.path.basename(sp))
        else:
            print(f"VERIFY_OK   {os.path.basename(sp)} -> {line}")
            ok_list.append(os.path.basename(sp))
    print()
    print(f"SUMMARY ok={len(ok_list)} fail={len(fail_list)}")
    if fail_list:
        print("FAILED:", ", ".join(fail_list))


if __name__ == "__main__":
    main()
