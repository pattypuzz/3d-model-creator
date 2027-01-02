# 3D Model Creator

A double-click macOS desktop app for generating **3D models (.glb)** from an image or a text prompt
via [fal.ai](https://fal.ai). It can also draw a **concept reference image** (Gemini/OpenAI), run a
**multi-model design critique** (Gemini/OpenAI/Anthropic), **preview the GLB live** in a lit 3D
scene, and **save it** wherever you choose. No terminal, no localhost — just open the app.

This is a standalone tool. It is its own project and does not touch any other repo.

---

## Quick start

```bash
# Node 22.12 or newer is required by the pinned Electron package.
eval "$(fnm env --shell bash)"; fnm use 22

cd "/path/to/3d-model-creator"
npm ci               # install the exact locked dependencies

npm start            # launch the app window
```

Then in the app:

1. Go to **Settings** and paste at least your **FAL** key (from the fal.ai dashboard). Optionally add
   **GEMINI**, **OPENAI**, and/or **ANTHROPIC** keys for concept images and critique. Click **Save securely**
   to encrypt a key through macOS Keychain, or **Use for session** to keep it in memory until you quit.
2. Go to **Generate**. Pick a model, then either drop/choose an image or type a prompt (prompt works
   with the Rodin model). Click **Generate 3D**. The result previews live and is saved to your output
   folder.
3. Optional: type a concept prompt and click **Generate reference image** to draw an input image
   first; or type what it *should* look like and click **Critique** to get feedback from every
   available vision model.

---

## Build a Mac package

```bash
npm run dist
```

This produces a local QA `.app` and `.dmg` in `dist/`. The QA build is not
configured for Apple notarization and is intended for controlled developer testing.

For authorized outside-App-Store distribution, first ensure a valid Developer ID
Application signing identity is installed and an authorized `notarytool` Keychain
profile is available. Select the exact authorized signing identity with `CSC_NAME`.
The release command refuses to build without them.

```bash
export CSC_NAME="YOUR_DEVELOPER_ID_APPLICATION_IDENTITY"
export APPLE_KEYCHAIN_PROFILE=YOUR_NOTARY_PROFILE
npm run dist:release -- --preflight
npm run dist:release
```

The second command builds both Mac architectures, signs with Developer ID and
hardened runtime, notarizes the app and signed disk image, staples each ticket,
and checks the result with Gatekeeper. The preflight checks local prerequisites
without contacting Apple. Use the uniquely named `dist/developer-id-*` output
from a successful release run. Before release, also verify an actual quarantined
install with default Gatekeeper settings on each supported architecture and a Mac
without developer tools. See Apple's [notarization guidance](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
and [Developer ID certificate guidance](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/).

### Update check

On launch the app quietly checks GitHub
([`pattypuzz/3d-model-creator`](https://github.com/pattypuzz/3d-model-creator)) for a newer release. If
one exists, a banner appears with a **Download** link (and a Dismiss). It
does **not** self-install — you download the new `.dmg` and replace the app yourself. The check fails
silently when offline, when there are no releases yet, or when rate-limited — it never blocks launch.

---

## How keys work (local-only, encrypted)

- You enter each key **once** in the in-app **Settings** screen (password fields).
- When you choose Save securely, each key is encrypted with Electron `safeStorage` (which uses the **macOS Keychain**) and the
  ciphertext is written to `keys.enc` inside the app's private `userData` directory
  (`~/Library/Application Support/3D Model Creator/keys.enc`) — **not** in this project folder.
- A key is **decrypted into memory only at the moment an API call is made**, then discarded. A
  plaintext key is **never** written to disk and **never** logged.
- Settings shows which keys are saved, along with masked hints for keys currently held in memory.
  Opening Settings does not query the Keychain or decrypt saved keys.
- If secure storage is unavailable, select **Use for session** to keep a key in memory until the app
  quits. Secure saves fail without writing plaintext.
- **The renderer (the web page) never sees a key.** All networking and all key handling happen in the
  Electron main process; the page talks to it only through a narrow, explicit `preload` bridge.

To remove a key, click **Clear** next to it in Settings (this deletes it from `keys.enc`).

---

## Models & providers

| Provider  | Used for                                | Key name    |
| --------- | --------------------------------------- | ----------- |
| fal.ai    | 3D generation (Tripo / Rodin / Hunyuan) | `FAL`       |
| Gemini    | concept images (Imagen) + critique      | `GEMINI`    |
| OpenAI    | concept images (gpt-image-1) + critique | `OPENAI`    |
| Anthropic | critique only (no image generation)     | `ANTHROPIC` |

fal 3D models:

- **Tripo v2.5** (`tripo3d/tripo/v2.5/image-to-3d`) — image only; cheap + fast, the iterate model.
- **Rodin / Hyper3D** (`fal-ai/hyper3d/rodin`) — image **or** prompt; the clean final.
- **Hunyuan3D v2** (`fal-ai/hunyuan3d/v2`) — image only.

> **Cost note:** fal bills your account per generation (~$0.05–0.50). Concept and critique providers
> bill per call. All provider keys except FAL are optional.

---

## Output folder

By default models are saved to `~/Documents/3D Model Creator/output`. Use **Change folder…** to pick
any directory. If HELM's `apps/helm/public/models` directory exists on this machine, a **Use HELM
models** shortcut appears so you can drop generated assets straight into the HELM app.

## Library

The **Library** tab browses every `.glb` in the active output folder, newest-first (each shows name,
relative date, and size; `*.raw.glb` files are tagged **RAW**). Click an item to load it into the same
3D preview (the bytes are read in the main process and parsed in the renderer with the meshopt decoder
— no filesystem exposure). Each item has **Reveal in Finder**, **USDZ preview**, and **Delete** (with a
confirm; deletes are guarded to the active output folder). The list stays **live**: the main process watches the active
output folder (`fs.watch`, debounced) and the Library updates automatically whenever it changes on
disk — including models added from **outside** the app (e.g. a CLI generation) — with no manual
refresh. It also refreshes after a new generation, when you change the output folder, and via the
**Refresh** button. Empty folder → a "No models yet" state.

### USDZ export (Quick Look / iOS AR)

Generation and Library items can save a `.preview.usdz` beside the GLB via three.js `USDZExporter`.
Use **Model Editor → Mobile AR** for the verified native conversion path. Native publication requires
supported geometry, opacity and material-binding proof. Optical appearance and device playback still
require review on the target device.

---

## Project layout

```
3D Model Creator/
├─ package.json            # electron + electron-builder; scripts: start, dist, check
├─ main.js                 # Electron main process — windows, IPC handlers, ALL networking + keys
├─ preload.js              # contextBridge: exposes window.gen3d.* (the only renderer surface)
├─ lib/
│  ├─ keyStore.js          # safeStorage (Keychain) encrypt/decrypt of keys.enc
│  ├─ falClient.js         # @fal-ai/client: upload image to fal storage → subscribe → result
│  ├─ falModels.js         # Tripo / Rodin / Hunyuan adapters + tolerant GLB-url extraction
│  ├─ optimize.mjs         # explicitly selected research/detail-preserving optimization profiles
│  ├─ library.js           # list/guard saved models in the output dir (pure; unit-tested)
│  ├─ version.js           # tiny semver-gt compare for the update-check banner (pure; unit-tested)
│  ├─ concept.js           # prompt → reference image (picks an available provider)
│  ├─ critique.js          # image → feedback from every available vision provider
│  └─ providers/
│     ├─ shared.js         # critique prompt, fetch-with-timeout, mime detect
│     ├─ gemini.js         # Imagen + Gemini vision
│     ├─ openai.js         # gpt-image-1 + gpt-4o vision
│     ├─ anthropic.js      # Claude vision (critique only)
│     └─ index.js          # registry: availability driven by which keys are present
├─ renderer/
│  ├─ index.html           # UI (Generate + Library + Settings tabs); strict CSP
│  ├─ styles.css
│  └─ app.js               # UI logic + Three.js live preview (parses GLB bytes; MeshoptDecoder wired)
└─ scripts/
   └─ check.mjs            # non-GUI sanity check of the lib modules (npm run check)
```

## Security notes (Electron)

- `contextIsolation: true`, `nodeIntegration: false` — the page has no Node access.
- The renderer reaches the main process only through the explicit `preload.js` bridge.
- A strict `Content-Security-Policy` in `index.html` allows only `self` + the jsDelivr CDN (for
  three.js + the meshopt decoder) and the `data:` / `blob:` schemes needed for images. The page makes
  **no** direct calls to fal/OpenAI/Gemini/Anthropic — those happen in the main process.
- The preview never loads a GLB by file path. The main process reads the GLB bytes and sends them to
  the renderer over IPC, which parses them with `GLTFLoader.parse(...)` — no filesystem exposure.

## Full-detail generation and recovery

The Generate tab selects a smaller exact-compression GLB only when the delivery compiler verifies the
decoded streams and keeps the embedded textures. Otherwise the original GLB is saved. The default
checked raw-source option also saves the provider original beside a compressed output. The Model Editor
imports that original when available. Reduced geometry and textures require separate visual evidence.
Exact-compressed files require a compatible Meshopt decoder.

Both Generate and Model Editor keep local request receipts. An interrupted known request resumes for
the same input, including after a scene revision change. A submission without a confirmed provider
request ID is held for review of the provider history. Successfully downloaded bytes are kept in the
local recovery folder if publication fails. No automatic second paid POST is issued.

## Verify without launching

```bash
npm run check     # requires + exercises the pure lib logic (no Electron, no network, no keys)
```

## iScape plant enhancement

Open **Catalog** for read-only access to the clean iScape playground hub
(`iscape-ai-suite-dev/pilot_catalogPlants`). Google Application Default Credentials
must already be authorized for the copied catalog asset buckets. Choose an exact
plant slug and select its owned cutout and GLB variants. The app copies them
into an immutable local workspace with their record IDs, hashes and provenance.

In **Enhance**, restore a cutout with the local commercial FLUX.2 Klein 4B
engine, regenerate a separate candidate, or change a GLB's material settings.
The tool also has a texture-only AI operation and conservative Blender geometry
repair. A geometry repair that cannot prove a safe improvement is rejected.

Open **Review queue** to compare each candidate with its exact parent under
matched lighting. For a 2D cutout, inspect edges and the natural stem crown. Approve only plant-only assets with no visible soil, ground patch, or soil disc under the plant. Select **Keep current** or **Use candidate**, then save the
decision. Export an accepted version to a separate folder. PNG and GLB exports
include source/version evidence. A matching original catalog AR package enables
local USDZ conversion and placement validation; any AR conversion failure is
explicit in the export receipt. No action in this workflow publishes a catalog
asset.

### Local engines

The app opens with its bundled Electron, JavaScript and Sharp dependencies.
Local image processing, AI models, conversion, and some native diagnostics use
additional optional workers. In **Settings → Plant enhancement → Local engine
setup**, select **Open runtime folder** to open the predictable user-local directory
`~/Library/Application Support/3D Model Creator/Runtimes`. This location also works
when launched from Finder with the standard macOS PATH. Refresh local engines
after setup. The status checks paths and Python module presence, and the workers
perform their existing model hashes, data checks and hardware checks when run.

- **Blender**: install Blender 4.5 LTS from [Blender](https://www.blender.org/download/lts/4-5/)
  into `/Applications` or the runtime folder. USDZ uses the existing local
  converter and the system `/usr/bin/usdchecker`. The plant export route also accepts a Homebrew checker, while the other native workflows require the system tool. The Blender-bundled interpreter can run the
  standard Python animation worker. Blender redistribution is governed by its
  [GPL licensing](https://www.blender.org/about/license/); the app expects a separately installed copy.
- **Image Python**: install a supported Python interpreter from [Python.org](https://www.python.org/downloads/macos/).
  Create a dedicated virtual environment and install Pillow and NumPy.
  In Terminal, after opening the runtime folder from Settings, run:

  ```bash
  cd "$HOME/Library/Application Support/3D Model Creator/Runtimes"
  python3 -m venv image/.venv
  image/.venv/bin/python -m pip install pillow numpy
  ```

  This enables standard cutout processing and PBR image workers. These are
  isolated environments; their dependencies are not installed into system Python.
- **WebP geometry delivery**: install Google's `cwebp` command from the [WebP tools distribution](https://developers.google.com/speed/webp/docs/precompiled)
  or Homebrew's `webp` package. On Finder launch the app finds it under
  `/opt/homebrew/bin`, `/usr/local/bin`, or `Runtimes/bin/cwebp`. The latter
  requires a runnable encoder with any libraries it needs. Existing exact RGBA
  verification retains the source if lossless conversion cannot be proved.
- **SwinIR detail**: create a separate `swinir/.venv` Python environment with
  Pillow, NumPy, SciPy, PyTorch, and Spandrel. The learned worker requires Apple
  Metal support. Obtain the [official classical 2× model](https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth)
  in `Runtimes/swinir/001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth`. The existing
  worker verifies SHA-256 `2032ebf8f401dd3ce2fae5f3852117cb72101ec6ed8358faa64c2a3fa09ed4ac`
  before use. Keep learned restoration optional.
- **FLUX.2 Klein 4B**: create or install the isolated, licensed MFLUX runtime in
  `Runtimes/mflux` with `.venv/bin/mflux-generate-flux2-edit`, `.venv/bin/mflux-generate-flux2`,
  Python, offline Hugging Face cache and `weights/flux2-klein-4b-q4`.
  FLUX.2 Klein 4B weights are Apache 2.0.
- **BiRefNet**: place its isolated Python environment in `Runtimes/matting`
  with `.venv/bin/python` (ONNX Runtime, NumPy, Pillow) and
  `birefnet-matting.onnx`. The worker verifies the pinned MIT weight hash.
  The regeneration receipt identifies whether semantic matting was available.
- **MLX photo fitting**: provision `Runtimes/mlx/.venv` with the existing MLX,
  Pillow and NumPy runtime. Feature-level source eligibility still applies.
- **Object Capture and Metal analysis**: install Xcode or the macOS Command Line
  Tools. Actual RealityKit hardware support is verified by the Object Capture worker.

Existing developer runtime locations and explicit `ISCAPE_PLANT_BLENDER`,
`ISCAPE_PLANT_MFLUX_HOME`, `ISCAPE_PLANT_MATTING_HOME`, `ISCAPE_PLANT_PYTHON`,
`ISCAPE_PLANT_SUPERRES_PYTHON`, `ISCAPE_PLANT_SUPERRES_MODEL`, `ISCAPE_MLX_PYTHON`,
and `ISCAPE_CWEBP` overrides are supported. The app does not automatically
install or download dependencies or model weights. It does not upload plant
references or call paid APIs for these enhancement operations.

For desktop workflow QA, run
`node scripts/plant-workflow-e2e.cjs OUTPUT_DIRECTORY SCREENSHOT_DIRECTORY`
with authorized playground credentials and configured local engines. The script
uses a fresh Electron profile and writes only into the supplied QA directories.

### Growth Studio (local estimates)

Import an owned GLB from Catalog, then open Growth Studio and choose the asset. The seven age milestones are read from the clean catalog's existing growth projection (planting, years 1/3/5/10/20 and mature). Imports made before growth metadata was included can be reimported from Catalog. All stages are adjustable source-based geometry estimates: the local Blender worker independently matches height and spread, adjusts crown form, and thins only identifiable foliage cards. Juvenile branching and flowering are not inferred from size alone.

Compare fitted plant detail or true relative scale using linked orbit controls. Review each stage separately and approve before export. The local export includes its GLB, ground-free transparent rendered PNG, generated USDZ when structure/bounds validation succeeded, and a provenance receipt. Catalog records and the accepted source version remain intact.

The triangle count is capped at the source mesh's count; the tool displays measured output size and AR validation status. Real device frame time and botanically accurate age-specific forms still require separate evaluation. The tool does not claim an AI-generated seedling or a seasonal bloom prediction.

#### Age-anchor and component-profile experiments

For plants with two independently supplied owned catalog meshes, import both. Choose the later-stage model as the source and optionally select a distinct early-stage model for planting through Year 3. The tool verifies both imported source hashes and rejects byte-identical duplicates in the same record. Source roles are assigned by the reviewer, not inferred from filenames. The stage receipt names the actual source and records large scaling changes; exact age, cultivar and organ fidelity remain unverified.

For calibrated models, the Experimental component growth option is enabled only when the accepted GLB hash exactly matches a tested source. It retains and thins inferred stem, foliage and bloom groups for smooth hydrangea, English lavender, silver bush lupine, Douglas iris and pineapple guava. These are illustrative visual profiles. A pre-flowering planting scenario does not assert that every young specimen is flowerless. Profile exports require verified source and output hashes and a fresh approval bound to the candidate. The source mesh is retained. Pineapple sage remains a scratch experiment because the original has additional authored vertex colors the production worker does not yet validate.

For the exact tested Douglas iris model, the optional seed-grown scenario uses vegetative fans at planting and Year 1, followed by the existing flowering-season profiles. Its USDA Plant Guide reference describes flowering by the second year under specific propagation conditions. The catalog dimensions and selected component fractions are illustrative assumptions; the default nursery-stock interpretation remains available.

#### Local age-photo reference review

Choose **Attach photos…** in Growth Studio and select a schema-1 JSON manifest beside its original image files. Use a separate manifest for each catalog taxon. Images are copied into the private local workspace and verified by SHA-256; the original files are untouched. Choose a reference set before generation, then use **Compare with real photo** to inspect the rendered stage beside the selected photograph. Record **Pass** or **Needs work** with review notes. A current appearance pass is required before you can approve the stage and export its master or derivatives. Every new verdict is saved in the review history and requires a fresh stage approval. The reference set and its stage assignments are saved in the job, and approval and export verify the copied bytes and exact source version. The export receipt contains attribution, rights and observation metadata, with no reference images embedded.

A species-level observation may supply visual context for a cultivar of that same species, without establishing cultivar identity or exact age. Only an exact taxon observation with elapsed years since landscape planting matching a milestone is treated as exact landscape-age evidence. Juvenile, established and mature-like appearances provide contextual comparisons; flowering-only and unknown-age flowering observations remain unassigned context. Photographs support human review and do not drive geometry or assert photographic exact-age ground truth.

The same manifest can be validated independently:

```sh
node scripts/validate-age-photos.cjs MANIFEST_JSON REFERENCE_DIRECTORY
node --test scripts/validate-age-photos.test.cjs scripts/growth-photos.test.cjs scripts/growth-appearance.test.cjs
```

For ShareAlike photos, record the exact license as `CC-BY-SA-3.0` or `CC-BY-SA-4.0`. Growth Studio retains the license, attribution and evidence URL and marks these images `private-visual-review-only`. Importing a photo does not authorize redistribution.

Schema 1 uses `references[]` with a local image filename, exact `taxon` (`grain`, `scientificName`, and `cultivar` when applicable), `sourceUrl`, `attribution`, `license`, `licenseEvidenceUrl`, `sha256`, and `observations[]`. Each observation records its age `convention`, `label`, `ageYears` (null for appearance-only), `appearance`, `ageSourceUrl`, and `context`. Biological age, age after landscape planting, and nursery stock age are distinct conventions. The validator checks local image hashes and metadata, rejects duplicate bytes and paths escaping the reference directory, and retains unconfirmed licenses for private visual review. Passing validation requires human review of photographic age, taxon and permissions. Species references cannot establish exact cultivar identity. Reference images are held locally for visual review under the stated source terms; the tool does not authorize further image use.

To support a timed stage, include `observation.documentation` with a stable specimen ID, observation and planting dates, planting-source URL, starting stock, propagation, site, management, phenology, continuity and documented measured dimensions. Dimensions record `unit`, height and spread ranges (`minimum`, `maximum`), source URL, measurement basis and method. Older photo records remain available as context. A repeated stage requires distinct dated observations of the same plant or renewing colony in compatible seasonal conditions. A visual approval never certifies the scientific age trajectory.

#### Local packaged app QA

For an isolated arm64 QA package, use `CSC_IDENTITY_AUTO_DISCOVERY=false ./node_modules/.bin/electron-builder --dir --mac --arm64`. Copy the resulting app bundle to a dedicated new directory under `~/Developer/_out/` before signing. Seal and verify the explicitly isolated local QA bundle with:

```sh
node scripts/sign-local-qa-package.cjs "/absolute/path/to/Developer/_out/QA_DIRECTORY/3D Model Creator.app"
```

The helper accepts only a packaged app under the local scratch directory. It applies an ad-hoc signature for local testing, with no signing identity or application installation. The clean-profile QA harness runs `scripts/clean-install-smoke.cjs` with an isolated home and Finder-like PATH. It uses Chromium’s test-only mock keychain to prevent its cookie subsystem from requesting the host keychain, enters no API keys, and verifies that the app has never requested secure storage for the empty profile. Normal launches retain the native OS keychain, including Chromium’s own keychain integration. To exercise the packaged Growth Studio photo workflow, set `ISCAPE_GROWTH_TEST_EXECUTABLE` to that bundle's `Contents/MacOS/3D Model Creator` executable and run `scripts/growth-photo-e2e.cjs` with its ordinary output, screenshot and local reference-manifest arguments.

#### Apple Vision reference silhouette (developer diagnostic)

On an Apple Silicon Mac, extract individual foreground-mask proposals from a local reference photograph into a new directory:

```sh
xcrun swift scripts/apple-vision-mask.swift REFERENCE_IMAGE NEW_OUTPUT_DIRECTORY
```

Use the masks as coarse crown and trunk outline evidence for manual geometry fitting. Thin foliage, gaps, intertwined plants and background objects still require inspection. The diagnostic does not replace the catalog cutout matte, embed reference pixels in a mesh, or establish plant age.

#### Advanced local growth tools

Open **Growth Studio → Advanced local tools**. All three operations create local review evidence; they do not replace catalog assets or approve a normal growth stage.

- **3D from photos:** choose 12–240 overlapping photographs of one individual specimen, confirm rights, age convention and source/identity notes. The native RealityKit worker checks hardware support and writes a separate USDZ proposal with input image hashes and validation receipt. A scan may include pots, soil, background or torn foliage; inspect the whole asset before using it.
- **AR geometry analysis:** generate two distinct sets from the same catalog source and dimensions, select a stage and compare against the other set. The local Metal pass measures triangle and projected alpha-fragment work across three paired views. Currently supports the validated single static indexed mesh, embedded PNG alpha MASK subset. Offline raster metrics are not phone frame rate.
- **Photo outline fit (experimental):** choose a prepared exact-source bundle as documented in `scripts/growth-photo-fit/README.md`. Set `ISCAPE_MLX_PYTHON` to an existing local MLX Python environment with Pillow and NumPy when needed. The current profile supports the specific validated normalized red maple and reference-render hash. It creates separate GLB/USDZ and matched before/after previews plus measured silhouette and provenance receipts. Exact cultivar, organ density, age and actual phone performance remain separate review criteria.

The native workers use the installed macOS developer toolchain. No model download or installation is performed automatically.
