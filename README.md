# png-squeeze — Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/fahroz1/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/fahroz1/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 RGBA screenshots (`main.ts`, Node 22,
built-ins only, no install step). It reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` for all 8 instances in one run.

## How it squeezes

1. **Decode** — own PNG decoder (inflate + unfilter) to raw RGBA.
2. **Analyse** — count distinct colours (≤ 256 → palette), detect all-grey,
   all-opaque, and a single fully-transparent colour keyable with `tRNS`
   instead of an alpha channel.
3. **Screen** — every candidate form (palette ordered by count / first-seen /
   luminance; grey / grey+alpha / RGB / RGBA) × filter choice (fixed 0–4,
   minimum-sum and distinct-pairs heuristics) is filtered and compressed
   with zlib level 6; the smallest total file wins, PLTE/tRNS overhead
   included.
4. **Refine** — the winning form gets per-row brute-force filter selection:
   each row tries all five filters and keeps the one whose zlib level 4
   stream (seeded with the previous 32 KiB as dictionary) is smallest.
5. **Final encode** — the winner is written with zlib level 9, trying
   memLevel 9 / memLevel 8 and the default / filtered strategies, keeping
   the smallest stream. Output holds only `IHDR` / `PLTE` / `tRNS` /
   `IDAT` / `IEND`, bit depth 8, no interlace.

Everything is deterministic: fixed work per image, no clock, no randomness,
so two runs write byte-identical outputs.

## Practice-set results (kit practice set, 8 instances)

| instance | theme | stored bytes | scale bytes | this entry | points |
|----------|-------|------------:|------------:|-----------:|-------:|
| i001 | flat | 3,687,468 | 13,547 | 12,496 | 718.4 |
| i002 | rich | 3,687,468 | 55,063 | 51,852 | 705.5 |
| i003 | alpha | 3,687,468 | 107,892 | 106,644 | 674.4 |
| i004 | grey | 3,687,468 | 110,521 | 105,605 | 696.3 |
| i005 | flat | 3,687,468 | 18,669 | 16,553 | 742.2 |
| i006 | rich | 3,687,468 | 185,295 | 178,840 | 689.9 |
| i007 | alpha | 3,687,468 | 64,285 | 60,890 | 701.9 |
| i008 | grey | 3,687,468 | 26,807 | 24,897 | 714.2 |

Mean ≈ 705.4 points → **score ≈ 705,350 / 1,000,000** on the practice set,
vs the house baseline (fixed-paeth) at ≈ 420,400. Runtime ≈ 14 s CPU for
the whole set (limit 60 s).

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
