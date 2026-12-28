# doop - plans Index

Complete record of `.context/plans/`. This file is NOT @-imported by CLAUDE.md; it is reached by
link from [../INDEX.md](../INDEX.md), so it costs nothing until someone opens it, which is why it
lists every file in this folder.

## Active

- [database-first.md](database-first.md) - Store a change before answering it and read it from Postgres: what is still
  read from memory, the packages that move it (billing, comments, agent tasks, workspaces, the lists loaded at start)
  with their order, and one module per area for its queries. In progress.
- [canvas-performance.md](canvas-performance.md) - Smooth big canvases in the browser: a two-build benchmark in a
  real Chrome window (the sample canvas, 60 and 400 synthetic frames; quick and full modes), then Doop's wasted work
  on camera steps and drags, the camera, off-screen frames, opening a canvas and browser memory. The benchmark and its
  baseline are in; steps 2 and 3 are under way.
