"""Run inside Blender against an actual exported hydrangea growth receipt."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib/plant-worker'))
from growth_stages import mark_repeated_scaffolds

receipt = Path(sys.argv[sys.argv.index('--') + 1])
output = Path(sys.argv[sys.argv.index('--') + 2])
stages = json.loads(receipt.read_text())['stages']
existing_hold = stages[-1]['componentMorphology']['visualHold']
assert existing_hold
stages[-2]['componentMorphology'].pop('visualHold', None)
mark_repeated_scaffolds(stages, receipt.parent)
assert stages[-1]['componentMorphology']['visualHold'] == existing_hold
assert 'Same normalized source geometry' in stages[-2]['componentMorphology']['visualHold']
comparisons = {stage['key']: stage['architectureComparison'] for stage in stages}
assert comparisons['atPlanting']['status'] == 'not-proven-repeat'
assert comparisons['year1']['status'] == 'not-proven-repeat'
for key in ('year20', 'mature'):
    assert comparisons[key]['status'] == 'verified-repeat', comparisons[key]
    assert comparisons[key]['maxNormalizedCornerError'] <= comparisons[key]['normalizedTolerance']
with output.open('x') as file:
    json.dump(comparisons, file, indent=2)
print('PASS: actual changing early and repeating late hydrangea geometry')
