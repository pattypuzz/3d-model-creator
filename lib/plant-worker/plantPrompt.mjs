const NEGATIVE = 'mulch, garden bed, grass at base, grass ring, grass skirt, turf, lawn, root ball, pot, planter, container, vase, box, tray, '
  + 'nursery tag, price tag, multiple plants, two plants, plant grouping, other plants nearby, landscape background, outdoor background, '
  + 'garden background, blurred background, people, hands, scale reference, ruler, label, text, watermark, logo, 3D render, CGI, computer generated, '
  + 'digital art, illustration, rendering, cartoon, painting, sketch, vector art, clipart, plastic, artificial, fake, wilted, diseased, dead, '
  + 'cut stems, cut flowers, bouquet, flat cut base, blurry, out of focus, overexposed, underexposed, grainy, low resolution, gray background, '
  + 'gradient background, black background, colored background';
// Orchestrator 12-10: plants that flower on bare stems with no leaves at the same time are drawn in that real state.
const LEAFLESS_GENERA = /^(lycoris|colchicum|sternbergia|amaryllis belladonna)\b/i;
const LEAFLESS_DESC = /(flowers?|blooms?|scapes?|stems?)[^.]{0,80}\b(leafless|bare|naked)\b[^.]{0,60}\b(after|before|once|when|while)\b[^.]{0,40}\b(leaves|foliage)\b|\b(after|before|once)\b[^.]{0,30}\b(leaves|foliage)\b[^.]{0,30}\b(die|died|dies|wither|withered|withers|disappear|disappeared|fade|faded|gone|vanish)|\bno (leaves|foliage)\b[^.]{0,40}\b(present|visible|at (flowering|bloom))|\bnaked (stems|scapes)\b|\bwithout (any )?(leaves|foliage)\b/i;
const floweringLeafless = (f, desc) => LEAFLESS_GENERA.test(String(f.botanicalName || '').trim()) || LEAFLESS_DESC.test(desc);
// Orchestrator 12-10 (CUTOUT-FULL-2): kadsura and lesser balloon vine were drawn as shrubs. A plant whose record (category, care
// form, form/silhouette, short description, common name) or reference description says vine / climber / twining is
// drawn as a climbing vine on its own stems. The long description is left out (copied nursery prose mentions other plants).
const VINE_WORDS = /\b(vines?|climbers?|climbing|twining|twiner|twines|lianas?)\b/i;
const NOT_VINE = /\b(not|non|never)[- ](a )?(vine|climb|twin)/i;
function isVine(f, desc) {
  // growthHabits is left out: it often lists every form a genus can take (shrub ; tree ; vine).
  const rec = [f.category, f.careForm, f.visualTraits?.form, f.visualTraits?.silhouette, f.shortDescription, f.commonName].filter(Boolean).join(' ; ');
  return [rec, desc || ''].some((t) => VINE_WORDS.test(t) && !NOT_VINE.test(t));
}
const VINE_HABIT = 'a climbing vine shown on its own stems, trailing and twining (no trellis, no support)';
function habit(f, desc) {
  if (floweringLeafless(f, desc)) return 'flowering on bare, leafless stems; no foliage';
  const c = `${f.category} ${f.careForm} ${desc}`.toLowerCase();
  if (/narcissus|daffodil|\bbulb/.test(`${f.botanicalName} ${f.commonName} ${c}`.toLowerCase())) return 'a full clump of 6 to 12 flowering stems with their strap leaves, as a daffodil clump grows in a garden';
  if (isVine(f, desc)) return VINE_HABIT;
  if (/\b(palm|conifer)\b/.test(c) || (/\btree\b/.test(f.category) && !/shrub/.test(desc.toLowerCase()))) return 'a tree shown whole, with the entire trunk (or trunks) down to its natural root flare at the soil line';
  if (/\b(shrub|multi-stemmed)\b/.test(desc.toLowerCase()) && !/herbaceous/.test(c)) return 'a shrub with many stems rising from the base';
  if (/\b(groundcover|mat|fern|moss)\b/.test(c)) return 'a full spreading mat of many shoots, wider than tall';
  return 'a full clump of many stems and leaves, as it grows in a garden';
}
const FIX = { base: 'Most important: the base must look natural - stems taper into the crown at the soil line and lower leaves arch down over it; no cut ends.',
  edge: 'Most important: leave wide white margins - the whole plant must sit well inside the frame with white space below and on both sides.',
  natural: 'Most important: it must look like a real photograph of a real garden plant, slightly irregular, not a perfect stock specimen.',
  // orchestrator 12-10
  soil: 'Most important: no soil patch, soil disc or soil plate under the plant (at most the crown at the soil line); pure white directly under it.',
  state: 'Most important: show the plant in a state it really has in a garden; if it flowers on bare, leafless stems, show the flowers with no foliage.',
  roots: 'Most important: no underground roots, root mat, dead fronds or debris visible above the soil line at the base; the stems and leaves meet the soil line cleanly, as a plant growing in the ground (natural aerial or prop roots of this species may show).',
  // eye-check redo fixes (orchestrator 12-10, batch 1)
  side: 'Most important: photograph it from the side at eye level, not from above; the plant\'s side profile and height must be visible.',
  scale: 'Most important: true size and form of this species as it grows in a garden: a small plant only a few inches tall, with short stems each carrying a few nodding flowers; not a tall bluebell-like spike.',
  vine: 'Most important: show it as a climbing vine on its own stems, trailing and twining: long, loose, leafy stems that loop and spill (no trellis, no support); not a shrub, mound or woody stump.',
  // CUTOUT-FULL-2: real-habit question failed on a non-vine
  habit: 'Most important: show the real growth habit of this species as it grows in a garden (its true form and branching), as described above.',
  // CUTOUT-FULL-2: rerun after a check fix (no extra line)
  none: '',
  // eye-check redo (CUTOUT-FULL-2, batch 04): a named cultivar drawn as the plain species
  cultivar: 'Most important: show the named cultivar\'s own traits given in the description (for example leaf variegation, leaf colour, size), not the plain green species.',
  // gate v2 (mac-18 decoy-proven 12-10): more than one subject; cut off at the top
  single: 'Most important: exactly one single plant, alone in the picture; no second plant, offshoot pot or other item beside it.',
  top: 'Most important: leave wide white margins - the whole plant, including its highest tips, must sit well inside the frame with white space above, below and on both sides.' };
const realPrompt = (name, desc, f, fix, exactHabit, naturalBase = 'The base is natural: stems taper into the crown at the soil line and the lower leaves arch down; never cut stems, never a bouquet, never a flat straight edge at the bottom.') => `Photograph of a real, mature, garden-grown ${name}, photographed outdoors in soft overcast daylight and then isolated on a pure seamless white background. ${desc} `
  + `Show its true growth habit at mature garden size: ${exactHabit || habit(f, desc)}. `
  + `Natural imperfection: uneven stem heights, a few older or turned leaves, slight asymmetry, flowers (if any) at different stages. `
  + `${naturalBase} `
  + `No soil patch, soil disc or soil plate at the base (at most the crown at the soil line). `
  + `Freestanding: no trellis, stake, support or structure. Seen from the side at eye level. `
  + `The whole plant is in frame and centered, with clear white space below the base and at both sides. `
  + `Photorealistic, natural detail, true-to-life color and proportions. `
  + `No pot, no container, no planter, no lawn or grass ring, no other plants, no people, no hands, no buildings, no text, no letters, no watermark.`
  + (fix ? ' ' + fix : '')
  + ` The picture must NOT contain any of the following: ${NEGATIVE}.`;


export { realPrompt, FIX };
