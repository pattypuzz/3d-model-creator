import Foundation
import RealityKit
import CryptoKit

@available(macOS 12.0, *)
@main
struct ObjectCapture {
    static func println(_ event: String, _ message: String, _ fraction: Double? = nil) {
        var data: [String: Any] = ["event": event, "message": message]
        if let fraction { data["progress"] = fraction }
        if let bytes = try? JSONSerialization.data(withJSONObject: data),
           let line = String(data: bytes, encoding: .utf8) {
            print(line)
            fflush(stdout)
        }
    }

    static func main() async {
        do {
            guard PhotogrammetrySession.isSupported else { throw CaptureError("Object Capture is unavailable on this Mac.") }
            let args = CommandLine.arguments
            if args.count == 2 && args[1] == "--check" {
                println("supported", "RealityKit PhotogrammetrySession is supported.")
                return
            }
            guard args.count == 4 else { throw CaptureError("Usage: object-capture INPUT_DIRECTORY NEW_OUTPUT_DIRECTORY PROVENANCE_JSON") }
            guard let provenance = try JSONSerialization.jsonObject(with: Data(args[3].utf8)) as? [String: Any],
                  let rights = provenance["rights"] as? String, ["owned", "authorized"].contains(rights),
                  provenance["sameSpecimen"] as? Bool == true,
                  let convention = provenance["ageConvention"] as? String,
                  ["appearance-only", "biological-years", "years-after-landscape-planting", "nursery-stock-years"].contains(convention),
                  (convention == "appearance-only" ? provenance["ageYears"] is NSNull : ((provenance["ageYears"] as? Double).map { $0.isFinite && $0 >= 0 } ?? false)),
                  let notes = provenance["notes"] as? String, !notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw CaptureError("Explicit photo rights, same specimen, age convention and source notes are required.")
            }
            let input = URL(fileURLWithPath: args[1]).resolvingSymlinksInPath()
            let output = URL(fileURLWithPath: args[2]).standardizedFileURL
            let fm = FileManager.default
            guard output.path.hasPrefix(output.deletingLastPathComponent().resolvingSymlinksInPath().path + "/"),
                  !fm.fileExists(atPath: output.path),
                  try input.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true else {
                throw CaptureError("Provide a regular input directory and a new output directory.")
            }
            let suffixes: Set<String> = ["jpg", "jpeg", "png", "heic", "tif", "tiff"]
            let files = try fm.contentsOfDirectory(at: input, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                .filter { suffixes.contains($0.pathExtension.lowercased()) }.sorted { $0.lastPathComponent < $1.lastPathComponent }
            guard (12...240).contains(files.count) else { throw CaptureError("Provide 12 to 240 overlapping photographs of the same specimen.") }
            try fm.createDirectory(at: output, withIntermediateDirectories: false)
            let copies = output.appendingPathComponent("photos")
            try fm.createDirectory(at: copies, withIntermediateDirectories: false)
            let expected = (provenance["expectedImages"] as? [[String: String]]) ?? []
            let expectedHashes = Dictionary(expected.map { ($0["file"] ?? "", $0["sha256"] ?? "") }, uniquingKeysWith: { _, second in second })
            if !expected.isEmpty && (expectedHashes.count != files.count || expected.count != files.count) {
                throw CaptureError("Selected image snapshot does not match input directory.")
            }
            var source = provenance
            source.removeValue(forKey: "expectedImages")
            var inputs = [[String: Any]]()
            var totalBytes = 0
            for (index, file) in files.enumerated() {
                let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
                guard values.isRegularFile == true, values.isSymbolicLink != true,
                      let size = values.fileSize, size > 0, size <= 40_000_000 else {
                    throw CaptureError("Every reference must be a regular photo under 40 MB.")
                }
                totalBytes += size
                guard totalBytes <= 2_000_000_000 else { throw CaptureError("Photo folder exceeds 2 GB.") }
                let originalHash = SHA256.hash(data: try Data(contentsOf: file)).map { String(format: "%02x", $0) }.joined()
                if !expected.isEmpty && expectedHashes[file.lastPathComponent] != originalHash {
                    throw CaptureError("Selected image changed before copying.")
                }
                let target = copies.appendingPathComponent(String(format: "%04d", index) + "." + file.pathExtension.lowercased())
                try fm.copyItem(at: file, to: target)
                let copiedHash = SHA256.hash(data: try Data(contentsOf: target)).map { String(format: "%02x", $0) }.joined()
                guard originalHash == copiedHash else { throw CaptureError("Photo changed while copying.") }
                inputs.append(["file": file.lastPathComponent, "copy":target.lastPathComponent, "sha256":copiedHash])
            }
            var config = PhotogrammetrySession.Configuration()
            config.sampleOrdering = .unordered
            config.featureSensitivity = .normal
            let session = try PhotogrammetrySession(input: copies, configuration: config)
            let model = output.appendingPathComponent("proposal.usdz")
            try session.process(requests: [.modelFile(url: model, detail: .reduced)])
            let start = Date()
            var completed = false
            var requestFailed = false
            var requestCompleted = false
            var warnings = [String]()
            for try await event in session.outputs {
                switch event {
                case .processingComplete: completed = true
                case .processingCancelled: throw CaptureError("Object Capture was canceled.")
                case .requestComplete: requestCompleted = true
                case .requestProgress(_, let fraction): println("progress", "Reconstructing geometry", fraction)
                case .requestError(_, let error): requestFailed = true; warnings.append(String(describing: error))
                case .invalidSample(let id, let reason): warnings.append("Invalid sample \(id): \(reason)")
                case .skippedSample(let id): warnings.append("Skipped sample \(id)")
                default: break
                }
                if completed { break }
            }
            guard completed, requestCompleted, !requestFailed, fm.fileExists(atPath: model.path) else {
                throw CaptureError("Object Capture did not produce a proposal: " + warnings.joined(separator: "; "))
            }
            let bytes = try Data(contentsOf: model)
            let receipt: [String: Any] = ["schema": 1, "engine": "RealityKit PhotogrammetrySession", "detail": "reduced",
                "status": "reconstructed-local-proposal", "inputCount": inputs.count, "inputs": inputs,
                "warnings": warnings, "source": source, "durationSeconds": Date().timeIntervalSince(start), "output": model.lastPathComponent,
                "sha256": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
                "bytes": bytes.count, "review": "Visual fidelity, exact taxon, source age, scale and mobile performance require review."]
            try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]).write(to: output.appendingPathComponent("receipt.json"), options: .withoutOverwriting)
            println("complete", "Local USDZ proposal reconstructed.", 1)
        } catch {
            println("error", String(describing: error))
            exit(1)
        }
    }
}

struct CaptureError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}
