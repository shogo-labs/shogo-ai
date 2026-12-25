#!/usr/bin/env python3
"""Build the deliverable package: manifest.csv, preview.html and the zips.

usage: python3 tools/build_package.py [--skip-zip]

Reads animations/, stills dirs, source-clips/ (or clips/) and jobs.txt; writes manifest.csv and preview.html at the
package root, then two zips:
  shogo-buddy-complete.zip  everything, incl. source clips and stills (~300 MB)
  shogo-buddy-web.zip       the shippable assets + docs only (~40 MB)
"""
import argparse, csv, glob, os, subprocess, zipfile

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
os.chdir(ROOT)

CLIPS = "source-clips" if os.path.isdir("source-clips") else "clips"

PRESETS = ["classic", "kitty", "fox", "cool", "bunny", "dragon",
           "wizard", "dapper", "party", "snow-day", "dj", "visor-bot", "tilak"]
ANIMS = ["idle", "busy", "needs-you", "celebrate", "uh-oh", "surprised", "love", "sleeping"]
COVERS = {
    "idle": "idle, wink", "busy": "working, thinking", "needs-you": "approval, question",
    "celebrate": "finished, happy, proud", "uh-oh": "error, annoyed",
    "surprised": "surprised, dizzy", "love": "love", "sleeping": "sleeping",
}
START_SRC = {a: "hero" for a in ANIMS}
START_SRC["uh-oh"] = "uhoh"
START_SRC["sleeping"] = "sleeping"


def jobs():
    out = {}
    if os.path.exists("jobs.txt"):
        for line in open("jobs.txt"):
            line = line.strip()
            if not line:
                continue
            key, _, vid = line.partition(" ")
            preset, _, anim = key.partition("/")
            out[(preset, anim)] = vid
    return out


def _ffprobe(path, *args):
    r = subprocess.run(["ffprobe", "-v", "error", *args, "-of", "csv=p=0", path],
                       capture_output=True, text=True, check=True)
    return r.stdout.strip().splitlines()[0]


def probe(path):
    try:
        dur = float(_ffprobe(path, "-show_entries", "format=duration"))
        w, h = _ffprobe(path, "-select_streams", "v:0",
                        "-show_entries", "stream=width,height").split(",")
        return f"{dur:.1f}", f"{w}x{h}"
    except Exception:
        return "", ""


def gif_frames(path):
    from PIL import Image, ImageSequence
    with Image.open(path) as im:
        return sum(1 for _ in ImageSequence.Iterator(im))


