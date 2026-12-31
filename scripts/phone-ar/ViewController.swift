import UIKit
import ARKit
import RealityKit
import Combine
import AVFoundation
import CryptoKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Respect the iPhone’s normal Auto-Lock setting during research AR sessions.
        application.isIdleTimerDisabled = false
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = BenchmarkController()
        self.window = window
        window.makeKeyAndVisible()
    }
}

final class BenchmarkController: UIViewController, ARSessionDelegate {
    private let arView = ARView(frame: .zero, cameraMode: .ar, automaticallyConfigureSession: false)
    private let status = UILabel()
    private let picker = UISegmentedControl(items: ["Original", "Accepted"])
    private let variants = ["original_ar", "accepted_ar"]
    private var models: [Entity] = []
    private var placedAnchor: AnchorEntity?
    private var renderedModel: Entity?
    private var updateSubscription: Cancellable?
    private var tracking = "initializing"
    private var frameDurations: [Double] = []
    private var lastCameraTimestamp: TimeInterval?
    private var cameraIntervals: [Double] = []
    private var normalFrames = 0
    private var depthFrames = 0
    private var renderStart: TimeInterval = 0
    private var planeCount = 0
    private var currentVariant: String { variants[picker.selectedSegmentIndex] }
    private lazy var receiptURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("ar-benchmark-\(UUID().uuidString).jsonl")
    private var interrupted = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        arView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(arView)
        NSLayoutConstraint.activate([arView.topAnchor.constraint(equalTo: view.topAnchor), arView.bottomAnchor.constraint(equalTo: view.bottomAnchor), arView.leadingAnchor.constraint(equalTo: view.leadingAnchor), arView.trailingAnchor.constraint(equalTo: view.trailingAnchor)])
        status.textColor = .white
        status.font = .preferredFont(forTextStyle: .footnote)
        status.numberOfLines = 0
        status.textAlignment = .center
        status.text = "Loading local plant samples"
        picker.selectedSegmentIndex = 0
        picker.addTarget(self, action: #selector(selectVariant), for: .valueChanged)
        let panel = UIStackView(arrangedSubviews: [picker, status])
        panel.axis = .vertical
        panel.spacing = 10
        panel.backgroundColor = UIColor.black.withAlphaComponent(0.8)
        panel.isLayoutMarginsRelativeArrangement = true
        panel.layoutMargins = UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        panel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(panel)
        NSLayoutConstraint.activate([panel.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 12), panel.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -12), panel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8)])
        arView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(place(_:))))
        let latestReceipt = receiptURL.deletingLastPathComponent().appendingPathComponent("latest-receipt.txt")
        try? receiptURL.lastPathComponent.write(to: latestReceipt, atomically: true, encoding: .utf8)
        record(["event": "session-start", "system": UIDevice.current.systemVersion, "hardware": hardwareName(), "worldTracking": ARWorldTrackingConfiguration.isSupported])
        Task { await prepareAR() }
    }

    private func prepareAR() async {
        await loadModels()
        guard models.count == variants.count, ARWorldTrackingConfiguration.isSupported else { return }
        AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
            DispatchQueue.main.async {
                guard let self else { return }
                self.record(["event": "camera-permission", "granted": granted])
                if granted { self.startAR() } else { self.status.text = "Allow camera access in Settings to test AR." }
            }
        }
    }

    private func hardwareName() -> String {
        var systemInfo = utsname()
        uname(&systemInfo)
        return withUnsafeBytes(of: systemInfo.machine) { bytes in
            String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
        }
    }

    private func loadModels() async {
        for name in variants {
            do {
                guard let url = Bundle.main.url(forResource: name, withExtension: "usdz") else { throw CocoaError(.fileNoSuchFile) }
                let start = ProcessInfo.processInfo.systemUptime
                let entity = try await Entity(contentsOf: url)
                let elapsed = ProcessInfo.processInfo.systemUptime - start
                let bounds = entity.visualBounds(relativeTo: entity)
                var materials: [String: Int] = [:]
                var meshes = 0
                func inspect(_ child: Entity) {
                    if let model = child.components[ModelComponent.self] {
                        meshes += 1
                        for material in model.materials { materials[String(describing: type(of: material)), default: 0] += 1 }
                    }
                    for descendant in child.children { inspect(descendant) }
                }
                inspect(entity)
                let sha = SHA256.hash(data: try Data(contentsOf: url)).map { String(format: "%02x", $0) }.joined()
                models.append(entity)
                record(["event": "load", "variant": name, "sha256": sha, "loadSeconds": elapsed, "meshEntities": meshes, "materialTypes": materials, "boundsMeters": [bounds.extents.x, bounds.extents.y, bounds.extents.z], "minimumY": bounds.min.y])
            } catch {
                record(["event": "load-error", "variant": name, "message": error.localizedDescription])
                status.text = "Could not load \(name)"
                return
            }
        }
    }

    private func startAR() {
        let config = ARWorldTrackingConfiguration()
        config.planeDetection = [.horizontal]
        config.environmentTexturing = .automatic
        if ARWorldTrackingConfiguration.supportsSceneReconstruction(.mesh) {
            config.sceneReconstruction = .mesh
            arView.environment.sceneUnderstanding.options.insert(.occlusion)
        }
        if ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth) { config.frameSemantics.insert(.sceneDepth) }
        arView.session.delegate = self
        arView.session.delegateQueue = .main
        arView.session.run(config)
        record(["event": "ar-start", "sceneReconstruction": config.sceneReconstruction == .mesh, "sceneDepth": config.frameSemantics.contains(.sceneDepth), "environmentTexturing": "automatic", "realWorldOcclusion": arView.environment.sceneUnderstanding.options.contains(.occlusion)])
        status.text = "Move your phone slowly over a textured floor; tap to place at actual size."
        updateSubscription = arView.scene.subscribe(to: SceneEvents.Update.self) { [weak self] event in
            self?.onRenderFrame(duration: event.deltaTime)
        }
    }

    @objc private func place(_ gesture: UITapGestureRecognizer) {
        guard models.count == variants.count else { return }
        let point = gesture.location(in: arView)
        guard let hit = arView.raycast(from: point, allowing: .existingPlaneGeometry, alignment: .horizontal).first else {
            status.text = "No tracked horizontal surface here yet. Move the phone slowly and try again."
            record(["event": "placement-miss", "tracking": tracking, "planes": planeCount])
            return
        }
        finishWindow()
        if let anchor = placedAnchor { arView.scene.removeAnchor(anchor) }
        let anchor = AnchorEntity(world: hit.worldTransform)
        arView.scene.addAnchor(anchor)
        placedAnchor = anchor
        record(["event": "placement", "variant": currentVariant, "tracking": tracking, "planes": planeCount, "translationMeters": [hit.worldTransform.columns.3.x, hit.worldTransform.columns.3.y, hit.worldTransform.columns.3.z]])
        attachSelectedModel()
    }

    @objc private func selectVariant() {
        guard placedAnchor != nil else { return }
        finishWindow()
        attachSelectedModel()
    }

    private func attachSelectedModel() {
        guard let anchor = placedAnchor else { return }
        renderedModel?.removeFromParent()
        activeVariant = currentVariant
        let model = models[picker.selectedSegmentIndex].clone(recursive: true)
        anchor.addChild(model)
        renderedModel = model
        renderStart = ProcessInfo.processInfo.systemUptime
        frameDurations = []
        cameraIntervals = []
        normalFrames = 0
        depthFrames = 0
        interrupted = false
        lastCameraTimestamp = nil
        record(["event": "render-start", "variant": currentVariant, "scale": [model.scale.x, model.scale.y, model.scale.z]])
        status.text = "\(currentVariant): sampling 10 seconds. Keep a steady viewpoint."
    }

    private func onRenderFrame(duration: TimeInterval) {
        guard renderStart > 0 else { return }
        frameDurations.append(duration)
        if ProcessInfo.processInfo.systemUptime - renderStart >= 10 { finishWindow() }
    }

    private func finishWindow() {
        guard renderStart > 0 else { return }
        let elapsed = ProcessInfo.processInfo.systemUptime - renderStart
        renderStart = 0
        let sorted = frameDurations.sorted()
        let p95 = sorted.isEmpty ? 0 : sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))] * 1000
        let renderFPS = Double(sorted.count) / max(elapsed, 0.001)
        let cameraFPS = cameraIntervals.isEmpty ? 0 : Double(cameraIntervals.count) / max(cameraIntervals.reduce(0, +), 0.001)
        let variant = activeVariant
        let trackedFraction = Double(normalFrames) / Double(max(1, cameraIntervals.count + 1))
        let complete = elapsed >= 10 && !interrupted && cameraIntervals.count > 0 && trackedFraction >= 0.9 && planeCount > 0
        record(["event": "render-summary", "variant": variant, "elapsedSeconds": elapsed, "sceneUpdateCount": sorted.count, "sceneUpdateFPS": renderFPS, "p95SceneUpdateIntervalMs": p95, "cameraFPS": cameraFPS, "cameraIntervals": cameraIntervals.count, "normalTrackingFrames": normalFrames, "sceneDepthFrames": depthFrames, "planeCount": planeCount, "normalTrackingFraction": trackedFraction, "interrupted": interrupted, "complete": complete])
        status.text = complete ? String(format: "Completed %@: %.1f scene updates/s. Select the other sample to compare.", variant, renderFPS) : "Invalid sample: tracking or duration was insufficient. Tap the ground to try again."
    }
    private var activeVariant = "original_ar"

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard renderStart > 0 else { return }
        if let previous = lastCameraTimestamp { cameraIntervals.append(frame.timestamp - previous) }
        lastCameraTimestamp = frame.timestamp
        if case .normal = frame.camera.trackingState { normalFrames += 1 }
        if frame.sceneDepth != nil { depthFrames += 1 }
    }

    func session(_ session: ARSession, cameraDidChangeTrackingState camera: ARCamera) {
        tracking = String(describing: camera.trackingState)
        record(["event": "tracking", "state": tracking])
    }

    func session(_ session: ARSession, didAdd anchors: [ARAnchor]) {
        planeCount += anchors.filter { $0 is ARPlaneAnchor }.count
    }

    func session(_ session: ARSession, didRemove anchors: [ARAnchor]) {
        planeCount = max(0, planeCount - anchors.filter { $0 is ARPlaneAnchor }.count)
    }

    func sessionWasInterrupted(_ session: ARSession) {
        interrupted = true
        finishWindow()
        record(["event": "session-interrupted"])
        status.text = "AR interrupted. Return and tap the ground to resample."
    }

    func sessionInterruptionEnded(_ session: ARSession) {
        record(["event": "interruption-ended"])
    }

    func session(_ session: ARSession, didFailWithError error: Error) {
        interrupted = true
        finishWindow()
        record(["event": "ar-error", "message": error.localizedDescription])
        status.text = error.localizedDescription
    }

    private func record(_ event: [String: Any]) {
        let payload = event.merging(["uptimeSeconds": ProcessInfo.processInfo.systemUptime]) { existing, _ in existing }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]), let line = String(data: data, encoding: .utf8) else { return }
        print("CREATOR_AR \(line)")
        if !FileManager.default.fileExists(atPath: receiptURL.path) { FileManager.default.createFile(atPath: receiptURL.path, contents: nil) }
        if let handle = try? FileHandle(forWritingTo: receiptURL) {
            defer { try? handle.close() }
            try? handle.seekToEnd()
            try? handle.write(contentsOf: data + Data([10]))
        }
    }
}
