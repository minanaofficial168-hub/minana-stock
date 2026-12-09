import * as store from './store.js';
import * as cloud from './sync.js';
import {
  STOCK, TYPES, TRAFFIC, LOCATION, FACTORS, STATUSES, STATUS, GROUPS, LOST_REASONS,
  DEFAULT_SETTINGS, DEFAULT_ZONES, scoreShop, orderRoute, km, ymd, addDays,
} from './score.js';

/* ---------- state ---------- */
const S = {
  base: [], geo: [], visits: [], sales: [], custom: [], edits: {}, removed: [], restored: [],
  settings: null, plans: {}, rep: '', myPos: null,
  filters: { scope: 'auto', district: '', src: 'all', ver: 'all', closed: true, company: true, dup: false, showRemoved: false, q: '', grade: 'all', status: 'all', sort: 'score' },
  shopPage: 40, mapProv: 0, mapDistrict: '', mapMode: 'count', hist: { period: 30, rep: '' },
  checkin: null,
  conn: null, srv: null, outbox: { visits: [], shops: {}, orders: [], counts: [], photos: [], config: null }, failed: [], syncing: false, offline: false, syncError: '', lastSync: 0, order: null, lastPrice: {},
};
let shops = [];
const byId = new Map();
const centroid = {}; // district → {lat,lng} proxy for shops without coordinates
const view = document.getElementById('view');

/* ---------- helpers ---------- */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => ymd();
const fmt = (n) => Number(n || 0).toLocaleString('th-TH');
const baht = (n) => Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });
const fmtDT = (iso) => iso ? new Date(iso).toLocaleString('th-TH', { day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '–';
const fmtD = (d) => { if (!d) return '–'; if (d === '9999-12-31') return 'ถาวร'; const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' }); };
const uid = (p) => p + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const short = (d) => (d || '').replace(/^เขต/, '');
const clone = (o) => JSON.parse(JSON.stringify(o));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('on'), 2800);
}

function mapsUrl(s) {
  if (s.placeId) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.name)}&query_place_id=${encodeURIComponent(s.placeId)}`;
  if (s.lat != null) return `https://www.google.com/maps/search/?api=1&query=${s.lat},${s.lng}`;
  const q = [s.name, s.sub, s.district, s.province || 'กรุงเทพมหานคร'].filter(Boolean).join(' ');
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q);
}

const save = {
  visits: () => store.set('visits', S.visits),
  sales: () => store.set('sales', S.sales),
  custom: () => store.set('custom', S.custom),
  edits: () => store.set('edits', S.edits),
  removed: () => store.set('removed', { removed: S.removed, restored: S.restored }),
  settings: () => store.set('settings', S.settings),
  plans: () => store.set('plans', S.plans),
  ui: () => store.set('ui', { filters: S.filters, rep: S.rep, hist: S.hist, mapMode: S.mapMode, myPos: S.myPos, lastPrice: S.lastPrice }),
};

/* ---------- team & zones ---------- */
const reps = () => S.settings.reps;
const repById = (id) => reps().find((r) => r.id === id);
const repName = (id) => (repById(id) || {}).name || 'เซลที่ถูกลบ';
const zones = () => S.settings.zones;
const zoneById = (id) => zones().find((z) => z.id === id);
const zoneOf = (district) => zones().find((z) => z.districts.includes(district)) || null;
const zoneRep = (zone) => zone ? reps().find((r) => r.zones.includes(zone.id)) : null;
const isFree = () => S.settings.mode === 'free';
const curRep = () => (lockedRep() ? repById(S.conn.staff) || { id: S.conn.staff, name: S.conn.staff, zones: [] } : repById(S.rep) || reps()[0]);

function ownerOf(s) {
  return s.owner && s.ownerUntil && s.ownerUntil >= today() ? s.owner : null;
}
// Who should work this shop right now.
function responsible(s) {
  const own = ownerOf(s);
  if (isFree()) return own;
  const zr = zoneRep(zoneOf(s.district));
  if (own && s.sc.group === 'cust' && S.settings.outOfZone === 'keep') return own;
  return zr ? zr.id : own;
}
function inFocus(s) {
  const f = S.settings.focusZones || [];
  if (!f.length) return true;
  const z = zoneOf(s.district);
  return !!z && f.includes(z.id);
}

/* ---------- data model ---------- */
function rebuild() {
  const act = new Map();
  const A = (id) => {
    if (!act.has(id)) act.set(id, { visits: 0, lastVisit: null, lastStock: null, salesCount: 0, salesTotal: 0, lastSale: null, lastRep: null });
    return act.get(id);
  };
  for (const v of S.visits) {
    const a = A(v.shopId);
    a.visits++;
    if (!a.lastVisit || v.ts > a.lastVisit) { a.lastVisit = v.ts; a.lastRep = v.repId; if (v.stock) a.lastStock = v.stock; }
  }
  for (const x of S.sales) {
    const a = A(x.shopId);
    a.salesCount++;
    a.salesTotal += Number(x.amount) || 0;
    if (!a.lastSale || x.date > a.lastSale) a.lastSale = x.date;
  }
  const removed = new Set(S.removed);
  const restored = new Set(S.restored);
  shops = S.base.concat(S.custom).map((b) => {
    const s = { ...b, ...(S.edits[b.id] || {}) };
    if (!s.type) s.type = 'ร้านขายยา';
    if (!s.province) s.province = 'กรุงเทพมหานคร';
    s.isRemoved = (b.removed && !restored.has(b.id)) || removed.has(b.id);
    s.act = act.get(b.id) || A(b.id);
    s.sc = scoreShop(s, s.act, S.settings);
    return s;
  });
  byId.clear();
  for (const s of shops) byId.set(s.id, s);
}

const isClosed = (s) => /^ปิด/.test((s.status || '').trim());
const isLive = (s) => !s.isRemoved && !isClosed(s) && !s.likelyClosed && !s.company;
// planning position: GPS/Google first, then the subdistrict centre, then the district centre
const posOf = (s) => (s.lat != null ? s : s.approxLat != null ? { lat: s.approxLat, lng: s.approxLng } : centroid[s.district] || null);

/* ---------- layer 1 ---------- */
function scopeShops(scope) {
  if (scope === 'auto') scope = isFree() ? 'focus' : 'zones';
  if (scope === 'focus') return { label: 'พื้นที่เดือนแรก', fn: inFocus };
  if (scope === 'zones') {
    const ids = new Set(reps().flatMap((r) => r.zones));
    return { label: 'อยู่ในโซนที่มีเซลดูแล', fn: (s) => { const z = zoneOf(s.district); return !!z && ids.has(z.id); } };
  }
  if (scope.startsWith('zone:')) {
    const z = zoneById(scope.slice(5));
    return { label: 'โซน' + (z ? z.name : ''), fn: (s) => !!z && z.districts.includes(s.district) };
  }
  if (scope.startsWith('rep:')) {
    const r = repById(scope.slice(4));
    const zs = new Set(r ? r.zones : []);
    return { label: 'งานของ ' + (r ? r.name : ''), fn: (s) => { const z = zoneOf(s.district); return (z && zs.has(z.id)) || ownerOf(s) === (r && r.id); } };
  }
  return null;
}

function layer1(f = S.filters) {
  const steps = [];
  let list = shops.filter((s) => f.showRemoved || !s.isRemoved);
  steps.push({ label: 'ร้านทั้งหมดในฐาน', n: list.length });
  const b0 = list.length;
  if (f.closed) list = list.filter((s) => !isClosed(s) && !s.likelyClosed);
  if (f.company !== false) list = list.filter((s) => !s.company);
  if (list.length !== b0) steps.push({ label: 'ร้านยาที่ยังเปิดอยู่', n: list.length });
  const sc = scopeShops(f.scope);
  if (sc) { list = list.filter(sc.fn); steps.push({ label: sc.label, n: list.length }); }
  if (f.district) { list = list.filter((s) => s.district === f.district); steps.push({ label: f.district, n: list.length }); }
  const before = list.length;
  if (f.src !== 'all') list = list.filter((s) => (f.src === 'maps' ? s.lat != null : s.lat == null));
  if (f.ver === 'yes') list = list.filter((s) => s.verified !== false);
  if (f.ver === 'no') list = list.filter((s) => s.verified === false);
  if (f.dup) list = list.filter((s) => !s.dup);
  if (list.length !== before) steps.push({ label: 'ผ่านเงื่อนไขชั้นที่ 1', n: list.length });
  return { list, steps };
}

/* ---------- plan ---------- */
const planKey = (repId) => today() + '|' + repId + '|' + S.settings.mode;

function startPoint(rep) {
  if (S.myPos && S.myPos.date === today()) return S.myPos;
  const last = S.visits.filter((v) => v.repId === rep.id && v.lat != null && v.date === today()).sort((a, b) => b.ts.localeCompare(a.ts))[0];
  if (last) return { lat: last.lat, lng: last.lng };
  return S.settings.hq;
}

function buildPlan(rep) {
  const t = today();
  const pool = shops.filter((s) => isLive(s) && !s.sc.parked);
  const mine = (s) => responsible(s) === rep.id;
  const appts = pool.filter((s) => s.sc.apptToday && (mine(s) || ownerOf(s) === rep.id));
  const due = pool.filter((s) => s.sc.due && !s.sc.apptToday && mine(s))
    .sort((a, b) => (a.sc.group === 'cust' ? 0 : 1) - (b.sc.group === 'cust' ? 0 : 1) || (a.sc.next || '').localeCompare(b.sc.next || ''));
  const taken = new Set([...appts, ...due].map((s) => s.id));
  const start = startPoint(rep);
  let fresh;
  if (isFree()) {
    fresh = pool.filter((s) => !taken.has(s.id) && inFocus(s) && (s.sc.status === 'new' || (s.sc.status === 'lost' && s.sc.due)) && (!ownerOf(s) || ownerOf(s) === rep.id));
    const dist = (s) => { const p = posOf(s); return p && start ? km(start, p) : 999; };
    fresh.sort((a, b) => (a.sc.grade === 'B' ? 0 : 1) - (b.sc.grade === 'B' ? 0 : 1) || dist(a) - dist(b) || b.sc.total - a.sc.total);
    // keep the day compact: prefer shops within the radius of the first pick
    const anchor = fresh[0] && posOf(fresh[0]);
    if (anchor) {
      const near = fresh.filter((s) => { const p = posOf(s); return p && km(anchor, p) <= S.settings.freeRadiusKm; });
      if (near.length >= 4) fresh = near.concat(fresh.filter((s) => !near.includes(s)));
    }
  } else {
    const zs = new Set(rep.zones);
    fresh = pool.filter((s) => !taken.has(s.id) && (s.sc.status === 'new' || (s.sc.status === 'lost' && s.sc.due)) && (() => { const z = zoneOf(s.district); return z && zs.has(z.id); })());
    fresh.sort((a, b) => b.sc.total - a.sc.total || (b.reviews || 0) - (a.reviews || 0));
  }
  const pick = [...appts, ...due];
  for (const s of fresh) { if (pick.length >= Math.max(S.settings.planSize, appts.length)) break; pick.push(s); }
  return orderRoute(pick, start).map((s) => s.id);
}

