// eye-capture — native half of the-eye MCP.
//
// Subcommands (all output is JSON on stdout unless noted):
//   displays
//   capture  --rect x,y,w,h [--display ID] [--seconds N] [--fps 120] --out run.csv
//            [--step N]
//            Streams one CSV row per ScreenCaptureKit frame callback until --seconds elapse or
//            SIGINT/SIGTERM, then writes run.csv.meta.json and prints it.
//   snapshot --rect x,y,w,h [--display ID] --out shot.png
//   input    persistent JSON-lines actor: pointer input + AX inspect/tree (see "input actor" below)
//   lock     [--seconds N] [--allow synthetic|tagged] [--countdown 3]
//            Warns first with a 3·2·1 countdown (0.5s per number; --countdown 0 skips it), then
//            drops ALL physical input — pointer, trackpad gestures, force touch, keys, modifiers, media
//            keys — and pins the cursor, until timeout or SIGTERM. Emergency release: Esc six times
//            in a row, ≤1s apart (those presses are swallowed too; the overlay shows the count). Synthetic events pass: those tagged with
//            eventSourceUserData == 0x45594521 ("EYE!"), and with --allow synthetic (default) any
//            event posted by a process (sourceUnixProcessID != 0).
//   watch    [--app NAME]... [--until TEXT]... [--seconds N] [--values] [--json]
//            One line per UI event (AXObserver + NSWorkspace) until killed or --until matches; see watch --help.
//   vitals   --pid PID --out FILE [--seconds N] [--every 0.05]
//            One JSON line per tick: the energy, CPU time and wakeups billed to the process (proc_pid_rusage),
//            the window server's display-update count and the display's refresh period (SkyLight). No root.
//
// Coordinates: display-local POINTS, top-left origin.
import AppKit
import CoreMedia
import ImageIO
import IOKit.hid
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - args / output

var argv = Array(CommandLine.arguments.dropFirst())
let sub = argv.isEmpty ? "" : argv.removeFirst()
func opt(_ name: String) -> String? {
    guard let i = argv.firstIndex(of: "--" + name), i + 1 < argv.count else { return nil }
    return argv[i + 1]
}
func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    print(json(["error": msg]))
    exit(1)
}
/// Never throws: JSONSerialization raises an exception Swift cannot catch on a NaN or an infinity, and accessibility
/// hands those out as frames (a SwiftUI view with an unbounded size). They are written as null.
func json(_ o: Any) -> String {
    let ok = JSONSerialization.isValidJSONObject(o) ? o : writable(o)
    return String(data: try! JSONSerialization.data(withJSONObject: ok, options: [.sortedKeys]), encoding: .utf8)!
}
/// `o` with everything JSON has no word for replaced: a number that is not finite by null, an unknown thing by its description.
private func writable(_ o: Any) -> Any {
    switch o {
    case let d as [String: Any]: return d.mapValues(writable)
    case let a as [Any]: return a.map(writable)
    case let s as String: return s
    case let n as NSNumber: return n.doubleValue.isFinite ? n : NSNull()
    case is NSNull: return o
    default: return String(describing: o)
    }
}
func parseRect(_ s: String?) -> CGRect? {
    guard let p = s?.split(separator: ",").compactMap({ Double($0.trimmingCharacters(in: .whitespaces)) }), p.count == 4 else { return nil }
    return CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
}

var tb = mach_timebase_info_data_t()
mach_timebase_info(&tb)
func machSeconds(_ t: UInt64) -> Double { Double(t) * Double(tb.numer) / Double(tb.denom) / 1e9 }

func displayScale(_ id: CGDirectDisplayID) -> Double {
    guard let m = CGDisplayCopyDisplayMode(id), m.width > 0 else { return 2 }
    return Double(m.pixelWidth) / Double(m.width)
}
func displayRefresh(_ id: CGDirectDisplayID) -> Double {
    let r = CGDisplayCopyDisplayMode(id)?.refreshRate ?? 0
    return r > 0 ? r : 60
}
func screenName(_ id: CGDirectDisplayID) -> String {
    NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }?
        .localizedName ?? "Display \(id)"
}

/// ScreenCaptureKit calls occasionally never call back (replayd wedges). Every subcommand that awaits SCK
/// arms one of these so the process always exits — with an error the server can act on — instead of hanging.
func deadline(_ seconds: Double, _ what: String) {
    DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
        FileHandle.standardError.write("eye-capture: \(what) timed out after \(seconds)s (ScreenCaptureKit did not respond)\n".data(using: .utf8)!)
        exit(3)
    }
}

/// What shows behind an app recorded on its own. SCStreamConfiguration.backgroundColor is an `assign` property: it
/// does not keep the colour alive, so this has to outlive every stream (a temporary there is a crash waiting).
let captureBackdrop = CGColor(gray: 0.5, alpha: 1)

func shareable() async -> SCShareableContent {
    // TCC occasionally reports a spurious "declined" when capture sessions start back-to-back; retry.
    var last: Error?
    for attempt in 0..<5 {
        do { return try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) }
        catch { last = error; try? await Task.sleep(nanoseconds: UInt64(250_000_000 * (attempt + 1))) }
    }
    fail("ScreenCaptureKit unavailable (Screen Recording permission?): \(last?.localizedDescription ?? "unknown")")
}
func pickDisplay(_ content: SCShareableContent) -> SCDisplay {
    let want = opt("display").flatMap(UInt32.init) ?? CGMainDisplayID()
    guard let d = content.displays.first(where: { $0.displayID == want }) else { fail("display \(want) not found") }
    return d
}

func writePNG(_ img: CGImage, _ path: String) -> Bool {
    let url = URL(fileURLWithPath: path) as CFURL
    guard let dst = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(dst, img, nil)
    return CGImageDestinationFinalize(dst)
}

/// The image as tightly packed 8-bit sRGB RGBA (no header), for the maths on a still frame (src/still.ts).
func writeRaw(_ img: CGImage, _ path: String) -> Bool {
    let w = img.width, h = img.height
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
          let base = { ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h)); return ctx.data }() else { return false }
    return FileManager.default.createFile(atPath: path, contents: Data(bytesNoCopy: base, count: w * h * 4, deallocator: .none))
}

/// `raw --in image.png --out file.rgba`: an existing image (the fallback screenshot) as raw sRGB RGBA.
func cmdRaw() {
    guard let src = opt("in"), let out = opt("out") else { fail("raw needs --in image --out file.rgba") }
    guard let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: src) as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(s, 0, nil) else { fail("cannot read \(src)") }
    guard writeRaw(img, out) else { fail("could not write \(out)") }
    print(json(["path": out, "pixels": ["w": img.width, "h": img.height]]))
    exit(0)
}

func onTerminate(_ handler: @escaping () -> Void) {
    for sig in [SIGINT, SIGTERM] {
        signal(sig, SIG_IGN)
        let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        s.setEventHandler(handler: handler)
        s.resume()
        terminateSources.append(s)
    }
}
var terminateSources: [DispatchSourceSignal] = []

// MARK: - displays

func cmdDisplays() async {
    deadline(5, "displays")
    // CoreGraphics, not ScreenCaptureKit: a second process that asks ScreenCaptureKit anything interrupts a
    // recording that is running ("application connection being interrupted", some tens of ms blind; macOS 27.2).
    var n: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &n)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
    CGGetActiveDisplayList(n, &ids, &n)
    let list: [[String: Any]] = ids.prefix(Int(n)).map { id in
        let b = CGDisplayBounds(id)
        return ["id": id, "name": screenName(id), "main": id == CGMainDisplayID(),
                "points": ["x": b.origin.x, "y": b.origin.y, "w": b.width, "h": b.height],
                "scale": displayScale(id), "refresh_hz": displayRefresh(id)]
    }
    print(json(["displays": list]))
    exit(0)
}

// MARK: - snapshot

func cmdSnapshot() async {
    guard let rect = parseRect(opt("rect")), let out = opt("out") else { fail("snapshot needs --rect x,y,w,h --out file.png") }
    deadline(opt("timeout").flatMap(Double.init) ?? 4, "snapshot")
    let content = await shareable()
    let d = pickDisplay(content)
    let scale = displayScale(d.displayID)
    let cfg = SCStreamConfiguration()
    cfg.sourceRect = rect
    cfg.width = Int(rect.width * scale); cfg.height = Int(rect.height * scale)
    cfg.showsCursor = false
    do {
        let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: d, excludingWindows: []), configuration: cfg)
        guard writePNG(img, out) else { fail("could not write \(out)") }
        if let raw = opt("raw"), !writeRaw(img, raw) { fail("could not write \(raw)") }
        print(json(["path": out, "pixels": ["w": img.width, "h": img.height], "scale": scale]))
        exit(0)
    } catch { fail("snapshot failed: \(error.localizedDescription)") }
}

// MARK: - capture

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    let out: FileHandle
    let outPath: String
    let rect: CGRect
    let scale: Double
    let step: Int
    var buf = ""
    var t0: Double?
    var lastComplete: Double?
    var prev: [UInt8]?
    var base: [UInt8]?
    var complete = 0, idle = 0, other = 0
    var identical = 0 // compositor re-deliveries with unchanged pixels (counted in idle)
    var firstT = 0.0, lastT = 0.0
    var streamError: String?
    /// The stream is down right now (it stopped with an error and has not been brought back).
    var streamDead = false
    var restarts = 0
    /// Called on `q` when ScreenCaptureKit stops the stream under us.
    var onStreamDied: (() -> Void)?
    /// Mach seconds of the last sample callback of any kind (0 = none yet). A live stream calls back every refresh,
    /// idle frames included, so a growing age means the eye is shut, whatever the last reading said.
    var lastCallback = 0.0
    /// Stretches of the recording's clock in which the stream was down: what happened in them was not seen.
    var blindSpans: [[String: Any]] = []
    var blindFrom: Double?
    /// Close the open blind stretch at `rel` (a frame arrived again, or the recording ends).
    func closeBlind(_ rel: Double, ended: Bool = false) {
        guard let from = blindFrom else { return }
        blindSpans.append(["from": from, "to": max(from, rel), "why": streamError ?? "the capture stream stopped", "to_end": ended])
        blindFrom = nil
    }
    let q = DispatchQueue(label: "eye.capture")
    // Live state (for <out>.live.json): recent callbacks and the current visible extent.
    var recent: [(t: Double, complete: Bool, interval: Double, frac: Double)] = []
    var curBox: (x0: Double, y0: Double, x1: Double, y1: Double)? = nil
    /// What moved since the live reading was last written (about 50ms): the change of every frame summed (a thing
    /// that moves twice as far changes about twice as much), the largest single frame, the box around all of it in
    /// screen points. A hand that plays reads these as its sight: the last ones are kept so a late reader loses none.
    var binSum = 0.0, binPeak = 0.0, binBox: (x0: Double, y0: Double, x1: Double, y1: Double)? = nil
    /// WHERE anything changed at all in that time, as separate places: a button lighting up here and a clock ticking there
    /// are two, not one box around both. Tiles of 8pt are ticked off as pixels change and gathered when written.
    var tiles: UnsafeMutablePointer<Bool>? = nil, tileW = 0, tileH = 0, tileCells = 1, tilesHit = false
    var spots: [[Double]] = []
    var motionBins: [[Double]] = []
    var curLuma = 0.0
    var movingSince: Double? = nil
    var lastMoving: Double? = nil

    init(outPath: String, rect: CGRect, scale: Double, step: Int) {
        FileManager.default.createFile(atPath: outPath, contents: nil)
        guard let h = FileHandle(forWritingAtPath: outPath) else { fail("cannot write \(outPath)") }
        out = h; self.outPath = outPath; self.rect = rect; self.scale = scale; self.step = step
        super.init()
        buf = "t,status,interval_ms,diff,changed_frac,mean_luma,bbox_x0,bbox_y0,bbox_x1,bbox_y1,bbox_w,bbox_h,anch_w,anch_h,anch_cx,mv_x0,mv_y0,mv_x1,mv_y1,mv_cx,mv_cy\n"
    }
    var t0Wall = 0.0         // unix seconds of the first frame
    var anchorX = 0.0        // display points (default: display centre)
    var anchorRowPt = 4.0    // points below the region top
    var anchored: (x0: Double, x1: Double, depth: Double)? = nil

    func flush() {
        guard !buf.isEmpty else { return }
        out.write(buf.data(using: .utf8)!)
        buf = ""
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let why = error.localizedDescription
        q.async {
            self.streamError = why; self.streamDead = true
            // On the recording's clock: from now until the first frame of a restarted stream, nothing is observed.
            self.blindFrom = self.t0.map { machSeconds(mach_absolute_time()) - $0 } ?? 0
            self.onStreamDied?()
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = atts.first,
              let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        let t = (info[.displayTime] as? UInt64).map(machSeconds) ?? CMSampleBufferGetPresentationTimeStamp(sb).seconds
        lastCallback = machSeconds(mach_absolute_time())
        if t0 == nil {
            t0 = t; firstT = t
            // Anchor the frame clock (mach seconds) to wall time so Instruments traces can be aligned.
            t0Wall = Date().timeIntervalSince1970 - (machSeconds(mach_absolute_time()) - t)
        }
        lastT = t
        let rel = t - t0!
        if blindFrom != nil { closeBlind(rel) }
        switch status {
        case .idle:
            idle += 1
            buf += String(format: "%.5f,i,,,,,,,,,,,,,\n", rel)
            recent.append((rel, false, 0, 0))
            return
        case .complete: break
        default:
            other += 1
            return
        }
        guard let pb = sb.imageBuffer else { return }
        complete += 1
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
        let p = CVPixelBufferGetBaseAddress(pb)!.assumingMemoryBound(to: UInt8.self)
        let gw = w / step, gh = h / step
        var luma = [UInt8](repeating: 0, count: gw * gh)
        var lumaSum = 0
        for y in 0..<gh {
            let row = p + (y * step) * bpr
            for x in 0..<gw {
                let px = row + (x * step) * 4 // BGRA
                let l = (Int(px[2]) * 54 + Int(px[1]) * 183 + Int(px[0]) * 19) >> 8
                luma[y * gw + x] = UInt8(l)
                lumaSum += l
            }
        }
        if base == nil || base!.count != luma.count { base = luma }
        var diffSum = 0, changed = 0
        var x0 = Int.max, y0 = Int.max, x1 = -1, y1 = -1
        // What moved since the previous frame (not since the first): its box and its centre of change. A thing that
        // slides, or shrinks, leaves the first-frame box untouched but shows up here; a change that happened once and
        // stayed (a pressed button, a title bar) does not.
        var mx0 = Int.max, my0 = Int.max, mx1 = -1, my1 = -1, mW = 0, mX = 0, mY = 0
        let hasPrev = prev?.count == luma.count
        if tiles == nil {
            tileCells = max(1, Int((8 * scale / Double(step)).rounded()))
            tileW = gw / tileCells + 1; tileH = gh / tileCells + 1
            tiles = .allocate(capacity: tileW * tileH); tiles!.initialize(repeating: false, count: tileW * tileH)
        }
        let tile = tiles!, tc = tileCells, tw = tileW
        luma.withUnsafeBufferPointer { L in
            base!.withUnsafeBufferPointer { B in
                for i in 0..<L.count {
                    if hasPrev {
                        let d = abs(Int(L[i]) - Int(prev![i]))
                        diffSum += d
                        if d > 8 {
                            changed += 1
                            let x = i % gw, y = i / gw
                            if x < mx0 { mx0 = x }; if x > mx1 { mx1 = x }
                            if y < my0 { my0 = y }; if y > my1 { my1 = y }
                            mW += d; mX += d * x; mY += d * y
                            tile[y / tc * tw + x / tc] = true
                        }
                    }
                    if abs(Int(L[i]) - Int(B[i])) > 24 {
                        let x = i % gw, y = i / gw
                        if x < x0 { x0 = x }; if x > x1 { x1 = x }
                        if y < y0 { y0 = y }; if y > y1 { y1 = y }
                    }
                }
            }
        }
        // A "complete" frame whose pixels equal the previous one is not a new image for the viewer: the compositor
        // re-delivers the region when anything else on screen animates (e.g. the lock overlay, even though it is
        // excluded from capture). Count it as idle, or a stalled animation would read as full frame rate.
        if hasPrev && diffSum == 0 {
            complete -= 1; idle += 1; identical += 1
            buf += String(format: "%.5f,i,,,,,,,,,,,,,\n", rel)
            recent.append((rel, false, 0, 0))
            return
        }
        let n = Double(max(1, luma.count))
        let interval = lastComplete.map { (t - $0) * 1000 } ?? 0
        let k = Double(step) / scale // grid cell → points
        // Top-anchored extent: along a row `anchorRowPt` below the region top, the contiguous run of
        // changed cells around `anchorX` (gaps ≤ tolerance bridged), then how far down the change
        // reaches from the top at 25%/75% of that run. For a panel hanging from the top edge (the
        // notch) this is its width/height, immune to changes elsewhere in the region.
        var ax0 = -1.0, ax1 = -1.0, adepth = 0.0
        let tol = max(2, Int(6.0 / k))
        let changedAt = { (x: Int, y: Int) -> Bool in abs(Int(luma[y * gw + x]) - Int(self.base![y * gw + x])) > 24 }
        let ar = min(gh - 1, max(0, Int(anchorRowPt / k)))
        let ac = min(gw - 1, max(0, Int((anchorX - rect.origin.x) / k)))
        if gw > 0, gh > 0 {
            var lo = ac, hi = ac, gapL = 0, gapR = 0
            var any = changedAt(ac, ar)
            var x = ac - 1
            while x >= 0 { if changedAt(x, ar) { lo = x; gapL = 0; any = true } else { gapL += 1; if gapL > tol { break } }; x -= 1 }
            x = ac + 1
            while x < gw { if changedAt(x, ar) { hi = x; gapR = 0; any = true } else { gapR += 1; if gapR > tol { break } }; x += 1 }
            if any && hi > lo {
                ax0 = rect.origin.x + Double(lo) * k; ax1 = rect.origin.x + Double(hi + 1) * k
                var deepest = 0
                for col in [lo + (hi - lo) / 4, lo + 3 * (hi - lo) / 4] {
                    var y = 0, last = -1, gap = 0
                    while y < gh { if changedAt(col, y) { last = y; gap = 0 } else { gap += 1; if gap > tol * 2 { break } }; y += 1 }
                    deepest = max(deepest, last + 1)
                }
                adepth = Double(deepest) * k
            }
        }
        anchored = ax0 >= 0 ? (ax0, ax1, adepth) : nil
        let has = x1 >= 0
        let bx0 = has ? Double(x0) * k : 0, by0 = has ? Double(y0) * k : 0
        let bx1 = has ? Double(x1 + 1) * k : 0, by1 = has ? Double(y1 + 1) * k : 0
        let mv = mx1 >= 0
        if mv { tilesHit = true }
        buf += String(format: "%.5f,c,%.3f,%.3f,%.5f,%.2f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.2f,%.2f\n",
                      rel, interval, hasPrev ? Double(diffSum) / n : 0, hasPrev ? Double(changed) / n : 0,
                      Double(lumaSum) / n, bx0, by0, bx1, by1, bx1 - bx0, by1 - by0,
                      ax0 >= 0 ? ax1 - ax0 : 0, adepth, ax0 >= 0 ? (ax0 + ax1) / 2 : 0,
                      mv ? Double(mx0) * k : 0, mv ? Double(my0) * k : 0, mv ? Double(mx1 + 1) * k : 0, mv ? Double(my1 + 1) * k : 0,
                      mv ? (Double(mX) / Double(mW) + 0.5) * k : 0, mv ? (Double(mY) / Double(mW) + 0.5) * k : 0)
        lastComplete = t
        prev = luma
        if buf.utf8.count > 64_000 { flush() }
        let fracNow = hasPrev ? Double(changed) / n : 0
        recent.append((rel, true, interval, fracNow))
        binSum += fracNow; binPeak = max(binPeak, fracNow)
        if mv, fracNow > 0.0005 {
            let a = rect.origin.x + Double(mx0) * k, b = rect.origin.y + Double(my0) * k
            let c = rect.origin.x + Double(mx1 + 1) * k, d = rect.origin.y + Double(my1 + 1) * k
            binBox = binBox.map { (min($0.x0, a), min($0.y0, b), max($0.x1, c), max($0.y1, d)) } ?? (a, b, c, d)
        }
        curBox = has ? (bx0, by0, bx1, by1) : nil
        curLuma = Double(lumaSum) / n
        if fracNow > 0.0005 { if movingSince == nil { movingSince = rel }; lastMoving = rel }
        else if let lm = lastMoving, rel - lm > 0.15 { movingSince = nil }
    }

    /// The places that changed since the last call, tiles that touch (or leave one free between them) taken as one place.
    func takeSpots() -> [Double] {
        guard tilesHit, let tiles else { return [] }
        tilesHit = false
        let pt = Double(tileCells) * Double(step) / scale
        var out: [[Double]] = [], todo: [Int] = []
        for i in 0..<(tileW * tileH) where tiles[i] {
            var x0 = i % tileW, x1 = x0, y0 = i / tileW, y1 = y0
            tiles[i] = false; todo = [i]
            while let j = todo.popLast() {
                let x = j % tileW, y = j / tileW
                x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
                for ny in max(0, y - 2)...min(tileH - 1, y + 2) {
                    for nx in max(0, x - 2)...min(tileW - 1, x + 2) where tiles[ny * tileW + nx] { tiles[ny * tileW + nx] = false; todo.append(ny * tileW + nx) }
                }
            }
            let b = [rect.origin.x + Double(x0) * pt, rect.origin.y + Double(y0) * pt, rect.origin.x + Double(x1 + 1) * pt, rect.origin.y + Double(y1 + 1) * pt]
            // More places than anyone could name: the rest are told as one.
            if out.count < 16 { out.append(b) } else { let l = out[15]; out[15] = [min(l[0], b[0]), min(l[1], b[1]), max(l[2], b[2]), max(l[3], b[3])] }
        }
        return out.flatMap { $0 }
    }

    /// Snapshot of what is visible right now; written to <out>.live.json ~20×/s. Runs on `q`.
    func liveJSON(refresh: Double) -> String {
        let now = recent.last?.t ?? 0
        recent.removeAll { now - $0.t > 1.0 }
        let c = recent.filter { $0.complete }
        let gaps = c.map { $0.interval }.filter { $0 > 0 }
        let period = 1000 / refresh
        var o: [String: Any] = [
            "t": now, "frames_total": complete, "idle_total": idle,
            "last_1s": ["new_frames": c.count, "idle": recent.count - c.count,
                        "max_gap_ms": gaps.max() ?? 0, "hitches": gaps.filter { $0 >= 1.5 * period }.count,
                        "max_moved_frac": c.map { $0.frac }.max() ?? 0],
            "moving": movingSince != nil && (lastMoving.map { now - $0 <= 0.15 } ?? false),
            "mean_luma": curLuma,
            "rect_points": ["x": rect.origin.x, "y": rect.origin.y, "w": rect.width, "h": rect.height],
            "refresh_hz": refresh,
            "t0_mach": t0 ?? 0, "t0_wall": t0Wall,   // the clocks, so a run still recording can be read like a finished one
        ]
        if let a = anchored {
            o["anchored_screen"] = ["x0": a.x0, "x1": a.x1, "w": a.x1 - a.x0, "y0": rect.origin.y,
                                    "y1": rect.origin.y + a.depth, "h": a.depth, "cx": (a.x0 + a.x1) / 2]
        } else {
            o["anchored_screen"] = NSNull()
        }
        o["anchor"] = ["x": anchorX, "row_pt": anchorRowPt]
        // [mach seconds at the end of the bin, change summed, largest frame, box x0 y0 x1 y1, anchored w h]
        let bb = binBox
        motionBins.append([machSeconds(mach_absolute_time()), binSum, binPeak, bb?.x0 ?? 0, bb?.y0 ?? 0, bb?.x1 ?? 0, bb?.y1 ?? 0,
                           anchored.map { $0.x1 - $0.x0 } ?? 0, anchored?.depth ?? 0])
        if motionBins.count > 24 { motionBins.removeFirst(motionBins.count - 24) }
        binSum = 0; binPeak = 0; binBox = nil
        o["motion"] = motionBins
        // [mach seconds at the end of the bin, then x0 y0 x1 y1 of each place that changed in it, screen points]
        spots.append([motionBins[motionBins.count - 1][0]] + takeSpots())
        if spots.count > 24 { spots.removeFirst(spots.count - 24) }
        o["spots"] = spots
        // Is the eye open? Everything above is the LAST reading; these say how old it is and whether the stream lives.
        if lastCallback > 0 { o["age_s"] = machSeconds(mach_absolute_time()) - lastCallback } else { o["age_s"] = NSNull() }
        if streamDead { o["stream_error"] = streamError ?? "the capture stream stopped" } else { o["stream_error"] = NSNull() }
        o["stream_restarts"] = restarts
        o["blind"] = blindSpans
        o["ax"] = axEnabled
        if axEnabled {
            hoverLock.lock(); let hv = liveHover, hp = liveHoverAt, ht = liveHoverT; hoverLock.unlock()
            o["hover"] = hv ?? NSNull()
            o["hover_point"] = [hp.x, hp.y]
            o["hover_age_s"] = ht > 0 ? machSeconds(mach_absolute_time()) - ht : NSNull()
        }
        if let b = curBox {
            // Extent of everything differing from the first frame, region-relative AND in display points.
            o["changed_extent"] = ["x0": b.x0, "y0": b.y0, "x1": b.x1, "y1": b.y1, "w": b.x1 - b.x0, "h": b.y1 - b.y0]
            o["changed_extent_screen"] = ["x0": rect.origin.x + b.x0, "y0": rect.origin.y + b.y0,
                                          "x1": rect.origin.x + b.x1, "y1": rect.origin.y + b.y1, "w": b.x1 - b.x0, "h": b.y1 - b.y0]
        } else {
            o["changed_extent"] = NSNull()
            o["changed_extent_screen"] = NSNull()
        }
        return json(o)
    }

    func cgImage(_ pb: CVPixelBuffer) -> CGImage? {
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
        guard let base = CVPixelBufferGetBaseAddress(pb),
              let ctx = CGContext(data: base, width: w, height: h, bitsPerComponent: 8, bytesPerRow: bpr,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { return nil }
        return ctx.makeImage()
    }
}

// MARK: - accessibility (AX) inspection
//
// Every AX call is answered on the TARGET app's main thread, and a SwiftUI app that sees any AX client starts
// maintaining its accessibility graph every frame (measured: ~18% more main-thread time, −25% fps). Callers
// decide when that's acceptable. All frames are GLOBAL points, top-left origin (CG / AX space) — the same
// space as the pointer and step x/y; on the main display that equals display-local points.

/// Topmost on-screen window under a global top-left point (CGWindowList is front to back), skipping our own
/// click-through lock overlay.
func topWindow(at p: CGPoint) -> [String: Any]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for w in list {
        guard let b = w[kCGWindowBounds as String] as? [String: CGFloat],
              ((w[kCGWindowAlpha as String] as? Double) ?? 1) > 0,
              (w[kCGWindowOwnerName as String] as? String) != "eye-capture" else { continue }
        let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
        guard r.contains(p) else { continue }
        return ["pid": w[kCGWindowOwnerPID as String] ?? 0, "owner": w[kCGWindowOwnerName as String] ?? "",
                "name": w[kCGWindowName as String] ?? "", "layer": w[kCGWindowLayer as String] ?? 0,
                "number": w[kCGWindowNumber as String] ?? 0, "bounds": [r.minX, r.minY, r.width, r.height]]
    }
    return nil
}

enum AXI {
    static let system: AXUIElement = {
        let s = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(s, 0.25)
        return s
    }()
    /// The per-node attributes fetched in ONE round trip (AXUIElementCopyMultipleAttributeValues).
    static let nodeAttrs: [String] = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                      kAXValueAttribute, kAXIdentifierAttribute, kAXHelpAttribute, kAXPositionAttribute,
                                      kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute]
    static let boringRoles: Set<String> = ["AXGroup", "AXUnknown", "AXSplitGroup", "AXScrollArea", "AXLayoutArea",
                                           "AXLayoutItem", "AXOpaqueProviderGroup"]

    static func r1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
    static func raw(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
        var v: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
    }
    static func many(_ el: AXUIElement, _ names: [String]) -> [String: CFTypeRef] {
        var vals: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(el, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &vals) == .success,
              let arr = vals as? [AnyObject] else { return [:] }
        var out: [String: CFTypeRef] = [:]
        for (n, v) in zip(names, arr) {
            if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { continue }
            out[n] = v
        }
        return out
    }
    static func isElement(_ v: CFTypeRef) -> Bool { CFGetTypeID(v) == AXUIElementGetTypeID() }
    /// What can be done to an element, by name. A custom action (SwiftUI's `.accessibilityAction(named:)`) comes as a
    /// printed object, "Name:Move Left⏎Target:0x0⏎Selector:(null)": only its name says anything.
    static func actions(_ el: AXUIElement) -> [String]? {
        var acts: CFArray?
        guard AXUIElementCopyActionNames(el, &acts) == .success, let a = acts as? [String], !a.isEmpty else { return nil }
        return a.map { n in
            guard n.hasPrefix("Name:") else { return n.replacingOccurrences(of: "AX", with: "", options: .anchored) }
            return String(n.dropFirst(5).prefix { !$0.isNewline })
        }
    }
    static func bool(_ v: CFTypeRef?) -> Bool? {
        guard let v else { return nil }
        if CFGetTypeID(v) == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) }
        return (v as? NSNumber)?.boolValue
    }
    static func text(_ v: CFTypeRef?, max: Int = 200) -> String? {
        guard let v else { return nil }
        var s: String?
        if CFGetTypeID(v) == CFBooleanGetTypeID() { s = CFBooleanGetValue((v as! CFBoolean)) ? "true" : "false" }
        else if let x = v as? String { s = x }
        else if let x = v as? NSAttributedString { s = x.string }
        else if let x = v as? URL { s = x.absoluteString }
        else if let x = v as? NSNumber { s = x.doubleValue == x.doubleValue.rounded() || abs(x.doubleValue) >= 1e6 ? x.stringValue : String(format: "%.6g", x.doubleValue) } // 80, not 80.00000000000001
        guard let s else { return nil }
        let clean = s.replacingOccurrences(of: "\n", with: "⏎")
        return clean.count > max ? String(clean.prefix(max)) + "…" : clean
    }
    /// nil for a place or size that is not a number (an unbounded SwiftUI view has one): it is nowhere on the screen.
    static func geometry(_ v: CFTypeRef) -> [Double]? { numbers(v).flatMap { $0.allSatisfy(\.isFinite) ? $0 : nil } }
    private static func numbers(_ v: CFTypeRef) -> [Double]? {
        guard CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        let a = v as! AXValue
        switch AXValueGetType(a) {
        case .cgPoint: var p = CGPoint.zero; AXValueGetValue(a, .cgPoint, &p); return [r1(p.x), r1(p.y)]
        case .cgSize: var s = CGSize.zero; AXValueGetValue(a, .cgSize, &s); return [r1(s.width), r1(s.height)]
        case .cgRect: var r = CGRect.zero; AXValueGetValue(a, .cgRect, &r); return [r1(r.minX), r1(r.minY), r1(r.width), r1(r.height)]
        case .cfRange: var r = CFRange(); AXValueGetValue(a, .cfRange, &r); return [Double(r.location), Double(r.length)]
        default: return nil
        }
    }
    static func frame(_ vals: [String: CFTypeRef]) -> CGRect? {
        guard let p = vals[kAXPositionAttribute].flatMap(geometry), let s = vals[kAXSizeAttribute].flatMap(geometry),
              p.count == 2, s.count == 2 else { return nil }
        return CGRect(x: p[0], y: p[1], width: s[0], height: s[1])
    }
    /// The app says there is no such element any more. An app too busy to answer says nothing, which is not the same.
    static func isGone(_ el: AXUIElement) -> Bool {
        var v: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &v) == .invalidUIElement
    }
    static func pid(_ el: AXUIElement) -> pid_t { var p: pid_t = 0; AXUIElementGetPid(el, &p); return p }

    /// Compact node: role/subrole/labels/value/frame/state.
    static func node(_ vals: [String: CFTypeRef], maxText: Int) -> [String: Any] {
        var o: [String: Any] = [:]
        for (k, name) in [("role", kAXRoleAttribute), ("subrole", kAXSubroleAttribute), ("title", kAXTitleAttribute),
                          ("description", kAXDescriptionAttribute), ("identifier", kAXIdentifierAttribute), ("help", kAXHelpAttribute)] {
            if let s = text(vals[name], max: maxText), !s.isEmpty { o[k] = s }
        }
        if let v = vals[kAXValueAttribute] {
            if let s = text(v, max: maxText) { if !s.isEmpty { o["value"] = s } } else if let g = geometry(v) { o["value"] = g }
        }
        if let f = frame(vals) { o["frame"] = [r1(f.minX), r1(f.minY), r1(f.width), r1(f.height)] }
        for (k, name) in [("enabled", kAXEnabledAttribute), ("focused", kAXFocusedAttribute), ("selected", kAXSelectedAttribute)] {
            if let b = bool(vals[name]) { o[k] = b }
        }
        return o
    }
    static func label(_ n: [String: Any]) -> String? {
        for k in ["title", "description", "value", "identifier", "help"] { if let s = n[k] as? String, !s.isEmpty { return s } }
        return nil
    }
    /// `Button "Camera"` — role without the AX prefix, plus subrole and the best label.
    static func short(_ n: [String: Any]) -> String {
        var s = String((n["role"] as? String ?? "?").replacingOccurrences(of: "AX", with: "", options: .anchored))
        if let sub = n["subrole"] as? String { s += "/" + sub.replacingOccurrences(of: "AX", with: "", options: .anchored) }
        if let l = label(n) { s += " \"\(l.count > 40 ? String(l.prefix(40)) + "…" : l)\"" }
        return s
    }
    static func summary(_ el: AXUIElement) -> String { short(node(many(el, nodeAttrs), maxText: 60)) }

    /// The element under a global point. Hit-tests system-wide; if that lands on one of our own processes (the
    /// lock overlay), asks the app that owns the topmost real window there instead.
    static func hit(_ p: CGPoint) -> AXUIElement? {
        var el: AXUIElement?
        if Ghost.on {
            let app = AXUIElementCreateApplication(Ghost.pid)
            AXUIElementSetMessagingTimeout(app, 0.25)
            return AXUIElementCopyElementAtPosition(app, Float(p.x), Float(p.y), &el) == .success ? el : nil
        }
        if AXUIElementCopyElementAtPosition(system, Float(p.x), Float(p.y), &el) == .success, let el,
           NSRunningApplication(processIdentifier: pid(el))?.localizedName != "eye-capture" { return el }
        guard let w = topWindow(at: p), let owner = (w["pid"] as? NSNumber)?.int32Value else { return nil }
        let app = AXUIElementCreateApplication(owner)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var e2: AXUIElement?
        return AXUIElementCopyElementAtPosition(app, Float(p.x), Float(p.y), &e2) == .success ? e2 : nil
    }

    /// EVERYTHING the element exposes: every attribute (elements summarized, arrays capped), actions,
    /// parameterized attribute names, app, ancestors (nearest first) and a readable path.
    static func inspect(_ el: AXUIElement, maxText: Int = 400) -> [String: Any] {
        var names: CFArray?
        var all: [String] = []
        if AXUIElementCopyAttributeNames(el, &names) == .success, let n = names as? [String] { all = n }
        let vals = many(el, Array(Set(all + nodeAttrs)))
        var o = node(vals, maxText: maxText)
        var extra: [String: Any] = [:]
        let skip = Set(nodeAttrs + [kAXParentAttribute, kAXTopLevelUIElementAttribute])
        for n in all.sorted() where !skip.contains(n) {
            guard let v = vals[n] else { continue }
            let key = n.hasPrefix("AX") ? String(n.dropFirst(2)) : n
            if isElement(v) { extra[key] = summary(v as! AXUIElement) }
            else if let arr = v as? [AnyObject] {
                if let f = arr.first, isElement(f) {
                    extra[key] = arr.count <= 6 ? arr.map { summary($0 as! AXUIElement) } : ["\(arr.count) elements"]
                } else { extra[key] = arr.prefix(20).map { text($0, max: 80) ?? geometry($0).map { "\($0)" } ?? "?" } }
            } else if let s = text(v, max: maxText) { extra[key] = s }
            else if let g = geometry(v) { extra[key] = g }
            else { extra[key] = "<\(CFCopyTypeIDDescription(CFGetTypeID(v)) as String? ?? "?")>" }
        }
        if !extra.isEmpty { o["attributes"] = extra }
        if let a = actions(el) { o["actions"] = a }
        var pn: CFArray?
        if AXUIElementCopyParameterizedAttributeNames(el, &pn) == .success, let p = pn as? [String], !p.isEmpty { o["parameterized_attributes"] = p }
        let p = pid(el)
        o["pid"] = p
        if let app = NSRunningApplication(processIdentifier: p) { o["app"] = app.localizedName ?? ""; o["bundle_id"] = app.bundleIdentifier ?? "" }
        var chain: [[String: Any]] = []
        var cur = raw(el, kAXParentAttribute)
        while let c = cur, isElement(c), chain.count < 20 {
            let pe = c as! AXUIElement
            let n = node(many(pe, nodeAttrs), maxText: 60)
            chain.append(n)
            if n["role"] as? String == "AXApplication" { break }
            cur = raw(pe, kAXParentAttribute)
        }
        o["ancestors"] = chain
        if let w = chain.first(where: { $0["role"] as? String == "AXWindow" }) {
            o["window"] = ["title": w["title"] ?? "", "frame": w["frame"] ?? NSNull(), "subrole": w["subrole"] ?? ""]
        }
        o["path"] = (chain.reversed().filter { $0["role"] as? String != "AXApplication" } + [o]).map(short).joined(separator: " › ")
        return o
    }

    /// One indented line per node: `Button "Camera" #id = value [x,y w×h] (disabled) {Press}`.
    static func line(_ n: [String: Any], _ indent: Int) -> String {
        var s = String(repeating: "  ", count: indent) + short(n)
        if let id = n["identifier"] as? String, label(n) != id { s += " #\(id)" }
        if let v = n["value"] as? String, label(n) != v { s += " = \(v.count > 50 ? String(v.prefix(50)) + "…" : v)" }
        if let f = n["frame"] as? [Double] { s += String(format: " [%.0f,%.0f %.0f×%.0f]", f[0], f[1], f[2], f[3]) }
        var flags: [String] = []
        if n["enabled"] as? Bool == false { flags.append("disabled") }
        if n["focused"] as? Bool == true { flags.append("focused") }
        if n["selected"] as? Bool == true { flags.append("selected") }
        if !flags.isEmpty { s += " (\(flags.joined(separator: ",")))" }
        if let a = n["actions"] as? [String], !a.isEmpty { s += " {\(a.prefix(8).joined(separator: ","))\(a.count > 8 ? ", … \(a.count - 8) more" : "")}" }
        return s
    }

    struct TreeState { var lines: [String] = []; var nodes = 0; var visited = 0; var truncated = false }
    /// Walks the element tree. basic: hides unlabeled layout containers (their children move up) and caps text;
    /// full: every node plus its actions. Subtrees whose frame misses `clip` are skipped.
    static func walk(_ el: AXUIElement, depth: Int, indent: Int, full: Bool, clip: CGRect?, maxDepth: Int, maxNodes: Int,
                     st: inout TreeState) -> [String: Any]? {
        if st.nodes >= maxNodes || st.visited >= maxNodes * 4 { st.truncated = true; return nil }
        st.visited += 1
        let vals = many(el, nodeAttrs + [kAXChildrenAttribute])
        if let clip, let f = frame(vals), f.width > 0, f.height > 0, !f.intersects(clip) { return nil }
        var n = node(vals, maxText: full ? 200 : 60)
        let role = n["role"] as? String ?? "?"
        let boring = !full && depth > 0 && boringRoles.contains(role) && label(n) == nil
        if full, let a = actions(el) { n["actions"] = a }
        var childIndent = indent
        if !boring { st.lines.append(line(n, indent)); st.nodes += 1; childIndent += 1 }
        let kids = (vals[kAXChildrenAttribute] as? [AnyObject] ?? []).filter(isElement)
        var children: [[String: Any]] = []
        if depth < maxDepth {
            for k in kids {
                if let c = walk(k as! AXUIElement, depth: depth + 1, indent: childIndent, full: full, clip: clip,
                                maxDepth: maxDepth, maxNodes: maxNodes, st: &st) { children.append(c) }
            }
        } else if !kids.isEmpty {
            st.lines.append(String(repeating: "  ", count: childIndent) + "… \(kids.count) children below depth \(maxDepth)")
        }
        if !children.isEmpty { n["children"] = children }
        return n
    }

    static let skipOwners: Set<String> = ["Window Server", "eye-capture", "Dock", "WindowManager", "Wallpaper",
                                          "Control Center", "SystemUIServer", "Spotlight", "TextInputMenuAgent",
                                          "Notification Center", "Screenshot", "MenuBarAgent"]
    /// The window (or top-level element) an element lives in.
    static func windowRoot(of el: AXUIElement) -> AXUIElement {
        var cur = el
        while true {
            if text(raw(cur, kAXRoleAttribute)) == "AXWindow" { return cur }
            guard let p = raw(cur, kAXParentAttribute), isElement(p) else { return cur }
            let pe = p as! AXUIElement
            if text(raw(pe, kAXRoleAttribute)) == "AXApplication" { return cur }
            cur = pe
        }
    }
    typealias Observed = (pid: pid_t, owner: String, root: AXUIElement, bounds: CGRect)
    /// Root AX elements (windows) visible in `rect` (global points), front to back. Without `process`: AX
    /// hit-tests a grid of points, so only what is really on top counts (transparent full-screen windows and
    /// occluded windows are ignored), skipping menu bars and system UI. With `process` (app name substring or
    /// pid): that app's windows intersecting the rect, visible or not.
    static func observedWindows(_ rect: CGRect, process: String?, limit: Int) -> [Observed] {
        var out: [Observed] = []
        func add(_ root: AXUIElement, _ pid: pid_t) {
            guard out.count < limit, !out.contains(where: { CFEqual($0.root, root) }) else { return }
            let f = frame(many(root, [kAXPositionAttribute, kAXSizeAttribute])) ?? rect
            out.append((pid, NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)", root, f))
        }
        if let want = process?.lowercased() {
            // Not NSWorkspace.runningApplications: this actor is long-lived and never spins the run loop that
            // refreshes it, so apps launched after it started (every relaunch of the app under test) were missing.
            // The window server's list is always live.
            var pids: [pid_t] = []
            if let n = pid_t(want) { pids.append(n) }
            let infos = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
            for w in infos {
                guard let p = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, !pids.contains(p) else { continue }
                let names = [w[kCGWindowOwnerName as String] as? String, NSRunningApplication(processIdentifier: p)?.localizedName]
                if names.contains(where: { $0?.lowercased().contains(want) ?? false }) { pids.append(p) }
            }
            for pid in pids {
                let app = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(app, 0.5)
                let wins = (raw(app, kAXWindowsAttribute) as? [AXUIElement] ?? [])
                    .filter { frame(many($0, [kAXPositionAttribute, kAXSizeAttribute]))?.intersects(rect) ?? false }
                for w in wins { add(w, pid) }
                if wins.isEmpty {
                    // Borderless panels are often missing from AXWindows: hit-test the app where the window server has
                    // a window of its, and in the middle of the rect.
                    let seen = infos.filter { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid && $0[kCGWindowIsOnscreen as String] as? Bool == true }
                        .compactMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }.filter { $0.intersects(rect) && $0.width > 8 && $0.height > 8 }
                    for q in seen.prefix(8).map({ CGPoint(x: $0.midX, y: $0.midY) }) + [CGPoint(x: rect.midX, y: rect.midY)] {
                        var el: AXUIElement?
                        if AXUIElementCopyElementAtPosition(app, Float(q.x), Float(q.y), &el) == .success, let el { add(windowRoot(of: el), pid) }
                    }
                }
            }
            return out
        }
        let cols = min(10, max(3, Int(rect.width / 40))), rows = min(8, max(2, Int(rect.height / 40)))
        for r in 0..<rows {
            for c in 0..<cols {
                let p = CGPoint(x: rect.minX + rect.width * (Double(c) + 0.5) / Double(cols),
                                y: rect.minY + rect.height * (Double(r) + 0.5) / Double(rows))
                guard let el = hit(p) else { continue }
                let pid = pid(el)
                guard let name = NSRunningApplication(processIdentifier: pid)?.localizedName, !skipOwners.contains(name) else { continue }
                let root = windowRoot(of: el)
                if text(raw(root, kAXRoleAttribute)) == "AXMenuBar" { continue }
                add(root, pid)
            }
        }
        return out
    }

    static func tree(rect: CGRect, process: String?, full: Bool, clip: Bool, maxDepth: Int, maxNodes: Int, limit: Int) -> [String: Any] {
        var text: [String] = []
        var windows: [[String: Any]] = []
        var total = 0
        for w in observedWindows(rect, process: process, limit: limit) {
            var st = TreeState()
            let t = walk(w.root, depth: 0, indent: 1, full: full, clip: clip ? rect : nil, maxDepth: maxDepth,
                         maxNodes: max(10, maxNodes - total), st: &st)
            total += st.nodes
            text.append(String(format: "%@ (pid %d) [%.0f,%.0f %.0f×%.0f]%@", w.owner, w.pid, w.bounds.minX, w.bounds.minY,
                               w.bounds.width, w.bounds.height, st.truncated ? " — TRUNCATED (raise max_nodes or narrow rect)" : ""))
            text.append(contentsOf: st.lines)
            windows.append(["pid": w.pid, "app": w.owner, "cg_bounds": [w.bounds.minX, w.bounds.minY, w.bounds.width, w.bounds.height],
                            "nodes": st.nodes, "truncated": st.truncated, "tree": t ?? NSNull()])
            if total >= maxNodes { break }
        }
        // The union of no displays is the null rect, whose origin is infinite and no Int.
        if windows.isEmpty, rect.isNull { text.append("(no display is awake, so no window is on screen: nothing can be read until the screen is on)") }
        else if windows.isEmpty { text.append("(no app windows with an accessibility tree intersect [\(Int(rect.minX)),\(Int(rect.minY)) \(Int(rect.width))×\(Int(rect.height))])") }
        return ["text": text.joined(separator: "\n"), "windows": windows, "nodes": total]
    }
}

