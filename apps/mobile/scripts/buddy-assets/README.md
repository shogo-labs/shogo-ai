# Buddy assets

The 13 rendered Shogo buddies live in `apps/mobile/assets/buddy/<preset>/`:

| File | What it is |
|---|---|
| `<anim>.webp` | one of the 8 loops (`idle busy needs-you celebrate uh-oh surprised love sleeping`), transparent, 12 fps: 1080 px for `classic`, 512 px for the other presets |
| `still.webp` | the resting pose (frame 0 of `idle`, same size as the loops), for reduced motion and first paint |
| `avatar.webp` | 256 px head-and-shoulders crop, for list avatars (never animated) |

`lib/buddy-assets.ts` maps them to `require()`s, because Metro needs a literal
path per file. `lib/__tests__/buddy-assets.test.ts` fails if a preset × anim is
missing, if the map and the folder disagree, if the main buddy (`classic`, 1080 px)
passes **14 MB** (it is about 11 MB) or the other presets pass **65 MB** together
(they measure 65 MiB against the 65 MiB ceiling — tilak was exported at 9 fps to fit).

Only `classic` is exported at 1080 px (SHO-646): it is the buddy the app and shogo.ai
show large, so it is upscaled 4× with Real-ESRGAN and keyed at the 2080 px crop. The
other presets are exported the same way at 512 px: shogo.ai draws them on a 150 px
picker stage, which an iPhone (3×) renders at 450 px, so the old 256 px export was
stretched ~1.8× and looked pixelated in Safari. Avatars are 256 px for the same reason
(48 px chips × 3). The test also fails if a loop, still or avatar drops below those sizes.

## Re-exporting

The source clips are not in this repo (the package is 213 MB). Get
`shogo-buddy-complete.zip` from Shogo, unzip it, then:

The clips are 360p (360×640), so each frame is upscaled 4× with Real-ESRGAN before
keying. Download `realesrgan-ncnn-vulkan-20220424-macos.zip` from the
[v0.2.5.0 release](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0), unzip it
(the binary needs its `models/` folder next to it), then:

```bash
rm -rf apps/mobile/assets/buddy/classic   # existing clips are skipped
SR=<unzipped>/realesrgan-ncnn-vulkan ./apps/mobile/scripts/buddy-assets/export.sh <unzipped>/source-clips apps/mobile/assets/buddy
# PRESETS="fox kitty" SIZE=512 ... re-exports other presets instead
python3 apps/mobile/scripts/buddy-assets/stills.py apps/mobile/assets/buddy   # after changing the crop
```

One clip takes 1–2 minutes (GPU upscale, then keying at 768 px) and four run at
once, so a cold export is about an hour on an M5 Max. Re-running skips presets that already exist.

`SR` and `CROP` can both be overridden. `SR` is only there to invent detail the 360p
source clips do not have; a clip rendered at 720p needs neither the upscale nor the
360p crop box, so export it with `SR= CROP="--crop 360 1120 1040"` (the same framing
doubled, since the crop is in source pixels and scales with `SR`). `tilak` was made that
way: Wan 2.7 at 720×1280, 5 s, start and end frame both the padded still.

### Clean edges

The clips are rendered on a light grey studio backdrop that brightens toward
the floor, so a keyed edge pixel is part buddy, part backdrop. `clip2gif.py`:

- keys against each row's own backdrop colour (one colour from the top kept
  the brighter floor as white slabs under a jumping buddy);
- reaches the backdrop through the contact shadow too, so the gap between the
  legs is transparent instead of a white patch, and drops grey floor/shadow
  islands that are not attached to the buddy (coloured, white and black marks
  such as sparkles and `!` lines stay);
- treats the pale, warm floor reflection under and between the feet as floor (it is
  too far from the grey backdrop to key as backdrop and too coloured to be shadow, so it
  used to stay as a white patch between the legs) — only in the band at the feet, where a
  pale pixel cannot be a highlight or a prop;
- chokes the mask ~1 output pixel before feathering it and un-blends the
  backdrop from every partly transparent pixel, so there is no white outline.

`export.sh` ends with `check_edges.py`, which fails the export when any frame's
transparent rim is on average more than +3 brighter than the solid pixels it
borders, or when a light-grey island floats at the buddy's feet. The first set
measured +9 to +88 (median +26) on every frame; this one measures −28 to −3.
Run it on its own after touching the keyer:

```bash
python3 apps/mobile/scripts/buddy-assets/check_edges.py apps/mobile/assets/buddy
```

`check_edges.py` only runs while exporting, so `lib/__tests__/buddy-assets.test.ts`
carries the same measurement into CI: it decodes every shipped still and avatar
(Bun cannot decode an animated WebP, so the stills — keyed from the same idle
frame — stand in for the loops) and fails when the rim is more than +6 above the
body it borders. It fails on the pre-SHO-642 set, so a hand-edited or stale
export cannot land unnoticed.

`--lossy 0` is required: the package's `bin/gifsicle` is a Linux binary and dies
with `Exec format error` on macOS, so `clip2gif.py` must run without it and only
the `.webp` is kept. Needs `ffmpeg`, `python3` with `pillow`, `numpy`, `scipy`.
