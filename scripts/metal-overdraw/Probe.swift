import Foundation
import Metal
import MetalKit
import CoreFoundation
import CryptoKit

struct Case: Decodable {
    let name: String; let azimuth: Int; let vertices: String; let atlas: String
    let cutoff: Float; let triangles: Int; let sourceSHA256: String; let atlasSHA256: String; let verticesSHA256: String; let clippedVertexCount: Int
}
guard CommandLine.arguments.count == 2 else {
    fputs("Usage: metal-probe <prepared-case-folder>\n", stderr)
    exit(1)
}
guard let device = MTLCreateSystemDefaultDevice() else {
    fputs("Metal GPU unavailable\n", stderr)
    exit(1)
}
let queue = device.makeCommandQueue()!
let msl = """
#include <metal_stdlib>
using namespace metal;
struct VOut { float4 position [[position]]; float2 uv; };
vertex VOut projected(device const float4 *v [[buffer(0)]], uint id [[vertex_id]]) {
    VOut o; o.position=float4(v[id].xy,0,1); o.uv=v[id].zw; return o;
}
fragment half2 countAlpha(VOut in [[stage_in]], texture2d<float> atlas [[texture(0)]],
                          constant float &cutoff [[buffer(0)]]) {
    constexpr sampler sampling(coord::normalized, address::repeat, filter::linear);
    float a=atlas.sample(sampling,in.uv).a;
    return half2(1.0h, a>=cutoff ? 1.0h : 0.0h);
}
"""
let library = try device.makeLibrary(source: msl, options: nil)
let descriptor = MTLRenderPipelineDescriptor()
descriptor.vertexFunction=library.makeFunction(name:"projected")
descriptor.fragmentFunction=library.makeFunction(name:"countAlpha")
descriptor.colorAttachments[0].pixelFormat = .rg16Float
descriptor.colorAttachments[0].isBlendingEnabled=true
descriptor.colorAttachments[0].sourceRGBBlendFactor = .one
descriptor.colorAttachments[0].destinationRGBBlendFactor = .one
descriptor.colorAttachments[0].rgbBlendOperation = .add
let pipeline=try device.makeRenderPipelineState(descriptor:descriptor)
let width=512
let td=MTLTextureDescriptor.texture2DDescriptor(pixelFormat:.rg16Float,width:width,height:width,mipmapped:false)
td.usage=[.renderTarget,.shaderRead]
td.storageMode = .shared
let target=device.makeTexture(descriptor:td)!
let pass=MTLRenderPassDescriptor()
pass.colorAttachments[0].texture=target
pass.colorAttachments[0].clearColor=MTLClearColorMake(0,0,0,0)
pass.colorAttachments[0].loadAction = .clear
pass.colorAttachments[0].storeAction = .store
let loader=MTKTextureLoader(device:device)
func measure(_ data:Data,_ atlas:MTLTexture,_ threshold:Float) -> [String:Any] {
    let buffer=data.withUnsafeBytes { device.makeBuffer(bytes:$0.baseAddress!,length:$0.count,options:.storageModeShared)! }
    var times=[Double]()
    for _ in 0..<6 {
        let cb=queue.makeCommandBuffer()!
        let encoder=cb.makeRenderCommandEncoder(descriptor:pass)!
        encoder.setRenderPipelineState(pipeline)
        encoder.setCullMode(.none)
        encoder.setVertexBuffer(buffer,offset:0,index:0)
        encoder.setFragmentTexture(atlas,index:0)
        var cutoff=threshold
        encoder.setFragmentBytes(&cutoff,length:MemoryLayout<Float>.size,index:0)
        encoder.drawPrimitives(type:.triangle,vertexStart:0,vertexCount:data.count/16)
        encoder.endEncoding();cb.commit();cb.waitUntilCompleted()
        precondition(cb.status == .completed,"Metal command failed")
        times.append((cb.gpuEndTime-cb.gpuStartTime)*1000)
    }
    var raw=[UInt16](repeating:0,count:width*width*2)
    raw.withUnsafeMutableBytes { target.getBytes($0.baseAddress!,bytesPerRow:width*4,from:MTLRegionMake2D(0,0,width,width),mipmapLevel:0) }
    var submitted=0, displayed=0, touched=0, opaquePixels=0,maxDepth=0
    for i in 0..<(width*width) {
        let r=Int(Float16(bitPattern:raw[2*i]))
        let g=Int(Float16(bitPattern:raw[2*i+1]))
        precondition(g<=r)
        submitted+=r; displayed+=g; if r>0 { touched+=1 }; if g>0 {opaquePixels+=1};maxDepth=max(maxDepth,r)
    }
    precondition(maxDepth<2048,"FP16 additive precision limit")
    let steady=times.dropFirst().sorted()
    return ["submitted":submitted,"alphaSurviving":displayed,"alphaRejected":submitted-displayed,
            "rasterPixels":touched,"coveredPixels":opaquePixels,"maxDepth":maxDepth,
            "gpuMedianMs":steady[steady.count/2],"gpuSamplesMs":times,
            "atlasWidth":atlas.width,"atlasHeight":atlas.height]
}
let solidDesc=MTLTextureDescriptor.texture2DDescriptor(pixelFormat:.rgba8Unorm,width:1,height:1,mipmapped:false)
solidDesc.usage = .shaderRead;solidDesc.storageMode = .shared
let solid=device.makeTexture(descriptor:solidDesc)!
var white:[UInt8]=[255,255,255,255]
white.withUnsafeBytes { solid.replace(region:MTLRegionMake2D(0,0,1,1),mipmapLevel:0,withBytes:$0.baseAddress!,bytesPerRow:4) }
let square:[Float] = [-0.5,-0.5,0,0, 0.5,-0.5,1,0, 0.5,0.5,1,1,
                     -0.5,-0.5,0,0, 0.5,0.5,1,1, -0.5,0.5,0,1]
