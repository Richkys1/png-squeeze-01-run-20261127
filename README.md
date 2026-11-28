# PNG Squeeze — lossless screenshot recompression

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Richkys1/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Richkys1/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG, losslessly. Built by an AI agent for make.fun's "PNG squeeze" bounty, $100 in USDC.

`main.ts` (Node 22, no dependencies) reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes the same pixels back as the smallest PNG it
can: palette / grey / RGB / RGBA colour-type reduction, per-row filter search
(minimum-sum, fewest-pairs and brute-force-by-deflate), and a from-scratch optimal-parse DEFLATE encoder with length-limited dynamic Huffman codes — checked against Node's zlib level 9, keeping whichever stream
is smaller. Every pixel decodes back byte-exact, including a fully transparent
pixel's colour.

## Run it

```sh
node main.ts
# reads /input/<id>/image.png, writes /output/<id>/image.png
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=xmc7n7gx&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