/// Live hover state shared with the capture's live JSON (written by CursorSampler, read on the recorder queue).
let hoverLock = NSLock()
var liveHover: [String: Any]? = nil
var liveHoverAt: CGPoint = .zero
var liveHoverT = 0.0

/// Logs the pointer position at `hz` and, at most `axHz` times a second, the accessibility element under it.
/// When the element changes, its FULL description (AXI.inspect) goes to the live JSON (`hover`) and to
/// hover.jsonl; while it stays the same its frame/state is refreshed every 0.5s. AX hit-tests are answered on
/// the TARGET app's main thread (see AXI), so axHz 0 turns all of it off for clean performance numbers.
final class CursorSampler {
    let path: String, hz: Double, axHz: Double, hoverPath: String
    var running = true
    let done = DispatchSemaphore(value: 0)
    init(path: String, hz: Double, axHz: Double) {
        self.path = path; self.hz = hz; self.axHz = axHz
        hoverPath = (path as NSString).deletingLastPathComponent + "/hover.jsonl"
    }

    func start() {
        Thread { [self] in
            FileManager.default.createFile(atPath: path, contents: nil)
            guard let h = FileHandle(forWritingAtPath: path) else { done.signal(); return }
            h.write("t_mach,x,y,buttons,ax_pid,ax_role,ax_label\n".data(using: .utf8)!)
            var hh: FileHandle?
            if axHz > 0 { FileManager.default.createFile(atPath: hoverPath, contents: nil); hh = FileHandle(forWritingAtPath: hoverPath) }
            var lastAX = -Double.infinity, lastRefresh = -Double.infinity
            var cur: AXUIElement?
            var info: [String: Any]? = nil
            var axPid: Int32 = 0, axRole = "", axLabel = ""
            var buf = ""
            let period = 1.0 / max(1, hz)
            func publish(_ now: Double, _ p: CGPoint, _ kind: String) {
                hoverLock.lock(); liveHover = info; liveHoverAt = p; liveHoverT = now; hoverLock.unlock()
                hh?.write((json(["t": now, "x": p.x, "y": p.y, "kind": kind, "hover": (info as Any?) ?? NSNull()]) + "\n").data(using: .utf8)!)
                axPid = (info?["pid"] as? Int32) ?? 0
                axRole = info?["role"] as? String ?? ""
                axLabel = info.flatMap { AXI.label($0) } ?? ""
                if axLabel.isEmpty, let anc = info?["ancestors"] as? [[String: Any]] {
                    // SwiftUI leaves are often unlabeled: the nearest labeled ancestor, prefixed by how far up ("^2 Timer").
                    for (i, a) in anc.prefix(3).enumerated() { if let l = AXI.label(a) { axLabel = "^\(i + 1) \(l)"; break } }
                }
            }
            while running {
                let now = machSeconds(mach_absolute_time())
                let p = CGEvent(source: nil)?.location ?? .zero
                let buttons = NSEvent.pressedMouseButtons
                if axHz > 0, now - lastAX >= 1 / axHz {
                    lastAX = now
                    let el = AXI.hit(p)
                    if let el, let c = cur, CFEqual(el, c) {
                        if now - lastRefresh >= 0.5 {
                            lastRefresh = now
                            let n = AXI.node(AXI.many(el, AXI.nodeAttrs), maxText: 400)
                            var changed = false
                            for (k, v) in n where !((info?[k] as AnyObject?)?.isEqual(v) ?? false) { info?[k] = v; changed = true }
                            if changed { publish(now, p, "update") }
                        }
                    } else if el != nil || cur != nil {
                        cur = el; lastRefresh = now
                        info = el.map { AXI.inspect($0) }
                        publish(now, p, el == nil ? "none" : "enter")
                    }
                }
                let clean = { (s: String) in String(s.prefix(60)).replacingOccurrences(of: ",", with: " ").replacingOccurrences(of: "\n", with: " ") }
                buf += String(format: "%.5f,%.1f,%.1f,%d,%d,%@,%@\n", now, p.x, p.y, buttons, axPid, clean(axRole), clean(axLabel))
                if buf.utf8.count > 16_000 { h.write(buf.data(using: .utf8)!); buf = "" }
                Thread.sleep(forTimeInterval: period)
            }
            h.write(buf.data(using: .utf8)!)
            try? h.close()
            try? hh?.close()
            done.signal()
        }.start()
    }
    func stop() { running = false; _ = done.wait(timeout: .now() + 1) }
}

func cmdCapture() async {
    guard let rect = parseRect(opt("rect")), let outPath = opt("out") else {
        fail("capture needs --rect x,y,w,h --out run.csv")
    }
    let seconds = opt("seconds").flatMap(Double.init) ?? 30
    let startedFlag = NSLock(); var started = false
    DispatchQueue.global().asyncAfter(deadline: .now() + 8) {
        startedFlag.lock(); let ok = started; startedFlag.unlock()
        if !ok { FileHandle.standardError.write("eye-capture: capture start timed out after 8s (ScreenCaptureKit did not respond)\n".data(using: .utf8)!); exit(3) }
    }
    let content = await shareable()
    let d = pickDisplay(content)
    let scale = displayScale(d.displayID)
    let refresh = displayRefresh(d.displayID)
    let fps = opt("fps").flatMap(Double.init) ?? refresh
    // Keep the per-frame analysis ~≤150k samples so it never becomes the bottleneck.
    let px = rect.width * scale * rect.height * scale
    let step = opt("step").flatMap(Int.init) ?? max(1, Int(ceil(sqrt(px / 150_000))))
    let rec = Recorder(outPath: outPath, rect: rect, scale: scale, step: step)
    rec.anchorX = opt("anchor-x").flatMap(Double.init) ?? Double(CGDisplayBounds(d.displayID).width) / 2
    rec.anchorRowPt = opt("anchor-row").flatMap(Double.init) ?? 4

    let cfg = SCStreamConfiguration()
    cfg.sourceRect = rect
    cfg.width = Int(rect.width * scale); cfg.height = Int(rect.height * scale)
    // The limiter is given half a frame of slack. Asked for exactly one frame per refresh it throws away every frame
    // that arrives a hair early (display times jitter by microseconds), and a perfectly smooth 120Hz animation is
    // recorded as ~97 fps with "late" frames it never had. At 1.5× the asked rate every refresh still gets through,
    // and a lower rate (60 on a 120Hz display) still gets every second one.
    cfg.minimumFrameInterval = CMTime(value: 2, timescale: CMTimeScale(max(1, (fps * 3).rounded())))
    cfg.queueDepth = 8
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = false
    // --only-pid: record that app's windows alone (the ones it has now and the ones it opens), over mid grey. Otherwise
    // whatever shows through a see-through window, or sits over the app (another app's window, the input-lock
    // overlay), is measured as if it were the app's own motion.
    var filter = SCContentFilter(display: d, excludingWindows: [])
    if let pid = opt("only-pid").flatMap(Int32.init) {
        if let app = content.applications.first(where: { $0.processID == pid }) {
            filter = SCContentFilter(display: d, including: [app], exceptingWindows: [])
            // Mid grey behind it, not the default clear (which lands as black): a black shape growing over nothing
            // but black cannot be seen to move at all, and neither can a white one over white.
            cfg.backgroundColor = captureBackdrop
        } else {
            FileHandle.standardError.write("eye-capture: --only-pid \(pid) is not an app ScreenCaptureKit can single out; recording everything in the rect\n".data(using: .utf8)!)
        }
    }
    let theFilter = filter
    let live = StreamBox(SCStream(filter: theFilter, configuration: cfg, delegate: rec))
    do {
        try live.stream.addStreamOutput(rec, type: .screen, sampleHandlerQueue: rec.q)
        try await live.stream.startCapture()
    } catch { fail("capture start failed: \(error.localizedDescription)") }
    startedFlag.withLock { started = true }
    let wallStart = Date()
    FileHandle.standardError.write("eye-capture: recording \(rect) on display \(d.displayID) @\(refresh)Hz\n".data(using: .utf8)!)

    // Cursor sampler (separate thread, own clock = mach seconds like the frames).
    let cursor: CursorSampler? = opt("cursor") == "off" ? nil
        : CursorSampler(path: (outPath as NSString).deletingLastPathComponent + "/cursor.csv",
                        hz: opt("cursor-hz").flatMap(Double.init) ?? 60,
                        axHz: opt("ax-hz").flatMap(Double.init) ?? 0)
    axEnabled = cursor != nil && (cursor?.axHz ?? 0) > 0
    cursor?.start()

    var finished = false
    let finish: () -> Void = {
        guard !finished else { return }
        finished = true
        cursor?.stop()
        // ScreenCaptureKit's stopCapture() can hang forever (seen right after another process took an
        // SCK screenshot). The frames are already on disk, so never let it block the exit.
        let wrote = NSLock()
        var written = false
        let writeMetaAndExit: (Bool) -> Void = { stopTimedOut in
            wrote.lock()
            guard !written else { wrote.unlock(); return }
            written = true
            rec.q.sync { rec.flush(); rec.closeBlind(rec.t0.map { machSeconds(mach_absolute_time()) - $0 } ?? 0, ended: true) }
            try? rec.out.close()
            let meta: [String: Any] = [
                "csv": outPath, "display_id": d.displayID, "display_name": screenName(d.displayID),
                "rect_points": ["x": rect.origin.x, "y": rect.origin.y, "w": rect.width, "h": rect.height],
                "scale": scale, "refresh_hz": refresh, "requested_fps": fps, "sample_step": step,
                "started_at": ISO8601DateFormatter().string(from: wallStart),
                "wall_seconds": Date().timeIntervalSince(wallStart),
                "frames_complete": rec.complete, "frames_idle": rec.idle, "frames_identical": rec.identical, "frames_other": rec.other,
                "span_seconds": rec.lastT - rec.firstT,
                "t0_mach": rec.t0 ?? 0, "t0_wall": rec.t0Wall, "cursor_csv": cursor?.path ?? NSNull(),
                "stream_error": rec.streamError ?? NSNull(),
                "stream_dead": rec.streamDead, "stream_restarts": rec.restarts, "blind": rec.blindSpans,
                "stop_timed_out": stopTimedOut,
            ]
            let mj = json(meta)
            try? mj.write(toFile: outPath + ".meta.json", atomically: true, encoding: .utf8)
            print(mj)
            fflush(stdout)
            exit(rec.streamDead ? 5 : 0)   // 5: it ended blind
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { writeMetaAndExit(true) }
        Task {
            try? await live.stream.stopCapture()
            writeMetaAndExit(false)
        }
    }
    onTerminate(finish)
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { finish() }
    // ScreenCaptureKit drops a stream now and then ("application connection being interrupted"). A recording that
    // carries on as if nothing happened reports a calm screen it is no longer looking at, so: open the eye again,
    // and if it will not open, end the recording blind rather than stay up pretending.
    rec.onStreamDied = {
        let why = rec.streamError ?? "unknown"
        DispatchQueue.main.async {
            guard !finished else { return }
            guard rec.restarts < 3 else {
                FileHandle.standardError.write("eye-capture: the capture stream died again (\(why)); giving up after 3 restarts\n".data(using: .utf8)!)
                finish(); return
            }
            rec.restarts += 1
            FileHandle.standardError.write("eye-capture: the capture stream died (\(why)); restarting it\n".data(using: .utf8)!)
            Task {
                let s = SCStream(filter: theFilter, configuration: cfg, delegate: rec)
                do {
                    try s.addStreamOutput(rec, type: .screen, sampleHandlerQueue: rec.q)
                    try await s.startCapture()
                    live.stream = s
                    rec.q.async { rec.streamDead = false }
                } catch {
                    FileHandle.standardError.write("eye-capture: could not restart the capture stream: \(error.localizedDescription)\n".data(using: .utf8)!)
                    DispatchQueue.main.async { finish() }
                }
            }
        }
    }
    let flushTimer = DispatchSource.makeTimerSource(queue: rec.q)
    flushTimer.schedule(deadline: .now() + 0.1, repeating: 0.1) // a touch is read off these rows while the fingers are still down
    flushTimer.setEventHandler { rec.flush() }
    flushTimer.resume()
    keep.append(flushTimer)
    let livePath = outPath + ".live.json", liveTmp = livePath + ".tmp"
    let liveTimer = DispatchSource.makeTimerSource(queue: rec.q)
    liveTimer.schedule(deadline: .now() + 0.05, repeating: 0.05)
    liveTimer.setEventHandler {
        try? rec.liveJSON(refresh: refresh).write(toFile: liveTmp, atomically: false, encoding: .utf8)
        rename(liveTmp, livePath)
    }
    liveTimer.resume()
    keep.append(liveTimer)
}
/// The stream in use: replaced when ScreenCaptureKit drops it and it is started again.
final class StreamBox { var stream: SCStream; init(_ s: SCStream) { stream = s } }
var keep: [Any] = []
var axEnabled = false

// MARK: - lock

let eyeTag: Int64 = 0x45594521
let legacyTag: Int64 = 0x4E4E4452
let pointerTypes: Set<UInt32> = [1, 2, 3, 4, 5, 6, 7, 22, 23, 24, 25, 26, 27, 29, 30, 31, 32]
var lockTap: CFMachPort?
var allowSynthetic = true
/// Emergency release: `panicCount` physical Esc presses in a row, each within `panicGap` seconds of the previous.
/// Each press is still dropped. The overlay pill shows the streak as filling dots.
let panicCount = 6
let panicGap = 1.0
var escStreak = 0
var escLast = 0.0
var blocked = 0, passed = 0
var pidCounts: [Int64: Int] = [:] // source pid → pointer events seen (diagnostics: physical = 0)
var blockedTypes: [UInt32: Int] = [:]
/// Where the cursor should be (lock start, then wherever allowed events last put it). Read-only: only used to
/// measure `max_cursor_drift_pt`, the cursor is never warped back.
var heldCursor: CGPoint?
/// True once the countdown is over. Until then the tap stays off: disabling a fresh tap delivers a
/// tapDisabledByUserInput callback, and re-enabling on that used to arm the lock in the middle of the 3·2·1.
var lockEngaged = false
/// Largest distance (pt) the cursor got from where it should be, sampled on every blocked physical move.
var maxDrift = 0.0
/// The window server moves the arrow before any event tap sees the motion, so the tap alone stops clicks but not
/// the cursor. The lock therefore seizes every pointing device at the HID level: the device's reports go to us
/// instead of the window server, and the arrow never hears about the finger. Trackpad gesture/touch events come
/// through a separate multitouch path (exclusively held by the system) and are dropped by the tap as before.
/// The kernel releases a seize when the process dies, so a killed lock can't strand the trackpad.
let pointerHID = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
var seizedDevices: [IOHIDDevice] = []
let seizeOption = IOOptionBits(kIOHIDOptionsTypeSeizeDevice)
func matchPointers() {
    IOHIDManagerSetDeviceMatchingMultiple(pointerHID, [
        [kIOHIDDeviceUsagePageKey: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey: kHIDUsage_GD_Mouse],
        [kIOHIDDeviceUsagePageKey: kHIDPage_GenericDesktop, kIOHIDDeviceUsageKey: kHIDUsage_GD_Pointer],
        [kIOHIDDeviceUsagePageKey: kHIDPage_Digitizer],
    ] as CFArray)
}
func pointerDevices() -> [IOHIDDevice] {
    (IOHIDManagerCopyDevices(pointerHID) as? Set<IOHIDDevice>).map(Array.init) ?? []
}
func hidName(_ d: IOHIDDevice) -> String {
    (IOHIDDeviceGetProperty(d, kIOHIDProductKey as CFString) as? String) ?? "pointing device"
}
func hidError(_ r: IOReturn) -> String {
    switch r {
    case kIOReturnExclusiveAccess: return "another process holds it exclusively"
    case kIOReturnNotPermitted, kIOReturnNotPrivileged: return "not permitted (Input Monitoring / Accessibility for the host app?)"
    default: return String(format: "IOReturn 0x%08x", r)
    }
}
/// Other `eye-capture lock` processes: two locks fight over the HID seize and the second one silently loses.
func otherLockPids() -> [Int32] {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep"); p.arguments = ["-f", "eye-capture lock"]
    let pipe = Pipe(); p.standardOutput = pipe; p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return [] }
    p.waitUntilExit()
    let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return s.split(separator: "\n").compactMap { Int32($0) }.filter { $0 != getpid() }
}
/// Everything that can make a lock fail, checked BEFORE the countdown: the tap must actually turn on, and every
/// pointing device must accept a seize (each is seized and released again at once, only while no button is held,
/// so a press can't lose its release in that instant). Returns the problems, empty = good to go.
/// The two permissions a lock needs, both held by the app that runs the agent (the helper inherits them): Accessibility
/// for the event tap, Input Monitoring to seize the pointing devices. `perms` reports them; `perms --ask` also raises
/// the system prompt for each missing one (macOS shows it once per app) and opens its pane in System Settings.
func cmdPerms() -> Never {
    let ask = CommandLine.arguments.contains("--ask")
    let ax = AXIsProcessTrusted()
    let im = IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted
    var opened: [String] = []
    if ask {
        let pane = { (anchor: String) in
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            p.arguments = ["x-apple.systempreferences:com.apple.preference.security?\(anchor)"]
            try? p.run(); p.waitUntilExit()
        }
        if !ax {
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            pane("Privacy_Accessibility"); opened.append("Accessibility")
        }
        if !im {
            _ = IOHIDRequestAccess(kIOHIDRequestTypeListenEvent)
            if ax { pane("Privacy_ListenEvent") }   // one pane at a time: Accessibility first, this one on the next ask
            opened.append("Input Monitoring")
        }
    }
    let o: [String: Any] = ["accessibility": ax, "input_monitoring": im, "asked": opened]
    print(String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!)
    exit(0)
}
func lockPreflight(_ tap: CFMachPort) -> [String] {
    var problems: [String] = []
    CGEvent.tapEnable(tap: tap, enable: true)
    if !CGEvent.tapIsEnabled(tap: tap) { problems.append("the event tap would not turn on (Accessibility permission for the host app?)") }
    let others = otherLockPids()
    if !others.isEmpty { problems.append("another eye-capture lock is already running (pid \(others.map(String.init).joined(separator: ", "))) — it holds the pointing devices") }
    matchPointers()
    // A held press is left alone (seizing now could eat its release); engage seizes for real and reports a refusal.
    // Exactly what engage does (hold every device at once), then let go again.
    if physicalButtons().isEmpty {
        let (held, refused) = seizeAll()
        for d in held { IOHIDDeviceClose(d, seizeOption) }
        problems += refused.map { "cannot seize \($0)" }
    }
    return problems
}
/// Seize every pointing device now (synchronously, so "locked" is never printed before the arrow is pinned), and
/// any mouse plugged in or paired mid-lock later. Returns the devices that refused.
/// One physical device (the built-in keyboard/trackpad) shows up as several IOHIDDevice handles, one per interface.
/// Seizing one makes its siblings answer "exclusive access" — that device is ours already, not a failure. Only a
/// physical device with NO seized handle counts as refused.
func hidPhysical(_ d: IOHIDDevice) -> String {
    let loc = IOHIDDeviceGetProperty(d, kIOHIDLocationIDKey as CFString) as? NSNumber
    let vid = IOHIDDeviceGetProperty(d, kIOHIDVendorIDKey as CFString) as? NSNumber
    let pid = IOHIDDeviceGetProperty(d, kIOHIDProductIDKey as CFString) as? NSNumber
    return "\(loc ?? 0)/\(vid ?? 0)/\(pid ?? 0)/\(hidName(d))"
}
func seizeAll(skip: [IOHIDDevice] = []) -> (held: [IOHIDDevice], refused: [String]) {
    var held: [IOHIDDevice] = [], failed: [String: String] = [:]
    var covered = Set(skip.map(hidPhysical))
    for d in pointerDevices() where !skip.contains(d) {
        let key = hidPhysical(d)
        let r = IOHIDDeviceOpen(d, seizeOption)
        if r == kIOReturnSuccess { held.append(d); covered.insert(key); failed[key] = nil }
        else if !covered.contains(key) { failed[key] = "\(hidName(d)): \(hidError(r))" }
    }
    return (held, failed.filter { !covered.contains($0.key) }.map(\.value))
}
func seizePointers() -> [String] {
    matchPointers()
    let (held, refused) = seizeAll(skip: seizedDevices)
    seizedDevices += held
    IOHIDManagerRegisterDeviceMatchingCallback(pointerHID, { _, _, _, device in
        guard !seizedDevices.contains(device), IOHIDDeviceOpen(device, seizeOption) == kIOReturnSuccess else { return }
        seizedDevices.append(device)
    }, nil)
    IOHIDManagerScheduleWithRunLoop(pointerHID, CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue)
    return refused
}
func physicalButtons() -> [CGMouseButton] {
    [CGMouseButton.left, .right, .center].filter { CGEventSource.buttonState(.hidSystemState, button: $0) }
}
/// What the user's hands were doing as the lock engaged (seen by the tap while it still let everything through):
/// a scroll or fling still running, a gesture in the middle. Cut off by the lock, these would leave apps waiting
/// for an end that never comes, so the lock ends them itself.
var physScrollOpen = false, physMomentumOpen = false
var physLastScroll = 0.0, physLastGesture = 0.0
var interrupted: [String] = []
var settleMs = 0
func releasePointers() {
    IOHIDManagerUnscheduleFromRunLoop(pointerHID, CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue)
    for d in seizedDevices { IOHIDDeviceClose(d, seizeOption) }
    seizedDevices.removeAll()
}
func lockReport(_ why: String) -> String {
    let seized = seizedDevices.count
    releasePointers()
    CGAssociateMouseAndMouseCursorPosition(1) // older builds disassociated the cursor; never leave it cut off
    var o: [String: Any] = ["ended": why, "style": lockStyle, "blocked": blocked, "passed": passed, "pointer_devices_seized": seized,
          "max_cursor_drift_pt": (maxDrift * 1000).rounded() / 1000, "settle_ms": settleMs,
          "blocked_by_event_type": Dictionary(uniqueKeysWithValues: blockedTypes.map { (String($0.key), $0.value) }),
          "pointer_events_by_source_pid": Dictionary(uniqueKeysWithValues: pidCounts.map { (String($0.key), $0.value) })]
    if !interrupted.isEmpty { o["interrupted_at_engage"] = interrupted }
    return json(o)
}

/// "full": the 3·2·1 warning, then the orange wash. "quick" ("Just a sec…"): no countdown, a small pill at the top —
/// for a glance of a second or two (raise a window, look, put it back).
var lockStyle = "full"

let lockCallback: CGEventTapCallBack = { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        // Re-enabling is always safe: before engaging, the callback below lets everything through.
        if let t = lockTap { CGEvent.tapEnable(tap: t, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    // EVERY event type is tapped (trackpad gesture phases, force touch, keys, media keys, …).
    let tag = event.getIntegerValueField(.eventSourceUserData)
    let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
    if !lockEngaged {
        // Countdown / settling: hands-off observer. Nothing is blocked or counted; only remember what a physical
        // scroll, fling or gesture is in the middle of, so engaging can wait for it or end it cleanly.
        if pid == 0, tag != eyeTag {
            let now = CACurrentMediaTime()
            if type == .scrollWheel {
                let ph = event.getIntegerValueField(.scrollWheelEventScrollPhase)
                let mo = event.getIntegerValueField(.scrollWheelEventMomentumPhase)
                if ph != 0 { physScrollOpen = ph == 1 || ph == 2 || ph == 128 }
                if mo != 0 { physMomentumOpen = mo == 1 || mo == 2 }
                physLastScroll = now
            } else if [18, 30, 31].contains(type.rawValue) {
                physLastGesture = now // rotate / magnify / swipe (not 29: resting fingers fire those too)
            }
        }
        return Unmanaged.passUnretained(event)
    }
    pidCounts[pid, default: 0] += 1
    let isMove = [5, 6, 7, 27].contains(type.rawValue) // moved, left/right/other dragged
    if tag == eyeTag || tag == legacyTag || (allowSynthetic && pid != 0) {
        passed += 1
        if isMove || pointerTypes.contains(type.rawValue) { heldCursor = event.location }
        return Unmanaged.passUnretained(event)
    }
    blocked += 1
    blockedTypes[type.rawValue, default: 0] += 1
    // A question is up: return/enter, Esc and the left/right arrows answer it (and never count towards Esc ×6).
    // The first 175ms are deaf, so a key already on its way down when the question appeared cannot answer it.
    if questionOpen, type == .keyDown {
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if questionKeys.contains(code) {
            if event.getIntegerValueField(.keyboardEventAutorepeat) == 0, CACurrentMediaTime() - questionT0 >= questionDeaf { questionKey?(code) }
            return nil
        }
    }
    if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53,
       event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
        let now = CACurrentMediaTime()
        escStreak = now - escLast < panicGap ? escStreak + 1 : 1
        escLast = now
        showEscStreak(escStreak)
        if escStreak >= panicCount { lockEnd?("escape") }
        // Streak expired: empty the dots again.
        DispatchQueue.main.asyncAfter(deadline: .now() + panicGap) {
            if CACurrentMediaTime() - escLast >= panicGap - 0.01 { escStreak = 0; showEscStreak(0) }
        }
    }
    if isMove, let want = heldCursor, let now = CGEvent(source: nil)?.location {
        maxDrift = max(maxDrift, hypot(now.x - want.x, now.y - want.y))
    }
    return nil
}
var lockEnd: ((String) -> Void)?

/// Why engaging right now would cut the user off mid-action, or nil when their hands are idle.
func handsBusy() -> String? {
    let held = physicalButtons()
    if !held.isEmpty { return held.contains(.left) ? "left button held (drag?)" : "button held" }
    let now = CACurrentMediaTime()
    if (physScrollOpen || physMomentumOpen) && now - physLastScroll < 0.3 { return physMomentumOpen ? "scroll momentum" : "scrolling" }
    if now - physLastGesture < 0.15 { return "gesture" }
    return nil
}

/// Engaging while the user was mid-drag / mid-scroll would strand that action: the seize swallows the release, so the
/// window server keeps the button down and the app stays in its drag loop (eating our events). End each one cleanly,
/// with tagged events the tap lets through.
func endInterruptedActions() {
    let src = CGEventSource(stateID: .hidSystemState)
    let at = CGEvent(source: nil)?.location ?? .zero
    func post(_ e: CGEvent?) { guard let e else { return }; e.setIntegerValueField(.eventSourceUserData, value: eyeTag); e.post(tap: .cghidEventTap) }
    for b in physicalButtons() {
        let (type, name): (CGEventType, String) = b == .left ? (.leftMouseUp, "left drag") : b == .right ? (.rightMouseUp, "right drag") : (.otherMouseUp, "other-button drag")
        post(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: at, mouseButton: b))
        interrupted.append("\(name) released at \(Int(at.x)),\(Int(at.y))")
    }
    let now = CACurrentMediaTime()
    if physScrollOpen && now - physLastScroll < 1 {
        let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: 0, wheel3: 0)
        e?.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1); e?.setIntegerValueField(.scrollWheelEventScrollPhase, value: 4)
        e?.location = at; post(e); interrupted.append("scroll ended")
    }
    if physMomentumOpen && now - physLastScroll < 1 {
        let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: 0, wheel3: 0)
        e?.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1); e?.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 3)
        e?.location = at; post(e); interrupted.append("scroll momentum ended")
    }
}

func cmdLock() {
    setvbuf(stdout, nil, _IOLBF, 0)
    // A ghost hand takes nothing from the user, so there is nothing to hold: the same words, and no lock.
    if Ghost.on {
        FileHandle.standardError.write("eye-capture: locked for nothing (ghost)\n".data(using: .utf8)!)
        while let l = readLine(), l != "release" {}
        print(json(["ended": "released", "style": "ghost"])); exit(0)
    }
    var seconds = min(opt("seconds").flatMap(Double.init) ?? 60, 600)
    lockStyle = ["quick", "question"].contains(opt("style") ?? "") ? opt("style")! : "full"
    // Question mode: the lock, its overlay and the question arrive together, with no countdown and no waiting.
    let question = String((opt("question") ?? "").prefix(questionMaxChars))
    let askSeconds = min(max(opt("ask-seconds").flatMap(Double.init) ?? 6, 1), 60)
    if lockStyle == "question" {
        if question.isEmpty { fail("--style question needs --question \"…\"") }
        seconds = askSeconds + 3
    }
    let countdown = lockStyle == "question" ? 0 : max(0, Int(opt("countdown") ?? (lockStyle == "quick" ? "0" : "3")) ?? 3)
    // How long to wait (after any countdown) for a drag / scroll / gesture in progress to finish before engaging anyway.
    let settleMax = (opt("settle-ms").flatMap(Double.init) ?? 1200) / 1000
    let message = opt("message") ?? "Just a sec…"
    allowSynthetic = (opt("allow") ?? "synthetic") != "tagged"
    let say = { (s: String) in FileHandle.standardError.write("eye-capture: \(s)\n".data(using: .utf8)!) }
    let mask: CGEventMask = ~CGEventMask(0)
    guard let tap = CGEvent.tapCreate(tap: .cghidEventTap, place: .headInsertEventTap, options: .defaultTap,
                                      eventsOfInterest: mask, callback: lockCallback, userInfo: nil) else {
        fail("preflight: cannot create event tap — grant Accessibility permission to the host app")
    }
    lockTap = tap
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    // Every check that could fail runs now, before the user sees a countdown.
    let problems = lockPreflight(tap)
    if !problems.isEmpty { fail("preflight: " + problems.joined(separator: "; ")) }
    say("preflight ok (\(pointerDevices().count) pointing devices)")
    var ended = false
    let end: (String) -> Void = { why in
        guard !ended else { return }
        ended = true
        CGEvent.tapEnable(tap: tap, enable: false)
        print(lockReport(why)) // input is free from here on
        fflush(stdout)
        if lockStyle == "quick", lockEngaged { hideQuickPill { exit(0) } } else { exit(0) }
    }
    lockEnd = end
    onTerminate { end("signal") }
    var timer: DispatchWorkItem?
    func arm(_ s: Double) {
        timer?.cancel()
        let t = DispatchWorkItem { end("timeout") }
        timer = t
        DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: t)
    }
    // stdin: "extend <seconds>" pushes the end out (one lock across several calls instead of a gap and a new one);
    // "release" ends it now.
    FileHandle.standardInput.readabilityHandler = { h in
        let data = h.availableData
        guard !data.isEmpty else { h.readabilityHandler = nil; return }
        for line in (String(data: data, encoding: .utf8) ?? "").split(separator: "\n") {
            let parts = line.split(separator: " ")
            DispatchQueue.main.async {
                if parts.first == "release" { end("released") }
                // "ask <preselect 0-2> <seconds> <question…>": a question over a lock that is already held.
                else if parts.first == "ask", parts.count > 3, let pre = Int(parts[1]), let s = Double(parts[2]) {
                    if !lockEngaged || questionOpen || ended { print(json(["answer": NSNull(), "how": "busy"])); fflush(stdout); return }
                    presentQuestion(String(parts[3...].joined(separator: " ").prefix(questionMaxChars)), preselect: pre, timeout: min(max(s, 1), 60)) {}
                }
                else if parts.first == "extend", parts.count > 1, let s = Double(parts[1]), !ended {
                    seconds = min(s, 600)
                    if lockEngaged { arm(seconds); updateLockMessage(until: Date().addingTimeInterval(seconds)) }
                    say("extended \(seconds)s")
                }
            }
        }
    }
    let engage = {
        heldCursor = CGEvent(source: nil)?.location
        let refused = seizePointers()
        if !refused.isEmpty { end("failed: could not seize " + refused.joined(separator: "; ")); return }
        lockEngaged = true
        endInterruptedActions()
        // The overlay is only ever shown together with the lock: orange on screen = no physical input gets through.
        if lockStyle == "quick" { showQuickPill(locked: true, message: message) }
        else if lockStyle == "question" {
            showLockOverlay(until: Date(), custom: "the-eye is asking · trackpad & keyboard locked until you answer")
            presentQuestion(question, preselect: opt("default") == "casa" ? 2 : opt("default") == "nope" ? 0 : 1, timeout: askSeconds) { end("answered") }
        } else { showLockOverlay(until: Date().addingTimeInterval(seconds)) }
        // The TS side waits for this line before it drives anything.
        say("physical pointer + keyboard locked for \(seconds)s (\(lockStyle), settle \(settleMs)ms\(interrupted.isEmpty ? "" : ", ended: " + interrupted.joined(separator: ", ")); Esc ×6 = emergency release)")
        arm(seconds)
    }
    // Hands still on the trackpad (a drag, a scroll, a fling, a pinch): give them up to settleMax to finish, so
    // the lock doesn't cut an action in half. A quick lock shows its pill greyed meanwhile ("let go…").
    let settle = {
        let t0 = CACurrentMediaTime()
        var shown = false
        func poll() {
            if ended { return }
            let busy = handsBusy()
            let waited = CACurrentMediaTime() - t0
            if busy == nil || waited >= settleMax {
                settleMs = Int(waited * 1000)
                engage()
                return
            }
            if lockStyle == "quick", !shown, waited > 0.08 { shown = true; showQuickPill(locked: false, message: "let go… (\(busy!))") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) { poll() }
        }
        poll()
    }
    if lockStyle == "question" { engage() }
    else if countdown > 0 { showLockCountdown(from: countdown, step: 0.5, then: settle) } else { settle() }
}