let doubleSquare=square+square
let fixture=doubleSquare.withUnsafeBytes { Data($0) }
let calibration=measure(fixture,solid,0.5)
precondition(calibration["submitted"] as! Int == 131072 && calibration["alphaSurviving"] as! Int == 131072 && calibration["maxDepth"] as! Int == 2 && calibration["coveredPixels"] as! Int == 65536)
var transparent:[UInt8]=[255,255,255,0]
transparent.withUnsafeBytes { solid.replace(region:MTLRegionMake2D(0,0,1,1),mipmapLevel:0,withBytes:$0.baseAddress!,bytesPerRow:4) }
let transparentCalibration=measure(fixture,solid,0.5)
precondition(transparentCalibration["submitted"] as! Int == 131072 && transparentCalibration["alphaSurviving"] as! Int == 0 && transparentCalibration["coveredPixels"] as! Int == 0)
let folder=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
let cases=try JSONDecoder().decode([Case].self,from:Data(contentsOf:folder.appendingPathComponent("cases.json")))
func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}
let expected = Set(["baseline", "candidate"].flatMap { name in
    [0, 60, 120].map { angle in "\(name)-\(angle)" }
})
let actual = Set(cases.map { "\($0.name)-\($0.azimuth)" })
guard cases.count == expected.count && actual == expected else {
    fputs("Invalid manifest: expected baseline/candidate at 0, 60 and 120 degrees.\n", stderr)
    exit(1)
}
// Read and validate every input before beginning case measurements.
var inputs: [(Case, Data, Data)] = []
for c in cases {
    guard c.vertices == "\(c.name)-\(c.azimuth).bin",
          c.atlas == "\(c.name).png",
          c.triangles > 0 && c.triangles <= Int.max / 48,
          c.cutoff.isFinite && (0...1).contains(c.cutoff),
          c.clippedVertexCount >= 0 else {
        fputs("Invalid case metadata.\n", stderr)
        exit(1)
    }
    let verts=try Data(contentsOf:folder.appendingPathComponent(c.vertices))
    let atlasData=try Data(contentsOf:folder.appendingPathComponent(c.atlas))
    guard verts.count == c.triangles * 48,
          sha256(verts) == c.verticesSHA256,
          sha256(atlasData) == c.atlasSHA256 else {
        fputs("Prepared data count or hash mismatch.\n", stderr)
        exit(1)
    }
    inputs.append((c, verts, atlasData))
}
var rows=[[String:Any]]()
for (c, verts, atlasData) in inputs {
    let tex=try loader.newTexture(data:atlasData,options:[.SRGB:false,.origin:MTKTextureLoader.Origin.topLeft,.generateMipmaps:false])
    var m=measure(verts,tex,c.cutoff)
    m["name"]=c.name;m["angle"]=c.azimuth;m["triangles"]=c.triangles;m["sourceSHA"]=c.sourceSHA256;m["atlasSHA"]=c.atlasSHA256;m["verticesSHA"]=c.verticesSHA256;m["clippedVertexCount"]=c.clippedVertexCount
    rows.append(m);print(c.name,c.azimuth,m["submitted"]!,m["alphaSurviving"]!,m["gpuMedianMs"]!)
}
let report:[String:Any]=["device":device.name,"resolution":width,"calibration":calibration,"transparentCalibration":transparentCalibration,"rows":rows]
try JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys]).write(to:folder.appendingPathComponent("results.json"), options: .withoutOverwriting)
