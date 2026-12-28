# Doop for Android

A native Kotlin/Jetpack Compose app for ARM64 Android phones and tablets, Android
8.0 (API 26) or newer. It uses the existing Doop REST and WebSocket APIs. Frames
are rendered by the same pinned Rust Blitz/Skia engine as iOS, through a small JNI
adapter; the main interface and canvas are native Android views.

## Server requirements

Use a server with both of these capabilities:

- The authenticated `/api/safety` endpoints for community guidelines, reports
  and blocks. Without them the app shows an update notice with retry and account
  settings, and the canvas library stays closed.
- WebSocket room limits: `Doop-Room-Limits: 1` on the upgrade response, or a
  version 1 reply to `room:limits` on the same connection. Without either the app
  does not join the canvas.

Release the app only against a server that has both. Never inject the header at a
proxy on behalf of a server without room limits.

### Terms and privacy on self-hosted servers

The stock server serves the web app at unrecognized paths. To publish your
own documents, serve static HTML at `/terms` and `/privacy` on the same origin
before that fallback, for example through your reverse proxy. Use HTTP 200
without redirects, at most 256 KiB per page. Start a `main` or `article` with
an `h1` reading “Terms of service” or “Privacy policy” (case insensitive),
followed by the document text. The native reader does not run JavaScript.

Android asks self-hosted users to accept the displayed community guidelines.
If a document is unavailable, the reader directs them to the server operator.
Doop Cloud publishes both pages separately at doop.design.

## Build and run

Install Android Studio, its bundled JDK, SDK Platform 37.2, Build Tools 36.0.0,
Platform Tools, and NDK **30.0.16248370**. Install Rust through rustup, Python 3,
CMake, and Ninja. On Apple Silicon, use an ARM64 emulator image or an ARM64 phone.

```sh
rustup target add aarch64-linux-android
cargo install cargo-ndk --locked
export ANDROID_HOME="$HOME/Library/Android/sdk"
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$HOME/.cargo/bin:$PATH"
cd android
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n design.doop.android/.MainActivity
```

Alternatively, open this `android/` directory in Android Studio and run **app**.
Gradle invokes `scripts/build-native.py` automatically. Its first build downloads
Rust dependencies and Skia binaries and needs several GB of disk space. Subsequent
builds reuse the Rust target directory already ignored under `ios/BlitzKit/rust`.
Java 25 from Android Studio works with the pinned Gradle 9.9.4 wrapper; source and
bytecode target Java 17. The Gradle distribution checksum is pinned.

```sh
./gradlew testDebugUnitTest lintDebug
# Run on a disposable ARM64 emulator. These tests clear session and settings data.
./gradlew connectedDebugAndroidTest
./gradlew assembleRelease bundleRelease
```

Debug APKs use the local Android debug signing key. Release APKs and AABs are
unsigned until a distribution signing configuration is supplied. No store upload
or production signing credentials are part of this project.

## Features

- Email sign-in and, when enabled by the server, registration. Configured Google,
  Microsoft, GitHub, Apple and OIDC providers use Custom Tabs and the
  challenge-checked `doop://auth` handoff.
- Encrypted persistent session cookies using Android Keystore, partitioned by
  server. HTTPS self-hosted origins, sign-out, display name changes and account
  deletion. Email verification instructions survive session checks and rotation.
- Settings and the canvas picker can select the default among enabled model
  accounts. Initial provider setup and plan purchases are outside the Android
  app.
- Community guidelines before contributing, reporting for people, comments,
  frames and agent tasks, and a blocked people list in Settings. The app hides
  comments from blocked people.
- Searchable canvas library, workspace filters, creation, rename, duplication,
  deletion, link sharing and previews.
- Live authenticated canvas snapshots and incremental events, reconnects,
  page selection, collaborators, cursors and agent streaming labels. Changes
  to viewing, commenting and editing rights apply while a canvas is open.
- Frame HTML loaded on demand when the server offers frame views. The board
  keeps every frame's position and size, and loads HTML for the selected frame
  and those near the camera. Copying, exporting and editing wait for the
  editable HTML. Read-only previews can be viewed but not edited.
- Native pan, pinch zoom, double-tap fitting, title dragging and edge/center
  snapping; viewport-cropped Blitz tiles, system and web fonts, SVGs, images,
  CSS animations, and element hit testing.
- Frame creation, dimensions, names, HTML editing, locking, scoped prompts,
  specialist agents, people/frame context references and account model selection.
- Copy/paste/duplicate/delete for frames and elements, session undo, comments,
  agent task status, PNG/HTML exports and selection links.
- **Follow working agents** in Settings starts a visible notification only
  after a foreground request finds tasks claimed by an agent. Unclaimed
  cards appear as queued in Working agents and stay out of the batch. The data-sync service checks
  that batch every 15 seconds. It retries two failed network or server checks and
  shows a reconnecting notice. It stops when the tasks end, retries run out,
  access is lost, notifications are disabled, the session ends, or
  Android times it out. New tasks do not extend the batch. Stop it at any
  time from Settings or the notification. It does not resume on process start.

