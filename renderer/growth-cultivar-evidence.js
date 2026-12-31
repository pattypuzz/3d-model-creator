// Public reference observations for the named cultivar only. No source here
// establishes a measured elapsed-years-after-landscape-planting trajectory.
const ABIGAIL_ROSE = [
  {title:'RHS cultivar identification',detail:'Accepted dwarf, variegated Acer palmatum Abigail Rose. No time-to-maturity measurement given.',url:'https://www.rhs.org.uk/plants/209940/acer-palmatum-abigail-rose-dw-v/details'},
  {title:'Dated cultivar photographs',detail:'UBC forum photographs include 2005 nursery liners, the US National Arboretum in May 2006, and one collector’s 2020–2022 small-graft history. Years in care differ from plant age. Photos are for viewing; commercial reuse requires permission, which has not been obtained.',url:'https://forums.botanicalgarden.ubc.ca/threads/acer-palmatum-abigail-rose.9663/'},
  {title:'Six-year individual observation',detail:'A collector reported an approximately nine-inch plant on April 9, 2009. This is a self-reported individual, with no documented measurement protocol or age basis.',url:'https://forums.botanicalgarden.ubc.ca/threads/2009-maple-leafout-reports.48862/page-4'},
  {title:'Ten-year nursery size estimates',detail:'Conifer Kingdom reports approximately 3 ft × 2 ft at ten years; starting age and growing conditions are unspecified.',url:'https://www.coniferkingdom.com/acer-palmatum-abigail-rose-japanese-maple/'},
  {title:'Another nursery estimate',detail:'Vineland reports approximately 3 ft × 1 ft at ten years. Nominal nursery age is not elapsed landscape planting age.',url:'https://vinelandnurseries.com/product/acer-palmatum-abigail-rose/'},
  {title:'Original specimen account',detail:'A firsthand nursery interview describes the original specimen as roughly 40 years old and no taller than 6 ft. The date and measurement method were not established. The same interview estimates 4–5 ft tall and wide at ten years, differing from the other published estimates.',url:'https://podscan.fm/podcasts/mrmaple-show/episodes/mrmaples-photographer-joes-favorite-spring-japanese-maples-mrmaple-show-podcast'},
  {title:'Twelve-year nursery estimate',detail:'Mendocino Maples lists a maximum of 5 ft × 10 ft at twelve years, substantially wider than the other estimates. No measurement series or starting conditions are provided.',url:'https://mendocinomaples.com/products/abigail-rose'},
  {title:'Documented arboretum accession',detail:'The 2017 Acer holdings inventory records Dawes accession D2006-0083 from the US National Arboretum. It does not document current survival, propagation age or measurements.',url:'https://members.publicgardens.org/wp-content/uploads/2018/09/PCN-Acer-2017-Holdings.pdf#page=74'},
];

export function showCultivarObservations(host, asset, openSource) {
  const applicable = asset?.catalogRecordId === 'japanese-laceleaf-maple' && String(asset.cultivar).trim().toLowerCase() === 'abigail rose';
  host.hidden = !applicable;
  const list = host.querySelector('ul');
  list.replaceChildren();
  if (!applicable) return;
  for (const record of ABIGAIL_ROSE) {
    const row = document.createElement('li');
    const link = document.createElement('button');
    link.type = 'button'; link.className = 'ghost growth-reference-link'; link.textContent = record.title;
    link.addEventListener('click',()=>openSource(record.url));
    const note = document.createElement('p'); note.className = 'muted'; note.textContent = record.detail;
    row.append(link,note); list.append(row);
  }
}
