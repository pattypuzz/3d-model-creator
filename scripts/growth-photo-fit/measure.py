"""Read actual rendered alpha masks after the MLX-driven geometry transformation."""
from pathlib import Path
import argparse,json,hashlib,struct
from PIL import Image
import numpy as np
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('proposal', type=Path)
ROOT = parser.parse_args().proposal.resolve()
def profile(name,is_reference=False):
    image=Image.open(ROOT/name)
    pixels=np.asarray(image.convert('L') if is_reference else image.convert('RGBA').getchannel('A'))>127
    y,x=np.where(pixels); top,bottom=int(y.min()),int(y.max()); h=bottom-top+1
    vals=[];fills=[]
    for i in range(10):
        widths=[];fill=[]
        for k in range(top+int(i*h/10),top+int((i+1)*h/10)):
            occupied=np.flatnonzero(pixels[k])
            if len(occupied):
                width=int(occupied[-1]-occupied[0]+1);widths.append(width/h);fill.append(len(occupied)/width)
            else:widths.append(0);fill.append(0)
        vals.append(float(np.mean(widths)));fills.append(float(np.mean(fill)))
    return dict(profile=vals,insideSpanFill=fills,widthHeightRatio=(int(x.max())-int(x.min())+1)/h,occupiedPixels=len(x),heightPx=h,widthPx=int(x.max()-x.min()+1))
reference=profile('vision-mask.png',True)
results={'reference':reference}
for name in ['prior-source.png','fitted.png','source-alternate.png','fitted-alternate.png']:
    item=profile(name)
    item['meanWidthMAE']=float(np.mean(np.abs(np.array(item['profile'])-np.array(reference['profile']))))
    results[name]=item
receipt=json.loads((ROOT/'deform-receipt.json').read_text())
for fn,h in receipt['outputs'].items():assert hashlib.sha256((ROOT/fn).read_bytes()).hexdigest()==h
raw=(ROOT/'fitted.glb').read_bytes();size=struct.unpack_from('<I',raw,12)[0];g=json.loads(raw[20:20+size]);triangles=sum(g['accessors'][p['indices']]['count']//3 for m in g['meshes'] for p in m['primitives'])
assert triangles==receipt['actual']['triangles']
results['fittedGLBTriangles']=triangles
results['nativeARKitChecker']=(ROOT/'fitted.usdchecker.log').read_text()
with (ROOT/'actual-profile.json').open('x') as output:
    json.dump(results,output,indent=2)
for k,v in results.items():
    if isinstance(v,dict):print(k,v['widthHeightRatio'],v['occupiedPixels'],v.get('meanWidthMAE'),np.mean(v['insideSpanFill']))
