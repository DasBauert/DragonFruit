# App Sandbox

`npm run sandbox:df` runs the real desktop app in a sandbox that a script or a
coding agent can drive on its own: start it, load models through the same path a
dropped file takes, click through the UI, wait for what the app logs, check a
print file for islands, and stop it again. It is the way to see a change working
in the app without someone at the keyboard.

Windows only: it reaches the webview over the Chrome DevTools Protocol (CDP),
which WebView2 offers and WebKit does not.

## What makes it a sandbox

The sandbox is a debug build under its own app identifier,
`org.openresinalliance.dragonfruit.sandbox`, compiled through Tauri's
`TAURI_CONFIG` overlay into its own target directory (`src-tauri/target/sandbox`).
Everything the app derives from its identifier is therefore separate from the
user's DragonFruit:

- settings, printers and the WebView2 profile (`%APPDATA%` and `%LOCALAPPDATA%`
  under the sandbox identifier);
- the recovery folder, so an autosave of an untitled sandbox scene can never
  replace the user's own (`%APPDATA%\org.openresinalliance.dragonfruit.sandbox\autosave\scene_autosave.voxl`);
- the log file;
- the single-instance lock, so the sandbox runs beside an open DragonFruit
  instead of handing its arguments to it.

The app's stdout, which carries every log line of both the native side and the
webview, goes to `%TEMP%\df-sandbox\app.log`; the commands below read it from
there.

What it shares: the dev server on port 3005 (an already running one is reused,
otherwise the sandbox starts `npm run dev`) and the working tree it serves.

## Commands

| Command | Does |
| --- | --- |
| `start [--no-build] [--fresh] [file ...]` | Builds the sandbox app (incremental after the first build), starts the dev server if needed, launches the app with CDP on port 9222, waits for the scene canvas, then imports the files |
| `import <file ...>` | Loads models by path, as a native drop does, and waits until each is processed |
| `mark` | Remembers the end of the log; `wait` and `log` read from there |
| `wait <regex> [seconds]` | Waits for a log line after the mark |
| `log [regex] [--all]` | Prints the log after the mark (or all of it), without the webview teardown noise |
| `clicktext <text> [index]` | Clicks the innermost visible element whose text, `aria-label` or `title` is (else contains) that text, with trusted input |
| `fill <label> <value>` | Types a value into the input next to a visible label and confirms it with Enter |
| `islands <scene.voxl \| print.nanodlp> [--printer bundle.json] [--threshold 128]` | Reports every region of a layer that starts in mid-air; a scene is sliced first |
| `stop` | Ends the sandbox app, and the dev server if the sandbox started it |

`--fresh` deletes the sandbox's app data first, so the app starts on its first-run
onboarding. Without it, settings and the chosen printer persist between runs.

The UI follows the system language, so the texts `clicktext` and `fill` look for
are the ones on screen: the support tab's button is titled "Build and tune
supports" on an English system and "Stützen erstellen und anpassen" on a German
one. To list what is clickable:
`npm run profile:df -- eval "[...document.querySelectorAll('button')].map((b) => b.title || b.innerText).join(' | ')"`.

Everything else goes through the CDP driver, which connects to the same port:
`npm run profile:df -- eval|click|clickdom|key|drag|zoom|shot …`
(see [Performance Debugging](performance-debugging.md)).

## A session

Automatic supports with ball tips, checked for islands (English UI, with the
onboarding done once):

```bash
npm run sandbox:df -- start path/to/model.stl
npm run sandbox:df -- clicktext "Build and tune supports"
npm run sandbox:df -- clicktext "Disk"            # opens the Tip Shape list
npm run sandbox:df -- clicktext "Ball"
npm run sandbox:df -- fill "Ball Diameter" 1
npm run sandbox:df -- clicktext "Automatic"
npm run sandbox:df -- mark
npm run sandbox:df -- clicktext "Generate Supports"
npm run sandbox:df -- wait "SceneAutosave\] VOXL chunk delta" 120
npm run profile:df -- shot out.png
npm run sandbox:df -- islands "$APPDATA/org.openresinalliance.dragonfruit.sandbox/autosave/scene_autosave.voxl"
npm run sandbox:df -- stop
```

`mark` before an action and `wait` after it, rather than `wait` alone: the line
may already be written by the time `wait` starts. A command that fails or times
out prints one line and exits non-zero.

## Checking a print file for islands

`islands` groups the solid pixels of each layer (at or above the threshold) into
4-connected regions. A region none of whose pixels is solid in the layer below
starts in mid-air and is reported with its layer and pixel position. Layer 1
stands on the plate and is never reported.

It reads the layers of a NanoDLP file, a ZIP of one PNG per layer; CTB and GOO
cannot be read layer by layer. Given a scene (`.voxl`), such as the sandbox's
autosave, it slices it first through the headless slice, which builds the same
slice mesh as the app. It uses the Saturn 2 bundle in `scripts/bench/printers`,
or the bundle `--printer` names, switched to NanoDLP output. A scene of a few
hundred layers takes about a minute.

A reported island is not always a support's fault: a model area that no support
reaches starts in mid-air too. To tell the two apart, compare against the same
scene without the change.

## Constraints

- The first `start` builds the app from scratch into its own target directory,
  which takes as long as a first `npm run tauri:dev`.
- Port 9222 is fixed, because `npm run profile:df` connects there.
- `stop` ends only the processes the sandbox started.

## Related

- [Performance Debugging](performance-debugging.md): the CDP driver and profiling
- [CLI Reference](../reference/cli.md): the headless scene and slice commands
- [Island Detection](island-detection.md): the app's own island scan of a model
