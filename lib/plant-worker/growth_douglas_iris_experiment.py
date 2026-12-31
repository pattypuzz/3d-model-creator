"""Independent, review-only Douglas iris foliage geometry in metric Blender space.

Run with Blender in background mode:
    blender -b -t 2 -P growth_douglas_iris_experiment.py -- /absolute/new/output

Three illustrative, undated occupancy states. No source GLB is read or edited.
This experiment is deliberately outside the catalog and growth profile dispatch.
"""
import json
import math
from pathlib import Path
import random
import sys

import bpy
from mathutils import Vector


REFERENCES = {
    'clonalFan': 'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2',
    'swordLeafAndEnvelope': 'https://ucanr.edu/site/uc-master-gardener-program-contra-costa-county/california-native-garden',
    'darkGreenFans': 'https://www.ucanr.edu/site/uc-marin-master-gardeners/article/so-much-celebrate',
    'leafWidthAndBifacialColor': 'https://spcni.org/species/iris-douglasiana/',
    'photoReviewOnly': 'https://commons.wikimedia.org/wiki/File:Iris_douglasiana_1.jpg',
}
# Counts, fan offsets and blade profiles are visual choices. No year mapping.
STAGES = {
    'young-fan': (1, .145, .012),
    'developing-clump': (5, .39, .019),
    'established-clump': (13, .53, .023),
    'established-renewal': (13, .53, .023),
}


def leaf_material(name, color, roughness):
    material = bpy.data.materials.new(name)
    material.diffuse_color = (*color, 1.)
    material.use_nodes = True
    material.use_backface_culling = False
    shader = material.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = (*color, 1.)
    shader.inputs['Roughness'].default_value = roughness
    return material


def make_materials():
    return [
        leaf_material('Douglas iris | mid-green blade', (.055, .17, .032), .48),
        leaf_material('Douglas iris | leaf ridge', (.080, .205, .043), .45),
        leaf_material('Douglas iris | shaded edge', (.029, .108, .023), .62),
        leaf_material('Douglas iris | new foliage', (.095, .22, .042), .51),
        leaf_material('Douglas iris | shaded basal sheath', (.085, .103, .027), .64),
    ]


def fan_center(index):
    if index == 0:
        return Vector((0., 0., 0.))
    angle = index * math.pi * (3. - math.sqrt(5.))
    radius = .070 + .235 * math.sqrt(index / 12.)
    return Vector((radius * math.cos(angle), radius * math.sin(angle), 0.))


def add_leaf(name, center, azimuth, tilt, length, width, layer, rng, materials):
    """Flattened, gently folded sword blade in the plane of its local fan."""
    plane = Vector((math.cos(azimuth), math.sin(azimuth), 0.))
    across = Vector((-plane.y, plane.x, 0.))
    up = Vector((0., 0., 1.))
    segments = 24
    cross = (-1., -.5, 0., .5, 1.)
    vertices = []
    faces = []
    color_indices = []
    bend = rng.uniform(.02, .19) * (1 if tilt > 0. else -1.)
    lean = rng.uniform(-.025, .025)
    twist = rng.uniform(-.15, .15)
    position = center.copy()
    for step in range(segments + 1):
        t = step / segments
        # Leaves emerge almost vertically and turn progressively within one fan.
        # Long outer leaves retain an upright component and arch gently at tips.
        theta = tilt * (.48 + .52 * t) + bend * t * t
        tangent = plane * math.sin(theta) + up * math.cos(theta)
        if step:
            position += tangent * (length / segments)
        width_direction = plane * math.cos(theta) - up * math.sin(theta)
        width_direction = width_direction * math.cos(twist*t) + across * math.sin(twist*t)
        width_shape = (0.56 + 0.44 * math.sin(min(1., t/.26)*math.pi/2)) * (1. - t**3.8)
        # Keep the last cross section finite so the tip triangles stay valid.
        half_width = width * .5 * max(.015, width_shape)
        for side in cross:
            ridge = half_width * .17 * (1. - abs(side))
            point = position + width_direction * (side * half_width)
            point += across * (ridge + lean * length * t*t)
            if step == 0:
                point.z = 0.0
            vertices.append(point)
        if step:
            for column in range(len(cross) - 1):
                a = (step - 1)*len(cross) + column
                b = step*len(cross) + column
                faces.append((a, a+1, b+1, b))
                color_indices.append(4 if t < .075 else 1 if column == 1 else
                                     2 if column == 3 else 3 if layer == 0 else 0)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    for material in materials:
        mesh.materials.append(material)
    for polygon, color in zip(mesh.polygons, color_indices):
        polygon.material_index = color
        polygon.use_smooth = True
    return obj


