# -*- coding: utf-8 -*-
"""把某个合集手册抽出的图做成「联系表」（缩略图 + 序号），便于一次浏览挑图。
用法: python contact.py K2714 [每行张数] [缩略宽度]
素材目录: 环境变量 UI_DIR 指定（默认为当前目录下的 .work/uia）；
输出: <UI_DIR>/contact-K2714.png
"""
import glob
import os
import sys

from PIL import Image, ImageDraw, ImageFont

U = os.environ.get("UI_DIR") or os.path.join(os.getcwd(), ".work", "uia")
MM = os.path.join(U, "media-manuals")


def main():
    prefix = sys.argv[1]
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 6
    tw = int(sys.argv[3]) if len(sys.argv) > 3 else 300
    files = sorted(glob.glob(os.path.join(MM, prefix + "__*.png")))
    if not files:
        print("no images for", prefix)
        return
    try:
        f = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 16)
    except Exception:
        f = ImageFont.load_default()
    tiles = []
    for p in files:
        try:
            im = Image.open(p).convert("RGB")
        except Exception:
            continue
        sc = tw / im.width
        im = im.resize((tw, max(1, int(im.height * sc))), Image.LANCZOS)
        idx = os.path.basename(p).replace(prefix + "__image", "").replace(".png", "")
        cv = Image.new("RGB", (tw, im.height + 20), "white")
        cv.paste(im, (0, 20))
        ImageDraw.Draw(cv).text((3, 1), "img" + idx, fill=(200, 0, 0), font=f)
        tiles.append(cv)
    rows = (len(tiles) + cols - 1) // cols
    ch = max(t.height for t in tiles)
    sheet = Image.new("RGB", (cols * tw + (cols + 1) * 4, rows * (ch + 4) + 4), (240, 240, 240))
    for i, t in enumerate(tiles):
        r, c = divmod(i, cols)
        sheet.paste(t, (4 + c * (tw + 4), 4 + r * (ch + 4)))
    out = os.path.join(U, "contact-%s.png" % prefix)
    sheet.save(out)
    print(out, sheet.size, len(tiles))


if __name__ == "__main__":
    main()
