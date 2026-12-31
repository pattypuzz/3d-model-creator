const UNITS = { mm:.001, cm:.01, m:1, in:.0254, ft:.3048 };

function generatedModelName(description) {
  const firstSentence = String(description).replace(/\s+/g, ' ').trim().split(/[.!?](?:\s|$)/, 1)[0];
  if (!firstSentence) return 'Generated object';
  if (firstSentence.length <= 72) return firstSentence;
  const prefix = firstSentence.slice(0, 72);
  if (/\s/.test(firstSentence[72])) return prefix.trimEnd();
  const boundary = prefix.lastIndexOf(' ');
  return boundary > 0 ? prefix.slice(0, boundary).trimEnd() : 'Generated object';
}

/** Only explicitly named width, height and depth become a dimensional edit. */
function requestedDimensions(prompt) {
  if (typeof prompt !== 'string') return null;
  const values = new Map();
  const fields = [...prompt.matchAll(/\b(width|height|depth)\s*[:=]/gi)];
  if (fields.length !== 3) return null;
  const dimensions = /\b(width|height|depth)\s*[:=]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|in|ft)\b(?=\s*(?:[,;]|\.\s*$|$)|[ \t]*\n)/gi;
  for (const match of prompt.matchAll(dimensions)) {
    const axis = match[1].toLowerCase();
    if (values.has(axis)) return null;
    const meters = Number(match[2]) * UNITS[match[3].toLowerCase()];
    if (!Number.isFinite(meters) || meters < .001 || meters > 1000) return null;
    values.set(axis, meters);
  }
  if (values.size !== 3) return null;
  return ['width','height','depth'].map(axis => values.get(axis));
}

function requestedScale(dimensions, sourceSize) {
  if (!Array.isArray(dimensions) || dimensions.length !== 3 || !Array.isArray(sourceSize) || sourceSize.length !== 3) throw new Error('Invalid requested dimensions.');
  const scale = dimensions.map((meters, axis) => meters / sourceSize[axis]);
  if (scale.some(value => !Number.isFinite(value) || value < .000001 || value > 10000)) {
    throw new Error('The generated model cannot be fitted to the requested dimensions. Its original remains recoverable.');
  }
  return scale;
}

module.exports = { generatedModelName, requestedDimensions, requestedScale };
