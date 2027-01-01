# Edit and see (0.17.0) live check: 2027-01-02

**Status: passed** in a design file, a FigJam board and a Slides deck.

## Setup

- **Candidate:** branch `feat/script-screenshot` at `962ea4f`, after five review rounds' fixes and
  CodeRabbit's. The first 12 cases and the last ran on that code. The times, and the case that runs
  out of time, are from `8c8717f`: only the line for a script still running differs. Earlier runs on
  `53f8bdc`, `c0a2e9d`, `e217fec` and `ab09575` passed the same 12 cases.
  `plugin/dist/code.js` has SHA-256
  `9382f3c1cdec767f0a1e545d501f36d7838a227093ab43210caa06687b3f5aaf`.
- **Relay:** the candidate's own leader on 127.0.0.1:2000, every call through a follower. The Dev
  plugin (**Dev: script-screenshot, port 2000**) was started in each file.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck, each with its tab in front.

## Cases

Each row ran once in each editor, with `run_script` unless it says otherwise. 14 of 14 passed in all
three. For the last two rows the wait limit was set to its shortest, 10 s. Times are for the whole call, in design, FigJam and Slides.

| Case                                             | What came back                                                                                  | Time (ms)           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------- |
| A new layer, named by the key it came under      | The result, a line, and its picture                                                             | 165, 145, 105       |
| An existing layer, recoloured, named by id       | The result, a line, and its picture in the new colour                                           | 70, 79, 55          |
| Three layers at once                             | A line and a picture for each                                                                   | 167, 161, 98        |
| A rectangle 1,200 × 9,000 px                     | Five tiles, as `get_screenshot` gives                                                           | 1658, 1718, 1578    |
| A layer the script deleted                       | The result, and one line: no picture, it may have been deleted                                  | 867, 914, 47        |
| A deleted layer and a live one                   | The live one's picture, and that line for the other                                             | 57, 132, 48         |
| A key that holds no layer                        | The result, and one line listing the keys returned                                              | 25, 37, 15          |
| A script that throws                             | Its error alone                                                                                 | 42, 51, 26          |
| No `screenshot`                                  | The result alone                                                                                | 25, 38, 24          |
| With the `fonts` option                          | The result, a line, and a picture                                                               | 72, 86, 49          |
| `get_screenshot` on the same layer               | A line and a picture, as before                                                                 | not timed           |
| Removing every layer the run made                | 4 removed, none left                                                                            | 61, 279, 48         |
| The script uses up the time one call may take    | The result, and one line: no picture, what to call, no second run                               | 10161, 10176, 10149 |
| A script that runs longer than one call may take | `running`, and a line naming what to picture later; once done, that call gave the right picture | 10 s limit          |

A sample of the saved pictures from each editor was looked at: the right layer, in the right colour
and shape.

## A real failure

On `c0a2e9d`, with **DS** behind another tab, Figma lost its servers for 10 s twice while looking for a
deleted layer. Both calls still read as done, but the line quoted advice to run the script again. Since
`ab09575` a failed picture is one fixed line that quotes nothing.

## Not seen live

These are covered by unit tests only: a script still queued, an older relay that can't say
which file or plugin session answered, a repeated call whose stored result is gone, and calls made by
the leader itself.
