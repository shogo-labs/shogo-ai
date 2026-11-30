# Buddy assets

The 12 rendered Shogo buddies live in `apps/mobile/assets/buddy/<preset>/`:

| File | What it is |
|---|---|
| `<anim>.webp` | one of the 8 loops (`idle busy needs-you celebrate uh-oh surprised love sleeping`), 256 px, transparent, 12 fps |
| `still.webp` | the resting pose, for reduced motion and first paint |
| `avatar.webp` | 128 px head-and-shoulders crop, for list avatars (never animated) |

`lib/buddy-assets.ts` maps them to `require()`s, because Metro needs a literal
path per file. `lib/__tests__/buddy-assets.test.ts` fails if a preset × anim is
missing, if the map and the folder disagree, or if the set passes **30 MB**
(it is 27 MB today).

## Re-exporting

The source clips are not in this repo (the package is 213 MB). Get
`shogo-buddy-complete.zip` from Shogo, unzip it, then:

```bash
JOBS=10 ./apps/mobile/scripts/buddy-assets/export.sh <unzipped>/source-clips apps/mobile/assets/buddy
python3 apps/mobile/scripts/buddy-assets/stills.py apps/mobile/assets/buddy   # after changing the crop
```

One clip takes ~45 s and the 96 run in parallel, so a cold export is ~11
minutes on an 18-core Mac. Re-running skips presets that already exist.

### Clean edges

The clips are rendered on a light grey studio backdrop that brightens toward
the floor, so a keyed edge pixel is part buddy, part backdrop. `clip2gif.py`:

- keys against each row's own backdrop colour (one colour from the top kept
  the brighter floor as white slabs under a jumping buddy);
- reaches the backdrop through the contact shadow too, so the gap between the
  legs is transparent instead of a white patch, and drops grey floor/shadow
  islands that are not attached to the buddy (coloured, white and black marks
  such as sparkles and `!` lines stay);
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
