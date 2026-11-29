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

`--lossy 0` is required: the package's `bin/gifsicle` is a Linux binary and dies
with `Exec format error` on macOS, so `clip2gif.py` must run without it and only
the `.webp` is kept. Needs `ffmpeg`, `python3` with `pillow`, `numpy`, `scipy`.
