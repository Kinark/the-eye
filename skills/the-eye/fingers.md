# fingers: two fingers on the trackpad

For a thing that FOLLOWS the fingers: a notch pulled open, a sheet that rubber-bands, a wheel, a scrubber, pages that
turn. `fingers` are words of a wing (`guide:"wing"`). Put the pointer on the thing first (`"Name"` or `x,y`), then the
fingers.

They point the other way from a scroll: `scroll down 300` names where the PAGE goes, lands, travels exactly that far and
lifts. `fingers down 60` names where two FINGERS go on the trackpad (points, y down). They land and STAY DOWN: what is
under them follows as under a drag. The events are the ones this machine's trackpad would send.

## Pull until it is so

A scrub is not a distance. Say what it is for, and the fingers go that way, look the whole time, slow down as it gets
near, brake, let the thing come to rest and look again. They stay down there.

```
eye_drive {app:"MyApp", wing:'"Notch" fingers down to:tick'}          until the app ticks under them. Look at it there…
eye_drive {wing:'fingers back lift'}                                  …and call it off: back to where they landed, let go
eye_drive {wing:'"Hours" fingers up to:"Hours = 5" lift'}             a wheel, to the middle of the row
eye_drive {wing:'"Notch" fingers down to:"Settings" lift "Settings" tap'}   until Settings is in sight, then press it
```

| after `fingers <way>` | they go on until |
|---|---|
| `to:"Hours = 5"` | a thing says it (`=` `>=` `<=` `>` `<`, a number or a text). They correct themselves, back too; on a thing with rows or detents they stop in the middle of one |
| `to:"Panel.h >= 300"` | a thing is there or that large: its x, y, w or h |
| `to:"a.h >= 260"` · `to:"e.w >= 400"` | the screen itself is: `a` = what hangs from the top edge, `e` = all that changed since the session opened. For a thing drawn by hand that accessibility does not know |
| `to:"Settings"` · `to:"!Settings"` | that thing is in sight · is out of it |
| `to:tick` · `to:tick 3` | the app makes its haptic tick (the third one). A tick is often "let go now and it changes": the most telling place to stop. Needs the probe in the app |
| `to:end` | it gives no more: the end of a rubber band, of a wheel, of a panel |

A number after it is how long it may take in ms (default 12000). `slow` and `walk` before it set the pace. A trackpad
ends: after 560pt across or 500pt up and down the fingers are at its edge. Going for an exact value they then come up,
at rest, and land again ("in 2 strokes"), if the thing keeps what it was given; otherwise they stop there and say so.

When it cannot be, the hand says why ("does not follow", "stops at 23", "nothing follows the fingers here") and the
fingers STAY DOWN: to let go is to decide, and that is yours. Go on from there, `fingers back`, or `lift`.

## Letting go

How they leave decides what the thing does, as much as where it is:

| words | how they leave |
|---|---|
| `lift` | at rest: they settle first, then come up. What decides is where the thing is |
| `flick` right after a stroke · `flick 900` | at speed (that many points a second), along the stroke's last direction; the thing coasts with momentum: `fingers down 60 flick 900`. Under about 320pt/s a trackpad sends no momentum, and neither does this one. An app that smooths the speed over its events sees less of a short stroke: 40pt at 1300 read as 650 to 970 |
| `fingers back lift` | from where they landed: calls it off |
| `fingers land` | they come down and do not move: stops a thing that coasts |

After a `lift` or a `flick` the hand watches until the thing is at rest and says what became of it. To catch it in
mid-flight, write the next `fingers` right after: `fingers down 120 flick fingers up 40`.

Three presses and lifts in a call at most. Try the same pull with different endings (short of the tick, just past it, a
short fast flick, there and back) and compare what the reply says: that is how a scrub is tested.

## What a touch came to

Every touch is read off the recording against the fingers' own path:

```
TOUCH at 3.66s: 160pt down in 1.31s
  it followed: the height of what hangs from the top edge went 62 → 165pt, 0.64pt for each point of the fingers, 52ms behind them
  it resisted from 102pt on: 0.08pt for each point there
  it ticked 1×, with the fingers at 150pt
  let go at rest → it WENT ON by itself: 180 → 261pt in 0.25s
```

- it followed: which reading goes along with them, how much it gives, how far behind it is (with a spring between them
  50ms is normal, 100 feels like syrup). "the first 24pt did nothing" = a dead zone, or an axis being decided.