def build_stage(stage, materials):
    count, blade_length, max_width = STAGES[stage]
    renewal = 90 if stage == 'established-renewal' else 0
    objects = []
    for index in range(count):
        rng = random.Random(1407 + index * 83 + renewal)
        center = fan_center(index)
        if 1 < count < 13:
            center *= .66
        azimuth = .28 + index * 1.11 + rng.uniform(-.31, .31)
        local_vigor = rng.uniform(.83, 1.06)
        # Alternating leaf insertion creates a flattened double row, with the
        # oldest leaves toward the outside and smaller emerging leaves inside.
        tilts = (0.02, -.16, .19, -.37, .42, -.70, .77)
        for layer, nominal_tilt in enumerate(tilts):
            tilt = nominal_tilt + rng.uniform(-.045, .045)
            if layer == 0:
                relative_length = rng.uniform(.54, .69)
            elif layer < 5:
                relative_length = rng.uniform(.88, 1.06)
            else:
                relative_length = rng.uniform(.7, .86)
            width = max_width * rng.uniform(.72, 1.) * (.78 if layer == 0 else 1.)
            root_offset = Vector((math.cos(azimuth), math.sin(azimuth), 0.)) * (tilt * .014)
            root_offset += Vector((-math.sin(azimuth), math.cos(azimuth), 0.)) * ((layer%2-.5) * .0018)
            objects.append(add_leaf(f'Fan {index+1:02d} | leaf {layer+1:02d}', center+root_offset,
                                    azimuth, tilt, blade_length*relative_length*local_vigor,
                                    width, layer, rng, materials))
    points = [vertex.co for obj in objects for vertex in obj.data.vertices]
    lo = [min(point[i] for point in points) for i in range(3)]
    hi = [max(point[i] for point in points) for i in range(3)]
    return {
        'stage': stage, 'illustrativeFanCount': count, 'illustrativeLeafCount': len(objects),
        'geometryBoundsM': {'min': lo, 'max': hi},
        'allLeavesGrounded': all(min(vertex.co.z for vertex in obj.data.vertices) == 0. for obj in objects),
    }


def render_preview(path, bounds):
    scene = bpy.context.scene
    camera_data = bpy.data.cameras.new('Matched preview camera')
    camera = bpy.data.objects.new('Matched preview camera', camera_data)
    scene.collection.objects.link(camera)
    target = Vector((0., 0., .255))
    camera.location = target + Vector((1.6, -2.8, 1.25))
    camera.rotation_euler = (target-camera.location).to_track_quat('-Z', 'Y').to_euler()
    camera_data.type = 'ORTHO'
    camera_data.ortho_scale = 1.35
    scene.camera = camera
    scene.render.engine = 'BLENDER_WORKBENCH'
    shading = scene.display.shading
    shading.light = 'STUDIO'
    shading.color_type = 'MATERIAL'
    shading.show_shadows = True
    shading.show_cavity = True
    shading.cavity_type = 'WORLD'
    shading.background_type = 'VIEWPORT'
    shading.background_color = (.75, .75, .75)
    scene.render.resolution_x = 512
    scene.render.resolution_y = 512
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)


def main():
    output = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
    output.mkdir(parents=True, exist_ok=False)
    results = []
    for stage in STAGES:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        materials = make_materials()
        results.append(build_stage(stage, materials))
        bpy.ops.export_scene.gltf(filepath=str(output / f'{stage}.glb'), export_format='GLB')
        render_preview(output / f'{stage}.png', results[-1]['geometryBoundsM'])
    receipt = {
        'botanicalTarget': 'Iris douglasiana Herb.', 'status': 'EXPERIMENTAL — VISUAL AND AGE HOLD',
        'scenario': 'Same foliage season and a favorable site with persistent or renewing clonal fans. No chronology or survival is inferred.',
        'sourceAsset': 'Unchanged; geometry is independently authored using published morphology.',
        'ageValidation': 'No measured age-to-fan-count or size trajectory was found. The stage names describe occupancy only.',
        'renewalValidation': 'A similar-size clump with different leaf arrangement depicts one possible renewal, pending scientific and visual review.',
        'floweringValidation': 'Flowerless foliage-season experiment; no age or flowering inference.',
        'referenceRights': 'Stan Shebs, Regional Parks Botanic Garden April 2007, CC BY-SA 3.0; linked only. No reference pixels incorporated.',
        'references': REFERENCES, 'stages': results,
    }
    (output / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')


if __name__ == '__main__':
    main()