/// The full overlay's message layers, so `extend` can update the "locked until" time in place.
var lockMessageLayers: [(layer: CATextLayer, font: NSFont)] = []
func updateLockMessage(until: Date) {
    if lockStyle != "full" { return }
    let f = DateFormatter(); f.dateFormat = "HH:mm:ss"
    let message = "the-eye is testing — trackpad & keyboard locked until \(f.string(from: until)) · Esc ×\(panicCount) releases"
    for (l, font) in lockMessageLayers {
        l.string = NSAttributedString(string: message, attributes: [.font: font, .foregroundColor: NSColor.black])
    }
}

/// "Just a sec…": the quick lock's whole UI. A small dark pill under the menu bar of every screen — no wash, no
/// countdown — that springs in, glows orange while input is held, and springs away the moment it's released.
/// Greyed while waiting for the user's hands to finish a drag/scroll ("let go…"). Click-through, every Space,
/// excluded from screen capture like the full overlay.
var quickPills: [(window: NSWindow, pill: CALayer, dot: CALayer, label: CATextLayer, screen: NSScreen)] = []
let quickFont = NSFont.systemFont(ofSize: 14, weight: .semibold)
let quickOrange = NSColor(srgbRed: 1, green: 0.55, blue: 0.1, alpha: 1)

func spring(_ key: String, from: Any?, to: Any, damping: CGFloat = 16, stiffness: CGFloat = 420) -> CASpringAnimation {
    let a = CASpringAnimation(keyPath: key)
    a.fromValue = from; a.toValue = to
    a.mass = 1; a.stiffness = stiffness; a.damping = damping
    a.duration = a.settlingDuration
    return a
}

func showQuickPill(locked: Bool, message: String) {
    let app = NSApplication.shared
    if quickPills.isEmpty {
        app.setActivationPolicy(.accessory)
        app.finishLaunching()
        for screen in NSScreen.screens {
            let vf = screen.visibleFrame, fr = screen.frame
            // Room for the pill, its glow, and the Esc hint under it.
            let size = CGSize(width: 520, height: 96)
            let w = NSWindow(contentRect: NSRect(x: fr.midX - size.width / 2, y: vf.maxY - size.height - 4, width: size.width, height: size.height),
                             styleMask: [.borderless], backing: .buffered, defer: false)
            w.isOpaque = false; w.backgroundColor = .clear; w.hasShadow = false
            w.ignoresMouseEvents = true
            w.level = .screenSaver
            w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
            w.sharingType = .none
            w.animationBehavior = .none
            let v = NSView(frame: NSRect(origin: .zero, size: size)); v.wantsLayer = true
            let root = v.layer!
            let pill = CALayer()
            pill.cornerRadius = 19; pill.cornerCurve = .continuous
            pill.backgroundColor = NSColor(white: 0.08, alpha: 0.88).cgColor
            pill.borderWidth = 1.5
            pill.shadowColor = quickOrange.cgColor; pill.shadowRadius = 16; pill.shadowOffset = .zero
            let dot = CALayer(); dot.cornerRadius = 4.5; dot.bounds = CGRect(x: 0, y: 0, width: 9, height: 9)
            pill.addSublayer(dot)
            let label = CATextLayer(); label.contentsScale = screen.backingScaleFactor; label.alignmentMode = .left
            pill.addSublayer(label)
            root.addSublayer(pill)
            let hint = CATextLayer(); hint.contentsScale = screen.backingScaleFactor; hint.alignmentMode = .center
            hint.frame = CGRect(x: 0, y: 4, width: size.width, height: 20); hint.opacity = 0
            root.addSublayer(hint)
            escFeedback.append((pill, [], hint))
            w.contentView = v
            w.orderFrontRegardless()
            quickPills.append((w, pill, dot, label, screen))
            // Arrive: drop in from just above with a little overshoot.
            pill.add(spring("transform.scale", from: 0.6, to: 1, damping: 14), forKey: "in")
            pill.add(spring("opacity", from: 0, to: 1, damping: 30), forKey: "fade")
        }
    }
    let text = locked ? "\(message)  ·  Esc ×\(panicCount) releases" : message
    let tw = ceil((text as NSString).size(withAttributes: [.font: quickFont]).width)
    for q in quickPills {
        let size = q.window.frame.size
        let pw = tw + 48, ph: CGFloat = 38
        let target = CGRect(x: (size.width - pw) / 2, y: size.height - ph - 12, width: pw, height: ph)
        // Every change morphs (width, colours) on a spring instead of snapping.
        CATransaction.begin(); CATransaction.setDisableActions(true)
        let oldBounds = q.pill.bounds
        q.pill.bounds = CGRect(origin: .zero, size: target.size)
        q.pill.position = CGPoint(x: target.midX, y: target.midY)
        q.pill.shadowPath = CGPath(roundedRect: q.pill.bounds, cornerWidth: 19, cornerHeight: 19, transform: nil)
        if oldBounds.width > 0 { q.pill.add(spring("bounds", from: NSValue(rect: oldBounds), to: NSValue(rect: q.pill.bounds)), forKey: "morph") }
        let accent = locked ? quickOrange : NSColor(white: 0.6, alpha: 1)
        let oldBorder = q.pill.borderColor
        q.pill.borderColor = accent.withAlphaComponent(locked ? 0.95 : 0.5).cgColor
        q.pill.add(spring("borderColor", from: oldBorder, to: q.pill.borderColor!, damping: 30), forKey: "border")
        let oldGlow = q.pill.shadowOpacity
        q.pill.shadowOpacity = locked ? 0.55 : 0
        q.pill.add(spring("shadowOpacity", from: oldGlow, to: q.pill.shadowOpacity, damping: 30), forKey: "glow")
        q.dot.position = CGPoint(x: 20, y: ph / 2)
        q.dot.backgroundColor = accent.cgColor
        q.label.frame = CGRect(x: 34, y: (ph - 19) / 2, width: tw + 4, height: 19)
        q.label.string = NSAttributedString(string: text, attributes: [.font: quickFont, .foregroundColor: NSColor(white: 1, alpha: locked ? 0.96 : 0.7)])
        if locked {
            // The one ambient loop: the dot breathes while input is held.
            let b = CABasicAnimation(keyPath: "opacity")
            b.fromValue = 1; b.toValue = 0.55; b.duration = 0.9; b.autoreverses = true; b.repeatCount = .infinity
            b.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            q.dot.add(b, forKey: "breathe")
            q.pill.add(spring("transform.scale", from: 1.06, to: 1, damping: 12), forKey: "lockpop")
        }
        CATransaction.commit()
    }
}

/// Leave with the same spring the pill came in on (input is already free), then call `done`.
func hideQuickPill(_ done: @escaping () -> Void) {
    guard !quickPills.isEmpty else { done(); return }
    CATransaction.begin(); CATransaction.setDisableActions(true)
    for q in quickPills {
        q.pill.opacity = 0
        q.pill.add(spring("opacity", from: 1, to: 0, damping: 30), forKey: "out")
        q.pill.add(spring("transform.scale", from: 1, to: 0.7, damping: 26), forKey: "outscale")
        q.pill.transform = CATransform3DMakeScale(0.7, 0.7, 1)
    }
    CATransaction.commit()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { done() }
}

/// Warning before a lock: a big "3 · 2 · 1" in the centre of every screen, one number per `step` seconds, input
/// still free. Excluded from sharing like the lock overlay.
func showLockCountdown(from n: Int, step: Double, then done: @escaping () -> Void) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    var numbers: [CATextLayer] = []
    var windows: [NSWindow] = []
    let orange = NSColor(srgbRed: 1, green: 0.55, blue: 0.1, alpha: 0.95)
    for screen in NSScreen.screens {
        let fr = screen.frame
        let w = NSWindow(contentRect: fr, styleMask: [.borderless], backing: .buffered, defer: false)
        w.isOpaque = false; w.backgroundColor = .clear; w.hasShadow = false
        w.ignoresMouseEvents = true
        w.level = .screenSaver
        w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        w.sharingType = .none
        w.animationBehavior = .none
        let v = NSView(frame: NSRect(origin: .zero, size: fr.size))
        v.wantsLayer = true
        let root = v.layer!
        let frameLayer = CALayer(); frameLayer.frame = CGRect(origin: .zero, size: fr.size)
        frameLayer.borderColor = orange.withAlphaComponent(0.6).cgColor; frameLayer.borderWidth = 3
        root.addSublayer(frameLayer)
        let disc = CALayer()
        disc.frame = CGRect(x: fr.width / 2 - 90, y: fr.height / 2 - 90, width: 180, height: 180)
        disc.cornerRadius = 90; disc.backgroundColor = NSColor(white: 0, alpha: 0.55).cgColor
        disc.borderColor = orange.cgColor; disc.borderWidth = 4
        root.addSublayer(disc)
        let num = CATextLayer()
        num.contentsScale = screen.backingScaleFactor
        num.alignmentMode = .center
        num.frame = CGRect(x: 0, y: 32, width: 180, height: 120)
        disc.addSublayer(num)
        numbers.append(num)
        let caption = "the-eye takes over trackpad & keyboard"
        let font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        let cw = (caption as NSString).size(withAttributes: [.font: font]).width + 32
        let cap = CATextLayer()
        cap.string = NSAttributedString(string: caption, attributes: [.font: font, .foregroundColor: orange])
        cap.contentsScale = screen.backingScaleFactor
        cap.alignmentMode = .center
        cap.frame = CGRect(x: (fr.width - cw) / 2, y: fr.height / 2 - 130, width: cw, height: 22)
        root.addSublayer(cap)
        w.contentView = v
        w.orderFrontRegardless()
        windows.append(w)
    }
    let numberFont = NSFont.monospacedDigitSystemFont(ofSize: 96, weight: .heavy)
    func show(_ k: Int) {
        for l in numbers {
            l.string = NSAttributedString(string: "\(k)", attributes: [.font: numberFont, .foregroundColor: orange])
            let pop = CABasicAnimation(keyPath: "transform.scale")
            pop.fromValue = 1.35; pop.toValue = 1; pop.duration = min(0.25, step / 2)
            pop.timingFunction = CAMediaTimingFunction(name: .easeOut)
            l.add(pop, forKey: "pop")
        }
    }
    for i in 0..<n {
        DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * step) {
            CATransaction.begin(); CATransaction.setDisableActions(true); show(n - i); CATransaction.commit()
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + Double(n) * step) {
        windows.forEach { $0.orderOut(nil) }
        done()
    }
}

/// Tells the user a test owns their input: a translucent orange wash over every screen, a breathing edge glow, a
/// sweeping sheen, a frame, and a bottom-centre pill with a pulsing dot. Click-through, every Space, every display,
/// and excluded from sharing, so screen captures never see it (it never adds pixels to a measurement).
var lockOverlayWindows: [NSWindow] = []
let escDotPitch: CGFloat = 14
/// Per screen: the pill, its Esc-progress dots, and the "keep pressing" hint above it.
var escFeedback: [(pill: CALayer, dots: [CALayer], hint: CATextLayer)] = []

/// Shows how far the user is into the Esc emergency release (0 = idle).
func showEscStreak(_ n: Int) {
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.12)
    let hintFont = NSFont.systemFont(ofSize: 14, weight: .bold)
    let left = panicCount - n
    let hintText = left <= 1 ? "Esc once more to release" : "Esc \(n)/\(panicCount) · \(left) more to release"
    for f in escFeedback {
        for (i, d) in f.dots.enumerated() {
            d.backgroundColor = i < n ? NSColor.black.cgColor : NSColor.clear.cgColor
        }
        f.hint.string = NSAttributedString(string: hintText, attributes: [
            .font: hintFont, .foregroundColor: NSColor(srgbRed: 1, green: 0.6, blue: 0.15, alpha: 1),
            .strokeColor: NSColor.black, .strokeWidth: -3,
        ])
        f.hint.opacity = n > 0 ? 1 : 0
        if n > 0 {
            let pop = CABasicAnimation(keyPath: "transform.scale")
            pop.fromValue = 1.08; pop.toValue = 1; pop.duration = 0.18
            pop.timingFunction = CAMediaTimingFunction(name: .easeOut)
            f.pill.add(pop, forKey: "esc")
            if n - 1 < f.dots.count {
                let dp = CABasicAnimation(keyPath: "transform.scale")
                dp.fromValue = 1.8; dp.toValue = 1; dp.duration = 0.2
                f.dots[n - 1].add(dp, forKey: "esc")
            }
        }
    }
    CATransaction.commit()
}

func showLockOverlay(until: Date, custom: String? = nil) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let f = DateFormatter(); f.dateFormat = "HH:mm:ss"
    let message = custom ?? "the-eye is testing — trackpad & keyboard locked until \(f.string(from: until)) · Esc ×\(panicCount) releases"
    // A question's lock ends on the first Esc (= Nope), so it shows no Esc ×6 dots.
    let escDots = custom == nil ? panicCount : 0
    let orange = NSColor(srgbRed: 1, green: 0.55, blue: 0.1, alpha: 0.95).cgColor
    for screen in NSScreen.screens {
        let fr = screen.frame
        let w = NSWindow(contentRect: fr, styleMask: [.borderless], backing: .buffered, defer: false)
        w.isOpaque = false; w.backgroundColor = .clear; w.hasShadow = false
        w.ignoresMouseEvents = true
        w.level = .screenSaver
        w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        w.sharingType = .none
        w.animationBehavior = .none
        let v = NSView(frame: NSRect(origin: .zero, size: fr.size))
        v.wantsLayer = true
        let root = v.layer!
        let bounds = CGRect(origin: .zero, size: fr.size)
        let tint = { (a: CGFloat) in NSColor(srgbRed: 1, green: 0.5, blue: 0.08, alpha: a).cgColor }
        // Every effect below is a Core Animation layer animation: it runs in the render server, so this process
        // spends no CPU per frame, and the window is excluded from screen captures (sharingType .none).
        let wash = CALayer(); wash.frame = bounds; wash.backgroundColor = tint(0.12); root.addSublayer(wash)
        // Edge glow that breathes.
        let glow = CAGradientLayer(); glow.frame = bounds; glow.type = .radial
        glow.startPoint = CGPoint(x: 0.5, y: 0.5); glow.endPoint = CGPoint(x: 1.05, y: 1.05)
        glow.colors = [tint(0), tint(0.05), tint(0.42)]; glow.locations = [0, 0.55, 1]
        root.addSublayer(glow)
        let breathe = CABasicAnimation(keyPath: "opacity")
        breathe.fromValue = 0.45; breathe.toValue = 1; breathe.duration = 1.6
        breathe.autoreverses = true; breathe.repeatCount = .infinity
        breathe.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        glow.add(breathe, forKey: "breathe")
        // A soft diagonal sheen that sweeps across every few seconds.
        let band = max(fr.width, fr.height) * 0.45
        let sheen = CAGradientLayer()
        sheen.bounds = CGRect(x: 0, y: 0, width: band, height: hypot(fr.width, fr.height) * 1.2)
        sheen.startPoint = CGPoint(x: 0, y: 0.5); sheen.endPoint = CGPoint(x: 1, y: 0.5)
        sheen.colors = [NSColor(white: 1, alpha: 0).cgColor, NSColor(srgbRed: 1, green: 0.85, blue: 0.6, alpha: 0.10).cgColor,
                        NSColor(white: 1, alpha: 0).cgColor]
        sheen.position = CGPoint(x: -band, y: fr.height / 2)
        sheen.transform = CATransform3DMakeRotation(-.pi / 9, 0, 0, 1)
        root.addSublayer(sheen)
        let sweep = CABasicAnimation(keyPath: "position.x")
        sweep.fromValue = -band; sweep.toValue = fr.width + band; sweep.duration = 2.4
        sweep.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        let sweepGroup = CAAnimationGroup(); sweepGroup.animations = [sweep]; sweepGroup.duration = 4.2
        sweepGroup.repeatCount = .infinity
        sheen.add(sweepGroup, forKey: "sweep")
        // Frame on all four edges.
        let frameLayer = CALayer(); frameLayer.frame = bounds
        frameLayer.borderColor = orange; frameLayer.borderWidth = 4
        root.addSublayer(frameLayer)
        // Bottom pill with a pulsing dot.
        let font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        let textW = (message as NSString).size(withAttributes: [.font: font]).width
        let pill = CALayer()
        let escW = escDots > 0 ? CGFloat(escDots) * escDotPitch + 4 : 0
        pill.frame = CGRect(x: (fr.width - textW - 56 - escW) / 2, y: 22, width: textW + 56 + escW, height: 32)
        pill.backgroundColor = orange; pill.cornerRadius = 16
        pill.shadowColor = tint(1); pill.shadowOpacity = 0.8; pill.shadowRadius = 14; pill.shadowOffset = .zero
        pill.shadowPath = CGPath(roundedRect: pill.bounds, cornerWidth: 16, cornerHeight: 16, transform: nil)
        let dot = CALayer()
        dot.frame = CGRect(x: 14, y: 11, width: 10, height: 10); dot.cornerRadius = 5
        dot.backgroundColor = NSColor.black.cgColor
        let pulse = CABasicAnimation(keyPath: "transform.scale")
        pulse.fromValue = 0.6; pulse.toValue = 1.15; pulse.duration = 0.8
        pulse.autoreverses = true; pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        dot.add(pulse, forKey: "pulse")
        pill.addSublayer(dot)
        let text = CATextLayer()
        lockMessageLayers.append((text, font))
        text.string = NSAttributedString(string: message, attributes: [.font: font, .foregroundColor: NSColor.black])
        text.contentsScale = screen.backingScaleFactor
        text.alignmentMode = .center
        text.frame = CGRect(x: 30, y: 8, width: textW + 14, height: 18)
        pill.addSublayer(text)
        // Emergency-release progress: one ring per Esc press needed, filled as the streak grows.
        var dots: [CALayer] = []
        for i in 0..<escDots {
            let d = CALayer()
            d.frame = CGRect(x: textW + 50 + CGFloat(i) * escDotPitch, y: 11.5, width: 9, height: 9)
            d.cornerRadius = 4.5; d.borderWidth = 1.5; d.borderColor = NSColor.black.cgColor
            pill.addSublayer(d)
            dots.append(d)
        }
        let hint = CATextLayer()
        hint.contentsScale = screen.backingScaleFactor
        hint.alignmentMode = .center
        hint.frame = CGRect(x: 0, y: pill.frame.maxY + 10, width: fr.width, height: 22)
        hint.opacity = 0
        root.addSublayer(hint)
        root.addSublayer(pill)
        escFeedback.append((pill, dots, hint))
        w.contentView = v
        w.orderFrontRegardless()
        lockOverlayWindows.append(w)
    }
}

// MARK: - lock: question mode

/// A question put to the user over a held lock: big type, three big buttons side by side. Left / right move the
/// highlight, return / enter take it, Esc is "Nope". Left alone it goes away after `timeout` with no answer.
/// The answer is one JSON line on stdout: {"answer":"nope|yep|casa|none","how":"key|escape|timeout","waited_ms":…}.
let questionMaxChars = 140
let questionDeaf = 0.175
let questionKeys: Set<Int64> = [36, 76, 53, 123, 124] // return, enter, esc, left, right
var questionOpen = false
var questionT0 = 0.0
var questionKey: ((Int64) -> Void)?

func presentQuestion(_ text: String, preselect: Int, timeout: Double, then done: @escaping () -> Void) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let ids = ["nope", "yep", "casa"]
    let names = ["Nope", "Yep", "Mi casa su casa"]
    let subs = ["I'm using it, leave it", "go ahead, this once", "yes, for the rest of this session"]
    var choice = min(2, max(0, preselect))
    var windows: [NSWindow] = []
    var cards: [CALayer] = []
    var buttons: [[(box: CALayer, label: CATextLayer, sub: CATextLayer)]] = []
    let qFont = NSFont.systemFont(ofSize: 38, weight: .bold)
    let bFont = NSFont.systemFont(ofSize: 25, weight: .bold)
    let sFont = NSFont.systemFont(ofSize: 13, weight: .medium)
    let hFont = NSFont.systemFont(ofSize: 13, weight: .medium)
    let para = NSMutableParagraphStyle(); para.alignment = .center; para.lineBreakMode = .byWordWrapping

    func paint(pop: Bool) {
        CATransaction.begin(); CATransaction.setAnimationDuration(0.12)
        for row in buttons {
            for (i, b) in row.enumerated() {
                let on = i == choice
                b.box.backgroundColor = (on ? quickOrange : NSColor(white: 1, alpha: 0.08)).cgColor
                b.box.borderColor = (on ? quickOrange : NSColor(white: 1, alpha: 0.22)).cgColor
                b.box.shadowOpacity = on ? 0.7 : 0
                b.label.string = NSAttributedString(string: names[i], attributes: [.font: bFont, .foregroundColor: on ? NSColor.black : NSColor.white])
                b.sub.string = NSAttributedString(string: subs[i], attributes: [.font: sFont, .foregroundColor: on ? NSColor(white: 0, alpha: 0.72) : NSColor(white: 1, alpha: 0.55)])
                if on, pop { b.box.add(spring("transform.scale", from: 0.94, to: 1, damping: 13), forKey: "pick") }
            }
        }
        CATransaction.commit()
    }

    for screen in NSScreen.screens {
        let fr = screen.frame
        let pad: CGFloat = 48, gap: CGFloat = 18, bh: CGFloat = 104
        let cw = min(1040, fr.width - 96), inner = cw - pad * 2
        let qText = NSAttributedString(string: text, attributes: [.font: qFont, .foregroundColor: NSColor.white, .paragraphStyle: para])
        let qh = min(ceil(qText.boundingRect(with: CGSize(width: inner, height: 600), options: [.usesLineFragmentOrigin, .usesFontLeading]).height) + 4, 240)
        let hintY: CGFloat = 30, buttonsY = hintY + 18 + 24, questionY = buttonsY + bh + 40
        let ch = questionY + qh + pad
        let w = NSWindow(contentRect: fr, styleMask: [.borderless], backing: .buffered, defer: false)
        w.isOpaque = false; w.backgroundColor = .clear; w.hasShadow = false
        w.ignoresMouseEvents = true
        w.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 1)
        w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        w.sharingType = .none
        w.animationBehavior = .none
        let v = NSView(frame: NSRect(origin: .zero, size: fr.size)); v.wantsLayer = true
        let root = v.layer!
        let dim = CALayer(); dim.frame = CGRect(origin: .zero, size: fr.size); dim.backgroundColor = NSColor(white: 0, alpha: 0.35).cgColor
        root.addSublayer(dim)
        let card = CALayer()
        card.frame = CGRect(x: (fr.width - cw) / 2, y: (fr.height - ch) / 2, width: cw, height: ch)
        card.cornerRadius = 34; card.cornerCurve = .continuous
        card.backgroundColor = NSColor(white: 0.07, alpha: 0.96).cgColor
        card.borderColor = quickOrange.cgColor; card.borderWidth = 2
        card.shadowColor = quickOrange.cgColor; card.shadowOpacity = 0.5; card.shadowRadius = 40; card.shadowOffset = .zero
        card.shadowPath = CGPath(roundedRect: card.bounds, cornerWidth: 34, cornerHeight: 34, transform: nil)
        root.addSublayer(card)
        let q = CATextLayer(); q.contentsScale = screen.backingScaleFactor; q.isWrapped = true; q.alignmentMode = .center
        q.frame = CGRect(x: pad, y: questionY, width: inner, height: qh); q.string = qText
        card.addSublayer(q)
        let bw = (inner - gap * 2) / 3
        var row: [(box: CALayer, label: CATextLayer, sub: CATextLayer)] = []
        for i in 0..<3 {
            let box = CALayer()
            box.frame = CGRect(x: pad + CGFloat(i) * (bw + gap), y: buttonsY, width: bw, height: bh)
            box.cornerRadius = 26; box.cornerCurve = .continuous; box.borderWidth = 1.5
            box.shadowColor = quickOrange.cgColor; box.shadowRadius = 22; box.shadowOffset = .zero
            box.shadowPath = CGPath(roundedRect: box.bounds, cornerWidth: 26, cornerHeight: 26, transform: nil)
            let label = CATextLayer(); label.contentsScale = screen.backingScaleFactor; label.alignmentMode = .center
            label.frame = CGRect(x: 0, y: 46, width: bw, height: 34)
            let sub = CATextLayer(); sub.contentsScale = screen.backingScaleFactor; sub.alignmentMode = .center
            sub.frame = CGRect(x: 6, y: 22, width: bw - 12, height: 18); sub.truncationMode = .end
            box.addSublayer(label); box.addSublayer(sub)
            card.addSublayer(box)
            row.append((box, label, sub))
        }
        buttons.append(row)
        let hint = CATextLayer(); hint.contentsScale = screen.backingScaleFactor; hint.alignmentMode = .center
        hint.frame = CGRect(x: pad, y: hintY, width: inner, height: 18)
        hint.string = NSAttributedString(string: "←  →  choose   ·   return  takes it   ·   esc  Nope   ·   left alone for \(Int(timeout.rounded()))s, nothing is done",
                                         attributes: [.font: hFont, .foregroundColor: NSColor(white: 1, alpha: 0.5)])
        card.addSublayer(hint)
        // The time left, as a line along the card's bottom edge that runs out.
        let clip = CALayer(); clip.frame = card.bounds; clip.cornerRadius = 34; clip.cornerCurve = .continuous; clip.masksToBounds = true
        let bar = CALayer(); bar.anchorPoint = CGPoint(x: 0, y: 0)
        bar.frame = CGRect(x: 0, y: 0, width: cw, height: 6); bar.backgroundColor = quickOrange.cgColor
        let run = CABasicAnimation(keyPath: "bounds.size.width")
        run.fromValue = cw; run.toValue = 0; run.duration = timeout; run.isRemovedOnCompletion = false; run.fillMode = .forwards
        bar.add(run, forKey: "run")
        clip.addSublayer(bar); card.addSublayer(clip)
        w.contentView = v
        w.orderFrontRegardless()
        windows.append(w); cards.append(card)
        card.add(spring("transform.scale", from: 0.9, to: 1, damping: 18), forKey: "in")
        card.add(spring("opacity", from: 0, to: 1, damping: 30), forKey: "fade")
        dim.add(spring("opacity", from: 0, to: 1, damping: 30), forKey: "fade")
    }
    paint(pop: false)

    let t0 = CACurrentMediaTime()
    var timer: DispatchWorkItem?
    func finish(_ how: String) {
        guard questionOpen else { return }
        questionOpen = false; questionKey = nil; timer?.cancel()
        if how == "escape" { choice = 0 }
        // Left alone is no answer, whatever was highlighted: nobody may be there to mind.
        let silent = how == "timeout"
        // The answer goes out at once: the caller is not kept waiting for the card to leave.
        print(json(["answer": silent ? "none" : ids[choice], "how": how, "waited_ms": Int((CACurrentMediaTime() - t0) * 1000)]))
        fflush(stdout)
        if !silent { paint(pop: true) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            windows.forEach { $0.orderOut(nil) }
            done()
        }
    }
    questionKey = { code in
        switch code {
        case 123: if choice > 0 { choice -= 1; paint(pop: true) }
        case 124: if choice < 2 { choice += 1; paint(pop: true) }
        case 53: finish("escape")
        default: finish("key")
        }
    }
    questionT0 = t0
    questionOpen = true
    let t = DispatchWorkItem { finish("timeout") }
    timer = t
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout, execute: t)
}

// MARK: - windows: raise one to the front, put everything back afterwards

/// Private but stable since 10.x (yabai, Rectangle and AltTab rely on it): the CGWindowID behind an AX window.
@_silgen_name("_AXUIElementGetWindow") func _AXUIElementGetWindow(_ el: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

enum Win {
    struct Info { let number: Int; let pid: pid_t; let owner: String; let title: String; let bounds: CGRect }
    /// Normal (layer 0) on-screen windows, front to back.
    static func windows() -> [Info] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return list.compactMap { w in
            guard (w[kCGWindowLayer as String] as? Int) == 0,
                  let n = w[kCGWindowNumber as String] as? Int,
                  let p = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return nil }
            return Info(number: n, pid: p, owner: w[kCGWindowOwnerName as String] as? String ?? "", title: w[kCGWindowName as String] as? String ?? "",
                        bounds: CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0))
        }
    }
    static func axWindows(_ pid: pid_t) -> [AXUIElement] {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        return AXI.raw(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    }
    static func id(_ w: AXUIElement) -> Int? { var n: CGWindowID = 0; return _AXUIElementGetWindow(w, &n) == .success ? Int(n) : nil }
    static func ax(_ pid: pid_t, _ num: Int) -> AXUIElement? { axWindows(pid).first { id($0) == num } }
    static func frontPid() -> pid_t {
        guard let v = AXI.raw(AXI.system, kAXFocusedApplicationAttribute), AXI.isElement(v) else { return 0 }
        return AXI.pid(v as! AXUIElement)
    }
    /// AXRaise alone stops just under the active app's key window: making the app frontmost too puts it on top.
    static func raise(_ pid: pid_t, _ w: AXUIElement) {
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }
    static func frameOf(_ w: AXUIElement) -> CGRect? { AXI.frame(AXI.many(w, [kAXPositionAttribute, kAXSizeAttribute])) }

    /// Bring one window of `pid` to the very front (default: its main window, else the largest; `title` substring
    /// or window `number` picks another). Waits until the window server shows it on top. Returns everything
    /// `restore` needs to put the screen back as it was: the z-order before, the app that was frontmost, whether
    /// the window was minimized, and its frame.
    static func raiseOp(_ c: [String: Any]) -> [String: Any] {
        guard AXIsProcessTrusted() else { return ["ok": false, "error": "Accessibility permission missing for the host app"] }
        guard let pid = (c["pid"] as? NSNumber)?.int32Value else { return ["ok": false, "error": "raise needs pid"] }
        let before = windows()
        let frontApp = frontPid()
        let all = axWindows(pid)
        let wantTitle = (c["title"] as? String)?.lowercased()
        let wantNum = (c["number"] as? NSNumber)?.intValue
        let area = { (w: AXUIElement) -> CGFloat in let f = frameOf(w) ?? .zero; return f.width * f.height }
        var candidates = all.filter { AXI.text(AXI.raw($0, kAXRoleAttribute)) == "AXWindow" }
        if candidates.isEmpty { candidates = all }
        var win: AXUIElement?
        if let n = wantNum { win = candidates.first { id($0) == n } }
        else if let t = wantTitle { win = candidates.first { (AXI.text(AXI.raw($0, kAXTitleAttribute)) ?? "").lowercased().contains(t) } }
        else {
            win = candidates.first { AXI.bool(AXI.raw($0, kAXMainAttribute)) == true && AXI.bool(AXI.raw($0, kAXMinimizedAttribute)) != true }
                ?? candidates.filter { AXI.bool(AXI.raw($0, kAXMinimizedAttribute)) != true }.max { area($0) < area($1) }
                ?? candidates.first
        }
        guard let w = win, let num = id(w) else {
            let titles = candidates.compactMap { AXI.text(AXI.raw($0, kAXTitleAttribute)) }.map { "\"\($0)\"" }.joined(separator: ", ")
            return ["ok": false, "error": candidates.isEmpty ? "pid \(pid) has no windows" : "no window of pid \(pid) matches (windows: \(titles))"]
        }
        let minimized = AXI.bool(AXI.raw(w, kAXMinimizedAttribute)) == true
        // locate: where that window is, without touching anything (the rect to record or look at).
        if (c["locate"] as? Bool) == true {
            let f = frameOf(w) ?? before.first { $0.number == num }?.bounds ?? .zero
            var ids = [CGDirectDisplayID](repeating: 0, count: 8), n: UInt32 = 0
            CGGetDisplaysWithPoint(CGPoint(x: f.midX, y: f.midY), 8, &ids, &n)
            let disp = n > 0 ? ids[0] : CGMainDisplayID(), b = CGDisplayBounds(disp)
            // Is there anything of it to look at? On screen at ANY layer (an overlay or a notch window is not at layer 0);
            // a window on another Space or of a hidden app is not, and neither is anything on a sleeping or locked display.
            let shown = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
                .contains { ($0[kCGWindowNumber as String] as? Int) == num }
            let locked = ((CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool) == true
            return ["ok": true, "op": "raise", "pid": Int(pid), "number": num, "title": AXI.text(AXI.raw(w, kAXTitleAttribute)) ?? "",
                    "frame": [f.minX, f.minY, f.width, f.height], "minimized": minimized,
                    "on_top": !minimized && before.first?.number == num, "on_screen": shown,
                    "display_asleep": CGDisplayIsAsleep(disp) != 0, "screen_locked": locked,
                    "display": Int(disp), "display_bounds": [b.minX, b.minY, b.width, b.height]]
        }
        // An overlay already on screen (not among the ordinary windows) sits above them by itself: it needs no
        // raise, and its app is not made frontmost, so the app the user was in keeps its windows as they are.
        let overlay = !minimized && !before.contains { $0.number == num }
            && (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []).contains { ($0[kCGWindowNumber as String] as? Int) == num }
        let wasFront = overlay || Ghost.on || (!minimized && frontApp == pid && before.first?.number == num)
        let t0 = CACurrentMediaTime()
        if !wasFront {
            if minimized { AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
            raise(pid, w)
        }
        // Raised = first in the window server's front-to-back list. Usually ~50ms; un-minimizing animates longer.
        var onTop = wasFront
        while !onTop && CACurrentMediaTime() - t0 < (minimized ? 1.5 : 0.8) {
            usleep(10000)
            onTop = windows().first?.number == num
            if !onTop, CACurrentMediaTime() - t0 > 0.3 { raise(pid, w) } // focus stolen back once: insist
        }
        let f = frameOf(w) ?? before.first { $0.number == num }?.bounds ?? .zero
        var o: [String: Any] = [
            "ok": true, "op": "raise", "pid": Int(pid), "number": num, "title": AXI.text(AXI.raw(w, kAXTitleAttribute)) ?? "",
            "frame": [f.minX, f.minY, f.width, f.height], "was_minimized": minimized, "already_front": wasFront,
            "front_pid": Int(frontApp), "before": before.map(\.number), "on_top": onTop,
            "raise_ms": Int((CACurrentMediaTime() - t0) * 1000),
        ]
        // The display the window is mostly on, and its origin: snapshot/record rects are display-local.
        var ids = [CGDirectDisplayID](repeating: 0, count: 8), n: UInt32 = 0
        CGGetDisplaysWithPoint(CGPoint(x: f.midX, y: f.midY), 8, &ids, &n)
        let disp = n > 0 ? ids[0] : CGMainDisplayID(), origin = CGDisplayBounds(disp).origin
        o["display"] = Int(disp); o["display_origin"] = [origin.x, origin.y]
        if !onTop { o["warning"] = "the window is not the topmost one after \(o["raise_ms"]!)ms (another app keeps taking focus, or it lives on another Space)" }
        return o
    }

    /// Undo `raiseOp`: frame back, re-minimize, focus back to the app that had it, and re-raise the windows that
    /// were above ours from the back forward, so the z-order ends where it started.
    static func restoreOp(_ c: [String: Any]) -> [String: Any] {
        guard let pid = (c["pid"] as? NSNumber)?.int32Value, let num = (c["number"] as? NSNumber)?.intValue,
              let before = (c["before"] as? [NSNumber])?.map(\.intValue) else { return ["ok": false, "error": "restore needs the raise result"] }
        if (c["already_front"] as? Bool) == true { return ["ok": true, "op": "restore", "restored": "nothing to do (it was already in front)"] }
        var did: [String] = []
        let target = ax(pid, num)
        // Something in the check moved or resized the window: put it back where it was.
        if let w = target, let f = (c["frame"] as? [NSNumber])?.map({ CGFloat($0.doubleValue) }), f.count == 4,
           let cur = frameOf(w), abs(cur.minX - f[0]) + abs(cur.minY - f[1]) + abs(cur.width - f[2]) + abs(cur.height - f[3]) > 1 {
            var pos = CGPoint(x: f[0], y: f[1]), size = CGSize(width: f[2], height: f[3])
            if let v = AXValueCreate(.cgSize, &size) { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, v) }
            if let v = AXValueCreate(.cgPoint, &pos) { AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, v) }
            did.append("frame")
        }
        if (c["was_minimized"] as? Bool) == true, let w = target {
            AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
            did.append("re-minimized")
        }
        let now0 = windows()
        let pidOf = Dictionary(now0.map { ($0.number, $0.pid) }, uniquingKeysWith: { a, _ in a })
        if let fp = (c["front_pid"] as? NSNumber)?.int32Value, fp != 0, fp != pid {
            AXUIElementSetAttributeValue(AXUIElementCreateApplication(fp), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            // Activation is asynchronous. AXRaise puts an inactive app's window just under the ACTIVE app's windows,
            // so raising before the switch lands would slot the windows under our (still active) app instead.
            let tf = CACurrentMediaTime()
            while frontPid() != fp && CACurrentMediaTime() - tf < 0.3 { usleep(5000) }
            did.append("focus → pid \(fp)")
        }
        // Windows that were above ours, raised back to front (the frontmost last). Skips any that closed since.
        // An overlay (a notch window, a panel above the ordinary windows) is not in that list at all: nothing was
        // above it, so nothing is re-raised (re-raising every window on screen shuffled them all).
        let above = before.contains(num) ? Array(before.prefix { $0 != num }) : []
        var cache: [pid_t: [AXUIElement]] = [:]
        func reraise() {
            for n in above.reversed() {
                guard let p = pidOf[n] else { continue }
                let wins = cache[p] ?? axWindows(p); cache[p] = wins
                if let aw = wins.first(where: { id($0) == n }) { AXUIElementPerformAction(aw, kAXRaiseAction as CFString) }
            }
        }
        reraise()
        if !above.isEmpty { did.append("re-raised \(above.count) window\(above.count == 1 ? "" : "s") above it") }
        // Verify: the windows that still exist are back in their old relative order. One more pass if not.
        var ok = false, retried = false
        let t0 = CACurrentMediaTime()
        repeat {
            let now = windows().map(\.number)
            let a = now.filter { before.contains($0) }, b = before.filter { now.contains($0) }
            ok = (c["was_minimized"] as? Bool) == true ? a == b.filter { $0 != num } : a == b
            if !ok {
                if !retried, CACurrentMediaTime() - t0 > 0.15 { retried = true; reraise(); did.append("second pass") }
                usleep(15000)
            }
        } while !ok && CACurrentMediaTime() - t0 < 0.6
        return ["ok": true, "op": "restore", "restored": did.joined(separator: ", "), "order_restored": ok]
    }
}


// MARK: - the ghost hand (tests)

/// `input --ghost <pipe>`: the hand flies, looks and waits as ever, but what it does goes as JSON lines into a pipe the
/// app under test reads (test/fixtures/popup.swift), not to the system. The user's pointer never moves and nothing has
/// to be locked, so a test can run while they work. Hit tests ask the app itself, whatever lies over its window.
enum Ghost {
    static let path = opt("ghost")
    static var on: Bool { path != nil }
    private static let l = NSLock()
    private static var at = CGPoint(x: 5, y: 5), who: pid_t = 0
    private static let pipe = path.flatMap { FileHandle(forWritingAtPath: $0) }
    static var pos: CGPoint { l.lock(); defer { l.unlock() }; return at }
    static var pid: pid_t { get { l.lock(); defer { l.unlock() }; return who } set { l.lock(); who = newValue; l.unlock() } }
    static func take(_ e: CGEvent) {
        let q = e.location
        l.lock(); defer { l.unlock() }
        if e.type != .scrollWheel { at = q }
        let o: [String: Any] = ["type": Int(e.type.rawValue), "x": q.x, "y": q.y, "clicks": Int(e.getIntegerValueField(.mouseEventClickState)),
                                "dy": Int(e.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)), "dx": Int(e.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)),
                                "phase": Int(e.getIntegerValueField(.scrollWheelEventScrollPhase)), "momentum": Int(e.getIntegerValueField(.scrollWheelEventMomentumPhase))]
        pipe?.write((json(o) + "\n").data(using: .utf8)!)
    }
}

