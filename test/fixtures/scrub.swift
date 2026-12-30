// Fixture for test/scrub-e2e.mjs: things two fingers drive, each in its own way (the formulas are a real app's).
//   Notch   hangs from the top edge. 300pt of fingers open it all the way; a spring follows them. Past its ends it gives
//           less and less. It ticks where a lift would change sides; a lift is judged by where it is and how fast the
//           fingers leave (0.13s ahead), a throw above 1000pt/s by its direction alone. Open, it shows Settings.
//   Hours   a wheel, 0 to 23, 34pt a row (fingers up = more). It ticks at every row and settles on the nearest.
//   Shelf   two pages. The first 10pt decide the axis; a lift past 84pt, or at 650pt/s, turns the page, else it goes back.
//   the rest of the window follows nothing.
// Every decision is a line on stdout (opened, closed, cancelled, hours 5, page 2) and every gesture's phases another.
// GHOST=<pipe>: the helper's ghost hand, as in popup.swift. QUIET=1: behind every window, never in front.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
let quiet = ProcessInfo.processInfo.environment["QUIET"] == "1"
/// A perform ticks the user's trackpad whether or not a finger is on it, and a test turns this wheel hundreds of rows.
/// It is taken out before the probe listens in, so the probe still hears every tick and the user feels none.
do {
    let sel = #selector(NSHapticFeedbackPerformer.perform(_:performanceTime:))
    guard let cls = object_getClass(NSHapticFeedbackManager.defaultPerformer), let m = class_getInstanceMethod(cls, sel) else { fatalError("the trackpad cannot be kept quiet: not running") }
    let nothing: @convention(block) (AnyObject, Int, UInt) -> Void = { _, _, _ in }
    method_setImplementation(m, imp_implementationWithBlock(nothing))
}
func tick() { NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now) }

/// A spring towards `to`, stepped on the clock.
struct Spring {
    var x = 0.0, v = 0.0, to = 0.0, response = 0.12, damping = 1.0
    var still: Bool { abs(x - to) < 0.0005 && abs(v) < 0.002 }
    mutating func step(_ dt: Double) {
        let w = 2 * Double.pi / response, n = max(1, Int(dt / 0.002))
        for _ in 0..<n { let h = dt / Double(n); v += (-w * w * (x - to) - 2 * damping * w * v) * h; x += v * h }
        if still { x = to; v = 0 }
    }
}

/// Fingers on a view: how far since they landed, how fast they go (smoothed over the events, as apps do).
class Scrubbed: NSView {
    var sum = CGVector.zero, vel = CGVector.zero, last = 0.0, down = false, spring = Spring(), label = ""
    override var isFlipped: Bool { true }
    override var wantsUpdateLayer: Bool { false }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { label }
    func began() {}
    func moved(_ d: CGVector) {}
    func ended() {}
    override func scrollWheel(with e: NSEvent) {
        guard e.momentumPhase.isEmpty else { return }
        let t = e.timestamp
        switch e.phase {
        case .began: sum = .zero; vel = .zero; last = t; down = true; began()
        case .changed:
            let d = CGVector(dx: e.scrollingDeltaX, dy: e.scrollingDeltaY), dt = max(0.001, t - last)
            last = t; sum.dx += d.dx; sum.dy += d.dy
            vel.dx = 0.35 * d.dx / dt + 0.65 * vel.dx; vel.dy = 0.35 * d.dy / dt + 0.65 * vel.dy
            moved(d)
        case .ended, .cancelled: if down { down = false; ended() }
        default: break
        }
    }
    func advance(_ dt: Double) { if !spring.still { spring.step(dt); needsDisplay = true } }
}

