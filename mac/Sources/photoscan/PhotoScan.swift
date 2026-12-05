// photoscan: turn a folder or ZIP of photos into a 3D model with Apple's Object Capture.
//
//   photoscan scan-20261205-1510.zip
//   photoscan scan-part1.zip scan-part2.zip --detail full
//   photoscan ~/Pictures/my-photos -o ~/Desktop/cn80 --format obj

import Foundation
import RealityKit

let usage = """
Usage: photoscan <photos folder | scan.zip ...> [options]

Options:
  -o, --output <path>     Output base path (default: next to the input, named after it)
  -d, --detail <level>    preview | reduced | medium | full | raw   (default: medium)
  -f, --format <fmt>      usdz | obj | both                        (default: both)
      --unordered         Photos were not taken in order around the object
      --normal-features   Use normal feature sensitivity (default is high, which helps
                          with dark, shiny or low-texture objects)
      --no-mask           Keep the background (by default it is masked out)
      --open              Open the USDZ when done
  -h, --help              Show this help

Output: <base>.usdz and/or <base>_obj/ (OBJ + MTL + textures). Both import into Blender.
Existing models are never overwritten: a new run adds -2, -3… to the name.
Several different scans (e.g. scan-*.zip) are built one after another, each on its own;
only -part1, -part2… ZIPs of the same scan are combined.
"""

struct Options {
    var inputs: [URL] = []
    var output: URL?
    var detail: PhotogrammetrySession.Request.Detail = .medium
    var detailName = "medium"
    var format = "both"
    var ordered = true
    var highSensitivity = true
    var masking = true
    var open = false
}

enum CLIError: Error, CustomStringConvertible {
    case message(String)
    var description: String { if case .message(let m) = self { return m }; return "" }
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(("error: " + msg + "\n").data(using: .utf8)!)
    exit(1)
}

func parseArgs() -> Options {
    var o = Options()
    var args = Array(CommandLine.arguments.dropFirst())
    if args.isEmpty { print(usage); exit(0) }
    func value(_ flag: String) -> String {
        guard !args.isEmpty else { fail("\(flag) needs a value") }
        return args.removeFirst()
    }
    while !args.isEmpty {
        let a = args.removeFirst()
        switch a {
        case "-h", "--help": print(usage); exit(0)
        case "-o", "--output": o.output = URL(fileURLWithPath: (value(a) as NSString).expandingTildeInPath)
        case "-d", "--detail":
            o.detailName = value(a).lowercased()
            switch o.detailName {
            case "preview": o.detail = .preview
            case "reduced": o.detail = .reduced
            case "medium": o.detail = .medium
            case "full": o.detail = .full
            case "raw": o.detail = .raw
            default: fail("unknown detail level (use preview, reduced, medium, full or raw)")
            }
        case "-f", "--format":
            o.format = value(a).lowercased()
            guard ["usdz", "obj", "both"].contains(o.format) else { fail("format must be usdz, obj or both") }
        case "--unordered": o.ordered = false
        case "--normal-features": o.highSensitivity = false
        case "--no-mask": o.masking = false
        case "--open": o.open = true
        default:
            if a.hasPrefix("-") { fail("unknown option \(a)\n\n\(usage)") }
            o.inputs.append(URL(fileURLWithPath: (a as NSString).expandingTildeInPath))
        }
    }
    if o.inputs.isEmpty { fail("no input given\n\n\(usage)") }
    return o
}

let imageExtensions: Set<String> = ["jpg", "jpeg", "heic", "heif", "png", "tif", "tiff"]

func isDirectory(_ url: URL) -> Bool {
    var dir: ObjCBool = false
    return FileManager.default.fileExists(atPath: url.path, isDirectory: &dir) && dir.boolValue
}

