"""Export a reviewed morph-weight clip to native USDZ and verify animated blend weights."""
import hashlib
import json
import math
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
import bpy


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(source, output, receipt):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if 'FINISHED' not in bpy.ops.import_scene.gltf(filepath=str(source)):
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
    status = 'validated' if native_verify and check.returncode==0 else 'held'
    evidence = {'status':status,'sourceSha256':sha(source),'outputSha256':sha(output),
                'sourceShapeCount':shapes,'nativeShapeCount':native_shapes,
                'animatedWeightSamples':sum(len(samples) for samples in tracks),
                'distinctWeightSamples':sum(len({values for _,values in samples}) for samples in tracks),
                'nativeDurationSeconds':native_duration,
                'sourceFrameRange':[scene.frame_start,scene.frame_end],'framesPerSecond':scene.render.fps,
                'usdchecker':check.stdout[-3500:]+check.stderr[-3500:],
                'nativePlayback':'unverified-on-device',
                'reason':None if status=='validated' else 'Native blend-shape animation or ARKit structural validation did not pass.'}
    receipt.write_text(json.dumps(evidence,indent=2)+'\n')


if __name__=='__main__':
    main(*(Path(value) for value in sys.argv[sys.argv.index('--')+1:]))
