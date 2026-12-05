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
"""

struct Options {
    var inputs: [URL] = []
    var output: URL?
    var detail: PhotogrammetrySession.Request.Detail = .medium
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
            switch value(a).lowercased() {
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

func defaultBase(for input: URL) -> URL {
    var name = input.deletingPathExtension().lastPathComponent
    if let r = name.range(of: "-part[0-9]+$", options: .regularExpression) { name.removeSubrange(r) }
    return input.deletingLastPathComponent().appendingPathComponent(name)
}

func printProgress(_ fraction: Double, started: Date) {
    let pct = Int(fraction * 100)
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

@main
struct PhotoScan {
    static func main() async {
        let opts = parseArgs()

        guard PhotogrammetrySession.isSupported else {
            fail("Object Capture isn't supported on this Mac (needs Apple silicon or a Mac with a capable GPU).")
        }

        let input: (folder: URL, count: Int, temp: URL?)
        do { input = try prepareInput(opts.inputs) } catch { fail("\(error)") }
        defer { if let t = input.temp { try? FileManager.default.removeItem(at: t) } }
        guard input.count >= 3 else { fail("found only \(input.count) photos; Object Capture needs at least a few dozen") }
        if input.count < 20 { print("Warning: only \(input.count) photos. 50–150 gives much better results.") }

        let base = opts.output ?? defaultBase(for: opts.inputs[0])
        try? FileManager.default.createDirectory(at: base.deletingLastPathComponent(), withIntermediateDirectories: true)
        let usdz = base.deletingPathExtension().appendingPathExtension("usdz")
        let objDir = URL(fileURLWithPath: base.deletingPathExtension().path + "_obj", isDirectory: true)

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

        print("Building a 3D model from \(input.count) photos (detail: \(opts.detail))")
        let session: PhotogrammetrySession
        do {
            session = try PhotogrammetrySession(input: input.folder, configuration: config)
        } catch {
            fail("could not start Object Capture: \(error)")
        }

        let started = Date()

        struct Outcome { var saved: [URL] = []; var errors = 0; var invalid = 0 }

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
            fail("could not start processing: \(error)")
        }
        let outcome = await watcher.value
        let saved = outcome.saved, errors = outcome.errors, invalid = outcome.invalid

        let secs = Int(Date().timeIntervalSince(started))
        print(String(format: "\nDone in %d:%02d. %d model file(s) written.", secs / 60, secs % 60, saved.count))
        if invalid > 0 { print("\(invalid) photo(s) could not be used.") }
        if saved.isEmpty || errors > 0 {
            print("""
            Tips if the model failed or has holes:
              • Take more photos with more overlap (60–70%), at a steady distance.
              • Dark, shiny or plain surfaces need texture: scanning spray, or a patterned background.
              • Try --unordered if you didn't shoot in order, or --no-mask if the object gets cut off.
            """)
            exit(saved.isEmpty ? 1 : 0)
        }
        print("Blender: File → Import → Universal Scene Description (.usdz) or Wavefront (.obj).")
        print("The scale is arbitrary: scale it in Blender to a known measurement.")
        if opts.open, saved.contains(usdz) {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            p.arguments = [usdz.path]
            try? p.run()
        }
    }
}
