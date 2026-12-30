"""Export a reviewed morph-weight clip to native USDZ and verify animated blend weights."""
import hashlib
import json
import math
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import bpy
from animation_native_color import author_and_verify, geometry_only_glb, source_tracks
from animation_native_optical import verify_optical


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(source, output, receipt):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    color_tracks = source_tracks(source)
    with tempfile.TemporaryDirectory(prefix='iscape-native-import-', dir=output.parent) as temp:
        import_source = source
        if color_tracks:
            import_source = Path(temp) / 'geometry.glb'
            geometry_only_glb(source, import_source)
        if 'FINISHED' not in bpy.ops.import_scene.gltf(filepath=str(import_source)):
            raise RuntimeError('Could not import animated GLB.')
    scene = bpy.context.scene
    actions = [action for action in bpy.data.actions if action.frame_range[1] > action.frame_range[0]]
    if not actions:
        raise RuntimeError('No imported animation action.')
    scene.frame_start = math.floor(min(action.frame_range[0] for action in actions))
    scene.frame_end = math.ceil(max(action.frame_range[1] for action in actions))
    if scene.frame_end <= scene.frame_start:
        raise RuntimeError('Empty animation range.')
    shapes = sum(len(obj.data.shape_keys.key_blocks)-1 for obj in scene.objects
                 if obj.type=='MESH' and obj.data.shape_keys)
    if shapes < 1:
        raise RuntimeError('Native animation requires imported blend shapes.')
    options = dict(filepath=str(output), export_animation=True, export_shapekeys=True,
                   export_armatures=True, export_materials=True, export_textures=True,
                   export_normals=True, export_uvmaps=True, generate_preview_surface=True,
                   convert_orientation=False, root_prim_path='/root', usdz_downscale_size='KEEP')
    properties = bpy.ops.wm.usd_export.get_rna_type().properties.keys()
    result = bpy.ops.wm.usd_export(**{key:value for key,value in options.items() if key in properties})
    if 'FINISHED' not in result or not output.exists():
        raise RuntimeError('Native animation export failed.')
    native_color = None
    try:
        if color_tracks:
            native_color = author_and_verify(source, output)
            optical = verify_optical(output, native_color, output.parent / 'native-color-optical')
            native_color['opticalPlayback'] = optical['status']
            native_color['opticalEvidence'] = optical
            native_color['reason'] = ('Desktop USD color verified; RealityKit device playback unverified.'
                                      if optical['status'] == 'desktop-verified' else 'Desktop USD optical color validation did not pass.')
    except Exception as error:
        native_color = {'status': 'held', 'opticalPlayback': 'unverified', 'reason': str(error)}
    text = subprocess.run(['/usr/bin/usdcat',str(output)],capture_output=True,text=True,check=True,timeout=60).stdout
    # Animated point samples alone do not establish RealityKit blend-shape playback.
    blocks = re.findall(r'float\[\]\s+blendShapeWeights\.timeSamples\s*=\s*\{([^}]+)\}',text,re.DOTALL)
    tracks=[]
    for block in blocks:
        samples=[(float(frame),tuple(float(v) for v in values.split(',') if v.strip()))
                 for frame,values in re.findall(r'([\d.eE+-]+)\s*:\s*\[([^\]]+)\]',block)]
        tracks.append(samples)
    native_shapes=len(re.findall(r'\bdef\s+BlendShape\s',text))
    rate_match=re.search(r'timeCodesPerSecond\s*=\s*([\d.eE+-]+)',text)
    rate=float(rate_match.group(1)) if rate_match else 24
    valid_tracks=all(len(samples)>=2 and len({t for t,_ in samples})==len(samples) and
        len({values for _,values in samples})>1 and
        len({len(values) for _,values in samples})==1 and
        all(math.isfinite(t) and values and all(math.isfinite(v) for v in values) for t,values in samples)
        for samples in tracks)
    native_duration=max((max(t for t,_ in samples)-min(t for t,_ in samples))/rate for samples in tracks) if tracks and all(tracks) and rate>0 else 0
    expected_duration=(scene.frame_end-scene.frame_start)/scene.render.fps
    native_verify = bool(native_shapes>=shapes and tracks and valid_tracks and
        sum(len(samples[0][1]) for samples in tracks)==shapes and
        abs(native_duration-expected_duration)<=2/scene.render.fps)
    check = subprocess.run(['/usr/bin/usdchecker','--arkit',str(output)],capture_output=True,text=True,timeout=60)
    status = 'held'
    if native_verify and check.returncode == 0:
        if native_color is None:
            status = 'validated'
        elif native_color.get('opticalPlayback') == 'desktop-verified':
            status = 'qa-verified'
    evidence = {'status':status,'sourceSha256':sha(source),'outputSha256':sha(output),
                'sourceShapeCount':shapes,'nativeShapeCount':native_shapes,
                'animatedWeightSamples':sum(len(samples) for samples in tracks),
                'distinctWeightSamples':sum(len({values for _,values in samples}) for samples in tracks),
                'nativeDurationSeconds':native_duration,
                'sourceFrameRange':[scene.frame_start,scene.frame_end],'framesPerSecond':scene.render.fps,
                'usdchecker':check.stdout[-3500:]+check.stderr[-3500:],
                'nativePlayback':'unverified-on-device','nativeColor':native_color,
                'reason':None if status=='validated' else (native_color['reason'] if native_verify and check.returncode==0 and native_color else 'Native blend-shape animation or ARKit structural validation did not pass.')}
    receipt.write_text(json.dumps(evidence,indent=2)+'\n')


if __name__=='__main__':
    main(*(Path(value) for value in sys.argv[sys.argv.index('--')+1:]))