## Platform details

- `app/src/main/cpp/blitz_jni.c` adapts the existing C ABI to Android bitmaps.
  All document calls run on one serial executor. Standard UTF-8 byte arrays avoid
  Java's modified UTF-8 corrupting emoji and other supplementary characters.
- Native libraries and the APK use 16 KB page alignment. Only `arm64-v8a` is
  packaged, matching the first supported device/emulator architecture.
- The Android renderer uses the OS CA directory for its Rust HTTP client. Frame
  resources are retained in documents; Blitz's desktop disk-cache feature is
  disabled specifically on Android because its constructor requires a desktop
  home directory. iOS keeps its existing disk cache.
- A network-blocked WebView runs the shared inert `SelectionDOM.js` parser for
  element edits. It never loads the frame as a page or executes frame scripts.
- PNG export waits for image/font loads, resolves the selected element again,
  bounds output to 4096 px per side / 8 MP, and shares an app-cache URI with a
  temporary read grant. Sharing a link never changes canvas access.
- Production server addresses require HTTPS. Debug builds also permit HTTP for
  localhost, `127.0.0.1` and the emulator host alias `10.0.2.2`. The shared
  native renderer resolves resources inside designs separately.
- The app checks for room limits on every connection, including reconnects. Each
  join sends `maxEventBytes`, one sixteenth of the app heap up to 64 MiB. A
  server with room limits closes an oversized connection with code 1009 before
  sending the message, and the app offers a manual retry.
- Each join also asks for composed frame views with `ifEnabled`. When the server
  agrees, the room sends frame metadata and the app reads HTML in small pages
  from `/api/canvases/:id/frame-views`. Otherwise frames arrive whole.
- Frames larger than the 10,000 px renderer limit remain in the canvas with a
  placeholder and HTML export. Other frames and pages stay editable.
- OAuth providers and live AI generation still require the corresponding server
  configuration/model account, just as on iOS. Provider redirects must be tested
  with real accounts before store distribution.

## Validation

Use a disposable emulator or a separate application ID for instrumentation.
The test fixture clears its target application's session and settings preferences
and selects a local test server. Keep personal installations out of the test run.

JVM tests cover server-address validation, provider callback challenges and
expiry, canvas deletion permissions, legacy pages, frame limits, snapping,
model-account selection and frame layout/version round trips. Instrumentation tests exercise
the real native renderer (CSS, SVG, Unicode, system fonts, network images and
tiles), inert element edits, cookie persistence, live page/reconnect behavior,
on-demand frame HTML, version-conflict rejection, layout-preserving undo, model selection,
and the Compose sign-in/create/edit/undo/comment/prompt flow against an isolated
local HTTP/WebSocket fixture. These tests do not send prompts or mutate data on
Doop Cloud.

The instrumentation suite also covers signup timing, legal documents, native
profile and model settings, task-bounded notifications, large captures,
guidelines, reports, blocking, retrying oversized canvases, server capability
checks on reconnect, Undo across collaborators and clipboard isolation. It covers
search focus and Back, selector touch sizes, account deletion with and
without a password, permission changes, server switching, failed startup, slow
sign-out, late session cookies and a live connection missing its initial snapshot.

The inspector tests cover immediate locking and unlocking followed by a
versioned save, collaborator changes, dimension validation, HTML drafts
and selection scope.

For visual checks, use a sample workspace with owned and shared canvases.
Compare light and dark themes, then try a long email on a narrow screen at
135% and 160% text. Check that the password and actions stay visible above
the keyboard. Clear a search, submit another, dismiss the keyboard and
press Back. Check the thumbnail, filter and layout after each step. Repeat the
launch and canvas zoom checks with the animator duration scale set to zero.

Before distribution, check 16 KB page alignment of the native libraries and APK,
launch a signed copy of the minified release, and exercise sign-in, agreement,
editing, reconnect and moderation against the server it will use.

## Android visual identity and zoom rendering

The Android theme follows Doop's neutral white/graphite palette, Disc-D mark,
variable Inter and Hanken Grotesk fonts, and Lucide icons. Font weights and every
Material color role are specified so dialogs, sheets, and controls do not fall
back to the default purple theme. The controls and send action use ink. Blue identifies selected artwork and
alignment guides.

Bitmap dimensions use the same double-precision multiplication as the Rust
renderer. Crops smaller than one physical pixel receive a one-pixel backing
buffer; allocation headroom keeps rounded exports below the native limit.
Instrumentation covers fractional zoom and subpixel crops of tall frames.
Preview failures remain inline, with an explicit retry, and do not loop modal
alerts or continuously rerender a failed tile.
