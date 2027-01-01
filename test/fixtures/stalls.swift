// A main thread that works in turns of known length, watched by the probe's own watchdog (compiled with swift/EyeProbe.swift
// as main.swift). Prints what the watchdog writes, then "turn <ms asked> <mach start> <ms it took>" for each.
import AppKit
enum Worker {
    @inline(never) static func chew(_ ms: Double) { let end = CACurrentMediaTime() + ms / 1000; var x = 0.0; while CACurrentMediaTime() < end { for i in 0..<200 { x += sin(Double(i)) } }; keep = x }
    nonisolated(unsafe) static var keep = 0.0
}
let out = DispatchQueue(label: "out")
func say(_ s: String) { out.sync { print(s, terminator: ""); fflush(stdout) } }
let dog = EyeMainWatchdog(threshold: 0.01042) { say($0) }
var left: [Double] = Array(repeating: [3, 7, 14, 30], count: 5).flatMap { $0 } + [1500]
let t = Timer(timeInterval: 0.06, repeats: true) { t in
    guard !left.isEmpty else { t.invalidate(); dog.stop(); exit(0) }
    let ms = left.removeFirst(), a = CACurrentMediaTime()
    Worker.chew(ms)
    say("turn \(ms) \(a) \((CACurrentMediaTime() - a) * 1000)\n")
}
RunLoop.main.add(t, forMode: .common)
CFRunLoopRun()