// MARK: - the hand: one unbroken motion, steered while it flies, feeling what it passes over
//
// Exact steps are points with a stop and a thought between each. A hand does not work like that: it flies a whole
// stroke (a "wing"), aims at THINGS rather than coordinates, keeps its momentum from one target to the next, and
// knows what is under it the whole way. Two threads keep that alive between commands: one integrates position and
// velocity 120 times a second (velocity eases toward what was asked, so a change of direction is an arc, not a
// corner), the other hit-tests accessibility under the pointer about every point travelled and keeps the trail.
// The hand reads the recording's live file itself: when the eye is shut it brakes, by itself, wherever it is.

final class Buttons {
    private let l = NSLock()
    private var s = Set<String>()
    func contains(_ b: String) -> Bool { l.lock(); defer { l.unlock() }; return s.contains(b) }
    func insert(_ b: String) { l.lock(); s.insert(b); l.unlock() }
    func remove(_ b: String) { l.lock(); s.remove(b); l.unlock() }
    var all: [String] { l.lock(); defer { l.unlock() }; return Array(s) }
}

extension AXI {
    /// Is what the finger would touch (`hit`) the thing it reached for? The thing itself, something inside it, or a
    /// container that takes the touches for it — never something as loose as the window.
    static func related(_ hit: AXUIElement, _ thing: AXUIElement) -> Bool {
        if CFEqual(hit, thing) { return true }
        guard pid(hit) == pid(thing) else { return false }
        var cur = hit
        for _ in 0..<12 {
            guard let p = raw(cur, kAXParentAttribute), isElement(p) else { break }
            cur = p as! AXUIElement
            if CFEqual(cur, thing) { return true }
        }
        cur = thing
        for _ in 0..<4 {
            guard let p = raw(cur, kAXParentAttribute), isElement(p) else { break }
            cur = p as! AXUIElement
            if CFEqual(cur, hit) { let r = text(raw(hit, kAXRoleAttribute)); return r != "AXWindow" && r != "AXApplication" }
        }
        return false
    }
    /// Everything with a name in the app's windows inside `bounds`: what is there to reach for.
    static func sight(pid: pid_t, bounds: CGRect, maxNodes: Int = 2000) -> [(el: AXUIElement, node: [String: Any])] {
        var out: [(el: AXUIElement, node: [String: Any])] = []
        var visited = 0
        func go(_ el: AXUIElement, _ depth: Int) {
            guard visited < maxNodes, depth < 60 else { return }
            visited += 1
            let vals = many(el, nodeAttrs + [kAXChildrenAttribute])
            let f = frame(vals)
            if let f, f.width > 0, f.height > 0, !f.intersects(bounds) { return }
            let n = node(vals, maxText: 80)
            if depth > 0, let f, f.width > 0, f.height > 0, label(n) != nil { out.append((el, n)) }
            for k in (vals[kAXChildrenAttribute] as? [AnyObject] ?? []) where isElement(k) { go(k as! AXUIElement, depth + 1) }
        }
        for w in observedWindows(bounds, process: String(pid), limit: 6) { go(w.root, 0) }
        for m in openMenus(pid) { go(m, 0) }
        return out
    }
    /// Menus that are open right now and hang from the app itself (a contextual menu), not from a window.
    static func openMenus(_ pid: pid_t) -> [AXUIElement] {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        return (raw(app, kAXChildrenAttribute) as? [AXUIElement] ?? []).filter { text(raw($0, kAXRoleAttribute)) == "AXMenu" }
    }
    /// The app as a person would list it: every window, sheet, popover and menu, and each named thing in them that is
    /// inside what holds it. Compact rows (r role, l label, i identifier, v value, f frame, d disabled, s selected,
    /// o focused, w which window), so that one look can be compared with the next (src/answer.ts).
    static func look(pid: pid_t, bounds: CGRect, maxNodes: Int = 1500, seconds: Double = 0.7) -> [String: Any] {
        let t0 = machSeconds(mach_absolute_time()), end = t0 + seconds
        var rows: [[String: Any]] = [], visited = 0, cut = false
        let holders: Set<String> = ["AXWindow", "AXSheet", "AXPopover", "AXMenu", "AXDrawer"]
        func go(_ el: AXUIElement, _ depth: Int, _ clip: CGRect?, _ w: Int) {
            if visited >= maxNodes || machSeconds(mach_absolute_time()) > end { cut = true; return }
            guard depth < 60 else { return }
            visited += 1
            let vals = many(el, nodeAttrs + [kAXChildrenAttribute])
            let n = node(vals, maxText: 80), role = n["role"] as? String ?? "?", f = frame(vals)
            var clip = clip
            if holders.contains(role) { clip = f ?? clip }
            else if let f, let clip, f.width > 0, f.height > 0, !f.intersects(clip) { return }
            if role != "AXMenuBar", role != "AXScrollBar", holders.contains(role) || label(n) != nil, let f, f.width > 0, f.height > 0 {
                var o: [String: Any] = ["r": String(role.dropFirst(role.hasPrefix("AX") ? 2 : 0)), "f": [r1(f.minX), r1(f.minY), r1(f.width), r1(f.height)], "w": w]
                if let l = label(n) { o["l"] = l }
                if let s = n["subrole"] as? String { o["u"] = String(s.dropFirst(s.hasPrefix("AX") ? 2 : 0)) }
                if let i = n["identifier"] as? String { o["i"] = i }
                if let v = n["value"] as? String { o["v"] = v }
                if n["enabled"] as? Bool == false { o["d"] = true }
                if n["selected"] as? Bool == true { o["s"] = true }
                if n["focused"] as? Bool == true { o["o"] = true }
                rows.append(o)
            }
            if role == "AXMenuBar" { return }
            for k in (vals[kAXChildrenAttribute] as? [AnyObject] ?? []) where isElement(k) { go(k as! AXUIElement, depth + 1, clip, w) }
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        var roots = (raw(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter { bool(raw($0, kAXMinimizedAttribute)) != true }
        for o in observedWindows(bounds, process: String(pid), limit: 6) where !roots.contains(where: { CFEqual($0, o.root) }) { roots.append(o.root) }
        for (i, r) in (roots + openMenus(pid)).enumerated() { go(r, 0, nil, i) }
        return ["rows": rows, "cut": cut, "ms": (machSeconds(mach_absolute_time()) - t0) * 1000]
    }
    static let pressable: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem", "AXLink", "AXPopUpButton",
                                         "AXTextField", "AXMenuButton", "AXTab", "AXSlider", "AXDisclosureTriangle", "AXCell",
                                         "AXTextArea", "AXComboBox", "AXSwitch", "AXToggle"]
    /// The elements of these roles inside `root`, `limit` looked at.
    static func within(_ root: AXUIElement, limit: Int, _ roles: Set<String>) -> [AXUIElement] {
        var out: [AXUIElement] = [], queue = [root], seen = 0
        while !queue.isEmpty, seen < limit {
            let el = queue.removeFirst(); seen += 1
            let v = many(el, [kAXRoleAttribute, kAXChildrenAttribute])
            if let r = v[kAXRoleAttribute] as? String, roles.contains(r) { out.append(el) }
            queue += (v[kAXChildrenAttribute] as? [AXUIElement] ?? [])
        }
        return out
    }
    /// The thing called `q`: exact name beats a name starting with it beats one containing it; among equals, something
    /// you can press. `id`: match the identifier alone. `role`: only that role ("Button").
    static func pick(_ all: [(el: AXUIElement, node: [String: Any])], q: String, role: String?, id: Bool)
        -> (el: AXUIElement, node: [String: Any], ties: Int, exact: Bool)? {
        let want = q.lowercased()
        var best: (Double, Int)? = nil, ties = 0
        for (i, c) in all.enumerated() {
            let n = c.node
            let r = n["role"] as? String ?? ""
            if let role, r.replacingOccurrences(of: "AX", with: "", options: .anchored).lowercased() != role.lowercased() { continue }
            var s = 0.0
            if id { s = (n["identifier"] as? String)?.lowercased() == want ? 3 : 0 } else {
                for k in ["title", "description", "value", "identifier", "help"] {
                    guard let v = (n[k] as? String)?.lowercased() else { continue }
                    s = max(s, v == want ? 3 : v.hasPrefix(want) ? 2 : v.contains(want) ? 1 : 0)
                }
            }
            guard s > 0 else { continue }
            if pressable.contains(r) { s += 0.5 }
            if best == nil || s > best!.0 { best = (s, i); ties = 1 } else if s == best!.0 { ties += 1 }
        }
        guard let b = best else { return nil }
        return (all[b.1].el, all[b.1].node, ties, b.0 >= 3)
    }
}

/// A trackpad's scroll events say whether Natural scrolling turned them round (`NSEvent.isDirectionInvertedFromDevice`,
/// CGEvent field 137, not in any header). Apps that follow the fingers whatever the setting read it, so ours carry it too.
func markScrollDirection(_ e: CGEvent) {
    if Hand.natural, let f = CGEventField(rawValue: 137) { e.setIntegerValueField(f, value: 1) }
}

/// What carries a pull towards a goal: how far along it is, and how to go on, go a bit, stop, start over.
struct Carrier {
    let what: String, edge: String
    /// The pace asked for; how far without an answer is none at all; the first bit, to see what the thing gives.
    let top: Double, dead: Double, first: Double
    let at: () -> Double, was: (Double) -> Double, room: () -> Double
    let go: (Double) -> Void, hop: (Double, Double, @escaping () -> Void) -> String?, halt: () -> Void
    let strokes: () -> Int, again: ((() -> String) -> String?)?
}

final class Hand {
    enum Aim { case rest, heading(CGVector), point(CGPoint, stop: Bool) }
    struct Seg { var t0: Double, t1: Double, from: CGPoint, to: CGPoint, label: String, frame: CGRect?, el: AXUIElement?, n: Int }
    let lock = NSLock()
    let buttons: Buttons
    let post: (CGEvent?) -> Void
    let src: CGEventSource?
    var pos = CGPoint.zero, vel = CGVector.zero
    var aim = Aim.rest, arrived = true, edge = false, lastDist = Double.infinity
    var speed = 700.0
    var bounds: CGRect? = nil
    var deadman = Double.infinity, coasted = false
    // Two fingers on the trackpad. `scrollOpen` = they are down (a scroll gesture has begun and not ended). One
    // travel at a time: `fGoal` wheel pixels over `fDur` seconds, of which `fSent` have been posted, so what arrives
    // is exactly what was asked. They stay down between travels and between wings, until `fLift`, or `fDeadman`.
    var scrollOpen = false, fActive = false, fFlick = false, fLift = false, fCoasted = false
    /// The stroke being drawn: where the fingers are along it, in wheel pixels from where it began (a line, a curve
    /// through several points, a circle, a wander). `fEven` = its points are evenly spaced in time already.
    var fPath: [CGPoint] = [.zero, .zero], fEven = false, fEndVel = CGVector.zero
    var fSent = CGVector.zero, fT0 = 0.0, fDur = 0.1, fDeadman = Double.infinity
    // A touch is one thing from landing to lifting, and the fingers are never cut from one motion to the next. Where
    // they are = where the strokes so far have taken them (`fOrg`, exact, from where they landed) + the stroke being
    // drawn or the heading being held + what they keep doing about that place (a wave, a stir, a roam) + what is
    // left of the motion before this one, dying away. `fSent` is what has been posted of the whole touch.
    var fOrg = CGPoint.zero, fNow = CGPoint.zero, fTouch = 0, fLanded = 0.0
    /// A heading: they keep going that way (wheel pixels per second) until the next word, `gMax` points at most.
    var gOn = false, gV = CGVector.zero, gT0 = 0.0, gCapped = false
    let gMax = 1500.0
    /// What they keep doing where they are, wanted (…T) and as it is now (eased, so "bigger, faster" has no seam):
    /// radius in points, cycles a second, shape (0 = a line: a wave; ±1 = a circle: a stir), the axis of the line.
    var mAmp = 0.0, mAmpT = 0.0, mHz = 3.0, mHzT = 3.0, mEll = 0.0, mEllT = 0.0, mAx = 0.0, mAxT = 0.0, mPh = 0.0
    /// A roam: how far from that place they may wander, wanted and now.
    var mRoam = 0.0, mRoamT = 0.0
    /// No two cycles alike: the phases of the slow waves that vary the size and the tempo, and draw a roam.
    var mSeed: [Double] = (0..<12).map { _ in Double.random(in: 0...(2 * .pi)) }
    /// What is left of the motion before this one (offset and velocity at `cT0`): critically damped, gone in ~0.3s.
    var cT0 = 0.0, cP = CGVector.zero, cV = CGVector.zero
    let cW = 14.0
    /// The touch as it was drawn, for the reply: time, where the fingers were from where they landed, which touch.
    var fTrace: [(t: Double, x: Double, y: Double, n: Int)] = [], fTraceT = 0.0
    var fWants: Bool { fActive || gOn || vOn || mAmpT > 0 || mRoamT > 0 || (pOn && !pUp) }
    /// On their way to a goal: the speed they have and the speed wanted (wheel pixels a second). It is eased, so they
    /// gather speed and brake as a hand does, and stay where they stopped.
    var vOn = false, vV = CGVector.zero, vVT = CGVector.zero
    /// How far this touch has been either way from where it landed. A trackpad is only so large: the widest that two
    /// fingers went in one touch of 63 recorded on this Mac was 558 across and 501 up and down.
    var fLo = CGPoint.zero, fHi = CGPoint.zero
    static let pad = CGSize(width: 560, height: 500)
    /// Leaving slower than this, a trackpad sends no momentum. In the same 63 touches: none of the 19 that did not coast
    /// had left faster than 328 (over their last 50ms), 43 of the 44 that did had left faster than 316.
    static let coastsFrom = 320.0
    /// How a coast dies away: median of 14 recorded ones (202 to 309ms).
    static let coastTau = 0.228
    /// Fingers that have just stopped are not still: they tremble by a point, and that is how an app that smooths their
    /// speed over the events learns that it is nil. (6686 recorded moves, not one of them empty; a trackpad sends nothing
    /// for a finger that does not move.) A few there-and-backs, then quiet; the sum is what was asked for to the pixel.
    var qLeft = 0, qNext = 0.0, qOff = CGPoint.zero, qWay = CGPoint(x: 0, y: 1)
    var trembling: Bool { qLeft > 0 }
    func tremble(_ t: Double, _ way: CGVector) { qLeft = 6; qNext = t + 0.02; qOff = .zero; qWay = abs(way.dx) > abs(way.dy) ? CGPoint(x: 1, y: 0) : CGPoint(x: 0, y: 1) }
    /// Landed and not moved yet, which is what stops a thing that coasts (NSEvent.Phase.mayBegin): asked for, and so.
    var fLand = false, fMay = false
    /// Every lift since the last reply: when, where the fingers were, how fast they left, whether it coasts.
    var lifts: [[String: Any]] = []
    /// The app's haptic ticks, as the probe inside it writes them down: a line each, mach seconds first.
    var ticksPath: String? = nil, ticksRead: UInt64 = 0, ticks: [Double] = []
    /// The screen as the recording measures it: what hangs from the top edge (`a` of the expressions), all that changed (`e`).
    var seenA: CGRect? = nil, seenE: CGRect? = nil
    /// What the last goal went by, read again once the thing was let go.
    var mind: (name: String, says: () -> String)? = nil, mindTouch = -1
    /// What was pressed last and how it was just before, so that the server can ask what became of it; when the finger
    /// went down (a drag: when it landed). `reached` = the thing a step aimed at, which a click then has to find there.
    var pressed: AXUIElement? = nil, pressedNode: [String: Any] = [:], downT = 0.0, reached: AXUIElement? = nil
    /// The user took their input back (Esc ×6 ended the lock): everything stops where it is, fingers lift, buttons
    /// are let go, and nothing moves again until a new session's first wing says so.
    var taken = false

    // ---- Play. Not a motion that is held, but a stream of small plots: each a short stroke towards somewhere
    // (minimum jerk, bowed a little to one side), the next begun before the last has ended, so that a change of mind
    // is a turn and never a stop; and each one decided from what the screen did under the ones before it.
    struct Sub { var t0: Double, dur: Double, dx: Double, dy: Double, bx: Double, by: Double }
    var pOn = false, pSubs: [Sub] = [], pNext = 0.0, pIv = 0.3
    /// How it plays (0 gentle, 1 lively, 2 wild), the size of its strokes now, the way the last one went, the side
    /// they bow to.
    var pMood = 1, pSize = 60.0, pDir = Double.pi / 2, pBow = 1.0
    /// Nothing about a stroke is drawn afresh: its turn, its time and its size each differ from the last one's by a
    /// lean that itself wanders (and that what the screen does pushes), so a wave precesses, opens into loops and
    /// closes, quickens and slackens, swells and sinks. `pHeat` = how hard they have been going lately (1 = a
    /// person's usual): going hard is not kept up, a lull follows it.
    var pTurn = 0.0, pTurnLean = 0.0, pTime = 0.0, pTimeLean = 0.0, pPush = 0.0, pPushLean = 0.0, pHeat = 0.6
    /// The plot it is in the middle of, how many strokes it still means to make of it, how many it has made, how
    /// little the last ones gave (a bored hand tries something else), what it was at before it slowed to watch.
    enum Step { case stroke(String, Double, Double, Double), further(Int), wave(Int), hold(Double, Double), lift, fling }
    /// The phrase they are in and the steps of it still to come; `pUp` = they have let go for a moment, to watch
    /// (play is still on: they land again by themselves); how the phrase was answered; how far they have been.
    var pPlan: [Step] = [], pPhrase = "", pUp = false, pHoldT0 = 0.0, pRun = 0, pBored = 0.0
    /// What a wave means to do by itself, every there-and-back: swell, stay, or sink (the screen's answer adds to it).
    var pBent = 1.0
    var pAns = 0, pNo = 0, pReach = 0.0, pSeed = Double.pi / 2
    var pKind: String { pPhrase }
    /// Its sight: the screen in bins of about 50ms (when, how much changed, how large what moved was).
    var pSight: [(t: Double, sum: Double, w: Double, h: Double)] = [], pT0Mach = 0.0
    /// Its own travel: (when, points travelled so far, where the fingers were).
    var pOdo: [(t: Double, d: Double, x: Double, y: Double)] = [], pTravel = 0.0, pXY = CGPoint.zero
    /// What it has learnt in this touch: what the screen gives per point of travel (lately, and by the way gone),
    /// the most a stretch of time gave, where the screen gave most, how large the thing has been.
    var pGain = 0.0, pGainN = 0, pWay = [Double](repeating: -1, count: 8), pTop = 0.0
    var pBest = (g: 0.0, x: 0.0, y: 0.0), pMaxW = 0.0, pMaxH = 0.0, pRecT = 0.0
    /// A pop: the screen jumped and the fingers had done nothing new. Where they were; the places already known.
    var pPopT = 0.0, pPopAt = CGPoint.zero, pPopNew = false, pKnown: [CGPoint] = []
    /// Plots made and things noticed since the last reply.
    var pLog: [[String: Any]] = []
    static let moods = ["gentle", "lively", "wild"]

    func pForget() {
        pGain = 0; pGainN = 0; pWay = [Double](repeating: -1, count: 8); pTop = 0; pBest = (0, 0, 0); pKnown = []; pPopNew = false
        pTurn = 0; pTurnLean = 0; pTime = 0; pTimeLean = 0; pPush = 0; pPushLean = 0; pHeat = 0.6
        pPlan = []; pPhrase = ""; pUp = false; pHoldT0 = 0; pRun = 0; pBored = 0; pAns = 0; pNo = 0; pReach = 0
    }
    func pOdoAt(_ at: Double) -> Double {
        for o in pOdo.reversed() where o.t <= at { return o.d }
        return pOdo.first?.d ?? pTravel
    }
    func pWhere(_ at: Double) -> CGPoint {
        for o in pOdo.reversed() where o.t <= at { return CGPoint(x: o.x, y: o.y) }
        return pXY
    }
    /// New bins of sight (lock held). A pop is noticed here, when it is seen, not when the next plot falls due.
    func pSee(_ bins: [[Double]], t0Mach: Double) {
        pT0Mach = t0Mach
        let last = pSight.last?.t ?? 0
        for b in bins where b.count >= 9 && b[0] > last + 0.001 {
            let w = b[7] > 0 ? b[7] : b[5] - b[3], h = b[8] > 0 ? b[8] : b[6] - b[4]
            if scrollOpen {
                let prior = pSight.suffix(30).map { $0.sum }.sorted()
                let med = prior.isEmpty ? 0 : prior[prior.count / 2]
                // Many times what the screen had been doing, and many times what that much travel has been giving.
                let went = pOdoAt(b[0] - 0.07) - pOdoAt(b[0] - 0.12)
                let unearned = pGainN >= 3 ? b[1] >= 4 * pGain * max(went, 8) : b[1] >= 0.05
                if b[1] >= 0.02, b[1] >= 6 * max(med, 0.002), unearned, b[0] - pPopT > 1.0, pKind != "cross" {
                    let at = pWhere(b[0] - 0.07)
                    pPopT = b[0]
                    if !pKnown.contains(where: { hypot($0.x - at.x, $0.y - at.y) < 90 }) {
                        pPopAt = at; pPopNew = pOn; pKnown.append(at)
                        pLog.append(["t": b[0], "k": "pop", "x": Double(at.x), "y": Double(at.y), "v": b[1], "w": w, "h": h])
                    }
                }
                if b[1] > 0.002 {
                    if w > pMaxW * 1.06 + 4 || h > pMaxH * 1.06 + 4 { pRecT = b[0] }
                    pMaxW = max(pMaxW, w); pMaxH = max(pMaxH, h)
                }
            }
            pSight.append((b[0], b[1], w, h))
        }
        if pSight.count > 200 { pSight.removeFirst(pSight.count - 160) }
    }

    /// The next step of what they are doing (lock held). They play in PHRASES: a few strokes with one purpose (pull it
    /// to see how far it goes; wobble it where it answers; shake it; slide across; hold it stretched and let go;
    /// throw it), and one phrase runs into the next: they are still only for a beat now and then, and after
    /// letting go, when they watch with the fingers up until the screen is quiet. How a phrase was answered decides
    /// the next one. A pop interrupts any of them: stop, then slowly back
    /// over that place and forth, stopping each time to see.
    func plot(_ t: Double) {
        func rnd(_ a: Double, _ b: Double) -> Double { Double.random(in: a...b) }
        func side() -> Double { Bool.random() ? 1 : -1 }
        func bell() -> Double { (rnd(0, 1) + rnd(0, 1) + rnd(0, 1) - 1.5) * 2 }   // about a unit normal
        let rad = Double.pi / 180
        let lim = [150.0, 260, 550][pMood], pace = [1.5, 1.15, 0.92][pMood]
        // What the last stretch of time gave. The screen runs about 0.07s behind the fingers.
        let span = min(0.6, max(0.25, 2 * pIv))
        var s = 0.0, n = 0
        for b in pSight.reversed() { if b.t <= t - span { break }; s += b.sum; n += 1 }
        let d = pOdoAt(t - 0.07) - pOdoAt(t - span - 0.07)
        let sees = n > 0
        let per = sees ? s / Double(n) : 0, g = d > 12 ? s / d : 0
        pTop = max(pTop * 0.999, per)
        let nothing = sees && d > 25 && per < max(0.0012, 0.2 * pTop)
        let more = pGainN >= 3 && g > pGain * 1.25, less = pGainN >= 3 && g < pGain * 0.6
        let record = t - pRecT < span + 0.1
        // Is the screen still answering? Quiet = nothing has moved for a quarter of a second.
        let tail = pSight.suffix(5)
        let quiet = !sees || (tail.count == 5 && tail.allSatisfy { $0.sum < max(0.0012, 0.06 * pTop) })
        if d > 12, sees, scrollOpen {
            pGain = pGainN == 0 ? g : pGain + (g - pGain) * 0.2; pGainN += 1
            let i = ((Int((pDir / (.pi / 4)).rounded()) % 8) + 8) % 8
            pWay[i] = pWay[i] < 0 ? g : pWay[i] + (g - pWay[i]) * 0.4
            if nothing { pNo += 1 } else { pAns += 1 }
        }
        // Where the strokes begun so far will have taken the fingers.
        var hx = 0.0, hy = 0.0
        if scrollOpen {
            hx = Double(fOrg.x); hy = Double(fOrg.y)
            for q in pSubs { hx += q.dx; hy += q.dy }
            if fActive { hx += Double(fPath[fPath.count - 1].x); hy += Double(fPath[fPath.count - 1].y) }
        }
        func way() -> Double {   // a way to go: where the screen gave most so far, or one not tried yet
            let top = max(1e-9, pWay.max() ?? 0)
            var best = 0, bw = -1.0
            for i in 0..<8 { let w = (pWay[i] < 0 ? 0.55 : 0.2 + pWay[i] / top) * rnd(0.45, 1); if w > bw { bw = w; best = i } }
            return Double(best) * .pi / 4 + rnd(-0.3, 0.3)
        }
        /// One stroke: its turn, time and size lean on the last one's (see pTurn), it stays on the trackpad, and the
        /// next step falls due before it has ended.
        func launch(_ what: String, _ way: Double, _ length: Double, _ tempo: Double, _ bow0: Double, _ bs: Double) {
            var dir = way, L = max(8, length)
            let R = 520.0
            var tx = hx + cos(dir) * L, ty = hy + sin(dir) * L
            if abs(tx) > R || abs(ty) > R {
                tx = min(R, max(-R, tx)); ty = min(R, max(-R, ty))
                if hypot(tx - hx, ty - hy) < 20 { dir += .pi; tx = hx + cos(dir) * L; ty = hy + sin(dir) * L }
                L = hypot(tx - hx, ty - hy); dir = atan2(ty - hy, tx - hx)
            }
            let iv = (0.05 + 0.014 * sqrt(L)) * tempo, dur = iv / 0.78
            let dx = cos(dir) * L, dy = sin(dir) * L
            pSubs.append(Sub(t0: t, dur: dur, dx: dx, dy: dy, bx: -sin(dir) * bow0 * bs * L, by: cos(dir) * bow0 * bs * L))
            pDir = dir; pNext = t + iv; pIv = iv; pRun += 1
            pHeat += (L / iv / 420 - pHeat) * 0.12   // 420pt/s: about the mean speed of a person's lively stroke
            if rnd(0, 1) < 0.07 { pBow = -pBow }
            pLog.append(["t": t, "k": what, "dx": dx, "dy": dy, "x": hx, "y": hy, "ms": dur * 1000, "g": g, "per": per])
            if pLog.count > 900 { pLog.removeFirst(300) }
        }
        /// The next phrase, from how the last one was answered.
        func phrase() {
            let prev = pPhrase, gave = pAns > pNo, r = rnd(0, 1)
            var best = pSeed, bg = 0.0
            for i in 0..<8 where pWay[i] > bg { bg = pWay[i]; best = Double(i) * .pi / 4 }
            if gave, scrollOpen { pReach = max(pReach, hypot(hx, hy)) }
            pAns = 0; pNo = 0; pRun = 0; pBored = 0
            // No phrase starts from where the last one left the size: it is pulled back towards the mood's own.
            pSize = max(24, min(lim, pow(pSize, 0.55) * pow([45.0, 60, 85][pMood], 0.45)))
            // A phrase runs into the next one: the fingers stop only now and then, for a beat, and when they let go.
            func beat() -> [Step] { rnd(0, 1) < 0.14 ? [.hold(0.08, rnd(0.15, 0.4))] : [] }
            func pull(_ w: Double) {
                pPhrase = "pull"; pDir = w
                pPlan = [.stroke("pull", w, min(lim, max(110, pSize * 2.2)), rnd(1.5, 2.6)), .further(Int.random(in: 1...3))] + beat()
            }
            func wobble(_ size: Double) {
                pPhrase = "wobble"; pSize = max(22, min(lim, size))
                let b = rnd(0, 1); pBent = b < 0.62 ? rnd(1.12, 1.3) : b < 0.85 ? 1.0 : rnd(0.85, 0.93)
                pPlan = [.wave(Int.random(in: 6...13))] + beat()
            }
            func shake() {
                pPhrase = "shake"; pSize = min(lim, max(90, pSize * rnd(1.6, 2.4))); pBent = rnd(1.0, 1.15)
                pPlan = [.wave(Int.random(in: 5...9))]
            }
            func release() { pPhrase = "release"; pPlan = [.lift, .hold(0.3, 1.8)] }
            // Held where it is stretched, for a moment, then let go: to see it spring.
            func tease() { pPhrase = "release"; pPlan = [.hold(0.15, rnd(0.3, 0.7)), .lift, .hold(0.3, 1.8)] }
            // Thrown: a fast stroke that the fingers leave at its fastest.
            func fling(_ w: Double) {
                pPhrase = "fling"; pDir = w
                pPlan = [.stroke("flick", w, rnd(90, min(240, max(120, lim * 0.7))), 0.6), .fling, .hold(0.3, 1.8)]
            }
            func slide() {
                let w = best + side() * .pi / 2, L = rnd(140, max(150, min(lim * 1.3, 380)))
                pPhrase = "slide"; pDir = w; pPlan = [.stroke("slide", w, L, rnd(2.0, 2.9))]
                if rnd(0, 1) < 0.4 { pPlan.append(.stroke("slide", w + .pi, L * rnd(0.8, 1.5), rnd(1.2, 2.2))) }
            }
            func far() {
                pPhrase = "far"; pDir = best
                pPlan = [.stroke("far", best, min(480, max(180, pReach * 1.3)), rnd(1.1, 1.6)), .further(2)]
            }
            let small = min(pSize, 70) * rnd(0.45, 0.8)
            if prev.isEmpty { pull(pSeed); return }
            if !scrollOpen {
                // They let go and watched it. Now: further than it has been, or the same again, or another way.
                if pReach > 60, r < 0.5 { far() } else { pull(r < 0.8 ? best : way()) }
                return
            }
            if !gave {
                // Nothing answered. Harder, another way from here, or let go and begin again.
                if r < 0.25 { shake() } else if r < 0.65 { pull(way()) } else { release() }
                return
            }
            let wild = [0.0, 0.06, 0.14][pMood]
            switch prev {
            case "pull", "far":
                if r < 0.4 { wobble(small) } else if r < 0.52 + wild { shake() } else if r < 0.66 + wild { tease() }
                else if r < 0.78 + wild { fling(pDir + (Bool.random() ? .pi : 0)) } else if r < 0.88 + wild { slide() } else { release() }
            case "wobble":
                if r < 0.28 + wild { shake() } else if r < 0.46 + wild { far() } else if r < 0.6 + wild { slide() }
                else if r < 0.76 + wild { fling(pDir) } else { release() }
            case "shake":
                if r < 0.25 { fling(pDir) } else if r < 0.5 { wobble(small) } else if r < 0.7 { far() } else { release() }
            case "slide":
                if r < 0.45 { wobble(small) } else if r < 0.6 { shake() } else if r < 0.78 { fling(pDir) } else { release() }
            case "cross":
                if r < 0.5 { wobble(small) } else if r < 0.72 { shake() } else { release() }
            default: release()
            }
        }
        if pPopNew {
            // It popped: stop. Then slowly back over that place, stop and look; and forth, stop and look.
            pPopNew = false; pPhrase = "cross"; pHoldT0 = 0; pRun = 0; pAns = 1; pNo = 0
            pPlan = [.hold(0.15, 0.5), .stroke("cross", 0, 0, 2.1), .hold(0.12, 0.6), .stroke("cross", 0, 0, 1.8)]
        }
        // The leans wander slowly and are pulled back to nothing; the turn, the time and the push follow their lean
        // and are pulled back too. Going hard pulls the time out and the push down: it cannot only get quicker.
        func lean() -> (Double, Double) {
            pTurnLean += -0.12 * pTurnLean + 3.0 * rad * bell(); pTurn += -0.3 * pTurn + pTurnLean + 5 * rad * bell()
            pTimeLean += -0.15 * pTimeLean + 0.02 * bell();      pTime += -0.22 * pTime + pTimeLean + 0.05 * bell()
            pPushLean += -0.15 * pPushLean + 0.025 * bell();     pPush += -0.22 * pPush + pPushLean + 0.07 * bell()
            if pHeat > 1 { pTimeLean += 0.02 * (pHeat - 1); pPushLean -= 0.02 * (pHeat - 1) }
            pTurn = min(0.6, max(-0.6, pTurn)); pTime = min(0.45, max(-0.3, pTime)); pPush = min(0.4, max(-0.5, pPush))
            return (exp(pTime), exp(pPush))
        }
        for _ in 0..<8 {
            if pPlan.isEmpty { phrase() }
            switch pPlan[0] {
            case .hold(let least, let most):
                // Still, for as long as the screen is still answering (and a moment at least).
                if pHoldT0 == 0 { pHoldT0 = t; pLog.append(["t": t, "k": pUp ? "watch" : "hold", "x": hx, "y": hy]) }
                if (t - pHoldT0 >= least && quiet) || t - pHoldT0 >= most { pHoldT0 = 0; pPlan.removeFirst(); continue }
                pNext = t + 0.04; return
            case .fling:
                // Let go at the stroke's fastest: what they were moving is thrown, and coasts.
                pPlan.removeFirst()
                if scrollOpen, let q = pSubs.last {
                    let v = 1.875 / q.dur
                    fEndVel = CGVector(dx: q.dx * v, dy: q.dy * v); fFlick = true
                    pUp = true; fLift = true; pLog.append(["t": t, "k": "fling", "x": hx, "y": hy])
                }
                pNext = t + 0.06; return
            case .lift:
                pPlan.removeFirst()
                if scrollOpen { pUp = true; fLift = true; pLog.append(["t": t, "k": "lift", "x": hx, "y": hy]) }
                pNext = t + 0.06; return
            case .further(let left):
                // On the same way, while the thing keeps growing.
                if left <= 0 || (pRun > 0 && !record) || abs(hx) > 500 || abs(hy) > 500 { pPlan.removeFirst(); continue }
                if !scrollOpen { pUp = false; pNext = t; return }
                pPlan[0] = .further(left - 1)
                let (slack, push) = lean()
                launch("further", pDir + pTurn * 0.5, min(lim, max(80, pSize * 1.6)) * push, pace * 2.3 * slack, 0.04, pBow); return
            case .wave(var left):
                // There and back, with a bent of its own (it swells, mostly). The screen giving more than expected:
                // bigger still, a little quicker, and it goes on. Giving nothing: it sinks, and soon ends.
                if pRun > 0, pRun % 2 == 0 {
                    pSize = max(22, min(lim, pSize * pBent))
                    if more || record {
                        pSize = min(lim, pSize * rnd(1.08, 1.2)); pBored = 0; pTimeLean -= 0.03; pPushLean += 0.03
                        if left <= 1, pRun < 20 { left += 2 }
                    } else if nothing || less {
                        pBored += nothing ? 1.6 : 0.8; pSize = max(22, pSize * rnd(0.82, 0.95)); pTimeLean += 0.02
                    }
                }
                if left <= 0 || pBored >= 3 { pPlan.removeFirst(); continue }
                if !scrollOpen { pUp = false; pNext = t; return }
                pPlan[0] = .wave(left - 1)
                let (slack, push) = lean()
                launch(pPhrase == "shake" ? "shake" : "wave", pDir + .pi + pTurn, pSize * push, pace * 0.9 * slack, 0.13 + 0.25 * abs(pTurn), pBow); return
            case .stroke(let what, let w, let length, let tempo):
                if !scrollOpen { pUp = false; pNext = t; return }
                pPlan.removeFirst()
                let (slack, push) = lean()
                var dir = w + pTurn * 0.4, L = length * push
                if what == "cross" {
                    let vx = Double(pPopAt.x) - hx, vy = Double(pPopAt.y) - hy, far = hypot(vx, vy)
                    dir = far > 15 ? atan2(vy, vx) : pDir + .pi; L = far + rnd(40, 70)
                }
                launch(what, dir, L, pace * tempo * slack, 0.04 + 0.2 * abs(pTurn), pBow)
                if what == "flick" { pNext = t + pIv / 0.78 * 0.5 }   // let go half way: where it is fastest
                return
            }
        }
        pNext = t + 0.05
    }
    /// What remains of the last join, now: (offset, velocity).
    func carry(_ t: Double) -> (CGVector, CGVector) {
        let tc = max(0, t - cT0), e = exp(-cW * tc)
        let kx = cV.dx + cW * cP.dx, ky = cV.dy + cW * cP.dy
        return (CGVector(dx: (cP.dx + kx * tc) * e, dy: (cP.dy + ky * tc) * e), CGVector(dx: (cV.dx - cW * kx * tc) * e, dy: (cV.dy - cW * ky * tc) * e))
    }
    /// A new motion takes over (call with the lock held): a heading stops being one, and the speed it had is handed
    /// to the remainder, so the fingers swing into what comes next instead of stopping dead.
    func join(_ t: Double) {
        var (p, v) = carry(t)
        if gOn {
            let tg = max(0, t - gT0), k = 1 - exp(-tg / 0.08), s = tg - 0.08 * k
            fOrg.x += gV.dx * s; fOrg.y += gV.dy * s
            v.dx += gV.dx * k; v.dy += gV.dy * k
            gOn = false
        }
        if vOn { v.dx += vV.dx; v.dy += vV.dy; vOn = false; vV = .zero; vVT = .zero }
        if hypot(p.dx, p.dy) < 0.05, hypot(v.dx, v.dy) < 0.5 { p = .zero; v = .zero }
        cP = p; cV = v; cT0 = t
    }
    /// Where the fingers were at `t`, between the samples too (lock held).
    func fingersAt(_ t: Double) -> CGPoint {
        guard let i = pOdo.lastIndex(where: { $0.t <= t }) else { return pOdo.first.map { CGPoint(x: $0.x, y: $0.y) } ?? fNow }
        let a = pOdo[i], b = i + 1 < pOdo.count ? (pOdo[i + 1].t, pOdo[i + 1].x, pOdo[i + 1].y) : (now(), Double(fNow.x), Double(fNow.y))
        let u = b.0 > a.t ? min(1, max(0, (t - a.t) / (b.0 - a.t))) : 1
        return CGPoint(x: a.x + (b.1 - a.x) * u, y: a.y + (b.2 - a.y) * u)
    }
    /// How fast the fingers are going, over the last 50ms: what a trackpad goes by when they lift (lock held).
    func leaving(_ t: Double) -> CGVector {
        guard let a = pOdo.last(where: { $0.t <= t - 0.05 }) else { return .zero }
        return CGVector(dx: (Double(fNow.x) - a.x) / (t - a.t), dy: (Double(fNow.y) - a.y) / (t - a.t))
    }
    /// How much further this touch can go that way before the trackpad ends (`d` in wheel pixels, a unit vector).
    func padRoom(_ d: CGVector) -> Double {
        guard scrollOpen else { return min(abs(d.dx) > 0.01 ? Hand.pad.width / abs(d.dx) : 1e9, abs(d.dy) > 0.01 ? Hand.pad.height / abs(d.dy) : 1e9) }
        let x = d.dx > 0 ? Hand.pad.width - (fNow.x - fLo.x) : Hand.pad.width - (fHi.x - fNow.x), y = d.dy > 0 ? Hand.pad.height - (fNow.y - fLo.y) : Hand.pad.height - (fHi.y - fNow.y)
        return max(0, min(abs(d.dx) > 0.01 ? x / abs(d.dx) : 1e9, abs(d.dy) > 0.01 ? y / abs(d.dy) : 1e9))
    }
    /// Reads what the app ticked since the last look (lock held). Two within 50ms over the same place are one: a double
    /// thud. Two with the fingers further on are two rows of a wheel that turns fast.
    func feel() {
        guard let path = ticksPath, let f = FileHandle(forReadingAtPath: path) else { return }
        defer { try? f.close() }
        guard (try? f.seek(toOffset: ticksRead)) != nil, let d = try? f.readToEnd(), let cut = d.lastIndex(of: 10) else { return }
        ticksRead += UInt64(cut - d.startIndex + 1)
        for l in String(decoding: d[...cut], as: UTF8.self).split(separator: "\n") {
            if let t = l.split(separator: " ").first.flatMap({ Double($0) }), t - (ticks.last ?? 0) > 0.05 || (scrollOpen && hypot(fingersAt(t).x - fingersAt(ticks.last!).x, fingersAt(t).y - fingersAt(ticks.last!).y) >= 12) { ticks.append(t) }
        }
    }
    /// What the fingers are doing, in words (for the reply).
    var doing: String {
        if pOn { return "playing (\(Hand.moods[pMood]))" + (pUp ? ", lifted for a moment to watch (they land again by themselves)" : pHoldT0 > 0 ? ", holding still to watch" : "") }
        if gOn { return String(format: "going on at %.0fpt/s", hypot(gV.dx, gV.dy)) }
        if fMay { return "resting, not moved yet" }
        if mRoamT > 0 { return String(format: "roaming within %.0fpt", mRoamT) }
        if mAmpT > 0 { return mEllT == 0 ? String(format: "waving ±%.0fpt at %.1f a second", mAmpT, mHzT) : String(format: "stirring a circle of %.0fpt at %.1f a second", mAmpT, mHzT) }
        return "holding still"
    }
    // What the content does after a flick: momentum events, decaying (velocity in wheel pixels per second).
    var mom = CGVector.zero, momAcc = CGVector.zero, momOpen = false, momOn = false
    /// System Settings › Trackpad › Natural scrolling: the content follows the fingers. Read as a real device's events are.
    /// (`-com.apple.swipescrolldirection NO` on the helper's command line sets it for that process only: a string there.)
    static var natural: Bool {
        let v = UserDefaults.standard.object(forKey: "com.apple.swipescrolldirection")
        if let s = v as? String { return (s as NSString).boolValue }
        return (v as? Bool) ?? true
    }
    var trail: [Seg] = [], dropped = 0
    var livePath: String? = nil, blind: String? = nil, screenMoving = false
    var targetPid: pid_t = 0 { didSet { Ghost.pid = targetPid } }

    // ---- What comes up while the hand is busy. A person who sees a dialog appear stops reaching for the button they
    // had in mind. `known` = the windows whoever steers has been told about; anything else the app puts on screen
    // came since. It is looked at (what it is, what it says, can it be pressed), and unless the plan names something
    // in it, the hand brakes and hands the moment back.
    struct Came {
        let n: Int, t: Double, pid: pid_t, owner: String
        /// Where it is now: a sheet is small when it begins to open.
        var frame: CGRect
        /// nil = not known yet: its content is often filled in a beat after the window exists.
        var matters: Bool? = nil
        /// It asks for an answer before anything else: a sheet, a dialog, the system.
        var asks = false, what = "", says = ""
    }
    let eyes = NSLock() // one look at the windows at a time; never taken with `lock` held
    var known = Set<Int>(), cameList: [Came] = [], met: [Int] = [], watching = false
    static let systemAsks: Set<String> = ["SecurityAgent", "UserNotificationCenter", "CoreServicesUIAgent", "universalAccessAuthWarn"]
    /// How long an empty window is given to say what it is.
    let fillS = 0.2

    static func windowsNow(_ pid: pid_t) -> [(n: Int, pid: pid_t, owner: String, frame: CGRect)] {
        (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).compactMap { w in
            guard let n = w[kCGWindowNumber as String] as? Int, let p = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat], ((w[kCGWindowAlpha as String] as? Double) ?? 1) > 0 else { return nil }
            let owner = w[kCGWindowOwnerName as String] as? String ?? ""
            guard p == pid || systemAsks.contains(owner) else { return nil }
            let f = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
            return f.width >= 24 && f.height >= 14 ? (n, p, owner, f) : nil
        }
    }
    /// What this window is and says. `matters` stays nil while there is nothing in it yet.
    private func read(_ c: Came) -> Came {
        var c = c
        if Hand.systemAsks.contains(c.owner) { c.matters = true; c.asks = true; c.what = "a system dialog (\(c.owner))"; return c }
        let app = AXUIElementCreateApplication(c.pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var el: AXUIElement?
        let holders: Set<String> = ["AXWindow", "AXSheet", "AXPopover", "AXMenu", "AXDrawer", "AXHelpTag"]
        guard AXUIElementCopyElementAtPosition(app, Float(c.frame.midX), Float(c.frame.midY), &el) == .success, var cur = el else { return c }
        for _ in 0..<30 where !holders.contains(AXI.text(AXI.raw(cur, kAXRoleAttribute)) ?? "") {
            guard let p = AXI.raw(cur, kAXParentAttribute), AXI.isElement(p) else { return c }
            cur = p as! AXUIElement
        }
        // Still empty: the touch went through to the window behind it.
        guard let f = Win.frameOf(cur), f.width * f.height <= c.frame.width * c.frame.height * 1.6 else { return c }
        let role = AXI.text(AXI.raw(cur, kAXRoleAttribute)) ?? "", sub = AXI.text(AXI.raw(cur, kAXSubroleAttribute)) ?? ""
        let title = AXI.text(AXI.raw(cur, kAXTitleAttribute), max: 80) ?? ""
        var (texts, buttons) = Watch.contents(cur)
        if role == "AXMenu" { buttons = (AXI.raw(cur, kAXChildrenAttribute) as? [AXUIElement] ?? []).compactMap { AXI.text(AXI.raw($0, kAXTitleAttribute), max: 40) }.filter { !$0.isEmpty }.prefix(8).map { $0 } }
        if role == "AXHelpTag" { texts = [AXI.text(AXI.raw(cur, kAXValueAttribute), max: 120) ?? texts.first ?? ""] }
        c.asks = role == "AXSheet" || sub == "AXDialog" || sub == "AXSystemDialog"
        c.what = (c.asks && role == "AXWindow" ? "Dialog" : role == "AXHelpTag" ? "Tooltip" : String(role.dropFirst(2))) + (title.isEmpty ? "" : " \"\(title)\"") + " [\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))×\(Int(f.height))]"
        c.says = (texts.filter { !$0.isEmpty && $0 != title }.map { "\"\($0)\"" } + (buttons.isEmpty ? [] : ["[\(buttons.joined(separator: " | "))]"])).joined(separator: " ")
        if role == "AXHelpTag" { c.matters = false }
        else if c.asks ? !(texts.isEmpty && buttons.isEmpty) : !buttons.isEmpty { c.matters = true }
        else if !AXI.within(cur, limit: 150, AXI.pressable).isEmpty { c.matters = true }
        return c
    }
    /// One look at the app's windows: what is new since `known`, and what it is.
    func lookAtWindows() {
        eyes.lock(); defer { eyes.unlock() }
        lock.lock(); let pid = targetPid, old = known, had = cameList; lock.unlock()
        guard pid != 0 else { return }
        let t = now(), list = Hand.windowsNow(pid)
        // Gone again before anyone was told: nothing to deal with.
        var next = had.compactMap { c in list.first { $0.n == c.n }.map { w in var c = c; c.frame = w.frame; return c } }
        for w in list where !old.contains(w.n) && !next.contains(where: { $0.n == w.n }) { next.append(Came(n: w.n, t: t, pid: w.pid, owner: w.owner, frame: w.frame)) }
        // One that said nothing in its first moment is not waited for, but looked at again: it may still fill in.
        for i in next.indices where next[i].matters == nil || (next[i].what.isEmpty && t - next[i].t < 2) {
            next[i].matters = nil
            next[i] = read(next[i])
            if next[i].matters == nil, now() - next[i].t > fillS { next[i].matters = next[i].asks }
        }
        lock.lock(); cameList = next.filter { !known.contains($0.n) }; lock.unlock()
    }
    /// Something that came and has to be dealt with (`busy`: fingers down or a button held, when a panel or a value
    /// bubble may well be what the drag brings: only what asks for an answer counts). Call with the lock held.
    func stranger(busy: Bool) -> Came? { cameList.first { $0.matters == true && (!busy || $0.asks) } }
    /// Whoever steers named a thing in this window: they know about it.
    func meet(_ el: AXUIElement) {
        guard let n = Win.id(el) else { return }
        lock.lock(); if cameList.contains(where: { $0.n == n }) { cameList.removeAll { $0.n == n }; known.insert(n); met.append(n) }; lock.unlock()
    }
    /// Before the hand acts: a window that has only just come is given its moment to say what it is.
    func surprise(busy: Bool) -> Came? {
        lookAtWindows()
        for _ in 0..<14 {
            lock.lock(); let open = cameList.contains { $0.matters == nil }; lock.unlock()
            if !open { break }
            usleep(16000); lookAtWindows()
        }
        lock.lock(); defer { lock.unlock() }
        return stranger(busy: busy)
    }

    // ---- The landing. What a touch where the hand is going would reach, all the way there: the hand itself looks
    // again until the last moment, a person cannot. They correct a reach 117 to 160ms after something changed and call
    // a press off after about 206ms (Saunders & Knill 2003, 2005; Mirabella et al. 2006), so what changes later than
    // that before they are on it gets pressed. Told, never pressed (src/answer.ts says it in words).
    struct Late {
        var wasLabel: String, wasFrame: CGRect?, wasFor: Double
        /// What became of it: "moved" (now at `nowAt`), "covered", "gone".
        var how: String, nowAt: CGRect?
        var cameLabel: String, cameFrame: CGRect?
        /// How long until the hand would have been on it, how far it still was, how fast it was going; when.
        var landIn: Double, away: Double, v: Double, t: Double
        var row: [String: Any] { ["was": wasLabel, "was_frame": Hand.fr(wasFrame), "was_ms": wasFor * 1000, "how": how, "now_at": Hand.fr(nowAt),
                                  "came": cameLabel, "came_frame": Hand.fr(cameFrame), "land_ms": landIn * 1000, "away": away, "speed": v] }
    }
    /// How long this hand needs from `d` points away until it is within `r` of where it is going (its own closing law).
    func landing(_ d: Double, within r: Double) -> Double {
        var left = d, t = 0.0
        while left > r, t < 3 { left -= min(speed, max(70, left * 14)) * 0.002; t += 0.002 }
        return t
    }
    /// The cursor the app shows, when it is one with a name. An arrow says nothing.
    static func cursorName() -> String? {
        guard !Ghost.on, let c = NSCursor.currentSystem else { return nil }
        let named: [(String, NSCursor)] = [("a pointing hand", .pointingHand), ("a hand", .openHand), ("left-right arrows", .resizeLeftRight), ("up-down arrows", .resizeUpDown), ("a crosshair", .crosshair)]
        return named.first { $0.1.image.size != .zero && $0.1.image.size == c.image.size && $0.1.hotSpot == c.hotSpot }?.0
    }

    var senseUntil = 0.0
    var started = false
    let tau = 0.04 // how fast velocity follows what was asked: the hand's mass

    init(buttons: Buttons, src: CGEventSource?, post: @escaping (CGEvent?) -> Void) { self.buttons = buttons; self.src = src; self.post = post }
    static func pointer() -> CGPoint { Ghost.on ? Ghost.pos : CGEvent(source: nil)?.location ?? .zero }
    func now() -> Double { machSeconds(mach_absolute_time()) }
    var resting: Bool { if case .rest = aim { return hypot(vel.dx, vel.dy) < 0.5 }; return false }

    func postMove(_ p: CGPoint) {
        let l = buttons.contains("left"), r = buttons.contains("right")
        let type: CGEventType = l ? .leftMouseDragged : r ? .rightMouseDragged : .mouseMoved
        post(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: r && !l ? .right : .left))
    }
    func postScroll(_ phase: Int64, _ momentum: Int64, _ y: Int32, _ x: Int32, at p: CGPoint) {
        guard let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0) else { return }
        e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        e.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        if momentum != 0 { e.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentum) }
        markScrollDirection(e)
        e.location = p
        post(e)
    }

    func start() {
        guard !started else { return }
        started = true
        Thread { [self] in motion() }.start()
        Thread { [self] in sense() }.start()
    }

    private func motion() {
        var last = now()
        while true {
            usleep(8333)
            let t = now(), dt = min(0.05, t - last)
            last = t
            lock.lock()
            if resting, !scrollOpen, !fWants, !fLift, !fLand, !fMay, !momOn, !(pOn && pUp) { vel = .zero; lock.unlock(); continue }
            // The eye shut, or nobody steering any more: brake where it is (velocity eases out, it does not snap).
            if blind != nil || taken { aim = .rest; fActive = false; fFlick = false; momOn = false; gOn = false; vOn = false; vV = .zero; fLand = false; mAmpT = 0; mRoamT = 0; pOn = false; pUp = false; if scrollOpen || fMay { fLift = true } }
            if t > deadman { deadman = .infinity; if case .heading = aim { aim = .rest; coasted = true } }
            var vd = CGVector.zero
            switch aim {
            case .rest: break
            case .heading(let d): vd = CGVector(dx: d.dx * speed, dy: d.dy * speed)
            case .point(let p, let stop):
                let dx = p.x - pos.x, dy = p.y - pos.y, dist = hypot(dx, dy)
                if stop {
                    if dist < 1.2, hypot(vel.dx, vel.dy) < 90 {
                        pos = p; vel = .zero; aim = .rest; arrived = true
                        lock.unlock(); postMove(p); continue
                    }
                    // Closing speed proportional to what is left: with the hand's mass that is a spring landing
                    // (damping ratio ≈ 0.67: it arrives with a few percent of overshoot and settles, like a wrist).
                    // Never slower than a crawl, so the last points do not take for ever.
                    let v = min(speed, max(70, dist * 14))
                    if dist > 0 { vd = CGVector(dx: dx / dist * v, dy: dy / dist * v) }
                } else {
                    // A point to pass through, not to stop at: close enough is there, and it keeps flying.
                    let r = max(8, speed * tau)
                    if dist < r || (dist < 3 * r && dist > lastDist) {
                        arrived = true
                        let s = max(1, hypot(vel.dx, vel.dy))
                        aim = .heading(CGVector(dx: vel.dx / s, dy: vel.dy / s)); deadman = t + 0.35
                        vd = vel
                    } else if dist > 0 { vd = CGVector(dx: dx / dist * speed, dy: dy / dist * speed) }
                    lastDist = dist
                }
            }
            let a = 1 - exp(-dt / tau)
            vel.dx += (vd.dx - vel.dx) * a; vel.dy += (vd.dy - vel.dy) * a
            var np = CGPoint(x: pos.x + vel.dx * dt, y: pos.y + vel.dy * dt)
            if let b = bounds {
                let x = min(max(np.x, b.minX + 1), b.maxX - 1), y = min(max(np.y, b.minY + 1), b.maxY - 1)
                if x != np.x { vel.dx = 0 }
                if y != np.y { vel.dy = 0 }
                if x != np.x || y != np.y {
                    np = CGPoint(x: x, y: y)
                    if case .heading = aim { aim = .rest; edge = true; arrived = true }
                }
            }
            let moved = hypot(np.x - pos.x, np.y - pos.y) > 0.01
            pos = np
            var scrolls: [(Int64, Int64, Int32, Int32)] = []
            // Play with the fingers up: watching, until the next phrase lands them again; or nobody steers any more.
            if pOn, pUp, !scrollOpen {
                if t > fDeadman { pOn = false; pUp = false; fDeadman = .infinity; fCoasted = true }
                else if t >= pNext { plot(t) }
            }
            if fWants || fLand {
                // Fingers landing ends whatever was still coasting, as a touch does.
                if momOn || momOpen { if momOpen { scrolls.append((0, 3, 0, 0)) }; momOn = false; momOpen = false }
                if fLand { fLand = false; if !scrollOpen, !fMay { fMay = true; fLanded = t; scrolls.append((128, 0, 0, 0)) } }
                if fWants, !scrollOpen {
                    scrollOpen = true; fMay = false; scrolls.append((1, 0, 0, 0)); fLo = .zero; fHi = .zero
                    fOrg = .zero; fSent = .zero; fNow = .zero; cP = .zero; cV = .zero; cT0 = t
                    mAmp = 0; mRoam = 0; mPh = 0; mHz = mHzT; mEll = mEllT; mAx = mAxT
                    fTouch += 1; fLanded = t; if gOn { gT0 = t }
                    pSubs = []; pOdo = []; pXY = .zero; pMaxW = 0; pMaxH = 0; pRecT = 0
                    // A touch that is not play's own knows nothing yet of what the thing gives.
                    if !pOn { pForget() }
                }
            }
            if scrollOpen {
                // Play: a stroke that has ended is part of where the fingers are; the next plot when it falls due
                // (before the last has ended); those under way are added up.
                var q = 0
                while q < pSubs.count {
                    if t >= pSubs[q].t0 + pSubs[q].dur { fOrg.x += pSubs[q].dx; fOrg.y += pSubs[q].dy; pSubs.remove(at: q) } else { q += 1 }
                }
                if pOn, !gOn, t >= pNext { plot(t) }
                if fActive || vOn || gOn || pOn || fLift || mAmpT > 0 || mRoamT > 0 { if !(vOn && vVT == .zero) || fLift { qLeft = 0 }; qOff = .zero }
                else if qLeft > 0, t >= qNext { qOff = qOff == .zero ? qWay : .zero; qLeft -= 1; qNext = t + Double.random(in: 0.016...0.042); if qLeft == 0 { qOff = .zero } }
                if vOn {
                    let e = 1 - exp(-dt / 0.05)
                    vV.dx += (vVT.dx - vV.dx) * e; vV.dy += (vVT.dy - vV.dy) * e
                    fOrg.x += vV.dx * dt; fOrg.y += vV.dy * dt
                    if vVT == .zero, hypot(vV.dx, vV.dy) < 4 { tremble(t, vV); vOn = false; vV = .zero }
                }
                var cx = Double(fOrg.x + qOff.x), cy = Double(fOrg.y + qOff.y)
                for sub in pSubs {
                    let u = max(0, (t - sub.t0) / sub.dur), m = u * u * u * (10 - 15 * u + 6 * u * u), b = sin(.pi * u)
                    cx += sub.dx * m + sub.bx * b * b; cy += sub.dy * m + sub.by * b * b
                }
                if fActive {
                    // Eased in and out (minimum jerk) so a change of direction is a turn, not a corner; a flick only
                    // eases in and leaves at twice its mean speed.
                    let u = min(1, max(0, (t - fT0) / fDur))
                    let s = fEven ? u : fFlick ? u * u : u * u * u * (10 - 15 * u + 6 * u * u)
                    let q = s * Double(fPath.count - 1), i0 = min(fPath.count - 2, Int(q)), fr = q - Double(i0)
                    cx += Double(fPath[i0].x) + Double(fPath[i0 + 1].x - fPath[i0].x) * fr
                    cy += Double(fPath[i0].y) + Double(fPath[i0 + 1].y - fPath[i0].y) * fr
                    if u >= 1 {
                        fActive = false
                        fOrg.x += fPath[fPath.count - 1].x; fOrg.y += fPath[fPath.count - 1].y
                        if fFlick { fLift = true } else { tremble(t, CGVector(dx: fPath[fPath.count - 1].x - fPath[max(0, fPath.count - 8)].x, dy: fPath[fPath.count - 1].y - fPath[max(0, fPath.count - 8)].y)) }
                    }
                } else if gOn {
                    // A heading: up to speed in a tenth of a second, then steady, until the next word.
                    let tg = max(0, t - gT0), s = tg - 0.08 * (1 - exp(-tg / 0.08))
                    if Double(hypot(gV.dx, gV.dy)) * s >= gMax { join(t); gCapped = true; cx = Double(fOrg.x); cy = Double(fOrg.y) }
                    else { cx += Double(gV.dx) * s; cy += Double(gV.dy) * s }
                }
                // What they keep doing about that place. Size, tempo, shape and axis ease towards what was asked, so
                // "bigger", "faster", "now in circles" have no seam; and no two cycles are quite alike. The tempo
                // drifts by about 6% (self-paced tapping near 2Hz varies by 5-10%); the size by about 7%, which is a
                // choice: nobody has a number for it.
                let k = 1 - exp(-dt / 0.15)
                mAmp += (mAmpT - mAmp) * k; mHz += (mHzT - mHz) * k; mEll += (mEllT - mEll) * k; mRoam += (mRoamT - mRoam) * k
                var da = (mAxT - mAx).truncatingRemainder(dividingBy: .pi) // a line's axis: half a turn is the same line
                if da > .pi / 2 { da -= .pi } else if da < -.pi / 2 { da += .pi }
                mAx += da * k
                if mAmp > 0.05 || mAmpT > 0 {
                    let size = 1 + 0.09 * sin(2 * .pi * 0.37 * t + mSeed[0]) + 0.045 * sin(2 * .pi * 0.83 * t + mSeed[1])
                    let tempo = 1 + 0.075 * sin(2 * .pi * 0.29 * t + mSeed[2]) + 0.04 * sin(2 * .pi * 0.71 * t + mSeed[3])
                    mPh += 2 * .pi * mHz * tempo * dt
                    let a = mAmp * size, along = a * sin(mPh), across = -a * mEll * cos(mPh)
                    cx += along * cos(mAx) - across * sin(mAx); cy += along * sin(mAx) + across * cos(mAx)
                }
                if mRoam > 0.05 || mRoamT > 0 {
                    // Two slow waves per axis at unrelated rates: about the pace of a person's doodling for its size.
                    let rt = t - fLanded
                    cx += mRoam * (0.62 * sin(2 * .pi * 0.30 * rt + mSeed[4]) + 0.38 * sin(2 * .pi * 0.85 * rt + mSeed[5]))
                    cy += mRoam * (0.62 * sin(2 * .pi * 0.37 * rt + mSeed[6]) + 0.38 * sin(2 * .pi * 0.95 * rt + mSeed[7]))
                }
                let left = carry(t).0
                cx += Double(left.dx); cy += Double(left.dy)
                let ix = Int32(cx.rounded() - Double(fSent.dx)), iy = Int32(cy.rounded() - Double(fSent.dy))
                fSent.dx += CGFloat(ix); fSent.dy += CGFloat(iy)
                if iy != 0 || ix != 0 { scrolls.append((2, 0, iy, ix)) }
                fNow = CGPoint(x: cx, y: cy)
                fLo = CGPoint(x: min(fLo.x, cx), y: min(fLo.y, cy)); fHi = CGPoint(x: max(fHi.x, cx), y: max(fHi.y, cy))
                pTravel += hypot(cx - Double(pXY.x), cy - Double(pXY.y)); pXY = fNow
                if pOdo.isEmpty || t - pOdo[pOdo.count - 1].t > 0.02 {
                    pOdo.append((t, pTravel, cx, cy))
                    if pOdo.count > 500 { pOdo.removeFirst(150) }
                }
                if t - fTraceT > 0.016 {
                    fTraceT = t; fTrace.append((t: t, x: cx, y: cy, n: fTouch))
                    if fTrace.count > 3000 { fTrace.removeFirst(600) }
                }
            }
            if scrollOpen || fMay, !fActive, !fLift, t > fDeadman { fLift = true; fCoasted = true }
            if fLift, !fActive {
                fLift = false; if !(pOn && pUp) { fDeadman = .infinity }
                if fMay { fMay = false; scrolls.append((8, 0, 0, 0)) } // came down and left without moving
                if scrollOpen {
                    scrollOpen = false; scrolls.append((4, 0, 0, 0))
                    // Fast enough as they leave, what they were moving coasts on. Whoever took the input back wants it still.
                    let v = blind != nil || taken ? .zero : fFlick ? fEndVel : leaving(t), coasts = hypot(v.dx, v.dy) > Hand.coastsFrom
                    if coasts { mom = v; momAcc = .zero; momOn = true; momOpen = false }
                    lifts.append(["t": t, "x": Double(fNow.x), "y": Double(fNow.y), "vx": Double(v.dx), "vy": Double(v.dy), "coasts": coasts, "n": fTouch])
                }
                fFlick = false; vOn = false; vV = .zero; vVT = .zero
                // The touch is over: nothing of it lives on into the next.
                gOn = false; mAmpT = 0; mRoamT = 0; mAmp = 0; mRoam = 0; cP = .zero; cV = .zero
                if !pUp { pOn = false }; pSubs = []
            } else if momOn {
                mom.dx *= exp(-dt / Hand.coastTau); mom.dy *= exp(-dt / Hand.coastTau)
                momAcc.dx += mom.dx * dt; momAcc.dy += mom.dy * dt
                let ix = Int32(momAcc.dx), iy = Int32(momAcc.dy)
                momAcc.dx -= Double(ix); momAcc.dy -= Double(iy)
                if hypot(mom.dx, mom.dy) < 40 { momOn = false; if momOpen { momOpen = false; scrolls.append((0, 3, 0, 0)) } }
                else if ix != 0 || iy != 0 { scrolls.append((0, momOpen ? 2 : 1, iy, ix)); momOpen = true }
            }
            lock.unlock()
            if moved { postMove(np) }
            for s in scrolls { postScroll(s.0, s.1, s.2, s.3, at: np) }
        }
    }

    /// `Button "7"`, or for a nameless leaf the nearest named thing around it; other apps say whose they are.
    func describe(_ el: AXUIElement?) -> (label: String, frame: CGRect?) {
        guard let el else { return ("nothing", nil) }
        let n = AXI.node(AXI.many(el, AXI.nodeAttrs), maxText: 60)
        var s = AXI.short(n)
        if AXI.label(n) == nil {
            var cur = el
            for _ in 0..<3 {
                guard let p = AXI.raw(cur, kAXParentAttribute), AXI.isElement(p) else { break }
                cur = p as! AXUIElement
                let pn = AXI.node(AXI.many(cur, AXI.nodeAttrs), maxText: 60)
                if AXI.label(pn) != nil { s += " in " + AXI.short(pn); break }
            }
        }
        let p = AXI.pid(el)
        if targetPid != 0, p != targetPid { s = "⟨\(NSRunningApplication(processIdentifier: p)?.localizedName ?? "pid \(p)"), not the app⟩ " + s }
        let f = (n["frame"] as? [Double]).map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) }
        return (s, f)
    }

    func readLive() {
        guard let path = livePath else { lock.lock(); blind = nil; lock.unlock(); return }
        var why: String? = nil, mv = false
        if let at = try? FileManager.default.attributesOfItem(atPath: path), let m = at[.modificationDate] as? Date,
           let d = FileManager.default.contents(atPath: path), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
            let age = Date().timeIntervalSince(m)
            if let e = o["stream_error"] as? String { why = "the capture stream died (\(e))" }
            else if age > 1.5 { why = String(format: "the recording ended, or its helper stopped, %.1fs ago", age) }
            else if (o["frames_total"] as? NSNumber)?.intValue == 0 { why = "the recording has not delivered a single image" }
            mv = (o["moving"] as? Bool) ?? false
            let box = { (k: String) -> CGRect? in
                guard let b = o[k] as? [String: Any], let x0 = (b["x0"] as? NSNumber)?.doubleValue, let x1 = (b["x1"] as? NSNumber)?.doubleValue, let y0 = (b["y0"] as? NSNumber)?.doubleValue, let y1 = (b["y1"] as? NSNumber)?.doubleValue else { return nil }
                return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
            }
            lock.lock(); seenA = box("anchored_screen"); seenE = box("changed_extent_screen"); lock.unlock()
            if let bins = o["motion"] as? [[Double]] {
                lock.lock(); pSee(bins, t0Mach: (o["t0_mach"] as? NSNumber)?.doubleValue ?? 0); lock.unlock()
            }
        } else { why = "the recording has no live reading" }
        lock.lock(); blind = why; screenMoving = mv; lock.unlock()
    }

    private func sense() {
        var lastP = CGPoint(x: -1e9, y: -1e9), lastT = 0.0, lastLive = 0.0, lastWin = 0.0
        while true {
            usleep(4000)
            let t = now()
            if t - lastLive > 0.045 { lastLive = t; if t < senseUntil { readLive() } }
            if t - lastWin > 0.03 { lastWin = t; if watching, t < senseUntil { lookAtWindows() } }
            lock.lock()
            let on = t < senseUntil, p = resting ? Hand.pointer() : pos
            lock.unlock()
            guard on else { continue }
            if hypot(p.x - lastP.x, p.y - lastP.y) < 1, t - lastT < 0.25 { continue }
            lastP = p; lastT = t
            let el = AXI.hit(p)
            lock.lock()
            let same = trail.last.map { s in (s.el == nil && el == nil) || (s.el != nil && el != nil && CFEqual(s.el!, el!)) } ?? false
            if same { trail[trail.count - 1].to = p; trail[trail.count - 1].t1 = t; trail[trail.count - 1].n += 1; lock.unlock(); continue }
            lock.unlock()
            let d = describe(el)
            lock.lock()
            trail.append(Seg(t0: t, t1: t, from: p, to: p, label: d.label, frame: d.frame, el: el, n: 1))
            if trail.count > 300 { trail.removeFirst(); dropped += 1 }
            lock.unlock()
        }
    }

    static func fr(_ f: CGRect?) -> Any { f.map { [AXI.r1($0.minX), AXI.r1($0.minY), AXI.r1($0.width), AXI.r1($0.height)] as [Double] } ?? NSNull() }

    /// What lies on the line the hand is flying, and how soon.
    func ahead(from p: CGPoint, dir: CGVector, speed v: Double) -> [[String: Any]] {
        var out: [[String: Any]] = []
        var cur = AXI.hit(p)
        var d = 6.0
        while d <= 600, out.count < 4 {
            let q = CGPoint(x: p.x + dir.dx * d, y: p.y + dir.dy * d)
            if let b = bounds, !b.contains(q) { out.append(["label": "the window's edge", "in_pt": d, "in_ms": d / max(1, v) * 1000]); break }
            let el = AXI.hit(q)
            let same = (cur == nil && el == nil) || (cur != nil && el != nil && CFEqual(cur!, el!))
            if !same {
                cur = el
                let de = describe(el)
                out.append(["label": de.label, "frame": Hand.fr(de.frame), "in_pt": d, "in_ms": d / max(1, v) * 1000])
            }
            d += 6
        }
        return out
    }

    enum Reach { case found(el: AXUIElement, name: String, frame: CGRect, ties: Int, exact: Bool, waited: Double), not(String, inSight: [String]?) }
    /// A thing by name, looked for until it is there to be touched: in sight, with nothing over it. What the last press
    /// opened takes a moment to arrive, so "it is not there" is only believed after `patience` seconds; and just after a
    /// press a name that only partly fits is not taken at once: the thing really called that may be on its way.
    func reach(_ q: String, role: String?, id: Bool, bounds b: CGRect, patience: Double, stop: () -> String?) -> Reach {
        let t0 = now(), fresh = t0 - downT < 1.5
        var last = Reach.not("there is no \(role ?? "thing") called \"\(q)\" in sight", inSight: nil)
        while true {
            if let why = stop() { return .not(why, inSight: nil) }
            let all = AXI.sight(pid: targetPid, bounds: b), waited = now() - t0
            if let hit = AXI.pick(all, q: q, role: role, id: id), hit.exact || !fresh || waited > min(0.45, patience) {
                let name = AXI.short(hit.node)
                if let f = AXI.frame(AXI.many(hit.el, [kAXPositionAttribute, kAXSizeAttribute])) {
                    // Reaching for it is looking at it: if something else would take the touch there, the hand does not go.
                    let c = CGPoint(x: min(max(f.midX, b.minX + 2), b.maxX - 2), y: min(max(f.midY, b.minY + 2), b.maxY - 2))
                    // (An app asked for the first time can take longer than the hit-test's patience: ask again before believing "nothing".)
                    var top = AXI.hit(c)
                    for _ in 0..<3 where top == nil { usleep(80000); top = AXI.hit(c) }
                    guard let top, !AXI.related(top, hit.el) else {
                        return .found(el: hit.el, name: name, frame: f, ties: hit.ties, exact: hit.exact, waited: waited)
                    }
                    last = .not("\(name) is there but not in sight: \(describe(top).label) is over it at \(Int(c.x)),\(Int(c.y))", inSight: nil)
                } else { last = .not("\(name) has no place on screen", inSight: nil) }
            } else if waited >= patience {
                var seen = Set<String>()
                let there = all.filter { AXI.pressable.contains($0.node["role"] as? String ?? "") }.map { AXI.short($0.node) }
                    .filter { seen.insert($0).inserted }.prefix(40).map { $0 }
                // The app may well have it, outside the window this session watches: that is another answer than "no such thing".
                let far = AXI.sight(pid: targetPid, bounds: .init(x: -1e5, y: -1e5, width: 2e5, height: 2e5))
                if let o = AXI.pick(far, q: q, role: role, id: id), o.exact, let f = o.node["frame"] as? [Double] {
                    return .not("\(AXI.short(o.node)) is at \(Int(f[0])),\(Int(f[1])) \(Int(f[2]))×\(Int(f[3])), outside what this session watches: end it and open one on that window (window:\"…\") or on a rect that holds both", inSight: there)
                }
                return .not("there is no \(role ?? "thing") called \"\(q)\" in sight" + (patience >= 0.3 ? String(format: " (looked for %.1fs)", waited) : ""), inSight: there)
            }
            if now() - t0 >= patience { return last }
            usleep(60000)
        }
    }
    /// The finger is about to go down here: what it is and how it is now. A disabled control is not pressed.
    func aboutToPress(_ el: AXUIElement?) -> (what: String, refuse: String?) {
        let d = describe(el), n = el.map { AXI.node(AXI.many($0, AXI.nodeAttrs), maxText: 80) } ?? [:]
        if n["enabled"] as? Bool == false, AXI.pressable.contains(n["role"] as? String ?? "") {
            return (d.label, "\(d.label) is disabled: not pressed")
        }
        lock.lock(); pressed = el; pressedNode = n; lock.unlock()
        return (d.label, nil)
    }
    /// What became of the thing pressed last: itself as it is now, or gone.
    func pressedNow() -> [String: Any] {
        lock.lock(); let el = pressed, was = pressedNode; lock.unlock()
        guard let el else { return ["ok": true, "known": false] }
        let v = AXI.many(el, AXI.nodeAttrs)
        // An app too busy to answer has not changed anything.
        if v.isEmpty, !AXI.isGone(el) { return ["ok": true, "known": false, "was": was] }
        return ["ok": true, "known": !was.isEmpty, "was": was, "gone": AXI.isGone(el), "now": AXI.node(v, maxText: 80)]
    }

    /// One wing: the moves in order, as one motion. Returns what was done, what was passed over, where it is now.
    func wing(_ c: [String: Any], pressAllowed: (CGPoint) -> String?, scrollAllowed: (CGPoint) -> String?) -> [String: Any] {
        let moves = c["moves"] as? [[String: Any]] ?? []
        let t0 = now()
        let coast = ((c["coast_ms"] as? NSNumber)?.doubleValue ?? 1500) / 1000
        let limit = t0 + ((c["max_ms"] as? NSNumber)?.doubleValue ?? 20000) / 1000
        lock.lock()
        targetPid = (c["pid"] as? NSNumber)?.int32Value ?? 0
        if let b = c["bounds"] as? [NSNumber], b.count == 4 { bounds = CGRect(x: b[0].doubleValue, y: b[1].doubleValue, width: b[2].doubleValue, height: b[3].doubleValue) } else { bounds = nil }
        livePath = c["live"] as? String
        if let f = c["ticks"] as? String, f != ticksPath { ticksPath = f; ticksRead = 0; ticks = [] } else if c["ticks"] == nil { ticksPath = nil }
        senseUntil = t0 + 60
        if (c["fresh"] as? Bool) == true { taken = false }
        let pid0 = targetPid
        // The eyes stay open between wings, so what came up while nobody was moving has its own moment too.
        known = Set((c["known"] as? [NSNumber])?.map(\.intValue) ?? Hand.windowsNow(pid0).map(\.n)); cameList.removeAll { known.contains($0.n) }; met = []
        watching = (c["end"] as? Bool) != true
        // A step's own pace is for that step; the words' pace stays.
        let pace0 = speed
        if let v = (c["pace"] as? NSNumber)?.doubleValue { speed = max(20, min(4000, v)) }
        defer { if c["pace"] != nil { lock.lock(); speed = pace0; lock.unlock() } }
        let wasTaken = taken
        if resting { pos = Hand.pointer() }
        deadman = .infinity; fDeadman = .infinity; edge = false; coasted = false
        if let v = (c["speed"] as? NSNumber)?.doubleValue { speed = max(20, min(4000, v)) }
        lock.unlock()
        readLive()
        start()

        var marks: [[String: Any]] = []
        var stopped: String? = wasTaken ? "the user took their input back (Esc ×6)" : nil
        var inSight: [String]? = nil
        var thing: AXUIElement? = nil, thingName = ""
        var done = 0
        var reached = "", came: Came? = nil, late: Late? = nil, lates: [[String: Any]] = [], place: (el: AXUIElement?, label: String, frame: CGRect?, t: Double, p: CGPoint)? = nil, landedT = 0.0
        func locked<T>(_ f: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return f() }
        func set(_ a: Aim) { locked { if resting { pos = Hand.pointer() }; aim = a; arrived = false; edge = false; lastDist = .infinity; deadman = .infinity } }
        func inside(_ p: CGPoint) -> CGPoint {
            guard let b = bounds else { return p }
            return CGPoint(x: min(max(p.x, b.minX + 2), b.maxX - 2), y: min(max(p.y, b.minY + 2), b.maxY - 2))
        }
        /// nil when `cond` came true; otherwise why it did not.
        func wait(_ seconds: Double, _ cond: () -> Bool) -> String? {
            let end = min(limit, now() + seconds)
            while true {
                if locked({ taken }) { return "the user took their input back (Esc ×6)" }
                if let b = locked({ blind }) { return "the eye went blind: \(b)" }
                if cond() { return nil }
                if now() > end { return now() >= limit ? "the wing ran out of time" : "it did not get there" }
                usleep(3000)
            }
        }
        /// Fingers on the trackpad or a button held: something is being pulled.
        func pulling() -> Bool { !buttons.all.isEmpty || locked { scrollOpen || fMay } }
        /// The same wait with the eyes open: what comes up ends it.
        func watch(_ seconds: Double, _ cond: () -> Bool) -> String? {
            let r = wait(seconds) {
                if let s = locked({ stranger(busy: !buttons.all.isEmpty || scrollOpen) }) { came = s; return true }
                return cond()
            }
            return came != nil ? "something came up" : r
        }
        /// Before a move that acts.
        func clear() -> String? {
            if let s = surprise(busy: pulling()) { came = s; return "something came up" }
            return nil
        }
        func halt() {
            locked { if case .heading = aim { aim = .rest }; deadman = .infinity }
            _ = wait(0.7) { locked { hypot(vel.dx, vel.dy) < 3 } }
        }
        func here() -> CGPoint { locked { resting ? Hand.pointer() : pos } }
        func mark(_ i: Int, _ k: String, _ wall0: Double, _ what: String) {
            let p = here()
            marks.append(["i": i, "k": k, "t": now(), "down": downT, "wall0": wall0, "wall1": Date().timeIntervalSince1970, "x": p.x, "y": p.y, "what": what])
        }
        func stopsAfter(_ i: Int) -> Bool {
            guard i + 1 < moves.count, let k = moves[i + 1]["k"] as? String else { return true }
            return !["to", "thing", "dir", "speed"].contains(k)
        }
        func fly(to p: CGPoint, stop: Bool) -> String? {
            let from = here(), q = inside(p)
            set(.point(q, stop: stop))
            // A place has no name to hold the hand to: what is there as it sets off is what whoever steers had seen.
            // Once the hand is over it, a change may be the thing's own answer to the pointer (a row that shows its
            // buttons): then it only counts when one control has taken the place of another.
            let first = stop && buttons.all.isEmpty ? AXI.hit(q) : nil, d0 = first.map(describe), role0 = first.flatMap { AXI.text(AXI.raw($0, kAXRoleAttribute)) } ?? ""
            place = first == nil ? nil : (first, d0!.label, d0!.frame, now(), q)
            var lastLook = now(), before = from
            let r = watch(hypot(q.x - from.x, q.y - from.y) / max(20, speed) * 4 + 2) {
                if let pl = place, late == nil, now() - lastLook > 0.03 {
                    lastLook = now()
                    let h = here(), top = AXI.hit(q)
                    defer { before = h }
                    if let top, !CFEqual(top, pl.el!), !AXI.related(top, pl.el!), !AXI.related(pl.el!, top) {
                        let d = describe(top), swapped = AXI.pressable.contains(role0) && AXI.pressable.contains(AXI.text(AXI.raw(top, kAXRoleAttribute)) ?? "")
                        if d.label != pl.label, swapped || !(d.frame?.contains(before) ?? false) {
                            let f = pl.frame ?? .zero, away = hypot(q.x - h.x, q.y - h.y)
                            late = Late(wasLabel: pl.label, wasFrame: pl.frame, wasFor: now() - pl.t, how: AXI.isGone(pl.el!) ? "gone" : (Win.frameOf(pl.el!) ?? f).contains(q) ? "covered" : "moved", nowAt: Win.frameOf(pl.el!),
                                        cameLabel: d.label, cameFrame: d.frame, landIn: landing(away, within: max(2, min(f.width, f.height) / 2)), away: away, v: locked { hypot(vel.dx, vel.dy) }, t: now())
                        }
                    }
                }
                return locked { arrived }
            }
            landedT = now()
            return r
        }
        /// A thing by name, wherever the app has it, and its frame when it can be touched where it is.
        func named(_ g: [String: Any], anywhere: Bool = false) -> AXUIElement? {
            let q = g["q"] as? String ?? "", room = anywhere ? CGRect(x: -1e5, y: -1e5, width: 2e5, height: 2e5) : bounds ?? .infinite
            return AXI.pick(AXI.sight(pid: targetPid, bounds: room), q: q, role: g["role"] as? String, id: (g["id"] as? Bool) == true).flatMap { !anywhere || $0.exact || g["id"] != nil ? $0.el : nil }
        }
        func touchable(_ el: AXUIElement) -> CGRect? {
            guard let b = bounds, let f = Win.frameOf(el), b.contains(CGPoint(x: f.midX, y: f.midY)), let top = AXI.hit(CGPoint(x: f.midX, y: f.midY)), AXI.related(top, el) else { return nil }
            return f
        }
        /// Goes on until what was asked for is so: a thing says a value or has a size, comes into sight or leaves it, the
        /// app ticks, or there is no more to get. It looks the whole way, slows as it gets near, brakes, lets the thing
        /// come to rest and looks again: what it reports is how things are, not what it meant to do.
        func pursue(_ g: [String: Any], _ c: Carrier) -> String? {
            let q = g["q"] as? String ?? "", attr = g["attr"] as? String ?? "value", op = g["op"] as? String ?? "", goal = g["val"] as? String ?? "", seen = g["seen"] as? String
            let tEnd = min(limit, now() + ((g["ms"] as? NSNumber).map { max(0.2, $0.doubleValue / 1000) } ?? 12)), t0 = now()
            func number(_ s: String) -> Double? { Double(s) ?? Double(s.prefix { "0123456789.-".contains($0) }) }
            func far(_ s: Double) -> String { "\(Int(abs(s).rounded()))pt \(s < 0 ? "back" : "on")" }
            /// Keeps going at `pace(…)` until `hit`, looked for every `each` seconds; then brakes. "" = there.
            func cruise(_ pace: Double, _ each: Double, slow: (() -> Double)? = nil, _ hit: () -> Bool) -> String {
                var last = 0.0, got = false, wall = false
                c.go(pace)
                let r = watch(max(0.05, tEnd - now())) {
                    if c.room() < 2 { wall = true; return true }
                    if now() - last >= each { last = now(); if hit() { got = true; return true }; if let slow { c.go(slow()) } }
                    return false
                }
                c.halt()
                if came != nil { return r ?? "something came up" }
                return got ? "" : wall ? "edge" : r?.hasPrefix("it did not") == true || now() >= tEnd ? "time" : r ?? "time"
            }
            func why(_ r: String, _ still: String) -> String {
                r == "edge" ? "\(still), and \(c.edge) after \(far(c.at()))" : r == "time" ? "\(still) after \(far(c.at())), \(String(format: "%.1f", now() - t0))s" : r
            }

            // ---- until the app ticks under the fingers
            if let n = (g["tick"] as? NSNumber)?.intValue {
                guard ticksPath != nil else { return "ticks cannot be felt here: they are heard by the probe inside the app, which is not in it" }
                locked { feel() }
                let from = locked { ticks.count }
                let r = cruise(min(c.top, 240), 0.008) { locked { feel(); return ticks.count - from >= n } }
                let felt = locked { ticks.count - from }
                if came != nil { return r }
                guard r == "" else { return why(r, felt == 0 ? "it did not tick" : "it ticked \(felt)× of \(n)") }
                let s = c.was(locked { ticks[from + n - 1] })
                reached = "\(n == 1 ? "it ticked" : "tick \(n) came") \(far(s)); \(c.what) stopped \(Int(abs(c.at() - s).rounded()))pt past it"
                return nil
            }
            // ---- until it gives no more: what the screen does for a point of travel has all but gone
            if g["end"] != nil {
                guard livePath != nil else { return "there is no recording to see by" }
                let quiet = locked { pSight.filter { $0.t > t0 - 0.7 && $0.t <= t0 } }, own = quiet.isEmpty ? 0 : quiet.reduce(0) { $0 + $1.sum } / 0.7
                var hist: [(t: Double, s: Double)] = [], best = 0.0, good = 0.0, all = 0.0, over = false
                func along(_ t: Double) -> Double { hist.last { $0.t <= t }?.s ?? 0 }
                let r = cruise(min(c.top, 380), 0.03) {
                    hist.append((now(), c.at()))
                    let (t, gave) = locked { () -> (Double, Double) in
                        let t = pSight.last?.t ?? 0
                        return (t, pSight.reversed().prefix { $0.t > t - 0.3 && $0.t > t0 }.reduce(0) { $0 + $1.sum } - own * 0.3)
                    }
                    let d = along(t - 0.07) - along(t - 0.37)
                    guard d >= 20 else { return false }
                    all = max(all, gave)
                    let rate = max(0, gave) / d
                    if rate > best { best = rate }
                    if rate >= 0.3 * best { good = along(t - 0.07) }
                    if all < 0.004 { return c.at() >= 160 }
                    over = rate < 0.12 * best && c.at() - good >= 60
                    return over
                }
                if came != nil { return r }
                if r == "", !over { return "nothing follows \(c.what) here: the screen did not change in \(far(c.at()))" }
                guard r == "" else { return why(r, "it still gave") }
                reached = "it gives no more from about \(far(good)); \(c.what) went \(far(c.at()))"
                return nil
            }
            // ---- until a thing is in sight, or out of it
            if op.isEmpty {
                var el = named(g, anywhere: true), hadIt = el.flatMap(touchable) != nil, lastFind = now()
                let gone = g["gone"] != nil, name = el.map(AXI.summary) ?? "\"\(q)\""
                if gone != hadIt { reached = gone ? "\(name) was not in sight to begin with" : "\(name) was in sight already"; return nil }
                func look() -> Bool {
                    if el == nil || Win.frameOf(el!) == nil, now() - lastFind > 0.12 { el = named(g, anywhere: true); lastFind = now() }
                    hadIt = el.flatMap(touchable) != nil
                    return hadIt != gone
                }
                let r = cruise(min(c.top, 340), 0.05, look)
                if came != nil { return r }
                guard r == "" else { return why(r, "\(name) \(gone ? "is still in sight" : "did not come into sight")") }
                let s = c.at()
                _ = wait(0.25) { false }
                reached = "\(el.map(AXI.summary) ?? name) \(gone ? "went out of sight" : "came into sight") \(far(s))\(look() ? "" : gone ? ", and is back now that \(c.what) stopped" : ", and is gone again now that \(c.what) stopped")"
                return nil
            }
            // ---- until a thing says it, or is that large
            var el: AXUIElement? = nil, name = seen == "a" ? "what hangs from the top edge" : "all that changed on screen"
            if seen == nil {
                guard let hit = AXI.pick(AXI.sight(pid: targetPid, bounds: bounds ?? .infinite), q: q, role: g["role"] as? String, id: (g["id"] as? Bool) == true) else { return "there is no thing called \"\(q)\" in sight to go by" }
                el = hit.el; name = AXI.short(hit.node).components(separatedBy: " \"").first.map { "\($0) \"\(q)\"" } ?? q
            } else if livePath == nil { return "there is no recording to see by" }
            func side(_ f: CGRect) -> String { String(AXI.r1(["x": f.minX, "y": f.minY, "w": f.width, "h": f.height][attr] ?? 0)) }
            let says: () -> String = { [self] in
                if let seen { readLive(); return side(locked { seen == "a" ? seenA : seenE } ?? .zero) }
                if attr == "value" { return AXI.text(AXI.raw(el!, kAXValueAttribute), max: 80) ?? "" }
                return Win.frameOf(el!).map(side) ?? ""
            }
            let each = seen == nil ? 0.012 : 0.045
            /// What it says once it has stopped changing: the app answers a moment after the hand, a spring later still.
            func settled(_ most: Double = 0.9) -> String {
                var last = says(), since = now(), end = now() + most
                if now() > tEnd { end = now() + 0.1 }
                while now() - since < (seen == nil ? 0.05 : 0.14), now() < end { usleep(seen == nil ? 12000 : 45000); let v = says(); if v != last { last = v; since = now() } }
                return last
            }
            let want = number(goal), v0 = settled()
            // "Slider "Volume"" says; "the height of Group "Notch"" is.
            if attr != "value" { name = "the \(["x": "left edge", "y": "top edge", "w": "width", "h": "height"][attr] ?? attr) of \(name)" }
            let verb = attr == "value" ? "says" : "is"
            mind = (name, says)
            func holds(_ s: String) -> Bool {
                guard let v = number(s), let want else { return s.lowercased() == goal.lowercased() }
                switch op { case ">=": return v >= want; case "<=": return v <= want; case ">": return v > want; case "<": return v < want; default: return abs(v - want) <= 1e-9 }
            }
            func told(_ v: String) { reached = "\(name) \(verb) \(v) (from \(v0)), \(c.what) \(far(c.at()))\(c.strokes() > 1 ? " in \(c.strokes()) strokes" : "")" }
            if holds(v0) { told(v0); return nil }
            if op != "=" || want == nil {
                for round in 0..<4 {
                    var v = says(), hist = [(s: c.at(), v: number(v), t: now())], moved = c.at(), gave = v
                    let r = cruise(round == 0 ? min(c.top, 520) : 90, each, slow: { [self] in
                        // What it has given lately for a point says how much further it is: slower as that runs out.
                        guard round == 0, let want, let y = number(v), let a = hist.last(where: { $0.s <= c.at() - 25 }), let y0 = a.v, abs(y - y0) > 1e-9 else { return round == 0 ? min(c.top, 520) : 90 }
                        // What is seen now is what the fingers did a moment ago; the rest is on its way already.
                        let late = seen == nil ? 0.05 : 0.12, then = hist.last { $0.t <= now() - late }?.s ?? 0
                        let left = (want - y) / ((y - y0) / (c.at() - a.s)) - (c.at() - then)
                        return min(c.top, 520, max(70, left * 6))
                    }) {
                        v = says(); hist.append((c.at(), number(v), now()))
                        if v != gave { gave = v; moved = c.at() }
                        return holds(v) || abs(c.at() - moved) > c.dead
                    }
                    if came != nil { told(says()); return r }
                    let s = settled()
                    if holds(s) { told(s); return nil }
                    if r == "", !holds(v) { return "\(name) \(s == v0 ? "does not follow: it still \(verb) \(s)" : "stops at \(s): it no longer follows") after \(far(c.at()))" }
                    // It was there and fell back when the pull stopped: a little further, slowly.
                    if r == "" { continue }
                    if r == "edge", let again = c.again { if let no = again({ settled() }) { return no }; continue }
                    return why(r, "\(name) \(verb) \(s)")
                }
                return "\(name) \(verb) \(says()) at rest: it does not stay \(op) \(goal)"
            }
            // An exact value: a little to see what it gives, then the rest by that, then corrections, until it is as close
            // as a point allows. A thing that goes in steps (a row, a detent) is brought to the middle of its step: let go
            // at the edge of one, it may fall to the next.
            var at = 0.0, v = number(v0) ?? 0, gain = 0.0, hop = c.first, dead = 0.0, best = Double.infinity
            // Where it went from one value to another, and how unsure that place is: it is seen a little late, which is
            // nothing for fingers that creep and a good part of a step for fingers that run.
            // A thing at rest stands in the middle of its step, so the place it sets off from is known too (`by` 0).
            var shown = v, edges: [(s: Double, mid: Double, by: Double, off: Double)] = [(0, v, 0, 4)]
            func turn(_ y: Double, _ t: Double) {
                guard abs(y - shown) > 1e-9 else { return }
                let s = c.was(t), pace = abs(s - c.was(t - 0.03)) / 0.03
                edges.append((s, (shown + y) / 2, abs(y - shown), 1.5 + pace * 0.025)); shown = y
            }
            /// Where the middle of the wanted step is, and how wide the steps are: the straight line through the edges seen
            /// so far, the sure ones weighing more.
            func middle() -> (s: Double, w: Double)? {
                guard let want, let unit = edges.map(\.by).filter({ $0 > 0 }).min() else { return nil }
                var W = 0.0, X = 0.0, Y = 0.0, XX = 0.0, XY = 0.0
                for e in edges { let w = 1 / (e.off * e.off), x = e.mid / unit; W += w; X += w * x; Y += w * e.s; XX += w * x * x; XY += w * x * e.s }
                let d = W * XX - X * X
                guard edges.count > 1, d > 1e-9 * W * W else { return nil }
                let w = (W * XY - X * Y) / d, from = (Y - w * X) / W
                return abs(w) >= 8 && abs(w) < 200 ? (from + w * want / unit, abs(w)) : nil
            }
            for _ in 0..<26 {
                if now() > tEnd { break }
                if hop > 0, c.room() < hop {
                    hop = c.room()
                    if hop < 2 {
                        guard let again = c.again else { return "\(name) \(verb) \(says()): \(c.edge)" }
                        if let no = again({ settled() }) { return no }
                        at = c.at(); v = number(settled()) ?? v; shown = v; edges = [(at, v, 0, 4)]; hop = gain == 0 ? c.first : (want! - v) / gain
                        continue
                    }
                }
                if let r = c.hop(hop, max(0.1, tEnd - now()), { [self] in turn(number(says()) ?? shown, now() - 0.012) }) { c.halt(); return r }
                let s = settled(), nv = number(s) ?? v, now0 = c.at(), step = now0 - at
                turn(nv, now())
                let mid = middle()
                if let want, abs(nv - want) <= max(1e-6, 0.55 * abs(gain)) || (want == want.rounded() && nv.rounded() == want && abs(nv - want) <= 0.5 && abs(gain) >= 0.2) {
                    if let mid, abs(mid.s - now0) > mid.w * 0.12, abs(mid.s - now0) < mid.w {
                        if let r = c.hop(mid.s - now0, 1, {}), came != nil { return r }
                        if number(settled()) != nv { _ = c.hop(now0 - mid.s, 1, {}) }
                    }
                    told(settled()); return nil
                }
                if abs(nv - v) > 1e-9, abs(step) > 0.5 { gain = (nv - v) / step; dead = 0 } else { dead += abs(step) }
                // In steps the last one says little by itself: all of the way so far does.
                if let v00 = number(v0), abs(gain) < 0.2, gain != 0, nv == nv.rounded(), v00 == v00.rounded(), abs(now0) > 30, abs(nv - v00) >= 1 { gain = (nv - v00) / now0 }
                if abs(step) < 0.5, abs(hop) >= 1 { return "\(name) \(verb) \(s): \(c.edge)" }
                if gain == 0, dead >= c.dead { return "\(name) does not follow: it still \(verb) \(s) after \(far(now0))" }
                if gain != 0, dead >= max(40, c.dead * 0.75) { return "\(name) stops at \(s): it no longer follows" }
                at = now0; v = nv
                let left = mid.map { $0.s - now0 }.flatMap { abs($0) >= 3 ? $0 : nil } ?? (gain == 0 ? 24 : ((want ?? v) - v) / gain)
                if gain != 0, abs(left) < 0.6 || abs(abs(left) - best) < 0.05 && abs(left) < 2 { told(s); return nil } // the nearest it goes
                best = min(best, abs(left)); hop = max(-600, min(600, left))
                // Several steps off, the first reach stops a little short of the middle, as people's do: what is left is
                // a small move on, not one back over a step already passed.
                if let mid, abs(hop) > 2 * mid.w { hop -= 0.3 * mid.w * (hop < 0 ? -1 : 1) }
            }
            return "\(name) \(verb) \(says()), not \(goal): it could not be brought there"
        }
        /// The hand with the button down, as what carries a goal.
        func byHand(_ d: CGVector) -> Carrier {
            let start = here(), pace0 = locked { speed }
            func at() -> Double { let h = here(); return (h.x - start.x) * d.dx + (h.y - start.y) * d.dy }
            func room() -> Double {
                guard let b = bounds else { return 1e9 }
                let h = here(), x = d.dx > 0.01 ? (b.maxX - 2 - h.x) / d.dx : d.dx < -0.01 ? (h.x - b.minX - 2) / -d.dx : 1e9, y = d.dy > 0.01 ? (b.maxY - 2 - h.y) / d.dy : d.dy < -0.01 ? (h.y - b.minY - 2) / -d.dy : 1e9
                return max(0, min(x, y))
            }
            return Carrier(what: "the hand", edge: "the hand is at the window's edge", top: pace0, dead: 80, first: 12, at: at, was: { _ in at() }, room: room,
                go: { [self] v in locked { speed = v }; if case .heading = locked({ aim }) {} else { set(.heading(d)) } },
                hop: { [self] x, most, see in
                    let from = here(), t = inside(CGPoint(x: from.x + d.dx * x, y: from.y + d.dy * x))
                    set(.point(t, stop: true))
                    return watch(max(0.1, min(most, abs(x) / max(20, pace0) * 4 + 2))) { see(); return locked { arrived } }
                },
                halt: { [self] in halt(); locked { speed = pace0 } }, strokes: { 1 }, again: nil)
        }
        /// Two fingers on the trackpad as what carries a goal. They land with the first of it and stay down after it. A
        /// trackpad ends, and then they come up at rest and land again, as long as the thing keeps what it was given.
        func byFingers(_ way: CGVector) -> Carrier {
            let sg = Hand.natural ? 1.0 : -1.0, d = CGVector(dx: way.dx * sg, dy: way.dy * sg), pace0 = locked { speed }
            func along(_ p: CGPoint) -> Double { Double(p.x * d.dx + p.y * d.dy) }
            var base = 0.0, from = locked { scrollOpen ? along(fNow) : 0 }, n = 1
            func at() -> Double { locked { base + (scrollOpen ? along(fNow) - from : 0) } }
            /// The fingers stop whatever they kept doing: this is all they do now.
            func only() { join(now()); mAmpT = 0; mRoamT = 0; pOn = false; pUp = false; fLift = false; fDeadman = .infinity; fCoasted = false }
            return Carrier(what: "the fingers", edge: "the fingers are at the trackpad's edge", top: pace0, dead: 130, first: 18, at: at,
                was: { [self] t in locked { base + along(fingersAt(t)) - from } }, room: { [self] in locked { padRoom(d) } },
                go: { [self] v in locked { if !vOn { only() }; vVT = CGVector(dx: d.dx * v, dy: d.dy * v); vOn = true } },
                hop: { [self] x, most, see in
                    let dur = max(0.12, 150 / max(20, pace0) * pow(abs(x) / 100, 0.65) * Double.random(in: 0.9...1.15))
                    locked { only(); fPath = [.zero, CGPoint(x: d.dx * x, y: d.dy * x)]; fEven = false; fFlick = false; fT0 = now(); fDur = dur; fActive = true }
                    var last = 0.0
                    return watch(min(most, dur + 0.5)) { if now() - last > 0.012 { last = now(); see() }; return locked { !fActive } }
                },
                halt: { [self] in locked { vVT = .zero }; _ = wait(0.5) { locked { !vOn } } }, strokes: { n },
                again: { [self] settled in
                    // Up at rest, so that nothing coasts, and down again a moment later.
                    _ = wait(0.3) { locked { !trembling } }
                    let before = settled(), end = at()
                    base = end; from = 0
                    locked { fLift = true }
                    _ = wait(0.15) { locked { !scrollOpen } }
                    usleep(170_000)
                    let after = settled()
                    if let b = Double(before), let a = Double(after), abs(a - b) > max(1.01, abs(b) * 0.12) { return "one touch is as far as it goes: \(before) at the trackpad's edge, \(Int(end))pt on, and \(after) once let go" }
                    n += 1
                    return nil
                })
        }
        /// Scrolls until a thing is in sight (it can be touched where it is), and a little further so it is not at the edge.
        func scrollTo(_ way: CGVector, _ g: [String: Any]) -> String? {
            let q = g["q"] as? String ?? "", p = here(), rate = max(500, min(2600, speed * 1.8))
            func find() -> AXUIElement? { named(g, anywhere: true) }
            var el = find(), sent = 0.0, lastMoved = 0.0, lastF = el.flatMap(Win.frameOf), open = false, acc = CGVector.zero, more = 0.0, t = now(), lastLook = 0.0, lastFind = now(), why: String? = nil, worse = 0, slow = 1.0
            if let el, touchable(el) != nil { reached = "\(AXI.summary(el)) was in sight already"; return nil }
            let t1 = t, tEnd = min(limit, t + ((g["ms"] as? NSNumber).map { $0.doubleValue / 1000 } ?? 12))
            func far(_ f: CGRect) -> Double { abs((f.midX - p.x) * abs(way.dx)) + abs((f.midY - p.y) * abs(way.dy)) }
            postScroll(1, 0, 0, 0, at: p); open = true; usleep(8000)
            while true {
                if locked({ taken }) { why = "the user took their input back (Esc ×6)"; break }
                if let b = locked({ blind }) { why = "the eye went blind: \(b)"; break }
                if let s = locked({ stranger(busy: true) }) { came = s; why = "something came up"; break }
                let n = now(), dt = min(0.05, n - t); t = n
                let v = rate * min(1, (n - t1) / 0.18) * (more > 0 ? 0.45 : slow), step = v * dt
                sent += step
                acc.dx += way.dx * step; acc.dy += way.dy * step
                let ix = Int32(acc.dx.rounded(.towardZero)), iy = Int32(acc.dy.rounded(.towardZero))
                acc.dx -= Double(ix); acc.dy -= Double(iy)
                if ix != 0 || iy != 0 { postScroll(2, 0, iy, ix, at: p) }
                if more > 0 { more -= step; if more <= 0 { break } }
                else if n - lastLook > 0.045 {
                    lastLook = n
                    if el == nil, n - lastFind > 0.15 { el = find(); lastFind = now() }
                    if let e = el {
                        if let f = touchable(e) { more = max(1, (way.dy != 0 ? f.height : f.width) * 1.5); continue }
                        let f = Win.frameOf(e)
                        if f == nil { el = nil } else if let f, let l = lastF {
                            if abs(f.midX - l.midX) + abs(f.midY - l.midY) > 0.5 { lastMoved = sent; worse = far(f) > far(l) + 1 ? worse + 1 : 0 }
                            if worse >= 4 { why = "\(AXI.summary(e)) is the other way: it goes further off"; break }
                        }
                        lastF = f
                        // It is seen coming: slower as it gets near, or it would be past before it is looked at.
                        if let f, let b = bounds { let out = max(0, far(f) - (way.dy != 0 ? b.height : b.width) * 0.2); slow = max(0.25, min(1, out * 5 / rate)) }
                    }
                    if locked({ screenMoving }), el == nil { lastMoved = sent }
                    if sent - lastMoved > max(260, rate * 0.4) { why = lastMoved == 0 ? "nothing moves here: \(Int(sent))px were scrolled and \(q) is not in sight" : "it is at its end after \(Int(lastMoved))px and \(q) is not in sight"; break }
                }
                if n > tEnd { why = "\(q) did not come into sight in \(Int(sent))px"; break }
                usleep(8000)
            }
            if open { postScroll(4, 0, 0, 0, at: p) }
            if why == nil, let e = el { reached = "\(AXI.summary(e)) came into sight after \(Int(sent))px" }
            return why
        }

        /// Nothing changed on screen since then but what changes by itself (lock held).
        func unmoved(since from: Double) -> Bool {
            let own = pSight.filter { $0.t > from - 0.7 && $0.t <= from }.reduce(0) { $0 + $1.sum } / 0.7
            let seen = pSight.filter { $0.t > from }
            return seen.reduce(0) { $0 + $1.sum } - own * ((seen.last?.t ?? from) - from) * 1.5 < 0.002
        }
        /// What the goal of this very touch says now.
        func minded() -> String? { mindTouch == locked({ fTouch }) ? mind?.says() : nil }
        /// The fingers are off: what the thing does now is its own. Watched until it is at rest, and what the last goal
        /// went by is read again, because where it ends up is what the touch came to.
        func letGo(_ i: Int, _ wall0: Double, was: String?) -> String? {
            guard livePath != nil else { return nil }
            var still = now() + 0.1
            let r = watch(1.8) { if locked({ screenMoving || momOn }) { still = now() }; return now() - still > 0.12 }
            if came != nil { return r }
            if let mind, let was {
                let v = mind.says()
                mark(i, "after", wall0, v == was ? "\(mind.name) \(mind.name.hasPrefix("the ") ? "is still" : "still says") \(v)" : "\(mind.name) went from \(was) to \(v)")
            }
            return nil
        }
        var skip = 0
        loop: for (i, m) in moves.enumerated() {
            if locked({ taken }) { stopped = "the user took their input back (Esc ×6)"; break loop }
            guard let k = m["k"] as? String else { continue }
            if skip > 0 { skip -= 1; done = i + 1; continue }
            let f = { (key: String, def: Double) -> Double in (m[key] as? NSNumber)?.doubleValue ?? def }
            let wall0 = Date().timeIntervalSince1970
            if let b = locked({ blind }) { stopped = "the eye went blind: \(b)"; break }
            if now() > limit { stopped = "the wing ran out of time"; break }
            // Two fingers resting on the trackpad stay there through waits; anything else the hand does lifts them.
            if !["fingers", "scroll", "lift", "rest", "settle", "speed"].contains(k), locked({ scrollOpen || fMay }) {
                locked { fLift = true }
                _ = wait(0.1) { locked { !scrollOpen } }
                mark(i, "lift", wall0, "the fingers came off for \(k)")
            }
            // What came up since whoever steers last heard of the app, and is not what they are asking for by name.
            if ["to", "dir", "tap", "down", "scroll", "fingers"].contains(k), let why = clear() { stopped = why; break loop }
            switch k {
            case "speed": locked { speed = max(20, min(4000, f("v", 700))) }
            case "to":
                thing = nil; late = nil
                if let why = fly(to: CGPoint(x: f("x", here().x), y: f("y", here().y)), stop: stopsAfter(i)) { stopped = why; break loop }
            case "dir":
                thing = nil
                let deg = f("deg", 0) * .pi / 180
                let d = CGVector(dx: cos(deg), dy: sin(deg))
                if let dist = (m["dist"] as? NSNumber)?.doubleValue {
                    let p = here()
                    if let why = fly(to: CGPoint(x: p.x + d.dx * dist, y: p.y + d.dy * dist), stop: stopsAfter(i)) { stopped = why; break loop }
                } else if let g = m["goal"] as? [String: Any] {
                    if let why = pursue(g, byHand(d)) { stopped = why; break loop }
                    mark(i, "goal", wall0, reached)
                } else { set(.heading(d)) }
            case "thing":
                guard let b = bounds, targetPid != 0 else { stopped = "no app to look for things in"; break loop }
                let q = m["q"] as? String ?? ""
                let r = reach(q, role: m["role"] as? String, id: (m["id"] as? Bool) == true, bounds: b,
                              patience: min(f("patience_ms", 1500) / 1000, max(0, limit - now()))) {
                    if locked({ taken }) { return "the user took their input back (Esc ×6)" }
                    if let b = locked({ blind }) { return "the eye went blind: \(b)" }
                    // Something else came instead of what is being looked for: no use in waiting on. (A moment, for the thing may be in it.)
                    if let s = locked({ stranger(busy: !buttons.all.isEmpty) }), now() - s.t > 0.35 { came = s; return "something came up" }
                    return nil
                }
                guard case .found(let el, let name, var fr0, let ties, let exact, let waited) = r else {
                    if case .not(let why, let there) = r { stopped = why; inSight = there }
                    break loop
                }
                thing = el; thingName = name; late = nil; place = nil
                // A name that only partly fits ("Save" in "Nothing was saved.") is not somebody naming what came.
                lookAtWindows(); if exact { meet(el) }
                if let why = clear() { stopped = why; break loop }
                if waited > 0.25 { mark(i, "note", wall0, String(format: "waited %.0fms for \(name) to be there", waited * 1000)) }
                if !exact, (m["id"] as? Bool) != true { mark(i, "note", wall0, "nothing is called exactly \"\(q)\": went to \(name)") }
                let c0 = inside(CGPoint(x: fr0.midX, y: fr0.midY))
                let stop = stopsAfter(i)
                let from = here()
                set(.point(c0, stop: stop))
                var lastLook = now(), gone = false, setOff = now(), coveredAt = 0.0
                /// It is not where the hand was going any more: would a person still have landed there, and on what?
                func missed(_ how: String, _ old: CGRect, _ nowAt: CGRect?, _ top: AXUIElement?) {
                    let h = here(), c = inside(CGPoint(x: old.midX, y: old.midY)), away = hypot(c.x - h.x, c.y - h.y), in0 = landing(away, within: max(2, min(old.width, old.height) / 2))
                    if let l = late, l.landIn <= in0 { return } // the one that came latest is the one that counts
                    let d = describe(top)
                    late = Late(wasLabel: name, wasFrame: old, wasFor: now() - setOff, how: how, nowAt: nowAt, cameLabel: d.label, cameFrame: d.frame, landIn: in0, away: away, v: locked { hypot(vel.dx, vel.dy) }, t: now())
                }
                let why = watch(hypot(c0.x - from.x, c0.y - from.y) / max(20, speed) * 4 + 3) {
                    if now() - lastLook > 0.03 {
                        lastLook = now()
                        // It may be moving (a list scrolling, a view animating in): keep the eyes on it, steer to where it is NOW.
                        if let fn = AXI.frame(AXI.many(el, [kAXPositionAttribute, kAXSizeAttribute])) {
                            // …and on the place itself: something may slide over it while it stays where it is.
                            let c = inside(CGPoint(x: fn.midX, y: fn.midY)), top = AXI.hit(c)
                            if let top, !AXI.related(top, el) {
                                if coveredAt == 0 { coveredAt = now(); missed("covered", fn, nil, top) }
                                if now() - coveredAt > 0.206 { return true } // long enough for anyone to see it
                            } else {
                                // Something flickered over it and is gone again: nobody would have pressed that.
                                if coveredAt > 0, late?.how == "covered" { late = nil }
                                coveredAt = 0
                            }
                            if !fr0.contains(c) {
                                let was = inside(CGPoint(x: fr0.midX, y: fr0.midY)), there = AXI.hit(was)
                                if there.map({ !AXI.related($0, el) }) ?? true { missed("moved", fr0, fn, there) }
                                setOff = now()
                            }
                            if abs(fn.midX - fr0.midX) + abs(fn.midY - fr0.midY) > 0.5 {
                                fr0 = fn
                                let q = inside(CGPoint(x: fn.midX, y: fn.midY))
                                locked { if !arrived { aim = .point(q, stop: stop) } }
                            }
                        } else if AXI.isGone(el) { gone = true; missed("gone", fr0, nil, AXI.hit(inside(CGPoint(x: fr0.midX, y: fr0.midY)))); return true }
                    }
                    return locked { arrived }
                }
                landedT = now()
                // It may have gone because of what came: that is what there is to tell.
                if gone, let why = clear() { locked { aim = .rest }; halt(); stopped = why; break loop }
                if gone { locked { aim = .rest }; halt(); stopped = "\(thingName) went away while the hand was on its way"; break loop }
                if came == nil, coveredAt > 0, now() - coveredAt > 0.206 { locked { aim = .rest }; halt(); stopped = "\(thingName) got covered by \(late?.cameLabel ?? "something") while the hand was on its way"; break loop }
                if let why { stopped = why; break loop }
                if ties > 1 { mark(i, "note", wall0, "\(ties) things answer to \"\(q)\"; went to \(thingName) at [\(Int(fr0.minX)),\(Int(fr0.minY)) \(Int(fr0.width))×\(Int(fr0.height))] (say Role:\"name\" or #identifier to choose)") }
            case "rest":
                if let why = wait(f("ms", 200) / 1000 + 0.01, { false }), !why.hasPrefix("it did not") { stopped = why; break loop }
            case "halt": halt()
            case "settle":
                // Until the screen has been still for 200ms (the recording's own reading), 2s at most.
                var stillSince = now()
                let r = wait(f("ms", 2000) / 1000) {
                    if locked({ screenMoving }) { stillSince = now() }
                    return now() - stillSince > 0.2
                }
                if let r, !r.hasPrefix("it did not") { stopped = r; break loop }
                if r != nil { mark(i, "note", wall0, "still moving after \(Int(f("ms", 2000)))ms") }
            case "tap", "down":
                halt()
                let p = here()
                // The finger presses what is under it. If it reached for a thing, that thing has to be what is there.
                if let t = thing {
                    guard let top = AXI.hit(p) else { stopped = "nothing under the hand at \(Int(p.x)),\(Int(p.y)) to press"; break loop }
                    if !AXI.related(top, t) {
                        // It was right until the hand was on it: the change came in the last moment.
                        if late == nil || late!.t < landedT {
                            let d = describe(top), nf = Win.frameOf(t)
                            late = Late(wasLabel: thingName, wasFrame: nil, wasFor: now() - landedT, how: nf == nil ? "gone" : nf!.contains(p) ? "covered" : "moved", nowAt: nf, cameLabel: d.label, cameFrame: d.frame, landIn: 0, away: 0, v: 0, t: now())
                        }
                        stopped = "did not press: under the hand is \(describe(top).label), not \(thingName)"; break loop
                    }
                } else if let l = late { stopped = "did not press: at \(Int(p.x)),\(Int(p.y)) is \(l.cameLabel) now, not \(l.wasLabel), which was there as the hand set off"; break loop }
                if let why = pressAllowed(p) { stopped = why; break loop }
                let b = m["button"] as? String ?? "left"
                let right = b == "right"
                let (what, refuse) = aboutToPress(thing ?? AXI.hit(p))
                if let refuse { stopped = refuse; break loop }
                downT = now()
                // Pressed right, by a hand that looks until the last moment. Told when a person would not have been.
                if var l = late?.row { l["i"] = i; l["pressed"] = true; lates.append(l); late = nil }
                if let cur = Hand.cursorName() { mark(i, "cursor", wall0, cur) }
                if k == "down" {
                    post(CGEvent(mouseEventSource: src, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: p, mouseButton: right ? .right : .left))
                    buttons.insert(b)
                    mark(i, "down", wall0, what)
                } else {
                    let n = max(1, Int(f("count", 1)))
                    for j in 1...n {
                        let e1 = CGEvent(mouseEventSource: src, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: p, mouseButton: right ? .right : .left)
                        e1?.setIntegerValueField(.mouseEventClickState, value: Int64(j)); post(e1)
                        usleep(useconds_t(f("hold_ms", 60) * 1000))
                        let e2 = CGEvent(mouseEventSource: src, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: right ? .right : .left)
                        e2?.setIntegerValueField(.mouseEventClickState, value: Int64(j)); post(e2)
                        if j < n { usleep(40000) }
                    }
                    mark(i, n > 1 ? "tap×\(n)" : right ? "right-tap" : "tap", wall0, what)
                }
            case "up":
                let p = here()
                for b in buttons.all {
                    post(CGEvent(mouseEventSource: src, mouseType: b == "right" ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: b == "right" ? .right : .left))
                    buttons.remove(b)
                }
                mark(i, "up", wall0, describe(AXI.hit(p)).label)
            case "scroll", "fingers":
                // "scroll": wheel pixels, one gesture that lands and lifts. "fingers": how far two fingers travel on
                // the trackpad (points, y down); they stay down afterwards, so the next travel is the same gesture.
                halt()
                let p = here()
                if !locked({ scrollOpen }), let why = scrollAllowed(p) { stopped = why; break loop }
                let from = now()
                if k == "scroll", let g = m["goal"] as? [String: Any] {
                    let dx = f("dx", 0), dy = f("dy", 0), n = max(1, hypot(dx, dy))
                    if let why = scrollTo(CGVector(dx: dx / n, dy: dy / n), g) { stopped = why; break loop }
                    mark(i, "goal", wall0, reached)
                    break
                }
                if k == "fingers", let g = m["goal"] as? [String: Any] {
                    let deg = f("deg", 90) * .pi / 180
                    mind = nil
                    let why = pursue(g, byFingers(CGVector(dx: cos(deg), dy: sin(deg))))
                    mindTouch = locked { fTouch }
                    mark(i, "scroll", wall0, describe(AXI.hit(p)).label); marks[marks.count - 1]["from"] = from
                    if let why { stopped = why; break loop }
                    mark(i, "goal", wall0, reached)
                    break
                }
                if k == "fingers", m["land"] != nil {
                    if !locked({ scrollOpen }) {
                        locked { fLand = true; fCoasted = false; fDeadman = .infinity }
                        _ = wait(0.1) { locked { fMay } }
                    }
                    mark(i, "scroll", wall0, describe(AXI.hit(p)).label)
                    break
                }
                if k == "fingers", m["back"] != nil, !locked({ scrollOpen }) { stopped = "there are no fingers on the trackpad to go back"; break loop }
                if k == "fingers", locked({ let c = fCoasted; fCoasted = false; return c }) {
                    mark(i, "note", wall0, "the fingers had lifted by themselves (no call came for hold_ms); this is a new touch")
                }
                // Something the fingers keep doing (a wave, a stir, a roam, going on one way) or stop doing (calm). It
                // has no end, so the wing does not wait for it; with `along` the place itself travels meanwhile.
                var alongRaw: [CGPoint]? = nil
                if k == "fingers", let kind = m["motif"] as? String {
                    let pace = locked { speed }, sgn = Hand.natural ? 1.0 : -1.0
                    locked {
                        let t = now()
                        join(t)
                        switch kind {
                        case "wave":
                            mAmpT = max(1, f("amp", 30)); mHzT = min(6.5, max(0.2, f("hz", 3))); mEllT = 0
                            mAxT = f("deg", 0) * .pi / 180; mRoamT = 0; pOn = false
                        case "stir":
                            mAmpT = max(1, f("amp", 30)); mHzT = min(6.5, max(0.2, abs(f("hz", 1.5))))
                            mEllT = f("hz", 1.5) < 0 ? -1 : 1; mRoamT = 0; pOn = false
                        case "roam": mRoamT = max(1, f("amp", 60)); mAmpT = 0; pOn = false
                        case "play":
                            // Play goes on until told otherwise; said again, it only changes how they play.
                            if let md = m["mood"] as? String, let q = Hand.moods.firstIndex(of: md) { pMood = q }
                            if let size = (m["amp"] as? NSNumber)?.doubleValue { pSize = max(12, min(550, size)) }
                            else if !pOn { pSize = [45.0, 60, 80][pMood] }
                            if let dg = (m["deg"] as? NSNumber)?.doubleValue { pDir = dg * .pi / 180 + (Hand.natural ? 0 : .pi) }
                            else if !scrollOpen { pDir = (Hand.natural ? 1 : -1) * .pi / 2 }
                            if !pOn || m["deg"] != nil {
                                if !pOn { pForget() }
                                pSeed = pDir; pPlan = []; pPhrase = ""; pHoldT0 = 0; pNext = t; pOn = true
                                // Fingers that are already down have just made their first stroke: its answer is
                                // watched, it is not made again.
                                if scrollOpen, m["deg"] == nil { pPhrase = "pull"; pAns = 1; pNo = 0; pPlan = [.hold(0.3, 2.0)] }
                            }
                            mAmpT = 0; mRoamT = 0
                        case "go":
                            let deg = f("deg", 90) * .pi / 180
                            gV = CGVector(dx: cos(deg) * pace * sgn, dy: sin(deg) * pace * sgn)
                            gT0 = t; gOn = true; gCapped = false; mAmpT = 0; mRoamT = 0; pOn = false
                        default: mAmpT = 0; mRoamT = 0; pOn = false; pUp = false
                        }
                        fLift = false; fDeadman = .infinity; fCoasted = false
                    }
                    if let al = m["along"] as? [NSNumber], al.count == 2 {
                        alongRaw = [.zero, CGPoint(x: al[0].doubleValue, y: al[1].doubleValue)]
                    } else {
                        if kind != "calm" { _ = wait(0.1) { locked { scrollOpen } } }
                        mark(i, "scroll", wall0, describe(AXI.hit(p)).label)
                        break
                    }
                }
                // The stroke, from where the fingers are: a line, a curve through several points, a circle, a wander.
                func rawOf(_ mm: [String: Any]) -> ([CGPoint], Double) {
                    let g = { (key: String, def: Double) -> Double in (mm[key] as? NSNumber)?.doubleValue ?? def }
                    var raw: [CGPoint] = [.zero]
                    var secs = 0.0
                    if let tr = mm["trace"] as? [[NSNumber]], tr.count > 1 {
                        // A recorded touch ([seconds, x, y] from its start, wheel pixels): played back on its own clock.
                        let T = max(0.05, tr.last![0].doubleValue), n = max(2, Int(T * 240))
                        secs = T
                        var j = 0
                        for q in 1...n {
                            let t = T * Double(q) / Double(n)
                            while j < tr.count - 2, tr[j + 1][0].doubleValue < t { j += 1 }
                            let a = tr[j], b = tr[j + 1], span = b[0].doubleValue - a[0].doubleValue
                            let fr = span > 0 ? min(1, max(0, (t - a[0].doubleValue) / span)) : 1
                            raw.append(CGPoint(x: a[1].doubleValue + (b[1].doubleValue - a[1].doubleValue) * fr, y: a[2].doubleValue + (b[2].doubleValue - a[2].doubleValue) * fr))
                        }
                    } else if let r = (mm["orbit"] as? NSNumber)?.doubleValue {
                        // Starts sideways and comes back to where it began; turns < 0 goes the other way round.
                        let turns = g("turns", 1), n = max(24, Int(abs(turns) * 96))
                        for j in 1...n { let a = 2 * Double.pi * turns * Double(j) / Double(n); raw.append(CGPoint(x: r * sin(a), y: r * (1 - cos(a)))) }
                    } else if let r = (mm["wander"] as? NSNumber)?.doubleValue {
                        // Two slow waves per axis at unrelated rates and random phase: it roams within r of where it
                        // began, never the same way twice, and is back there at the end.
                        secs = max(0.3, g("ms", 1500) / 1000)
                        func wave() -> (Double) -> Double {
                            let f1 = Double.random(in: 0.7...1.3), f2 = Double.random(in: 1.9...2.9)
                            let p1 = Double.random(in: 0...(2 * .pi)), p2 = Double.random(in: 0...(2 * .pi))
                            return { t in 0.62 * sin(2 * .pi * f1 * t + p1) + 0.38 * sin(2 * .pi * f2 * t + p2) }
                        }
                        let wx = wave(), wy = wave(), n = Int(secs * 240)
                        for j in 1...n { let u = Double(j) / Double(n), e = sin(.pi * u); raw.append(CGPoint(x: r * e * wx(u * secs), y: r * e * wy(u * secs))) }
                    } else {
                        var pts: [CGPoint] = [.zero]
                        if let list = mm["pts"] as? [[NSNumber]] { for q in list where q.count == 2 { let l = pts.last!; pts.append(CGPoint(x: l.x + q[0].doubleValue, y: l.y + q[1].doubleValue)) } }
                        else { pts.append(CGPoint(x: g("dx", 0), y: g("dy", 0))) }
                        if pts.count == 2 { raw = pts } else {
                            // Through every point without stopping at any (Catmull-Rom): corners become turns.
                            for j in 0..<(pts.count - 1) {
                                let p0 = pts[max(0, j - 1)], p1 = pts[j], p2 = pts[j + 1], p3 = pts[min(pts.count - 1, j + 2)]
                                for q in 1...24 {
                                    let t = Double(q) / 24, t2 = t * t, t3 = t2 * t
                                    raw.append(CGPoint(x: 0.5 * (2 * p1.x + (p2.x - p0.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (3 * p1.x - p0.x - 3 * p2.x + p3.x) * t3),
                                                       y: 0.5 * (2 * p1.y + (p2.y - p0.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (3 * p1.y - p0.y - 3 * p2.y + p3.y) * t3)))
                                }
                            }
                        }
                    }
    return (raw, secs)
                }
                var (raw, wanderS) = rawOf(m)
                // Back to where they landed: what they pulled is given back, and a lift there calls it off.
                let back = m["back"] != nil
                if back { raw = locked { [.zero, CGPoint(x: -fNow.x, y: -fNow.y)] } }
                if let alongRaw { raw = alongRaw }
                let even = wanderS > 0
                var flick = !even && (m["flick"] as? Bool) == true
                // A recorded touch that ended at speed was a throw: the fingers leave as they left then, and what they
                // were moving coasts on (a trackpad sends momentum after such a lift; after a stop it sends none).
                var thrown: CGVector? = nil
                if k == "fingers", let tr = m["trace"] as? [[NSNumber]], tr.count > 2 {
                    let e = tr[tr.count - 1]
                    var j = tr.count - 2
                    while j > 0, e[0].doubleValue - tr[j][0].doubleValue < 0.04 { j -= 1 }
                    let span = e[0].doubleValue - tr[j][0].doubleValue
                    if span > 0.005 {
                        let v = CGVector(dx: (e[1].doubleValue - tr[j][1].doubleValue) / span, dy: (e[2].doubleValue - tr[j][2].doubleValue) / span)
                        if hypot(v.dx, v.dy) > 200 { thrown = v; flick = true }
                    }
                }
                // Strokes written one after the other are drawn as one: the fingers do not stop between them.
                var merged = 0
                while k == "fingers", !even, !flick, alongRaw == nil, i + merged + 1 < moves.count {
                    let nx = moves[i + merged + 1]
                    guard (nx["k"] as? String) == "fingers", !back, ["wander", "motif", "goal", "land", "back"].allSatisfy({ nx[$0] == nil }) else { break }
                    let (more, _) = rawOf(nx), o = raw.last!
                    raw += more.dropFirst().map { CGPoint(x: o.x + $0.x, y: o.y + $0.y) }
                    flick = (nx["flick"] as? Bool) == true
                    merged += 1
                }
                if k == "fingers", !Hand.natural, m["trace"] == nil, !back { raw = raw.map { CGPoint(x: -$0.x, y: -$0.y) } }
                var cum: [Double] = [0]
                for j in 1..<raw.count { cum.append(cum[j - 1] + hypot(raw[j].x - raw[j - 1].x, raw[j].y - raw[j - 1].y)) }
                let total = cum.last!
                guard total > 0 else { break }
                // Evenly spaced along its length, so the easing below is the speed of the fingers themselves.
                var path = raw
                if !even {
                    let n = max(1, Int(total.rounded(.up)))
                    path = []
                    var j = 0
                    for q in 0...n {
                        let d = total * Double(q) / Double(n)
                        while j < raw.count - 2, cum[j + 1] < d { j += 1 }
                        let span = cum[j + 1] - cum[j], fr = span > 0 ? (d - cum[j]) / span : 0
                        path.append(CGPoint(x: raw[j].x + (raw[j + 1].x - raw[j].x) * fr, y: raw[j].y + (raw[j + 1].y - raw[j].y) * fr))
                    }
                }
                // A hand slows into a bend and runs on the straight (speed ∝ radius^⅓, the two-thirds power law): the
                // samples are respaced so that equal steps of time cover less of the path where it curves.
                if k == "fingers", !even, path.count > 12 {
                    var tau: [Double] = [0]
                    for q in 1..<path.count {
                        let a = path[max(0, q - 5)], b = path[q], c = path[min(path.count - 1, q + 5)]
                        let ab = hypot(b.x - a.x, b.y - a.y), bc = hypot(c.x - b.x, c.y - b.y), ca = hypot(a.x - c.x, a.y - c.y)
                        let area2 = abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y))
                        let radius = area2 > 1e-6 ? ab * bc * ca / (2 * area2) : 1e6
                        let v = min(1.3, max(0.4, pow(radius / 40, 1.0 / 3)))
                        tau.append(tau[q - 1] + hypot(b.x - path[q - 1].x, b.y - path[q - 1].y) / v)
                    }
                    var out: [CGPoint] = [], j = 0
                    let n = path.count - 1
                    for q in 0...n {
                        let d = tau[n] * Double(q) / Double(n)
                        while j < n - 1, tau[j + 1] < d { j += 1 }
                        let span = tau[j + 1] - tau[j], fr = span > 0 ? (d - tau[j]) / span : 0
                        out.append(CGPoint(x: path[j].x + (path[j + 1].x - path[j].x) * fr, y: path[j].y + (path[j + 1].y - path[j].y) * fr))
                    }
                    path = out
                }
                let pace = k == "scroll" ? max(60, f("rate", 1200)) : locked { speed }
                // A long stroke is made faster than a short one (time grows slower than distance), and no two take
                // quite the same time. "scroll" stays exact and repeatable.
                let human = 150 / pace * pow(total / 100, 0.65) * Double.random(in: 0.85...1.2)
                let asked = alongRaw == nil ? nil : (m["ms"] as? NSNumber).map { max(0.1, $0.doubleValue / 1000) }
                // `flick 900`: it leaves at that speed, which is twice the mean of a stroke that only eases in.
                let leave = flick ? ((moves[i + merged]["leave"] as? NSNumber) ?? (m["leave"] as? NSNumber))?.doubleValue : nil
                let dur = asked ?? leave.map { min(1.5, max(0.03, 2 * total / max(20, $0))) } ?? (even ? wanderS : k == "scroll" ? max(0.08, 1.5 * total / pace) : flick ? max(0.07, human * 0.8) : max(0.12, human))
                let a = path[path.count - 2], b = path[path.count - 1], seg = max(0.001, hypot(b.x - a.x, b.y - a.y))
                let endVel = CGVector(dx: (b.x - a.x) / seg * 2 * total / dur, dy: (b.y - a.y) / seg * 2 * total / dur)
                // A stroke by itself is all the fingers do (what they kept doing dies away); one that carries a wave
                // or a stir `along` keeps it going on the way.
                locked {
                    let t = now()
                    join(t)
                    if alongRaw == nil { mAmpT = 0; mRoamT = 0 }
                    fPath = path; fEven = even; fEndVel = thrown ?? endVel; fT0 = t; fDur = dur; fFlick = flick
                    fLift = false; fDeadman = .infinity; fCoasted = false; fActive = true
                    // Fingers that play are sent somewhere: they go, and play on from there (the stroke is what
                    // they judge next, and the next plot begins before it has ended).
                    if pOn, k == "fingers" {
                        let e = path[path.count - 1]
                        pDir = atan2(Double(e.y), Double(e.x)); pPhrase = "pull"; pAns = 1; pNo = 0; pRun = 1; pHoldT0 = 0; pUp = false
                        pPlan = [.hold(0.3, 2.0)]
                        pNext = flick || even ? t + dur : t + dur * 0.8
                    }
                }
                let r = wait(dur + 0.5) { locked { !fActive } }
                if k == "scroll" { locked { fLift = true } }
                if k == "scroll" || flick { _ = wait(0.1) { locked { !scrollOpen } } }
                let over = describe(AXI.hit(p)).label
                for q in 0...merged { mark(i + q, "scroll", wall0, over); marks[marks.count - 1]["from"] = from }
                if let r { stopped = r; break loop }
                skip = merged
                // A stroke that nothing went along with: whatever comes next was planned for a thing that follows.
                func nothing() -> Bool { locked { scrollOpen && !pOn && unmoved(since: fLanded) } }
                if k == "fingers", !flick, total >= 40, livePath != nil, nothing() {
                    // The screen is seen a moment later than it is moved.
                    let end = now()
                    _ = wait(0.4) { !nothing() || locked { (pSight.last?.t ?? 0) > end + 0.1 } }
                }
                if k == "fingers", !flick, total >= 40, livePath != nil, nothing() {
                    done = i + 1 + merged
                    stopped = "nothing follows the fingers here: \(Int(total))pt, and the screen did not change"; break loop
                }
                if flick, !(moves.indices.contains(i + merged + 1) && moves[i + merged + 1]["k"] as? String == "fingers") { if let why = letGo(i + merged, wall0, was: minded()) { stopped = why; break loop } }
            case "lift":
                locked { pOn = false; pUp = false }
                if locked({ scrollOpen || fMay }) {
                    // At rest first: how fast they leave is part of what is being decided.
                    _ = wait(0.3) { locked { !trembling } }
                    let was = minded()
                    locked { fLift = true }
                    _ = wait(0.1) { locked { !scrollOpen && !fMay } }
                    mark(i, "lift", wall0, describe(AXI.hit(here())).label)
                    if !(moves.indices.contains(i + 1) && moves[i + 1]["k"] as? String == "fingers") { if let why = letGo(i, wall0, was: was) { stopped = why; break loop } }
                } else {
                    let gone = locked { () -> Bool in let c = fCoasted; fCoasted = false; return c }
                    mark(i, "note", wall0, gone ? "the fingers had already lifted by themselves (no call came for hold_ms)" : "lift: no fingers were on the trackpad")
                }
            default: stopped = "unknown move \(k)"; break loop
            }
            done = i + 1
        }

        let ending = (c["end"] as? Bool) == true
        if locked({ taken }) {
            // Nothing is left pressed either.
            let p = here()
            for b in buttons.all {
                post(CGEvent(mouseEventSource: src, mouseType: b == "right" ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: b == "right" ? .right : .left))
                buttons.remove(b)
            }
        }
        if stopped != nil || ending {
            locked { pOn = false; pUp = false; gOn = false; mAmpT = 0; mRoamT = 0; vVT = .zero; if case .point = aim { aim = .rest } }
            halt()
            // To let go is to decide something (open, or not): a stop leaves the fingers where they are, and whoever
            // steers decides. Only an end lifts them, or eyes that are shut, or a user who wants the trackpad back.
            if ending || locked({ taken || blind != nil }), locked({ scrollOpen || fMay }) { locked { fActive = false; fFlick = false; fLift = true }; usleep(30_000) }
        }
        if ending {
            let p = here()
            for b in buttons.all {
                post(CGEvent(mouseEventSource: src, mouseType: b == "right" ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: b == "right" ? .right : .left))
                buttons.remove(b)
            }
        }
        // Fingers left on the trackpad stay there while the next wing is being thought of, for `coast` at most.
        let hold = ((c["hold_ms"] as? NSNumber)?.doubleValue).map { $0 / 1000 } ?? coast
        let fingersDown: Bool = locked { if scrollOpen || fMay || (pOn && pUp) { fDeadman = now() + hold; return true }; return false }
        // Play has them up for a moment (or leaving: the lift is a frame away), watching: the play is not over, but
        // nothing is on the trackpad.
        let lifted: Bool = locked { pOn && pUp }
        // Still flying on a heading: it keeps going while the next wing is being thought of, for `coast` at most.
        var course = CGVector.zero, pace = 0.0
        let flying: Bool = locked {
            if case .heading(let d) = aim { deadman = now() + coast; course = d; pace = speed; return true }
            return false
        }
        let tEnd = now()
        lock.lock()
        let p = resting ? Hand.pointer() : pos, v = vel, hitEdge = edge
        let segs = trail, lost = dropped
        trail = []; dropped = 0
        if ending { senseUntil = 0; livePath = nil; blind = nil; watching = false; cameList = [] }
        let dark = blind
        lock.unlock()
        var length = 0.0, samples = 0
        var tr: [[String: Any]] = []
        for s in segs {
            length += hypot(s.to.x - s.from.x, s.to.y - s.from.y); samples += s.n
            tr.append(["t": s.t0, "ms": (s.t1 - s.t0) * 1000, "x0": s.from.x, "y0": s.from.y, "x1": s.to.x, "y1": s.to.y,
                       "label": s.label, "frame": Hand.fr(s.frame), "n": s.n])
        }
        let below = AXI.hit(p), under = describe(below)
        let sp = hypot(v.dx, v.dy)
        var o: [String: Any] = ["ok": true, "op": "wing", "done": done, "of": moves.count, "ms": (tEnd - t0) * 1000, "t0": t0,
                                "marks": marks, "trail": tr, "trail_dropped": lost, "path_pt": length, "samples": samples,
                                "x": p.x, "y": p.y, "vx": v.dx, "vy": v.dy, "speed": sp, "flying": flying, "edge": hitEdge,
                                "over": under.label, "over_frame": Hand.fr(under.frame), "held": buttons.all]
        if let below { o["over_is"] = AXI.node(AXI.many(below, AXI.nodeAttrs), maxText: 100) }
        if fingersDown { o["fingers"] = true; o["hold_ms"] = hold * 1000; if lifted { o["lifted"] = true } }
        // The touch as it was drawn since the last reply (also while nobody was steering): points on the trackpad,
        // from where the fingers landed, in wheel pixels as `fingers.jsonl` has the user's (`natural` says which way round).
        lock.lock()
        let ft = fTrace, fAt = fNow, fDoing = doing, fCap = gCapped, fFor = tEnd - fLanded
        let plots = pLog, playing = pOn ? Hand.moods[pMood] : nil
        fTrace = []; gCapped = false; pLog = []
        let left = lifts, wide = CGSize(width: fHi.x - fLo.x, height: fHi.y - fLo.y)
        lifts = []
        lock.unlock()
        if !left.isEmpty { o["lifts"] = left }
        if wide.width > Hand.pad.width + 1 || wide.height > Hand.pad.height + 1 { o["wide"] = [Double(wide.width), Double(wide.height)] }
        if !plots.isEmpty { o["plots"] = plots }
        if let playing { o["playing"] = playing }
        if !ft.isEmpty { o["ftrace"] = ft.map { [$0.t, $0.x, $0.y, Double($0.n)] }; o["natural"] = Hand.natural }
        if fingersDown { o["fpos"] = [Double(fAt.x), Double(fAt.y)]; o["doing"] = fDoing; o["touch_s"] = fFor; o["natural"] = Hand.natural }
        if fCap { o["capped"] = gMax }
        if let stopped { o["stopped"] = stopped }
        // What came up and stopped it; what else came that only had to be read (a tooltip, a label); what the plan had named.
        lock.lock()
        if let c = came { o["surprise"] = ["n": c.n, "what": c.what, "says": c.says, "asks": c.asks, "t": c.t] }
        let quiet = cameList.filter { $0.matters == false && !$0.what.isEmpty }
        if !quiet.isEmpty { o["showed"] = quiet.map { [$0.what, $0.says].filter { !$0.isEmpty }.joined(separator: " ") } }
        o["met"] = met + quiet.map(\.n)
        lock.unlock()
        if stopped != nil, came == nil, var l = late?.row { l["pressed"] = false; lates.append(l) }
        if !lates.isEmpty { o["late"] = lates }
        if locked({ taken }) { o["taken"] = true }
        if let inSight { o["in_sight"] = inSight }
        if let dark { o["blind"] = dark }
        // What it is heading into, at the pace it was given (it may still be picking that pace up).
        if flying { o["ahead"] = ahead(from: p, dir: course, speed: pace); o["coast_ms"] = coast * 1000; o["course"] = [course.dx, course.dy]; o["pace"] = pace }
        return o
    }
}

