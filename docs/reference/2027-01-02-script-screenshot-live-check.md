# Edit and see (0.17.0) live check: 2027-01-02

**Status: passed** in a design file, a FigJam board and a Slides deck.

## Setup

- **Candidate:** branch `feat/script-screenshot` at `e217fec`, after three review rounds' fixes.
  Every case ran on that code. Earlier runs on `53f8bdc` and `c0a2e9d` passed the same cases.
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
| A new layer, named by the key it came under | The result, a line, and its picture                            | 152, 203, 140    |
| An existing layer, recoloured, named by id  | The result, a line, and its picture in the new colour          | 79, 78, 75       |
| Three layers at once                        | A line and a picture for each                                  | 157, 130, 128    |
| A rectangle 1,200 × 9,000 px                | Five tiles, as `get_screenshot` gives                          | 1607, 1699, 1564 |
| A layer the script deleted                  | The result, and one line: no picture, it may have been deleted | 894, 936, 59     |
| A deleted layer and a live one              | The live one's picture, and that line for the other            | 76, 88, 57       |
| A key that holds no layer                   | The result, and one line listing the keys returned             | 13, 40, 29       |
| A script that throws                        | Its error alone                                                | 41, 53, 36       |
| No `screenshot`                             | The result alone                                               | 18, 37, 24       |
| With the `fonts` option                     | The result, a line, and a picture                              | 65, 81, 54       |
| `get_screenshot` on the same layer          | A line and a picture, as before                                | not timed        |
| Removing every layer the run made           | 4 removed, none left                                           | 62, 301, 32      |

A sample of the saved pictures from each editor was looked at: the right layer, in the right colour
and shape.

## A real failure

On `c0a2e9d`, with **DS** behind another tab, Figma lost its servers for 10 s twice while looking for a
deleted layer. Both calls still read as done, with Figma's reason and its advice for the user in place
of the picture. That advice ended by saying to run the script again, which a later fix leaves out. Three
more tries on the final code didn't bring the failure back, so the shorter wording is covered by a unit
test that uses the plugin's own text.

## Not seen live

These are covered by unit tests only: a picture that isn't ready in time, a script still
running or queued, an older relay that can't say which plugin session answered, and calls made by the
leader itself.
