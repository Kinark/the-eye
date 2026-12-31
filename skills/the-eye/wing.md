# wing: a line of words, flown by a hand

`eye_drive {wing:'…'}` flies the hand through its words. Words are separated by spaces. Write the next move, read the
reply, write the one after it. Wings and exact `steps` mix freely in one session; when a call carries
both, the wing runs first.

```
eye_drive {app:"Notes", wing:'"New Folder" tap'}             opens a session; one press, and what it brought
eye_drive {wing:'"Name" tap'}                                the next one, chosen from what the reply showed
eye_drive {app:"Calculator", wing:'"7" tap "Add" tap "3" tap'}   a short plan: this press and two after it
eye_drive {wing:'"Open" tap expect:"Save" 400,300 tap'}      a place, once what you expected is there
eye_drive {app:"Music", wing:'"Volume" down E to:"Volume = 50" up'}    a drag, until it is there
eye_drive {wing:'400,300 scroll down to:"Export" "Export" tap'}        a scroll, until the thing is in sight
eye_drive {wing:'slow E'}                                    keep going east…
eye_drive {wing:'S'}                                         …now bend south, from the speed it has
eye_drive {end:true}                                         let go, free the input, the verdict for the whole session
```

## How far ahead

As far as a person plans: the press they are on and two after it, on what you have seen.

- Three presses in a call at most (a drag is one, and so is letting go of the trackpad).
- After a press the screen is another one. Aim the next move by name, or say first what you expect: `expect:` `gone:`
  `until:` `check:` `js:`. Not `x,y`, not a way to go, a scroll or a gesture. `rest`, `settle` and `until:"!moving"`
  only let time pass: they do not look. After `tap anyway` the screen is still the one you saw.
- After a scroll, don't press a place: something else is there now. Press a name.

A call that goes further is not run: it comes back with the part of it you may send. Send that part and read the reply;
don't write the same course in other words.

## What stops the hand

It looks while it flies. It brakes, does nothing more and says why when:

- something came up that your plan does not name (a sheet, an alert, a popover, a menu), also in mid-flight. "came up
  349ms after the press on …": that is what your press brought, or what the app did by itself. Name what is in it, by
  its exact name, or `expect:` it, and it is no surprise;
- the thing it was going to went away or got covered;
- another control is at the `x,y` you gave than when it set off;
- a goal cannot be reached: the slider does not follow, the list is at its end.

"✗ MISCLICK: a person would have pressed Button "Delete" here, going for Button "Keep"…": the two traded places, or one
slid in, too late for a person to correct. The hand followed the right one, or pressed nothing. Report it as a defect,
with what was there, what came and how many ms before.

## A press has to be answered

The hand does not act again until the app answered its last press (`tap`, the `up` of a drag, `press`, `force`) or
scroll (something has to move).

- An answer is anything the press did: something changed on the screen outside the button itself, the app told
  accessibility something, the thing pressed changed its value or name or went away, a window or popup came. A button
  lighting up under the finger is not one, nor is what changes by itself (a clock, a spinner).
- It is waited for up to 0.8s, 2s when the next word is a thing by name (it may be what the press is bringing). It goes
  on the moment the answer is there, so a press that works costs next to nothing.
- NO ANSWER: the hand stays where it pressed, nothing after it is flown, and the reply says NOT DONE and what is in
  sight. The press did reach what the line names; what should have happened did not.
- "cannot tell": the screen was already moving there. The hand goes on; judge from what is new.
- `rest`, `settle`, `until:`, `expect:` after a press only let time pass; the rule holds for the next word that acts.
- `tap anyway` goes on without an answer: for a press that has nothing to show, or a second press on purpose while the
  first is still playing.

## The words

