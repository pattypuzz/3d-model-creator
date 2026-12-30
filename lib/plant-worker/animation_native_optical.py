"""Same-pose native USD texture-color optical gate using Apple's USD renderer."""
import hashlib
import subprocess
import bpy
import numpy as np
from pxr import Gf, Sdf, Usd, UsdShade


def verify_optical(source, info, folder):
    folder.mkdir(exist_ok=False)
    stage=Usd.Stage.Open(str(source)); session_path=folder/'constant-color.usda'
    session=Sdf.Layer.CreateNew(str(session_path)); control=Usd.Stage.Open(stage.GetRootLayer(),session)
    control.SetEditTarget(session)
    for track in info['tracks']:
        shader=UsdShade.Shader(control.GetPrimAtPath(track['shaderPath']))
        attr=shader.GetInput('scale').GetAttr(); const=Gf.Vec4f(*track['factors'][0])
        attr.Set(const)
        for t in track['timeCodes']: attr.Set(const,t)
        if not all(tuple(attr.Get(t)) == tuple(const) for t in track['timeCodes']):
            raise RuntimeError('Constant-color control did not override all samples.')
    session.Save()
    track=info['tracks'][0]; times=track['timeCodes']; factors=track['factors']
    peak=max(range(len(times)),key=lambda i:sum(abs(a-b) for a,b in zip(factors[0][:3],factors[i][:3])))

    def pixels(path):
        image=bpy.data.images.load(str(path),check_existing=False)
        data=np.empty(len(image.pixels),dtype=np.float32); image.pixels.foreach_get(data)
        data=data.reshape((image.size[1],image.size[0],4)); bpy.data.images.remove(image)
        return data

    def sample(label,time):
        result=[]
        for treatment in ('animated','constant'):
            pattern=str(folder/(label+'-'+treatment+'.###.png'))
            command=['/usr/bin/usdrecord','--frames',f'{time:.6f}','--imageWidth','768']
            if treatment=='constant': command += ['--sessionLayer',str(session_path)]
            subprocess.run(command+[str(source),pattern],check=True,timeout=90,capture_output=True,text=True)
            files=list(folder.glob(label+'-'+treatment+'.*.png'))
            if len(files) != 1:
                raise RuntimeError('Native optical renderer did not produce one frame.')
            result.append(files[0])

        anim,ctrl=map(pixels,result)
        if anim.shape != ctrl.shape:
            raise RuntimeError('Native optical frames differ in resolution.')
        mask=(anim[:,:,3]>.5)&(ctrl[:,:,3]>.5)
        if np.count_nonzero(mask) < 100:
            raise RuntimeError('Native optical frame has insufficient visible pixels.')
        delta=ctrl[mask,:3]-anim[mask,:3]
        # Color channels are normalized image data; the signed differences distinguish
        # the expected green/blue decrease from alpha, pose or arbitrary changes.
        changed=(delta[:,1]>.025)|(delta[:,2]>.025)
        stable_red=(np.abs(delta[:,0])<.055)
        expected=changed&stable_red
        reverse=(delta[:,1]<-.025)|(delta[:,2]<-.025)
        result_receipt={'time':time,'maskPixels':int(mask.sum()),'alphaMAE':float(np.mean(np.abs(anim[:,:,3]-ctrl[:,:,3]))),
           'edgePixels':int(mask[0,:].sum()+mask[-1,:].sum()+mask[:,0].sum()+mask[:,-1].sum()),
           'meanDeltaRGB':delta.mean(0).tolist(),'meanAbsoluteDeltaRGB':np.abs(delta).mean(0).tolist(),
           'expectedTintPixels':int(expected.sum()),'expectedTintFraction':float(expected.mean()),'reverseFraction':float(reverse.mean()),
           'images':[str(x) for x in result],'imageHashes':[hashlib.sha256(x.read_bytes()).hexdigest() for x in result]}
        return result_receipt
    first=sample('start',times[0]); colored=sample('autumn',times[peak]);
    passed = (first['maskPixels'] >= 100 and colored['maskPixels'] >= 100
              and not first['edgePixels'] and not colored['edgePixels']
              and first['alphaMAE'] <= .002 and colored['alphaMAE'] <= .002
              and max(first['meanAbsoluteDeltaRGB']) <= .002
              and colored['expectedTintPixels'] >= 100
              and colored['expectedTintFraction'] >= .05
              and colored['reverseFraction'] <= .02
              and colored['meanDeltaRGB'][1] > .005
              and colored['meanDeltaRGB'][2] > .005
              and abs(colored['meanDeltaRGB'][0]) <= .01)
    return {'status': 'desktop-verified' if passed else 'held',
            'renderer': 'Apple usdrecord Storm', 'onDevicePlayback': 'unverified',
            'sourceSHA256': hashlib.sha256(source.read_bytes()).hexdigest(),
            'first': first, 'autumn': colored}
