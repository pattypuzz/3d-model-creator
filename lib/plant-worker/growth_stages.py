"""Local estimated stage models from the original botanical asset.

Retain source material and leaf morphology. Change crown envelope by the catalog
form trajectory and thin only independently identifiable foliage components.
The original remains immutable. All world bounds are measured in meters.
"""
import array
import hashlib
import json
import math
import re
import sys
import struct
from pathlib import Path

# Local profile imports must never create __pycache__ inside the signed app.
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))

import bmesh
import bpy
from mathutils import Matrix, Vector, Quaternion

DENSITY = {'sparse': 0.45, 'moderate': 0.72, 'dense': 1.0}
# Visual envelope weights, relative to neutral source morphology. These are
# modeled geometry parameters, not age-specific measured botanical facts.
FORM_PROFILE = {
    'upright-narrow': (-0.15, -0.30, -0.10),
    'upright-oval': (-0.15, -0.12, -0.08),
    'columnar': (0.02, -0.18, -0.02),
    'vase': (-0.28, -0.10, 0.18),
    'rounded': (0.0, 0.0, 0.0),
    'spreading-rounded': (0.05, 0.15, -0.04),
    'broad-spreading': (0.10, 0.24, -0.07),
    'pyramidal': (0.20, 0.06, -0.24),
    'irregular': (0.0, 0.0, 0.0),
    'weeping': (0.04, 0.12, -0.12),
    'mounding': (0.14, 0.08, -0.17),
    'prostrate': (0.15, 0.08, -0.20),
    'fountain': (-0.18, 0.08, 0.16),
}
FOLIAGE = re.compile(r'(^|[^a-z])(leaf|leaves|foliage|frond|fronds|needle|needles)([^a-z]|$)', re.I)


