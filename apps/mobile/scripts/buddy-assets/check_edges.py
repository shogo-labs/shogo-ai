#!/usr/bin/env python3
"""Fail if any exported buddy carries a light halo or a scrap of floor.

    check_edges.py <assets/buddy dir> [preset ...]

With presets named, only those are checked (export.sh passes the ones it exported).

A keyed edge that kept the studio backdrop's colour is brighter than the body
just inside it, and shows as a white outline on a dark page. For every frame
of every webp this compares each partly transparent rim pixel with the solid
pixel it borders, and exits non-zero when the rim is on average more than
MAX_RIM_LIFT brighter. It also fails on any light-grey island floating apart
from the buddy at its feet (floor the keyer kept).
"""
import os
import sys

import numpy as np
from PIL import Image, ImageSequence
from scipy import ndimage

MAX_RIM_LIFT = 3.0
MIN_SCRAP_PX = 40
FRAME_STEP = 1


def rim_lift(frame: Image.Image) -> float:
    px = np.asarray(frame.convert("RGBA"), dtype=np.float32)
    alpha = px[..., 3]
    lum = px[..., :3].mean(axis=2)
    solid = alpha == 255
    rim = (alpha > 0) & (alpha < 255)
    if not rim.any() or not solid.any():
        return 0.0
    # each rim pixel against the solid pixel it borders, so a white tail or "!" mark is judged
    # against its own colour, not the orange body's
    iy, ix = ndimage.distance_transform_edt(~solid, return_distances=False, return_indices=True)
    return float((lum[rim] - lum[iy, ix][rim]).mean())


def backdrop_scraps(frame: Image.Image) -> int:
    """Pixels in islands apart from the buddy, down at its feet, that are light backdrop grey:
    floor or shadow the keyer kept, which show as white slabs under a jumping buddy. Marks
    higher up (a popped-off antenna ball, "!" lines) and coloured confetti do not count."""
    px = np.asarray(frame.convert("RGBA"), dtype=np.int16)
    parts, n = ndimage.label(px[..., 3] > 64)
    if n < 2:
        return 0
    idx = np.arange(1, n + 1)
    sizes = ndimage.sum(np.ones_like(parts), parts, idx)
    body = idx[sizes.argmax()]
    boxes = ndimage.find_objects(parts)
    top, bottom = boxes[body - 1][0].start, boxes[body - 1][0].stop
    tops = np.array([b[0].start for b in boxes])
    rgb = px[..., :3]
    sat = ndimage.mean(rgb.max(axis=2) - rgb.min(axis=2), parts, idx)
    val = ndimage.mean(rgb.max(axis=2), parts, idx)
    scrap = ((idx != body) & (tops >= bottom - (bottom - top) * 0.15) & (sizes >= MIN_SCRAP_PX)
             & (sat < 30) & (val >= 170) & (val <= 245))
    return int(sizes[scrap].sum())


def leg_gap_pocket(frame: Image.Image) -> int:
    """Pixels of the largest solid, backdrop-white patch in the feet band: the gap between the
    legs filled in as body (SHO-646). Glossy highlights on the legs are warm and small; a
    filled gap is neutral and a solid block. Scaled to the frame, so it holds at any size."""
    px = np.asarray(frame.convert("RGBA"), dtype=np.int16)
    alpha = px[..., 3]
    rows = np.flatnonzero((alpha > 64).any(axis=1))
    if not rows.size:
        return 0
    top, bottom = rows[0], rows[-1]
    cols = np.flatnonzero((alpha > 64).any(axis=0))
    left, right = cols[0], cols[-1]
    rgb = px[..., :3]
    sat = rgb.max(axis=2) - rgb.min(axis=2)
    val = rgb.max(axis=2)
    white = (alpha > 200) & (sat < 28) & (val > 200)
    white[: int(bottom - (bottom - top) * 0.22)] = False
    parts, n = ndimage.label(white)
    if not n:
        return 0
    limit = max(MIN_SCRAP_PX, frame.width * frame.height // 10000)
    center = (left + right + 1) / 2
    half_gap = (right - left + 1) * 0.15
    for label, box in enumerate(ndimage.find_objects(parts), start=1):
        size = int((parts == label).sum())
        patch_center = (box[1].start + box[1].stop) / 2
        if size >= limit and abs(patch_center - center) <= half_gap:
            return size
    return 0


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("usage: check_edges.py <assets/buddy dir> [preset ...]")
    root = sys.argv[1]
    only = set(sys.argv[2:])
    failures, checked = [], 0
    for preset in sorted(os.listdir(root)):
        if only and preset not in only:
            continue
        folder = os.path.join(root, preset)
        if not os.path.isdir(folder):
            continue
        for name in sorted(os.listdir(folder)):
            if not name.endswith(".webp"):
                continue
            with Image.open(os.path.join(folder, name)) as im:
                for i, frame in enumerate(ImageSequence.Iterator(im)):
                    if i % FRAME_STEP:
                        continue
                    checked += 1
                    lift = rim_lift(frame)
                    if lift > MAX_RIM_LIFT:
                        failures.append(f"{preset}/{name} frame {i}: rim {lift:+.1f} brighter than the body")
                    scraps = backdrop_scraps(frame)
                    if scraps:
                        failures.append(f"{preset}/{name} frame {i}: {scraps} px of backdrop floating apart from the buddy")
                    pocket = leg_gap_pocket(frame)
                    if pocket:
                        failures.append(f"{preset}/{name} frame {i}: {pocket} px white patch between the legs")
    for line in failures:
        print(line, file=sys.stderr)
    if failures:
        raise SystemExit(f"{len(failures)} problems in {checked} frames (halo limit +{MAX_RIM_LIFT:.0f}, no backdrop islands, no white between the legs)")
    print(f"edges clean: {checked} frames, no rim more than +{MAX_RIM_LIFT:.0f} brighter than the body, no backdrop islands, no white between the legs")


if __name__ == "__main__":
    main()
