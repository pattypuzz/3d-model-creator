"""Build a benchmark index from an isolated Creator packaged QA run.

Use only the previously generated artifacts, preserving owner review state.
The optional hardbody input is an independently authored synthetic fixture.
"""
import argparse
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('walkthrough_root', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('--hardbody', type=Path)
args = parser.parse_args()
root = args.walkthrough_root.resolve()
families = []


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


for directory in sorted((root / 'userData/plant-growth').glob('growth-*')):
    job = json.loads((directory / 'review.json').read_text())
    family = {'id': job['catalogRecordId'], 'name': job['plantName'], 'representations': []}
    for stage in job['stages']:
        key = stage['key']
        evidence = stage['evidence']
        hold = stage.get('ownerVisualHold') or (evidence.get('componentMorphology') or {}).get('visualHold') or 'Research only; source appearance and chronological accuracy unverified.'
        for fmt, role, digest_key in [('glb', 'web-mesh', 'candidateSha256'),
                                      ('usdz', 'native-ar', 'usdzSha256'),
                                      ('png', 'preview', 'previewSha256')]:
            file = directory / f'{key}.{fmt}'
            if not file.is_file():
                raise ValueError(f'Missing expected artifact: {file}')
            digest = sha(file)
            if digest != evidence.get(digest_key):
                raise ValueError(f'Hash mismatch: {file}')
            family['representations'].append({
                'id': f'{key}-{fmt}', 'state': {'growthStage': key},
                'format': fmt, 'role': role, 'path': str(file),
                'hold': hold, 'evidence': {'source': {'growthJobId':job['jobId'], 'sourceSha256':evidence['sourceSha256'],
                                                   'candidateSha256':evidence['candidateSha256'], 'representationSha256':digest},
                                          'quality': {'reviewDecision':stage.get('decision'), 'scientificAgeStatus':evidence.get('scientificAgeStatus','unverified')},
                                          'semanticProvenance': 'Existing Creator growth estimate, exact chronology held',
                                          'animationProvenance':'not certified'}
            })
    families.append(family)

for directory in sorted((root / 'userData/plant-animation').glob('animation-*')):
    if not (directory / 'animation.glb').is_file() or not (directory / 'review.json').is_file():
        continue
    reps = []
    for name, fmt in [('source.glb','glb'),('animation.glb','glb'),('animation.usdz','usdz')]:
        file = directory / name
        if file.is_file():
            reps.append({'id':name.replace('.','-'),'state':{'animation':'wind' if name.startswith('animation') else 'source'},
                         'role':'original-animation-fixture','format':fmt,'path':str(file),
                         'hold':'Research use; no optical or physical-device approval implied.',
                         'evidence':{'source':{'path':'signed package animation workspace','sha256':sha(file)},
                                     'animationProvenance':'Actual signed application animation output'}})
    families.append({'id':'maple-wind-animation','name':'Actual Creator maple wind animation','representations':reps})

for directory in sorted((root / 'exports').glob('plant-birds-nest-fern-*')):
    reps = []
    for name in ['original.png','accepted-source.png','accepted.png']:
        file = directory / name
        if file.is_file():
            reps.append({'id':name.replace('.','-'),'state':name.split('.')[0],'role':'2d-cutout','format':'png','path':str(file),
                         'hold':'Research use; exact-byte preservation only.',
                         'evidence':{'source':{'sha256':sha(file)},'quality':'Existing Creator 2D asset; no new realism claim'}})
    if reps:
        families.append({'id':'fern-cutout','name':'Actual bird’s nest fern cutout','representations':reps})
        break

if args.hardbody:
    fixture = json.loads(args.hardbody.read_text())
    extra = fixture.get('families', [fixture])
    for family in extra:
        family['id'] = family.get('id') or family['assetId']
        for rep in family['representations']:
            file = (args.hardbody.parent / (rep.get('path') or rep['file'])).resolve()
            if rep.get('sha256') and sha(file) != rep['sha256']:
                raise ValueError(f'Hardbody fixture hash mismatch: {file}')
            rep['path'] = str(file)
        families.append(family)

args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps({'families':families},indent=2))
print(f'{len(families)} families, {sum(len(f["representations"]) for f in families)} representations')
