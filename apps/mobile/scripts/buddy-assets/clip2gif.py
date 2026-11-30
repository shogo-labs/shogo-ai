#!/usr/bin/env python3
"""MP4 clip -> square-cropped, background-keyed GIF (transparent), GIF on a dark background, animated WebP.

usage: clip2gif.py <in.mp4> <out_dir> <name> [--fps 12] [--size 256] [--dark #18181b] [--crop CX BOTTOM SIDE]
"""
import argparse, os, subprocess, tempfile, glob
import numpy as np
from scipy import ndimage
from PIL import Image, ImageFilter

ap = argparse.ArgumentParser()
ap.add_argument("src"); ap.add_argument("out_dir"); ap.add_argument("name")
ap.add_argument("--fps", type=int, default=12)
ap.add_argument("--size", type=int, default=256)
ap.add_argument("--lossy", type=int, default=40, help="gifsicle lossy level (0 = off)")
ap.add_argument("--plain", action="store_true", help="only <name>.gif on the original backdrop (no keying)")
ap.add_argument("--dark", default="#18181b", help="page colour baked into <name>-dark.gif")
ap.add_argument("--crop", type=int, nargs=3, metavar=("CX", "BOTTOM", "SIDE"),
                help="fixed square crop in source pixels: centre x, bottom y, side")
a = ap.parse_args()
os.makedirs(a.out_dir, exist_ok=True)

tmp = tempfile.mkdtemp()
subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", a.src, "-an",
                "-vf", f"atadenoise=s=9,fps={a.fps}", f"{tmp}/f_%04d.png"], check=True)
frames = [Image.open(p).convert("RGB") for p in sorted(glob.glob(f"{tmp}/f_*.png"))]
# drop the last frame: it duplicates the first (same start/end image) and would stutter the loop
if len(frames) > 2:
    frames = frames[:-1]
W, H = frames[0].size