| word | what the hand does |
|---|---|
| `"Name"` · `Button:"Name"` · `#identifier` | fly to that thing, found in the app's accessibility tree as it is right now. Exact name beats prefix beats substring; things that can be pressed win ties. `Button:` says which kind, `#` goes by accessibility identifier |
| `x,y` | fly to a point (global points, top-left origin) |
| `N NE E SE S SW W NW` or `↑↗→↘↓↙←↖` | with a distance in points: that far that way. Without: keep flying that way until the next wing, the window's edge, or `coast_ms` after the reply (default 1500) |
| `tap` `tap2` `tap3` `rtap` | click, double, triple, right click what is under the hand |
| `… anyway` | after a `tap`, `up`, `press`, `force` or `scroll <px>`: don't wait for its answer |
| `expect:"Name" [ms]` · `gone:"Name" [ms]` | wait until that thing is there to be touched · until it is gone (default 2000ms); the wing stops if it does not happen |
| `down` `up` | press and release: a drag is `down`, some moves, `up` |
| `E to:"Volume = 50" [ms]` | pull (after `down`) or fly that way until the thing says so: `=` `>=` `<=` `>` `<`, a number or a text; `"Sidebar.w >= 300"` goes by its x, y, w or h. It corrects itself, back too. For anything that shows a value, use this and not a distance. Also `to:"Inspector"` (in sight), `to:"!Inspector"` (out of it), `to:"a.h >= 260"` (the screen), `to:tick`, `to:end`: `guide:"fingers"` |
| `scroll down to:"Export" [ms]` · `scroll down to:end` | scroll until that thing can be touched where it is · until the list ends; the pointer has to be over the list |
| `scroll up\|down\|left\|right <px>` | a two-finger scroll at the pointer, named by where the PAGE goes (`scroll down` = further down a list, whatever the Natural scrolling setting). Exactly that many pixels; it lands and lifts by itself |
| `fling up\|down\|left\|right <px>` | the same with momentum after the fingers lift |
| `fingers down to:tick` · `fingers …` · `flick` · `lift` | two fingers that land on the trackpad and STAY DOWN, for a thing that follows them, named by where the FINGERS go: the opposite sense of `scroll`. How they leave decides what it does. Its own chapter: `guide:"fingers"` |
| `pinch <scale> [ms]` · `rotate <degrees> [ms]` · `zoom` · `swipe left\|right\|up\|down` | trackpad gestures where the hand is (pinch 2 = spread to double, 0.5 = pinch to half; rotate + = clockwise; `zoom` = smart zoom; swipe left = back in browsers) |
| `press [ms]` · `force [ms]` | Force Touch: stage 1 · a force click |
| `rest <ms>` | let time pass (default 200); a heading keeps flying meanwhile |
| `settle` | wait until the screen is still (up to 2000ms, or the number after it) |
| `halt` | brake where it is |
| `slow` `walk` `brisk` `fast` `<n>/s` | pace from here on: 220 / 450 / 700 / 1200 points a second, or a number. Default 700 (the `speed` argument sets it too) |
| `until:"expr" [ms]` | wait until the expression holds (default 2000ms). Expressions: `guide:"steps"` |
| `check:"expr"` | stop the wing unless it holds |
| `layer:"label"` | fly to that probe layer, where it is right now |
| `el:"…"` `type:"…"` `key:"…"` `goto:"…"` `reload` `js:"…" [ms]` | websites only: `guide:"web"` |

## How it moves

The hand has mass: position and velocity are integrated 120 times a second and velocity eases toward what was asked.
A target followed by another target is passed through, not stopped at, so a change of direction is an arc. A target
followed by a press is landed on. A named thing is looked at again every 30ms while the hand flies, and the aim moves
with it. One that is not there yet is looked for during 1.5s before the hand gives up.

Pace is how much of the way is already decided. A person needs 117 to 160ms to correct a reach, however fast they go,
so at `slow` about 30pt are flown before they can, at `brisk` about 100pt, at `fast` about 165pt. The hand itself
corrects faster than that at any pace: when something moves or appears that close to a landing, the press may still be
right and a person's would not have been.

A hand left on a heading (`E` with no distance) keeps flying after the reply for `coast_ms`, then brakes by itself.
The next wing turns it from the speed it has.

## What it will not do

- Reach for a thing that is not in sight. A name that matches nothing ends the wing with the list of what IS there;
  a thing with something else over it is not flown to ("Button "7" is there but not in sight: Finder's sidebar is
  over it").
- Press a control that is disabled: "Button "Save" is disabled: not pressed".
- Press something else. A `tap` after a named thing is only sent if that thing is what is under the hand at that
  moment. "did not press: under the hand is …" means the app put something else there while the hand was landing. A
  person coming at that pace may well have pressed it: report it.
- Act unseen. Nothing is sent to a window that is minimized, hidden, on another Space or on a sleeping display, and
  the hand brakes where it is if the capture goes blind.
- Leave the app. Presses and gestures land only on the session's app.

## What comes back

First each press with its answer, where the hand stopped if it did, what was NOT DONE, and what is NEW SINCE YOUR LAST
LOOK (`guide:"reply"`). Then every element the pointer passed over, in order, with the stretch it covered and for how long; each press, where it
happened and on what; where the hand is now and the state of what is under it
(disabled, selected, value, help); if it is still flying, what lies ahead on its line and in how many
milliseconds. Then, as after every call: the screen (moving or still), what a viewer noticed during this call, what
the app told accessibility. The element tree is shown when a session with a hand opens
(`look:true` later shows what changed in it since; `eye_inspect {process}` all of it): take the names for the next wing from it.

A wing that cannot be read is not flown at all: the reply names the word and nothing is sent.
