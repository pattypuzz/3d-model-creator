"""Local 4B Q4 reference edit, with reviewed benchmark's restrained alpha-lock recipe."""
import argparse, json, os, signal, subprocess
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter
from restore_detail import restore_detail
p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('output');p.add_argument('engine');p.add_argument('mode',choices=['restore','regenerate','texture']);p.add_argument('name');a=p.parse_args()
source=Path(a.source);output=Path(a.output);engine=Path(a.engine);root=source.parent
Image.MAX_IMAGE_PIXELS=64_000_000
with Image.open(source) as orig:
    original=orig.convert('RGBA')
w,h=original.size
if w*h>64_000_000: raise ValueError('Source image exceeds 64 megapixels')
limit=1024 if a.mode=='texture' else 800
size=tuple(max(16,round(x*limit/max(w,h)/16)*16) for x in (w,h))
reference=original.resize(size,Image.Resampling.LANCZOS);white=Image.new('RGBA',size,'white');white.alpha_composite(reference);white.convert('RGB').save(root/'reference.png')
if a.mode=='texture':
    prompt='Carefully restore this exact UV base color texture atlas. Preserve every tile position, leaf silhouette, bark tile, boundary, orientation, white space, proportions, leaf veins, existing color and natural texture. Improve only subtle surface microdetail, with neutral light. No shadows, moved islands, added shapes, color shifts, labels or objects.'
elif a.mode=='restore':
    prompt=f'Carefully restore the exact photographed {a.name} in this image. Preserve the complete original silhouette, orientation, base, branch and leaf arrangement, proportions and existing color palette. Enhance only subtle natural leaf detail and clarity. Keep the full original frame on pure white. No new leaves, shadows, pot, soil, decorations or invented morphology.'
else:
    prompt=f'Generate a realistic mature natural specimen of {a.name} grounded in the supplied reference. Side view at eye level, entire plant within frame, natural asymmetry and imperfections, neutral daylight, pure white background. No soil patch, disc, plate, pot, trellis or support. Preserve botanical identity and habit. No graphic or text.'
if (root/'prompt.txt').is_file(): prompt=(root/'prompt.txt').read_text()
cmd=[str(engine/'.venv/bin/mflux-generate-flux2-edit'),'--model',str(engine/'weights/flux2-klein-4b-q4'),'--base-model','flux2-klein-4b','--image-paths',str(root/'reference.png'),'--prompt',prompt,'--width',str(size[0]),'--height',str(size[1]),'--steps','4','--seed','42317','--output',str(root/'raw.png')]
env=dict(os.environ,HF_HUB_OFFLINE='1',HF_HUB_DISABLE_TELEMETRY='1',HF_HOME=str(engine/'hf-home'),PYTHONDONTWRITEBYTECODE='1')
child=subprocess.Popen(cmd,env=env,stdin=subprocess.DEVNULL)
def stop(signum,frame):
    if child.poll() is None:
        child.terminate()
        try: child.wait(timeout=5)
        except subprocess.TimeoutExpired: child.kill();child.wait()
    raise SystemExit(130)
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
try:
    if child.wait(timeout=180)!=0: raise RuntimeError('Local image model failed')
except subprocess.TimeoutExpired:
    stop(None,None)
raw=Image.open(root/'raw.png').convert('RGB')
if a.mode == 'restore':
    restored,evidence=restore_detail(original,raw)
    profile = original.info.get('icc_profile')
    restored.save(output, **({'icc_profile': profile} if profile else {}))
    evidence['sourceColorProfilePreserved'] = bool(profile)
elif a.mode == 'texture':
    arr=np.asarray(original,dtype=np.uint8);alpha=arr[:,:,3];rgb=arr[:,:,:3].astype(np.float32);edited=np.asarray(raw.resize((w,h),Image.Resampling.LANCZOS),dtype=np.float32)
    def lum(z): return z[...,0]*.2126+z[...,1]*.7152+z[...,2]*.0722
    def blur(z,r): return np.asarray(Image.fromarray(np.rint(np.clip(z,0,255)).astype('uint8'),'L').filter(ImageFilter.GaussianBlur(r)),dtype=np.float32)
    interior=np.asarray(Image.fromarray(alpha).filter(ImageFilter.MinFilter(7)))==255;weight=blur(interior.astype(np.float32)*255,1.2)/255;weight*=interior
    sy,ey=lum(rgb),lum(edited);residual=np.clip(((ey-blur(ey,2))-(sy-blur(sy,2)))*.35,-8,8)*weight;residual=np.clip(residual,-rgb.min(axis=2),255-rgb.max(axis=2));result=arr.copy();result[:,:,:3]=np.rint(rgb+residual[:,:,None]).astype(np.uint8)
    assert np.array_equal(result[:,:,3],alpha) and np.array_equal(result[~interior],arr[~interior]);Image.fromarray(result,'RGBA').save(output)
    evidence={'alphaExact':True,'edgeExact':True,'dimensions':[w,h],'method':'35% AI luminance residual, max 8 levels, 3px opaque interior only'}
else:
    matting=Path(os.environ.get('ISCAPE_PLANT_MATTING_HOME',str(Path.home()/'Developer/_tools/plant-enhancement-matting')))
    matte_model=matting/'birefnet-matting.onnx';matte_python=matting/'.venv/bin/python'
    if matte_model.is_file() and matte_python.is_file():
        child=subprocess.Popen([str(matte_python),str(Path(__file__).with_name('matte.py')),str(root/'raw.png'),str(output),str(matte_model)],stdin=subprocess.DEVNULL)
        try:
            if child.wait(timeout=150)!=0: raise RuntimeError('Local semantic matting failed')
        except subprocess.TimeoutExpired: stop(None,None)
        evidence={'alphaExact':False,'method':'BiRefNet semantic matte; manual botanical and edge review required','matte':json.loads(output.with_suffix('.matte.json').read_text())}
    else:
        rgb=np.asarray(raw,dtype=np.float32)/255;minimum=rgb.min(2);spread=rgb.max(2)-minimum;alpha=np.clip((1-minimum)*2.8+spread*1.1,0,1);alpha[minimum>.97]=0;alpha[alpha>.97]=1;corrected=np.clip(1-(1-rgb)/np.maximum(alpha,1e-6)[:,:,None],0,1);Image.fromarray(np.rint(np.dstack([corrected,alpha])*255).astype('uint8'),'RGBA').save(output)
        evidence={'alphaExact':False,'method':'experimental white-background unmix; semantic matting model unavailable; manual review required'}
(root/'receipt.json').write_text(json.dumps({'model':'FLUX.2 Klein 4B Q4','license':'Apache-2.0','seed':42317,'prompt':prompt,**evidence},indent=2))
