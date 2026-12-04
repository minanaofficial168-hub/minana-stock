// Two-layer shop selection, sales pipeline and route ordering.
// Layer 1 cuts shops out (yes/no filters).
// Layer 2 scores what is left (0-3 per factor, times a weight) and grades it A/B/C.

export const STOCK = ['มีสินค้าเพียงพอ', 'สินค้าใกล้หมด', 'สินค้าหมด', 'ยังไม่มีสินค้า', 'ยังไม่ได้ตรวจ'];
export const TYPES = ['ร้านขายยา', 'ร้านแม่และเด็ก', 'ร้านอุปกรณ์การแพทย์', 'ร้านค้าปลีก', 'ร้านค้าส่ง', 'อื่น ๆ'];
export const TRAFFIC = [
  { v: 0, label: 'น้อย', hint: 'ไม่มีลูกค้าเข้าใน 10 นาที' },
  { v: 2, label: 'กลาง', hint: 'ลูกค้าเข้า 1–3 คน' },
  { v: 3, label: 'มาก', hint: 'ลูกค้าต่อคิว / พนักงาน 2 คนขึ้นไป' },
];
export const LOCATION = [
  { v: 0, label: 'ในซอย' },
  { v: 1, label: 'ติดถนน' },
  { v: 2, label: 'ใกล้ตลาด / ชุมชน' },
  { v: 3, label: 'ใกล้ รพ. / คลินิก / BTS-MRT' },
];

// Sales pipeline. follow = days until the shop comes back into the plan.
export const STATUSES = [
  { key: 'new', label: 'ยังไม่เข้า', group: 'start', score: 0 },
  { key: 'no_dm', label: 'เข้าแล้ว ไม่เจอผู้ตัดสินใจ', group: 'talk', score: 1, follow: 7 },
  { key: 'pitched', label: 'นำเสนอแล้ว รอตัดสินใจ', group: 'talk', score: 1, follow: 7 },
  { key: 'appt', label: 'นัดแล้ว', group: 'talk', score: 2, needDate: true },
  { key: 'sample', label: 'ส่งตัวอย่าง / ใบเสนอราคาแล้ว', group: 'talk', score: 2, follow: 5 },
  { key: 'won', label: 'ซื้อครั้งแรก', group: 'cust', score: 2 },
  { key: 'regular', label: 'ลูกค้าประจำ', group: 'cust', score: 3 },
  { key: 'lost', label: 'ไม่สนใจตอนนี้', group: 'park', score: 0, hide: 90, needReason: true },
  { key: 'dead', label: 'ไม่ใช่เป้าหมาย', group: 'park', score: 0 },
];
export const STATUS = Object.fromEntries(STATUSES.map((s) => [s.key, s]));
export const GROUPS = [
  { key: 'start', label: 'ยังไม่เริ่ม' },
  { key: 'talk', label: 'กำลังคุย' },
  { key: 'cust', label: 'เป็นลูกค้าแล้ว' },
  { key: 'park', label: 'พักไว้' },
];
export const LOST_REASONS = ['ราคาสูง', 'มีแบรนด์อื่นแล้ว', 'ไม่มีพื้นที่วางสินค้า', 'ไม่ขายผ้าอ้อม', 'ต้องปรึกษาสำนักงานใหญ่ / เครือร้าน', 'อื่น ๆ'];

export const FACTORS = [
  { key: 'status', label: 'สถานะการขาย' },
  { key: 'stock', label: 'สต็อก (ลูกค้า)' },
  { key: 'traffic', label: 'ความคึกคัก' },
  { key: 'location', label: 'ทำเล' },
  { key: 'wholesale', label: 'ร้านค้าส่ง' },
];

