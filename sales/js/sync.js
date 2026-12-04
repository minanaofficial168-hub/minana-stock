// Connection to MINANA Stock (Google Sheet via Apps Script).
// The sales app lives at minana-stock/sales/, so it shares the stock app's login
// (localStorage ms_session) and server URL (ms_api). Without them it runs on its own (local mode).

const LS = (k) => { try { const v = localStorage.getItem(k); return v == null ? null : JSON.parse(v); } catch (e) { return null; } };

export function detect() {
  const api = LS('ms_api');
  if (!api) return { state: 'local' };
  const s = LS('ms_session');
  if (!s || !s.staff || !s.pin) return { state: 'login' };
  if (s.role !== 'sale' && s.role !== 'admin') return { state: 'pc' };
  return { state: 'ok', api, staff: s.staff, pin: s.pin, role: s.role, demo: api === 'demo' };
}

export function logout() {
  try { localStorage.removeItem('ms_session'); } catch (e) { /* ignore */ }
}

export class Offline extends Error {}

export async function call(conn, payload) {
  const p = { ...payload, staff: conn.staff, pin: conn.pin };
  if (conn.demo) {
    await new Promise((r) => setTimeout(r, 150));
    return JSON.parse(JSON.stringify(window.FIELD.handle(demoDb(), JSON.parse(JSON.stringify(p)))));
  }
  let r;
  try {
    r = await fetch(conn.api, { method: 'POST', body: JSON.stringify(p), redirect: 'follow' });
  } catch (e) { throw new Offline('ออฟไลน์'); }
  if (!r.ok) throw new Offline('เซิร์ฟเวอร์ตอบกลับ ' + r.status);
  try { return await r.json(); } catch (e) { throw new Offline('อ่านข้อมูลจากเซิร์ฟเวอร์ไม่ได้'); }
}

// Demo mode: same data the stock app's demo uses (localStorage ms_demo_db5).
function demoDb() {
  const t = LS('ms_demo_db5') || {};
  const F = window.FIELD;
  ['Products', 'Staff', 'Ledger', ...Object.keys(F.SHEETS)].forEach((k) => { t[k] = t[k] || []; });
  const cols = (n) => F.SHEETS[n] || F.BASE[n];
  const S = (v) => (v === true ? 'TRUE' : v === false ? 'FALSE' : v == null ? '' : String(v));
  const save = () => { try { localStorage.setItem('ms_demo_db5', JSON.stringify(t)); } catch (e) { /* full */ } };
  return {
    read: (n) => (t[n] || []).map((r, i) => Object.assign({ _row: i + 2 }, r)),
    append: (n, rows) => { rows.forEach((r) => { const o = {}; cols(n).forEach((c) => { o[c] = S(r[c]); }); t[n].push(o); }); save(); },
    update: (n, row, o) => { Object.keys(o).forEach((k) => { t[n][row - 2][k] = S(o[k]); }); save(); },
    lock: (fn) => fn(),
  };
}
