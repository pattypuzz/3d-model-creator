// Local reference silhouette extraction. Run with xcrun swift on macOS.
import Foundation
import Vision
import CoreImage
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count == 3 else {
    throw NSError(domain: "GrowthReferenceMask", code: 1,
                  userInfo: [NSLocalizedDescriptionKey: "Usage: xcrun swift apple-vision-mask.swift INPUT_IMAGE NEW_OUTPUT_DIRECTORY"])
}
let input = URL(fileURLWithPath: args[1]).standardizedFileURL
let output = URL(fileURLWithPath: args[2], isDirectory: true).standardizedFileURL
let files = FileManager.default
var isDirectory: ObjCBool = false
guard files.fileExists(atPath: input.path, isDirectory: &isDirectory), !isDirectory.boolValue,
      !files.fileExists(atPath: output.path) else {
    throw NSError(domain: "GrowthReferenceMask", code: 2,
                  userInfo: [NSLocalizedDescriptionKey: "Provide a local input image and a new output directory."])
}
let handler = VNImageRequestHandler(url: input)
let request = VNGenerateForegroundInstanceMaskRequest()
let start = Date()
try handler.perform([request])
guard let observation = request.results?.first, !observation.allInstances.isEmpty else {
    throw NSError(domain: "GrowthReferenceMask", code: 3,
                  userInfo: [NSLocalizedDescriptionKey: "No foreground instances were found."])
}
try files.createDirectory(at: output, withIntermediateDirectories: false)
let context = CIContext()
for id in observation.allInstances {
    let mask = try observation.generateScaledMaskForImage(forInstances: IndexSet(integer:id), from:handler)
    let image = CIImage(cvPixelBuffer:mask)
    guard let cg = context.createCGImage(image, from:image.extent),
          let destination = CGImageDestinationCreateWithURL(output.appendingPathComponent("mask-\(id).png") as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw NSError(domain: "GrowthReferenceMask", code: 4, userInfo: [NSLocalizedDescriptionKey: "Could not export mask."])
    }
    CGImageDestinationAddImage(destination, cg, nil)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "GrowthReferenceMask", code: 5, userInfo: [NSLocalizedDescriptionKey: "Could not finalize mask."])
    }
    print("Instance \(id): \(cg.width)x\(cg.height)")
}
print("Instances: \(observation.allInstances.count); elapsed: \(Date().timeIntervalSince(start)) sec")
