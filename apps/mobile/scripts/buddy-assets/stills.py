#!/usr/bin/env python3
"""Derive the two static images every preset needs from its exported loops.

    stills.py <assets/buddy dir>

For each `<preset>/` it reads frame 0 of `idle.webp` and writes:

  still.webp    the resting pose at the loops' own size, for reduced-motion and first paint
  avatar.webp   256x256 head-and-shoulders crop, for lists (team chat, agents)

Frame 0 of `idle` is used because every loop shares one crop and floor line, so
the still lines up with any animation the app swaps in. The avatar crop is a
fixed fraction of the character's own bounds, so every preset is framed the
same way without per-preset hand tuning.
"""
import os
import sys

from PIL import Image

# 256 px so a 48 pt chip is still sharp at 3x (iPhone); 128 px was upscaled there.
AVATAR_SIZE = 256
# The avatar is a head-and-shoulders square: this share of the character's own
# height, hung from the top of its bounds so hats and ears stay in frame.
AVATAR_SIDE = 0.72
AVATAR_TOP_PAD = 0.03


def crop_avatar(still: Image.Image) -> Image.Image:
    bounds = still.getchannel("A").getbbox()
    if not bounds:
        raise SystemExit("still has no visible pixels")
    x0, y0, x1, y1 = bounds
    side = max(1, round((y1 - y0) * AVATAR_SIDE))
    cx = (x0 + x1) // 2
    top = max(0, round(y0 - side * AVATAR_TOP_PAD))
    left = min(max(0, cx - side // 2), still.width - side)
    return still.crop((left, top, left + side, top + side)).resize((AVATAR_SIZE, AVATAR_SIZE), Image.LANCZOS)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: stills.py <assets/buddy dir>")
    root = sys.argv[1]
    presets = sorted(d for d in os.listdir(root) if os.path.isdir(os.path.join(root, d)))
    if not presets:
        raise SystemExit(f"no presets under {root}")
    for preset in presets:
        idle = os.path.join(root, preset, "idle.webp")
        if not os.path.exists(idle):
            raise SystemExit(f"missing {idle}")
        frame = Image.open(idle).convert("RGBA")
        # same size as the loops, so swapping still <-> loop never changes sharpness
        still = frame.copy()
        still.save(os.path.join(root, preset, "still.webp"), lossless=False, quality=88, method=6)
        crop_avatar(still).save(os.path.join(root, preset, "avatar.webp"), lossless=False, quality=85, method=6)
        print(f"{preset}: still {os.path.getsize(os.path.join(root, preset, 'still.webp')) // 1024} KB, "
              f"avatar {os.path.getsize(os.path.join(root, preset, 'avatar.webp')) // 1024} KB")


if __name__ == "__main__":
    main()