def bg_rows(im):
    """Backdrop colour of every row, (H, 3), from the frame's left and right edges.

    The studio backdrop brightens toward the floor by ~20 levels, so a single colour sampled
    at the top kept the floor as foreground: white slabs under a jumping buddy. A prop can reach
    one edge (a sparkle in `surprised`), so each row takes whichever side is closer to the
    backdrop overall, and the column is median-smoothed: the gradient is slow, props are not."""
    arr = np.asarray(im, dtype=np.float32)
    left, right = np.median(arr[:, :6], axis=1), np.median(arr[:, -6:], axis=1)
    ref = np.median(np.concatenate([left, right]), axis=0)
    rows = np.where((np.abs(left - ref).max(axis=1) <= np.abs(right - ref).max(axis=1))[:, None], left, right)
    rows = ndimage.median_filter(rows, size=(max(3, arr.shape[0] // 20) | 1, 1), mode="nearest")
    return rows.round().astype(np.int16)

def mask(im, thresh=16):
    """Foreground = everything except background-coloured pixels connected to the frame edge,
    so glossy white highlights and the antenna glow inside the silhouette are kept."""
    arr = np.asarray(im, dtype=np.int16)
    bg = bg_rows(im)[:, None, :]
    diff = np.abs(arr - bg).max(axis=2)
    near_bg = diff <= thresh
    # the grey contact shadow: unsaturated, mid-grey and darker than the backdrop
    sat = arr.max(axis=2) - arr.min(axis=2)
    val = arr.max(axis=2)
    shadow = (sat < 30) & (val > 100) & (val < bg.max(axis=2) + 2)
    # backdrop is what the frame edge reaches through backdrop- or shadow-coloured pixels. Going
    # through the shadow too is what reaches the backdrop between the legs, which the shadow
    # under the feet walls off; walled off, it was filled in as a white patch.
    lab, _ = ndimage.label(near_bg | shadow)
    edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    edge = edge[edge != 0]
    fg = ~np.isin(lab, edge)
    fg &= ~shadow
    fg = ndimage.binary_opening(fg, iterations=1)
    fg = ndimage.binary_fill_holes(fg)
    # islands apart from the buddy, down at its feet, that are grey from shadow-grey up to just
    # above the backdrop are floor and shadow scraps: drop them. Marks anywhere else (sparkles,
    # "!" lines, a popped-off antenna ball) and coloured or black ones stay.
    parts, n = ndimage.label(fg)
    if n > 1:
        idx = np.arange(1, n + 1)
        sizes = ndimage.sum(fg, parts, idx)
        body = idx[sizes.argmax()]
        top, bottom = ndimage.find_objects(parts)[body - 1][0].indices(fg.shape[0])[:2]
        floor_line = bottom - (bottom - top) * 0.15
        tops = np.array([s[0].start for s in ndimage.find_objects(parts)])
        mean_sat = ndimage.mean(sat, parts, idx)
        mean_val = ndimage.mean(val, parts, idx)
        mean_lift = ndimage.mean(val - bg.max(axis=2), parts, idx)
        scrap = ((idx != body) & (tops >= floor_line) & (mean_sat < 30) & (mean_val > 100)
                 & (mean_lift <= thresh * 1.25))
        fg &= ~np.isin(parts, idx[scrap])
    return Image.fromarray((fg * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3))

# union bbox across all frames so hops / tails never get cropped
box = None
for f in frames:
    b = mask(f).getbbox()
    if b:
        box = b if box is None else (min(box[0], b[0]), min(box[1], b[1]), max(box[2], b[2]), max(box[3], b[3]))
if a.crop:
    # fixed square shared by every clip so the buddy keeps the same scale and floor line across states
    cx, bottom, side = a.crop
    sq = (cx - side // 2, bottom - side, cx - side // 2 + side, bottom)
else:
    x0, y0, x1, y1 = box
    side = int(max(x1 - x0, y1 - y0) * 1.08)
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    sq = (cx - side // 2, cy - side // 2, cx - side // 2 + side, cy - side // 2 + side)

def cut(f, size):
    # pad outside the source frame with each row's own backdrop colour, so the padding never
    # reads as foreground and the edge columns stay a clean backdrop sample for bg_rows()
    rows = bg_rows(f)[np.clip(np.arange(sq[1], sq[1] + side), 0, f.height - 1)]
    canvas = Image.fromarray(np.repeat(rows[:, None, :], side, axis=1).astype(np.uint8))
    canvas.paste(f, (-sq[0], -sq[1]))
    return canvas.resize((size, size), Image.LANCZOS)

dur = int(1000 / a.fps)
base = os.path.join(a.out_dir, a.name)

def keyed(f, size):
    """Soft-edged RGBA at the output size. The mask is computed at 2x (>= ~source resolution).

    Edge pixels in the clip are part buddy, part light backdrop. Feathering the mask outward and
    keeping those colours is what drew a light halo on dark pages, so the mask is choked by ~1
    output pixel before it is feathered, and the backdrop is un-blended from every partly
    transparent pixel."""
    big = cut(f, max(size * 2, 256))
    hard = np.asarray(mask(big)) > 127
    choked = Image.fromarray((ndimage.binary_erosion(hard, iterations=2) * 255).astype(np.uint8))
    alpha = np.asarray(choked.filter(ImageFilter.GaussianBlur(1.2)), dtype=np.float32) / 255
    rgb = np.asarray(big, dtype=np.float32)
    bgc = bg_rows(big).astype(np.float32)[:, None, :]
    # observed = a * colour + (1 - a) * backdrop  ->  colour = (observed - (1 - a) * backdrop) / a
    a3 = np.maximum(alpha, 1e-3)[..., None]
    clean = np.clip((rgb - (1 - a3) * bgc) / a3, 0, 255)
    # the un-blend is unstable where alpha is small: take the nearest solid body colour there
    core = ndimage.binary_erosion(hard, iterations=4)
    if core.any():
        iy, ix = ndimage.distance_transform_edt(~core, return_distances=False, return_indices=True)
        faint = alpha < 0.35
        clean[faint] = rgb[iy, ix][faint]
    solid = alpha >= 0.999
    clean[solid] = rgb[solid]
    rgba = np.dstack([clean, alpha * 255]).round().astype(np.uint8)
    return Image.fromarray(rgba).resize((size, size), Image.LANCZOS)

def ff_gif(pngs_dir, out, transparent, dither):
    pal = "palettegen=max_colors=255:stats_mode=full" + (":reserve_transparent=1" if transparent else "")
    use = f"paletteuse=dither={dither}:diff_mode=rectangle" + (":alpha_threshold=128" if transparent else "")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-framerate", str(a.fps), "-i", f"{pngs_dir}/k_%04d.png",
                    "-filter_complex", f"split[a][b];[a]{pal}[p];[b][p]{use}", "-loop", "0", out], check=True)
    gs = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bin", "gifsicle")
    if a.lossy and os.path.exists(gs):
        subprocess.run([gs, "-O3", f"--lossy={a.lossy}", "-b", out], check=True)

if a.plain:
    # original studio backdrop + floor shadow; area outside the source frame is filled with the backdrop colour
    pdir = tempfile.mkdtemp()
    for i, f in enumerate(frames):
        cut(f, a.size).save(f"{pdir}/k_{i:04d}.png")
    ff_gif(pdir, base + ".gif", transparent=False, dither="none")
    print(f"{a.name}: {len(frames)} frames, {a.size}px, default bg, gif={os.path.getsize(base + '.gif') // 1024}KB")
    raise SystemExit(0)

soft = [keyed(f, a.size) for f in frames]
dark = tuple(int(a.dark.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4))
dith = "none" if a.size <= 96 else "bayer:bayer_scale=3"

# 1) transparent GIF (1-bit alpha) for light pages
tdir = tempfile.mkdtemp()
for i, im in enumerate(soft):
    im.save(f"{tdir}/k_{i:04d}.png")
ff_gif(tdir, base + ".gif", transparent=True, dither=dith)

# 2) opaque GIF on the dark page colour: soft edges composited, so no light halo
ddir = tempfile.mkdtemp()
for i, im in enumerate(soft):
    bgim = Image.new("RGBA", im.size, dark + (255,)); bgim.alpha_composite(im)
    bgim.convert("RGB").save(f"{ddir}/k_{i:04d}.png")
ff_gif(ddir, base + "-dark.gif", transparent=False, dither=dith)

# 3) animated WebP with soft alpha (works on any background)
soft[0].save(base + ".webp", save_all=True, append_images=soft[1:], duration=dur, loop=0,
             lossless=False, quality=80, method=6)

kb = lambda ext: os.path.getsize(base + ext) // 1024
print(f"{a.name}: {len(frames)} frames, {a.size}px, gif={kb('.gif')}KB dark={kb('-dark.gif')}KB webp={kb('.webp')}KB")
