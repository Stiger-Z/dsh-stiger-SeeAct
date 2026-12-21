#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""One delivery gate for /ppt: render -> real layout -> QA -> prose.

The four checks used to be four commands in SKILL.md, which is easy to skip.
This wrapper makes them one command and fails closed: a deck is not deliverable
unless PowerPoint/WPS produced layout.json and QA saw zero overflows/overlaps.

Usage:
    python deliver_check.py deck.json [out.pptx] [--preview DIR]
                                      [--structure-only]

--structure-only exists only for machines without PowerPoint/WPS. It skips the
real layout gate, so the delivery note must say the layout was not checked.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def _run(cmd: list[str], label: str) -> int:
    print(f"[{label}] {' '.join(str(c) for c in cmd)}")
    proc = subprocess.run(
        [str(c) for c in cmd],
        cwd=str(Path.cwd()),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.stdout.strip():
        print(proc.stdout.rstrip())
    if proc.stderr.strip():
        print(proc.stderr.rstrip(), file=sys.stderr)
    return proc.returncode


def _fail(message: str) -> int:
    print(f"\n交付失败：{message}", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="PPT 交付总门禁")
    ap.add_argument("deck", help="deck.json")
    ap.add_argument("out", nargs="?", default=None, help="输出 .pptx；默认与 deck.json 同目录同名")
    ap.add_argument("--preview", default=None, help="预览目录；默认 <out 目录>/预览")
    ap.add_argument("--structure-only", action="store_true",
                    help="没有 PowerPoint/WPS 时的降级：跳过真实版面检查，交付回执必须写明未验版面")
    args = ap.parse_args(argv)

    deck = Path(args.deck).resolve()
    if not deck.is_file():
        return _fail(f"找不到 deck.json：{deck}")
    out = Path(args.out).resolve() if args.out else deck.with_suffix(".pptx")
    out.parent.mkdir(parents=True, exist_ok=True)
    preview = Path(args.preview).resolve() if args.preview else out.parent / "预览"
    text = out.with_suffix(".txt")
    render_json = out.with_suffix(".render.json")
    qa_json = out.with_suffix(".qa.json")

    rc = _run([sys.executable, ROOT / "render_deck.py", deck, out,
               "--dump-text", text], "1/4 渲染")
    if rc != 0:
        return _fail("渲染失败；先修 deck.json 或渲染器，不要往下走")

    if args.structure_only:
        print("\n[warn] --structure-only：跳过 PowerPoint/WPS 真实版面检查；交付时必须写明「未验版面」。")
    else:
        pwsh = shutil.which("pwsh") or shutil.which("powershell")
        if not pwsh:
            return _fail("找不到 pwsh/PowerShell，无法跑 preview.ps1；请装 Office/WPS 后重跑，或显式使用 --structure-only")
        rc = _run([pwsh, "-NoProfile", "-File", ROOT / "preview.ps1",
                   "-Pptx", out, "-Out", preview], "2/4 实测版面")
        if rc != 0:
            return _fail("预览失败；没有 PowerPoint/WPS 或文件打不开。不能假装看过版面")
        layout = preview / "layout.json"
        if not layout.is_file():
            return _fail("预览没有产出 layout.json；不能用渲染器的估算代替真实边界")
        try:
            facts = json.loads(layout.read_text(encoding="utf-8-sig"))
        except Exception as exc:  # noqa: BLE001
            return _fail(f"layout.json 读不了：{exc}")
        if not facts.get("available", False):
            return _fail("preview 报告 available=false；这次没有拿到真实文本框边界")
        issues = facts.get("issues") or []
        if issues:
            for item in issues[:8]:
                print(f"  第 {item.get('page')} 页 {item.get('kind')}: "
                      f"{str(item.get('text', ''))[:36]} {item.get('detail', '')}")
            return _fail(f"实测版面有 {len(issues)} 个问题；先修文字裁切/互撞/出页面，再交付")

    qa_cmd = [sys.executable, ROOT / "qa_deck.py", out, render_json, "--out", qa_json]
    if args.structure_only:
        qa_cmd.append("--allow-no-preview")
    else:
        qa_cmd += ["--preview", preview]
    rc = _run(qa_cmd, "3/4 结构与视觉 QA")
    if rc != 0:
        return _fail("QA 未过；按 .qa.json 的失败项改内容或版式，不要降低门禁")

    rc = _run([sys.executable, ROOT / "check_prose.py", text], "4/4 文案门禁")
    if rc != 0:
        return _fail("文案有硬失败；按 check_prose.py 的「需要修改」逐条改，不要跳过")

    if args.structure_only:
        print("\n结构检查通过（未验版面）：渲染、QA、文案已过；这次没有真实页面边界。")
    else:
        print("\n交付通过：渲染、实测版面、QA、文案四道全过。")
    print(f"PPTX: {out}")
    print(f"QA:   {qa_json}")
    if not args.structure_only:
        print(f"预览: {preview}")
    else:
        print("注意：本次使用 --structure-only，版面未实测。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