func images(in dir: URL) -> [URL] {
    let fm = FileManager.default
    guard let e = fm.enumerator(at: dir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else { return [] }
    return e.compactMap { $0 as? URL }
        .filter { imageExtensions.contains($0.pathExtension.lowercased()) && !$0.path.contains("__MACOSX") }
        .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
}

func unzip(_ zip: URL, to dest: URL) throws {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
    p.arguments = ["-x", "-k", zip.path, dest.path]
    try p.run()
    p.waitUntilExit()
    if p.terminationStatus != 0 { throw CLIError.message("could not unzip \(zip.lastPathComponent)") }
}

/// Gathers all photos into one folder, in capture order.
func prepareInput(_ inputs: [URL]) throws -> (folder: URL, count: Int, temp: URL?) {
    let fm = FileManager.default
    for i in inputs where !fm.fileExists(atPath: i.path) { throw CLIError.message("not found: \(i.path)") }

    // A single plain folder of photos can be used as it is.
    if inputs.count == 1, isDirectory(inputs[0]) {
        let imgs = images(in: inputs[0])
        if imgs.count == (try? fm.contentsOfDirectory(atPath: inputs[0].path).filter { imageExtensions.contains(($0 as NSString).pathExtension.lowercased()) }.count) {
            return (inputs[0], imgs.count, nil)
        }
    }

    let temp = fm.temporaryDirectory.appendingPathComponent("photoscan-\(UUID().uuidString)")
    let gathered = temp.appendingPathComponent("images")
    try fm.createDirectory(at: gathered, withIntermediateDirectories: true)
    // Sort ZIP parts naturally so part2 comes after part1 and photo order is kept.
    let sorted = inputs.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }
    var n = 0
    for (i, input) in sorted.enumerated() {
        var found: [URL] = []
        if isDirectory(input) {
            found = images(in: input)
        } else if input.pathExtension.lowercased() == "zip" {
            let dest = temp.appendingPathComponent("part\(i)")
            print("Unzipping \(input.lastPathComponent)…")
            try unzip(input, to: dest)
            found = images(in: dest)
        } else if imageExtensions.contains(input.pathExtension.lowercased()) {
            found = [input]
        } else {
            throw CLIError.message("don't know what to do with \(input.lastPathComponent)")
        }
        for img in found {
            n += 1
            let target = gathered.appendingPathComponent(String(format: "%05d.%@", n, img.pathExtension.lowercased()))
            if (try? fm.linkItem(at: img, to: target)) == nil { try fm.copyItem(at: img, to: target) }
        }
    }
    return (gathered, n, temp)
}

/// The scan name for an input: "scan-20261205-1248-part2.zip" -> ".../scan-20261205-1248".
func basePath(for input: URL) -> String {
    var path = input.standardizedFileURL.path
    if path.hasSuffix("/") { path.removeLast() }
    if imageExtensions.contains(input.pathExtension.lowercased()) {
        return (path as NSString).deletingLastPathComponent   // loose photos group by their folder
    }
    if !isDirectory(input) { path = (path as NSString).deletingPathExtension }
    if let r = path.range(of: "-part[0-9]+$", options: .regularExpression) { path.removeSubrange(r) }
    return path
}

/// Groups inputs into scans: parts of one export belong together, different scans don't.
func groupScans(_ inputs: [URL]) -> [(base: String, inputs: [URL])] {
    var order: [String] = []
    var groups: [String: [URL]] = [:]
    for i in inputs {
        let b = basePath(for: i)
        if groups[b] == nil { order.append(b) }
        groups[b, default: []].append(i)
    }
    return order.map { (base: $0, inputs: groups[$0]!) }
}

/// Never overwrite an earlier model: add -2, -3… until the names are free.
func freeOutputBase(_ base: String, format: String) -> String {
    let fm = FileManager.default
    func taken(_ b: String) -> Bool {
        (format != "obj" && fm.fileExists(atPath: b + ".usdz")) || (format != "usdz" && fm.fileExists(atPath: b + "_obj"))
    }
    var candidate = base, n = 2
    while taken(candidate) { candidate = "\(base)-\(n)"; n += 1 }
    return candidate
}

func printProgress(_ fraction: Double, started: Date) {
    let pct = min(100, max(0, Int(fraction * 100)))
    let elapsed = Date().timeIntervalSince(started)
    var eta = ""
    if fraction > 0.03 {
        let remaining = elapsed / fraction - elapsed
        eta = String(format: "  ~%d:%02d left", Int(remaining) / 60, Int(remaining) % 60)
    }
    let bar = String(repeating: "█", count: pct / 4) + String(repeating: "░", count: 25 - pct / 4)
    print("\r  \(bar) \(pct)%\(eta)     ", terminator: "")
    fflush(stdout)
}

struct Outcome { var saved: [URL] = []; var errors = 0; var invalid = 0 }

