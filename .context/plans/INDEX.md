# doop - plans Index

Complete record of `.context/plans/`. This file is NOT @-imported by CLAUDE.md; it is reached by
link from [../INDEX.md](../INDEX.md), so it costs nothing until someone opens it, which is why it
lists every file in this folder.

## Active

- [ruler-guides.md](ruler-guides.md) - Ruler guides that belong to a frame, Alt distances to a guide, and agents
  reading guides. Design approved, not built. [Tasks](ruler-guides-tasks.md).
- [database-first.md](database-first.md) - Changes are stored before they are answered and read from Postgres. Left: the
  retired columns to drop, after the next release.
- [canvas-performance.md](canvas-performance.md) - Smooth big canvases in the browser: a two-build benchmark in a
  real Chrome window (the sample canvas, 60 and 400 synthetic frames; quick and full modes), then Doop's wasted work
  on camera steps and drags, the camera, off-screen frames, opening a canvas and browser memory. The benchmark and its
  baseline are in; steps 2 and 3 are under way.
