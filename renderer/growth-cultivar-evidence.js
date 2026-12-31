// Public observations for the matched taxon or cultivar. These sources supply
// context and measured anchors; they do not certify a complete age trajectory.
const ABIGAIL_ROSE = [
  {title:'RHS cultivar identification',detail:'Accepted dwarf, variegated Acer palmatum Abigail Rose. No time-to-maturity measurement given.',url:'https://www.rhs.org.uk/plants/209940/acer-palmatum-abigail-rose-dw-v/details'},
  {title:'Dated cultivar photographs',detail:'UBC forum photographs include 2005 nursery liners, the US National Arboretum in May 2006, and one collector’s 2020–2022 small-graft history. Years in care differ from plant age. Photos are for viewing; commercial reuse requires permission, which has not been obtained.',url:'https://forums.botanicalgarden.ubc.ca/threads/acer-palmatum-abigail-rose.9663/'},
  {title:'Six-year individual observation',detail:'A collector reported an approximately nine-inch plant on April 9, 2009. This is a self-reported individual, with no documented measurement protocol or age basis.',url:'https://forums.botanicalgarden.ubc.ca/threads/2009-maple-leafout-reports.48862/page-4'},
  {title:'Ten-year nursery size estimates',detail:'Conifer Kingdom reports approximately 3 ft × 2 ft at ten years; starting age and growing conditions are unspecified.',url:'https://www.coniferkingdom.com/acer-palmatum-abigail-rose-japanese-maple/'},
  {title:'Another nursery estimate',detail:'Vineland reports approximately 3 ft × 1 ft at ten years. Nominal nursery age is not elapsed landscape planting age.',url:'https://vinelandnurseries.com/product/acer-palmatum-abigail-rose/'},
  {title:'Original specimen account',detail:'A firsthand nursery interview describes the original specimen as roughly 40 years old and no taller than 6 ft. The date and measurement method were not established. The same interview estimates 4–5 ft tall and wide at ten years, differing from the other published estimates.',url:'https://podscan.fm/podcasts/mrmaple-show/episodes/mrmaples-photographer-joes-favorite-spring-japanese-maples-mrmaple-show-podcast'},
  {title:'Twelve-year nursery estimate',detail:'Mendocino Maples lists a maximum of 5 ft × 10 ft at twelve years, substantially wider than the other estimates. No measurement series or starting conditions are provided.',url:'https://mendocinomaples.com/products/abigail-rose'},
  {title:'Clemson Extension maple guidance',detail:'Clemson describes many Japanese maple habits and leaf forms. It does not supply an Abigail Rose measurement or establish it as dissectum.',url:'https://hgic.clemson.edu/factsheet/maple/'},
  {title:'Mobile Botanical Gardens collection',detail:'The 2017 collection list includes Abigail Rose; a labeled 2023 image exists, but specimen age and scale are unverified.',url:'https://www.mobilebotanicalgardens.org/wp-content/uploads/2017/10/FPS-2017-Web-version-Sheet1.pdf'},
  {title:'Documented arboretum accession',detail:'The 2017 Acer holdings inventory records Dawes accession D2006-0083 from the US National Arboretum. It does not document current survival, propagation age or measurements.',url:'https://members.publicgardens.org/wp-content/uploads/2018/09/PCN-Acer-2017-Holdings.pdf#page=74'},
];