def build_manifest():
    j = jobs()
    rows = []
    for p in PRESETS:
        for a in ANIMS:
            gif = f"animations/{p}/{a}.gif"
            clip = f"{CLIPS}/{p}/{a}.mp4"
            dur, res = probe(clip)
            rows.append({
                "preset": p,
                "animation": a,
                "covers_states": COVERS[a],
                "gif": gif,
                "gif_px": "256x256",
                "gif_frames": gif_frames(gif),
                "gif_kb": os.path.getsize(gif) // 1024,
                "start_image": f"stills/frames916/{p}-{START_SRC[a]}.png",
                "clip": f"source-clips/{p}/{a}.mp4",
                "clip_seconds": dur,
                "clip_px": res,
                "clip_job_id": j.get((p, a), "not recorded"),
            })
    with open("manifest.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    print(f"manifest.csv: {len(rows)} rows")


def build_preview():
    cells = "".join(
        f'<figure data-p="{p}"><img src="animations/{p}/{a}.gif" width=128 height=128 loading=lazy>'
        f'<figcaption>{a}</figcaption></figure>' for p in PRESETS for a in ANIMS)
    rows = "".join(
        f'<section><h2>{p}</h2><div class=g>' +
        "".join(f'<figure><img src="animations/{p}/{a}.gif" width=128 height=128 loading=lazy>'
                f'<figcaption>{a}</figcaption></figure>' for a in ANIMS) + "</div></section>"
        for p in PRESETS)
    html = f"""<!doctype html><meta charset=utf-8><title>Shogo buddy — 13 presets x 8 animations</title>
<style>
 body{{margin:0;font:13px/1.4 system-ui,sans-serif;background:#e9e8e6;color:#1c1c1e}}
 header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #d6d3d1;padding:12px 20px;z-index:2}}
 h1{{margin:0 0 6px;font-size:15px}} header p{{margin:0;color:#666}}
 section{{padding:16px 20px;border-bottom:1px solid #d6d3d1}}
 h2{{margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:#444}}
 .g{{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:10px}}
 figure{{margin:0;background:#fff;border:1px solid #d6d3d1;border-radius:10px;padding:6px;text-align:center}}
 figcaption{{font-size:11px;color:#666;margin-top:4px}}
 body.dark{{background:#18181b;color:#eee}} body.dark figure{{background:#232326;border-color:#3f3f46}}
 body.dark header{{background:#111;border-color:#3f3f46;color:#eee}} body.dark h2{{color:#ccc}}
</style>
<header><h1>Shogo buddy — 13 presets × 8 consolidated animations</h1>
<p>256×256 GIFs at 12 fps on the default studio backdrop. <button onclick="document.body.classList.toggle('dark')">toggle page theme</button></p></header>
{rows}"""
    open("preview.html", "w").write(html)
    print("preview.html written")


DOCS = ["manifest.csv", "preview.html", "jobs.txt"]
DOC_MD = ["README.md", "GENERATION.md", "PRESETS.md"]
SHEETS = ["presets_hd_sheet.jpg", "presets_sheet.jpg", "keyframes_sheet.jpg",
          "buddy-animations-sheet.jpg", "buddy-256-sheet.jpg"]


def zip_add(z, src, dst):
    if os.path.isfile(src):
        z.write(src, dst)
    elif os.path.isdir(src):
        for p in sorted(glob.glob(f"{src}/**/*", recursive=True)):
            if os.path.isfile(p):
                z.write(p, os.path.join(dst, os.path.relpath(p, src)))


def build_zips():
    with zipfile.ZipFile("shogo-buddy-complete.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for d in DOC_MD:
            zip_add(z, f"docs/{d}", f"shogo-buddy/{d}")
        for d in DOCS:
            zip_add(z, d, f"shogo-buddy/{d}")
        zip_add(z, "animations", "shogo-buddy/animations")
        zip_add(z, "presets-hd", "shogo-buddy/stills/presets-hd")
        zip_add(z, "presets", "shogo-buddy/stills/presets")
        zip_add(z, "keyframes", "shogo-buddy/stills/keyframes")
        zip_add(z, "frames916", "shogo-buddy/stills/frames916")
        zip_add(z, "ref", "shogo-buddy/stills/ref")
        zip_add(z, "clips", "shogo-buddy/source-clips")
        zip_add(z, "tools", "shogo-buddy/tools")
        zip_add(z, "gifs-64", "shogo-buddy/previous-versions/gifs-64")
        zip_add(z, "gifs-keyed-256", "shogo-buddy/previous-versions/gifs-keyed-256")
        for s in SHEETS:
            zip_add(z, s, f"shogo-buddy/contact-sheets/{s}")
    print("shogo-buddy-complete.zip", os.path.getsize("shogo-buddy-complete.zip") // (1024 * 1024), "MB")

    with zipfile.ZipFile("shogo-buddy-web.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for d in DOC_MD:
            zip_add(z, f"docs/{d}", f"shogo-buddy/{d}")
        for d in DOCS:
            zip_add(z, d, f"shogo-buddy/{d}")
        zip_add(z, "animations", "shogo-buddy/animations")
        zip_add(z, "presets-hd", "shogo-buddy/stills/presets-hd")
        zip_add(z, "tools", "shogo-buddy/tools")
    print("shogo-buddy-web.zip", os.path.getsize("shogo-buddy-web.zip") // (1024 * 1024), "MB")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-zip", action="store_true")
    args = ap.parse_args()
    build_manifest()
    build_preview()
    if not args.skip_zip:
        build_zips()