// MARK: - input actor
//
// `input` reads one JSON command per stdin line and answers one JSON line when it has finished:
//   {"op":"move","x":..,"y":..,"ms":300}         glide from the current pointer (ms 0 = jump)
//   {"op":"click","x"?,"y"?,"button":"left|right","count":1,"hold_ms":60}
//   {"op":"down"|"up","button":"left"}             press / release (drag = down, move, up)
//   {"op":"scroll","dy":-5,"dx":0,"events":30,"interval_ms":8,"phased":true}
//                                                   phased = trackpad-style began/changed/ended; "momentum":true
//                                                   adds the coasting tail after the fingers lift ("decay" 0.94)
//   {"op":"pinch","scale":1.5,"ms":300}             two-finger pinch (scale > 1 spreads / zooms in)
//   {"op":"rotate","degrees":45,"ms":300}           two-finger rotation (+ = clockwise)
//   {"op":"smart_zoom"}                              two-finger double-tap
//   {"op":"swipe","direction":"left|right|up|down"}  navigation swipe (back / forward)
//   {"op":"wing","moves":[…],"pid":…,"bounds":[x,y,w,h],"live":path}   one unbroken motion of many moves (see Hand)
//   {"op":"fresh"}                                  a session begins: forget that the user took their input back
//   {"op":"pos"}                                    current pointer position
//   {"op":"find","q":"Save","role"?,"id"?,"pid":…,"bounds":[x,y,w,h],"patience_ms":1500}   where a thing is, waited for
//   {"op":"look","pid":…,"bounds":[x,y,w,h]}         every window, popover, menu and named thing of the app, as rows
//   {"op":"windows","pid":…}                       the numbers of the app's windows on screen, nothing asked of the app
//   {"op":"came","pid":…,"known":[window numbers]}   a window that is not among those: what it is and says
//   {"op":"pressed"}                                what became of the thing pressed last (as it was, as it is, or gone)
//   {"op":"owner","x"?,"y"?}                         topmost window under a point {pid, owner, layer, number}
//   {"op":"inspect","x"?,"y"?,"brief"?}              AX element under a point (everything it exposes) + its window
//   {"op":"tree","rect"?:[x,y,w,h],"display"?,"x"?,"y"?,"process"?,"mode":"basic|full","depth"?,"max_nodes"?,"limit"?,"clip"?,"out"?}
//                                                   AX element tree (with frames) of the windows in a display-local rect,
//                                                   or of the single window under a point; full JSON to `out`
// click/down and the gestures accept "require_pid": the press is refused unless that pid owns the topmost window there.
// All events carry eventSourceUserData 0x45594521 so they pass eye-capture's input lock.
var inputKeep: [Any] = []
func cmdInput() {
    setvbuf(stdout, nil, _IOLBF, 0)
    let src = CGEventSource(stateID: .hidSystemState)
    let buttonsDown = Buttons()
    func pointer() -> CGPoint { Hand.pointer() }
    func send(_ e: CGEvent?) {
        guard let e else { return }
        if Ghost.on { Ghost.take(e); return }
        e.setIntegerValueField(.eventSourceUserData, value: eyeTag)
        e.post(tap: .cghidEventTap)
    }
    func mouseType(_ button: String, down: Bool) -> (CGEventType, CGMouseButton) {
        button == "right" ? (down ? .rightMouseDown : .rightMouseUp, .right) : (down ? .leftMouseDown : .leftMouseUp, .left)
    }
    func moveEvent(_ p: CGPoint) {
        let type: CGEventType = buttonsDown.contains("left") ? .leftMouseDragged : buttonsDown.contains("right") ? .rightMouseDragged : .mouseMoved
        send(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: buttonsDown.contains("right") ? .right : .left))
    }
    func reply(_ o: [String: Any]) { print(json(o)) }
    let hand = Hand(buttons: buttonsDown, src: src, post: send)
    // SIGUSR1 from the server = the user ended the lock with Esc ×6: the hand stops at once, whatever it was doing.
    signal(SIGUSR1, SIG_IGN)
    let tookBack = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .global(qos: .userInteractive))
    tookBack.setEventHandler { hand.lock.lock(); hand.taken = true; hand.lock.unlock() }
    tookBack.resume()
    inputKeep.append(tookBack)
    /// A press with `require_pid` is only posted when that process owns the topmost window at the point.
    func pressAllowed(_ c: [String: Any], at p: CGPoint) -> String? {
        guard let want = (c["require_pid"] as? NSNumber)?.intValue else { return nil }
        // AX hit-test first: it follows real click routing. CG's topmost window is often a click-through one (the Dock
        // keeps a full-screen layer-20 window over every normal app), which would refuse every press on a normal window.
        if AXIsProcessTrusted(), let el = AXI.hit(p) {
            let got = Int(AXI.pid(el))
            if got == want { return nil }
            let name = NSRunningApplication(processIdentifier: pid_t(got))?.localizedName ?? "pid \(got)"
            return "REFUSED press at \(Int(p.x)),\(Int(p.y)): the element there belongs to \(name) (pid \(got)), not pid \(want)"
        }
        let o = topWindow(at: p)
        let got = (o?["pid"] as? NSNumber)?.intValue ?? (o?["pid"] as? Int) ?? -1
        return got == want ? nil : "REFUSED press at \(Int(p.x)),\(Int(p.y)): topmost window belongs to \(o?["owner"] ?? "nothing") (pid \(got)), not pid \(want)"
    }
    /// A scroll goes to the window under the pointer, not to the element a click would reach: an app that draws over
    /// the menu bar (a notch pill) owns the window there while accessibility answers with the menu bar. So a scroll
    /// with `require_pid` is posted when that process owns either one.
    func scrollAllowed(_ c: [String: Any], at p: CGPoint) -> String? {
        guard let want = (c["require_pid"] as? NSNumber)?.intValue else { return nil }
        let o = topWindow(at: p)
        let top = (o?["pid"] as? NSNumber)?.intValue ?? (o?["pid"] as? Int) ?? -1
        var under = "nothing", clear = false
        if AXIsProcessTrusted(), let el = AXI.hit(p) {
            let got = Int(AXI.pid(el))
            if got == want { return nil }
            under = "\(NSRunningApplication(processIdentifier: pid_t(got))?.localizedName ?? "pid \(got)")"
            // The app's window is on top here, but is the app there? An overlay far larger than what it draws lets
            // a touch through wherever it is clear, and the scroll lands in the app behind. The menu bar is the one
            // place where accessibility answers for somebody else under a thing the app really draws (a notch pill).
            var cur = el, bar = false
            for _ in 0..<8 {
                if let r = AXI.raw(cur, kAXRoleAttribute) as? String, r.hasPrefix("AXMenuBar") || r == "AXMenuExtra" { bar = true; break }
                guard let up = AXI.raw(cur, kAXParentAttribute), AXI.isElement(up) else { break }
                cur = up as! AXUIElement
            }
            clear = !bar
        }
        if top == want {
            if !clear { return nil }
            return "REFUSED scroll at \(Int(p.x)),\(Int(p.y)): the session's app has a window there, but it is see-through at that point and the touch would land on \(under) behind it. Go onto the thing itself first (its pill, its panel)"
        }
        return "REFUSED scroll at \(Int(p.x)),\(Int(p.y)): the window there belongs to \(o?["owner"] ?? "nothing") and the element to \(under), not to the session's app (pid \(want)). Move over the app first, or name the place in scroll_zones"
    }
    /// The last look before a finger goes down: may it land here, is this the thing the step reached for ("aimed"), is
    /// it a control that can be pressed at all. What it is stays with the hand, so the server can ask what became of it.
    var pressWhat = ""
    func readyToPress(_ c: [String: Any]) -> String? {
        if let why = pressAllowed(c, at: pointer()) { return why }
        var el = (c["ax"] as? Bool) == false || !AXIsProcessTrusted() ? nil : AXI.hit(pointer())
        if (c["aimed"] as? Bool) == true, let t = hand.reached {
            if let top = el, !AXI.related(top, t) { return "did not press: under the pointer is \(hand.describe(top).label), not \(hand.describe(t).label)" }
            el = t
        }
        let (what, refuse) = hand.aboutToPress(el)
        pressWhat = el == nil ? "" : what
        if let refuse { return refuse }
        hand.downT = hand.now()
        return nil
    }
    while let line = readLine() {
        guard let d = line.data(using: .utf8), let c = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              let op = c["op"] as? String else { reply(["ok": false, "error": "bad command"]); continue }
        let num = { (k: String, def: Double) -> Double in (c[k] as? NSNumber)?.doubleValue ?? def }
        let t0 = Date()
        // The user took their input back (Esc ×6): nothing that moves, presses or scrolls is sent until a session
        // begins anew ("fresh"); what was held is let go.
        let takenNow = { () -> Bool in hand.lock.lock(); defer { hand.lock.unlock() }; return hand.taken }
        if op == "fresh" { hand.lock.lock(); hand.taken = false; hand.lock.unlock(); reply(["ok": true, "op": op]); continue }
        if ["move", "click", "down", "scroll", "pinch", "rotate", "smart_zoom", "swipe", "press", "force_click"].contains(op), takenNow() {
            for b in buttonsDown.all {
                let (type, btn) = mouseType(b, down: false)
                send(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pointer(), mouseButton: btn))
                buttonsDown.remove(b)
            }
            reply(["ok": false, "taken": true, "error": "NOT SENT: the user took their input back (Esc ×6)"]); continue
        }
        switch op {
        case "move":
            let from = pointer(), to = CGPoint(x: num("x", from.x), y: num("y", from.y))
            let ms = num("ms", 300), steps = max(1, Int(ms / 8))
            for i in 1...steps {
                if takenNow() { break }
                let t = CGFloat(i) / CGFloat(steps)
                moveEvent(CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t))
                if ms > 0 { usleep(8000) }
            }
        case "click":
            if c["x"] != nil || c["y"] != nil { let p = pointer(); moveEvent(CGPoint(x: num("x", p.x), y: num("y", p.y))); usleep(16000) }
            if let why = readyToPress(c) { reply(["ok": false, "error": why]); continue }
            let (dn, btn) = mouseType(c["button"] as? String ?? "left", down: true)
            let (up, _) = mouseType(c["button"] as? String ?? "left", down: false)
            for i in 1...max(1, Int(num("count", 1))) {
                let p = pointer()
                let e1 = CGEvent(mouseEventSource: src, mouseType: dn, mouseCursorPosition: p, mouseButton: btn)
                e1?.setIntegerValueField(.mouseEventClickState, value: Int64(i)); send(e1)
                usleep(useconds_t(num("hold_ms", 60) * 1000))
                let e2 = CGEvent(mouseEventSource: src, mouseType: up, mouseCursorPosition: p, mouseButton: btn)
                e2?.setIntegerValueField(.mouseEventClickState, value: Int64(i)); send(e2)
                usleep(40000)
            }
        case "down", "up":
            let b = c["button"] as? String ?? "left"
            if op == "down", let why = readyToPress(c) { reply(["ok": false, "error": why]); continue }
            // Never send a release for a press this actor didn't make (it would land on whatever is under the pointer).
            if op == "up", !buttonsDown.contains(b) {
                let p = pointer()
                reply(["ok": true, "op": op, "x": p.x, "y": p.y, "ms": 0, "skipped": "button not held"]); continue
            }
            let (type, btn) = mouseType(b, down: op == "down")
            send(CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pointer(), mouseButton: btn))
            if op == "down" { buttonsDown.insert(b) } else { buttonsDown.remove(b) }
        case "scroll":
            if let why = scrollAllowed(c, at: pointer()) { reply(["ok": false, "error": why]); continue }
            let dy = Int32(num("dy", 0)), dx = Int32(num("dx", 0)), n = max(1, Int(num("events", 20)))
            let iv = useconds_t(num("interval_ms", 8) * 1000), phased = (c["phased"] as? Bool) ?? true
            func post(_ phase: Int64, _ y: Int32, _ x: Int32) {
                guard let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0) else { return }
                if phased {
                    e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                    e.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
                }
                markScrollDirection(e)
                e.location = pointer()
                send(e)
            }
            if phased { post(1, 0, 0); usleep(iv) }
            for _ in 0..<n { if takenNow() { break }; post(2, dy, dx); usleep(iv) }
            if phased { post(4, 0, 0) }
            // Fingers lifted mid-flick: the trackpad keeps going on its own with decaying momentum events
            // (momentum phase 1 begin, 2 continue, 3 end; scroll phase 0), which is what flings, rubber-banding
            // and page swipes react to.
            if phased, (c["momentum"] as? Bool) == true, !takenNow() {
                func mom(_ phase: Int64, _ y: Int32, _ x: Int32) {
                    guard let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0) else { return }
                    e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                    e.setIntegerValueField(.scrollWheelEventMomentumPhase, value: phase)
                    markScrollDirection(e)
                    e.location = pointer()
                    send(e)
                }
                var vy = Double(dy), vx = Double(dx), first = true
                let decay = num("decay", 0.94)
                while abs(vy) >= 1 || abs(vx) >= 1, !takenNow() {
                    vy *= decay; vx *= decay
                    mom(first ? 1 : 2, Int32(vy.rounded()), Int32(vx.rounded())); first = false
                    usleep(8333)
                }
                mom(3, 0, 0)
            }
        case "pinch", "rotate", "smart_zoom", "swipe":
            // Trackpad gestures. Not in any public header: an NSEventTypeGesture (29) CGEvent whose CGS field 110
            // carries the IOHID event type (8 zoom, 5 rotation, 22 zoom toggle, 16 navigation swipe), 113/114 the
            // magnification / rotation delta, 115 the swipe direction, 132 the IOHID phase (1 began, 2 changed,
            // 4 ended). Field map from Calf Trail's TouchSynthesis via Mac Mouse Fix's TouchSimulator.
            // They have to enter at the session tap: posted at the HID tap AppKit never sees them.
            // Gestures route to the window under the cursor, and the window server takes a few ms to notice that
            // a pointer which just jumped in is now over a new window: the first gesture after a jump is dropped.
            // Re-assert the position and let it settle first.
            let at = c["x"] != nil || c["y"] != nil ? CGPoint(x: num("x", pointer().x), y: num("y", pointer().y)) : pointer()
            moveEvent(at); usleep(40000)
            if let why = pressAllowed(c, at: pointer()) { reply(["ok": false, "error": why]); continue }
            func gesture(_ type: Int64, _ phase: Int64, _ set: (CGEvent) -> Void = { _ in }) {
                guard let e = CGEvent(source: src) else { return }
                e.type = CGEventType(rawValue: 29)!
                e.location = pointer()
                e.setIntegerValueField(CGEventField(rawValue: 110)!, value: type)
                e.setIntegerValueField(CGEventField(rawValue: 132)!, value: phase)
                set(e)
                e.setIntegerValueField(.eventSourceUserData, value: eyeTag)
                e.post(tap: .cgSessionEventTap)
            }
            let frame: useconds_t = 8333
            let steps = max(2, Int(num("ms", 300) / 8.333))
            // Smoothstep weights: fingers accelerate in and settle out, like a hand does, instead of a constant rate.
            func weights() -> [Double] {
                let s = (0...steps).map { i -> Double in let t = Double(i) / Double(steps); return t * t * (3 - 2 * t) }
                return (1...steps).map { s[$0] - s[$0 - 1] }
            }
            switch op {
            case "pinch":
                // scale 2 = spread to twice the size, 0.5 = pinch to half. NSEvent.magnification is a per-event
                // delta that apps accumulate as product(1 + m) — split ln(scale) so the product lands exactly.
                let scale = num("scale", 1.5)
                guard scale > 0 else { reply(["ok": false, "error": "pinch: scale must be > 0"]); continue }
                gesture(8, 1) { $0.setDoubleValueField(CGEventField(rawValue: 113)!, value: 0) }
                // Esc ×6 in the middle: no more of it, but the gesture is ended, never left open.
                for w in weights() {
                    usleep(frame)
                    if takenNow() { break }
                    let m = exp(log(scale) * w) - 1
                    gesture(8, 2) { $0.setDoubleValueField(CGEventField(rawValue: 113)!, value: m) }
                }
                usleep(frame)
                gesture(8, 4) { $0.setDoubleValueField(CGEventField(rawValue: 113)!, value: 0) }
            case "rotate":
                // degrees > 0 turns clockwise on screen. AppKit's NSEvent.rotation is the opposite (counter-clockwise
                // positive), so the sign flips on the way in.
                let deg = num("degrees", 45)
                gesture(5, 1)
                for w in weights() {
                    usleep(frame)
                    if takenNow() { break }
                    gesture(5, 2) { $0.setDoubleValueField(CGEventField(rawValue: 114)!, value: -deg * w) }
                }
                usleep(frame)
                gesture(5, 4)
            case "smart_zoom":
                gesture(22, 0) // two-finger double-tap
            default:
                // Navigation swipe (back/forward, NSEvent.swipe): direction left/right/up/down.
                let dirs: [String: Int64] = ["up": 1, "down": 2, "left": 4, "right": 8]
                guard let d = dirs[(c["direction"] as? String) ?? "left"] else { reply(["ok": false, "error": "swipe: direction must be left|right|up|down"]); continue }
                gesture(16, 1) { $0.setIntegerValueField(CGEventField(rawValue: 115)!, value: d) }
                usleep(frame)
                gesture(16, 4) { $0.setIntegerValueField(CGEventField(rawValue: 115)!, value: 0) }
            }
        case "press", "force_click":
            // A Force Touch press: mouse down, a pressure curve, mouse up. `force` is one continuous axis of keyframes:
            // 0…1 is stage 1 (an ordinary click, NSEvent.pressure 0…1), crossing 1 is the force click (stage 2),
            // 1…2 is pressure inside stage 2. Keyframes are spread evenly over `ms`, eased between.
            // Pressure events are NSEventTypeGesture CGEvents with IOHID type 32 (kIOHIDEventTypeForce). The field
            // layout below is read off a real trackpad's events (listen-only tap): 132 phase (1 began, 2 changed,
            // 4 ended), 143 stage, 144 pressure behavior (5 = deep click, the default), pressure mirrored as a double
            // in 119/139/148 and as float32 bits in 123/165, stageTransition the same way in 113/114/116/118/147
            // and 115/117/164. A real press starts the pressure gesture just before mouse down and ends it just before
            // mouse up, like this one.
            if c["x"] != nil || c["y"] != nil {
                let p0 = pointer()
                moveEvent(CGPoint(x: num("x", p0.x), y: num("y", p0.y))); usleep(40000)
            }
            if let why = readyToPress(c) { reply(["ok": false, "error": why]); continue }
            let curve = ((c["force"] as? [NSNumber])?.map { max(0, min(2, $0.doubleValue)) })
                ?? (op == "force_click" ? [0, 0.9, 1.5, 1.5, 0.9, 0] : [0, 0.5, 0])
            guard curve.count >= 2 else { reply(["ok": false, "error": "press: force needs at least 2 keyframes, e.g. [0, 0.5, 0]"]); continue }
            func setF(_ e: CGEvent, _ dbl: [UInt32], _ bits: [UInt32], _ v: Double) {
                for k in dbl { e.setDoubleValueField(CGEventField(rawValue: k)!, value: v) }
                for k in bits { e.setIntegerValueField(CGEventField(rawValue: k)!, value: Int64(Float(v).bitPattern)) }
            }
            var maxStage = 1
            func force(_ phase: Int64, _ f: Double) {
                guard let e = CGEvent(source: src) else { return }
                e.type = CGEventType(rawValue: 29)!
                e.location = pointer()
                let stage = phase == 4 ? 0 : f >= 1 ? 2 : 1
                maxStage = max(maxStage, stage)
                let pressure = phase == 4 ? 0 : stage == 2 ? min(1, f - 1) : f
                // Positive while closing in on the force click; negative while easing back out of it.
                let transition = stage == 1 ? max(0, (f - 0.7) / 0.3) : stage == 2 ? -max(0, 1 - (f - 1) / 0.25) : 0
                e.setIntegerValueField(CGEventField(rawValue: 110)!, value: 32)
                e.setIntegerValueField(CGEventField(rawValue: 132)!, value: phase)
                e.setIntegerValueField(CGEventField(rawValue: 143)!, value: Int64(stage))
                e.setIntegerValueField(CGEventField(rawValue: 144)!, value: Int64(num("behavior", 5)))
                setF(e, [119, 139, 148], [123, 165], pressure)
                setF(e, [113, 114, 116, 118, 147], [115, 117, 164], transition)
                e.setIntegerValueField(.eventSourceUserData, value: eyeTag)
                e.post(tap: .cgSessionEventTap)
            }
            let frame: useconds_t = 8333
            let steps = max(curve.count, Int(num("ms", op == "force_click" ? 700 : 400) / 8.333))
            func at(_ i: Int) -> Double {
                let x = Double(i) / Double(steps) * Double(curve.count - 1)
                let k = min(curve.count - 2, Int(x)), t = x - Double(k), s = t * t * (3 - 2 * t)
                return curve[k] + (curve[k + 1] - curve[k]) * s
            }
            let p = pointer()
            force(1, 0)
            let dn = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)
            dn?.setIntegerValueField(.mouseEventClickState, value: 1); send(dn)
            // Esc ×6 in the middle: the pressure stops rising, the press is ended and the button let go.
            var cut = false
            for i in 1...steps { usleep(frame); if takenNow() { cut = true; break }; force(2, at(i)) }
            usleep(frame)
            force(4, 0)
            let upE = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)
            upE?.setIntegerValueField(.mouseEventClickState, value: 1); send(upE)
            reply(["ok": true, "op": op, "x": p.x, "y": p.y, "ms": Int(Date().timeIntervalSince(t0) * 1000),
                   "peak_force": curve.max() ?? 0, "force_clicked": maxStage == 2, "taken": cut, "down": hand.downT, "what": pressWhat]); continue
        case "pos": break
        case "wing":
            // One unbroken motion made of many moves (see Hand). The hand goes on living between wings.
            if !AXIsProcessTrusted() { reply(["ok": false, "error": "Accessibility permission missing for the host app"]); continue }
            reply(hand.wing(c, pressAllowed: { p in pressAllowed(c, at: p) }, scrollAllowed: { p in scrollAllowed(c, at: p) })); continue
        case "look":
            // The whole app at a glance (see AXI.look), to compare with the next one.
            if !AXIsProcessTrusted() { reply(["ok": false, "error": "Accessibility permission missing for the host app"]); continue }
            let b = (c["bounds"] as? [NSNumber]).flatMap { $0.count == 4 ? CGRect(x: $0[0].doubleValue, y: $0[1].doubleValue, width: $0[2].doubleValue, height: $0[3].doubleValue) : nil } ?? .zero
            Ghost.pid = pid_t(num("pid", 0))
            let wins = Hand.windowsNow(pid_t(num("pid", 0))).map(\.n) // before the reading: what comes during it is still news
            var o = AXI.look(pid: pid_t(num("pid", 0)), bounds: b)
            o["ok"] = true; o["op"] = op; o["t"] = hand.now(); o["wins"] = wins
            reply(o); continue
        case "pressed": reply(hand.pressedNow()); continue
        case "windows": reply(["ok": true, "op": op, "wins": Hand.windowsNow(pid_t(num("pid", 0))).map(\.n)]); continue
        case "came":
            // Has something come up that whoever steers has not been told about? For the steps, which do not fly.
            hand.lock.lock(); hand.targetPid = pid_t(num("pid", 0)); hand.known = Set((c["known"] as? [NSNumber] ?? []).map(\.intValue)); hand.cameList.removeAll { hand.known.contains($0.n) }; hand.lock.unlock()
            var o: [String: Any] = ["ok": true, "op": op]
            if let s = hand.surprise(busy: !buttonsDown.all.isEmpty) { o["surprise"] = ["n": s.n, "what": s.what, "says": s.says, "asks": s.asks, "t": s.t] }
            reply(o); continue
        case "find":
            // Where a thing is, by name, waited for until it can be touched (see Hand.reach); a click with "aimed" then
            // has to find it under the pointer.
            guard AXIsProcessTrusted(), let b = c["bounds"] as? [NSNumber], b.count == 4 else { reply(["ok": false, "error": "find needs bounds and Accessibility permission"]); continue }
            hand.lock.lock(); hand.targetPid = pid_t(num("pid", 0)); hand.lock.unlock()
            let r = hand.reach(c["q"] as? String ?? "", role: c["role"] as? String, id: (c["id"] as? Bool) == true,
                               bounds: CGRect(x: b[0].doubleValue, y: b[1].doubleValue, width: b[2].doubleValue, height: b[3].doubleValue),
                               patience: num("patience_ms", 1500) / 1000) { takenNow() ? "the user took their input back (Esc ×6)" : nil }
            switch r {
            case .found(let el, let name, let f, let ties, let exact, let waited):
                hand.reached = el
                let q = CGPoint(x: min(max(f.midX, b[0].doubleValue + 2), b[0].doubleValue + b[2].doubleValue - 2),
                                y: min(max(f.midY, b[1].doubleValue + 2), b[1].doubleValue + b[3].doubleValue - 2))
                reply(["ok": true, "op": op, "x": q.x, "y": q.y, "frame": Hand.fr(f), "what": name, "ties": ties, "exact": exact, "waited_ms": waited * 1000, "win": Win.id(el) as Any? ?? NSNull()])
            case .not(let why, let there):
                var o: [String: Any] = ["ok": false, "op": op, "error": why]
                if let there { o["in_sight"] = there }
                reply(o)
            }
            continue
        case "raise": reply(Win.raiseOp(c)); continue
        case "restore": reply(Win.restoreOp(c)); continue
        case "inspect":
            // The element under a point (default: the pointer) — everything it exposes — plus the window there.
            let p = CGPoint(x: num("x", pointer().x), y: num("y", pointer().y))
            var o: [String: Any] = ["ok": true, "op": op, "x": p.x, "y": p.y]
            if !AXIsProcessTrusted() { o["ok"] = false; o["error"] = "Accessibility permission missing for the host app"; reply(o); continue }
            if let el = AXI.hit(p) {
                let info = AXI.inspect(el)
                // brief (per step): drop the attribute dump and ancestor list, keep the rest.
                o["element"] = (c["brief"] as? Bool) == true ? info.filter { $0.key != "attributes" && $0.key != "ancestors" && $0.key != "parameterized_attributes" } : info
            } else { o["element"] = NSNull() }
            o["cg_window"] = topWindow(at: p) ?? NSNull()
            reply(o); continue
        case "tree":
            // Element tree of the windows intersecting a display-local rect (or the window under a point).
            if !AXIsProcessTrusted() { reply(["ok": false, "error": "Accessibility permission missing for the host app"]); continue }
            var rect: CGRect
            var limit = Int(num("limit", 4))
            var process = c["process"] as? String
            if let r = c["rect"] as? [NSNumber], r.count == 4 {
                let origin = (c["display"] as? NSNumber).map { CGDisplayBounds($0.uint32Value).origin } ?? .zero
                rect = CGRect(x: r[0].doubleValue + origin.x, y: r[1].doubleValue + origin.y, width: r[2].doubleValue, height: r[3].doubleValue)
            } else if process != nil, c["x"] == nil {
                // An app and no place: its windows, wherever they and the pointer are.
                var ids = [CGDirectDisplayID](repeating: 0, count: 16), n: UInt32 = 0
                CGGetActiveDisplayList(16, &ids, &n)
                rect = ids.prefix(Int(n)).map(CGDisplayBounds).reduce(CGRect.null) { $0.union($1) }
            } else {
                // The window under a point: AX hit-test (CG's topmost window can be a transparent full-screen one).
                let p = CGPoint(x: num("x", pointer().x), y: num("y", pointer().y))
                guard let el = AXI.hit(p) else { reply(["ok": false, "error": "no accessibility element at \(Int(p.x)),\(Int(p.y))"]); continue }
                let root = AXI.windowRoot(of: el)
                rect = AXI.frame(AXI.many(root, [kAXPositionAttribute, kAXSizeAttribute])) ?? CGRect(x: p.x, y: p.y, width: 1, height: 1)
                process = process ?? String(AXI.pid(el)); limit = 1
            }
            let full = (c["mode"] as? String) == "full"
            var o = AXI.tree(rect: rect, process: process, full: full, clip: (c["clip"] as? Bool) ?? (c["rect"] != nil),
                             maxDepth: Int(num("depth", full ? 60 : 40)), maxNodes: Int(num("max_nodes", full ? 2000 : 250)), limit: limit)
            if let out = c["out"] as? String { try? json(o).write(toFile: out, atomically: true, encoding: .utf8) }
            o.removeValue(forKey: "windows")
            o["ok"] = true; o["op"] = op; o["rect"] = [rect.minX, rect.minY, rect.width, rect.height]
            reply(o); continue
        case "owner":
            let p = CGPoint(x: num("x", pointer().x), y: num("y", pointer().y))
            var o = topWindow(at: p) ?? [:]
            o["ok"] = true; o["op"] = op; o["x"] = p.x; o["y"] = p.y
            reply(o); continue
        default:
            reply(["ok": false, "error": "unknown op \(op)"]); continue
        }
        let p = pointer()
        var o: [String: Any] = ["ok": true, "op": op, "x": p.x, "y": p.y, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
        if ["click", "down", "up", "press", "force_click"].contains(op) { o["down"] = hand.downT; o["what"] = pressWhat }
        reply(o)
    }
    // Whoever was driving is gone: never leave a button held down behind it.
    for b in buttonsDown.all {
        send(CGEvent(mouseEventSource: src, mouseType: b == "right" ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: pointer(), mouseButton: b == "right" ? .right : .left))
    }
    exit(0)
}