/// Builds one model from one scan. Returns true if at least one model file was written.
func buildModel(inputs: [URL], outputBase: String, opts: Options) async -> Bool {
    func problem(_ msg: String) -> Bool {
        FileHandle.standardError.write(("error: " + msg + "\n").data(using: .utf8)!)
        return false
    }

    let input: (folder: URL, count: Int, temp: URL?)
    do { input = try prepareInput(inputs) } catch { return problem("\(error)") }
    defer { if let t = input.temp { try? FileManager.default.removeItem(at: t) } }
    guard input.count >= 3 else { return problem("found only \(input.count) photos; Object Capture needs at least a few dozen") }
    if input.count < 20 { print("Warning: only \(input.count) photos. 50–150 gives much better results.") }

    var base = outputBase
    if base.lowercased().hasSuffix(".usdz") { base = String(base.dropLast(5)) }
    try? FileManager.default.createDirectory(atPath: (base as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    base = freeOutputBase(base, format: opts.format)
    let usdz = URL(fileURLWithPath: base + ".usdz", isDirectory: false)
    let objDir = URL(fileURLWithPath: base + "_obj", isDirectory: true)

    var requests: [PhotogrammetrySession.Request] = []
    if opts.format != "obj" { requests.append(.modelFile(url: usdz, detail: opts.detail)) }
    if opts.format != "usdz" {
        try? FileManager.default.createDirectory(at: objDir, withIntermediateDirectories: true)
        requests.append(.modelFile(url: objDir, detail: opts.detail))
    }

    var config = PhotogrammetrySession.Configuration()
    config.sampleOrdering = opts.ordered ? .sequential : .unordered
    config.featureSensitivity = opts.highSensitivity ? .high : .normal
    config.isObjectMaskingEnabled = opts.masking

    print("Building \((base as NSString).lastPathComponent) from \(input.count) photos (detail: \(opts.detailName))")
    let session: PhotogrammetrySession
    do {
        session = try PhotogrammetrySession(input: input.folder, configuration: config)
    } catch {
        return problem("could not start Object Capture: \(error)")
    }

    let started = Date()
    let watcher = Task { () -> Outcome in
        var r = Outcome()
        do {
            outer: for try await output in session.outputs {
                switch output {
                case .inputComplete:
                    print("  Photos loaded, reconstructing…")
                case .requestProgress(_, let fraction):
                    printProgress(fraction, started: started)
                case .requestComplete(_, let result):
                    if case .modelFile(let url) = result {
                        r.saved.append(url)
                        print("\n  Saved \(url.path)")
                    }
                case .requestError(_, let error):
                    r.errors += 1
                    print("\n  Request failed: \(error)")
                case .invalidSample(let id, let reason):
                    r.invalid += 1
                    if r.invalid <= 10 { print("\n  Photo \(id) not usable: \(reason)") }
                case .skippedSample(let id):
                    r.invalid += 1
                    if r.invalid <= 10 { print("\n  Photo \(id) skipped") }
                case .automaticDownsampling:
                    print("\n  Photos were downsampled to fit in memory")
                case .processingCancelled:
                    print("\n  Cancelled")
                    break outer
                case .processingComplete:
                    break outer
                @unknown default:
                    break
                }
            }
        } catch {
            r.errors += 1
            print("\n  Object Capture stopped: \(error)")
        }
        return r
    }

    do {
        try session.process(requests: requests)
    } catch {
        watcher.cancel()
        return problem("could not start processing: \(error)")
    }
    let outcome = await watcher.value

    let secs = Int(Date().timeIntervalSince(started))
    print(String(format: "\nDone in %d:%02d. %d model file(s) written.", secs / 60, secs % 60, outcome.saved.count))
    if outcome.invalid > 0 { print("\(outcome.invalid) photo(s) could not be used.") }
    if outcome.saved.isEmpty || outcome.errors > 0 {
        print("""
        Tips if the model failed or has holes:
          • Take more photos with more overlap (60–70%), at a steady distance.
          • Dark, shiny or plain surfaces need texture: scanning spray, or a patterned background.
          • Try --unordered if you didn't shoot in order, or --no-mask if the object gets cut off.
        """)
    }
    if opts.open, FileManager.default.fileExists(atPath: usdz.path) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = [usdz.path]
        try? p.run()
    }
    return !outcome.saved.isEmpty
}

@main
struct PhotoScan {
    static func main() async {
        let opts = parseArgs()

        guard PhotogrammetrySession.isSupported else {
            fail("Object Capture isn't supported on this Mac (needs Apple silicon or a Mac with a capable GPU).")
        }

        // A folder of loose photos given alongside nothing else is one scan; ZIPs are grouped by name.
        let scans = groupScans(opts.inputs)
        if opts.output != nil, scans.count > 1 {
            fail("-o can only be used with one scan, but these are \(scans.count) different scans")
        }
        if scans.count > 1 {
            print("Found \(scans.count) separate scans; building a model for each:")
            for s in scans { print("  • \((s.base as NSString).lastPathComponent) (\(s.inputs.count) file(s))") }
            print("")
        }

        var built = 0
        for (i, scan) in scans.enumerated() {
            if scans.count > 1 { print("[\(i + 1)/\(scans.count)] ", terminator: "") }
            var base = opts.output?.path ?? scan.base
            if opts.output == nil, opts.detailName != "medium" { base += "-\(opts.detailName)" }
            if await buildModel(inputs: scan.inputs, outputBase: base, opts: opts) { built += 1 }
            print("")
        }

        if built > 0 {
            print("Blender: File → Import → Universal Scene Description (.usdz) or Wavefront (.obj).")
            print("Switch the viewport to Material Preview to see the colours.")
            print("The scale is arbitrary: scale it in Blender to a known measurement.")
        }
        exit(built == scans.count ? 0 : 1)
    }
}
