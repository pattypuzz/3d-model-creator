"""Run inside Blender against an actual exported matched-season shrub receipt."""
import copy
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib/plant-worker'))
from growth_stages import mark_repeated_scaffolds

receipt = Path(sys.argv[sys.argv.index('--') + 1])
output = Path(sys.argv[sys.argv.index('--') + 2])
stages = json.loads(receipt.read_text())['stages']
assert len(stages) == 7
assert all(stage['componentMorphology']['seasonProfile'] == 'vegetative' for stage in stages)
assert all(stage['componentMorphology']['retainedInferredFlowerGroups'] == 0 for stage in stages)
mark_repeated_scaffolds(stages, receipt.parent)
comparisons = {stage['key']: stage['architectureComparison'] for stage in stages}
assert all(comparisons[key]['status'] == 'not-proven-repeat' for key in ('atPlanting', 'year1', 'year3', 'year5', 'year10', 'year20')), comparisons
established = [stage['componentMorphology'] for stage in stages[-3:]]
assert all(detail['omittedEstablishedTerminalCohortIDs'] for detail in established[:2])
assert established[0]['retainedSourceStemIDs'] != established[1]['retainedSourceStemIDs']
assert not established[-1]['omittedEstablishedTerminalCohortIDs']
assert all(detail['retainedOrphanStemSegments'] == 0 for detail in established)
assert all(detail['visualHold'] for detail in established)

# Prove the repeat detector with exact copies of an actual serialized stage.
# A nonmatch alone cannot establish visual or scientific progress; the
# established full crown may repeat an earlier stage at another size.
repeat = copy.deepcopy(stages[-1])
repeat['componentMorphology'].pop('visualHold', None)
with_hold = copy.deepcopy(stages[-1])
existing_hold = with_hold['componentMorphology']['visualHold']
copies = [copy.deepcopy(stages[-1]), repeat, with_hold]
mark_repeated_scaffolds(copies, receipt.parent)
assert all(stage['architectureComparison']['status'] == 'verified-repeat' for stage in copies[1:])
# The repeat detector supplies evidence; main-process review owns visual holds.
assert 'visualHold' not in repeat['componentMorphology']
assert with_hold['componentMorphology']['visualHold'] == existing_hold
assert repeat['architectureComparison']['maxNormalizedCornerError'] <= repeat['architectureComparison']['normalizedTolerance']
with output.open('x') as file:
    json.dump(comparisons, file, indent=2)
print('PASS: established shrub canopy alternatives and exact-repeat detection verified')