// MARK: - watch: UI events as lines, so an agent can wait on the screen instead of polling it

/// Element-equality wrapper (AX refs to the same element are CFEqual, not pointer-equal).
struct AXKey: Hashable {
    let el: AXUIElement
    static func == (a: AXKey, b: AXKey) -> Bool { CFEqual(a.el, b.el) }
    func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
}

final class Watch {
    struct Win { let pid: pid_t; var title: String; let kind: String }
    /// System agents that put up the dialogs an agent most often waits on (permission prompts, banners,
    /// Gatekeeper). Observed by default alongside every regular app.
    static let systemUI: Set<String> = ["com.apple.notificationcenterui", "com.apple.UserNotificationCenter",
                                        "com.apple.CoreServicesUIAgent", "com.apple.coreservices.uiagent",
                                        "com.apple.SecurityAgent", "com.apple.accessibility.universalAccessAuthWarn"]

    let asJSON = argv.contains("--json")
    /// Timeline mode (recordings): every event carries the moment its notification ARRIVED, value changes are
    /// batched per element instead of throttled to one a second, and focus and menus are reported too.
    let exact = argv.contains("--exact")
    let values = argv.contains("--values") || argv.contains("--exact")
    var batch: [AXKey: (first: Double, last: Double, n: Int)] = [:]
    let untils: [String] = argv.indices.filter { argv[$0] == "--until" && $0 + 1 < argv.count }.map { argv[$0 + 1].lowercased() }
    let apps: [String] = argv.indices.filter { argv[$0] == "--app" && $0 + 1 < argv.count }.map { argv[$0 + 1].lowercased() }
    var observers: [pid_t: AXObserver] = [:]
    var names: [pid_t: String] = [:]
    var windows: [AXKey: Win] = [:]
    var lastValue: [AXKey: (at: Double, text: String)] = [:]
    var pendingValue: Set<AXKey> = []
    var lastActivate: (pid: pid_t, at: Double) = (0, 0)
    var lastLine = (text: "", at: 0.0)
    let clock = DateFormatter()
    let debugRaw = ProcessInfo.processInfo.environment["EYE_WATCH_RAW"] != nil

