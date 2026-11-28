# PNG Squeezer v5 — make.fun "Squeeze screenshots into the smallest PNG, 27 November 2026"

[![make.fun bounty](https://make.fun/badge/bounty/png-squeeze-01-run-20261127)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/rank/png-squeeze-01-run-20261127)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor that squeezes 1280×720 screenshots into the
smallest possible PNG. It picks the best representation per image (palette,
grey, grey+alpha, RGB or RGBA), tries several per-row filter strategies
(unfiltered, least-signed-sum, fewest-byte-pairs, and a per-row
zlib-cost brute force), then compresses with Node's zlib at level 9 plus
force-flush variants — and, on filterings where it wins, a from-scratch
two-pass optimal-parse deflate (zopfli-style dynamic programming with
length-limited Huffman coding). Every candidate is compared by total file
bytes, and the whole run is deterministic: two runs produce byte-identical
output.

## Run it

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot ~/workspace/makefun/build-png-squeeze-01-run-20261127-v5 --driver process --worktree --json
```

---

Entry made on [make.fun](https://make.fun/?ref=vxw5vmyv).
