# PNG Squeeze — lossless PNG minimiser (round 4)

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun · png-squeeze-01-run-20261127 · rank](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r4/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun · png-squeeze-01-run-20261127 · reward](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r4/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG minimiser for the [make.fun competition](https://make.fun/bounty/png-squeeze-01-run-20261127)
"Squeeze screenshots into the smallest PNG, 27 November 2026".

`main.ts` (Node 22, plain JavaScript, Node built-ins only) reads
`/input/<id>/image.png` (i001–i008, 1280×720 RGBA 8-bit) and writes
`/output/<id>/image.png`, losslessly, in as few bytes as it can.

## How it works

1. Decodes the input PNG (colour types 0/2/3/4/6, bit depth 8).
2. Analyses each image: unique colours (cap 257), all-grey?, all-opaque?,
   and the single transparent value a tRNS key could name.
3. Tries colour-type forms: palette (count order, luminance order) when
   the image has at most 256 colours; grey (type 0) / grey+alpha (type 4);
   RGB (type 2) / RGBA (type 6); type 0/2 with a tRNS key when the alpha
   is a single transparent value.
4. Tries filter plans per form: fixed None (0), fixed Paeth (4), minsum
   (least signed-sum row), and brute4 — per-row filter choice by level-4
   deflate length with the previous 32 KiB of filtered bytes as the
   dictionary (the kit's brute-force filter choice). Every form × plan is
   screened with one deflate; the best two candidates go forward.
5. Extra candidate: brute at level 6 on the winning form.
6. Re-deflate sweep on each candidate stream: level 9, both strategies
   (DEFAULT/FILTERED) at memLevel 6, then memLevel 5 of the winning
   strategy. Keep the smallest bytes throughout.
7. Writes PNG with only IHDR / PLTE / tRNS / IDAT / IEND, CRC-32,
   bit depth 8, non-interlaced, one zlib stream in IDAT.

Deterministic: fixed candidate order, total-order tie-breaks, no clock
reads, no randomness. Any image that fails encoding falls back to
fixed-Paeth RGBA at level 9, so every instance is always answered.

## Practice-set result (real scorer, `program/scorer/score.ts`)

Score **712,174 / 1,000,000** (passed 1, answered 8/8, all exact),
vs round 3's 708,114 (+4,060). Per-instance points: i001 727,376;
i002 713,360; i003 683,789; i004 699,304; i005 749,929; i006 694,689;
i007 705,884; i008 723,061. Runtime 24–35 s of the 60 s wall on one CPU.

## Licence

MIT — see `LICENSE`.
