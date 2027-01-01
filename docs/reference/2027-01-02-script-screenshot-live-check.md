# Edit and see (0.17.0) live check: 2027-01-02

**Status: passed** in a design file, a FigJam board and a Slides deck.

## Setup

- **Candidate:** branch `feat/script-screenshot` at `53f8bdc`, after two review rounds' fixes.
  `plugin/dist/code.js` has SHA-256
  `9382f3c1cdec767f0a1e545d501f36d7838a227093ab43210caa06687b3f5aaf`.
- **Relay:** the candidate's own leader on 127.0.0.1:2000, every call through a follower. The Dev
  plugin (**Dev: script-screenshot, port 2000**) was started in each file.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck, each with its tab in front.

## Cases

Each row ran once in each editor, with `run_script` unless it says otherwise. 12 of 12 passed in all
three. Times are for the whole call, in design, FigJam and Slides.

| Case                                        | What came back                                                 | Time (ms)        |
| ------------------------------------------- | -------------------------------------------------------------- | ---------------- |
| A new layer, named by the key it came under | The result, a line, and its picture                            | 284, 277, 199    |
| An existing layer, recoloured, named by id  | The result, a line, and its picture in the new colour          | 152, 90, 72      |
| Three layers at once                        | A line and a picture for each                                  | 167, 162, 115    |
| A rectangle 1,200 × 9,000 px                | Five tiles, as `get_screenshot` gives                          | 1596, 1590, 1594 |
| A layer the script deleted                  | The result, and one line: no picture, it may have been deleted | 896, 931, 44     |
| A deleted layer and a live one              | The live one's picture, and that line for the other            | 52, 83, 44       |
| A key that holds no layer                   | The result, and one line listing the keys returned             | 20, 47, 15       |
| A script that throws                        | Its error alone                                                | 28, 62, 21       |
| No `screenshot`                             | The result alone                                               | 18, 52, 25       |
| With the `fonts` option                     | The result, a line, and a picture                              | 154, 157, 110    |
| `get_screenshot` on the same layer          | A line and a picture, as before                                | not timed        |
| Removing every layer the run made           | 4 removed, none left                                           | 63, 256, 12      |

A sample of the saved pictures from each editor was looked at: the right layer, in the right colour
and shape.

## Not seen live

These are covered by unit tests only: a picture that fails or isn't ready in time, a script still
running or queued, an older relay that can't say which plugin session answered, and calls made by the
leader itself.
