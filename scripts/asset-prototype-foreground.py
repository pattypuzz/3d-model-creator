"""Measure foreground and silhouette errors on actual rendered benchmark images."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image

parser=argparse.ArgumentParser()
parser.add_argument('report',type=Path)
parser.add_argument('output',type=Path)
args=parser.parse_args()
report=json.loads(args.report.read_text())
shots=Path(report['renderer']['screenshots'])
rows=[]


def pixels(path):
    return np.asarray(Image.open(path).convert('RGB'),dtype=np.int16)


for family in report['families']:
    for rep in family['representations']:
        if not rep.get('detailPreserving') or not rep.get('render'):
            continue
        for angle in range(3):
            folder=shots/rep['outputKey']
            raw=pixels(folder/f'raw-{angle}.png')
            bg=raw[0,0]
            mask=np.max(np.abs(raw-bg),axis=2)>3
            for variant in ['detail','optimized']:
                img=pixels(folder/f'{variant}-{angle}.png')
                test=np.max(np.abs(img-bg),axis=2)>3
                union=mask|test
                intersection=mask&test
                if not union.any():
                    raise ValueError('Empty foreground; cannot measure')
                rows.append({'family':family['id'],'id':rep['id'],'angle':angle,'variant':variant,
                             'foregroundPixels':int(mask.sum()),'testForegroundPixels':int(test.sum()),
                             'silhouetteIoU':float(intersection.sum()/union.sum()),
                             'foregroundMAE':float(np.abs(raw-img)[union].mean()),
                             'lostForegroundPixels':int((mask&~test).sum()),
                             'extraForegroundPixels':int((test&~mask).sum())})
args.output.write_text(json.dumps({'method':'RGB difference >3 from actual corner background defines projected foreground; anti-aliased / color-overlapping edges approximate. Union-foreground RGB MAE and silhouette IoU, not real plant likeness or optical measurement.', 'rows':rows},indent=2))
for variant in ['detail','optimized']:
    selected=[row for row in rows if row['variant']==variant]
    print(variant,len(selected),'median foreground MAE',float(np.median([row['foregroundMAE'] for row in selected])),'min silhouette IoU',min(row['silhouetteIoU'] for row in selected))