function planFor(rep, rebuildIt) {
  const k = planKey(rep.id);
  if (rebuildIt || !S.plans[k]) {
    S.plans[k] = buildPlan(rep);
    const cut = addDays(-30);
    for (const key of Object.keys(S.plans)) if (key.split('|')[0] < cut) delete S.plans[key];
    save.plans();
  }
  const ids = S.plans[k].slice();
  // appointments made after the plan was built still show up today
  for (const s of shops) if (s.sc.apptToday && (responsible(s) === rep.id || ownerOf(s) === rep.id) && !ids.includes(s.id)) ids.unshift(s.id);
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

function reason(s) {
  const st = s.sc.status;
  if (s.sc.apptToday) return ['นัดวันนี้', 'purple'];
  if (s.sc.group === 'cust') {
    if (s.act.lastStock === 'สินค้าหมด') return ['สต็อกหมด', 'red'];
    if (s.act.lastStock === 'สินค้าใกล้หมด') return ['สต็อกใกล้หมด', 'amber'];
    return ['ลูกค้า ถึงรอบเช็กสต็อก', 'teal'];
  }
  if (s.sc.group === 'talk') return ['ตามต่อ: ' + STATUS[st].label, 'purple'];
  if (st === 'lost') return ['ครบ 90 วัน ลองใหม่', 'amber'];
  return [`ร้านใหม่ · ${s.sc.total} คะแนน`, s.sc.grade === 'B' ? 'amber' : ''];
}

const visitedToday = (id) => S.visits.some((v) => v.shopId === id && v.date === today());

function repSeg(cur) {
  return `<div class="seg scroll-x">${reps().map((r) => `<button type="button" data-rep="${esc(r.id)}" aria-pressed="${r.id === cur}">${esc(r.name)}</button>`).join('')}</div>`;
}

function statusTag(s) {
  const st = STATUS[s.sc.status];
  return `<span class="tag st-${st.group}">${esc(st.label)}</span>`;
}

function renderPlan() {
  const rep = curRep();
  const plan = planFor(rep);
  const done = plan.filter((s) => visitedToday(s.id)).length;
  const free = isFree();
  const area = free
    ? (S.settings.focusZones || []).map((id) => (zoneById(id) || {}).name).filter(Boolean).join(' · ') || 'ทุกพื้นที่'
    : rep.zones.map((id) => (zoneById(id) || {}).name).filter(Boolean).join(' · ') || 'ยังไม่ได้รับโซน';
  const mineAll = shops.filter((s) => isLive(s) && responsible(s) === rep.id);
  const cust = mineAll.filter((s) => s.sc.group === 'cust').length;
  const talk = mineAll.filter((s) => s.sc.group === 'talk').length;
  const pins = plan.filter((s) => s.lat != null && !visitedToday(s.id)).slice(0, 10);
  let route = '';
  if (pins.length) {
    const dest = pins[pins.length - 1];
    const way = pins.slice(0, -1).map((s) => `${s.lat},${s.lng}`).join('|');
    route = `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}${way ? '&waypoints=' + encodeURIComponent(way) : ''}&travelmode=driving`;
  }
  const start = startPoint(rep);
  const startLabel = S.myPos && S.myPos.date === today() ? 'ตำแหน่งของฉัน' : start === S.settings.hq ? (S.settings.hq && S.settings.hq.name) || 'บริษัท' : 'ร้านล่าสุดที่เช็กอิน';

  view.innerHTML = `
  <section class="hero"><div class="row">
    <span class="pill">${free ? 'เดือนแรก · วิ่งอิสระ' : 'แบ่งโซน'}</span>
    <h1>แผนวันนี้ของ ${esc(rep.name)}</h1>
    <p>${free ? 'พื้นที่' : 'โซน'}: ${esc(area)}</p>
  </div>
  <div class="stats">
    <div class="stat"><b class="num">${done}/${plan.length}</b><span>เข้าแล้ววันนี้</span></div>
    <div class="stat"><b class="num">${fmt(talk)}</b><span>ร้านที่กำลังคุย</span></div>
    <div class="stat"><b class="num">${fmt(cust)}</b><span>ลูกค้าของฉัน</span></div>
  </div></section>

  ${lockedRep() ? '' : `<div class="card tight">
    <div class="rowx"><h2>${isConn() ? 'ดูแผนของ' : 'ใครใช้เครื่องนี้'}</h2><button class="btn sm" id="openTeam">จัดการทีม</button></div>
    ${repSeg(rep.id)}
  </div>`}

  <div class="card">
    <h2>จุดแวะวันนี้</h2>
    <p class="sub">เริ่มจาก${esc(startLabel)} · นัดและร้านที่ต้องตามต่อขึ้นก่อน แล้วตามด้วยร้านใหม่ที่${free ? 'ใกล้ที่สุดและคะแนนสูง' : 'คะแนนสูงในโซน'}</p>
    ${free ? `<button class="btn sm" id="useGps">ใช้ตำแหน่งปัจจุบันจัดแผนใหม่</button>` : ''}
    ${plan.length ? `<ol class="list">${plan.map((s, i) => {
      const [r, cls] = reason(s);
      const dn = visitedToday(s.id);
      return `<li class="item stop${dn ? ' done' : ''}" data-shop="${esc(s.id)}">
        <span class="no">${dn ? '✓' : i + 1}</span>
        <div class="main"><div class="nm">${esc(s.name)}</div>
          <div class="meta"><span>${esc(short(s.district))} ${esc(s.sub)}</span><span class="tag ${cls}">${esc(r)}</span>${s.lat == null ? '<span class="tag">ไม่มีพิกัด</span>' : ''}</div>
          <div class="btns"><a class="btn sm" href="${esc(mapsUrl(s))}" target="_blank" rel="noopener" data-stop>นำทาง</a><button class="btn sm pri" data-checkin="${esc(s.id)}">เช็กอิน</button></div>
        </div><span class="g g${s.sc.grade}">${s.sc.grade}</span></li>`;
    }).join('')}</ol>` : `<p class="empty">ยังไม่มีร้านให้ไป${free ? 'ในพื้นที่เดือนแรก' : ' ลองรับโซนเพิ่มที่ "จัดการทีม"'}</p>`}
    <div class="btns">
      ${route ? `<a class="btn dark" href="${esc(route)}" target="_blank" rel="noopener">เปิดเส้นทางใน Google Maps (${pins.length} จุด)</a>` : ''}
      <button class="btn" id="replan">จัดแผนใหม่</button>
    </div>
    <p class="hint">ร้านที่ไม่มีพิกัดเรียงตามตำบลไว้ท้ายแผน เช็กอินพร้อม GPS ครั้งแรกจะบันทึกพิกัดร้านให้</p>
  </div>`;

  $$('[data-rep]', view).forEach((b) => b.onclick = () => { S.rep = b.dataset.rep; save.ui(); renderPlan(); });
  $('#replan').onclick = () => { planFor(rep, true); renderPlan(); toast('จัดแผนใหม่แล้ว'); };
  if ($('#openTeam')) $('#openTeam').onclick = openTeam;
  if ($('#useGps')) $('#useGps').onclick = () => locate((p) => { S.myPos = { ...p, date: today() }; save.ui(); planFor(rep, true); renderPlan(); toast('จัดแผนใหม่จากตำแหน่งปัจจุบันแล้ว'); });
  bindShopClicks();
}

function locate(ok) {
  if (!navigator.geolocation) { toast('อุปกรณ์นี้ไม่รองรับ GPS'); return; }
  toast('กำลังหาตำแหน่ง…');
  try {
    navigator.geolocation.getCurrentPosition(
      (p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      (e) => toast(e.code === 1 ? 'ไม่ได้รับอนุญาตให้ใช้ตำแหน่ง เปิดสิทธิ์ในเบราว์เซอร์แล้วลองใหม่' : 'หาตำแหน่งไม่สำเร็จ ลองใหม่อีกครั้ง'),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  } catch (e) { toast('หาตำแหน่งไม่สำเร็จในหน้านี้'); }
}

/* ---------- shops ---------- */
function scopeOptions() {
  return [
    ['auto', isFree() ? 'พื้นที่เดือนแรก (ค่าเริ่มต้น)' : 'โซนที่มีเซลดูแล (ค่าเริ่มต้น)'],
    ['all', 'ทุกพื้นที่'],
    ...reps().map((r) => ['rep:' + r.id, 'งานของ ' + r.name]),
    ...zones().map((z) => ['zone:' + z.id, 'โซน' + z.name]),
  ];
}

function renderShops() {
  const f = S.filters;
  let { list, steps } = layer1();
  let hiddenOthers = 0;
  if (lockedRep()) {
    const keep = f.others ? list : list.filter((s) => !otherOwner(s));
    hiddenOthers = list.filter((s) => otherOwner(s)).length;
    list = keep;
  }
  const grades = { A: 0, B: 0, C: 0 };
  const stageCount = { start: 0, talk: 0, cust: 0, park: 0 };
  list.forEach((s) => { grades[s.sc.grade]++; stageCount[s.sc.group]++; });
  let shown = list;
  if (f.grade !== 'all') shown = shown.filter((s) => s.sc.grade === f.grade);
  if (f.status !== 'all') shown = shown.filter((s) => (f.status.startsWith('g:') ? s.sc.group === f.status.slice(2) : s.sc.status === f.status));
  if (f.q.trim()) {
    const q = f.q.trim().toLowerCase();
    shown = shown.filter((s) => (s.name + ' ' + s.sub + ' ' + s.district + ' ' + s.address + ' ' + s.phone).toLowerCase().includes(q));
  }
  const sorters = {
    score: (a, b) => b.sc.total - a.sc.total || (b.reviews || 0) - (a.reviews || 0),
    reviews: (a, b) => (b.reviews ?? -1) - (a.reviews ?? -1),
    next: (a, b) => (a.sc.next || '9').localeCompare(b.sc.next || '9'),
    sales: (a, b) => b.act.salesTotal - a.act.salesTotal,
    name: (a, b) => a.name.localeCompare(b.name, 'th'),
  };
  shown = shown.slice().sort(sorters[f.sort] || sorters.score);
  const total = steps[0].n || 1;
  const sc = scopeShops(f.scope);
  const scopeDistricts = [...new Set(shops.filter((s) => !sc || sc.fn(s)).map((s) => s.district))].sort((a, b) => a.localeCompare(b, 'th'));
  const gsum = list.length || 1;

  view.innerHTML = `
  <section class="hero slim"><div class="row">
    <h1>ลีด</h1>
    <p>${esc(sc ? sc.label : 'ทุกพื้นที่')} · ร้านที่ผ่านการคัด ${fmt(list.length)} ร้าน · B ${fmt(grades.B)} · ลูกค้า ${fmt(grades.A)}</p>
  </div></section>

  <div class="stagebar scroll-x" id="stageBar" role="tablist">
    ${[['all', 'ทั้งหมด', list.length], ...GROUPS.map((g, i) => ['g:' + g.key, g.label, stageCount[g.key], i + 1])].map(([k, l, n, no]) => `<button type="button" role="tab" data-stage="${k}" aria-selected="${f.status === k || (k === 'all' && !f.status.startsWith('g:') && f.status !== 'all' ? false : f.status === k)}">${no ? `<i class="sn sn-${k.slice(2)}">${no}</i>` : ''}<span>${esc(l)}</span><b class="num">${fmt(n)}</b></button>`).join('')}
  </div>

  <div class="card tight">
    <input id="fQ" type="search" placeholder="ค้นหาชื่อร้าน ตำบล เขต เบอร์โทร" value="${esc(f.q)}" aria-label="ค้นหา">
    <div class="rowx" style="margin:10px 0 0">
      <div class="seg scroll-x" id="fGrade">${['all', 'A', 'B', 'C'].map((g) => `<button type="button" data-g="${g}" aria-pressed="${f.grade === g}">${g === 'all' ? 'ทุกเกรด' : g}</button>`).join('')}</div>
      <select id="fSort" aria-label="เรียงตาม" style="width:auto;flex:none"><option value="score">คะแนน</option><option value="next">วันนัด / ตาม</option><option value="reviews">รีวิว</option><option value="sales">ยอดขาย</option><option value="name">ชื่อ</option></select>
    </div>
    <div class="rowx" style="margin-top:8px"><p class="hint" style="margin:0">${fmt(shown.length)} ร้าน</p>
      ${hiddenOthers ? `<button type="button" class="btn sm" id="fOthers">${f.others ? 'ซ่อนร้านของคนอื่น' : `🔒 ดูร้านของคนอื่น (${fmt(hiddenOthers)})`}</button>` : ''}</div>
    <ul class="list" id="shopList">${shown.slice(0, S.shopPage).map(shopRow).join('') || '<li class="empty">ไม่มีร้านที่ตรงเงื่อนไข</li>'}</ul>
    ${shown.length > S.shopPage ? `<button class="btn block more" id="more">แสดงเพิ่ม (${fmt(shown.length - S.shopPage)} ร้าน)</button>` : ''}
  </div>

  <div class="card">
    <details class="flt" ${S.fltOpen ? 'open' : ''}><summary>คัดร้าน 2 ชั้น: ขอบเขตและตัวกรอง <span class="tag">ปรับได้</span></summary>
      <div class="funnel light">
        ${steps.map((s) => `<div class="fstep"><div><span class="fl">${esc(s.label)}</span><div class="fbar"><i style="width:${Math.max(2, s.n / total * 100)}%"></i></div></div><b class="num">${fmt(s.n)}</b></div>`).join('')}
        <div class="fstep"><div><span class="fl">ชั้นที่ 2: แบ่งเกรด (B = ร้านใหม่ ${S.settings.gradeB} คะแนนขึ้นไป)</span><div class="gradebar">
          <i style="width:${grades.A / gsum * 100}%;background:#5C80B3"></i><i style="width:${grades.B / gsum * 100}%;background:#E9A4B4"></i><i style="width:${grades.C / gsum * 100}%;background:#c9d0da"></i>
        </div></div><b class="num" style="font-size:13px">A ${fmt(grades.A)} · B ${fmt(grades.B)} · C ${fmt(grades.C)}</b></div>
      </div>
      <label class="f" style="margin-top:14px"><span>ขอบเขต</span><select id="fScope">${scopeOptions().map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select></label>
      <div class="grid2" style="margin-top:10px">
        <label class="f"><span>เขต / อำเภอ</span><select id="fDistrict"><option value="">ทั้งหมดในขอบเขต</option>${scopeDistricts.map((d) => `<option ${d === f.district ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select></label>
        <label class="f"><span>สถานะการขาย</span><select id="fStatus"><option value="all">ทุกสถานะ</option>
          ${GROUPS.map((g) => `<optgroup label="${esc(g.label)}"><option value="g:${g.key}">${esc(g.label)} (ทั้งกลุ่ม)</option>${STATUSES.filter((s) => s.group === g.key).map((s) => `<option value="${s.key}">${esc(s.label)}</option>`).join('')}</optgroup>`).join('')}</select></label>
        <label class="f"><span>ยืนยันว่ายังเปิดอยู่</span><select id="fVer"><option value="all">ทุกร้าน</option><option value="yes">พบบนแผนที่แล้ว</option><option value="no">ยังไม่ยืนยัน</option></select></label>
        <label class="f"><span>ข้อมูลตำแหน่ง</span><select id="fSrc"><option value="all">ทุกร้าน</option><option value="maps">มีพิกัด</option><option value="fda">ยังไม่มีพิกัด</option></select></label>
      </div>
      <label class="chk"><input type="checkbox" id="fClosed" ${f.closed ? 'checked' : ''}> ตัดร้านที่ปิด และร้านที่น่าจะปิดแล้วออก</label>
      <label class="chk"><input type="checkbox" id="fCompany" ${f.company !== false ? 'checked' : ''}> ตัดบริษัท / สำนักงานยาที่ไม่ใช่หน้าร้านออก</label>
      <label class="chk"><input type="checkbox" id="fDup" ${f.dup ? 'checked' : ''}> ตัดร้านที่ชื่อซ้ำในเขตเดียวกันออก</label>
      <label class="chk"><input type="checkbox" id="fRemoved" ${f.showRemoved ? 'checked' : ''}> แสดงร้านที่นำออกแล้วด้วย</label>
    </details>
  </div>`;

  $('#fScope').value = f.scope;
  $('#fSrc').value = f.src;
  $('#fVer').value = f.ver || 'all';
  $('#fSort').value = f.sort;
  $('#fStatus').value = f.status;
  const upd = (k, v) => { S.filters[k] = v; S.shopPage = 40; save.ui(); renderShops(); };
  $('details.flt').ontoggle = (e) => { S.fltOpen = e.target.open; };
  $('#fScope').onchange = (e) => { S.filters.district = ''; upd('scope', e.target.value); };
  $('#fDistrict').onchange = (e) => upd('district', e.target.value);
  $('#fSrc').onchange = (e) => upd('src', e.target.value);
  $('#fVer').onchange = (e) => upd('ver', e.target.value);
  $('#fClosed').onchange = (e) => upd('closed', e.target.checked);
  $('#fCompany').onchange = (e) => upd('company', e.target.checked);
  $('#fDup').onchange = (e) => upd('dup', e.target.checked);
  $('#fRemoved').onchange = (e) => upd('showRemoved', e.target.checked);
  $('#fSort').onchange = (e) => upd('sort', e.target.value);
  $('#fStatus').onchange = (e) => upd('status', e.target.value);
  $$('#fGrade button').forEach((b) => b.onclick = () => upd('grade', b.dataset.g));
  $$('#stageBar button').forEach((b) => b.onclick = () => upd('status', b.dataset.stage));
  let qt;
  if ($('#fOthers')) $('#fOthers').onclick = () => { f.others = !f.others; save.ui(); renderShops(); };
  $('#fQ').oninput = (e) => {
    clearTimeout(qt);
    qt = setTimeout(() => {
      S.filters.q = e.target.value; S.shopPage = 40;
      const pos = e.target.selectionStart;
      renderShops();
      const q = $('#fQ'); q.focus(); q.setSelectionRange(pos, pos);
    }, 300);
  };
  if ($('#more')) $('#more').onclick = () => { S.shopPage += 60; renderShops(); };
  bindShopClicks();
}

function shopRow(s) {
  const a = s.act;
  const gi = GROUPS.findIndex((g) => g.key === s.sc.group) + 1;
  const line = [short(s.district) + (s.sub ? ' ' + s.sub : ''), s.phone].filter(Boolean).join(' · ');
  const tags = [statusTag(s), `<span class="tag g${s.sc.grade}t">เกรด ${s.sc.grade} · ${s.sc.total}</span>`];
  const own = ownerOf(s);
  const mine = own && own === curRep().id;
  if (own) tags.push(mine ? '<span class="tag mine">ของฉัน</span>' : `<span class="tag lock">🔒 ${esc(repName(own))} · ${esc(ownTxt(s))}</span>`);
  if (s.reviews != null) tags.push(`<span class="tag">${s.reviews} รีวิว</span>`);
  if (a.salesTotal) tags.push(`<span class="tag teal">${baht(a.salesTotal)} ฿</span>`);
  if (s.likelyClosed) tags.push('<span class="tag red">น่าจะปิดแล้ว</span>');
  else if (s.verified === false) tags.push('<span class="tag">ยังไม่ยืนยัน</span>');
  if (s.isRemoved) tags.push('<span class="tag red">นำออกแล้ว</span>');
  if (isClosed(s)) tags.push('<span class="tag red">ปิดชั่วคราว</span>');
  if (s.company) tags.push('<span class="tag">บริษัท / สำนักงาน</span>');
  let when = '';
  if (s.sc.next && s.sc.group !== 'start') when = `<span class="${s.sc.due || s.sc.apptToday ? 'due' : ''}">${s.sc.status === 'appt' ? 'นัด' : s.sc.status === 'lost' ? 'ลองใหม่' : s.sc.group === 'cust' ? 'เช็กสต็อก' : 'ตาม'} ${esc(fmtD(s.sc.next))}</span>`;
  else if (a.lastVisit) when = `<span>เข้า ${esc(fmtD(a.lastVisit.slice(0, 10)))}</span>`;
  return `<li class="item lead${own && !mine ? ' locked' : ''}" data-shop="${esc(s.id)}"><i class="sn sn-${s.sc.group}">${gi}</i>
    <div class="main"><div class="nm">${esc(s.name)}</div><div class="meta"><span>${esc(line)}</span></div><div class="meta">${tags.join('')}</div></div>
    <div class="when">${when}</div></li>`;
}

function bindShopClicks(root = view) {
  $$('[data-shop]', root).forEach((el) => el.onclick = (e) => {
    if (e.target.closest('[data-checkin],[data-stop]')) return;
    openShop(el.dataset.shop);
  });
  $$('[data-checkin]', root).forEach((b) => b.onclick = (e) => { e.stopPropagation(); goCheckin(b.dataset.checkin); });
}

/* ---------- map ---------- */
function pathBox(p) {
  const n = p.match(/-?\d+(\.\d+)?/g).map(Number);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n.length; i += 2) {
    x0 = Math.min(x0, n[i]); x1 = Math.max(x1, n[i]);
    y0 = Math.min(y0, n[i + 1]); y1 = Math.max(y1, n[i + 1]);
  }
  return { x0, y0, x1, y1 };
}
const ZONE_COLORS = ['#5C80B3', '#D98A9C', '#2E4A73', '#93B1DA', '#A35A6E', '#7C8DA3', '#C9A3D6', '#4E9BB0', '#B98B5E', '#6E7FC4', '#E0B04A', '#3F8F7A', '#C76B4E'];
const zoneColor = (z) => ZONE_COLORS[Math.max(0, zones().indexOf(z)) % ZONE_COLORS.length];

function renderMap() {
  if (canStreetMap() && S.mapView !== 'overview') return renderStreetMap();
  if (lmap) { lmap.remove(); lmap = null; }
  const g = S.geo[S.mapProv] || S.geo[0];
  const [lon0, lat0, sc] = g.projection;
  const proj = (s) => [300 + (s.lng - lon0) * sc, 180 - (s.lat - lat0) * sc];
  const live = shops.filter(isLive);
  const per = {};
  for (const s of live) {
    const d = (per[s.district] ||= { n: 0, ab: 0 });
    d.n++;
    if (s.sc.grade !== 'C') d.ab++;
  }
  const val = (name) => (per[name] ? (S.mapMode === 'ab' ? per[name].ab : per[name].n) : 0);
  const max = Math.max(1, ...g.districts.map((d) => val(d.name)));
  const ramp = ['#e3e9f2', '#bccbe1', '#8fa9cf', '#5C80B3', '#34527f'];
  const fill = (d) => {
    if (S.mapMode === 'zone') { const z = zoneOf(d.name); return z ? zoneColor(z) : '#dfe3e8'; }
    const v = val(d.name);
    return v ? ramp[Math.min(4, Math.floor(v / max * 4.999))] : '#eeeeee';
  };
  const sel = S.mapDistrict && g.districts.find((d) => d.name === S.mapDistrict);
  let vb = '0 0 600 360';
  let pins = '';
  let selShops = [];
  let hq = '';
  if (sel) {
    const b = pathBox(sel.path);
    const w = b.x1 - b.x0, h = b.y1 - b.y0;
    const m = Math.max(w, h) * 0.12 + 2;
    let W = w + 2 * m, H = h + 2 * m;
    if (W / H < 600 / 360) W = H * 600 / 360; else H = W * 360 / 600;
    vb = `${(b.x0 + b.x1) / 2 - W / 2} ${(b.y0 + b.y1) / 2 - H / 2} ${W} ${H}`;
    selShops = live.filter((s) => s.district === sel.name).sort((a, b2) => b2.sc.total - a.sc.total);
    const r = Math.max(W / 95, 0.8);
    const col = { A: '#2E4A73', B: '#D46F88', C: '#9aa3b0' };
    pins = selShops.filter((s) => s.lat != null).map((s) => {
      const [x, y] = proj(s);
      return `<circle class="pin" cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${r.toFixed(2)}" fill="${col[s.sc.grade]}" style="stroke-width:${(r / 4).toFixed(2)}" data-shop="${esc(s.id)}"><title>${esc(s.name)}</title></circle>`;
    }).join('');
  }
  if (S.settings.hq && g.name === (S.settings.hq.province || 'ปทุมธานี')) {
    const [x, y] = proj(S.settings.hq);
    const r = sel ? Number(vb.split(' ')[2]) / 70 : 4;
    hq = `<g pointer-events="none"><rect x="${(x - r).toFixed(2)}" y="${(y - r).toFixed(2)}" width="${(2 * r).toFixed(2)}" height="${(2 * r).toFixed(2)}" rx="${(r / 3).toFixed(2)}" fill="#E9A4B4" stroke="#2E4A73" stroke-width="${(r / 4).toFixed(2)}"/></g>`;
  }
  const fs = g.districts.length > 20 ? 6 : 9;

  view.innerHTML = `
  <div class="card" style="margin-top:0">
    <div class="rowx"><h2>${sel ? esc(sel.name) : 'เขตและอำเภอ'}</h2>${canStreetMap() ? '<button type="button" class="btn sm" id="mStreet">แผนที่ละเอียด</button>' : ''}</div>
    <p class="sub">${sel ? `${fmt(selShops.length)} ร้าน · ปักหมุดได้ ${fmt(selShops.filter((s) => s.lat != null).length)} ร้าน · แตะหมุดเพื่อดูร้าน` : 'แตะเขตหรืออำเภอเพื่อดูหมุดร้าน · สี่เหลี่ยมชมพู = บริษัท'}</p>
    <div class="grid2">
      <label class="f"><span>จังหวัด</span><select id="mProv">${S.geo.map((p, i) => `<option value="${i}" ${i === S.mapProv ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <div><span class="lbl">ระบายสีตาม</span>
      <div class="seg" id="mMode">${[['count', 'จำนวนร้าน'], ['ab', 'เกรด A+B'], ['zone', 'โซน']].map(([k, l]) => `<button type="button" data-m="${k}" aria-pressed="${S.mapMode === k}">${l}</button>`).join('')}</div></div>
    </div>
    <div class="mapbox"><svg viewBox="${vb}" role="img" aria-label="แผนที่${esc(g.name)}">
      ${g.districts.map((d) => `<path d="${esc(d.path)}" style="fill:${sel && d.name === sel.name ? '#e8eef7' : fill(d)}" data-d="${esc(d.name)}" ${sel && d.name !== sel.name ? 'opacity=".35"' : ''}><title>${esc(d.name)}: ${fmt(val(d.name))} ร้าน</title></path>`).join('')}
      ${sel ? '' : g.districts.map((d) => `<text x="${d.label[0]}" y="${d.label[1]}" text-anchor="middle" style="font-size:${fs}px">${esc(short(d.name))}</text>`).join('')}
      ${pins}${hq}
    </svg></div>
    <div class="legend">${S.mapMode === 'zone'
      ? zones().filter((z) => g.districts.some((d) => z.districts.includes(d.name))).map((z) => { const r = zoneRep(z); return `<span><i style="background:${zoneColor(z)}"></i>${esc(z.name)} · ${r ? esc(r.name) : 'ว่าง'}</span>`; }).join('')
      : sel ? '<span><i style="background:#2E4A73"></i>A ลูกค้า</span><span><i style="background:#D46F88"></i>B เป้าหมาย</span><span><i style="background:#9aa3b0"></i>C รอบหลัง</span>'
      : `<span><i style="background:${ramp[0]}"></i>น้อย</span><span><i style="background:${ramp[4]}"></i>มาก (สูงสุด ${fmt(max)} ร้าน)</span>`}</div>
    ${sel ? '<div class="btns"><button class="btn" id="mBack">กลับแผนที่จังหวัด</button></div>' : ''}
  </div>
  ${sel ? `<div class="card"><h2>ร้านในพื้นที่นี้</h2><p class="sub">เรียงตามคะแนน รวมร้านที่ยังไม่มีพิกัด</p>
    <ul class="list">${selShops.slice(0, 60).map(shopRow).join('') || '<li class="empty">ไม่มีร้าน</li>'}</ul>
    ${selShops.length > 60 ? `<p class="hint">แสดง 60 จาก ${fmt(selShops.length)} ร้าน ดูทั้งหมดได้ที่หน้าคัดร้าน</p>` : ''}</div>` : `
  <div class="card"><h2>จำนวนร้านรายเขต</h2><p class="sub">ร้านที่ยังเปิดอยู่ เรียงจากมากไปน้อย</p><div class="scroll"><table>
    <thead><tr><th>เขต</th><th class="r">ร้าน</th><th class="r">A+B</th><th>โซน</th></tr></thead><tbody>
    ${g.districts.slice().sort((a, b) => val(b.name) - val(a.name)).map((d) => { const z = zoneOf(d.name); return `<tr data-d="${esc(d.name)}" style="cursor:pointer"><td>${esc(short(d.name))}</td><td class="r num">${fmt(per[d.name]?.n || 0)}</td><td class="r num">${fmt(per[d.name]?.ab || 0)}</td><td>${z ? esc(z.name) : '–'}</td></tr>`; }).join('')}
    </tbody></table></div></div>`}`;

  if ($('#mStreet')) $('#mStreet').onclick = () => { S.mapView = 'street'; renderMap(); };
  $('#mProv').onchange = (e) => { S.mapProv = Number(e.target.value); S.mapDistrict = ''; renderMap(); };
  $$('#mMode button').forEach((b) => b.onclick = () => { S.mapMode = b.dataset.m; save.ui(); renderMap(); });
  $$('[data-d]', view).forEach((p) => p.onclick = () => { S.mapDistrict = p.dataset.d; renderMap(); window.scrollTo(0, 0); });
  if ($('#mBack')) $('#mBack').onclick = () => { S.mapDistrict = ''; renderMap(); };
  bindShopClicks();
}

/* ---------- status picker (shared by check-in and shop sheet) ---------- */
function statusPicker(prefix, cur, next, reasonVal) {
  return `<div class="stpick" id="${prefix}St">${GROUPS.filter((g) => g.key !== 'start').map((g) => `<div class="stgroup"><span class="lbl">${esc(g.label)}</span><div class="seg">${STATUSES.filter((s) => s.group === g.key).map((s) => `<button type="button" class="st st-${g.key}" data-st="${s.key}" aria-pressed="${cur === s.key}">${esc(s.label)}</button>`).join('')}</div></div>`).join('')}</div>
    <label class="f" id="${prefix}DateW" ${cur === 'appt' ? '' : 'hidden'}><span>วันนัด <span class="req">*</span></span><input type="date" id="${prefix}Date" value="${esc(cur === 'appt' && next ? next : '')}" min="${today()}"></label>
    <label class="f" id="${prefix}ReasonW" ${cur === 'lost' ? '' : 'hidden'}><span>เหตุผลที่ไม่สนใจ <span class="req">*</span></span><select id="${prefix}Reason"><option value="">เลือกเหตุผล</option>${LOST_REASONS.map((r) => `<option ${r === reasonVal ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select></label>`;
}
function bindStatusPicker(prefix, state) {
  $$(`#${prefix}St button`).forEach((b) => b.onclick = () => {
    state.status = b.dataset.st;
    $$(`#${prefix}St button`).forEach((x) => x.setAttribute('aria-pressed', x.dataset.st === state.status));
    $(`#${prefix}DateW`).hidden = state.status !== 'appt';
    $(`#${prefix}ReasonW`).hidden = state.status !== 'lost';
  });
}
function readStatus(prefix, state) {
  const st = state.status;
  if (!st) return { error: 'กรุณาเลือกสถานะหลังเข้าเยี่ยม' };
  const date = $(`#${prefix}Date`).value;
  const reasonV = $(`#${prefix}Reason`).value;
  if (st === 'appt' && !date) return { error: 'กรุณาเลือกวันนัด' };
  if (st === 'lost' && !reasonV) return { error: 'กรุณาเลือกเหตุผลที่ไม่สนใจ' };
  const def = STATUS[st];
  let next = null;
  if (st === 'appt') next = date;
  else if (def.follow) next = addDays(def.follow);
  else if (def.hide) next = addDays(def.hide);
  else if (def.group === 'cust') next = addDays(S.settings.revisitDays);
  return { status: st, next, lostReason: st === 'lost' ? reasonV : '' };
}

// Claim rules: first check-in owns the shop for claimDays; customers are owned permanently.
function applyOwnership(e, shop, repId, st) {
  const own = ownerOf(shop);
  if (own && own !== repId) return;
  e.owner = repId;
  if (STATUS[st] && STATUS[st].group === 'cust') e.ownerUntil = '9999-12-31';
  else {
    let until = addDays(S.settings.claimDays);
    if (e.nextDate && e.nextDate > until && STATUS[st].group === 'talk') until = e.nextDate;
    e.ownerUntil = until;
  }
  if (STATUS[st] && STATUS[st].group === 'cust' && !e.closedBy) e.closedBy = repId;
}

/* ---------- check-in ---------- */
const blankCheckin = (id = '') => ({ shopId: id, isNew: false, lat: null, lng: null, acc: null, photo: null, traffic: null, location: null, status: null });
function goCheckin(id) {
  S.checkin = blankCheckin(id || '');
  if (location.hash === '#checkin') renderCheckin(); else location.hash = '#checkin';
}

function segHtml(id, opts, cur) {
  return `<div class="seg" id="${id}">${opts.map((o) => `<button type="button" data-v="${o.v}" aria-pressed="${cur === o.v}" title="${esc(o.hint || '')}">${esc(o.label)}</button>`).join('')}</div>`;
}

function renderCheckin() {
  if (!S.checkin) S.checkin = blankCheckin();
  const c = S.checkin;
  const shop = c.shopId ? byId.get(c.shopId) : null;
  if (shop && c.traffic == null && shop.traffic != null) c.traffic = shop.traffic;
  if (shop && c.location == null && shop.location != null) c.location = shop.location;
  const rep = curRep();
  const own = shop && ownerOf(shop);
  const districts = S.geo.flatMap((g) => g.districts.map((d) => ({ prov: g.name, name: d.name })));
  view.innerHTML = `
  <section class="hero slim"><div class="row"><h1>เช็กอิน</h1><p>บันทึกการเข้าเยี่ยม สถานะ และพิกัดร้าน</p></div></section>
  <form id="ci" novalidate>
  <div class="card">
    <label class="f"><span>เซลผู้เข้าเยี่ยม <span class="req">*</span></span>
      <select id="ciRep" ${lockedRep() ? 'disabled' : ''}>${(lockedRep() ? [rep] : reps()).map((r) => `<option value="${esc(r.id)}" ${r.id === rep.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
    <div class="gps" style="margin-top:12px"><div><span class="lbl">พิกัดปัจจุบัน</span><p class="v" id="gpsV">${c.lat != null ? `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)} (±${Math.round(c.acc)} ม.)` : 'ยังไม่ได้ดึงตำแหน่ง'}</p></div>
    <button type="button" class="btn pri" id="gpsB">ดึง GPS</button></div>
  </div>
  <div class="card">
    <h2>ร้านค้า</h2>
    ${shop ? `<div class="chosen"><span class="g g${shop.sc.grade}">${shop.sc.grade}</span><div><b>${esc(shop.name)}</b><div class="hint">${esc(short(shop.district))} ${esc(shop.sub)} · ${esc(STATUS[shop.sc.status].label)}${shop.lat == null ? ' · ยังไม่มีพิกัด จะบันทึกจาก GPS ครั้งนี้' : ''}</div></div><button type="button" class="btn sm" id="ciClear">เปลี่ยน</button></div>
      ${own && own !== rep.id ? `<p class="warn">🔒 ร้านนี้เป็นของ ${esc(repName(own))} ${esc(ownTxt(shop))}${lockedRep() ? ' · เช็กอินได้เพื่อเก็บประวัติ แต่สถานะร้านจะไม่เปลี่ยน' : ' บันทึกได้ แต่สิทธิ์ยังเป็นของเจ้าของเดิม'}</p>` : ''}`
    : c.isNew ? `
      <div class="grid2">
        <label class="f"><span>ชื่อร้านค้า <span class="req">*</span></span><input id="nName" placeholder="เช่น ร้านยาสุขภาพดี"></label>
        <label class="f"><span>เขต / อำเภอ <span class="req">*</span></span><select id="nDistrict"><option value="">เลือก</option>${S.geo.map((g) => `<optgroup label="${esc(g.name)}">${g.districts.map((d) => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('')}</optgroup>`).join('')}</select></label>
        <label class="f"><span>แขวง / ตำบล</span><input id="nSub"></label>
        <label class="f"><span>ที่อยู่</span><input id="nAddr" placeholder="บ้านเลขที่ ถนน"></label>
      </div><button type="button" class="btn sm" id="ciPickOld" style="margin-top:10px">เลือกจากรายชื่อแทน</button>`
    : `<div class="pick"><label class="f"><span>ค้นหาร้าน <span class="req">*</span></span><input id="ciSearch" type="search" placeholder="พิมพ์ชื่อร้าน ตำบล หรือเขต" autocomplete="off"></label><ul id="ciRes" hidden></ul></div>
       <button type="button" class="btn sm" id="ciNew" style="margin-top:10px">+ เพิ่มร้านใหม่ที่ไม่มีในรายชื่อ</button>`}
  </div>
  <div class="card">
    <h2>ผลการเข้าเยี่ยม <span class="req">*</span></h2>
    <p class="sub">สถานะนี้บอกแอปว่าจะให้กลับมาที่ร้านนี้เมื่อไหร่</p>
    ${statusPicker('ci', c.status, null, '')}
  </div>
  ${ciCountCard(shop)}
  <div class="card">
    <h2>ข้อมูลร้าน</h2><p class="sub">ใช้คำนวณคะแนนของร้าน</p>
    <div class="grid2">
      <label class="f"><span>ชื่อผู้ติดต่อ</span><input id="ciContact" value="${esc(shop?.contact || '')}"></label>
      <label class="f"><span>เบอร์โทร</span><input id="ciPhone" type="tel" inputmode="tel" value="${esc(shop?.phone || '')}" placeholder="0XX-XXX-XXXX"></label>
      <label class="f"><span>ประเภทร้านค้า</span><select id="ciType">${TYPES.map((t) => `<option ${t === (shop?.type || 'ร้านขายยา') ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
      <label class="f"><span>สภาพสต็อกสินค้า</span><select id="ciStock"><option value="">เลือกสภาพสต็อก</option>${STOCK.map((t) => `<option>${esc(t)}</option>`).join('')}</select></label>
    </div>
    <div style="margin-top:12px"><span class="lbl">ความคึกคักของร้าน</span>${segHtml('ciTraffic', TRAFFIC, c.traffic)}<p class="hint">สังเกตประมาณ 10 นาทีระหว่างอยู่ในร้าน</p></div>
    <div style="margin-top:12px"><span class="lbl">ทำเล</span>${segHtml('ciLoc', LOCATION, c.location)}</div>
    <label class="f" style="margin-top:12px"><span>หมายเหตุ</span><textarea id="ciNote" placeholder="เช่น เจ้าของสนใจโปรโมชัน ขอดูตัวอย่างก่อน"></textarea></label>
    <label class="f" style="margin-top:12px"><span>รูปหน้าร้าน</span><input id="ciPhoto" type="file" accept="image/*" capture="environment"></label>
    ${c.photo ? `<img class="photo-prev" src="${c.photo}" alt="รูปหน้าร้าน">` : ''}
  </div>
  <div class="sticky-act"><button class="btn pri block big" type="submit">บันทึกการเข้าเยี่ยม</button></div>
  </form>`;

  $('#gpsB').onclick = () => { $('#gpsV').textContent = 'กำลังหาตำแหน่ง…'; locate((p) => { Object.assign(c, p); $('#gpsV').textContent = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)} (±${Math.round(p.acc)} ม.)`; }); };
  $('#ciRep').onchange = (e) => { S.rep = e.target.value; save.ui(); const keep = collectForm(); renderCheckin(); restoreForm(keep); };
  if ($('#ciClear')) $('#ciClear').onclick = () => { c.shopId = ''; renderCheckin(); };
  if ($('#ciNew')) $('#ciNew').onclick = () => { c.isNew = true; renderCheckin(); };
  if ($('#ciPickOld')) $('#ciPickOld').onclick = () => { c.isNew = false; renderCheckin(); };
  if ($('#ciSearch')) {
    const inp = $('#ciSearch');
    const res = $('#ciRes');
    inp.oninput = () => {
      const q = inp.value.trim().toLowerCase();
      if (!q) { res.hidden = true; return; }
      const hits = shops.filter((s) => !s.isRemoved && (s.name + ' ' + s.sub + ' ' + s.district).toLowerCase().includes(q))
        .sort((a, b) => (inFocus(b) - inFocus(a)) || b.sc.total - a.sc.total).slice(0, 20);
      res.innerHTML = hits.map((s) => `<li tabindex="0" data-id="${esc(s.id)}">${esc(s.name)}<small>${esc(short(s.district))} ${esc(s.sub)} · ${esc(STATUS[s.sc.status].label)}${ownerOf(s) ? ' · ของ ' + esc(repName(ownerOf(s))) : ''}</small></li>`).join('') || '<li>ไม่พบร้าน ลองเพิ่มเป็นร้านใหม่</li>';
      res.hidden = false;
      $$('li[data-id]', res).forEach((li) => {
        li.onclick = () => { c.shopId = li.dataset.id; c.traffic = null; c.location = null; renderCheckin(); };
        li.onkeydown = (e) => { if (e.key === 'Enter') li.click(); };
      });
    };
  }
  bindStatusPicker('ci', c);
  const segBind = (id, key) => $$(`#${id} button`).forEach((b) => b.onclick = () => { c[key] = c[key] === Number(b.dataset.v) ? null : Number(b.dataset.v); $$(`#${id} button`).forEach((x) => x.setAttribute('aria-pressed', Number(x.dataset.v) === c[key])); });
  segBind('ciTraffic', 'traffic');
  segBind('ciLoc', 'location');
  $('#ciPhoto').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 15 * 1024 * 1024) { toast('รูปใหญ่เกิน 15 MB'); return; }
    c.photo = await shrink(f);
    const keep = collectForm();
    renderCheckin();
    restoreForm(keep);
  };
  $('#ci').onsubmit = (e) => { e.preventDefault(); submitCheckin(); };
}

function collectForm() {
  const ids = ['ciContact', 'ciPhone', 'ciType', 'ciStock', 'ciNote', 'nName', 'nDistrict', 'nSub', 'nAddr', 'ciSearch', 'ciDate', 'ciReason'];
  const o = {};
  for (const id of ids) { const el = document.getElementById(id); if (el) o[id] = el.value; }
  $$('[data-cc]').forEach((el) => { o[el.id] = el.value; });
  return o;
}
function restoreForm(o) {
  for (const [id, v] of Object.entries(o)) { const el = document.getElementById(id); if (el) el.value = v; }
}

function shrink(file) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1000 / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k);
      cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      resolve(cv.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function submitCheckin() {
  const c = S.checkin;
  const repId = $('#ciRep').value;
  const stv = readStatus('ci', c);
  let shopId = c.shopId;
  if (!shopId && !c.isNew) { toast('กรุณาเลือกร้าน หรือเพิ่มร้านใหม่'); return; }
  if (stv.error) { toast(stv.error); return; }
  if (!shopId && c.isNew) {
    const name = $('#nName').value.trim();
    const district = $('#nDistrict').value;
    if (!name || !district) { toast('กรุณากรอกชื่อร้านและเลือกเขต / อำเภอ'); return; }
    const prov = (S.geo.find((g) => g.districts.some((d) => d.name === district)) || {}).name || '';
    const s = { id: uid('new'), name, district, province: prov, sub: $('#nSub').value.trim(), address: $('#nAddr').value.trim(), phone: '', rating: null, reviews: null, status: 'เปิดทำการ', src: 'field', lat: c.lat, lng: c.lng, license: '', licenseNo: '', hours: '', web: '', dup: false, removed: false, verified: true, verifiedBy: 'field', createdBy: repId, createdAt: new Date().toISOString() };
    S.custom.push(s);
    await save.custom();
    shopId = s.id;
    rebuild();
  }
  const v = {
    id: uid('v'), ts: new Date().toISOString(), date: today(), repId, rep: repName(repId), shopId,
    status: stv.status, nextDate: stv.next, lostReason: stv.lostReason,
    contact: $('#ciContact').value.trim(), phone: $('#ciPhone').value.trim(), type: $('#ciType').value,
    stock: $('#ciStock').value, traffic: c.traffic, location: c.location, note: $('#ciNote').value.trim(),
    lat: c.lat, lng: c.lng, acc: c.acc, hasPhoto: !!c.photo,
  };
  S.visits.push(v);
  if (c.photo) await store.setPhoto(v.id, c.photo);
  const shop = byId.get(shopId);
  const e = (S.edits[shopId] ||= {});
  if (v.contact) e.contact = v.contact;
  if (v.phone) e.phone = v.phone;
  e.type = v.type;
  if (v.traffic != null) e.traffic = v.traffic;
  if (v.location != null) e.location = v.location;
  const heldByOther = otherOwner(shop);
  if (!heldByOther) { e.pstatus = stv.status; e.statusAt = v.ts; e.nextDate = stv.next; e.lostReason = stv.lostReason; }
  if (shop && shop.lat == null && v.lat != null) { e.lat = v.lat; e.lng = v.lng; e.gpsFrom = v.id; e.verified = true; }
  if (shop && !heldByOther) applyOwnership(e, shop, repId, stv.status);
  await Promise.all([save.visits(), save.edits()]);
  if (isConn()) {
    if (c.photo) S.outbox.photos.push({ id: v.id, shopId, ts: v.ts });
    queueVisit(v);
    const counts = $$('[data-cc]').filter((el) => el.value !== '').map((el) => ({ barcode: el.dataset.cc, counted: Math.max(0, Math.round(Number(el.value) || 0)) }));
    if (counts.length && shop) queueCount(shop, counts);
    touchShop(shopId);
  }
  S.rep = repId; save.ui();
  rebuild();
  toast(heldByOther ? 'บันทึกการเข้าเยี่ยมแล้ว · สถานะร้านยังเป็นของ ' + repName(heldByOther) : 'บันทึกแล้ว · ' + STATUS[stv.status].label);
  S.checkin = blankCheckin();
  renderCheckin();
  openShop(shopId);
}

/* ---------- history / summary ---------- */
function renderHistory() {
  const h = S.hist;
  const from = h.period === 0 ? today() : h.period === -1 ? '0000' : addDays(-(h.period - 1));
  const vis = S.visits.filter((v) => v.date >= from && (!h.rep || v.repId === h.rep));
  const sal = S.sales.filter((x) => x.date >= from && (!h.rep || x.repId === h.rep));
  const uniq = new Set(vis.map((v) => v.shopId)).size;
  const total = sal.reduce((a, x) => a + (Number(x.amount) || 0), 0);
  const firstSale = {};
  for (const x of S.sales.slice().sort((a, b) => a.date.localeCompare(b.date))) if (!firstSale[x.shopId]) firstSale[x.shopId] = x.date;
  const newCust = Object.entries(firstSale).filter(([id, d]) => d >= from && sal.some((x) => x.shopId === id)).length;

  // pipeline over every shop that has been touched
  const touched = shops.filter((s) => s.sc.status !== 'new' && (!h.rep || ownerOf(s) === h.rep || s.act.lastRep === h.rep));
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s.key, 0]));
  touched.forEach((s) => byStatus[s.sc.status]++);
  const maxSt = Math.max(1, ...Object.values(byStatus));
  const lost = {};
  touched.filter((s) => s.sc.status === 'lost').forEach((s) => { const r = s.lostReason || 'ไม่ระบุ'; lost[r] = (lost[r] || 0) + 1; });

  const rows = reps().map((r) => {
    const v = vis.filter((x) => x.repId === r.id);
    const s = sal.filter((x) => x.repId === r.id);
    const plan = S.plans[planKey(r.id)] || [];
    const dn = plan.filter((id) => visitedToday(id)).length;
    const mine = shops.filter((x) => ownerOf(x) === r.id);
    return { r, v: v.length, shops: new Set(v.map((x) => x.shopId)).size, talk: mine.filter((x) => x.sc.group === 'talk').length, cust: mine.filter((x) => x.sc.group === 'cust').length, sales: s.reduce((a, x) => a + (Number(x.amount) || 0), 0), plan: plan.length ? `${dn}/${plan.length}` : '–' };
  });

  // data for zoning day: where each rep worked and closed
  const zoneStats = reps().map((r) => {
    const m = {};
    for (const v of S.visits.filter((x) => x.repId === r.id)) {
      const s = byId.get(v.shopId); const z = s && zoneOf(s.district); const k = z ? z.id : '-';
      (m[k] ||= { visits: 0, wins: 0 }).visits++;
    }
    for (const s of shops.filter((x) => x.closedBy === r.id)) { const z = zoneOf(s.district); const k = z ? z.id : '-'; (m[k] ||= { visits: 0, wins: 0 }).wins++; }
    const top = Object.entries(m).sort((a, b) => b[1].wins - a[1].wins || b[1].visits - a[1].visits).slice(0, 3);
    return { r, top };
  });

  const feed = vis.map((v) => ({ t: v.ts, kind: 'v', o: v })).concat(sal.map((x) => ({ t: x.ts || x.date, kind: 's', o: x })))
    .sort((a, b) => String(b.t).localeCompare(String(a.t))).slice(0, 50);

  view.innerHTML = `
  <section class="hero"><div class="row"><h1>สรุปผล</h1><p>${h.period === 0 ? 'วันนี้' : h.period === -1 ? 'ทั้งหมด' : h.period + ' วันล่าสุด'} · ${h.rep ? esc(repName(h.rep)) : 'ทุกเซล'}</p></div>
  <div class="stats">
    <div class="stat"><b class="num">${fmt(vis.length)}</b><span>ครั้งที่เช็กอิน</span></div>
    <div class="stat"><b class="num">${fmt(uniq)}</b><span>ร้านที่เข้า</span></div>
    <div class="stat"><b class="num">${fmt(newCust)}</b><span>ลูกค้าใหม่</span></div>
    <div class="stat"><b class="num">${baht(total)}</b><span>ยอดขาย (บาท)</span></div>
  </div></section>
  <div class="card tight">
    <div class="seg scroll-x" id="hP">${[[0, 'วันนี้'], [7, '7 วัน'], [30, '30 วัน'], [-1, 'ทั้งหมด']].map(([k, l]) => `<button type="button" data-p="${k}" aria-pressed="${h.period === k}">${l}</button>`).join('')}</div>
    <div class="seg scroll-x" id="hR" style="margin-top:8px"><button type="button" data-r="" aria-pressed="${!h.rep}">ทุกเซล</button>${reps().map((r) => `<button type="button" data-r="${esc(r.id)}" aria-pressed="${h.rep === r.id}">${esc(r.name)}</button>`).join('')}</div>
  </div>
  <div class="card"><h2>กรวยการขาย</h2><p class="sub">ร้านทั้งหมดที่เริ่มคุยแล้ว ${fmt(touched.length)} ร้าน แยกตามสถานะล่าสุด</p>
    <div class="pbars">${STATUSES.filter((s) => s.key !== 'new').map((s) => `<div class="pbar"><span>${esc(s.label)}</span><span class="t"><i class="st-${s.group}" style="width:${byStatus[s.key] / maxSt * 100}%"></i></span><b class="num">${fmt(byStatus[s.key])}</b></div>`).join('')}</div>
    ${Object.keys(lost).length ? `<h3>เหตุผลที่ไม่สนใจ</h3><div class="meta">${Object.entries(lost).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<span class="tag">${esc(k)} ${n}</span>`).join('')}</div>` : ''}
  </div>
  <div class="card"><h2>รายเซล</h2>
    <div class="scroll"><table class="stack"><thead><tr><th>เซล</th><th class="r">เช็กอิน</th><th class="r">กำลังคุย</th><th class="r">ลูกค้า</th><th class="r">ยอด ฿</th><th class="r">แผนวันนี้</th></tr></thead>
    <tbody>${rows.map((x) => `<tr><td>${esc(x.r.name)}</td><td class="r num">${fmt(x.v)}</td><td class="r num">${fmt(x.talk)}</td><td class="r num">${fmt(x.cust)}</td><td class="r num">${baht(x.sales)}</td><td class="r num">${x.plan}</td></tr>`).join('')}</tbody></table></div>
  </div>
  <div class="card"><h2>ข้อมูลสำหรับวันแบ่งโซน</h2><p class="sub">แต่ละเซลเข้าร้านและปิดการขายโซนไหนมากที่สุด (นับทั้งหมด ไม่ขึ้นกับช่วงเวลา)</p>
    <ul class="list">${zoneStats.map(({ r, top }) => `<li class="item" style="cursor:default"><div class="main"><div class="nm">${esc(r.name)}</div><div class="meta">${top.length ? top.map(([zid, v]) => `<span class="tag">${esc(zid === '-' ? 'นอกโซน' : (zoneById(zid) || {}).name)} · เข้า ${v.visits} · ปิด ${v.wins}</span>`).join('') : '<span>ยังไม่มีข้อมูล</span>'}</div></div></li>`).join('')}</ul>
  </div>
  <div class="card"><h2>รายการล่าสุด</h2>
    <ul class="list">${feed.map((f) => {
      const s = byId.get(f.o.shopId);
      const nm = s ? s.name : 'ร้านที่ถูกลบ';
      return f.kind === 'v'
        ? `<li class="item" data-shop="${esc(f.o.shopId)}"><div class="main"><div class="nm">${esc(nm)}</div><div class="meta"><span>${esc(fmtDT(f.o.ts))}</span><span>${esc(repName(f.o.repId) || f.o.rep)}</span>${f.o.status ? `<span class="tag st-${STATUS[f.o.status].group}">${esc(STATUS[f.o.status].label)}</span>` : ''}${f.o.note ? `<span>${esc(f.o.note)}</span>` : ''}</div></div></li>`
        : `<li class="item" data-shop="${esc(f.o.shopId)}"><div class="main"><div class="nm">${esc(nm)}</div><div class="meta"><span class="tag amber">ยอดขาย</span><span>${esc(fmtD(f.o.date))}</span><span>${esc(repName(f.o.repId) || f.o.rep || '')}</span></div></div><div class="sc"><b class="num">${baht(f.o.amount)}</b>บาท</div></li>`;
    }).join('') || '<li class="empty">ยังไม่มีรายการในช่วงนี้</li>'}</ul>
  </div>
  <div class="card"><h2>ส่งออกและสำรองข้อมูล</h2>
    <p class="sub">ข้อมูลเก็บในเครื่องนี้เท่านั้น ควรสำรองทุกสัปดาห์จนกว่าจะเชื่อมฐานข้อมูลกลาง</p>
    <div class="btns">
      <button class="btn" data-x="visits">เช็กอิน (CSV)</button>
      <button class="btn" data-x="sales">ยอดขาย (CSV)</button>
      <button class="btn" data-x="pipeline">สถานะร้าน (CSV)</button>
      <button class="btn" data-x="scores">คะแนนร้านตามตัวกรอง (CSV)</button>
      <button class="btn dark" data-x="backup">สำรองข้อมูลทั้งหมด</button>
      <label class="btn">นำเข้าข้อมูลสำรอง<input type="file" id="imp" accept="application/json,.json" hidden></label>
    </div>
  </div>`;

  $$('#hP button').forEach((b) => b.onclick = () => { S.hist.period = Number(b.dataset.p); save.ui(); renderHistory(); });
  $$('#hR button').forEach((b) => b.onclick = () => { S.hist.rep = b.dataset.r; save.ui(); renderHistory(); });
  $$('[data-x]').forEach((b) => b.onclick = () => exportData(b.dataset.x));
  $('#imp').onchange = importBackup;
  bindShopClicks();
}

function csv(rows) {
  const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '﻿' + rows.map((r) => r.map(q).join(',')).join('\n');
}

function exportData(kind) {
  const d = today();
  const lab = (st) => (STATUS[st] || {}).label || '';
  if (kind === 'visits') {
    const rows = [['วันที่', 'เวลา', 'เซล', 'รหัสร้าน', 'ชื่อร้าน', 'เขต/อำเภอ', 'แขวง/ตำบล', 'สถานะ', 'วันนัด/วันตาม', 'เหตุผลไม่สนใจ', 'ผู้ติดต่อ', 'เบอร์โทร', 'ประเภทร้าน', 'สภาพสต็อก', 'ความคึกคัก', 'ทำเล', 'หมายเหตุ', 'ละติจูด', 'ลองจิจูด', 'มีรูป']];
    for (const v of S.visits) {
      const s = byId.get(v.shopId) || {};
      rows.push([v.date, new Date(v.ts).toLocaleTimeString('th-TH'), repName(v.repId) || v.rep, v.shopId, s.name, s.district, s.sub, lab(v.status), v.nextDate || '', v.lostReason || '', v.contact, v.phone, v.type, v.stock,
        (TRAFFIC.find((t) => t.v === v.traffic) || {}).label || '', (LOCATION.find((t) => t.v === v.location) || {}).label || '', v.note, v.lat ?? '', v.lng ?? '', v.hasPhoto ? 'มี' : '']);
    }
    return download(`Minana-Visits-${d}.csv`, csv(rows), 'text/csv');
  }
  if (kind === 'sales') {
    const rows = [['วันที่ขาย', 'เซล', 'รหัสร้าน', 'ชื่อร้าน', 'เขต/อำเภอ', 'ยอดขาย (บาท)', 'รายการสินค้า / หมายเหตุ']];
    for (const x of S.sales) { const s = byId.get(x.shopId) || {}; rows.push([x.date, repName(x.repId) || x.rep, x.shopId, s.name, s.district, x.amount, x.note]); }
    return download(`Minana-Shop-Sales-${d}.csv`, csv(rows), 'text/csv');
  }
  if (kind === 'pipeline') {
    const rows = [['รหัสร้าน', 'ชื่อร้าน', 'จังหวัด', 'เขต/อำเภอ', 'โซน', 'สถานะ', 'วันนัด/วันตาม', 'เหตุผลไม่สนใจ', 'เจ้าของ', 'สิทธิ์ถึง', 'ปิดการขายโดย', 'เข้าเยี่ยม (ครั้ง)', 'ยอดขายสะสม']];
    for (const s of shops.filter((x) => x.sc.status !== 'new')) {
      const z = zoneOf(s.district);
      rows.push([s.id, s.name, s.province, s.district, z ? z.name : '', lab(s.sc.status), s.sc.next || '', s.lostReason || '', ownerOf(s) ? repName(ownerOf(s)) : '', s.ownerUntil || '', s.closedBy ? repName(s.closedBy) : '', s.act.visits, s.act.salesTotal || '']);
    }
    return download(`Minana-Pipeline-${d}.csv`, csv(rows), 'text/csv');
  }
  if (kind === 'scores') {
    const { list } = layer1();
    const rows = [['รหัสร้าน', 'ชื่อร้าน', 'จังหวัด', 'เขต/อำเภอ', 'แขวง/ตำบล', 'เกรด', 'คะแนนรวม', ...FACTORS.map((f) => f.label), 'สถานะ', 'รีวิว Google', 'ยอดขายสะสม', 'โซน', 'ละติจูด', 'ลองจิจูด', 'โทรศัพท์']];
    for (const s of list.slice().sort((a, b) => b.sc.total - a.sc.total)) {
      const z = zoneOf(s.district);
      rows.push([s.id, s.name, s.province, s.district, s.sub, s.sc.grade, s.sc.total, ...FACTORS.map((f) => s.sc.parts[f.key]), lab(s.sc.status), s.reviews ?? '', s.act.salesTotal || '', z ? z.name : '', s.lat ?? '', s.lng ?? '', s.phone]);
    }
    return download(`Minana-Shop-Scores-${d}.csv`, csv(rows), 'text/csv');
  }
  if (kind === 'backup') {
    const data = { app: 'minana-sales-field', version: 2, exportedAt: new Date().toISOString(), visits: S.visits, sales: S.sales, custom: S.custom, edits: S.edits, removed: S.removed, restored: S.restored, settings: S.settings };
    return download(`Minana-Backup-${d}.json`, JSON.stringify(data), 'application/json');
  }
}

function download(name, text, type) {
  const framed = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();
  if (!framed) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('ดาวน์โหลด ' + name);
    return;
  }
  openSheet(`<h2>${esc(name)}</h2><p class="sub">หน้าตัวอย่างนี้ดาวน์โหลดไฟล์ไม่ได้ กดคัดลอกแล้ววางลงไฟล์ใหม่ หรือเปิดแอปจากลิงก์จริงเพื่อดาวน์โหลด</p>
    <textarea class="code" readonly id="cp">${esc(text.replace(/^﻿/, ''))}</textarea><div class="btns"><button class="btn pri" id="cpB">คัดลอก</button></div>`);
  $('#cpB').onclick = async () => {
    try { await navigator.clipboard.writeText($('#cp').value); toast('คัดลอกแล้ว'); } catch (e) { $('#cp').select(); toast('เลือกข้อความแล้ว กดคัดลอกเอง'); }
  };
}

async function importBackup(e) {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'minana-sales-field') throw new Error('bad');
    const merge = (cur, add) => { const ids = new Set(cur.map((x) => x.id)); return cur.concat((add || []).filter((x) => !ids.has(x.id))); };
    S.visits = merge(S.visits, d.visits);
    S.sales = merge(S.sales, d.sales);
    S.custom = merge(S.custom, d.custom);
    S.edits = { ...(d.edits || {}), ...S.edits };
    S.removed = [...new Set(S.removed.concat(d.removed || []))];
    S.restored = [...new Set(S.restored.concat(d.restored || []))];
    migrateVisits();
    await Promise.all([save.visits(), save.sales(), save.custom(), save.edits(), save.removed()]);
    rebuild();
    renderHistory();
    toast(`นำเข้าแล้ว: เช็กอิน ${fmt(d.visits?.length || 0)} · ยอดขาย ${fmt(d.sales?.length || 0)} รายการ`);
  } catch (err) {
    toast('ไฟล์นี้ไม่ใช่ข้อมูลสำรองของแอป');
  }
}

/* ---------- sheets ---------- */
function openSheet(html) {
  const wasHidden = $('#sheet').hidden;
  $('#sheetBody').innerHTML = html;
  $('#sheet').hidden = false;
  if (wasHidden) $('.sheet-card').scrollTop = 0;
  document.body.style.overflow = 'hidden';
}
function closeSheet() {
  $('#sheet').hidden = true;
  document.body.style.overflow = '';
}

function openShop(id) {
  const s = byId.get(id);
  if (!s) return;
  const v = S.visits.filter((x) => x.shopId === id).sort((a, b) => b.ts.localeCompare(a.ts));
  const sa = S.sales.filter((x) => x.shopId === id).sort((a, b) => b.date.localeCompare(a.date));
  const z = zoneOf(s.district);
  const own = ownerOf(s);
  const resp = responsible(s);
  const info = [
    ['ที่อยู่', [s.address, s.sub, s.district, s.province !== 'กรุงเทพมหานคร' ? s.province : ''].filter(Boolean).join(' ')],
    ['โทรศัพท์', s.phone], ['ผู้ติดต่อ', s.contact], ['ประเภทร้าน', s.type], ['สถานะร้าน', s.status],
    ['ใบอนุญาต', [s.license, s.licenseNo].filter(Boolean).join(' · ')], ['เวลาทำการ', s.hours],
    ['Google Maps', s.reviews != null ? `${s.rating ?? '–'} ดาว · ${s.reviews} รีวิว` : ''],
    ['โซน', z ? `${z.name} (${(zoneRep(z) || {}).name || 'ว่าง'})` : 'ไม่อยู่ในโซน'],
    ['พิกัด', s.lat != null ? `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}${s.gpsFrom ? ' (จาก GPS เซล)' : ''}` : 'ยังไม่มี'],
    ['แหล่งข้อมูล', { maps: 'Google Maps', fda: 'รายชื่อ อย.', field: 'เซลเพิ่มจากหน้าร้าน', osm: 'OpenStreetMap', pt: 'รายชื่อร้านยาปทุมธานี (ทะเบียน อย. ปี 2567)' }[s.src] || s.src],
    ['การยืนยัน', s.gpsFrom ? 'เซลเช็กอินพร้อม GPS' : s.verifiedBy === 'osm' ? 'พบบน OpenStreetMap' : s.verified ? `พบบน Google Maps${s.fdaName ? ` · ตรงกับรายชื่อ อย. "${s.fdaName}"` : ''}` : s.likelyClosed ? 'น่าจะปิดแล้ว (ไม่พบบน Google Maps)' : 'ยังไม่ยืนยัน'],
  ].filter(([, val]) => val);
  const stState = { status: s.sc.status === 'new' ? null : s.sc.status };

  openSheet(`
    <h2>${esc(s.name)}</h2>
    <p class="sub">${esc(short(s.district))} ${esc(s.sub)}</p>
    ${otherOwner(s) ? `<p class="lockbar">🔒 ร้านของ <b>${esc(repName(otherOwner(s)))}</b> ${esc(ownTxt(s))}<br><small>เช็กอินและนับสต๊อกได้ แต่เปลี่ยนสถานะและลงขายไม่ได้ ถ้าจำเป็นให้แจ้งเจ้าของร้านหรือแอดมิน</small></p>` : ''}
    <div class="btns" style="margin-top:0">
      <button class="btn pri" id="sCheck">เช็กอินร้านนี้</button>
      <a class="btn" href="${esc(dirUrl(s))}" target="_blank" rel="noopener">นำทาง</a>
      ${s.phone ? `<a class="btn" href="tel:${esc(s.phone.replace(/[^\d+]/g, ''))}">โทร ${esc(s.phone)}</a>` : ''}
      ${s.web ? `<a class="btn" href="${esc(s.web)}" target="_blank" rel="noopener">เว็บไซต์ / LINE</a>` : ''}
    </div>
    ${photoCard(s)}

    <div class="card">
      <div class="rowx"><h2>สถานะการขาย</h2>${statusTag(s)}</div>
      <dl class="kv" style="margin:8px 0">
        <dt>เจ้าของ</dt><dd>${own ? `${esc(repName(own))} · สิทธิ์ถึง ${esc(fmtD(s.ownerUntil))}` : 'ยังไม่มี ใครเช็กอินก่อนได้สิทธิ์'}</dd>
        ${resp && resp !== own ? `<dt>ผู้ดูแลตามโซน</dt><dd>${esc(repName(resp))}</dd>` : ''}
        ${s.sc.next ? `<dt>${s.sc.status === 'appt' ? 'วันนัด' : s.sc.status === 'lost' ? 'ลองใหม่ได้' : 'ตามต่อ'}</dt><dd>${esc(fmtD(s.sc.next))}</dd>` : ''}
        ${s.lostReason && s.sc.status === 'lost' ? `<dt>เหตุผล</dt><dd>${esc(s.lostReason)}</dd>` : ''}
        ${s.closedBy ? `<dt>ปิดการขายโดย</dt><dd>${esc(repName(s.closedBy))}</dd>` : ''}
      </dl>
      ${otherOwner(s) ? '' : `<details><summary class="sum">เปลี่ยนสถานะโดยไม่เช็กอิน</summary>
        ${statusPicker('ss', stState.status, s.sc.next, s.lostReason)}
        <div class="btns"><button class="btn dark" id="ssSave">บันทึกสถานะ</button></div>
      </details>`}
    </div>

    <div class="card"><div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">
      <span class="g g${s.sc.grade}" style="width:44px;height:44px;font-size:22px">${s.sc.grade}</span>
      <div><b style="font-size:18px">${s.sc.total} / ${s.sc.max} คะแนน</b><div class="hint">${s.sc.grade === 'A' ? 'ลูกค้า' : s.sc.grade === 'B' ? 'ร้านเป้าหมาย ควรเข้าเร็ว ๆ นี้' : 'เก็บไว้รอบหลัง'}${s.sc.due ? ' · ถึงรอบแล้ว' : ''}</div></div></div>
      <div class="bars">${FACTORS.map((f) => { const w = S.settings.weights[f.key] ?? 1; return `<div class="bar"><span>${esc(f.label)}</span><span class="t"><i style="width:${s.sc.parts[f.key] / 3 * 100}%"></i></span><b class="num">${s.sc.parts[f.key] * w}</b><small>${esc(s.sc.notes[f.key])}${w !== 1 ? ` · น้ำหนัก ×${w}` : ''}</small></div>`; }).join('')}</div>
    </div>

    ${isConn() ? invCard(s) : `
    <div class="card"><h2>ยอดขาย</h2><p class="sub">สะสม ${baht(s.act.salesTotal)} บาท · ${fmt(sa.length)} รายการ</p>
      <form id="saleF" class="grid2" novalidate>
        <label class="f"><span>วันที่ขาย</span><input type="date" id="sDate" value="${today()}"></label>
        <label class="f"><span>ยอดขาย (บาท)</span><input type="number" id="sAmt" min="0" step="0.01" inputmode="decimal" placeholder="0.00"></label>
        <label class="f"><span>เซล</span><select id="sRep">${reps().map((r) => `<option value="${esc(r.id)}" ${r.id === curRep().id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
        <label class="f"><span>สินค้า / หมายเหตุ</span><input id="sNote" placeholder="สินค้า จำนวน หรือเลขบิล"></label>
        <button class="btn pri" type="submit">บันทึกยอดขาย</button>
      </form>
      <ul class="list" style="margin-top:10px">${sa.map((x) => `<li class="item" style="cursor:default"><div class="main"><div class="nm num">${baht(x.amount)} บาท</div><div class="meta"><span>${esc(fmtD(x.date))}</span><span>${esc(repName(x.repId) || x.rep || '')}</span>${x.note ? `<span>${esc(x.note)}</span>` : ''}</div></div><button class="btn sm warn" data-delsale="${esc(x.id)}">ลบ</button></li>`).join('') || '<li class="empty">ยังไม่มีรายการขาย</li>'}</ul>
    </div>
    `}

    <div class="card"><h2>ข้อมูลร้าน</h2><dl class="kv" style="margin-top:8px">${info.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join('')}</dl>
      <details style="margin-top:12px"><summary class="sum">แก้ไขข้อมูลที่ใช้คิดคะแนน</summary>
        <div class="grid2" style="margin-top:8px">
          <label class="f"><span>ประเภทร้าน</span><select id="eType">${TYPES.map((t) => `<option ${t === s.type ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
          <label class="f"><span>ทำเล</span><select id="eLoc"><option value="">ยังไม่ระบุ</option>${LOCATION.map((l) => `<option value="${l.v}" ${s.location === l.v ? 'selected' : ''}>${esc(l.label)}</option>`).join('')}</select></label>
          <label class="f"><span>ความคึกคัก</span><select id="eTraffic"><option value="">ใช้รีวิว Google</option>${TRAFFIC.map((l) => `<option value="${l.v}" ${s.traffic === l.v ? 'selected' : ''}>${esc(l.label)}</option>`).join('')}</select></label>
          <label class="f"><span>เบอร์โทร</span><input id="ePhone" value="${esc(s.phone || '')}"></label>
        </div>
        <div class="btns"><button class="btn dark" id="eSave">บันทึกการแก้ไข</button>
        <button class="btn warn" id="eRemove">${s.isRemoved ? 'นำร้านกลับเข้ารายชื่อ' : 'นำร้านออกจากรายชื่อ'}</button></div>
      </details>
    </div>

    <div class="card"><h2>ประวัติการเข้าเยี่ยม</h2>
      <ul class="list">${v.map((x) => `<li class="item" style="cursor:default"><div class="main"><div class="nm">${esc(fmtDT(x.ts))} · ${esc(repName(x.repId) || x.rep)}</div>
        <div class="meta">${x.status ? `<span class="tag st-${STATUS[x.status].group}">${esc(STATUS[x.status].label)}</span>` : ''}${x.stock ? `<span class="tag ${/หมด/.test(x.stock) ? 'red' : ''}">${esc(x.stock)}</span>` : ''}${x.lostReason ? `<span>${esc(x.lostReason)}</span>` : ''}${x.contact ? `<span>${esc(x.contact)}</span>` : ''}${x.note ? `<span>${esc(x.note)}</span>` : ''}</div>
        ${x.hasPhoto ? `<img class="photo-prev" data-photo="${esc(x.id)}" alt="รูปหน้าร้าน">` : ''}</div></li>`).join('') || '<li class="empty">ยังไม่เคยเข้าเยี่ยม</li>'}</ul>
    </div>`);

  const srvPh = new Map((S.srv?.photos || []).map((p) => [p.visit_id, p.url]));
  $$('[data-photo]').forEach(async (img) => { const src = (await store.getPhoto(img.dataset.photo)) || srvPh.get(img.dataset.photo); if (src) { img.referrerPolicy = 'no-referrer'; img.src = src; } else img.closest('figure') ? img.closest('figure').remove() : img.remove(); });
  $('#sCheck').onclick = () => { closeSheet(); goCheckin(id); };
  bindStatusPicker('ss', stState);
  if ($('#ssSave')) $('#ssSave').onclick = async () => {
    const r = readStatus('ss', stState);
    if (r.error) { toast(r.error); return; }
    const e = (S.edits[id] ||= {});
    e.pstatus = r.status; e.statusAt = new Date().toISOString(); e.nextDate = r.next; e.lostReason = r.lostReason;
    applyOwnership(e, s, curRep().id, r.status);
    await save.edits(); touchShop(id); rebuild(); route(); openShop(id);
    toast('บันทึกสถานะแล้ว');
  };
  bindInvCard(s);
  if ($('#saleF')) $('#saleF').onsubmit = async (ev) => {
    ev.preventDefault();
    const amount = Number($('#sAmt').value);
    const date = $('#sDate').value;
    if (!date || !(amount > 0)) { toast('กรุณาระบุวันที่และยอดขายมากกว่า 0 บาท'); return; }
    const repId = $('#sRep').value;
    S.sales.push({ id: uid('s'), shopId: id, date, amount, note: $('#sNote').value.trim(), repId, rep: repName(repId), ts: new Date().toISOString() });
    const e = (S.edits[id] ||= {});
    const count = S.sales.filter((x) => x.shopId === id).length;
    e.pstatus = count >= 2 ? 'regular' : 'won';
    e.statusAt = new Date().toISOString();
    e.nextDate = addDays(S.settings.revisitDays);
    applyOwnership(e, s, repId, e.pstatus);
    await Promise.all([save.sales(), save.edits()]);
    rebuild(); route(); openShop(id);
    toast('บันทึกยอดขายแล้ว');
  };
  $$('[data-delsale]').forEach((b) => b.onclick = async () => {
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'ยืนยันลบ'; return; }
    S.sales = S.sales.filter((x) => x.id !== b.dataset.delsale);
    await save.sales(); rebuild(); route(); openShop(id);
  });
  $('#eSave').onclick = async () => {
    const e = (S.edits[id] ||= {});
    e.type = $('#eType').value;
    const loc = $('#eLoc').value; if (loc === '') delete e.location; else e.location = Number(loc);
    const tr = $('#eTraffic').value; if (tr === '') delete e.traffic; else e.traffic = Number(tr);
    e.phone = $('#ePhone').value.trim();
    await save.edits(); touchShop(id); rebuild(); route(); openShop(id);
    toast('บันทึกแล้ว คะแนนอัปเดตแล้ว');
  };
  $('#eRemove').onclick = async () => {
    const b = $('#eRemove');
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = s.isRemoved ? 'ยืนยันนำกลับ' : 'ยืนยันนำออก'; return; }
    if (s.isRemoved) { S.removed = S.removed.filter((x) => x !== id); if (s.removed) S.restored.push(id); }
    else { S.removed.push(id); S.restored = S.restored.filter((x) => x !== id); }
    await save.removed(); rebuild(); route(); closeSheet();
    toast(s.isRemoved ? 'นำร้านกลับเข้ารายชื่อแล้ว' : 'นำร้านออกแล้ว');
  };
}

/* ---------- team sheet ---------- */
function openTeam() {
  const st = clone(S.settings);
  const live = shops.filter(isLive);
  const zoneCount = (z) => live.filter((s) => z.districts.includes(s.district)).length;
  const draw = () => {
    openSheet(`
    <h2>ทีมเซล</h2><p class="sub">กรอกชื่อ เพิ่มเซล และเลือกโหมดการทำงาน</p>
    <div class="card"><h2>โหมดการทำงาน</h2>
      <div class="seg" id="tMode">
        <button type="button" data-m="free" aria-pressed="${st.mode === 'free'}">เดือนแรก · วิ่งอิสระ</button>
        <button type="button" data-m="zone" aria-pressed="${st.mode === 'zone'}">แบ่งโซน</button>
      </div>
      <p class="hint">${st.mode === 'free'
        ? `ทุกคนวิ่งได้ทั้งพื้นที่เดือนแรก ใครเช็กอินก่อนได้สิทธิ์ร้าน ${st.claimDays} วัน ปิดการขายได้เป็นลูกค้าของคนนั้นถาวร`
        : 'แต่ละคนทำงานในโซนที่ได้รับ แผนวันนี้เลือกร้านจากโซนของตัวเอง'}</p>
    </div>
    <div class="card"><h2>รายชื่อเซล (${st.reps.length} คน)</h2>
      ${st.reps.map((r, i) => `<div class="repcard">
        ${isConn() ? `<div class="rowx"><b style="font-size:17px">${esc(r.name)}</b></div>` : `<div class="rowx"><label class="f grow"><span>ชื่อเซลคนที่ ${i + 1}</span><input data-rn="${esc(r.id)}" value="${esc(r.name)}" placeholder="ชื่อเล่น หรือชื่อ-นามสกุล"></label>
        ${st.reps.length > 1 ? `<button type="button" class="btn sm warn" data-del="${esc(r.id)}">ลบ</button>` : ''}</div>`}
        <span class="lbl">โซนที่ดูแล (ใช้เมื่อเปลี่ยนเป็นโหมดแบ่งโซน)</span>
        <div class="seg wrap">${st.zones.map((z) => { const other = st.reps.find((x) => x.id !== r.id && x.zones.includes(z.id)); return `<button type="button" class="zbtn" data-rz="${esc(r.id)}" data-z="${esc(z.id)}" aria-pressed="${r.zones.includes(z.id)}">${esc(z.name)}${other ? ` · ${esc(other.name)}` : ''}</button>`; }).join('')}</div>
      </div>`).join('')}
      ${isConn() ? '<p class="hint">เพิ่ม / แก้ชื่อเซล ที่แท็บ <b>Staff</b> ใน Google Sheet (ใส่ชื่อ PIN 4 หลัก และ role = sale) แล้วกดซิงก์</p>' : '<button type="button" class="btn block" id="addRep">+ เพิ่มเซล</button>'}
    </div>
    <div class="card"><h2>สรุปโซน</h2>
      <table><thead><tr><th>โซน</th><th class="r">ร้าน</th><th>ผู้ดูแล</th></tr></thead><tbody>
      ${st.zones.map((z) => { const r = st.reps.find((x) => x.zones.includes(z.id)); return `<tr><td>${esc(z.name)}</td><td class="r num">${fmt(zoneCount(z))}</td><td>${r ? esc(r.name) : '<span class="tag">ว่าง</span>'}</td></tr>`; }).join('')}
      </tbody></table>
    </div>
    <div class="sticky-act"><button class="btn pri block big" id="tSave">บันทึกทีม</button></div>`);
    const sync = () => $$('[data-rn]').forEach((el) => { const r = st.reps.find((x) => x.id === el.dataset.rn); if (r) r.name = el.value.trim() || r.name; });
    $$('#tMode button').forEach((b) => b.onclick = () => { sync(); st.mode = b.dataset.m; draw(); });
    $$('[data-rz]').forEach((b) => b.onclick = () => {
      sync();
      const r = st.reps.find((x) => x.id === b.dataset.rz);
      const z = b.dataset.z;
      if (r.zones.includes(z)) r.zones = r.zones.filter((x) => x !== z);
      else { st.reps.forEach((x) => { x.zones = x.zones.filter((y) => y !== z); }); r.zones.push(z); }
      draw();
    });
    if ($('#addRep')) $('#addRep').onclick = () => { sync(); st.reps.push({ id: uid('r'), name: `เซล ${st.reps.length + 1}`, zones: [] }); draw(); const inputs = $$('[data-rn]'); inputs[inputs.length - 1].focus(); inputs[inputs.length - 1].select(); };
    $$('[data-del]').forEach((b) => b.onclick = () => {
      if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'ยืนยันลบ'; return; }
      sync(); st.reps = st.reps.filter((x) => x.id !== b.dataset.del); draw();
    });
    $('#tSave').onclick = async () => {
      sync();
      const modeChanged = st.mode !== S.settings.mode;
      S.settings = st;
      if (!repById(S.rep)) S.rep = st.reps[0].id;
      await Promise.all([save.settings(), save.ui()]);
      queueConfig();
      rebuild(); route(); closeSheet();
      toast(modeChanged ? (st.mode === 'zone' ? 'เปลี่ยนเป็นโหมดแบ่งโซนแล้ว' : 'เปลี่ยนเป็นโหมดวิ่งอิสระแล้ว') : 'บันทึกทีมแล้ว');
    };
  };
  draw();
}

/* ---------- settings sheet ---------- */
function openSettings() {
  const st = clone(S.settings);
  const counts = {};
  for (const s of shops) if (isLive(s)) counts[s.district] = (counts[s.district] || 0) + 1;
  const draw = () => {
    openSheet(`
    <h2>ตั้งค่า</h2><p class="sub">โซน พื้นที่เดือนแรก จุดเริ่มต้น และเกณฑ์การคัดร้าน</p>
    <div class="card"><h2>พื้นที่เดือนแรก (โหมดวิ่งอิสระ)</h2><p class="sub">แผนวันนี้จะเลือกร้านจากโซนเหล่านี้ ถ้าไม่เลือกเลย = ทุกพื้นที่</p>
      <div class="seg wrap">${st.zones.map((z) => `<button type="button" data-fz="${esc(z.id)}" aria-pressed="${(st.focusZones || []).includes(z.id)}">${esc(z.name)}</button>`).join('')}</div>
    </div>
    <div class="card"><h2>จุดเริ่มต้นเส้นทาง (บริษัท)</h2>
      <p class="sub">${st.hq ? `${esc(st.hq.name || 'บริษัท')} · ${st.hq.lat.toFixed(5)}, ${st.hq.lng.toFixed(5)}` : 'ยังไม่ได้ตั้ง'}</p>
      <div class="btns"><button type="button" class="btn" id="hqGps">ตั้งจากตำแหน่งที่ยืนอยู่ตอนนี้</button></div>
      <p class="hint">ค่าเริ่มต้นคือกลางอำเภอลาดหลุมแก้ว ถ้ายืนอยู่ที่บริษัท กดปุ่มนี้ครั้งเดียว เส้นทางจะเริ่มจากบริษัทจริง</p>
    </div>
    <div class="card"><h2>โซน</h2><p class="sub">แตะชื่อโซนเพื่อแก้ไขเขต / อำเภอ</p>
      ${st.zones.map((z, i) => `<details class="zone" ${draw.open === z.id ? 'open' : ''} data-zi="${esc(z.id)}"><summary><i style="background:${ZONE_COLORS[i % ZONE_COLORS.length]}"></i><b>${esc(z.name)}</b><span class="tag">${z.districts.length} เขต · ${fmt(z.districts.reduce((a, d) => a + (counts[d] || 0), 0))} ร้าน</span></summary>
        <label class="f"><span>ชื่อโซน</span><input data-zn="${esc(z.id)}" value="${esc(z.name)}"></label>
        ${S.geo.filter((g) => ['กรุงเทพมหานคร', 'ปทุมธานี'].includes(g.name) || g.districts.some((d) => z.districts.includes(d.name))).map((g) => `<span class="lbl" style="margin-top:8px">${esc(g.name)}</span><div class="zone-grid">${g.districts.map((d) => { const owner = st.zones.find((x) => x.districts.includes(d.name)); return `<label class="chk"><input type="checkbox" data-zd="${esc(z.id)}" value="${esc(d.name)}" ${owner && owner.id === z.id ? 'checked' : ''}> ${esc(short(d.name))} <small class="num mute">${counts[d.name] || 0}${owner && owner.id !== z.id ? ' · ' + esc(owner.name) : ''}</small></label>`; }).join('')}</div>`).join('')}
        ${st.zones.length > 1 ? `<button type="button" class="btn sm warn" data-zdel="${esc(z.id)}" style="margin-top:8px">ลบโซนนี้</button>` : ''}
      </details>`).join('')}
      <button type="button" class="btn" id="addZone" style="margin-top:8px">+ เพิ่มโซน</button>
    </div>
    <div class="card"><h2>กติกาสิทธิ์ร้าน</h2><div class="grid2">
      <label class="f"><span>สิทธิ์จองร้านหลังเช็กอิน (วัน)</span><input type="number" min="1" max="90" id="stC" value="${st.claimDays}"></label>
      <label class="f"><span>ลูกค้าที่ปิดนอกโซนตัวเอง</span><select id="stO"><option value="keep" ${st.outOfZone === 'keep' ? 'selected' : ''}>เก็บไว้กับคนที่ปิดการขาย</option><option value="handover" ${st.outOfZone === 'handover' ? 'selected' : ''}>ส่งต่อให้เจ้าของโซน</option></select></label>
    </div></div>
    <div class="card"><h2>น้ำหนักคะแนน (ชั้นที่ 2)</h2><p class="sub">แต่ละข้อ 0–3 คะแนน คูณน้ำหนัก ใส่ 0 ถ้าไม่ใช้ข้อนั้น</p>
      <div class="grid2">${FACTORS.map((f) => `<label class="f"><span>${esc(f.label)}</span><input type="number" min="0" max="5" step="0.5" data-w="${f.key}" value="${st.weights[f.key]}"></label>`).join('')}</div>
    </div>
    <div class="card"><h2>เกณฑ์และแผนงาน</h2><div class="grid2">
      <label class="f"><span>คะแนนขั้นต่ำเกรด B</span><input type="number" min="0" step="0.5" id="stB" value="${st.gradeB}"></label>
      <label class="f"><span>ร้านต่อแผนต่อวัน</span><input type="number" min="1" max="40" id="stP" value="${st.planSize}"></label>
      <label class="f"><span>ลูกค้า: เช็กสต็อกทุก (วัน)</span><input type="number" min="1" max="90" id="stR" value="${st.revisitDays}"></label>
      <label class="f"><span>รัศมีแผนวันวิ่งอิสระ (กม.)</span><input type="number" min="2" max="40" id="stK" value="${st.freeRadiusKm}"></label>
    </div></div>
    <div class="sticky-act"><div class="btns" style="margin:0"><button class="btn pri grow big" id="stSave">บันทึกการตั้งค่า</button><button class="btn" id="stReset">ค่าเริ่มต้น</button></div></div>`);
    const sync = () => {
      $$('[data-zn]').forEach((el) => { const z = st.zones.find((x) => x.id === el.dataset.zn); if (z) z.name = el.value.trim() || z.name; });
      $$('[data-w]').forEach((el) => st.weights[el.dataset.w] = Math.max(0, Number(el.value) || 0));
      st.gradeB = Math.max(0, Number($('#stB').value) || 0);
      st.planSize = Math.min(40, Math.max(1, Math.round(Number($('#stP').value) || 12)));
      st.revisitDays = Math.min(90, Math.max(1, Math.round(Number($('#stR').value) || 14)));
      st.claimDays = Math.min(90, Math.max(1, Math.round(Number($('#stC').value) || 14)));
      st.freeRadiusKm = Math.min(40, Math.max(2, Number($('#stK').value) || 8));
      st.outOfZone = $('#stO').value;
    };
    $$('details.zone').forEach((d) => d.ontoggle = () => { if (d.open) draw.open = d.dataset.zi; });
    $$('[data-fz]').forEach((b) => b.onclick = () => { sync(); const id = b.dataset.fz; st.focusZones = (st.focusZones || []).includes(id) ? st.focusZones.filter((x) => x !== id) : [...(st.focusZones || []), id]; draw(); });
    $$('[data-zd]').forEach((el) => el.onchange = () => {
      sync();
      const d = el.value;
      st.zones.forEach((z) => { z.districts = z.districts.filter((x) => x !== d); });
      if (el.checked) st.zones.find((z) => z.id === el.dataset.zd).districts.push(d);
      draw.open = el.dataset.zd;
      draw();
    });
    $$('[data-zdel]').forEach((b) => b.onclick = () => {
      if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'ยืนยันลบโซน'; return; }
      sync(); const id = b.dataset.zdel; st.zones = st.zones.filter((z) => z.id !== id); st.reps.forEach((r) => { r.zones = r.zones.filter((x) => x !== id); }); st.focusZones = (st.focusZones || []).filter((x) => x !== id); draw();
    });
    $('#addZone').onclick = () => { sync(); const id = uid('z'); st.zones.push({ id, name: 'โซนใหม่', districts: [] }); draw.open = id; draw(); };
    $('#hqGps').onclick = () => locate((p) => { sync(); st.hq = { lat: p.lat, lng: p.lng, name: 'บริษัท', province: provinceAt(p) }; draw(); toast('ตั้งจุดเริ่มต้นแล้ว กดบันทึกเพื่อใช้งาน'); });
    $('#stSave').onclick = async () => {
      sync();
      S.settings = st;
      S.plans = {};
      await Promise.all([save.settings(), save.plans()]);
      queueConfig();
      rebuild(); route(); closeSheet();
      toast('บันทึกการตั้งค่าแล้ว แผนวันนี้จัดใหม่');
    };
    $('#stReset').onclick = () => { const keep = { reps: st.reps, mode: st.mode, hq: st.hq }; const r = clone(DEFAULT_SETTINGS); Object.keys(st).forEach((k) => delete st[k]); Object.assign(st, r, keep); draw(); };
  };
  draw.open = '';
  draw();
}

function provinceAt(p) {
  for (const g of S.geo) {
    const [lon0, lat0, sc] = g.projection;
    const x = 300 + (p.lng - lon0) * sc, y = 180 - (p.lat - lat0) * sc;
    if (x > 0 && x < 600 && y > 0 && y < 360) return g.name;
  }
  return '';
}

/* ---------- shared system: MINANA Stock + Google Sheet ---------- */
// Settings the whole team shares (admin edits, everyone receives on sync).
const SHARED = ['mode', 'claimDays', 'outOfZone', 'focusZones', 'zones', 'revisitDays', 'planSize', 'freeRadiusKm', 'weights', 'gradeB', 'hq'];
const isConn = () => !!S.conn;
// shop is held by another rep (shared system, non-admin): may check in, may not change status or sell
const otherOwner = (s) => { const o = s && ownerOf(s); return o && lockedRep() && o !== S.conn.staff ? o : null; };
const ownTxt = (s) => (s.ownerUntil === '9999-12-31' ? 'ลูกค้าถาวร' : 'ถึง ' + fmtD(s.ownerUntil));
const isAdminConn = () => !!S.conn && S.conn.role === 'admin';
const lockedRep = () => !!S.conn && S.conn.role !== 'admin';
const saveOutbox = () => store.set('outbox', S.outbox);
const pendingCount = () => S.outbox.visits.length + Object.keys(S.outbox.shops).length + S.outbox.orders.length + S.outbox.counts.length + S.outbox.photos.length + (S.outbox.config ? 1 : 0);
const prodOf = (b) => (S.srv?.products || []).find((p) => p.barcode === b) || { barcode: b, name: b, color: '', category: '', price: 0 };
const isDiaper = (p) => /ผ้าอ้อม/.test(p.category + ' ' + p.name);
const unitOf = (p) => (isDiaper(p) ? 'แพ็ค' : 'ชิ้น');
const prodLabel = (p) => (p.name + ' ' + (p.color || '')).trim();

// newest photo per shop, from the shared Drive folder
function latestPhotos() {
  const m = new Map();
  for (const p of (S.srv?.photos || []).slice().sort((a, b) => (a.ts < b.ts ? 1 : -1))) if (!m.has(p.shop_id)) m.set(p.shop_id, p.url);
  return m;
}
function photoCard(s) {
  const list = isConn() ? (S.srv?.photos || []).filter((p) => p.shop_id === s.id).sort((a, b) => (a.ts < b.ts ? 1 : -1)) : [];
  const pend = isConn() ? S.outbox.photos.filter((j) => j.shopId === s.id) : [];
  return `<div class="card"><h2>รูปหน้าร้าน</h2>
    ${list.length || pend.length ? `<div class="gallery">
      ${pend.map((j) => `<figure><img data-photo="${esc(j.id)}" alt="รูปหน้าร้าน รอส่ง"><figcaption>รอส่งขึ้นระบบ</figcaption></figure>`).join('')}
      ${list.slice(0, 6).map((p) => `<figure><a href="${esc(p.url.startsWith('data:') ? '#' : p.url.replace('/thumbnail?id=', '/file/d/').replace(/&sz=.*$/, '/view'))}" target="_blank" rel="noopener"><img src="${esc(p.url)}" alt="รูปหน้าร้าน" loading="lazy" referrerpolicy="no-referrer"></a><figcaption>${esc(fmtD(p.ts.slice(0, 10)))} · ${esc(p.staff)}</figcaption></figure>`).join('')}
    </div>` : `<p class="sub">${isConn() ? 'ยังไม่มีรูป ถ่ายได้ตอนเช็กอิน แล้วทั้งทีมจะเห็น' : 'ถ่ายรูปได้ตอนเช็กอิน'}</p>`}
    <div class="btns">
      <a class="btn sm" href="${esc(mapsUrl(s))}" target="_blank" rel="noopener">รูปและรีวิวบน Google Maps</a>
      ${s.lat != null ? `<a class="btn sm" href="${esc(streetViewUrl(s))}" target="_blank" rel="noopener">Street View หน้าร้าน</a>` : ''}
    </div></div>`;
}

function touchShop(id) {
  if (!isConn()) return;
  const s = byId.get(id);
  const custom = S.custom.find((x) => x.id === id) || null;
  S.outbox.shops[id] = { id, updatedAt: new Date().toISOString(), name: s?.name || custom?.name || '', district: s?.district || custom?.district || '', edit: clone(S.edits[id] || {}), custom: custom ? clone(custom) : null };
  saveOutbox();
  syncSoon();
}
function queueVisit(v) {
  if (!isConn()) return;
  const s = byId.get(v.shopId);
  S.outbox.visits.push({ ...v, shopName: s?.name || '' });
  saveOutbox();
}
function queueConfig() {
  if (!isAdminConn()) return;
  const settings = {};
  SHARED.forEach((k) => { settings[k] = S.settings[k]; });
  const repZones = {};
  reps().forEach((r) => { repZones[r.id] = r.zones; });
  S.outbox.config = { settings, repZones };
  saveOutbox();
  syncSoon();
}

let syncT = null;
function syncSoon(ms = 600) { clearTimeout(syncT); syncT = setTimeout(syncNow, ms); }
async function syncNow() {
  if (!isConn() || S.syncing) return;
  S.syncing = true; paintSync();
  let offline = false;
  try {
    for (const kind of ['orders', 'counts']) {
      for (const job of S.outbox[kind].slice()) {
        let r;
        try { r = await cloud.call(S.conn, job.payload); } catch (e) { offline = true; break; }
        S.outbox[kind] = S.outbox[kind].filter((x) => x !== job);
        if (!r.ok) { S.failed.push({ ...job, error: r.error }); toast('ส่งไม่ผ่าน: ' + r.error); }
        else if (r.warnings && r.warnings.length && isAdminConn()) toast('⚠️ ' + r.warnings[0]);   // warehouse figures are for admin only
        await saveOutbox();
      }
      if (offline) break;
    }
    if (!offline) {
      for (const job of S.outbox.photos.slice()) {
        const data = await store.getPhoto(job.id);
        let r = null;
        if (data) {
          try { r = await cloud.call(S.conn, { action: 'fieldPhoto', id: job.id, visit_id: job.id, shop_id: job.shopId, data }); } catch (e) { offline = true; break; }
        }
        S.outbox.photos = S.outbox.photos.filter((x) => x !== job);
        if (r && !r.ok) { S.failed.push({ label: 'รูป ' + (byId.get(job.shopId)?.name || job.shopId), error: r.error }); toast('ส่งรูปไม่ผ่าน: ' + r.error); }
        await saveOutbox();
      }
    }
    if (!offline) {
      const visits = S.outbox.visits.slice();
      const shopsQ = Object.values(S.outbox.shops);
      const config = S.outbox.config;
      let r = null;
      try { r = await cloud.call(S.conn, { action: 'fieldSync', visits, shops: shopsQ, config: config || undefined }); } catch (e) { offline = true; }
      if (r && !r.ok) {
        S.syncError = r.error;
        if (/PIN|ไม่ได้ตั้งเป็นเซล/.test(r.error)) { toast(r.error + ' · กรุณาเข้าระบบใหม่'); setTimeout(() => { cloud.logout(); location.replace('../'); }, 2500); }
        else toast('ซิงก์ไม่ผ่าน: ' + r.error);
      }
      if (r && r.ok) {
        S.syncError = '';
        const sent = new Set(visits.map((v) => v.id));
        S.outbox.visits = S.outbox.visits.filter((v) => !sent.has(v.id));
        shopsQ.forEach((q) => { if (S.outbox.shops[q.id] === q) delete S.outbox.shops[q.id]; });
        if (S.outbox.config === config) S.outbox.config = null;
        await saveOutbox();
        await applyServer(r);
        S.lastSync = Date.now();
      }
    }
  } finally {
    S.syncing = false;
    S.offline = offline;
    paintSync();
  }
}

async function applyServer(r) {
  S.srv = { me: r.me, staff: r.staff, products: r.products, wh: r.wh || {}, inv: r.inv || {}, photos: r.photos || [], at: r.server_time };
  const st = S.settings;
  const cfg = r.config || {};
  if (cfg.settings) SHARED.forEach((k) => { if (cfg.settings[k] !== undefined && cfg.settings[k] !== null) st[k] = cfg.settings[k]; });
  const rz = cfg.repZones || {};
  // reps = every 'sale' account, plus admin accounts only if they have field records of their own
  const active = new Set();
  r.visits.forEach((v) => active.add(v.repId));
  r.shops.forEach((x) => { if (x.edit?.owner) active.add(x.edit.owner); });
  Object.values(r.inv || {}).forEach((i) => i.orders.forEach((o) => active.add(o.staff)));
  const people = r.staff.filter((x) => x.role === 'sale' || (x.role === 'admin' && active.has(x.name))).sort((a, b) => (a.role === 'admin') - (b.role === 'admin'));
  st.reps = people.map((x) => ({ id: x.name, name: x.name, zones: rz[x.name] || [] }));
  if (!st.reps.length) st.reps = [{ id: S.conn.staff, name: S.conn.staff, zones: [] }];
  if (lockedRep() || !repById(S.rep)) S.rep = S.conn.staff;
  // visits: the sheet is the truth, plus anything still waiting to be sent
  const ids = new Set(r.visits.map((v) => v.id));
  S.visits = r.visits.concat(S.outbox.visits.filter((v) => !ids.has(v.id)));
  // shop status / owner / new shops
  for (const rec of r.shops) {
    if (S.outbox.shops[rec.id]) continue;
    S.edits[rec.id] = rec.edit || {};
    if (rec.custom) {
      const i = S.custom.findIndex((x) => x.id === rec.id);
      if (i >= 0) S.custom[i] = rec.custom; else S.custom.push(rec.custom);
    }
  }
  S.sales = salesFromServer();
  await Promise.all([save.visits(), save.edits(), save.custom(), save.settings(), save.ui(), store.set('srv', S.srv)]);
  rebuild();
  softRoute();
}

// Sales = orders recorded in the Ledger (+ ones still waiting to be sent).
function salesFromServer() {
  const out = [];
  for (const [shopId, inv] of Object.entries(S.srv?.inv || {})) {
    for (const o of inv.orders) {
      if (o.kind !== 'order') continue;
      out.push({ id: o.bill_id, shopId, date: o.date, ts: o.ts, amount: o.amount, repId: o.staff, rep: o.staff, items: o.items, note: o.items.map((i) => prodLabel(prodOf(i.barcode)) + ' ×' + i.qty).join(', ') });
    }
  }
  for (const j of S.outbox.orders) {
    const p = j.payload;
    if (p.kind !== 'order') continue;
    out.push({ id: p.client_id, shopId: p.shop_id, date: today(), ts: j.created, amount: p.items.reduce((a, i) => a + i.qty * i.price, 0), repId: p.rep || S.conn.staff, rep: p.rep || S.conn.staff, items: p.items, note: 'รอส่งขึ้นระบบ', pending: true });
  }
  return out;
}

function softRoute() {
  if (!$('#sheet').hidden) return;               // don't disturb an open form
  if ((location.hash || '#plan') === '#checkin') return;
  route();
}

function paintSync() {
  const b = $('#btnMe');
  if (!b) return;
  if (!isConn()) { b.hidden = true; return; }
  b.hidden = false;
  const n = pendingCount();
  let dot = 'ok', txt = S.conn.staff;
  if (S.syncing) { dot = 'busy'; }
  else if (S.syncError) { dot = 'bad'; }
  else if (S.offline || n) { dot = 'wait'; }
  b.innerHTML = `<i class="dot ${dot}"></i><span>${esc(txt)}</span>${n ? `<b>${n}</b>` : ''}`;
  b.title = S.syncing ? 'กำลังซิงก์' : S.offline ? 'ออฟไลน์ ข้อมูลรอส่ง ' + n + ' รายการ' : n ? 'รอส่ง ' + n + ' รายการ' : 'ซิงก์แล้ว';
}

function openAccount() {
  const n = pendingCount();
  openSheet(`
    <h2>${esc(S.conn.staff)}</h2>
    <p class="sub">${S.conn.role === 'admin' ? 'แอดมิน' : 'เซล'} · ${S.conn.demo ? 'โหมดทดลอง (ข้อมูลอยู่ในเครื่องนี้)' : 'เชื่อมกับ Google Sheet ของ MINANA Stock'}</p>
    <div class="card">
      <h2>การซิงก์</h2>
      <dl class="kv" style="margin:8px 0">
        <dt>สถานะ</dt><dd>${S.syncing ? 'กำลังซิงก์…' : S.syncError ? 'ผิดพลาด: ' + esc(S.syncError) : S.offline ? 'ออฟไลน์ จะส่งเองเมื่อมีเน็ต' : 'ปกติ'}</dd>
        <dt>ซิงก์ล่าสุด</dt><dd>${S.lastSync ? esc(fmtDT(new Date(S.lastSync).toISOString())) : '–'}</dd>
        <dt>รอส่ง</dt><dd>${n ? `${n} รายการ (เช็กอิน ${S.outbox.visits.length} · สถานะร้าน ${Object.keys(S.outbox.shops).length} · ส่งของ ${S.outbox.orders.length} · นับสต๊อก ${S.outbox.counts.length} · รูป ${S.outbox.photos.length})` : 'ไม่มี'}</dd>
      </dl>
      ${S.failed.length ? `<p class="warn">ส่งไม่ผ่าน ${S.failed.length} รายการ: ${S.failed.map((f) => esc(f.label + ' – ' + f.error)).join(' · ')}</p><button class="btn sm" id="accClearFail">ล้างรายการที่ส่งไม่ผ่าน</button>` : ''}
      <div class="btns"><button class="btn pri" id="accSync">ซิงก์ตอนนี้</button></div>
      <p class="hint">รูปหน้าร้านส่งขึ้น Google Drive ของบริษัท ทั้งทีมเห็นในหน้าร้าน</p>
    </div>
    <div class="btns">
      ${S.conn.role === 'admin' ? '<a class="btn" href="../">ไปแอปบูธ / คลัง</a>' : ''}
      <button class="btn warn" id="accOut">ออกจากระบบ</button>
    </div>`);
  $('#accSync').onclick = async () => { await syncNow(); openAccount(); };
  if ($('#accClearFail')) $('#accClearFail').onclick = () => { S.failed = []; openAccount(); };
  $('#accOut').onclick = () => {
    const b = $('#accOut');
    if (pendingCount() && b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = `ยังมี ${pendingCount()} รายการรอส่ง ยืนยันออก`; return; }
    cloud.logout(); location.replace('../');
  };
}

/* stock at a pharmacy + send goods / samples + count */
function invCard(s) {
  const inv = S.srv?.inv?.[s.id];
  const pend = S.outbox.orders.filter((j) => j.payload.shop_id === s.id);
  const pendC = S.outbox.counts.filter((j) => j.payload.shop_id === s.id);
  const lines = inv ? Object.keys({ ...inv.delivered, ...inv.stock }).map((b) => ({ p: prodOf(b), b, delivered: inv.delivered[b] || 0, stock: inv.stock[b] || 0, sold: inv.sold[b] || 0 })) : [];
  const soldAll = lines.reduce((a, l) => a + Math.max(0, l.sold), 0);
  const days = inv && inv.firstIn && inv.lastCount ? Math.max(1, (Date.parse(inv.lastCount.replace(' ', 'T') + '+07:00') - Date.parse(inv.firstIn.replace(' ', 'T') + '+07:00')) / 864e5) : 0;
  const perWeek = days >= 3 ? soldAll / days * 7 : 0;   // too few days → a weekly rate would mislead
  const o = S.order && S.order.shopId === s.id ? S.order : (S.order = { shopId: s.id, kind: 'order', all: false });
  const prods = (S.srv?.products || []).filter((p) => o.all ? p.price > 0 || isDiaper(p) : isDiaper(p));
  const orders = inv ? inv.orders : [];
  return `
    <div class="card" id="invCard"><h2>สินค้า Minana ที่ร้าน</h2>
      ${lines.length ? `<table class="inv"><thead><tr><th>สินค้า</th><th class="r">ส่งไป</th><th class="r">ขายออก</th><th class="r">คงเหลือ</th></tr></thead><tbody>
        ${lines.map((l) => `<tr><td>${esc(prodLabel(l.p))}</td><td class="r num">${fmt(l.delivered)}</td><td class="r num">${l.sold ? fmt(l.sold) : '–'}</td><td class="r num"><b class="${l.stock <= 1 ? 'low' : ''}">${fmt(l.stock)}</b></td></tr>`).join('')}
      </tbody></table>
      <p class="hint">${inv.lastCount ? `นับล่าสุด ${esc(fmtD(inv.lastCount.slice(0, 10)))}${perWeek ? ` · ขายออกเฉลี่ย ${perWeek.toFixed(1)} ต่อสัปดาห์` : ''}` : 'ยังไม่เคยนับสต๊อกที่ร้าน "ขายออก" จะขึ้นหลังนับครั้งแรก'}</p>` : `<p class="sub">ยังไม่เคยส่งสินค้าให้ร้านนี้</p>`}
      ${pend.length || pendC.length ? `<p class="warn">รอส่งขึ้นระบบ ${pend.length + pendC.length} รายการ (ส่งเองเมื่อมีเน็ต)</p>` : ''}

      ${otherOwner(s) ? `<p class="hint">🔒 ลงขาย / ให้ตัวอย่างได้เฉพาะ ${esc(repName(otherOwner(s)))} หรือแอดมิน</p>` : `<details class="act" ${!lines.length ? 'open' : ''}><summary class="sum">ส่งสินค้า / ตัวอย่างให้ร้าน</summary>
        <div class="seg" id="oKind" style="margin:8px 0">
          <button type="button" data-k="order" aria-pressed="${o.kind === 'order'}">ขาย (ร้านสั่ง)</button>
          <button type="button" data-k="sample" aria-pressed="${o.kind === 'sample'}">ตัวอย่าง (ฟรี)</button>
        </div>
        <table class="inv order"><thead><tr><th>สินค้า</th><th class="r">จำนวน</th>${o.kind === 'order' ? '<th class="r">ราคา/หน่วย</th>' : ''}</tr></thead><tbody>
        ${prods.map((p) => `<tr><td>${esc(prodLabel(p))}<small>${unitOf(p)}</small></td>
          <td class="r"><input class="qty" type="number" min="0" step="1" inputmode="numeric" data-oq="${esc(p.barcode)}" placeholder="0"></td>
          ${o.kind === 'order' ? `<td class="r"><input class="qty pr" type="number" min="0" step="0.01" inputmode="decimal" data-op="${esc(p.barcode)}" value="${esc((S.lastPrice || {})[p.barcode] ?? p.price)}"></td>` : ''}</tr>`).join('')}
        </tbody></table>
        <button type="button" class="btn sm" id="oAll" style="margin-top:8px">${o.all ? 'แสดงเฉพาะผ้าอ้อม' : 'แสดงสินค้าอื่นด้วย'}</button>
        <div class="grid2" style="margin-top:10px">
          ${isAdminConn() ? `<label class="f"><span>วันที่ส่ง</span><input type="date" id="oDate" value="${today()}" max="${today()}"></label>
          <label class="f"><span>เซลเจ้าของออเดอร์</span><select id="oRep">${reps().map((r) => `<option value="${esc(r.id)}" ${r.id === curRep().id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>` : ''}
          <label class="f"><span>หมายเหตุ / เลขบิล</span><input id="oNote" placeholder="เช่น เลขใบส่งของ"></label>
        </div>
        <p class="hint">คลังจะเช็กของและจัดส่งให้ร้าน สินค้าจะไปอยู่ในสต๊อกของร้านนี้</p>
        <div class="btns"><button type="button" class="btn pri" id="oSave">${o.kind === 'order' ? 'บันทึกการขาย' : 'บันทึกการให้ตัวอย่าง'}</button></div>
      </details>`}

      ${lines.some((l) => l.stock > 0 || l.delivered > 0) ? `<details class="act"><summary class="sum">นับสต๊อกที่ร้าน</summary>
        <p class="hint">กรอกเฉพาะที่นับ ส่วนที่หายไปจากที่ส่ง = ร้านขายออก</p>
        <table class="inv"><tbody>${lines.map((l) => `<tr><td>${esc(prodLabel(l.p))}<small>ระบบเหลือ ${fmt(l.stock)} ${unitOf(l.p)}</small></td><td class="r"><input class="qty" type="number" min="0" step="1" inputmode="numeric" data-kc="${esc(l.b)}" placeholder="นับได้"></td></tr>`).join('')}</tbody></table>
        <div class="btns"><button type="button" class="btn dark" id="kSave">บันทึกการนับ</button></div>
      </details>` : ''}

      ${orders.length || pend.length ? `<h2 style="margin-top:14px">ประวัติการส่งของ</h2><ul class="list">
        ${pend.map((j) => `<li class="item" style="cursor:default"><div class="main"><div class="nm">${j.payload.kind === 'sample' ? 'ตัวอย่าง' : baht(j.payload.items.reduce((a, i) => a + i.qty * i.price, 0)) + ' บาท'}</div><div class="meta"><span class="tag amber">รอส่งขึ้นระบบ</span><span>${esc(j.payload.items.map((i) => prodLabel(prodOf(i.barcode)) + ' ×' + i.qty).join(', '))}</span></div></div></li>`).join('')}
        ${orders.slice(0, 20).map((x) => `<li class="item" style="cursor:default"><div class="main"><div class="nm">${x.kind === 'sample' ? 'ตัวอย่าง' : `<span class="num">${baht(x.amount)}</span> บาท`}</div><div class="meta"><span>${esc(fmtD(x.date))}</span><span>${esc(x.staff)}</span><span>${esc(x.items.map((i) => prodLabel(prodOf(i.barcode)) + ' ×' + i.qty).join(', '))}</span></div></div></li>`).join('')}
      </ul><p class="hint">ยกเลิกรายการที่ลงผิด: แจ้งแอดมินให้ลงรับคืนในแอปบูธ / คลัง</p>` : ''}
    </div>`;
}

function bindInvCard(s) {
  if (!$('#invCard')) return;
  const keepScroll = () => { const el = $('.sheet-card'); const y = el ? el.scrollTop : 0; openShop(s.id); requestAnimationFrame(() => { const e2 = $('.sheet-card'); if (e2) e2.scrollTop = y; }); };
  $$('#oKind button').forEach((b) => b.onclick = () => { S.order.kind = b.dataset.k; keepScroll(); });
  if ($('#oAll')) $('#oAll').onclick = () => { S.order.all = !S.order.all; keepScroll(); };
  if ($('#oSave')) $('#oSave').onclick = async () => {
    const kind = S.order.kind;
    const items = $$('[data-oq]').map((el) => {
      const b = el.dataset.oq;
      const pr = $(`[data-op="${CSS.escape(b)}"]`);
      return { barcode: b, qty: Math.round(Number(el.value) || 0), price: kind === 'order' ? Math.max(0, Number(pr?.value) || 0) : 0 };
    }).filter((i) => i.qty > 0);
    if (!items.length) { toast('ใส่จำนวนสินค้าอย่างน้อย 1 รายการ'); return; }
    if (kind === 'order' && items.some((i) => !(i.price > 0))) { toast('ใส่ราคาต่อหน่วยของทุกรายการที่ขาย'); return; }
    const repId = isAdminConn() && $('#oRep') ? $('#oRep').value : curRep().id;
    const e = (S.edits[s.id] ||= {});
    const before = s.sc.status;
    if (kind === 'order') {
      const prev = (S.srv?.inv?.[s.id]?.orders || []).filter((x) => x.kind === 'order').length + S.outbox.orders.filter((j) => j.payload.shop_id === s.id && j.payload.kind === 'order').length;
      e.pstatus = prev >= 1 ? 'regular' : 'won';
      e.nextDate = addDays(S.settings.revisitDays);
      e.statusAt = new Date().toISOString();
      applyOwnership(e, s, repId, e.pstatus);
      S.lastPrice = { ...(S.lastPrice || {}) };
      items.forEach((i) => { S.lastPrice[i.barcode] = i.price; });
    } else if (STATUS[before].group !== 'cust') {
      e.pstatus = 'sample'; e.nextDate = addDays(STATUS.sample.follow); e.statusAt = new Date().toISOString();
      applyOwnership(e, s, repId, 'sample');
    }
    const custom = S.custom.find((x) => x.id === s.id) || null;
    const payload = {
      action: 'shopOrder', client_id: uid('o'), shop_id: s.id, shop_name: s.name, kind, items, note: $('#oNote').value.trim(),
      date: isAdminConn() && $('#oDate') ? $('#oDate').value : undefined, rep: isAdminConn() ? repId : undefined,
      shop: { id: s.id, updatedAt: new Date().toISOString(), name: s.name, district: s.district, edit: clone(e), custom: custom ? clone(custom) : null },
    };
    S.outbox.orders.push({ payload, label: (kind === 'order' ? 'ขาย ' : 'ตัวอย่าง ') + s.name, created: new Date().toISOString() });
    delete S.outbox.shops[s.id];
    S.sales = salesFromServer();
    await Promise.all([saveOutbox(), save.edits(), save.ui()]);
    rebuild(); route(); openShop(s.id);
    toast(kind === 'order' ? 'บันทึกการขายแล้ว กำลังส่งขึ้นระบบ' : 'บันทึกตัวอย่างแล้ว กำลังส่งขึ้นระบบ');
    await syncNow();
    if (!$('#sheet').hidden) keepScroll();
  };
  if ($('#kSave')) $('#kSave').onclick = async () => {
    const items = $$('[data-kc]').filter((el) => el.value !== '').map((el) => ({ barcode: el.dataset.kc, counted: Math.max(0, Math.round(Number(el.value) || 0)) }));
    if (!items.length) { toast('กรอกจำนวนที่นับได้อย่างน้อย 1 รายการ'); return; }
    queueCount(s, items);
    toast('บันทึกการนับแล้ว กำลังส่งขึ้นระบบ');
    await syncNow();
    if (!$('#sheet').hidden) keepScroll();
  };
}
function queueCount(s, items) {
  S.outbox.counts.push({ payload: { action: 'shopCount', client_id: uid('k'), shop_id: s.id, shop_name: s.name, items }, label: 'นับสต๊อก ' + s.name, created: new Date().toISOString() });
  saveOutbox();
}
// count inputs shown inside the check-in form (only for shops that have our stock)
function ciCountCard(shop) {
  const inv = isConn() && shop ? S.srv?.inv?.[shop.id] : null;
  if (!inv) return '';
  const lines = Object.keys(inv.stock).filter((b) => (inv.stock[b] || 0) > 0 || (inv.delivered[b] || 0) > 0);
  if (!lines.length) return '';
  return `<div class="card"><h2>นับสต๊อก Minana ที่ร้าน</h2><p class="sub">ไม่บังคับ กรอกเฉพาะที่นับ แอปจะคิดยอดที่ร้านขายออกให้</p>
    <table class="inv"><tbody>${lines.map((b) => { const p = prodOf(b); return `<tr><td>${esc(prodLabel(p))}<small>ระบบเหลือ ${fmt(inv.stock[b] || 0)} ${unitOf(p)}</small></td><td class="r"><input class="qty" type="number" min="0" step="1" inputmode="numeric" id="ciCnt-${esc(b)}" data-cc="${esc(b)}" placeholder="นับได้"></td></tr>`; }).join('')}</tbody></table></div>`;
}

/* ---------- street map (OpenStreetMap via Leaflet) ---------- */
let lmap = null;
const isFramed = () => { try { return window.self !== window.top; } catch (e) { return true; } };
const canStreetMap = () => !!window.L && !isFramed();
// real GPS / Google position first, otherwise the subdistrict centre (approximate)
const mapPos = (s) => (s.lat != null ? { lat: s.lat, lng: s.lng, approx: false } : s.approxLat != null ? { lat: s.approxLat, lng: s.approxLng, approx: true } : null);
const GROUP_COLOR = { start: '#8a94a3', talk: '#7b61c4', cust: '#2E4A73', park: '#c27c0e' };

function renderStreetMap() {
  if (lmap) { lmap.remove(); lmap = null; }
  const rep = curRep();
  const show = S.mapShow || 'plan';
  const plan = planFor(rep);
  const planIds = new Map(plan.map((s, i) => [s.id, i + 1]));
  let base;
  if (show === 'plan') base = plan;
  else if (show === 'mine') base = shops.filter((s) => isLive(s) && (responsible(s) === rep.id || ownerOf(s) === rep.id));
  else {
    base = layer1().list;
    if (lockedRep() && !S.filters.others) base = base.filter((s) => !otherOwner(s));
  }
  const withPos = base.filter((s) => mapPos(s));
  const noPos = base.length - withPos.length;
  const nApprox = withPos.filter((s) => s.lat == null).length;
  const photoOf = latestPhotos();

  view.innerHTML = `
  <div class="card tight" style="margin-top:0">
    <div class="rowx">
      <div class="seg scroll-x" id="smShow">${[['plan', 'แผนวันนี้'], ['mine', 'ของฉัน'], ['all', 'ทุกร้าน']].map(([k, l]) => `<button type="button" data-k="${k}" aria-pressed="${show === k}">${l}</button>`).join('')}</div>
      <button type="button" class="btn sm" id="smOverview">ภาพรวม</button>
    </div>
    <div id="lmap" class="lmap"></div>
    <div class="rowx" style="margin-top:8px">
      <p class="hint" style="margin:0">ปักหมุด ${fmt(withPos.length)} ร้าน${nApprox ? ` · ${fmt(nApprox)} ร้านเป็นตำแหน่งโดยประมาณ (กลางตำบล) เช็กอินด้วย GPS แล้วจะได้ตำแหน่งจริง` : ''}${noPos ? ` · ไม่มีพิกัด ${fmt(noPos)} ร้าน` : ''}</p>
      <button type="button" class="btn sm" id="smMe" style="flex:none">📍 ฉัน</button>
    </div>
    <div class="legend">${GROUPS.map((g, i) => `<span><i style="background:${GROUP_COLOR[g.key]}"></i>${i + 1} ${esc(g.label)}</span>`).join('')}<span><i style="background:#fff;border:2px dashed #D46F88"></i>ร้านของคนอื่น</span>${nApprox ? '<span><i style="background:#c9d0da;border:2px dotted #2E4A73"></i>ตำแหน่งโดยประมาณ</span>' : ''}</div>
    ${nApprox ? '<p class="hint" style="margin-top:4px">ตำแหน่งกลางตำบล: OpenGISData-Thailand (CC BY 4.0)</p>' : ''}
  </div>
  ${show === 'plan' && noPos ? `<div class="card"><h2>ในแผนแต่ยังไม่มีพิกัด</h2><ul class="list">${plan.filter((s) => !mapPos(s)).map(shopRow).join('')}</ul></div>` : ''}`;

  $$('#smShow button').forEach((b) => b.onclick = () => { S.mapShow = b.dataset.k; S.mapCenter = null; renderStreetMap(); });
  $('#smOverview').onclick = () => { S.mapView = 'overview'; renderMap(); };
  bindShopClicks();

  const m = L.map('lmap', { preferCanvas: true, zoomControl: true, attributionControl: true });
  lmap = m;
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }).addTo(m);
  const pts = [];
  for (const s of withPos) {
    const P = mapPos(s);
    const no = planIds.get(s.id);
    const other = !!(ownerOf(s) && ownerOf(s) !== rep.id);
    const done = visitedToday(s.id);
    const col = GROUP_COLOR[s.sc.group] || '#8a94a3';
    let mk;
    if (show === 'plan' && no) {
      mk = L.marker([P.lat, P.lng], { icon: L.divIcon({ className: '', html: `<div class="lpin${done ? ' done' : ''}${P.approx ? ' approx' : ''}" style="background:${col}">${done ? '✓' : no}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] }) });
    } else {
      mk = L.circleMarker([P.lat, P.lng], { radius: other ? 6 : 8, color: other ? '#D46F88' : P.approx ? '#2E4A73' : '#fff', weight: 2, dashArray: other ? '3 3' : P.approx ? '2 3' : null, fillColor: other ? '#fff' : col, fillOpacity: other ? 0.6 : P.approx ? 0.55 : 0.95 });
    }
    const ph = photoOf.get(s.id);
    mk.bindPopup(`<div class="lpop">${ph ? `<img src="${esc(ph)}" alt="รูปหน้าร้าน" loading="lazy">` : ''}
      <b>${esc(s.name)}</b><small>${esc(STATUS[s.sc.status].label)} · เกรด ${s.sc.grade}${ownerOf(s) ? ' · ' + (other ? '🔒 ' : '') + esc(repName(ownerOf(s))) : ''}</small>
      ${P.approx ? `<small>📍 ตำแหน่งโดยประมาณ (กลาง${esc(s.sub || 'ตำบล')})</small>` : ''}
      <div class="btns"><button class="btn sm pri" data-open="${esc(s.id)}">ดูร้าน</button><a class="btn sm" href="${esc(dirUrl(s))}" target="_blank" rel="noopener">นำทาง</a></div></div>`, { maxWidth: 240 });
    mk.addTo(m);
    pts.push([P.lat, P.lng]);
  }
  if (show === 'plan') {
    const st = startPoint(rep);
    const line = plan.filter((s) => mapPos(s) && !visitedToday(s.id)).map((s) => { const P = mapPos(s); return [P.lat, P.lng]; });
    if (st && st.lat != null) line.unshift([st.lat, st.lng]);
    if (line.length > 1) L.polyline(line, { color: '#5C80B3', weight: 3, opacity: 0.7, dashArray: '6 6' }).addTo(m);
  }
  if (S.settings.hq) {
    L.marker([S.settings.hq.lat, S.settings.hq.lng], { icon: L.divIcon({ className: '', html: '<div class="lhq">บริษัท</div>', iconSize: [52, 22], iconAnchor: [26, 11] }) }).addTo(m);
  }
  let meMk = null;
  const showMe = (p) => {
    if (meMk) meMk.remove();
    meMk = L.circleMarker([p.lat, p.lng], { radius: 9, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 }).addTo(m).bindPopup('ตำแหน่งของฉัน');
  };
  if (S.myPos && S.myPos.date === today()) showMe(S.myPos);
  if (S.mapCenter) m.setView(S.mapCenter.c, S.mapCenter.z);
  else if (pts.length) m.fitBounds(pts, { padding: [24, 24], maxZoom: 15 });
  else if (S.myPos) m.setView([S.myPos.lat, S.myPos.lng], 14);
  else if (S.settings.hq) m.setView([S.settings.hq.lat, S.settings.hq.lng], 12);
  else m.setView([13.88, 100.55], 10);
  m.on('moveend', () => { S.mapCenter = { c: m.getCenter(), z: m.getZoom() }; });
  m.on('popupopen', (e) => {
    const b = e.popup.getElement().querySelector('[data-open]');
    if (b) b.onclick = () => openShop(b.dataset.open);
  });
  $('#smMe').onclick = () => locate((p) => { S.myPos = { ...p, date: today() }; save.ui(); showMe(S.myPos); m.setView([p.lat, p.lng], 16); });
  setTimeout(() => m.invalidateSize(), 50);
}

function dirUrl(s) {
  if (s.lat == null) return mapsUrl(s);
  return `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}${s.placeId ? '&destination_place_id=' + encodeURIComponent(s.placeId) : ''}&travelmode=driving`;
}
const streetViewUrl = (s) => `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${s.lat},${s.lng}`;

/* ---------- routing ---------- */
const VIEWS = { plan: renderPlan, shops: renderShops, map: renderMap, checkin: renderCheckin, history: renderHistory };
function route() {
  const tab = (location.hash || '#plan').slice(1);
  const fn = VIEWS[tab] || renderPlan;
  const cur = VIEWS[tab] ? tab : 'plan';
  $$('.tabs a').forEach((a) => { if (a.dataset.tab === cur) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  fn();
}

/* ---------- migration ---------- */
function migrateSettings(old) {
  if (old && old.version === 2) {
    const s = { ...clone(DEFAULT_SETTINGS), ...old };
    for (const z of DEFAULT_ZONES) if (!s.zones.find((x) => x.id === z.id) && z.id.startsWith('z1') && ['z12', 'z13'].includes(z.id)) s.zones.push(clone(z));
    return s;
  }
  const s = clone(DEFAULT_SETTINGS);
  if (old && Array.isArray(old.reps)) {
    s.reps = old.reps.map((name, i) => ({ id: 'r' + (i + 1), name: typeof name === 'string' ? name : name.name, zones: (DEFAULT_SETTINGS.reps[i] || { zones: [] }).zones }));
    if (old.weights) s.weights = old.weights;
    ['gradeB', 'planSize', 'revisitDays'].forEach((k) => { if (old[k] != null) s[k] = old[k]; });
  }
  return s;
}
function migrateVisits() {
  for (const v of S.visits.concat(S.sales)) {
    if (!v.repId && v.rep) { const r = reps().find((x) => x.name === v.rep) || reps()[v.repIndex || 0]; if (r) v.repId = r.id; }
  }
}
function setupCentroids() {
  for (const g of S.geo) {
    const [lon0, lat0, sc] = g.projection;
    for (const d of g.districts) centroid[d.name] = { lat: lat0 - (d.label[1] - 180) / sc, lng: lon0 + (d.label[0] - 300) / sc };
  }
}

/* ---------- boot ---------- */
async function boot() {
  const det = cloud.detect();
  if (det.state === 'login' || det.state === 'pc') { location.replace('../'); return; }
  if (det.state === 'ok') S.conn = det;
  $('#btnMe').onclick = openAccount;
  $('#today').textContent = new Date().toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' });
  $('#btnSettings').onclick = openSettings;
  $('#btnTeam').onclick = openTeam;
  $$('[data-close]').forEach((el) => el.onclick = closeSheet);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });

  const [shopsRes, geoRes] = await Promise.all([fetch('data/shops.json'), fetch('data/geo.json')]);
  S.base = await shopsRes.json();
  S.geo = await geoRes.json();
  setupCentroids();
  const [visits, sales, custom, edits, rem, settings, plans, ui] = await Promise.all([
    store.get('visits', []), store.get('sales', []), store.get('custom', []), store.get('edits', {}),
    store.get('removed', { removed: [], restored: [] }), store.get('settings', null), store.get('plans', {}), store.get('ui', null),
  ]);
  Object.assign(S, { visits, sales, custom, edits, removed: rem.removed || [], restored: rem.restored || [], plans });
  if (isConn()) {
    if (!(await store.get('connectedOnce', false))) {   // keep a copy of anything recorded before joining the shared system
      await store.set('preConnectBackup', { at: new Date().toISOString(), visits, sales, custom, edits, settings });
      await store.set('connectedOnce', true);
    }
    S.outbox = Object.assign({ visits: [], shops: {}, orders: [], counts: [], photos: [], config: null }, await store.get('outbox', null) || {});
    S.srv = await store.get('srv', null);
    S.sales = salesFromServer();
  }
  S.settings = migrateSettings(settings);
  if (!S.settings.hq && centroid['ลาดหลุมแก้ว']) S.settings.hq = { ...centroid['ลาดหลุมแก้ว'], name: 'บริษัท (ลาดหลุมแก้ว)', province: 'ปทุมธานี' };
  if (ui) {
    Object.assign(S.filters, ui.filters || {});
    S.filters.q = '';
    if (typeof S.filters.scope !== 'string' || /^(zones|rep:\d+)$/.test(S.filters.scope) && !ui.filters.v2) S.filters.scope = 'auto';
    S.rep = ui.rep;
    Object.assign(S.hist, ui.hist || {});
    if (typeof S.hist.rep !== 'string') S.hist.rep = '';
    S.mapMode = ui.mapMode || 'count';
    S.myPos = ui.myPos || null;
    S.lastPrice = ui.lastPrice || {};
  }
  S.filters.v2 = true;
  if (!repById(S.rep)) S.rep = reps()[0].id;
  if (lockedRep()) { S.rep = S.conn.staff; $('#btnTeam').hidden = true; $('#btnSettings').hidden = true; }
  S.mapProv = Math.max(0, S.geo.findIndex((g) => g.name === (isFree() ? 'ปทุมธานี' : 'กรุงเทพมหานคร')));
  migrateVisits();
  await save.settings();
  rebuild();
  window.addEventListener('hashchange', () => { closeSheet(); route(); window.scrollTo(0, 0); });
  route();
  if (!(await store.persistent())) toast('เบราว์เซอร์นี้บันทึกข้อมูลไม่ได้ ข้อมูลจะหายเมื่อปิดหน้า');
  registerSW();
  if (isConn()) {
    paintSync();
    syncNow();
    setInterval(() => { if (!document.hidden) syncNow(); }, 120000);
    window.addEventListener('online', () => syncNow());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  }
}

function registerSW() {
  const framed = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();
  if (framed || !('serviceWorker' in navigator) || !/^https:|^http:\/\/localhost/.test(location.href)) return;
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot().catch((err) => {
  console.error(err);
  view.innerHTML = '<p class="empty">โหลดข้อมูลไม่สำเร็จ ถ้าเปิดไฟล์จากเครื่องโดยตรง ให้เปิดผ่านเว็บเซิร์ฟเวอร์ (ดู README)</p>';
});
