# reply: reading what comes back

## Every eye_drive reply

It opens with what you decide the next move from:

```
● tap Button "Export…" [812,430 90×24] → answered in 84ms: sheet-opened Notes sheet — "Format" [Cancel | Export]
● tap Button "Export" [900,610 80×24] → ✗ NO ANSWER: it lit up under the finger and nothing else happened: …
STOPPED THERE, at rest where it pressed. The press on Button "Export" got no answer, and the hand does not act again until a press is answered.
NOT DONE: "Name" tap
NEW SINCE YOUR LAST LOOK (+ came, ~ changed, − went):
  + Sheet [390,240 260×120]
  + Button "Cancel" [410,310 90×32]
  ~ StaticText "2 items" was "1 item"
```

| after the arrow | meaning |
|---|---|
| answered in N ms: … | what the first sign was: an accessibility event, the thing's own value, or where the screen changed (and what was there). Check that it is the answer you expected: "the screen changed at StaticText "Status"" is not the popup |
| nothing to do: … | already so: the tab was selected, the field had the focus |
| ✗ NO ANSWER | the press reached that thing and nothing came of it. The hand stopped |
| cannot tell | the screen was already moving there; the hand went on |

| other lines at the top | meaning |
|---|---|
| STOPPED: … came up … | a window, sheet, popover or dialog your plan did not name, what it says and its [buttons]. That is news: report it, then deal with it |
| ✗ MISCLICK … | a person would have pressed something else here: what was there, until how many ms before the landing, what came. A defect of the app's, not of the hand: report it |
| It is HOLDING the left button | a pull that stopped halfway: go on from there or `up` |
| The two fingers are STILL ON the trackpad | the same with two fingers: go on, `fingers back`, or `lift`, which decides it |
| TOUCH at …: it followed · it resisted · it ticked · let go … | what a thing made of two fingers, from landing to rest: `guide:"fingers"`, What a touch came to |
| … answers the pointer / does not | whether anything on it changed when the hand came (a hover) |

"New" compares the app's windows, popups and named controls with the last reply. What only moved is not listed, nor
what changes by itself. "(outside the watched window)": the hand cannot go there; open a session on that window. "the
same windows and the same controls" after a press that should have opened something means it did not.

Then what the hand did (elements passed over, presses, where it is now), the screen (moving / still), what a viewer
noticed during this call and what the app told accessibility. `end:true` repeats what was found on the way
(FOUND WHILE DRIVING: put these in what you report) and ends on the session as a MENU (below): the verdict, the worst things noticed, and one line per section of what was logged.

Words and numbers are the whole interface: what the frames showed is said below, what a still frame holds by
`eye_snapshot`, what a run logged by `eye_report`. When none of them answers a question, the answer is to say which
measurement is missing.

## WHAT IT LOOKED LIKE

It opens with a verdict: SMOOTH · MOSTLY SMOOTH · ROUGH · BROKEN · NOTHING MOVED. Then, for a motion well
below the display's rate, WHERE THE FRAMES WENT: lost IN the app (its code did not send them), AFTER the app (it sent
them and the window server did not show them) or on both sides. AFTER is a place, not a verdict on the code: the server
draws whatever the app's updates change, so an app that changes too much per update loses its frames there too, and the
filming takes its part: the line says how much, or that it could not be read. Look there first. Then, worst first, each thing a
viewer would have noticed: freezes, judder, jumps, flashes, slow answers to input.

- ✗ = clearly visible
- ~ = visible if you look
- · = a fact, not a defect ("at rest 125ms … between motion 2 and motion 3": one thing had ended before the next began;
  not a freeze; "the hand stood still": what it holds stood because your own hand paused)
- "while the hand went on 140pt …: what it holds did not follow" = the thing in the hand stood still though the hand did
  not. Either it is meant to (a snap, a threshold, cells) or the drag was not answered

Read the verdict; open what you need from the menu.

NOT SEEN IN FULL, SAW NOTHING or "⚠ NOT SEEING" mean exactly that: do not report on that stretch as if you had
watched it. THE EYE WAS SHUT names a stretch the capture missed.

## moved by:

Under a motion: the engine fitted to its frames.

| line | meaning |
|---|---|
| SPRING | damping ratio, response, and the SwiftUI call that reproduces it |
| TIMING CURVE | its name or cubic-bezier, and the duration |
| PER-FRAME LERP | the factor; "frame-rate dependent" = it fell behind where frames dropped |
| BOUNCE | gravity and restitution |
| "or equally:" | the frames cannot tell two engines apart |
| "nothing simple" | no single engine: driven by hand, retargeted, or several at once |
| "it dimmed / brightened in place" | a fade |

These are measurements: whether it is the right motion is your call. For reference, SwiftUI's `.smooth` is bounce 0,
`.snappy` 0.15, `.bouncy` 0.3, all 0.5s.

## why:

Under a freeze: its cause, from the probe inside the app. Either how long the main thread was blocked and in which
function, or that it was free and the frames were lost after the app. The function is the deepest one of the app's own;
"the frameworks alone" = none of the app's own was running, and what they were at. "3 of 4" instead of a percentage =
too few samples to tell a share. "(4.9ms of it the-eye's own probe)" = that part would not be there without the probe.

With the probe, FROM INSIDE THE APP also gives, per moving layer:

- "declared:" the Core Animation animation the code attached
- the same fit as "moved by:", on the layer's exact values
- "✓ it ran as declared" or "≠ …"

No "declared:" means the app drives the value itself each frame (SwiftUI on macOS does).

When the probe could not go in, one line says why (no Debug build, Xcode is debugging the app) and "why:" is missing.

## WHO WAS LATE

