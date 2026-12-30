---
name: the-eye
description: "Drive a macOS app (SwiftUI or AppKit) or a website yourself with the the-eye MCP tools, step by step: press things by name, read what each press did and what appeared, decide the next move, and hear what a viewer would have noticed (fps, freezes, judder, the spring or curve behind each motion) and why. Use after a UI change builds and before saying it works, to reproduce a UI bug, to click through a flow, and whenever asked to verify, measure or feel an animation, a gesture or an interaction."
---

the-eye: your eyes and hands on a macOS screen. You drive; it tells you what each press did, what is there now, and what a person watching would have noticed, and why.

USE IT BY DEFAULT: this is how you test a macOS app's UI (SwiftUI or AppKit), or a website, yourself. After a UI change builds, start the app and verify it here. Don't hand the check to the user ("try it and tell me") unless they say they'll drive.

DRIVE, DON'T SCRIPT. You are at the wheel: act, read what came of it, decide the next move from that. Plan as short as a hand does: the press you are on and at most two after it. After a press, aim by name or say what you expect (expect:"Save"), never at a place: you have not seen that screen yet. A longer course is not run.
1. OPEN: eye_drive {app:"MyApp"}. The reply lists what is in sight, by the names you aim with. app_path starts the app; url:"localhost:3000" drives a website instead (its dev server must be running).
2. ACT: eye_drive {wing:'"Export…" tap'}. One press when you don't know what it brings; to look at a thing first, go there (wing:'"Export…"') and read what it is.
3. READ THE TOP OF THE REPLY: each press and its answer ("→ answered in 84ms: sheet-opened …" or "→ ✗ NO ANSWER"), then what is NEW SINCE YOUR LAST LOOK, with names and places. Your next move comes from there. Back to 2.
4. END: eye_drive {end:true}: what the whole session looked like.
A wing is words flown by a hand ('"7" tap "Add" tap "3" tap'); `steps` are exact (timings, gestures, measuring).

THE HAND STOPS WHEN THE APP DOES NOT ANSWER. It does not act again until its last press was answered: a button that did nothing stops it there, and the reply says so, what was NOT DONE, and what is in sight. It also stops, in mid-flight too, when something comes up that you did not name (an alert, a popup) or its target goes. Those are findings, like "✗ MISCLICK: a person would have pressed …": report them, look, decide. What a press is bringing (a popup, a sheet) is waited for, so no rest is needed. A press with nothing to show (Copy): `tap anyway`.

AIM BY NAME, not by coordinates: "Save" · Button:"Save" · #identifier in a wing, on:"Save" in steps. Pull and scroll to a goal, not a distance: "Volume" down E to:"Volume = 50" up · scroll down to:"Export" · "Notch" fingers down to:tick, look, lift.

FIVE TOOLS
- eye_drive: the one that acts, in a session. hands:false only watches while the user or your script drives.
- eye_snapshot: one still look, read for you: {rect} of the screen, or {app}, brought forward for a fraction of a second and put back. shapes:true adds every flat area (a bar, a pill, a gap) with its bounds and colour.
- eye_inspect: what UI is here: an app's element tree with frames, or everything about the element at a point. No recording, no lock.
- eye_report: a run as a MENU: {} the headline and one line per section, open:"S" a section, open:"S1" one thing with everything around it (the press before, the stall under it, the functions blamed, the layers that moved), find:"most cpu" / "worst freeze" / "Save button" / "after 2s".
- eye_status: displays, who is driving, what the open session sees right now, the copies of an app that are running.

THE MANUAL comes a chapter at a time: eye_drive {guide:"wing"} returns one and does nothing else. Read a chapter before the first use of its part.
- wing: every word of a wing, how the hand moves and what it refuses to do
- fingers: scrubbing with two fingers: pull until it is so, how to let go, what the thing made of it; `fingers play`
- steps: exact steps, their expressions, gestures, Force Touch, where a scroll may land
- web: websites: finding things in the page, typing, what the page said, the page probe
- reply: how to read a reply and a report, line by line
- session: the lock, who drives (hands, command), questions to the user, several copies of an app, the queue
- measure: the probe, A/B, Instruments, what costs frames

THE LOCK. A session with a hand blocks ALL of the user's physical input (trackpad, mouse, keyboard) and pins the cursor. Orange on screen means locked; the user's way out is Esc 6× in a row, which also stops the hand. Never hold it while the user should be acting: use hands:false. End a session promptly (end:true); one with a hand ends by itself after 30s without a call. Before it quits something that may be the user's it asks them on screen: "Nope" = they are using it: do not retry, never ask twice.

HOW IT LOOKED: a verdict (SMOOTH · MOSTLY SMOOTH · ROUGH · BROKEN · NOTHING MOVED), then what a viewer would have noticed, worst first: ✗ = clearly visible, ~ = visible if you look, · = a fact. "moved by:" is the engine fitted to a motion, "why:" the cause of a freeze. NOT SEEN IN FULL, SAW NOTHING or "⚠ NOT SEEING" mean exactly that: do not report on that stretch as if you had watched it. The last reply is a menu: open what you need with eye_report.

WORDS AND NUMBERS ARE THE WHOLE INTERFACE: a size, a position, a colour or a gap is asked of eye_snapshot or eye_inspect, a motion of eye_drive, anything a run logged of eye_report. When none answers the question, say which measurement is missing and stop there.

ONE AT A TIME. If another agent is driving, your call waits in a queue and then runs; don't retry or sleep. If several copies or builds of the app run, eye_drive stops with the list and the choices (duplicates).

WAITING: don't poll. `bun ${CLAUDE_SKILL_DIR}/../../src/index.ts watch` prints one line per UI event (windows, sheets, dialogs with their text and [buttons], titles, announcements; --app NAME, --until "TEXT" --seconds N exits on the first match, 124 if none). `bun ${CLAUDE_SKILL_DIR}/../../src/index.ts live` prints one line each time the recorded screen starts moving, comes to rest or hitches. Stream either with your Monitor tool, or run it in the background.

Coordinates are POINTS, top-left origin. The host app needs Screen Recording and Accessibility permission.

<!-- skill only -->
YOU LOADED THIS SKILL, SO THE NEXT THING YOU DO IS A CALL, not a plan and not a summary of this page: eye_drive {app:"…"} (or app_path, or url), then drive.
- eye_drive is an MCP tool. Its full name is mcp__plugin_the-eye_the-eye__eye_drive (installed as a plugin) or mcp__the-eye__eye_drive. If your tools are loaded on demand, load it first (ToolSearch "select:<that name>").
- No such tool at all: the server is not connected. Say that to the user (/mcp shows why) and stop. Do not stand in for it with osascript, cliclick or screenshots, and do not say the UI was checked.
- The chapters named above are also the files beside this one: wing.md, fingers.md and so on.
- You are done when you have seen the thing work, or seen how it fails, in a reply of eye_drive. Name what you saw.
<!-- /skill only -->