final class Notch: Scrubbed {
    var raw = 0.0, open = false, past = false
    let settings = NSButton(title: "Settings", target: nil, action: nil)
    var shape: NSRect {
        let p = min(1, max(0, spring.x)), over = max(0, spring.x - 1), extra = 44 * (1 - exp(-over / 0.16))
        let w = 180 + 240 * p + extra * 0.35, h = 36 + 204 * p + extra
        return NSRect(x: bounds.midX - w / 2, y: 0, width: w, height: h)
    }
    override init(frame: NSRect) {
        super.init(frame: frame)
        label = "Notch"
        settings.frame = NSRect(x: frame.width / 2 - 50, y: 150, width: 100, height: 30); settings.isHidden = true
        addSubview(settings)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func accessibilityFrame() -> NSRect { window!.convertToScreen(convert(shape, to: nil)) }
    override func accessibilityChildren() -> [Any]? { settings.isHidden ? [] : [settings] }
    override func hitTest(_ p: NSPoint) -> NSView? {
        let q = convert(p, from: superview)
        return shape.contains(q) ? (!settings.isHidden && settings.frame.contains(q) ? settings : self) : nil
    }
    override func draw(_ r: NSRect) {
        NSColor(white: 0.5 * min(1, max(0, spring.x) * 8), alpha: 1).setFill()
        NSBezierPath(roundedRect: shape.insetBy(dx: 0, dy: -20).offsetBy(dx: 0, dy: -20 + 20), xRadius: 18, yRadius: 18).fill()
    }
    override func began() { raw = open ? 1 : 0; past = false; spring.response = 0.12; spring.damping = 1 }
    override func moved(_ d: CGVector) {
        raw = min(1.35, max(-0.25, raw + d.dy / 300))
        spring.to = max(0, raw)
        let now = open ? raw <= 0.5 : raw >= 0.5
        if now != past { past = now; tick() }
    }
    override func ended() {
        let ahead = min(1, max(0, raw)) + vel.dy / 300 * 0.13
        let change = abs(vel.dy) > 1000 ? (vel.dy > 0) != open : open ? ahead <= 0.5 : ahead >= 0.5
        if change { open.toggle() }
        print(change ? open ? "opened" : "closed" : "cancelled")
        spring.response = 0.4; spring.damping = 0.8; spring.to = open ? 1 : 0
    }
    override func advance(_ dt: Double) {
        super.advance(dt)
        let hide = spring.x < 0.75
        if settings.isHidden != hide { settings.isHidden = hide }
    }
}

final class Wheel: Scrubbed {
    var from = 0.0, value = 0
    static let row = 34.0
    override func accessibilityRole() -> NSAccessibility.Role? { .incrementor }
    override func accessibilityValue() -> Any? { value }
    override func began() { from = spring.x; spring.v = 0 }
    override func moved(_ d: CGVector) {
        var p: Double = from - Double(sum.dy) / Wheel.row
        if p < 0 { p = -(1 - exp(p)) } else if p > 23 { p = 23 + (1 - exp(23 - p)) }
        spring.x = p; spring.to = p; pass(); needsDisplay = true
    }
    override func ended() {
        print(String(format: "at %.2f, %.0fpt/s", spring.x, vel.dy))
        spring.v = -Double(vel.dy) / Wheel.row; spring.response = 0.35; spring.damping = 0.9
        spring.to = min(23, max(0, (spring.x + spring.v * 0.12).rounded()))
        print("hours \(Int(spring.to))")
    }
    func pass() { let n = min(23, max(0, Int(spring.x.rounded()))); if n != value { value = n; tick() } }
    override func advance(_ dt: Double) { super.advance(dt); pass() }
    override func draw(_ r: NSRect) {
        NSColor(white: 0.16, alpha: 1).setFill(); bounds.fill()
        for n in 0...23 {
            let y = bounds.midY + (Double(n) - spring.x) * Wheel.row - 12
            guard y > -30, y < bounds.maxY + 10 else { continue }
            NSAttributedString(string: String(format: "%02d", n), attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 20, weight: .bold), .foregroundColor: NSColor.white]).draw(at: NSPoint(x: bounds.midX - 13, y: y))
        }
    }
}

