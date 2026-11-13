# Native image and data live check — 2026-11-13

## Candidate and setup

- Candidate: `dba99db31c8dd3ce571d85d23a74ab9a45ea16cb`, confirmed with `git rev-parse HEAD`.
- Server and plugin `bun run build`: PASS.
- SHA-256 `plugin/dist/code.js`: `DAA3954862649AA9A2D2F1296CEC6C9A17B2D6E77C90F946231A77C84AFA8FD2`.
- SHA-256 `plugin/dist/index.html`: `AAC5608554D4A9993A84552318923F0C278BA99C3E6276E7D6A25F668937683C`.
- Held candidate leader PID 14836 on 127.0.0.1:1997; stopped at finish.
- Figma UI showed Screen, Untitled, DS, Untitled. Active Untitled was FigJam. The three authorized scratch files could not be identified unambiguously; no tabs were switched or documents edited.
- Follower call: `node server/.smoke/call.mjs list_files` returned `isError: false`, `[]`, `Relay server v0.11.1`.
- No plugin file connection or editor/plugin mapping was established. No temporary folders were created.

## Results

Overall: BLOCKED during setup. No case assertions were executed. The server-only cases and release packaging also remain untested; this record provides no evidence of their behavior.

### Case 1 — BLOCKED

Shrink: not run; 2000×1333 and image block unverified.

### Case 2 — BLOCKED

Crop: not run; 1200×800 and 600×400 unverified.

### Case 3 — BLOCKED

Largest allowed image: not run; 7000×4718, duration, helper peak and three-file responsiveness unverified.

### Case 4 — BLOCKED

45 million pixel refusal: not run; refusal text and latency unverified.

### Case 5 — BLOCKED

URL and GIF: not run; no dimensions measured.

### Case 6 — BLOCKED

Output containment: not run; overwrite and traversal refusals unverified.

### Case 7 — BLOCKED

Figma disconnected: not run; plugins were not closed or relaunched.

### Case 8 — BLOCKED

Release archive under Node: not run; no temporary worktree created.

### Case 9 — BLOCKED

Fields on big read: no authorized design file identified; reply lengths, ratio and nesting unverified.

### Case 10 — BLOCKED

Empty selection: no authorized design file identified; selection unchanged.

### Case 11 — BLOCKED

Follower node fields: no authorized node identified; keys unverified.

## Remaining work

Identify the three scratch files explicitly, launch the candidate Dev plugin in each, then execute all eleven cases. Initial/final top-level layer counts remain unverified. No code defect established. No source or configuration edited; no push performed.
