// Fixture for test/odd.mjs and test/stacks-e2e.mjs: a window whose accessibility says what a real SwiftUI app's says now and then.
//   Endless   a frame of infinite width and height (a view with an unbounded size)
//   Nowhere   a frame that is not a number at all
//   Tile      18 named actions, the way `.accessibilityAction(named:)` hands them out
// It takes no focus and stays behind every window. On stdin: "work" holds the main thread for 90ms in Reel.reload(),
// 60 calls deep; "rename" gives the tile another name.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)

final class Thing: NSView {
    var name: String
    let frameSaid: NSRect?, tile: Bool
    init(_ name: String, _ frame: NSRect, says: NSRect? = nil) {
        self.name = name; frameSaid = says; tile = name == "Tile"
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { name }
    override func accessibilityFrame() -> NSRect { frameSaid ?? super.accessibilityFrame() }
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? {
        guard tile else { return nil }
        return (1...18).map { i in NSAccessibilityCustomAction(name: "Trade Places With Tile \(i)") { true } }
    }
}

final class Reel {
    var sum = 0.0
    @inline(never) func reload() { deeper(60); print("worked") }
    /// What a layout pass does to a stack: the function that matters is far above the one that runs.
    @inline(never) func deeper(_ n: Int) {
        if n > 0 { deeper(n - 1); sum += 1; return }
        let end = CACurrentMediaTime() + 0.09
        while CACurrentMediaTime() < end { sum += sin(sum + 1) }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 400, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "Odd"
w.isReleasedWhenClosed = false
let inf = CGFloat.infinity, nan = CGFloat.nan, reel = Reel(), tile = Thing("Tile", NSRect(x: 20, y: 100, width: 220, height: 100))
for t in [Thing("Endless", NSRect(x: 20, y: 20, width: 100, height: 60), says: NSRect(x: 0, y: 0, width: inf, height: inf)),
          Thing("Nowhere", NSRect(x: 140, y: 20, width: 100, height: 60), says: NSRect(x: nan, y: nan, width: nan, height: nan)),
          tile] { w.contentView!.addSubview(t) }
w.orderBack(nil)
Thread.detachNewThread {
    while let l = readLine() {
        DispatchQueue.main.async { if l == "work" { reel.reload() } else if l == "rename" { tile.name = "Tile the second" } }
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { print("ready") }
app.run()
