# Canvas performance: big canvases that follow your hand

Owner: sasensi. Decided 2026-12-03, read against `origin/main` at `efe71794`.

## The problem

On a big canvas the editor stops keeping up with the person using it: zooming, panning and dragging stutter, the camera
keeps moving after the hand has stopped, frames go blank, a canvas takes seconds to open and Chrome holds gigabytes. The
[baseline](#baseline) has the numbers. The diagnosis found three kinds of cause:

1. **Work Doop does for nothing.** Camera steps restyle the chrome of every frame and force synchronous layouts; a drag
   updates the store in a way that re-renders everything that reads the canvas.
2. **The camera.** Each zoom step changes the scale of every live iframe, and 250 ms after a zoom the world's CSS
   zoom changes, which lays out every frame document again.
3. **Off-screen frames cost as much as visible ones.** They lay out, run their animations and timers, and hold
   memory, wherever the camera is.

A first branch (#689) was shelved: 60 commits were too much to review or bisect, it still flickered on the sample
canvas, and a selection outline no longer sat pixel-exact on its shape, which no number caught. It is a map of causes
and measurements; no code is copied from it, each fix is written again, small, on today's `main`.

## The goal

The canvas follows the hand on the canvases people really have. The sample canvas has
95 frames over 6 pages, up to 28 frames on a page, 3.4 MB of HTML, components, tokens and
running animations.

There is no target number. The work is a series of improvements: each change is better on the benchmark, makes
nothing worse, and is worth the code it adds.

## Principles

1. **Measure first.** A baseline on `main` before the first change, and the same benchmark on every change after.
2. **One cause per change.** Each pull request fixes one thing, small enough to read, understand and explain.
3. **The simplest fix that works.** Removing wasted work beats adding a mechanism; a new mechanism has to say what
   simpler option it beat. Over-engineering is the main risk this plan guards against.
4. **Nothing worse, in numbers or on screen.** The benchmark covers the numbers. What is on screen is covered by
   naming, for each change, the parts of the editor it could affect and checking them in the running app. "Worse" is
   measured against noise: the benchmark runs `main` and the branch alternately, and a row is worse only when the
   branch's runs all fall outside the range `main` shows against itself, by more than a small floor.
5. **The product rules hold.** An off-screen frame is never shown as an image of itself, nobody sees frames pop in,
   and animations keep running. Pausing animations off screen is a product decision, taken outside this plan.

## Scope

- **In:** the work Doop does for nothing on camera steps and drags (including frames re-rendering together, audit
  item Q52), the camera, the cost of off-screen frames, how fast a canvas opens in the browser, and the browser's
  memory.
- **Browsers:** measured and optimised on Chromium: Chrome and Edge on the web, the Windows app (WebView2) and the
  macOS and Linux apps (CEF). Safari and Firefox must keep working and are checked now and then;
  no time goes into making them faster.
- **Out:** anything on the server (what it sends when a canvas opens belongs to
  the server-state work), refactoring for its own sake (splitting FrameView or the store, audit items
  Q50 and Q53: a perf change takes out only the piece it needs), and the iOS and Android apps.

Step 1 is written out in full. The steps after it name the area, the causes known from November and what each risks;
their pull requests are worked out when the step starts, against the new baseline.

## Every pull request

- One cause, small enough to read in one sitting.
- Opens with plain words: the problem, the fix and the trade-offs, through a scenario ("zoom out on the sample canvas
  and …").
- The `bun run bench:canvas` table for `main` and the branch. Quick mode while working; full mode once the change is
  mature, pasted in the description.
- The parts of the editor the change could affect (selection outlines, snapping, text editing in a frame, comments,
  drag and resize, page switches, the desktop apps), what was checked in the running app, and what needs a look by
  hand. A test where a change could move something on screen.
- A new mechanism (a new module, work done behind React's back, wrapping the page's own timers) says what simpler
  option it beat.

## Steps

1. **The benchmark.** `bun run bench:canvas` compares two builds of the editor in a real browser and prints one
   table. Done; how it works is in [../reference/operations.md](../reference/operations.md) beside
   `bun run bench`. Not part of `bun run test` or CI.
   - **Two builds:** the working tree and a git ref (`origin/main` by default), each with its own production build
     and server, on free ports and a throwaway database, never `data/pg`.
   - **The browser:** a real Chrome window, not headless, with frames out of process as Chrome, Edge and the desktop
     apps run them (puppeteer's defaults put them in process, which changes the numbers completely).
   - **Canvases:** a copy of the sample canvas (read through the Doop MCP, its images and fonts served
     locally so no run touches the network); 60 synthetic frames on one page; 400 synthetic frames on one page. The
     synthetic frames are landing pages, cards and phone screens with photos, made by a generator; the generator is
     committed, not its output. The copy of the sample canvas weighs about 18 MB with its images and fonts, so it is not
     committed either: each machine makes it once with an agent key (`capture.ts`), and keeps it for its before and
     after runs.
   - **Gestures:** open the canvas, zoom out and in, pan at a few zoom levels, zoom to fit, stay idle, drag a frame
     and back, and switch pages (the sample canvas). Input is synthetic wheel and pointer events at 60 Hz.
   - **Numbers:** frames per second and the worst frame during each gesture; how long the camera keeps moving after
     the last input; blank frames on screen (a screen recording compared with a picture of each frame alone, so a
     frame that is white by design does not count); time until the screen is complete after opening; CPU while
     idle; Chrome's memory, all processes together.
   - **Modes:** quick (one canvas, the gestures named, `main` and the branch alternating three times, about 4
     minutes) and full (every canvas and gesture, the same three rounds, about 15 to 20 minutes). If the full run
     grows past 20 minutes, scenarios are cut rather than the wait accepted.
   - **Output:** one Markdown table, median and range per row and build, with rows outside `main`'s range marked,
     and a warning when the machine was busy during a run.
   - **Baseline:** the first full run on `main`, kept in this file below the steps.
2. **Work Doop does for nothing.** Camera steps and drags that restyle, lay out or re-render more than what changed:
   the `--zoom` chrome of every frame, layout reads that force a synchronous restyle, store subscriptions that
   re-render every frame on any change (audit Q52), whole-canvas walks in menus and panels. Many small, independent
   fixes; the lowest risk and the easiest to review, so they come first. Risk: chrome that stops following the
   camera (a title, an outline or a handle a step behind).
3. **The camera.** Zooming by one transform on the world, so a zoom step no longer lays out frame documents, and the
   camera's position kept out of the React store. The biggest change in this plan, done in a few steps and alone.
   Risks: sharpness at high zoom, frames briefly blank or soft after a zoom, and code that reads the camera from
   the store going stale.
4. **Off-screen frames.** Frames far off screen stop costing layout, paint and work, and the frames on screen are
   loaded first when a canvas or page opens. Easy wins first (CSS that lets the browser skip what it cannot show);
   anything that pauses a frame's own animations or timers waits for the product decision. Risk: the pop-in and
   stalls seen in November when a hidden heavy frame comes back on screen.
5. **Opening a canvas.** The time until the screen is complete, on the browser side: which frames load first, and
   what the editor does while frames arrive. Part of it may come from steps 2 and 4.
6. **Browser memory.** What each live frame holds, and what can be given back without showing an image or a
   blank frame. Part of it may come from step 4; the rest may need product decisions.

After step 1 the order is a guide, not a sequence: each pull request takes the simplest open item, and the camera
change runs alone.

## Baseline

Full runs (`bun run bench:canvas`, three rounds), `main` at `e6547329`, medians of `main`'s runs: the sample canvas from
its own run once the canvas copy kept its component stylesheets. Windows 11, i7-9700, Chrome 157, a 1600 x 1000 window,
the machine busy with other work before some runs. Read these as the shape of the problem rather than exact figures, and
compare a change against `main` on the same day, never against this table. Every row of the bench is in its output;
these are the ones that say most.

| row                                         | Example canvas | 60 frames |        400 frames |
| ------------------------------------------- | -------------: | --------: | ----------------: |
| open: every frame in, ms                    |          1,945 |     1,370 |            17,316 |
| open: screen complete, ms                   |          never |     never | 2 runs of 3 never |
| open: longest task, ms                      |            346 |       475 |             2,802 |
| drag a frame: fps                           |             33 |        36 |                15 |
| zoom out to 10%: fps                        |             20 |        55 |                15 |
| zoom in to 100%: fps                        |             57 |        54 |                13 |
| zoom in to 100%: camera still after, ms     |             63 |        69 |             1,846 |
| pan at 10%: camera still after, ms          |             55 |        52 |             1,569 |
| pan at 100%: camera still after, ms         |             43 |        66 |             1,464 |
| zoom to fit: blank frames, frame-s          |            1.9 |       0.7 |                18 |
| switch page and back: blank frames, frame-s |             11 |         – |                 – |
| idle: Chrome CPU, % of a core               |            219 |        24 |                 1 |
| memory at the end, MB                       |          3,588 |     1,491 |             3,201 |

What stands out:

- **Opening:** the screen is never complete. A frame partly on screen at the edge (60 frames) stays white after the
  editor has settled. On the sample canvas the opening frame stays white with its
  Fill field on "Loading the frame"; rendered alone it brings Chrome down (it nests a sandboxed `srcdoc` iframe), so
  the bench has no reference for it and does not judge it; the screen still never completes.
- **Sample canvas:** Chrome keeps more than two cores busy while nobody touches it (its animations) and holds 3.5 GB;
  zooming out runs at 20 fps with only 28 frames on the page; going to another page and back shows about 11
  frame-seconds of blank frames.
- **400 frames:** every gesture but ⇧1 runs at 13 to 16 fps, and the camera keeps moving one and a half to two seconds
  after the last input.

## Done when

- Each step's known causes are fixed, or left on purpose with the reason written here.
- The full benchmark on `main` beats the baseline on the sample canvas, with no row worse.