Under a freeze: the app committed nothing / the window server was late / nothing changed. Per motion: how often the
app committed, how many frames reached the display, what moving cost in energy. These come from signposts, and from
dtrace and powermetrics where sudo allows them without a password (`guide:"measure"`). Nothing ever asks for one.

## THE RECORDING'S OWN COST

What the numbers hold that is not the app's: the probe's part of every frame on the app's main thread, the frames the
filming cost (what the window server made a second, and ms for each, filmed and right after), the-eye's own processes.
FILMING COST FRAMES = the frame rates in this report are lower than what a person sees: compare runs with each other, and
do not go looking in the app for frames the film took. A probe that takes 5% of a
frame or more distorts the frame rate: narrow it (`probe:{match:["…"]}`) or take the final numbers with `probe:false`.

## what the app told accessibility

Value changes, focus, windows, sheets and announcements, placed on the recording's clock. Under "answered …" it says
who was first: "the app knew first" = the wait was in drawing, not deciding. If the app told accessibility nothing,
assistive technology was not told what changed.

## YOUR FINGERS

At the end of a session that watched: each two-finger touch the user made (`guide:"fingers"`).

## "## at rest" (eye_snapshot)

What one still frame says by itself: text sizes and the weakest contrast (WCAG), a thing 0.5–3pt off its neighbours'
line, uneven gaps, overlaps, a label cut by the window, the shape of each corner (circular arc or continuous, with
radius). The rules are narrow on purpose: an empty line means "nothing plainly off", not "perfect".
`measure:false` skips it.

`shapes:true` adds `## shapes`: every flat area of the frame, largest first, as `#colour [x,y w×h]` in global points,
with the share of that box it fills when it is not a plain rectangle (a rounded bar ≈ 97%). A gradient is one area;
an edge ends it. This is how wide a bar is, where a pill starts and how big a gap is when no element carries it.

## The menu (eye_report)

`eye_report {}` is the open session's run (else the most recent). `run` takes another by the name its session ended
on, or by its whole `label`: this session's first, else the newest of anyone's on this machine. The first line says
which run it is, of which app, and, when it is not this session's own, how old it is. A label nobody used is an error that lists
what comes close. The session's last reply ends on the same menu. Every thing the run logged has an id: a section letter and a number.

| section | what is in it |
|---|---|
| N | what a viewer noticed, worst first (✗ ~ ⚠), each with its why; on a web page also what it said went wrong (console.error / warn, uncaught exceptions) |
| R | the facts: answers to presses with their latency, what moved each motion |
| M | the motions: what drove each (a SPRING, damping ratio, response · a TIMING CURVE · a PER-FRAME LERP) on its line, fps, hitches, worst gap, extent |
| S | main-thread stalls the probe measured: how long, the app's own code, the leaf, the stack |
| F | functions blamed: the app's own first, then what the frameworks did alone, by main-thread time across the stalls (and Instruments samples with `profile`) |
| C | CPU and energy: the whole run, the recording's own cost, then each quarter second (CPU %, mJ, wakeups, GPU mW and window server as root) |
| A | what the hand did: each press, scroll, gesture, on what and where |
| E | what the app told accessibility, each line timed against the press and the motion it fell in |
| U | the elements on screen as the session ended (role, name, frame, what they sit in, what the hand did there) |
| L | the layers (or page elements) that moved, by how far, with their place in the layer tree |
| X | more readings: the probe's own report, the page probe, under the pixels, touches, a command's output |

- `open:"S"` lists a section; `open:"S1"` opens one thing and AROUND IT: the press before it, the stall under it,
  what was noticed and moving then, the cost then, what the main thread was doing then, what the app said, the layers that moved most then (each with its
  tree), the functions blamed, and the element and layer at its place on screen.
- `find:"…"` searches everything in plain words and answers grouped by section. Kind words pick sections (freeze,
  stutter, jump, cpu / energy / heavy, function / blame / why, element / button / field, event, tap / press, motion /
  spring, layer / view / tree, slow / latency); most / worst / longest rank by what that section measures, least
  the other way, first / last by time; `after 2s`, `before 3s`, `at 1.2s`, `between 1 and 2s` narrow the time; any
  other word or "quoted phrase" must appear (a name on screen, a function, a role; a plural finds its singular).
  "what blocked" / "why" answer with the functions blamed first, by the time they held the main thread.
- A session still open: the menu is the run so far, and ids can move as it grows.

The tables underneath, for numbers:

| view | |
|---|---|
| `summary` | what a viewer would have noticed, then one row per motion: fps = new images per second against the display refresh; stall% = observed refreshes with no new image (a lower bound); hitch = a gap ≥ 1.5 frames, long ≥ 3; jumps = abrupt speed changes of the moving edge; w/h = its extent in points |
| `timeline` | binned time series (frames, idle, worst gap, % moved, luma, extent); `bin_ms` default 50 |
| `stacks` | what the main thread was doing between `from_s` and `to_s`, in functions (`guide:"measure"`); `match` follows one word |
| `explain` | the worst on-screen gaps joined with where the pointer was, the element under it, the step that ran and, with `profile`, the app's main thread |
| `hover` | every change of the element under the pointer |
| `compare` | `runs:["before","after"]` (names or labels) side by side against the first |
| `probe` | every layer the probe logged in the run; `layer_id` one layer's series tick by tick, `match` by name |

`from_s` / `to_s` narrow any of them to a stretch.

## When something did not run

- "NOT RUN, nothing was sent": read the reason; nothing reached the app.
- "QUEUED, not run": another agent session is driving. Call again within 20s to keep your place.
- "the lock engaged on try N": it was refused first (the line says why) and then taken; the call ran.
- A list of running copies with choices: several builds of the app run. Pick with `duplicates`
  (`guide:"session"`).
