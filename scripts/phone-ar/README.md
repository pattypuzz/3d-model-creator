# Physical iPhone plant AR benchmark

These standalone tools compare the exact source and accepted USDZ exports from Creator on a physical iPhone. They require locally supplied assets and ordinary Apple development signing for the native benchmark. They do not require the desktop Creator app, an iScape app target, Firebase, paid APIs, or an external file host.

## Sample preparation

Create the local `Assets` directory next to this README, and copy the intended reference and candidate export into it under these names:

- `Assets/original_ar.usdz`
- `Assets/accepted_ar.usdz`

Preserve the source filenames and paths in your own run notes. Verify the copied bytes against their original SHA-256 hashes and write a local receipt using `shasum -a 256 Assets/original_ar.usdz Assets/accepted_ar.usdz > assets.sha256`. These files and the generated Xcode project are ignored by Git.

## Native RealityKit and ARKit test

Install Xcode and XcodeGen. Run `xcodegen generate` in this directory. Open `CreatorPhoneAR.xcodeproj` and choose your own Apple development team and a unique bundle ID for this test app. Alternatively supply `CREATOR_AR_BUNDLE_ID` and `CREATOR_AR_TEAM_ID` as `xcodebuild` settings. Use existing local signing credentials or a development profile that includes your physical test iPhone. Select that phone in Xcode. Check machine load, disk availability and any shared build lock before compiling.

```sh
xcodebuild -project CreatorPhoneAR.xcodeproj \
  -scheme CreatorPhoneAR -configuration Debug \
  -destination 'generic/platform=iOS' \
  CREATOR_AR_BUNDLE_ID=YOUR_UNIQUE_BUNDLE_ID \
  CREATOR_AR_TEAM_ID=YOUR_DEVELOPMENT_TEAM_ID \
  CONFIGURATION_BUILD_DIR="$PWD/build" build
codesign --verify --strict build/CreatorPhoneAR.app
xcrun devicectl device install app --device YOUR_PHYSICAL_DEVICE_UDID build/CreatorPhoneAR.app
xcrun devicectl device process launch --device YOUR_PHYSICAL_DEVICE_UDID YOUR_UNIQUE_BUNDLE_ID
```

1. Unlock the iPhone and grant the test app camera access.
2. Move the phone slowly over a textured horizontal floor. Tap an open ground location when tracking has initialized. Stand far enough back to see the full-size plant.
3. Observe Original from a steady viewpoint for the complete 10-second window. Inspect color, leaf edges, occlusion, ground contact and authored scale. Then move around safely for a separate visual check.
4. Tap Accepted and repeat the sampling from the same viewpoint and lighting. The app retains the placement anchor for the comparison. Document visual differences independently of the measurements.
5. Retrieve the unique app-local JSONL receipt. Each launch creates a new receipt and writes the latest filename to `Documents/latest-receipt.txt` in the test app's data container. Camera imagery and depth pixels are never persisted.

```sh
DEVICE_UDID=YOUR_PHYSICAL_DEVICE_UDID
BUNDLE_ID=YOUR_UNIQUE_BUNDLE_ID
xcrun devicectl device copy from --device "$DEVICE_UDID" \
  --domain-type appDataContainer --domain-identifier "$BUNDLE_ID" \
  --source Documents/latest-receipt.txt --destination ./latest-receipt.txt
xcrun devicectl device copy from --device "$DEVICE_UDID" \
  --domain-type appDataContainer --domain-identifier "$BUNDLE_ID" \
  --source "Documents/$(cat latest-receipt.txt)" --destination ./device-ar-benchmark.jsonl
```

The receipt records native load time, exact SHA-256, RealityKit mesh entities, material types, bounds, world tracking, existing-plane raycast placement, camera cadence, scene update cadence and depth availability. It records whether LiDAR scene reconstruction, real-world occlusion and automatic environment texturing are enabled. A valid 10-second window requires an active tracked plane, measured camera intervals, ≥90% normal tracking, and no interruption. The reported `boundsMeters` and `minimumY` are entity-relative visual bounds. They exclude the root entity’s own transform, so a Z-up USD asset may report its authored axes before RealityKit’s root orientation conversion. To verify ground contact and upright size, also measure bounds relative to a world-space identity parent and capture the root transform before making any axis or offset changes. The scene update rate counts RealityKit callbacks per second. GPU presentation FPS, visual material parity, species fidelity and ground contact need independent evidence.

## Apple AR Quick Look comparison without signing

The local Python helper serves the two exact assets and a page linking to AR Quick Look using the USDZ MIME type and Safari's `rel="ar"` links. It binds only to the specified private IPv4 address, uses a random URL path, serves only the two explicit asset routes and HTML, and shuts down automatically after the specified duration (default 600 seconds). It does not accept uploads or persist camera images. Check the machine's load guard before starting the foreground server and leave it running only while needed.

```sh
python3 quicklook-server.py --bind YOUR_PRIVATE_LAN_IPV4 --seconds 300
```

Open the printed URL using Safari on the physical iPhone connected to the same private network. Tap Original and choose AR, then place the plant and inspect it in a textured open area. Repeat with Accepted from the same location and lighting. A request log confirms the asset was requested from the server. Actual visual appearance and camera placement require direct physical observation. Quick Look does not provide the same-anchor measurements in the native test above.

The temporary AR harness respects the iPhone’s normal Auto-Lock setting. An older installed build disabled the idle timer while foregrounded; close that build before switching back to the device’s normal workflow.
