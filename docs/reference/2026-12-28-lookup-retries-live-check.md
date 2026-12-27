# Lookup retries (0.16.0) live check: 2026-12-28

**Status: passed** in a design file, a FigJam board and a Slides deck, with the connection loss
simulated rather than real.

## Setup

- **Candidate:** branch `feat/script-lookup-retries` at `b495f16`. `plugin/dist/code.js` has SHA-256
  `0fd652266437b6f6cd6c6c3524271d3788eb8d3b232fd3bd80ae80935511cdde`.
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
| 200 lookups in one `Promise.all`, against 0.15.3          | PASS   | Median 4 ms on both in all three editors (one Slides run in three read 7 ms)                       |
| 4,000 lookups in 20 batches, against 0.15.3               | Slower | 66–73 ms before, 86–94 ms now: about 0.005 ms more for each lookup                                 |

## A lost connection

Figma's methods can't be replaced from a script, and cutting the network would have interrupted other
work on the machine. So a temporary build threw Figma's own error text from chosen methods, below the
code that retries. It ran in the design file only. The candidate was then built again from the
committed source, with the same SHA-256 as above.

| Case                                    | Result | What was seen                                                                        |
| --------------------------------------- | ------ | ------------------------------------------------------------------------------------ |
| A lookup fails once                     | PASS   | Tried twice; the script answered normally after 2.0 s                                |
| A `figma.variables` lookup fails twice  | PASS   | Tried three times; answered after 7.0 s                                              |
| 100 lookups fail together               | PASS   | All 100 found after one 2.0 s wait                                                   |
| The connection stays down               | PASS   | Tried at 0, 2.0 and 7.0 s, then Figma's error, "after 3 attempts", and the next step |
| `createFrame` fails                     | PASS   | Tried once, no wait; the error has the next step                                     |
| The script is cancelled during the wait | PASS   | Ended as cancelled when the 2 s wait ended, with no second try                       |

## Not run

- A real network loss.
- The simulated loss in FigJam and Slides. The code is the same in every editor.
