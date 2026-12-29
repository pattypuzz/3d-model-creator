"""Private master geometry to 4 transparent views and a two-plane world-grounded billboard."""
import array
import hashlib
import json
import math
from pathlib import Path
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import bpy
from growth_stages import matches, snapshot, meshes
from mathutils import Vector

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def bounds():
    points = []
    triangles = 0
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH":
            points.extend(obj.matrix_world @ Vector(corner) for corner in obj.bound_box)
            obj.data.calc_loop_triangles()
            triangles += len(obj.data.loop_triangles)
    if not points:
        raise RuntimeError("No mesh")
    lo = Vector(tuple(min(point[i] for point in points) for i in range(3)))
    hi = Vector(tuple(max(point[i] for point in points) for i in range(3)))
    return lo, hi, triangles

def load(source):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.import_scene.gltf(filepath=str(source))
    if 'FINISHED' not in result:
        raise RuntimeError("Cannot import visual derivative GLB.")
    bpy.context.view_layer.update()
    measured = snapshot(meshes())
    return Vector(measured['minimumM']), Vector(measured['maximumM']), measured['triangles']

def lighting():
    scene = bpy.context.scene
    world = bpy.data.worlds.new("Neutral daylight")
    scene.world = world
    world.use_nodes = True
    node = world.node_tree.nodes.get("Background")
    node.inputs[0].default_value = (.62, .64, .67, 1)
    node.inputs[1].default_value = .55
    sun_data = bpy.data.lights.new("Sun", "SUN")
    sun_data.energy = 2.5
    sun_data.angle = .15
    sun = bpy.data.objects.new("Sun", sun_data)
    scene.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(40), math.radians(-18), math.radians(35))
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x = scene.render.resolution_y = 1024
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    camera_data = bpy.data.cameras.new("Orthographic plant camera")
    camera_data.type = "ORTHO"
    camera = bpy.data.objects.new("Orthographic plant camera", camera_data)
    scene.collection.objects.link(camera)
    scene.camera = camera
    return scene, camera

def render(source, output):
    lo, hi, tris = load(source)
    scene, camera = lighting()
    center = (lo + hi) / 2
    height = hi.z - lo.z
    square = max(hi.x - lo.x, hi.y - lo.y, height) * 1.12
    images = {}
    for angle in (0, 90, 180, 270):
        radians = math.radians(angle)
        direction = Vector((math.sin(radians), -math.cos(radians), 0))
        camera.location = center + direction * square * 4
        camera.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
        camera.data.ortho_scale = square
        path = output / f"view-{angle:03}.png"
        scene.render.filepath = str(path)
        bpy.ops.render.render(write_still=True)
        images[angle] = path
    return lo, hi, tris, square, images

def plane(name, vertices, width, height, square, image_path):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], [(0, 1, 2, 3)])
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    image = bpy.data.images.load(str(image_path), check_existing=True)
    image.pack()
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.use_backface_culling = False
    nodes = mat.node_tree.nodes
    principled = nodes.get("Principled BSDF")
    principled.inputs["Roughness"].default_value = 1
    texture = nodes.new("ShaderNodeTexImage")
    texture.image = image
    texture.extension = "CLIP"
    mat.node_tree.links.new(texture.outputs["Color"], principled.inputs["Base Color"])
    mat.node_tree.links.new(texture.outputs["Color"], principled.inputs["Emission Color"])
    principled.inputs["Emission Strength"].default_value = 0.65
    mat.node_tree.links.new(texture.outputs["Alpha"], principled.inputs["Alpha"])
    mesh.materials.append(mat)
    uv = mesh.uv_layers.new(name="UVMap")
    u0, u1 = .5-width/(2*square), .5+width/(2*square)
    v0, v1 = .5-height/(2*square), .5+height/(2*square)
    for i, coordinate in enumerate(((u0,v0),(u1,v0),(u1,v1),(u0,v1))):
        uv.data[i].uv = coordinate

def billboard(lo, hi, square, images, output):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    height = hi.z - lo.z
    plane("Front image", [(lo.x,0,lo.z),(hi.x,0,lo.z),(hi.x,0,hi.z),(lo.x,0,hi.z)],
          hi.x-lo.x,height,square,images[0])
    plane("Side image", [(0,lo.y,lo.z),(0,hi.y,lo.z),(0,hi.y,hi.z),(0,lo.y,hi.z)],
          hi.y-lo.y,height,square,images[90])
    glb = output / "crossed-billboard.glb"
    result = bpy.ops.export_scene.gltf(filepath=str(glb),export_format="GLB",export_texcoords=True, export_normals=True)
    if "FINISHED" not in result:
        raise RuntimeError("Billboard GLB export failed.")
    actual_lo, actual_hi, triangles = load(glb)
    if max((lo-actual_lo).length,(hi-actual_hi).length) > .0001 or triangles != 4:
        raise RuntimeError("Billboard dimensions or triangle count mismatch")
    return glb, actual_lo, actual_hi, triangles