const PROFILES = {
  'japanese-laceleaf-maple': {species:'acer palmatum',taxonContext:['acer palmatum dissectum'],cultivars:['abigail rose'], references:ABIGAIL_ROSE},
  'wild-hydrangea': {species:'hydrangea arborescens',cultivars:['abetwo','incrediball'], references:[
    {title:'Abetwo patent · three-year nursery observation',detail:'PP20571 documents Abetwo grown for three years in Michigan outdoor nursery beds: about 1.25 m tall, 2 m wide and 36 lateral branches. Annabelle is its seed parent, a different cultivar. The age origin and landscape installation conditions are unspecified.',url:'https://patents.google.com/patent/USPP20571P2/en'},
    {title:'Dawes cultivar accession and bloom context',detail:'Incrediball is Abetwo. Flowers arise on new growth; bloom season is separate from plant age.',url:'https://dawesarb.arboretumexplorer.org/taxon-22819.aspx'},
    {title:'Mt. Cuba Center · 2017–2021 cultivar trial',detail:'The Delaware trial lists average Abetwo size of 5.5 ft tall by 7.5 ft wide; Annabelle averaged 4.5 by 6.5 ft. These are trial-context observations; starting stock age and yearly dimensions are unspecified.',url:'https://mtcubacenter.org/wp-content/uploads/2022/01/Sortable-Hydrangea-Chart-FINAL.pdf'},
    {title:'Mt. Cuba Center · cultivar stem and seasonal response',detail:'Abetwo had sturdier stems than its Annabelle parent and tolerated cutting back in this trial. This supports conditional annual shoot architecture, not the generic source asset identity.',url:'https://mtcubacenter.org/trials/wild-hydrangea-for-the-mid-atlantic-region/hydrangea-arborescens-abetwo-incrediball/'},
    {title:'Canadian PBR · dated container trial',detail:'The two distinct cultivars were transplanted from liners into 7.5 L containers in spring 2009 and measured July 2010. This establishes time since transplant in irrigated containers; propagation age and landscape dimensions remain unknown.',url:'https://active.inspection.gc.ca/english/plaveg/pbrpov/cropreport/hydr/app00007422e.shtml'},
  ]},
  'flowerkisser-after-midnight-english-lavender': {species:'lavandula angustifolia',taxonContext:['lavandula angustifolia pyrenaica'],cultivars:['after midnight','wwg01','wwg02'], references:[
    {title:'High Country Gardens · cultivar description',detail:'The breeder article gives mature flowering height 24–28 in and spread 30–36 in, compact gray-green foliage and dark calyces with violet-purple corollas. The two-growing-season statement concerns cold-hardiness establishment, not measured mature size.',url:'https://www.highcountrygardens.com/blogs/perennials/plant-of-the-year-flowerkisser-after-midnight-english-lavender-2019-winner'},
    {title:'Waterwise Gardening · unresolved cultivar code',detail:'The breeder introductions page assigns After Midnight WWG02, while High Country Gardens lists WWG01. Waterwise assigns WWG01 to a sage. The trade identity is consistent but these cultivar codes need reconciliation.',url:'https://www.waterwisegardening.com/plant-breeding'},
    {title:'Utah State Extension · species cultivation',detail:'English lavender establishment, stock and typical growth vary by conditions. This is species context, not a measured After Midnight trajectory.',url:'https://extension.usu.edu/yardandgarden/research/english-lavender-in-the-garden'},
  ]},
  'siberian-iris': {species:'iris sibirica',cultivars:['black joker','peacock black joker'], references:[
    {title:'RHS · Black Joker identity and maturity',detail:'The named cultivar is a compact clumping iris with distinct multicolored flowers; RHS gives one to two years to maturity in its garden context. That range does not supply Year 1 dimensions.',url:'https://www.rhs.org.uk/plants/367366/iris-black-joker-sib/details'},
    {title:'Walters Gardens · cultivar and establishment',detail:'The exact cultivar has a listed stature around 20 in. Siberian iris clumps can take two or three years to establish and flower strongly; this is general clump guidance, not a measured cultivar series.',url:'https://www.waltersgardens.com/variety.php?ID=IRSBJ'},
    {title:'American Iris Society · Black Joker registration',detail:'Schafer and Sacks registered Black Joker in 2013, giving a 19 in height and distinctive violet, gold and lavender floral coloration. A generic foliage or flowering asset cannot establish this cultivar identity.',url:'https://wiki.irises.org/Sib/SibBlackJoker'},
    {title:'Virginia Cooperative Extension · circular renewal',detail:'Siberian iris clumps increase outward in a circular pattern; old rhizome sections may die and can be discarded at division. This is production guidance for Siberian irises, not a dated Black Joker growth series.',url:'https://www.pubs.ext.vt.edu/SPES/spes-354/spes-354.html'},
  ]},
  'douglas-iris': {species:'iris douglasiana', references:[
    {title:'USDA NRCS · seed-grown planting stock',detail:'In the described seed propagation method, May transplants are usually 3–6 in or taller. Continuous growth may permit second-year bloom. Planting established divisions is a different scenario.',url:'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2'},
    {title:'USDA NRCS · clonal expansion',detail:'New fans radiate outward from the clumping rhizome; propagation through division uses established fans. This supports changing clump architecture but does not quantify its size by landscape age.',url:'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2'},
    {title:'USDA NRCS · seed-production maturity',detail:'Seed-production guidance reports that some plants may flower in year three and full maturity can take at least four years. This describes seed-production context and does not establish the modeled landscape dimensions or certify a fixed flowering date.',url:'https://www.nrcs.usda.gov/plantmaterials/orpmcpu12768.pdf#page=46'},
    {title:'Lady Bird Johnson Wildflower Center · clump and leaf form',detail:'Species guidance describes spreading rhizomes and dark, sword-shaped evergreen leaf tufts in a clump. The mature dimensions are descriptive garden ranges without dated establishment measurements.',url:'https://www.wildflower.org/plants/result.php?id_plant=irdo'},
  ]},
  'silver-bush-lupine': {species:'lupinus albifrons', references:[
    {title:'International Dendrology Society · longevity context',detail:'The species account describes long-lived shrubs in favorable California conditions, and recommends renewal from seed under less favorable conditions. A 20-year individual survival assumption is unverified.',url:'https://www.treesandshrubsonline.org/articles/lupinus/lupinus-albifrons/'},
    {title:'Virginia Tech · species morphology',detail:'The dendrology profile describes an upright, irregularly rounded shrub, silvery compound foliage and purple flowering spikes. It gives no age-conditioned growth series.',url:'https://dendro.cnre.vt.edu/dendrology/syllabus/factsheet.cfm?ID=1159'},
    {title:'California Native Plant Society · site-dependent persistence',detail:'The Marin chapter describes a fast-growing, evergreen shrub with fine blue-green foliage; heavy soils and excessive water prevent persistence. The photographed shrubs have no documented planting age.',url:'https://cnpsmarin.org/wp-content/uploads/2020/11/lupinus_albifrons2_WEB.pdf'},
    {title:'Waterwise Garden Planner · branch management',detail:'This profile describes a rounded shrub with light post-flowering pruning and short garden persistence. Old wood is unsuitable for hard cutback. Different established crown examples do not predict recovery after old-wood cuts or individual survival.',url:'https://waterwisegardenplanner.org/plants/lupinus-albifrons/'},
  ]},
  'pineapple-guava': {species:'acca sellowiana', synonyms:['feijoa sellowiana'], references:[
    {title:'UC ANR Sonoma · natural and trained habit',detail:'Thin upright stems can be trained as a tree. The guidance describes slow growth in the first few years; height and form depend on site and pruning. This does not validate the catalog Year 1 jump.',url:'https://ucanr.edu/site/mg-sonoma/pineapple-guava'},
    {title:'UF IFAS · reproductive development',detail:'Florida guidance places initial fruiting around 2–4 years after planting and full fruiting potential at 8–10 years. These are reproductive milestones, not measurements of height.',url:'https://gardeningsolutions.ifas.ufl.edu/plants/edibles/fruits/pineapple-guava/'},
    {title:'Brazilian field study · measured cultivar context',detail:'Nava and colleagues measured Helena feijoa in a Brazilian orchard under lime treatments, including the 2–4 years after planting. The named cultivar and site limit applicability to this species record.',url:'https://doi.org/10.1590/S0100-204X2016000800006'},
    {title:'University of Naples · twenty-year orchard fruit study',detail:'A cultivated germplasm trial sampled twenty-year-old Apollo and Mammoth trees trained to open-vase form. Fruit observations identify age and cultivar in that setting; no applicable canopy size or landscape growth curve is reported.',url:'https://www.mdpi.com/2311-7524/11/11/1305'},
  ]},
};