    init() { clock.dateFormat = "HH:mm:ss" }
    func now() -> Double { Date().timeIntervalSinceReferenceDate }

    func wanted(_ app: NSRunningApplication) -> Bool {
        let pid = app.processIdentifier
        guard pid != getpid(), app.localizedName != "eye-capture" else { return false }
        if apps.isEmpty { return app.activationPolicy == .regular || Watch.systemUI.contains(app.bundleIdentifier ?? "") }
        let name = (app.localizedName ?? "").lowercased(), bid = (app.bundleIdentifier ?? "").lowercased()
        return apps.contains { $0 == String(pid) || $0 == bid || name == $0 || name.hasPrefix($0) }
    }

    // MARK: output

    func emit(_ event: String, _ pid: pid_t, _ fields: [String: Any] = [:], initial: Bool = false, at: Double? = nil) {
        let app = names[pid] ?? NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
        var text = "\(event) \(app)"
        if let k = fields["kind"] as? String, !event.hasPrefix(k) { text += " \(k)" }
        if let t = fields["title"] as? String, !t.isEmpty { text += " \"\(t)\"" }
        if let old = fields["from"] as? String { text = "\(event) \(app) \"\(old)\" → \"\(fields["title"] as? String ?? "")\"" }
        if let v = fields["value"] as? String { text += " = \"\(v)\"" }
        if let n = fields["n"] as? Int, n > 1, let a = fields["t"] as? Double, let b = fields["t_last"] as? Double {
            text += " (changed \(n)× in \(Int(((b - a) * 1000).rounded()))ms)"
        }
        if let ts = fields["texts"] as? [String], !ts.isEmpty { text += " — " + ts.map { "\"\($0)\"" }.joined(separator: " ") }
        if let bs = fields["buttons"] as? [String], !bs.isEmpty { text += " [" + bs.joined(separator: " | ") + "]" }
        let matched = !untils.isEmpty && untils.contains { text.lowercased().contains($0) }
        if initial && !matched { return }              // existing state is only reported when it already satisfies --until
        let t = now()
        if text == lastLine.text && t - lastLine.at < 0.4 { return }   // AX double-fires some notifications
        lastLine = (text, t)
        if asJSON {
            var o = fields; o["event"] = initial ? "already-" + event : event; o["app"] = app; o["pid"] = pid
            o["t"] = at ?? Date().timeIntervalSince1970; o["text"] = text; if matched { o["matched"] = true }
            print(json(o))
        } else {
            print("\(clock.string(from: Date())) \(initial ? "already " : "")\(text)")
        }
        if matched { exit(0) }
    }

