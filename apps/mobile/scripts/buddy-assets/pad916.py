#!/usr/bin/env python3
"""Pad a 2:3 still to the 9:16 portrait frame Gemini Omni accepts, by extending the backdrop.

usage: pad916.py <in.png> <out.png> [--height 1820]

Bands above and below the source are filled per-column from that column's edge pixel, so the
studio backdrop continues seamlessly instead of showing a hard seam. Output keeps the source
width (1024) and is 1024x1820 by default, i.e. 9:16.
"""
import argparse
import numpy as np
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument("src")
ap.add_argument("dst")
ap.add_argument("--height", type=int, default=1820)
a = ap.parse_args()

im = Image.open(a.src).convert("RGB")
w, h = im.size
out_h = max(a.height, h)
arr = np.asarray(im)

top = (out_h - h) // 2
bottom = out_h - h - top

out = np.empty((out_h, w, 3), dtype=arr.dtype)
out[top:top + h] = arr
out[:top] = arr[0:1, :, :]
out[top + h:] = arr[-1:, :, :]

Image.fromarray(out).save(a.dst)
print(f"{a.dst}: {w}x{out_h} (pad {top}px top, {bottom}px bottom)")