def alpha_bounds(path, square):
    """Inspect actual nonzero alpha, requiring a nonempty unclipped silhouette."""
    image = bpy.data.images.load(str(path), check_existing=False)
    try:
        width, height = image.size
        samples = array.array('f', [0]) * len(image.pixels)
        image.pixels.foreach_get(samples)
        left, bottom, right, top = width, height, -1, -1
        count = 0
        for index, alpha in enumerate(samples[3::4]):
            if alpha > .01:
                x, y = index % width, index // width
                left, bottom = min(left, x), min(bottom, y)
                right, top = max(right, x), max(top, y)
                count += 1
        if not count or left == 0 or bottom == 0 or right == width-1 or top == height-1:
            raise RuntimeError(f'Empty or clipped transparent cutout: {path.name}')
        return {'sizePixels': [width, height], 'alphaThreshold': .01,
                'alphaBoundsPixelsBottomLeft': [left, bottom, right+1, top+1],
                'alphaCoverageFraction': count / (width * height),
                'worldMetersPerPixel': square / width}
    finally:
        bpy.data.images.remove(image)


def native_billboard(glb, output, lo, hi):
    load(glb)
    usd = output / 'crossed-billboard.usdz'
    result = bpy.ops.wm.usd_export(filepath=str(usd), export_materials=True, export_textures=True,
        generate_preview_surface=True, export_normals=True, export_uvmaps=True,
        convert_orientation=False, root_prim_path='/root', usdz_downscale_size='1024')
    if 'FINISHED' not in result:
        raise RuntimeError('Native billboard export failed.')
    previews = []
    for kind in ('glb', 'usdz'):
        if kind == 'glb':
            load(glb)
        else:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            result = bpy.ops.wm.usd_import(filepath=str(usd))
            if 'FINISHED' not in result:
                raise RuntimeError('Native billboard import failed.')
            bpy.context.view_layer.update()
            actual = snapshot(meshes())
            native_lo, native_hi = Vector(actual['minimumM']), Vector(actual['maximumM'])
            if max((lo-native_lo).length,(hi-native_hi).length) > .0001 or actual['triangles'] != 4:
                raise RuntimeError('Native billboard changed stage bounds or triangle count.')
        scene, camera = lighting()
        center = (lo + hi) / 2
        square = max(hi-lo) * 1.35
        for angle, elevation, label in ((0,0,'front'),(45,0,'diagonal'),(45,30,'wide-elevated')):
            radians, polar = math.radians(angle), math.radians(elevation)
            direction = Vector((math.sin(radians)*math.cos(polar),-math.cos(radians)*math.cos(polar),math.sin(polar)))
            camera.location=center+direction*square*4
            camera.rotation_euler=(-direction).to_track_quat('-Z','Y').to_euler()
            camera.data.ortho_scale=square
            preview=output/f'{kind}-{label}.png'
            scene.render.filepath=str(preview)
            bpy.ops.render.render(write_still=True)
            alpha_bounds(preview,square)
            previews.append(preview)
    return usd, actual, previews


def main(source, output, config, receipt_path):
    started = time.monotonic()
    target = json.loads(config.read_text())['target']
    load(source)
    original = snapshot(meshes())
    if not matches(original,target):
        raise RuntimeError('Approved master dimensions or grounding differ from its growth target.')
    lo,hi,source_triangles,square,images=render(source,output)
    if not (lo.x <= 0 <= hi.x and lo.y <= 0 <= hi.y):
        raise RuntimeError('Approved source pivot lies outside its footprint.')
    views = {}
    for angle,image in images.items():
        view = alpha_bounds(image,square)
        view.update({'azimuthDegrees':angle, 'elevationDegrees':0, 'file':image.name,
                     'centerWorldM':list((lo+hi)/2), 'groundWorldM':float(lo.z),
                     'orthographicSquareM':square})
        # Pixel-space ground and pivot coordinates for physical placement.
        view['groundPixelBottomLeftY'] = (lo.z-(lo.z+hi.z)/2)/square*1024+512
        radians=math.radians(angle)
        right=Vector((math.cos(radians),math.sin(radians),0))
        view['pivotPixelBottomLeftX'] = (-(lo+hi)/2).dot(right)/square*1024+512
        views[str(angle)] = view
    glb, actual_lo, actual_hi, triangles = billboard(lo,hi,square,images,output)
    usd, native, previews = native_billboard(glb,output,lo,hi)
    artifacts = [*images.values(),glb,usd,*previews]
    receipt={'verified':True,'sourceSha256':sha(source), 'scriptSha256':sha(Path(__file__)),
             'sourceBytes':source.stat().st_size,'source':original,'target':target,
             'sourceTriangles':source_triangles,'billboardMinimumM':list(actual_lo),
             'billboardMaximumM':list(actual_hi),'billboardTriangles':triangles,
             'native':native,'cutoutSquareM':square,'views':views,
             'artifacts':{p.name:{'sha256':sha(p),'bytes':p.stat().st_size} for p in artifacts},
             'camera':'orthographic eye-level, four azimuths, ground-free transparent',
             'planePivotM':[0,0,0],'usage':'distance-only; crossed planes can visibly intersect and do not reproduce near-field volume',
             'wallSeconds':time.monotonic()-started}
    receipt_path.write_text(json.dumps(receipt,indent=2))

if __name__ == '__main__':
    args = [Path(arg).resolve() for arg in sys.argv[sys.argv.index('--')+1:]]
    try:
        main(*args)
    except Exception as error:
        args[-1].write_text(json.dumps({'verified':False,'reason':str(error)}))
        raise