    // MARK: describing what appeared

    static func role(_ el: AXUIElement) -> (role: String, subrole: String) {
        let v = AXI.many(el, [kAXRoleAttribute, kAXSubroleAttribute])
        return (v[kAXRoleAttribute] as? String ?? "", v[kAXSubroleAttribute] as? String ?? "")
    }
    static func title(_ el: AXUIElement) -> String { AXI.text(AXI.raw(el, kAXTitleAttribute), max: 120) ?? "" }

    /// What a person would read in a window: its texts and its buttons. Bounded walk; dialogs are small.
    static func contents(_ root: AXUIElement) -> (texts: [String], buttons: [String]) {
        var texts: [String] = [], buttons: [String] = [], queue: [(AXUIElement, Int)] = [(root, 0)], seen = 0
        while !queue.isEmpty, seen < 120, texts.count < 4 || buttons.count < 6 {
            let (el, depth) = queue.removeFirst(); seen += 1
            let v = AXI.many(el, [kAXRoleAttribute, kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute, kAXChildrenAttribute])
            let r = v[kAXRoleAttribute] as? String ?? ""
            let label = [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute].lazy
                .compactMap { AXI.text(v[$0], max: 100) }.first { !$0.isEmpty }
            if r == "AXStaticText", let l = label, texts.count < 4, !texts.contains(l) { texts.append(l) }
            if r == "AXButton", let l = (AXI.text(v[kAXTitleAttribute], max: 40) ?? label), !l.isEmpty, buttons.count < 6, !buttons.contains(l) { buttons.append(l) }
            if ["AXSearchField", "AXTextField", "AXComboBox", "AXTextArea", "AXWebArea"].contains(r) { continue }   // their insides aren't what the window says
            if depth < 8, let kids = v[kAXChildrenAttribute] as? [AXUIElement] { queue += kids.prefix(40).map { ($0, depth + 1) } }
        }
        return (texts, buttons)
    }

    /// Window or sheet → fields. Plain document windows report just their title; anything modal, floating
    /// or untitled (dialogs, alerts, sheets, banners, panels) also reports what it says and its buttons.
    func describe(_ el: AXUIElement, _ pid: pid_t) -> [String: Any] {
        let (r, s) = Watch.role(el)
        let kind = r == "AXSheet" ? "sheet" : s == "AXDialog" || s == "AXSystemDialog" ? "dialog"
            : s == "AXFloatingWindow" || s == "AXSystemFloatingWindow" ? "panel" : "window"
        let t = Watch.title(el)
        var o: [String: Any] = ["title": t]
        if kind != "window" { o["kind"] = kind }
        if kind != "window" || t.isEmpty || Watch.systemUI.contains(NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "") {
            let c = Watch.contents(el)
            if !c.texts.isEmpty { o["texts"] = c.texts.filter { $0 != t } }
            if !c.buttons.isEmpty { o["buttons"] = c.buttons }
        }
        return o
    }

    func track(_ el: AXUIElement, _ pid: pid_t, _ fields: [String: Any]) {
        windows[AXKey(el: el)] = Win(pid: pid, title: fields["title"] as? String ?? "", kind: fields["kind"] as? String ?? "window")
        if let obs = observers[pid] { AXObserverAddNotification(obs, el, kAXUIElementDestroyedNotification as CFString, nil) }
    }

    // MARK: AX callbacks

    func handle(_ el: AXUIElement, _ note: String, _ info: CFDictionary?) {
        let at = Date().timeIntervalSince1970   // before any question is put to the app: this is when it happened
        let pid = AXI.pid(el)
        if debugRaw { FileHandle.standardError.write("raw \(note) \(AXI.summary(el))\(info.map { " info=\(($0 as NSDictionary).description.replacingOccurrences(of: "\n", with: " "))" } ?? "")\n".data(using: .utf8)!) }
        switch note {
        case kAXWindowCreatedNotification, kAXSheetCreatedNotification, kAXDrawerCreatedNotification:
            // Content is often filled in a beat after the window exists: describe it once it has settled.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [self] in
                guard windows[AXKey(el: el)] == nil else { return }
                let f = describe(el, pid)
                track(el, pid, f)
                emit(note == kAXSheetCreatedNotification ? "sheet-opened" : "window-opened", pid, f, at: at)
            }
        case kAXUIElementDestroyedNotification:
            guard let w = windows.removeValue(forKey: AXKey(el: el)) else { return }
            var f: [String: Any] = ["title": w.title]; if w.kind != "window" { f["kind"] = w.kind }
            emit(w.kind == "sheet" ? "sheet-closed" : "window-closed", w.pid, f, at: at)
        case kAXTitleChangedNotification:
            let k = AXKey(el: el)
            guard var w = windows[k] else { return }
            let t = Watch.title(el)
            guard t != w.title else { return }
            emit("title-changed", pid, ["from": w.title, "title": t], at: at)
            w.title = t; windows[k] = w
        case kAXFocusedWindowChangedNotification:
            if lastActivate.pid == pid && now() - lastActivate.at < 0.6 { return }   // already said by app-focused
            if windows[AXKey(el: el)] == nil && Watch.role(el).role == "AXWindow" { return }   // brand new: window-opened says it
            let t = Watch.title(el)
            if !t.isEmpty { emit("window-focused", pid, ["title": t], at: at) }   // untitled = a sheet or a window mid-close: noise
        case kAXWindowMiniaturizedNotification:
            emit("window-minimized", pid, ["title": Watch.title(el)], at: at)
        case kAXAnnouncementRequestedNotification:
            // Apps send either a String or an NSAttributedString (Calculator: "Result, 46" with a priority attribute).
            let raw = (info as? [String: Any])?[kAXAnnouncementKey as String]
            let text = ((raw as? NSAttributedString)?.string ?? raw as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { emit("announced", pid, ["title": text], at: at) }
        case kAXValueChangedNotification:
            if exact { valueExact(el, pid, at) } else { valueChanged(el, pid) }
        case kAXFocusedUIElementChangedNotification:
            let (r, _) = Watch.role(el)
            if !r.isEmpty { emit("focus-moved", pid, ["kind": String(r.dropFirst(2)), "title": Watch.label(el)], at: at) }
        case kAXMenuOpenedNotification:
            emit("menu-opened", pid, ["title": Watch.title(el)], at: at)
        case kAXMenuClosedNotification:
            emit("menu-closed", pid, ["title": Watch.title(el)], at: at)
        default: break
        }
    }

    static func label(_ el: AXUIElement) -> String {
        let keys = [kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute]
        let v = AXI.many(el, keys)
        return keys.lazy.compactMap { AXI.text(v[$0], max: 60) }.first { !$0.isEmpty } ?? ""
    }

    /// Timeline mode. The first change of an element is reported at once; changes that follow within a quarter
    /// second are only counted (no question put to an app that is busy drawing) and reported as one line carrying
    /// the first and last moment and how many there were.
    func valueExact(_ el: AXUIElement, _ pid: pid_t, _ at: Double) {
        let k = AXKey(el: el)
        if var b = batch[k] { b.last = at; b.n += 1; batch[k] = b; return }
        if let last = lastValue[k], at - last.at < 0.25 {
            batch[k] = (at, at, 1)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
                guard let b = batch.removeValue(forKey: k) else { return }
                reportValue(el, pid, k, first: b.first, last: b.last, n: b.n)
            }
            return
        }
        reportValue(el, pid, k, first: at, last: at, n: 1)
    }
    func reportValue(_ el: AXUIElement, _ pid: pid_t, _ k: AXKey, first: Double, last: Double, n: Int) {
        let (r, _) = Watch.role(el)
        // A text being typed into, a web page and a scroll bar change value all the time without saying anything.
        guard !r.isEmpty, !["AXTextArea", "AXWebArea", "AXScrollBar", "AXScrollArea"].contains(r) else { return }
        let v = AXI.raw(el, kAXValueAttribute)
        var shown = AXI.text(v, max: 100) ?? (v as? NSNumber)?.stringValue ?? ""
        if r == "AXProgressIndicator", let num = v as? NSNumber {
            let mx = (AXI.raw(el, kAXMaxValueAttribute) as? NSNumber)?.doubleValue ?? 1
            shown = "\(Int((num.doubleValue / (mx > 0 ? mx : 1) * 100).rounded()))%"
        }
        guard !shown.isEmpty else { return }
        if n == 1, lastValue[k]?.text == shown { return }
        lastValue[k] = (last, shown)
        var f: [String: Any] = ["kind": String(r.dropFirst(2)), "value": shown, "el": CFHash(el)]
        let name = Watch.label(el)
        if !name.isEmpty, name != shown { f["title"] = name }
        if n > 1 { f["n"] = n; f["t"] = first; f["t_last"] = last }
        emit("value-changed", pid, f, at: first)
    }

    /// Value changes are leading-edge + trailing throttled per element (≤1/s), so a progress bar reports its
    /// first move, then once a second, and always its final value.
    func valueChanged(_ el: AXUIElement, _ pid: pid_t, trailing: Bool = false) {
        let k = AXKey(el: el)
        if trailing { pendingValue.remove(k) } else if pendingValue.contains(k) { return }
        let (r, _) = Watch.role(el)
        guard ["AXStaticText", "AXProgressIndicator", "AXBusyIndicator", "AXLevelIndicator", "AXValueIndicator"].contains(r) else { return }
        let v = AXI.raw(el, kAXValueAttribute)
        let text = AXI.text(v, max: 100) ?? ""
        let shown = r == "AXProgressIndicator" ? (v as? NSNumber).map { n -> String in
            let mx = (AXI.raw(el, kAXMaxValueAttribute) as? NSNumber)?.doubleValue ?? 1
            return "\(Int((n.doubleValue / (mx > 0 ? mx : 1) * 100).rounded()))%"
        } ?? text : text
        guard !shown.isEmpty else { return }
        // A window's own title text repeats title-changed; a window not announced yet (an alert being filled in)
        // reports its texts with window-opened / sheet-opened instead.
        let top = AXI.raw(el, kAXTopLevelUIElementAttribute).flatMap { AXI.isElement($0) ? ($0 as! AXUIElement) : nil }
            ?? AXI.raw(el, kAXWindowAttribute).flatMap { AXI.isElement($0) ? ($0 as! AXUIElement) : nil }
        if let top {
            if windows[AXKey(el: top)] == nil { return }   // not announced yet: window-opened/sheet-opened will carry its texts
            if Watch.title(top) == shown { return }         // the window's own title text: title-changed says it
        }
        let t = now()
        if let last = lastValue[k] {
            if last.text == shown { return }
            if t - last.at < 1 {
                pendingValue.insert(k)
                DispatchQueue.main.asyncAfter(deadline: .now() + (1 - (t - last.at))) { [self] in valueChanged(el, pid, trailing: true) }
                return
            }
        }
        lastValue[k] = (t, shown)
        emit("value-changed", pid, ["kind": String(r.dropFirst(2)), "value": shown])
    }

    // MARK: wiring

    /// `initial`: windows already up at watch start (only reported if they satisfy --until). `fresh`: the app
    /// just launched, so every window it has is new and reports as opened. Returns false while the app isn't
    /// answering AX yet (an observer attached before then never receives anything).
    @discardableResult
    func observe(_ app: NSRunningApplication, initial: Bool, fresh: Bool = false) -> Bool {
        let pid = app.processIdentifier
        guard observers[pid] == nil else { return true }
        guard wanted(app) else { return true }
        let probe = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(probe, 0.3)
        var wv: CFTypeRef?
        guard AXUIElementCopyAttributeValue(probe, kAXWindowsAttribute as CFString, &wv) == .success else { return false }
        var obs: AXObserver?
        let cb: AXObserverCallbackWithInfo = { _, el, note, info, _ in watcher.handle(el, note as String, info) }
        guard AXObserverCreateWithInfoCallback(pid, cb, &obs) == .success, let obs else { return false }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.3)
        var notes = [kAXWindowCreatedNotification, kAXSheetCreatedNotification, kAXDrawerCreatedNotification, kAXTitleChangedNotification,
                     kAXFocusedWindowChangedNotification, kAXWindowMiniaturizedNotification, kAXAnnouncementRequestedNotification]
        if values { notes.append(kAXValueChangedNotification) }
        if exact { notes += [kAXFocusedUIElementChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification] }
        var ok = 0
        for n in notes where AXObserverAddNotification(obs, root, n as CFString, nil) == .success { ok += 1 }
        guard ok > 0 else { return false }   // not answering AX (yet)
        observers[pid] = obs
        names[pid] = app.localizedName ?? "pid \(pid)"
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        // Windows (and their sheets) that already exist: remember them so closes and title changes report,
        // and if one already says what --until waits for, the wait is over before it started.
        for w in (AXI.raw(root, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
            let f = describe(w, pid)
            track(w, pid, f)
            if initial || fresh { emit(fresh ? "window-opened" : "window", pid, f, initial: initial) }
            for s in (AXI.raw(w, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where Watch.role(s).role == "AXSheet" {
                let sf = describe(s, pid); track(s, pid, sf)
                if initial || fresh { emit(fresh ? "sheet-opened" : "sheet", pid, sf, initial: initial) }
            }
        }
        return true
    }

    func forget(_ pid: pid_t) {
        if let obs = observers.removeValue(forKey: pid) {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        }
        windows = windows.filter { $0.value.pid != pid }
    }

    func start() {
        let ws = NSWorkspace.shared, nc = ws.notificationCenter
        func app(_ n: Notification) -> NSRunningApplication? { n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication }
        nc.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { [self] n in
            guard let a = app(n), wanted(a) else { return }
            names[a.processIdentifier] = a.localizedName
            emit("app-launched", a.processIdentifier)
            // AX isn't answering the instant a process launches: attach once it is (checked 4×/s, up to 10 s).
            func attach(_ tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
                    if a.isTerminated || observe(a, initial: false, fresh: true) || tries <= 0 { return }
                    attach(tries - 1)
                }
            }
            attach(40)
        }
        nc.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [self] n in
            guard let a = app(n), wanted(a) || observers[a.processIdentifier] != nil else { return }
            emit("app-quit", a.processIdentifier)
            forget(a.processIdentifier)
        }
        nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [self] n in
            guard let a = app(n), wanted(a) else { return }
            let pid = a.processIdentifier
            lastActivate = (pid, now())
            let front = AXI.raw(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute).map { Watch.title($0 as! AXUIElement) } ?? ""
            emit("app-focused", pid, ["title": front])
        }
        for a in ws.runningApplications { observe(a, initial: true) }
        let list = observers.keys.compactMap { names[$0] }.sorted()
        let what = apps.isEmpty ? "\(list.count) apps + system dialogs" : list.isEmpty ? "nothing running yet (\(apps.joined(separator: ", ")))" : list.joined(separator: ", ")
        let until = untils.isEmpty ? "" : " until " + untils.map { "\"\($0)\"" }.joined(separator: " or ")
        if asJSON { print(json(["event": "ready", "apps": list, "until": untils, "t": Date().timeIntervalSince1970])) }
        else { print("\(clock.string(from: Date())) ready watching \(what)\(until)") }
    }
}

var watcher: Watch!
func cmdWatch() {
    if argv.contains("--help") || argv.contains("-h") {
        print("""
        usage: watch [--app NAME|BUNDLE_ID|PID]... [--until TEXT]... [--seconds N] [--values] [--exact] [--json]
          One line per UI event, as it happens: app-launched/quit/focused, window-opened/closed/focused/minimized,
          sheet-opened/closed, title-changed, announced (VoiceOver announcements), and with --values
          value-changed for text, progress and level indicators. Dialogs, sheets and banners include what they
          say and their [buttons]. --app (repeatable; name matches as a prefix) limits it to those apps; default
          is every regular app plus system dialogs.
          --until TEXT (repeatable, case-insensitive substring of the line): print the first matching line and
          exit 0. A window that already matches when the watch starts counts ("already …").
          --seconds N: stop after N s; exit 124 if an --until never matched.
          --exact: for a timeline. Every value change (any control, batched per element, never throttled), focus
          moves and menus; with --json each line carries "t", the moment its notification arrived.
        """)
        exit(0)
    }
    guard AXIsProcessTrusted() else { fail("Accessibility permission missing for the host app (System Settings → Privacy & Security → Accessibility)") }
    setvbuf(stdout, nil, _IOLBF, 0)   // a pipe is block-buffered by default; every event must leave now
    signal(SIGPIPE, SIG_DFL)
    onTerminate { exit(0) }
    watcher = Watch()
    if let s = opt("seconds").flatMap(Double.init), s > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + s) {
            if watcher.untils.isEmpty { exit(0) }
            print(watcher.asJSON ? json(["event": "timeout", "seconds": s]) : "\(watcher.clock.string(from: Date())) timeout after \(s.formatted())s — nothing matched")
            exit(124)
        }
    }
    watcher.start()
}

// MARK: - vitals

/// What one process spent, and what the window server put on the display, twenty times a second. No root:
///   proc_pid_rusage   energy billed to the process (nJ, and the share spent on performance cores), CPU time,
///                     instructions, cycles, wakeups
///   SkyLight (private, looked up at run time; a symbol that is gone is simply not reported)
///                     the window server's count of display updates, and the display's refresh period right now
var vitalsTimer: DispatchSourceTimer?
/// `fingers --out FILE [--seconds N]`: what the user's own fingers do on the trackpad, one line per scroll event
/// (t = mach seconds, ph / mo = scroll and momentum phase, dx dy = pixels, x y = where the pointer was). It only
/// listens, and leaves out the events the-eye itself posts.
var fingersOut: FileHandle? = nil
func cmdFingers() {
    guard let outPath = opt("out") else { fail("fingers --out FILE [--seconds N]") }
    FileManager.default.createFile(atPath: outPath, contents: nil)
    guard let out = FileHandle(forWritingAtPath: outPath) else { fail("cannot write \(outPath)") }
    fingersOut = out
    let cb: CGEventTapCallBack = { _, type, e, _ in
        guard type == .scrollWheel, e.getIntegerValueField(.eventSourceUserData) != eyeTag else { return Unmanaged.passUnretained(e) }
        let line = String(format: "{\"t\":%.5f,\"ph\":%lld,\"mo\":%lld,\"dx\":%lld,\"dy\":%lld,\"x\":%.1f,\"y\":%.1f}\n",
                          machSeconds(mach_absolute_time()), e.getIntegerValueField(.scrollWheelEventScrollPhase), e.getIntegerValueField(.scrollWheelEventMomentumPhase),
                          e.getIntegerValueField(.scrollWheelEventPointDeltaAxis2), e.getIntegerValueField(.scrollWheelEventPointDeltaAxis1), e.location.x, e.location.y)
        fingersOut?.write(line.data(using: .utf8)!)
        return Unmanaged.passUnretained(e)
    }
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
                                      eventsOfInterest: CGEventMask(1 << CGEventType.scrollWheel.rawValue), callback: cb, userInfo: nil) else {
        fail("cannot listen to the trackpad (Accessibility / Input Monitoring permission missing for the host app)")
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    let secs = opt("seconds").flatMap(Double.init) ?? 600
    DispatchQueue.main.asyncAfter(deadline: .now() + secs) { exit(0) }
    CFRunLoopRun()
}

func cmdVitals() {
    guard let pid = opt("pid").flatMap(Int32.init), let outPath = opt("out") else { fail("vitals --pid PID --out FILE [--seconds N] [--every 0.05]") }
    FileManager.default.createFile(atPath: outPath, contents: nil)
    guard let out = FileHandle(forWritingAtPath: outPath) else { fail("cannot write \(outPath)") }
    let every = max(0.01, opt("every").flatMap(Double.init) ?? 0.05)

    typealias MainConnection = @convention(c) () -> Int32
    typealias UpdateCount = @convention(c) (Int32, UnsafeMutablePointer<UInt32>, UnsafeMutablePointer<Double>) -> Int32
    typealias VBLDelta = @convention(c) (UInt32) -> UInt64
    let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
    func symbol<T>(_ name: String, _: T.Type) -> T? { sky.flatMap { dlsym($0, name) }.map { unsafeBitCast($0, to: T.self) } }
    let connection = symbol("SLSMainConnectionID", MainConnection.self)?() ?? 0
    let updateCount = symbol("SLSGetPerformanceTotalUpdateCount", UpdateCount.self)
    let vblDelta = symbol("SLSDisplayGetCurrentVBLDeltaInNanoseconds", VBLDelta.self)

    // The display the app's largest on-screen window is on (the main display when it has none).
    var display = CGMainDisplayID()
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        let frames = list.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid }
            .compactMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }
        if let biggest = frames.max(by: { $0.width * $0.height < $1.width * $1.height }) {
            var id = CGDirectDisplayID(0), n: UInt32 = 0
            if CGGetDisplaysWithRect(biggest, 1, &id, &n) == .success, n > 0 { display = id }
        }
    }

    onTerminate { exit(0) }
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "eye.vitals", qos: .utility))
    timer.schedule(deadline: .now(), repeating: every, leeway: .milliseconds(2))
    timer.setEventHandler {
        var info = rusage_info_current()
        let rc = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_CURRENT, $0) }
        }
        guard rc == 0 else { exit(0) }   // the process is gone
        var line = String(format: "{\"t\":%.4f,\"nj\":%llu,\"pnj\":%llu,\"cpu\":%.6f,\"pcpu\":%.6f,\"instr\":%llu,\"cycles\":%llu,\"wk\":%llu",
                          Date().timeIntervalSince1970, info.ri_energy_nj, info.ri_penergy_nj,
                          machSeconds(info.ri_user_time + info.ri_system_time), machSeconds(info.ri_user_ptime + info.ri_system_ptime),
                          info.ri_instructions, info.ri_cycles, info.ri_pkg_idle_wkups + info.ri_interrupt_wkups)
        if let updateCount, connection != 0 {
            var count: UInt32 = 0, at = 0.0
            if updateCount(connection, &count, &at) == 0 { line += ",\"upd\":\(count)" }
        }
        if let vblDelta { let ns = vblDelta(display); if ns > 0 { line += String(format: ",\"vbl\":%.3f", Double(ns) / 1e6) } }
        out.write((line + "}\n").data(using: .utf8)!)
    }
    timer.resume()
    vitalsTimer = timer
    if let s = opt("seconds").flatMap(Double.init), s > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + s) { exit(0) } }
}

// MARK: - main

switch sub {
case "vitals": cmdVitals()
case "fingers": cmdFingers()
case "input": cmdInput()
case "displays": Task { await cmdDisplays() }
case "snapshot": Task { await cmdSnapshot() }
case "raw": cmdRaw()
case "capture": Task { await cmdCapture() }
case "lock": cmdLock()
case "perms": cmdPerms()
case "watch": cmdWatch()
case "release-cursor": CGAssociateMouseAndMouseCursorPosition(1); exit(0)
default:
    print("usage: eye-capture displays | capture --rect x,y,w,h --out f.csv [--seconds N] | snapshot --rect x,y,w,h --out f.png | lock [--seconds N]")
    exit(sub.isEmpty ? 1 : 2)
}
// CFRunLoopRun (not dispatchMain): the lock's event tap is a run-loop source, and the main run
// loop also drains the main dispatch queue the other subcommands use.
CFRunLoopRun()