// 11 zones covering all 50 Bangkok districts (~400-550 open pharmacies each) + 2 Pathum Thani zones.
export const DEFAULT_ZONES = [
  { id: 'z1', name: 'เหนือ (จตุจักร)', districts: ['เขตจตุจักร', 'เขตบางเขน', 'เขตหลักสี่', 'เขตดอนเมือง'] },
  { id: 'z2', name: 'เหนือไกล (มีนบุรี)', districts: ['เขตสายไหม', 'เขตคลองสามวา', 'เขตหนองจอก', 'เขตมีนบุรี'] },
  { id: 'z3', name: 'ตะวันออก (ลาดกระบัง)', districts: ['เขตลาดกระบัง', 'เขตประเวศ', 'เขตสะพานสูง'] },
  { id: 'z4', name: 'บางกะปิ', districts: ['เขตบางกะปิ', 'เขตบึงกุ่ม', 'เขตคันนายาว', 'เขตวังทองหลาง'] },
  { id: 'z5', name: 'กลาง-รัชดา', districts: ['เขตลาดพร้าว', 'เขตบางซื่อ', 'เขตดินแดง', 'เขตห้วยขวาง', 'เขตพญาไท'] },
  { id: 'z6', name: 'เมืองเก่า-สีลม', districts: ['เขตพระนคร', 'เขตป้อมปราบศัตรูพ่าย', 'เขตสัมพันธวงศ์', 'เขตดุสิต', 'เขตราชเทวี', 'เขตปทุมวัน', 'เขตบางรัก'] },
  { id: 'z7', name: 'สุขุมวิท', districts: ['เขตวัฒนา', 'เขตคลองเตย', 'เขตพระโขนง', 'เขตบางนา', 'เขตสวนหลวง'] },
  { id: 'z8', name: 'สาทร-พระราม 3', districts: ['เขตสาทร', 'เขตยานนาวา', 'เขตบางคอแหลม'] },
  { id: 'z9', name: 'ธนบุรีเหนือ', districts: ['เขตธนบุรี', 'เขตคลองสาน', 'เขตบางกอกใหญ่', 'เขตบางกอกน้อย', 'เขตบางพลัด', 'เขตตลิ่งชัน', 'เขตทวีวัฒนา'] },
  { id: 'z10', name: 'ธนบุรีใต้', districts: ['เขตบางขุนเทียน', 'เขตจอมทอง', 'เขตบางบอน', 'เขตราษฎร์บูรณะ', 'เขตทุ่งครุ'] },
  { id: 'z11', name: 'ธนบุรีตะวันตก', districts: ['เขตบางแค', 'เขตภาษีเจริญ', 'เขตหนองแขม'] },
  { id: 'z12', name: 'ปทุมฯ ลาดหลุมแก้ว-เมือง', districts: ['ลาดหลุมแก้ว', 'เมืองปทุมธานี', 'สามโคก'] },
  { id: 'z13', name: 'ปทุมฯ รังสิต', districts: ['ธัญบุรี', 'คลองหลวง', 'ลำลูกกา', 'หนองเสือ'] },
];

export const DEFAULT_SETTINGS = {
  version: 2,
  mode: 'free', // 'free' = month 1, anyone anywhere; 'zone' = each rep works their zones
  reps: [
    { id: 'r1', name: 'เซล 1', zones: ['z1'] },
    { id: 'r2', name: 'เซล 2', zones: ['z3'] },
    { id: 'r3', name: 'เซล 3', zones: ['z4'] },
    { id: 'r4', name: 'เซล 4', zones: ['z5'] },
    { id: 'r5', name: 'เซล 5', zones: ['z10'] },
  ],
  zones: DEFAULT_ZONES,
  weights: { status: 1, stock: 1, traffic: 1, location: 1, wholesale: 1 },
  gradeB: 3,
  planSize: 12,
  revisitDays: 14,
  claimDays: 14,
  outOfZone: 'keep', // 'keep' = customer stays with the rep who closed it; 'handover' = zone owner takes over
  freeRadiusKm: 8,
  focusZones: ['z12', 'z13'], // month-1 area for free mode (empty = everywhere)
  hq: null, // { lat, lng, name } - company location, start of routes
};

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
export const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const addDays = (n, from = new Date()) => ymd(new Date(from.getTime() + n * DAY));

export function daysSince(iso) {
  if (!iso) return Infinity;
  return Math.floor((Date.now() - new Date(iso).getTime()) / DAY);
}

// Google review count → 0-3. Median shop has 5 reviews, top 25% 16+, top 10% 60+.
export function reviewsScore(n) {
  if (n == null) return null;
  if (n >= 50) return 3;
  if (n >= 15) return 2;
  if (n >= 5) return 1;
  return 0;
}

