# Lookup retries (0.16.0) live check: 2026-12-28

**Status: passed** in a design file, a FigJam board and a Slides deck, with the connection loss
simulated rather than real.

## Setup

- **Candidate:** branch `feat/script-lookup-retries` at `4cd894d`, after four review rounds' fixes.
  Every case below ran on that code, except the two timings, which are from `2c33a41`: a lookup that
  succeeds at once takes the same path in both. Earlier runs on `b495f16`, `e38352f`, `2c33a41` and `ebc921d`
  passed the cases they had. `plugin/dist/code.js` has SHA-256
  `6d99588657bc971f6e906777fede818f4a26cd6620e29577d1e709a99af9c2b9`.
- **Relay:** the candidate's own leader on 127.0.0.1:1999, every call through a follower. The Dev
  plugin (**Dev: script-lookup-retries, port 1999**) was started in each file.
- **Figma:** the desktop app on a Starter plan, with scratch files only: **DS** (design), an untitled
  FigJam board and an untitled Slides deck, each with its tab in front while it was timed.

## Normal use

| Case                                                      | Result | What was seen                                                                                      |
| --------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------- |
| Every retried lookup, called for real                     | PASS   | Each answers in each editor that has it. A missing font still fails at once with Figma's own words |
| `jobs-live.mjs`, 11 script and cancel scenarios in design | PASS   | 11 of 11                                                                                           |
| `jobs-live.mjs`, the 3 guard scenarios in FigJam, Slides  | PASS   | 3 of 3 in each                                                                                     |
| 200 lookups in one `Promise.all`, against 0.15.3          | PASS   | Too quick to tell apart (4 to 7 ms now, 3 to 5 before)                                             |
| 4,000 lookups in 20 batches, against 0.15.3               | Slower | 66–73 ms before, 83–91 ms now: about 0.005 ms more for each lookup                                 |

## A lost connection

Figma's methods can't be replaced from a script, and cutting the network would have interrupted other
work on the machine. So a temporary build threw Figma's own error text from chosen methods, below the
code that retries. It ran in the design file only. The candidate was then built again from the
committed source, with the same SHA-256 as above.

| Case                                                  | Result | What was seen                                                                                                                                 |
| ----------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A lookup fails once                                   | PASS   | Tried twice; the script answered normally after 2.0 s                                                                                         |
| A `figma.variables` lookup fails twice                | PASS   | Tried three times; answered after 7.0 s                                                                                                       |
| 100 lookups fail together                             | PASS   | All 100 found after one 2.0 s wait                                                                                                            |
| The connection stays down                             | PASS   | Tried at 0, 2.0 and 7.0 s, then Figma's error, "after 3 attempts", and the next step                                                          |
| `createFrame` fails                                   | PASS   | Tried once, no wait; the error has the next step                                                                                              |
| The script ends while a lookup waits                  | PASS   | 3 s later the lookup had been tried once, and nothing after it had run                                                                        |
| The script ends during the second try                 | PASS   | The try, slowed to 1.5 s, ended after the script did, and nothing after it had run                                                            |
| The script is cancelled during the wait               | PASS   | Ended as cancelled when the 2 s wait ended, with no second try                                                                                |
| Cancelled in the second try, which outlasts the queue | PASS   | The try took 15 s. The next edit started 10 s after the cancel; when the late answer came, the old script got no layer and ended as cancelled |
| Cancelled in a second try that fails too              | PASS   | Ended as cancelled 6.2 s in, as soon as that try failed, with no 5 s wait after it                                                            |

## Not run

- A real network loss.
- A cancel during the 5 s wait: like the 2 s one, it takes effect when the wait ends.
- A lookup that Figma refuses at once: the one wrong argument tried was accepted. A unit test covers it.
- The simulated loss in FigJam and Slides. The code is the same in every editor.
