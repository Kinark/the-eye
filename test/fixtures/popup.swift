// Fixture for test/answer-e2e.mjs and test/look.mjs: a window whose buttons answer in every way a button can.
//   Open    a popover with a field, Save and Cancel, 250ms after the press
//   Slow    a sheet with Done, 1.3s after the press
//   Dead    lights up and does nothing: the button that should have opened something
//   Copy    the same, but that is all it is for
//   Off     disabled
//   Count   the label beside it goes up by one
//   Broken  an alert sheet ("The disk is full", OK) instead of anything a plan would expect, 200ms after the press
//   Keep    trades places with Delete the moment the pointer comes within 45pt of its middle, once per "arm" on stdin
//   Volume  a slider, 0 to 100 · Stuck: another that never moves
//   Row 1…60 a list; the button Export is in row 45, out of sight
// A label in the corner ticks five times a second by itself, so a screen that changes is not yet an answer.
// Every action that ran is a line on stdout. QUIET=1: no focus, behind every window, for a test that presses through
// stdin ("press Open") instead of with the pointer. "alert 300" on stdin: the same alert, unasked, in 300ms.
// GHOST=<pipe>: mouse and scroll events come as JSON lines from the helper's ghost hand (`input --ghost`) and are put
// into this app's own event queue, so buttons, sliders and lists track them as they track a real hand.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
let quiet = ProcessInfo.processInfo.environment["QUIET"] == "1"

/// Answers the first click of a window that is not in front, as it would if it were.
final class Btn: NSButton { override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true } }
class Slide: NSSlider { override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true } }

