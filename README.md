# makefun-png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lightxa/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lightxa/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer: it re-encodes each 1280x720 screenshot in the smallest exact representation it can find — palette, grey, RGB or RGBA, the best row filter per image, and a hand-written optimal-parsing DEFLATE — so every pixel decodes exactly as it was, in fewer bytes.

## Run it

```sh
node main.ts
```

It reads each instance from `/input` (or `$MAKEFUN_INPUT_DIR`) and writes the re-encoded PNGs to `/output` (or `$MAKEFUN_OUTPUT_DIR`). Node 22 only, standard library only, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=lightxa&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