- it resisted: from there on it gives less than half: a rubber band, or its end.
- it ticked: where the fingers were at each haptic tick, also on the way back.
- let go: how fast, then WENT ON (it committed), WENT BACK (it did not), stayed, or fell back part of the way. "past it
  first" is the overshoot. "let go: Slider "Hours" still says 5" is what the goal went by, read again at rest.
- "nothing grew or moved along with them": a list or a wheel that scrolls inside its own frame. Go by its value.
- "NOTHING on screen changed": it does not follow. That is a finding when it should.

## Strokes

Fingers move in TWO dimensions: do not drive them along one axis unless the thing under them only has one.

| words | what the fingers do |
|---|---|
| `fingers up\|down\|left\|right\|<compass> <pt>` | a line |
| `fingers <dx>,<dy> <dx>,<dy> …` | ONE curved stroke through those offsets (y down). It never stops at a point, so corners are turns: `fingers 30,18 -22,30 -35,-8 12,-34` |
| `fingers orbit <r> [turns]` | a circle back to where it began; negative turns = the other way round |
| `fingers wander <r> [ms]` | roams within r of where it is, differently every time, and comes back (default 1500ms) |

By distance, when the movement itself is what you want, not where it leads. They land with the first stroke; every
further stroke is the same touch (began once, ended once), exact to the pixel. A stroke that nothing follows ends the
plan. When they stop they tremble by a point for a moment, as fingers do: that is how an app learns they stopped.
Strokes written one after another are flown as ONE movement: the fingers slow into bends and run on the straights, as
a hand does. `rest`, `settle`, `until:` and `check:` between strokes keep the fingers where they are; any other move
lifts them first.

## Kept up until the next word

For a moment, not to fill time (a held wave is a tremor):

| words | |
|---|---|
| `fingers wave <±pt> [times a second] [way]` | back and forth; the way is up/down/left/right or a compass word |
| `fingers stir <r> [turns a second]` | circles; a negative rate turns the other way |
| `fingers roam <r>` | anywhere within r |
| `fingers go <way>` | on and on that way at the pace |
| `… along <dx>,<dy> [ms]` | added to a wave, stir or roam: the place itself travels meanwhile |
| `fingers calm` | whatever they kept up dies away; they stay down |

## Let them play

To PLAY with something, do not compose it stroke by stroke. Put the pointer on it and say
`fingers play [gentle|lively|wild] [size in points] [up|down|left|right to begin]`, then rest for as long as you
want to watch:

```
eye_drive {app:"NOOTCH!-Dev", wing:'756,14 rest 600 fingers play rest 12000'}
```

The hand sees the screen twenty times a second and plays in phrases, as a person does: a pull to see what the thing
does and further while it grows, a wave where it answers, a shake, a slow slide across, further than it has been,
held stretched and let go, thrown with a flick. It lifts to watch the thing settle and lands again by itself; where
the screen jumped without the fingers doing anything new (a POP) it goes slowly back over that place.

They go on while you think. Steer with the next call: a stroke you write sends them that way and they play on from
there, `fingers play wild 90` changes how, `fingers calm` stops the play with the fingers still down, `lift` ends
the touch.

## The reply while fingers are down

It is short and does not wait for the screen to stop (it will not, the fingers keep going): where they are and what
they keep doing, how far the thing went, what they did (pull, further, wave, shake, slide, far, flick then THROWN,
LIFT, POP), where the screen gave most and how far the thing went, with the time of each extreme. Read it, then
answer with the next fingers word. `brief:false` gives the full reply instead.

How long they stay down after a reply:

- left down at the end of a stroke: `hold_ms` (default 20000), then they lift by themselves; the reply says so either
  way. So you can answer what you saw with the next stroke without the app seeing a lift.
- `hold_ms` is kept for the session once given (up to 60000).
- A wing with anything kept up or `fingers play` has no end, so the session shows the full 3·2·1 lock warning.

The user's Esc ×6 stops the fingers as well as the lock.

## Learn how the user moves

Watch them: `eye_drive {app, hands:false, seconds:20}` while they play. Every recording listens to the trackpad, and
the report ends with YOUR FINGERS: each two-finger touch they made (when, how long, travel, speed, how often it
turned back, whether it left with a flick).

`fingers like:"last" [n]` in a later wing plays touch n back exactly as they made it, on its own clock ("last" or a
run's name; default the longest touch). One that left at speed is thrown again: the fingers lift and the thing
coasts. One that came to a stop leaves the fingers down.