final class Stage: NSView, NSPopoverDelegate {
    var buttons: [String: NSButton] = [:]
    let count = NSTextField(labelWithString: "Count: 0"), clock = NSTextField(labelWithString: "tick 0")
    var n = 0, ticks = 0, popover: NSPopover?, armed = false, monitor: Any?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        for (i, name) in ["Open", "Slow", "Dead", "Copy", "Off", "Count"].enumerated() {
            let b = Btn(title: name, target: self, action: #selector(hit(_:)))
            b.frame = NSRect(x: 20 + CGFloat(i) * 100, y: 360, width: 90, height: 32)
            b.isEnabled = name != "Off"
            addSubview(b); buttons[name] = b
        }
        count.frame = NSRect(x: 520, y: 325, width: 100, height: 20); addSubview(count)
        clock.frame = NSRect(x: 520, y: 12, width: 100, height: 20); addSubview(clock)
        for (i, name) in ["Broken", "Keep", "Delete"].enumerated() {
            let b = Btn(title: name, target: self, action: #selector(hit(_:)))
            b.frame = NSRect(x: 320 + CGFloat(i) * 100, y: 240, width: 90, height: 32)
            addSubview(b); buttons[name] = b
        }
        for (i, name) in ["Volume", "Stuck"].enumerated() {
            let s = i == 0 ? Slide(value: 10, minValue: 0, maxValue: 100, target: self, action: #selector(slid(_:))) : Stuck(value: 10, minValue: 0, maxValue: 100, target: nil, action: nil)
            s.frame = NSRect(x: 320, y: 180 - CGFloat(i) * 40, width: 290, height: 24)
            s.setAccessibilityLabel(name)
            addSubview(s)
        }
        let list = Flipped(frame: NSRect(x: 0, y: 0, width: 250, height: 60 * 30)), scroll = NSScrollView(frame: NSRect(x: 20, y: 40, width: 270, height: 230))
        for i in 1...60 {
            let v: NSView = i == 45 ? Btn(title: "Export", target: self, action: #selector(hit(_:))) : NSTextField(labelWithString: "Row \(i)")
            v.frame = NSRect(x: 10, y: CGFloat(i - 1) * 30 + 3, width: 120, height: 24)
            list.addSubview(v)
        }
        scroll.documentView = list; scroll.hasVerticalScroller = true
        addSubview(scroll)
        // The pointer comes close to Keep: Delete is where it was.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] e in
            MainActor.assumeIsolated {
                guard let self, self.armed, let k = self.buttons["Keep"], let d = self.buttons["Delete"], let w = self.window else { return }
                let q = self.convert(w.convertPoint(fromScreen: e.window?.convertPoint(toScreen: e.locationInWindow) ?? e.locationInWindow), from: nil)
                if hypot(q.x - k.frame.midX, q.y - k.frame.midY) < 45 { self.armed = false; swap(&k.frame, &d.frame); print("swapped") }
            }
            return e
        }
        Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { guard let self else { return }; self.ticks += 1; self.clock.stringValue = "tick \(self.ticks)" }
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc func hit(_ b: NSButton) {
        print("ran \(b.title)")
        switch b.title {
        case "Open": DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.open() }
        case "Slow": DispatchQueue.main.asyncAfter(deadline: .now() + 1.3) { self.sheet() }
        case "Broken": DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.alert() }
        case "Count": n += 1; count.stringValue = "Count: \(n)"
        case "Cancel", "Save": popover?.close(); popover = nil
        case "Done": if let s = window?.attachedSheet { window?.endSheet(s) }
        default: break
        }
    }
    @objc func slid(_ s: NSSlider) { print("volume \(Int(s.doubleValue.rounded()))") }
    func alert() {
        let a = NSAlert(); a.messageText = "The disk is full"; a.informativeText = "Nothing was saved."; a.addButton(withTitle: "OK")
        a.beginSheetModal(for: window!) { _ in print("ran OK") }
    }
    func button(_ title: String, _ x: CGFloat) -> NSButton {
        let b = Btn(title: title, target: self, action: #selector(hit(_:)))
        b.frame = NSRect(x: x, y: 14, width: 90, height: 32)
        return b
    }
    func open() {
        let v = NSView(frame: NSRect(x: 0, y: 0, width: 230, height: 110)), f = NSTextField(frame: NSRect(x: 20, y: 64, width: 190, height: 24))
        f.setAccessibilityLabel("Name")
        v.addSubview(f); v.addSubview(button("Cancel", 20)); v.addSubview(button("Save", 120))
        let c = NSViewController(); c.view = v
        let p = NSPopover(); p.contentViewController = c; p.behavior = .applicationDefined
        p.show(relativeTo: buttons["Open"]!.bounds, of: buttons["Open"]!, preferredEdge: .minY)
        popover = p
    }
    func sheet() {
        let s = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 260, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
        let t = NSTextField(labelWithString: "It took its time"); t.frame = NSRect(x: 20, y: 70, width: 220, height: 20)
        s.contentView!.addSubview(t); s.contentView!.addSubview(button("Done", 150))
        window?.beginSheet(s)
    }
}

final class Flipped: NSView { override var isFlipped: Bool { true } }
final class Stuck: Slide { override func mouseDown(with event: NSEvent) { while let e = window?.nextEvent(matching: [.leftMouseUp, .leftMouseDragged]), e.type != .leftMouseUp {} } }

let app = NSApplication.shared
app.setActivationPolicy(quiet ? .accessory : .regular)
let win = NSWindow(contentRect: NSRect(x: 200, y: 240, width: 640, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
win.title = "Popup"
win.acceptsMouseMovedEvents = true
let stage = Stage(frame: NSRect(x: 0, y: 0, width: 640, height: 420))
win.contentView = stage
if quiet { win.orderBack(nil) } else { win.makeKeyAndOrderFront(nil); app.activate(ignoringOtherApps: true) }
Thread {
    while let l = readLine() {
        let w = l.split(separator: " ", maxSplits: 1).map(String.init)
        DispatchQueue.main.async {
            if w.first == "arm" { stage.armed = true }
            if w.first == "alert" { DispatchQueue.main.asyncAfter(deadline: .now() + (Double(w.last ?? "") ?? 0) / 1000) { stage.alert() } }
            if w.first == "press", w.count == 2 {
                func all(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap(all) }
                NSApp.windows.compactMap(\.contentView).flatMap(all).first { $0.title == w[1] }?.performClick(nil)
            }
        }
    }
    exit(0)
}.start()
if let pipe = ProcessInfo.processInfo.environment["GHOST"] {
    // What the ghost hand does, as this app's own events. Posted from here so that a tracking loop on main gets them too.
    Thread {
        guard let f = fopen(pipe, "r") else { return }
        var line = [CChar](repeating: 0, count: 4096), held = 0
        while fgets(&line, 4096, f) != nil {
            guard let o = (try? JSONSerialization.jsonObject(with: Data(String(cString: line).utf8))) as? [String: Any], let type = o["type"] as? Int else { continue }
            let n = { (k: String) in (o[k] as? NSNumber)?.doubleValue ?? 0 }
            let at = NSPoint(x: n("x"), y: NSScreen.screens[0].frame.height - n("y"))
            if type == Int(CGEventType.scrollWheel.rawValue) {
                let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(n("dy")), wheel2: Int32(n("dx")), wheel3: 0)!
                // Without its phase: a list handed the beginning of a gesture directly waits for the rest in the event queue.
                e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                if n("dy") == 0, n("dx") == 0 { continue }
                DispatchQueue.main.async {
                    let v = win.contentView?.hitTest(win.convertPoint(fromScreen: at))
                    if let ev = NSEvent(cgEvent: e) { (v?.enclosingScrollView ?? v)?.scrollWheel(with: ev) }
                }
                continue
            }
            // The window on top at that point; a drag stays with the window it began in.
            let num = { () -> Int in
                if held != 0 { return held }
                let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
                for w in list where (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == getpid() {
                    if let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.contains(CGPoint(x: n("x"), y: n("y"))) { return w[kCGWindowNumber as String] as? Int ?? 0 }
                }
                return win.windowNumber
            }()
            let t = NSEvent.EventType(rawValue: UInt(type)) ?? .mouseMoved
            if t == .leftMouseDown { held = num } else if t == .leftMouseUp {
                held = 0
                // A button that is not ours (an alert's OK) may ignore the first click of a window that is not in front. The
                // alert is two windows, its glass and its content, so the button is looked for in all of them, a moment
                // later, and pressed if the click itself did not.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                    guard !NSApp.isActive, win.attachedSheet != nil else { return }
                    func buttons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? v.subviews.flatMap(buttons) }
                    for w in NSApp.windows where w.isVisible {
                        guard let root = w.contentView?.superview ?? w.contentView else { continue }
                        if let b = buttons(root).last(where: { !($0 is Btn) && !$0.isHiddenOrHasHiddenAncestor && w.convertToScreen($0.convert($0.bounds, to: nil)).contains(at) }) { b.performClick(nil); return }
                    }
                }
            }
            let frame = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(num)) as? [[String: Any]])?.first.flatMap { CGRect(dictionaryRepresentation: $0[kCGWindowBounds as String] as! NSDictionary) } ?? .zero
            let local = NSPoint(x: n("x") - frame.minX, y: frame.maxY - n("y"))
            if let e = NSEvent.mouseEvent(with: t, location: local, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: num, context: nil, eventNumber: 0, clickCount: max(1, Int(n("clicks"))), pressure: t == .leftMouseUp ? 0 : 1) { NSApp.postEvent(e, atStart: false) }
        }
    }.start()
}
print("ready")
app.run()
