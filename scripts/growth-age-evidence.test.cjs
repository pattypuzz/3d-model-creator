const test = require('node:test');
const assert = require('node:assert/strict');
const {growthAgeEvidence} = require('../lib/plantGrowth');

test('a repeated mature catalog target remains an unverified age estimate', () => {
  const mature = {heightFt:2.5,spreadFt:2.5,form:'upright-oval',canopyDensity:'dense'};
  const growth = {yearsToMature:2,mature,year1:{...mature,heightFt:2},year3:{...mature},year5:{...mature,canopyDensity:'moderate'},year20:{...mature}};
  assert.deepEqual(growthAgeEvidence(growth,'year3'),{scientificAgeStatus:'unverified',matureEnvelopeRepeated:true});
  assert.equal(growthAgeEvidence(growth,'year20').matureEnvelopeRepeated,true);
  for (const key of ['year1','year5','mature']) {
    assert.deepEqual(growthAgeEvidence(growth,key),{scientificAgeStatus:'unverified',matureEnvelopeRepeated:false});
  }
});
