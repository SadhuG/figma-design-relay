# Find layers (0.18.0) live check: 2027-01-02

**Status: passed** in a design file, a FigJam board and a Slides deck.

## Setup

- **Candidate:** branch `feat/find-layers` at `740f944`, after six review rounds' fixes and the two
  below. `plugin/dist/code.js` has SHA-256
  `14017170d04c8df8f23e97e780628676facc8e11e2c792882f24338770f2f5be`.
  The design file ran on that code. The FigJam and Slides runs, and the times below, are from `555930f`,
  which differs only in how a layer Figma skips is looked up by its id; the design file passed on it too.
- **Relay:** the candidate's own leader on 127.0.0.1:2001, every call through a follower. The Dev
  plugin (**Dev: find-layers, port 2001**) was started in each file on the build named above.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck, each with its tab in front.

## Cases

Each ran once in each editor on a small group of layers made for it, which was then removed (none left).
14 of 14 passed in all three. Times are for the whole call, in milliseconds, in design, FigJam and Slides.

| Case                                                  | What came back                                                                  | Time (ms)     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- | ------------- |
| By text, across a line break and in other capitals    | The one layer                                                                   | 39, 146, 67   |
| By text, wherever it can be                           | The text layer; also one inside an instance (design), a sticky and a table cell | 22, 132, 27   |
| By name and type                                      | The one layer                                                                   | 36, 112, 15   |
| An outline of one layer                               | What is inside it; an instance listed with `childCount`, not entered (design)   | 19, 11, 16    |
| A hidden layer                                        | Marked `hidden`                                                                 | same call     |
| A layer's place                                       | The same `x`, `y` and width as Figma's                                          | same call     |
| With `details`                                        | Font and fill; in design also the auto layout and main component                | —             |
| An outline of the page                                | Three levels; in Slides the grid, its rows and the slides                       | 33, 113, 29   |
| Every page                                            | The one layer, with its page's name in the two-page file                        | 1418, 115, 16 |
| Five at most                                          | Five or fewer, with the full `total`                                            | 597, 98, 14   |
| `nodeId` with `allPages`; `allPages` without a filter | Refused, saying what to change                                                  | 3, 2, 4       |
| An id that isn't there                                | Refused, saying how to find a real one                                          | 298, 9, 28    |
| While a script runs                                   | An answer at once                                                               | 37, 195, 12   |

## Hidden layers inside an instance

Figma can leave these out, and does by default in Dev Mode. With that setting turned on in the design file,
a script saw no layers in a test instance. `find_layers` still found the one inside a hidden frame, could
start from that frame, and left the setting on. An id that starts like an instance's but isn't one
here was answered as not found.

## Against a script

The same question, asked both ways:

| Question                                            | `find_layers`      | `run_script`       |
| --------------------------------------------------- | ------------------ | ------------------ |
| Every text on a page of DS (17)                     | 32 ms, 2,503 chars | 29 ms, 2,508 chars |
| Every rectangle on a page of 20,200 layers (20,000) | 613–794 ms, 22,136 | 197–210 ms, 19,559 |

On a very large page a hand-written script is faster. What `find_layers` saves is writing one, and the
mistakes that come with it.

## Found and fixed here

- A hidden layer inside an instance couldn't be the starting point: `getNodeByIdAsync` reads Figma's
  skip setting after the call has returned. It is now found through its instance (`1a313bd`).
- A search by name failed on a board with a table: Figma lists the cells as children, and they have no
  name. A table is now one layer, whose text is its cells' (`555930f`).

## Not seen live

Dev Mode itself: the plugin's manifest doesn't list it. The 50,000-layer end, pages that are deleted or
changed during a search, and an older plugin are covered by unit tests only.