// Status actually in force: sales always win over a lower manual status.
export function effectiveStatus(shop, act) {
  let st = (STATUS[shop.pstatus] && shop.pstatus) || (act.visits > 0 ? 'pitched' : 'new');
  if (st !== 'dead') {
    if (act.salesCount >= 2 && st !== 'regular') st = 'regular';
    else if (act.salesCount === 1 && STATUS[st].group !== 'cust') st = 'won';
  }
  return st;
}

export function scoreShop(shop, act, settings) {
  const w = settings.weights;
  const today = ymd();
  const c = {};
  const note = {};
  const st = effectiveStatus(shop, act);
  const S = STATUS[st];
  const isCust = S.group === 'cust';

  c.status = S.score;
  note.status = S.label;

  const stock = act.lastStock;
  c.stock = isCust ? ({ 'สินค้าหมด': 3, 'สินค้าใกล้หมด': 2, 'มีสินค้าเพียงพอ': 1 }[stock] || 0) : 0;
  note.stock = isCust ? (stock || 'ยังไม่ได้ตรวจ') : 'ไม่ใช่ลูกค้า';

  if (shop.traffic != null) {
    c.traffic = shop.traffic;
    note.traffic = 'เซลประเมิน: ' + (TRAFFIC.find((t) => t.v === shop.traffic) || {}).label;
  } else if (shop.reviews != null) {
    c.traffic = reviewsScore(shop.reviews);
    note.traffic = shop.reviews + ' รีวิว Google';
  } else {
    c.traffic = 0;
    note.traffic = 'ยังไม่มีข้อมูล';
  }

  if (shop.location != null) {
    c.location = shop.location;
    note.location = (LOCATION.find((l) => l.v === shop.location) || {}).label;
  } else if (/ถ\.|ถนน/.test(shop.address || '')) {
    c.location = 1;
    note.location = 'ติดถนน (ประมาณจากที่อยู่)';
  } else {
    c.location = 0;
    note.location = 'ยังไม่มีข้อมูล';
  }

  c.wholesale = shop.type === 'ร้านค้าส่ง' ? 3 : 0;
  note.wholesale = shop.type === 'ร้านค้าส่ง' ? 'ใช่' : 'ไม่ใช่';

  let total = 0;
  let max = 0;
  for (const f of FACTORS) {
    total += c[f.key] * (w[f.key] ?? 1);
    max += 3 * (w[f.key] ?? 1);
  }

  const grade = isCust ? 'A' : total >= settings.gradeB ? 'B' : 'C';
  const since = daysSince(act.lastVisit);
  const next = shop.nextDate || null;
  const parked = (st === 'lost' && next && next > today) || st === 'dead';
  let due = false;
  if (isCust) due = (next ? next <= today : since >= settings.revisitDays) || stock === 'สินค้าหมด' || stock === 'สินค้าใกล้หมด';
  else if (S.group === 'talk') due = !!next && next <= today;
  else if (st === 'lost') due = !!next && next <= today;
  const apptToday = st === 'appt' && next === today;
  return { parts: c, notes: note, total, max, grade, due, since, status: st, group: S.group, parked, apptToday, next };
}

// Rough distance in km, good enough inside Bangkok.
export function km(a, b) {
  const dx = (a.lng - b.lng) * 108.0;
  const dy = (a.lat - b.lat) * 110.6;
  return Math.sqrt(dx * dx + dy * dy);
}

// Nearest-neighbour route; shops without coordinates go last, grouped by sub-district.
export function orderRoute(list, start) {
  const withPos = list.filter((s) => s.lat != null);
  const noPos = list.filter((s) => s.lat == null).sort((a, b) => (a.sub || '').localeCompare(b.sub || '', 'th'));
  const out = [];
  let cur = start && start.lat != null ? start : withPos[0];
  const left = withPos.slice();
  while (left.length) {
    let bi = 0;
    let bd = Infinity;
    left.forEach((s, i) => {
      const d = km(cur, s);
      if (d < bd) { bd = d; bi = i; }
    });
    cur = left.splice(bi, 1)[0];
    out.push(cur);
  }
  return out.concat(noPos);
}