const normalize = value => String(value ?? '').trim().toLowerCase();

export function observationsForAsset(asset) {
  const profile = Object.hasOwn(PROFILES,asset?.catalogRecordId) ? PROFILES[asset.catalogRecordId] : null;
  if (!profile) return [];
  const cultivar = normalize(asset.cultivar);
  const name = normalize(asset.botanicalName);
  if (profile.cultivars) {
    const taxonNames = [profile.species,...(profile.taxonContext ?? [])];
    const matchesTaxon = taxonNames.some(taxon=>[taxon,taxon+' '+cultivar,taxon+" '"+cultivar+"'"].includes(name));
    if (!profile.cultivars.includes(cultivar) || !matchesTaxon) return [];
  } else if (cultivar || ![profile.species,...(profile.synonyms ?? [])].includes(name)) return [];
  return profile.references;
}

export function showCultivarObservations(host, asset, openSource) {
  const records = observationsForAsset(asset);
  host.hidden = records.length === 0;
  const list = host.querySelector('ul');
  list.replaceChildren();
  if (!records.length) return;
  for (const record of records) {
    const row = document.createElement('li');
    const link = document.createElement('button');
    link.type = 'button'; link.className = 'ghost growth-reference-link'; link.textContent = record.title;
    link.addEventListener('click',()=>openSource(record.url));
    const note = document.createElement('p'); note.className = 'muted'; note.textContent = record.detail;
    row.append(link,note); list.append(row);
  }
}
