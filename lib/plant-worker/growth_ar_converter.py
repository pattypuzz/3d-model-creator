"""Headless GLB -> USDZ via Blender (Draco/quantization + materials native).
Usage: blender -b --python blender_glb2usdz.py -- <in.glb> <out.usdz> [heightM] [previewPng]
- heightM>0: uniformly scale so tallest axis == that height (real-world size).
- previewPng: also render a 640px EEVEE preview (neutral even lighting) for review/scoring.
Legacy exports downscale textures to <=1024; preserve-textures mode retains
source dimensions and renders the exported USDZ for review."""
import bpy, sys, math
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0,str(Path(__file__).parent))
from native_vertex_colors import restore_native_vertex_colors
from mathutils import Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
inp, outp = argv[0], argv[1]
target_h = float(argv[2]) if len(argv) > 2 and argv[2] else 0.0
preview = argv[3] if len(argv) > 3 and argv[3] else None
preserve_textures = len(argv) > 4 and argv[4] == "preserve-textures"

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=inp)
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']

def world_bbox():
    mn = Vector((1e18,) * 3); mx = Vector((-1e18,) * 3)
    for o in meshes:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            for i in range(3):
                mn[i] = min(mn[i], w[i]); mx[i] = max(mx[i], w[i])
    return mn, mx

# real-world scale
if target_h > 0 and meshes:
    mn, mx = world_bbox(); cur = mx[2] - mn[2]
    if cur > 1e-6:
        s = target_h / cur
        e = bpy.data.objects.new("scaler", None); bpy.context.scene.collection.objects.link(e)
        for o in list(bpy.context.scene.objects):
            if o is not e and o.parent is None: o.parent = e
        e.scale = (s, s, s); bpy.context.view_layer.update()

# export USDZ FIRST — before adding any camera/world/lights, so those render-only
# objects (esp. the world's baked .hdr environment) never leak into the package.
# outp == "-" => preview-only mode (skip USDZ; used for re-render/re-score passes).
if outp != "-":
    opts = dict(filepath=outp, export_materials=True, export_textures=True,
                generate_preview_surface=True, export_normals=True, export_uvmaps=True,
                convert_orientation=False, root_prim_path="/root",
                usdz_downscale_size='1024')
    properties = bpy.ops.wm.usd_export.get_rna_type().properties
    sig = properties.keys()
    if preserve_textures:
        if 'usdz_downscale_size' not in sig:
            raise RuntimeError('This Blender version cannot verify original texture export size.')
        choices = {item.identifier for item in properties['usdz_downscale_size'].enum_items}
        if 'KEEP' not in choices:
            raise RuntimeError('This Blender version does not support original size USDZ textures.')
        opts['usdz_downscale_size'] = 'KEEP'
    result = bpy.ops.wm.usd_export(**{k: v for k, v in opts.items() if k in sig})
    if 'FINISHED' not in result:
        raise RuntimeError('USDZ export failed.')
    if preserve_textures:
        restore_native_vertex_colors(Path(inp),Path(outp))
    print("USDZ_WRITTEN", outp)

# For the explicitly reviewed derivative, preview the exported USDZ itself.
if preserve_textures and preview and outp != '-':
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.wm.usd_import(filepath=outp)
    if 'FINISHED' not in result:
        raise RuntimeError('USDZ preview import failed.')
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    bpy.context.view_layer.update()

# optional preview render (EEVEE, neutral even lighting) — AFTER export
if preview and meshes:
    sc = bpy.context.scene
    # Soft neutral environment (moderate, not blown out) + a key sun for contrast
    # and saturation — matches how the model reads in real AR lighting, instead of
    # the flat over-bright world that washed foliage to grey.
    w = bpy.data.worlds.new("w"); sc.world = w; w.use_nodes = True
    bg = w.node_tree.nodes.get("Background")
    if bg: bg.inputs[0].default_value = (0.62, 0.64, 0.67, 1); bg.inputs[1].default_value = 0.55
    sun_d = bpy.data.lights.new("sun", 'SUN'); sun_d.energy = 3.0; sun_d.angle = 0.15
    sun = bpy.data.objects.new("sun", sun_d); sc.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(55), math.radians(12), math.radians(40))
    if hasattr(sc, "view_settings"):
        try: sc.view_settings.look = 'None'; sc.view_settings.exposure = -0.15
        except Exception: pass
    mn, mx = world_bbox(); ctr = (mn + mx) / 2; maxd = max((mx - mn)) or 1.0
    cam_d = bpy.data.cameras.new("c"); cam = bpy.data.objects.new("c", cam_d)
    sc.collection.objects.link(cam); sc.camera = cam; cam_d.lens = 50
    d = Vector((0.45, -1.0, 0.32)).normalized()
    cam.location = ctr + d * (maxd * 2.3)
    cam.rotation_euler = (ctr - cam.location).to_track_quat('-Z', 'Y').to_euler()
    try: sc.render.engine = 'BLENDER_EEVEE_NEXT'
    except Exception: sc.render.engine = 'BLENDER_EEVEE'
    sc.render.resolution_x = sc.render.resolution_y = 640
    sc.render.film_transparent = True
    sc.render.filepath = preview
    bpy.ops.render.render(write_still=True)
