#!/usr/bin/env python3
"""Contact sheet of GIF frames on light and dark backgrounds, at 3x nearest-neighbour zoom.
usage: review_sheet.py out.png a.gif [b.gif ...]"""
import sys
from PIL import Image, ImageSequence, ImageDraw

out, gifs = sys.argv[1], sys.argv[2:]
N, Z = 8, 3
rows = []
for g in gifs:
    fr = [f.convert("RGBA") for f in ImageSequence.Iterator(Image.open(g))]
    sel = [fr[int(i * len(fr) / N)] for i in range(N)]
    s = sel[0].size[0] * Z
    for bgc in [(255, 255, 255), (24, 24, 27)]:
        row = Image.new("RGB", (N * s + 140, s), bgc)
        ImageDraw.Draw(row).text((6, 6), g.split("/")[-2] + "/" + g.split("/")[-1][:-4],
                                 fill=(128, 128, 128))
        for i, f in enumerate(sel):
            b = Image.new("RGBA", f.size, bgc + (255,)); b.alpha_composite(f)
            row.paste(b.convert("RGB").resize((s, s), Image.NEAREST), (140 + i * s, 0))
        rows.append(row)
sheet = Image.new("RGB", (rows[0].width, sum(r.height for r in rows)))
y = 0
for r in rows:
    sheet.paste(r, (0, y)); y += r.height
sheet.save(out)