final class Shelf: Scrubbed {
    var page = 1, across: Bool?
    override func accessibilityValue() -> Any? { "Page \(page)" }
    override func began() { across = nil }
    override func moved(_ d: CGVector) {
        if across == nil, hypot(sum.dx, sum.dy) >= 10 { across = abs(sum.dx) > 1.5 * abs(sum.dy) }
        if across == true { spring.x = 46 * (sum.dx < 0 ? -1.0 : 1.0) * (1 - exp(-abs(Double(sum.dx)) / 130)); spring.to = spring.x; needsDisplay = true }
    }
    override func ended() {
        guard across == true else { return print("not across") }
        let want = sum.dx < 0 ? 2 : 1, turn = want != page && (abs(sum.dx) > 84 || abs(vel.dx) > 650)
        print(String(format: "at %.0f, %.0fpt/s", sum.dx, vel.dx))
        if turn { page = want }
        print(turn ? "page \(page)" : "page kept")
        spring.response = 0.3; spring.damping = 0.9; spring.to = 0; needsDisplay = true
    }
    override func draw(_ r: NSRect) {
        NSColor(white: 0.85, alpha: 1).setFill(); bounds.fill()
        (page == 1 ? NSColor.systemBlue : .systemOrange).setFill()
        NSBezierPath(roundedRect: NSRect(x: 60 + spring.x, y: 25, width: bounds.width - 120, height: bounds.height - 50), xRadius: 12, yRadius: 12).fill()
    }
}

final class Front: NSWindow { override var canBecomeKey: Bool { true } }
let app = NSApplication.shared
app.setActivationPolicy(quiet ? .accessory : .regular)
let sf = NSScreen.screens[0].frame
let win = Front(contentRect: NSRect(x: sf.midX - 320, y: sf.midY - 240, width: 640, height: 480), styleMask: [.borderless], backing: .buffered, defer: false)
win.title = "Scrub"
let root = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 480))
root.wantsLayer = true; root.layer?.backgroundColor = NSColor(white: 0.95, alpha: 1).cgColor
let notch = Notch(frame: NSRect(x: 60, y: 180, width: 520, height: 300)), wheel = Wheel(frame: NSRect(x: 40, y: 20, width: 90, height: 150)), shelf = Shelf(frame: NSRect(x: 170, y: 40, width: 280, height: 120))
wheel.label = "Hours"; shelf.label = "Shelf"
let all: [Scrubbed] = [wheel, shelf, notch]
all.forEach(root.addSubview)
win.contentView = root
if quiet { win.orderBack(nil) } else { win.makeKeyAndOrderFront(nil); app.activate(ignoringOtherApps: true) }

final class Clock: NSObject {
    var last = CACurrentMediaTime()
    @objc func turn(_ l: CADisplayLink) { let t = CACurrentMediaTime(), dt = min(0.05, t - last); last = t; all.forEach { $0.advance(dt) } }
}
let clock = Clock(), link = root.displayLink(target: clock, selector: #selector(Clock.turn(_:)))
link.add(to: .main, forMode: .common)

if let pipe = ProcessInfo.processInfo.environment["GHOST"] {
    Thread {
        guard let f = fopen(pipe, "r") else { return }
        var line = [CChar](repeating: 0, count: 4096)
        var under: NSView?
        while fgets(&line, 4096, f) != nil {
            guard let o = (try? JSONSerialization.jsonObject(with: Data(String(cString: line).utf8))) as? [String: Any], o["type"] as? Int == Int(CGEventType.scrollWheel.rawValue) else { continue }
            let n = { (k: String) in (o[k] as? NSNumber)?.doubleValue ?? 0 }, at = NSPoint(x: n("x"), y: sf.height - n("y"))
            let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(n("dy")), wheel2: Int32(n("dx")), wheel3: 0)!
            e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            e.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(n("phase")))
            e.setIntegerValueField(.scrollWheelEventMomentumPhase, value: Int64(n("momentum")))
            e.timestamp = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
            if n("phase") != 2, n("momentum") != 2 { print("phase \(Int(n("phase"))) \(Int(n("momentum")))") }
            DispatchQueue.main.async {
                if n("phase") == 1 || under == nil { under = root.hitTest(win.convertPoint(fromScreen: at)) }
                if let ev = NSEvent(cgEvent: e) { under?.scrollWheel(with: ev) }
            }
        }
    }.start()
}
Thread { while readLine() != nil {}; exit(0) }.start()
print("ready")
app.run()