def reset_and_import(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.import_scene.gltf(filepath=str(path), merge_vertices=False)
    if 'FINISHED' not in result:
        raise RuntimeError('Cannot import static botanical GLB.')
    bpy.context.view_layer.update()
    return meshes()


def meshes():
    result = sorted((obj for obj in bpy.context.scene.objects if obj.type == 'MESH' and obj.data.vertices and obj.data.polygons), key=lambda obj: obj.name)
    if not result:
        raise RuntimeError('Asset has no populated mesh geometry.')
    return result


def snapshot(objects):
    minimum = [math.inf] * 3
    maximum = [-math.inf] * 3
    triangles = vertices = 0
    for obj in objects:
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
        vertices += len(obj.data.vertices)
        for vertex in obj.data.vertices:
            point = obj.matrix_world @ vertex.co
            for axis in range(3):
                minimum[axis] = min(minimum[axis], point[axis])
                maximum[axis] = max(maximum[axis], point[axis])
    dimensions = [hi-lo for lo, hi in zip(minimum, maximum)]
    if not triangles or not all(math.isfinite(x) and x > 1e-7 for x in dimensions):
        raise RuntimeError('Model must have populated three-dimensional geometry.')
    return {'minimumM': minimum, 'maximumM': maximum, 'heightM': dimensions[2], 'spreadM': max(dimensions[:2]), 'triangles': triangles, 'vertices': vertices, 'meshCount': len(objects)}


def ground_anchor(objects, bounds):
    cutoff = bounds['minimumM'][2] + bounds['heightM'] * 0.03
    points = [obj.matrix_world @ vertex.co for obj in objects for vertex in obj.data.vertices
              if (obj.matrix_world @ vertex.co).z <= cutoff]
    # Use the centroid of low geometry as a stable planting origin.
    return Vector((sum(v.x for v in points)/len(points), sum(v.y for v in points)/len(points), bounds['minimumM'][2]))


def component_groups(bm):
    visited = set()
    for start in bm.verts:
        if start in visited:
            continue
        stack = [start]
        visited.add(start)
        group = []
        while stack:
            vertex = stack.pop()
            group.append(vertex)
            for edge in vertex.link_edges:
                neighbor = edge.other_vert(vertex)
                if neighbor not in visited:
                    visited.add(neighbor)
                    stack.append(neighbor)
        yield group


def foliage_indices(obj):
    return {i for i, mat in enumerate(obj.data.materials) if mat and FOLIAGE.search(mat.name)}


def color_atlas(mat, cache):
    if not mat or not mat.node_tree:
        return None
    if mat in cache:
        return cache[mat]
    cache[mat] = None
    shader = next((node for node in mat.node_tree.nodes if node.type == 'BSDF_PRINCIPLED'),None)
    if not shader or not shader.inputs['Alpha'].is_linked or not shader.inputs['Base Color'].is_linked:
        return None
    node = shader.inputs['Base Color'].links[0].from_node
    if node.type != 'TEX_IMAGE' or not node.image or node.projection != 'FLAT':
        return None
    image = node.image
    if not image.size[0] or not image.size[1] or len(image.pixels) > 32_000_000:
        return None
    pixels = array.array('f',[0]) * len(image.pixels)
    image.pixels.foreach_get(pixels)
    cache[mat] = (image.size[0],image.size[1],pixels)
    return cache[mat]


def green_alpha_card(obj, faces, uv_layer, cache):
    # Only compact independent image cards. Never classify whole branches,
    # densely modeled surfaces, or predominantly brown/mixed texture islands.
    if not uv_layer or len(faces) > 24 or len({face.material_index for face in faces}) != 1:
        return False
    material_index = next(iter(faces)).material_index
    if material_index >= len(obj.data.materials):
        return False
    atlas = color_atlas(obj.data.materials[material_index],cache)
    if not atlas:
        return False
    width,height,pixels = atlas
    sample_count = green_count = clear_count = 0
    for face in faces:
        coordinates = [loop[uv_layer].uv.copy() for loop in face.loops]
        if len(coordinates) != 3:
            return False
        a,b,c = coordinates
        for i in range(1,10):
            for j in range(1,10-i):
                uv = a*(i/10)+b*(j/10)+c*((10-i-j)/10)
                x = min(width-1,int((uv.x%1)*width))
                y = min(height-1,int((uv.y%1)*height))
                r,g,beta,alpha = pixels[(y*width+x)*4:(y*width+x)*4+4]
                if alpha < 0.2:
                    clear_count += 1
                    continue
                sample_count += 1
                if g > 1.08*r and g > 1.12*beta and g > 0.025:
                    green_count += 1
    return sample_count >= 8 and clear_count >= 2 and green_count/sample_count >= 0.90


def thin_foliage(objects, target, anchor, bounds):
    candidates = []
    bm_by_object = {}
    atlas_cache = {}
    for obj in objects:
        indices = foliage_indices(obj)
        if obj.data.shape_keys or obj.data.color_attributes:
            continue
        if not indices and not any(color_atlas(mat,atlas_cache) for mat in obj.data.materials):
            continue
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        bm.verts.ensure_lookup_table()
        groups = list(component_groups(bm))
        uv_layer = bm.loops.layers.uv.active
        bm_by_object[obj] = bm
        for group in groups:
            faces = {face for vertex in group for face in vertex.link_faces}
            if not faces:
                continue
            named = all(face.material_index in indices for face in faces)
            points = [obj.matrix_world @ vertex.co for vertex in group]
            center = sum(points, Vector((0,0,0))) / len(points)
            # Never remove broad structural pieces, basal parts, or an entire mesh.
            span = max(max(p[i] for p in points)-min(p[i] for p in points) for i in range(3))
            if len(group) == len(bm.verts) or span > bounds['heightM'] * 0.35 or center.z-anchor.z < bounds['heightM']*0.12:
                continue
            if not named and (span > min(bounds['spreadM'],bounds['heightM'])*0.18 or
                              center.z-anchor.z < bounds['heightM']*0.35 or
                              not green_alpha_card(obj,faces,uv_layer,atlas_cache)):
                continue
            signature = ','.join(str(round(float(x),6)) for x in center)
            order = hashlib.sha256((obj.name+':'+signature).encode()).hexdigest()
            candidates.append((order,obj,group,'named-foliage' if named else 'compact-green-alpha-card'))
    # Deterministic nested sets across age stages. Leave at least 12 components.
    removed = 0
    count = min(max(0,len(candidates)-12), int(len(candidates)*(1-target)))
    try:
        delete = {}
        for _,obj,group,_ in sorted(candidates,key=lambda item:item[0])[:count]:
            delete.setdefault(obj,[]).extend(group)
            removed += 1
        for obj, group in delete.items():
            bm = bm_by_object[obj]
            bmesh.ops.delete(bm, geom=group, context='VERTS')
            bm.to_mesh(obj.data)
            obj.data.update()
    finally:
        for bm in bm_by_object.values():
            bm.free()
    return {'eligibleFoliageComponents': len(candidates), 'removedFoliageComponents': removed, 'densityTargetFraction': target,
            'namedFoliageComponents': sum(item[3]=='named-foliage' for item in candidates),
            'greenAlphaCardComponents': sum(item[3]=='compact-green-alpha-card' for item in candidates),
            'method': 'Separated named foliage or compact upper-crown alpha cards with predominantly green visible atlas samples' if candidates else 'No suitable separable foliage components; source density retained'}


def profile(form, t):
    lower, middle, upper = FORM_PROFILE[form]
    if t < 0.5:
        return lower + (middle-lower)*2*t
    return middle + (upper-middle)*2*(t-0.5)


def transform_stage(objects, growth, mature, anchor, original):
    source_height = original['heightM']
    difference = growth['form'] != mature['form']
    # Independently deform crown widths by height, respecting source asymmetry
    # and leaving the root straight. Only then match physical stage dimensions.
    transforms = {obj: obj.matrix_world.copy() for obj in objects}
    normals = {}
    def envelope(z):
        t = min(1,max(0,z/source_height))
        return 1.0 + (profile(growth['form'],t)-profile(mature['form'],t))*min(1,t*5)
    for obj in objects:
        matrix = transforms[obj]
        obj.parent = None
        obj.matrix_world = Matrix.Identity(4)
        mesh = obj.data
        original_normals = [corner.vector.copy() for corner in mesh.corner_normals] if mesh.has_custom_normals else None
        transformed_normals = []
        if original_normals is not None:
            normal_matrix = matrix.to_3x3().inverted().transposed()
            epsilon = source_height*1e-5
            for loop, normal in zip(mesh.loops,original_normals):
                point = matrix @ mesh.vertices[loop.vertex_index].co-anchor
                factor = envelope(point.z)
                derivative = (envelope(point.z+epsilon)-envelope(point.z-epsilon))/(2*epsilon)
                normal = normal_matrix @ normal
                transformed_normals.append(Vector((normal.x/factor,normal.y/factor,
                    normal.z-derivative*(point.x*normal.x+point.y*normal.y)/factor)))
            normals[obj] = transformed_normals
        for vertex in mesh.vertices:
            point = matrix @ vertex.co-anchor
            factor = envelope(point.z)
            point.x *= factor
            point.y *= factor
            vertex.co = point
        obj.data.update()
    bpy.context.view_layer.update()
    deformed = snapshot(objects)
    sx = growth['spreadFt']*0.3048/deformed['spreadM']
    sz = growth['heightFt']*0.3048/deformed['heightM']
    base = deformed['minimumM'][2]
    for obj in objects:
        for vertex in obj.data.vertices:
            vertex.co.x *= sx
            vertex.co.y *= sx
            vertex.co.z = (vertex.co.z-base)*sz
        obj.data.update()
        if obj in normals:
            final_normals = [Vector((normal.x/sx,normal.y/sx,normal.z/sz)).normalized() for normal in normals[obj]]
            obj.data.normals_split_custom_set(final_normals)
    return {'spreadScale': sx, 'heightScale': sz, 'crownProfileAdjusted': difference, 'baseAnchorSourceM': list(anchor)}


def vertex_color_stage(source, destination, milestone, mature):
    # Preserve topology, UVs, authored colors, material and image payloads by
    # rewriting only exclusive POSITION and NORMAL ranges in the source GLB.
    original = source.read_bytes()
    json_length = struct.unpack_from('<I', original, 12)[0]
    document = json.loads(original[20:20+json_length])
    remaining = bytearray(original[20+json_length:])
    primitive = document['meshes'][0]['primitives'][0]
    node = document['nodes'][0]
    rotation = node.get('rotation', [0,0,0,1])
    q = Quaternion((rotation[3],rotation[0],rotation[1],rotation[2])).normalized()
    translation = Vector(node.get('translation', [0,0,0]))
    # glTF Y-up to Blender Z-up world coordinates.
    axis = Matrix(((1,0,0),(0,0,-1),(0,1,0)))
    world_rotation = axis @ q.to_matrix()
    inverse = world_rotation.transposed()
    offset = axis @ translation

    def geometry(name):
        accessor = document['accessors'][primitive['attributes'][name]]
        view = document['bufferViews'][accessor['bufferView']]
        start = 8 + view.get('byteOffset',0)
        count = accessor['count']
        end = start + count*12
        if end > len(remaining):
            raise RuntimeError('Vertex-colored geometry lies outside GLB binary data.')
        return accessor, start, [Vector(values) for values in struct.iter_unpack('<fff',remaining[start:end])]

    position_accessor, position_start, positions = geometry('POSITION')
    normal_accessor, normal_start, normals = geometry('NORMAL')
    points = [world_rotation @ value + offset for value in positions]
    base = min(point.z for point in points)
    height = max(point.z for point in points) - base
    if height <= 1e-7:
        raise RuntimeError('Vertex-colored geometry must have positive height.')
    basal = [point for point in points if point.z <= base + height*0.03]
    anchor = Vector((sum(point.x for point in basal)/len(basal),sum(point.y for point in basal)/len(basal),base))

    def envelope(z):
        t = min(1,max(0,z/height))
        return 1.0 + (profile(milestone['form'],t)-profile(mature['form'],t))*min(1,t*5)

    centered = [point-anchor for point in points]
    deformed = [Vector((point.x*envelope(point.z),point.y*envelope(point.z),point.z)) for point in centered]
    spread = max(max(point[i] for point in deformed)-min(point[i] for point in deformed) for i in (0,1))
    if spread <= 1e-7:
        raise RuntimeError('Vertex-colored geometry must have positive spread.')
    sx = milestone['spreadFt']*0.3048/spread
    sz = milestone['heightFt']*0.3048/height
    transformed = [inverse @ (Vector((point.x*sx,point.y*sx,point.z*sz))-offset) for point in deformed]
    transformed_normals = []
    epsilon = height*1e-5
    for point, normal in zip(centered,normals):
        normal = world_rotation @ normal
        factor = envelope(point.z)
        derivative = (envelope(point.z+epsilon)-envelope(point.z-epsilon))/(2*epsilon)
        normal = Vector((normal.x/(factor*sx),normal.y/(factor*sx),
                         (normal.z-derivative*(point.x*normal.x+point.y*normal.y)/factor)/sz))
        transformed_normals.append(inverse @ normal.normalized())

    for accessor, start, values in ((position_accessor,position_start,transformed),(normal_accessor,normal_start,transformed_normals)):
        for i,value in enumerate(values):
            struct.pack_into('<fff',remaining,start+i*12,*value)
        stored = list(struct.iter_unpack('<fff',remaining[start:start+len(values)*12]))
        for key, measure in (('min',min),('max',max)):
            if key in accessor:
                accessor[key] = [measure(value[axis] for value in stored) for axis in range(3)]
    encoded = json.dumps(document,separators=(',',':'),ensure_ascii=False).encode()
    encoded += b' ' * (-len(encoded)%4)
    destination.write_bytes(struct.pack('<IIIII',0x46546c67,2,20+len(encoded)+len(remaining),len(encoded),0x4e4f534a)+encoded+remaining)
    return {'spreadScale':sx,'heightScale':sz,'crownProfileAdjusted':milestone['form'] != mature['form'],
            'baseAnchorSourceM':list(anchor),'vertexColorHandling':'source-topology-and-color-bytes-retained'}


def matches(actual, milestone):
    tolerance = max(0.0001,milestone['heightFt']*0.3048*0.001)
    return max(abs(actual['heightM']-milestone['heightFt']*0.3048),
               abs(actual['spreadM']-milestone['spreadFt']*0.3048),
               abs(actual['minimumM'][2])) <= tolerance


def run_converter(glb, usd, preview, preserve_textures=False):
    import runpy
    converter_name = 'growth_ar_converter.py' if preserve_textures else 'catalog_blender_glb2usdz.py'
    converter = Path(__file__).with_name(converter_name)
    saved = sys.argv
    try:
        sys.argv = [str(converter), '--', str(glb), str(usd) if usd else '-', '0'] + ([str(preview)] if preview else [])
        if preserve_textures:
            if not preview:
                sys.argv.append('')
            sys.argv.append('preserve-textures')
        runpy.run_path(str(converter),run_name='__main__')
    finally:
        sys.argv = saved


def normalized_stage_triangles(glb, *, include_bounds=False):
    """Read serialized world geometry, removing translation and axis scale."""
    objects = reset_and_import(glb)
    bounds = snapshot(objects)
    minimum = bounds['minimumM']
    span = [hi-lo for lo,hi in zip(minimum,bounds['maximumM'])]
    result = []
    for obj in objects:
        obj.data.calc_loop_triangles()
        points = [obj.matrix_world @ vertex.co for vertex in obj.data.vertices]
        normal = [tuple((point[i]-minimum[i])/span[i] for i in range(3)) for point in points]
        result.extend(tuple(normal[index] for index in face.vertices) for face in obj.data.loop_triangles)
    return (result, bounds) if include_bounds else result


def mark_repeated_scaffolds(stages, output, source_sha256=None):
    """Prove only repeats; a failed match does not establish visible change."""
    from triangle_roundtrip import match_triangles
    from growth_visual_metrics import file_sha256, geometry_metrics
    representatives = {}
    previous_visual = None
    tolerance = 5e-5
    for stage in stages:
        glb = output/(stage['key']+'.glb')
        geometry, bounds = normalized_stage_triangles(glb, include_bounds=True)
        if source_sha256 is not None:
            visual, masks = geometry_metrics(geometry, bounds, file_sha256(glb), source_sha256, previous_visual)
            stage['visualGeometryMetrics'] = visual
            previous_visual = (stage['key'], visual, masks)
        comparison = {'status':'not-proven-repeat','scope':'all-earlier-stages-v1','method':'Serialized triangle corners normalized independently to world bounding extents; a nonmatch does not prove visible biological change.'}
        same_count = representatives.setdefault(len(geometry), [])
        for earlier, earlier_geometry in same_count:
            try:
                error = match_triangles(earlier_geometry, geometry, tolerance)
            except ValueError:
                continue
            comparison.update({'status':'verified-repeat','previousStage':earlier['key'],
                               'maxNormalizedCornerError':error,'normalizedTolerance':tolerance})
            break
        else:
            same_count.append((stage,geometry))
        stage['architectureComparison'] = comparison



def main():
    source, config_path, output, receipt_path = map(Path,sys.argv[sys.argv.index('--')+1:])
    config = json.loads(config_path.read_text())
    growth = config['growth']
    source_bytes = source.read_bytes()
    json_length = struct.unpack_from('<I', source_bytes, 12)[0]
    source_document = json.loads(source_bytes[20:20+json_length])
    vertex_colors = any(name.startswith('COLOR_') for mesh in source_document['meshes'] for primitive in mesh['primitives'] for name in primitive['attributes'])
    source_bounds = snapshot(reset_and_import(source))
    results = []
    selected_profile = config.get('profile')
    season = config.get('season', 'source')
    matched_profiles = ('hydrangea','lavender','siberian-iris','pineapple-guava','douglas-iris','silver-bush-lupine')
    if season not in ('source','vegetative') or (season == 'vegetative' and selected_profile not in matched_profiles):
        raise RuntimeError('Unsupported matched foliage-season request.')
    if config.get('seedGrownIris') and selected_profile != 'douglas-iris':
        raise RuntimeError('Seed-grown iris requires the Douglas iris component profile.')
    if selected_profile:
        sys.path.insert(0,str(Path(__file__).parent))
        if selected_profile == 'japanese-laceleaf-maple':
            from growth_maple_profile import generate_stage, profile_for_source
        elif selected_profile == 'siberian-iris':
            from growth_siberian_iris_profile import generate_stage, profile_for_source
        elif selected_profile in ('douglas-iris','pineapple-guava'):
            from growth_connected_profiles import generate_stage, profile_for_source
        else:
            from growth_component_profiles import generate_stage, profile_for_source
        if selected_profile == 'japanese-laceleaf-maple':
            profile_for_source(source,selected_profile,config.get('mapleOriginal'))
        else:
            profile_for_source(source,selected_profile)
    for key in config['stages']:
        if selected_profile:
            args = (source,growth,key,output,selected_profile,config.get('includeUsdz'),config.get('includePreview'))
            if selected_profile == 'douglas-iris':
                stage = generate_stage(*args, seed_grown=config.get('seedGrownIris', False), season=season)
                if stage['componentMorphology'].get('retainedInferredFlowerGroups') != 0:
                    raise RuntimeError('Douglas iris foliage-stage retained reproductive components.')
                stage['componentMorphology']['seasonProfile'] = season
                results.append(stage)
            elif selected_profile == 'japanese-laceleaf-maple':
                results.append(generate_stage(*args, original_source=config.get('mapleOriginal')))
            elif selected_profile in matched_profiles:
                stage = generate_stage(*args, season=season)
                if season == 'vegetative' and stage['componentMorphology'].get('retainedInferredFlowerGroups') != 0:
                    raise RuntimeError('Matched foliage-stage retained unidentified or reproductive components.')
                stage['componentMorphology']['seasonProfile'] = season
                results.append(stage)
            else:
                results.append(generate_stage(*args))
            continue
        milestone = growth[key]
        glb = output/(key+'.glb')
        if vertex_colors:
            transform = vertex_color_stage(source,glb,milestone,growth['mature'])
            thinning = {'eligibleFoliageComponents':0,'removedFoliageComponents':0,
                        'densityTargetFraction':DENSITY[milestone['canopyDensity']],
                        'method':'Authored vertex colors require original topology; source density retained'}
        else:
            objects = reset_and_import(source)
            for obj in objects:
                if obj.data.users != 1:
                    obj.data = obj.data.copy()
                if obj.data.shape_keys:
                    raise RuntimeError('Shape keys are not supported.')
            milestone = growth[key]
            anchor = ground_anchor(objects,source_bounds)
            thinning = thin_foliage(objects,DENSITY[milestone['canopyDensity']],anchor,source_bounds)
            transform = transform_stage(objects,milestone,growth['mature'],anchor,source_bounds)
            for obj in list(bpy.context.scene.objects):
                if obj not in objects:
                    bpy.data.objects.remove(obj,do_unlink=True)
            glb = output/(key+'.glb')
            result = bpy.ops.export_scene.gltf(filepath=str(glb),export_format='GLB',export_texcoords=True,export_normals=True,export_extras=True)
            if 'FINISHED' not in result or not glb.is_file():
                raise RuntimeError('Failed to export '+key)
        actual = snapshot(reset_and_import(glb))
        if not matches(actual,milestone):
            raise RuntimeError('Roundtrip stage dimensions or grounding differ from target at '+key)
        if actual['triangles'] > source_bounds['triangles']:
            raise RuntimeError('Growth stage increased original triangle budget.')
        stage = {'key':key,'target':milestone,'source':source_bounds,'actual':actual,'transformation':transform,'foliage':thinning,
                 'estimate':True,'flowerChanges':'None; projection does not validate bloom abundance or bloom age.'}
        usd = output/(key+'.usdz') if config.get('includeUsdz') else None
        preview = output/(key+'.png') if config.get('includePreview') else None
        if usd or preview:
            try:
                run_converter(glb,usd,preview)
            except Exception as error:
                stage['optionalExportError'] = str(error)
            stage['previewGenerated'] = bool(preview and preview.is_file())
            if usd and usd.is_file():
                try:
                    if vertex_colors:
                        from native_vertex_colors import restore_native_vertex_colors
                        stage['usdzVertexColorVerification'] = restore_native_vertex_colors(glb,usd)
                    bpy.ops.wm.read_factory_settings(use_empty=True)
                    bpy.ops.wm.usd_import(filepath=str(usd))
                    bpy.context.view_layer.update()
                    usd_bounds = snapshot(meshes())
                    stage['usdzBounds'] = usd_bounds
                    stage['usdzPlacementVerified'] = matches(usd_bounds,milestone)
                except Exception as error:
                    stage['usdzError'] = str(error)
        results.append(stage)
    mark_repeated_scaffolds(results, output, hashlib.sha256(source_bytes).hexdigest())
    receipt_path.write_text(json.dumps({'verified':True,'source':source_bounds,'stages':results},indent=2))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        Path(sys.argv[sys.argv.index('--')+4]).write_text(json.dumps({'verified':False,'reason':str(error)},indent=2))
        raise
