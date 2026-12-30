"""Run iScape's proven Blender GLB converter against a verified AR reference.

The comparison uses actual imported mesh world bounds. Catalog AR scale and
base/pivot are accepted only if the new export matches the exact reference.
"""
import json
import math
import runpy
import sys
from pathlib import Path

import bpy
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
from native_normal_repair import repair_zero_normals
from native_material_audit import audit_materials


def stage_bounds(file_path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.wm.usd_import(filepath=str(file_path))
    if 'FINISHED' not in result:
        raise RuntimeError('USD stage import did not complete.')
    bpy.context.view_layer.update()
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == 'MESH' and len(obj.data.vertices)]
    if not meshes:
        raise RuntimeError('USD stage contains no mesh vertices.')
    minimum = [math.inf] * 3
    maximum = [-math.inf] * 3
    triangles = 0
    for obj in meshes:
        for point in obj.bound_box:
            world = obj.matrix_world @ Vector(point)
            for axis in range(3):
                minimum[axis] = min(minimum[axis], world[axis])
                maximum[axis] = max(maximum[axis], world[axis])
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
    height = maximum[2] - minimum[2]
    if not math.isfinite(height) or height <= 1e-6 or triangles == 0:
        raise RuntimeError('USD stage has invalid geometry bounds.')
    return {'minimumM': minimum, 'maximumM': maximum, 'heightM': height, 'meshCount': len(meshes), 'triangles': triangles}


def main():
    arguments = sys.argv[sys.argv.index('--') + 1:]
    converter, reference, glb, output, evidence = map(Path, arguments[:5])
    preserve_textures = 'preserve-textures' in arguments[5:]
    require_material_parity = 'require-material-parity' in arguments[5:]
    original = stage_bounds(reference)
    sys.argv = [str(converter), '--', str(glb), str(output), str(original['heightM'])]
    if preserve_textures:
        sys.argv.extend(['', 'preserve-textures'])
    runpy.run_path(str(converter), run_name='__main__')
    if not output.is_file() or not output.stat().st_size:
        raise RuntimeError('Catalog converter did not write a USDZ.')
    normal_repair = repair_zero_normals(glb, output)
    if normal_repair['status'] == 'unverified':
        raise RuntimeError('Native export has invalid surface normals: ' + normal_repair['reason'])
    materials = audit_materials(glb, output)
    candidate = stage_bounds(output)
    differences = [abs(before - after) for key in ('minimumM', 'maximumM') for before, after in zip(original[key], candidate[key])]
    tolerance = max(0.001, original['heightM'] * 0.002)
    verified = max(differences) <= tolerance
    result = {
        'reference': original,
        'accepted': candidate,
        'maximumBoundsErrorM': max(differences),
        'toleranceM': tolerance,
        'verifiedPlacement': verified,
        'nativeNormalRepair': normal_repair,
        'nativeMaterialAudit': materials,
        'textureExportPolicy': 'preserve-original-dimensions' if preserve_textures else 'catalog-converter',
        'method': 'USD import world-space mesh bounds, meter-scale height and origin-relative base/extents',
    }
    evidence.write_text(json.dumps(result, indent=2))
    if require_material_parity and materials['status'] != 'verified-texture-bindings':
        raise RuntimeError('Native PBR material audit ' + materials['status'] + ': ' + materials.get('reason', 'Unsupported native material evidence.'))
    if not verified:
        raise RuntimeError('New USDZ does not preserve the original AR scale and placement within tolerance.')


if __name__ == '__main__':
    main()
