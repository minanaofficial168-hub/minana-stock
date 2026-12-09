/* ===== MINANA Field – ระบบหลังบ้านของเซลร้านยา =====
 * ไฟล์นี้ใช้ 2 ที่ (เนื้อหาเหมือนกันทุกตัวอักษร):
 *   1) Apps Script: เป็นไฟล์ Field.gs วางคู่กับ Stock.gs
 *   2) หน้าเว็บ sales/js/field-core.js สำหรับโหมดทดลอง
 * หลักการ:
 * - ไม่แตะคำสั่งเดิมของ MINANA Stock เลย เพิ่มคำสั่งใหม่ 3 ตัว: fieldSync, shopOrder, shopCount
 * - ร้านยาแต่ละร้าน = location "SHOP:<รหัสร้าน>" ใน Ledger เดิม
 *   ส่งของให้ร้าน = XFER_OUT จาก WH + XFER_IN เข้าร้าน (สต๊อกคลังลดเอง)
 *   นับสต๊อกที่ร้าน = ADJ ที่ร้าน (ส่วนที่หายไป = ร้านขายออก)
 * - สถานะร้าน / การเช็กอิน / การตั้งค่าทีม เก็บในชีตใหม่ FieldShops, FieldVisits, FieldConfig
 */
var FIELD = (function () {
  var SHEETS = {
    FieldShops: ['shop_id', 'name', 'district', 'updated_at', 'staff', 'pstatus', 'owner', 'owner_until', 'next_date', 'data'],
    FieldVisits: ['id', 'ts', 'date', 'staff', 'shop_id', 'shop_name', 'status', 'next_date', 'note', 'data'],
    FieldConfig: ['key', 'value', 'updated_at', 'staff'],
    FieldPhotos: ['id', 'ts', 'shop_id', 'visit_id', 'staff', 'file_id', 'url']
  };
  /* คอลัมน์ของชีตเดิม (ใช้ในโหมดทดลองเท่านั้น ของจริงอ่านจาก CORE.SHEETS) */
  var BASE = {
    Products: ['barcode', 'name', 'color', 'category', 'price', 'active', 'image'],
    Staff: ['name', 'pin', 'role', 'active'],
    Ledger: ['ts', 'client_id', 'bill_id', 'location', 'type', 'barcode', 'qty', 'unit_price', 'amount', 'pay', 'staff', 'note']
  };
  var WH = 'WH', PREFIX = 'SHOP:';
  var ACTIONS = { fieldSync: 1, shopOrder: 1, shopCount: 1, fieldPhoto: 1 };
  var PHOTO_FOLDER = 'MINANA Field – รูปหน้าร้าน';

  function UserError(msg) { var e = new Error(msg); e.userError = true; return e; }
  function num(v) { var n = Number(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(n) ? n : 0; }
  function str(v) { return v == null ? '' : String(v).trim(); }
  function nowTH() { return new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 19).replace('T', ' '); }
  function todayTH() { return nowTH().slice(0, 10); }
  function rid(p) { return p + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase(); }
  function parse(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } }
  function cut(s, n) { s = str(s); return s.length > n ? s.slice(0, n) : s; }

  function auth(db, p, adminOnly) {
    var s = db.read('Staff').filter(function (r) {
      return str(r.name) === str(p.staff) && str(r.active).toUpperCase() !== 'FALSE';
    })[0];
    if (!s || str(s.pin) !== str(p.pin)) throw UserError('ชื่อหรือ PIN ไม่ถูกต้อง');
    var role = str(s.role).toLowerCase() || 'pc';
    if (adminOnly && role !== 'admin') throw UserError('ต้องใช้สิทธิ์แอดมิน');
    return { name: str(s.name), role: role };
  }

  function products(db) {
    var m = {};
    db.read('Products').forEach(function (r) {
      var b = str(r.barcode); if (!b) return;
      m[b] = { barcode: b, name: str(r.name), color: str(r.color), category: str(r.category), price: num(r.price), active: str(r.active).toUpperCase() !== 'FALSE' };
    });
    return m;
  }
  function stockAt(ledger, loc) {
    var s = {};
    ledger.forEach(function (r) { if (str(r.location) === loc) { var b = str(r.barcode); s[b] = (s[b] || 0) + num(r.qty); } });
    return s;
  }
  function seenClient(ledger, cid) {
    if (!cid) return null;
    for (var i = ledger.length - 1; i >= 0; i--) if (str(ledger[i].client_id) === cid) return ledger[i];
    return null;
  }
  function shopIdOk(id) { id = str(id); if (!id || id.length > 80 || /[\s]/.test(id)) throw UserError('รหัสร้านไม่ถูกต้อง'); return id; }

  /* ช่องที่เป็นของเจ้าของร้าน: เซลคนอื่นเปลี่ยนไม่ได้ (ข้อมูลร้าน เช่น เบอร์ พิกัด ยังแก้ได้) */
  var PIPE = ['pstatus', 'statusAt', 'nextDate', 'lostReason', 'owner', 'ownerUntil', 'closedBy'];
  function heldBy(edit, u, today) { return edit && edit.owner && edit.owner !== u.name && str(edit.ownerUntil) >= today ? edit.owner : ''; }
  function shopEdit(db, id) { var r = db.read('FieldShops').filter(function (x) { return str(x.shop_id) === id; })[0]; return r ? (parse(r.data) || {}).edit || {} : {}; }

  /* ---------- บันทึกสถานะร้าน (ใครแก้หลังสุดชนะ แต่สิทธิ์ร้านของคนอื่นที่ยังไม่หมดอายุ เปลี่ยนไม่ได้) ---------- */
  function upsertShops(db, u, list) {
    if (!list || !list.length) return 0;
    var rows = db.read('FieldShops'), byId = {}, today = todayTH(), add = [], n = 0;
    rows.forEach(function (r) { byId[str(r.shop_id)] = r; });
    list.forEach(function (s) {
      if (!s || !s.id) return;
      var id = shopIdOk(s.id), cur = byId[id], edit = s.edit || {}, at = str(s.updatedAt) || new Date().toISOString();
      if (cur && str(cur.updated_at) > at) return;                       // ของในชีตใหม่กว่า
      var old = cur ? (parse(cur.data) || {}).edit || {} : {};
      if (u.role !== 'admin' && heldBy(old, u, today)) {
        PIPE.forEach(function (k) { if (old[k] === undefined) delete edit[k]; else edit[k] = old[k]; });   // ร้านติดสิทธิ์คนอื่น: สถานะ/เจ้าของคงเดิม
      }
      var custom = s.custom || (cur ? (parse(cur.data) || {}).custom : null) || null;
      var data = JSON.stringify({ edit: edit, custom: custom });
      if (data.length > 45000) throw UserError('ข้อมูลร้านยาวเกินไป');
      var o = { shop_id: id, name: cut(s.name || (custom && custom.name), 120), district: cut(s.district || (custom && custom.district), 60), updated_at: at, staff: u.name,
        pstatus: str(edit.pstatus), owner: str(edit.owner), owner_until: str(edit.ownerUntil), next_date: str(edit.nextDate), data: data };
      if (cur) db.update('FieldShops', cur._row, o); else { add.push(o); byId[id] = o; }
      n++;
    });
    if (add.length) db.append('FieldShops', add);
    return n;
  }

  function appendVisits(db, u, list) {
    if (!list || !list.length) return 0;
    var have = {}, rows = [];
    db.read('FieldVisits').forEach(function (r) { have[str(r.id)] = 1; });
    list.forEach(function (v) {
      if (!v || !v.id || have[v.id]) return;
      have[v.id] = 1;
      var rep = u.role === 'admin' && v.repId ? str(v.repId) : u.name;
      var d = {}; Object.keys(v).forEach(function (k) { if (k !== 'photo') d[k] = v[k]; });
      d.repId = rep; d.rep = rep;
      var data = JSON.stringify(d);
      if (data.length > 45000) throw UserError('ข้อมูลเช็กอินยาวเกินไป');
      rows.push({ id: cut(v.id, 60), ts: str(v.ts), date: str(v.date), staff: rep, shop_id: shopIdOk(v.shopId), shop_name: cut(v.shopName, 120), status: str(v.status), next_date: str(v.nextDate), note: cut(v.note, 300), data: data });
    });
    if (rows.length) db.append('FieldVisits', rows);
    return rows.length;
  }

  /* ---------- สรุปสต๊อก/ออเดอร์ของทุกร้าน จาก Ledger ---------- */
  function shopInventory(ledger) {
    var out = {}, bills = {};
    ledger.forEach(function (r) {
      var loc = str(r.location);
      if (loc.indexOf(PREFIX) !== 0) return;
      var id = loc.slice(PREFIX.length), b = str(r.barcode), q = num(r.qty), t = str(r.type), ts = str(r.ts);
      var S = out[id] || (out[id] = { stock: {}, delivered: {}, sold: {}, orders: [], counts: [], firstIn: '', lastCount: '' });
      S.stock[b] = (S.stock[b] || 0) + q;
      if (t === 'XFER_IN') {
        S.delivered[b] = (S.delivered[b] || 0) + q;
        if (!S.firstIn || ts < S.firstIn) S.firstIn = ts;
        var key = id + '|' + str(r.bill_id), O = bills[key];
        if (!O) { O = bills[key] = { bill_id: str(r.bill_id), ts: ts, date: ts.slice(0, 10), staff: str(r.staff), kind: str(r.pay) === 'ตัวอย่าง' ? 'sample' : 'order', amount: 0, items: [], note: str(r.note) }; S.orders.push(O); }
        O.amount += num(r.amount); O.items.push({ barcode: b, qty: q, price: num(r.unit_price) });
      } else if (t === 'ADJ') {
        S.sold[b] = (S.sold[b] || 0) - q;
        if (!S.lastCount || ts > S.lastCount) S.lastCount = ts;
        var C = S.counts[S.counts.length - 1];
        if (!C || C.bill_id !== str(r.bill_id)) { C = { bill_id: str(r.bill_id), ts: ts, staff: str(r.staff), items: [] }; S.counts.push(C); }
        C.items.push({ barcode: b, counted: null, diff: q });
      } else if (t === 'XFER_OUT') {
        S.delivered[b] = (S.delivered[b] || 0) + q;                          // รับคืนจากร้าน
      }
    });
    Object.keys(out).forEach(function (id) {
      var S = out[id];
      S.orders.sort(function (a, b) { return a.ts < b.ts ? 1 : -1; });
      S.counts = S.counts.slice(-5).reverse();
      Object.keys(S.stock).forEach(function (b) { if (!S.stock[b] && !S.delivered[b]) delete S.stock[b]; });
    });
    return out;
  }

  /* ---------- รูปหน้าร้าน: เก็บใน Google Drive (โหมดทดลองเก็บรูปไว้ในข้อมูลเลย) ---------- */
  function photoFolder() {
    var props = PropertiesService.getScriptProperties(), id = props.getProperty('FIELD_PHOTO_FOLDER'), f = null;
    if (id) { try { f = DriveApp.getFolderById(id); } catch (e) { f = null; } }
    if (!f) { f = DriveApp.createFolder(PHOTO_FOLDER); props.setProperty('FIELD_PHOTO_FOLDER', f.getId()); }
    return f;
  }
  function savePhoto(name, b64, mime) {
    if (typeof DriveApp === 'undefined') return '';
    var file = photoFolder().createFile(Utilities.newBlob(Utilities.base64Decode(b64), mime, name));
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { /* บัญชีองค์กรบางแห่งห้ามแชร์ลิงก์ – รูปยังเปิดได้เมื่อล็อกอิน Google */ }
    return file.getId();
  }

  /* ---------- actions ---------- */
  var A = {};

  /* ส่งรูปหน้าร้านจากการเช็กอิน ขึ้น Google Drive ให้ทั้งทีมเห็น */
  A.fieldPhoto = function (db, p) {
    var u = auth(db, p);
    if (u.role !== 'sale' && u.role !== 'admin') throw UserError('บัญชีนี้ไม่ได้ตั้งเป็นเซล');
    var id = cut(p.id, 60), shop = shopIdOk(p.shop_id);
    if (!id) throw UserError('ไม่มีรหัสรูป');
    var m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(str(p.data));
    if (!m) throw UserError('ไฟล์รูปไม่ถูกต้อง');
    if (m[2].length > 3000000) throw UserError('รูปใหญ่เกินไป');
    return db.lock(function () {
      var dup = db.read('FieldPhotos').filter(function (r) { return str(r.id) === id; })[0];
      if (dup) return { duplicate: true, url: str(dup.url) };
      var ts = nowTH();
      var fileId = savePhoto(shop + '_' + ts.slice(0, 10) + '_' + id + '.jpg', m[2], m[1]);
      var url = fileId ? 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w1000' : str(p.data);
      db.append('FieldPhotos', [{ id: id, ts: ts, shop_id: shop, visit_id: cut(p.visit_id, 60), staff: u.name, file_id: fileId, url: url }]);
      return { url: url };
    });
  };

  /* ส่งของที่ค้างในเครื่องขึ้นชีต แล้วรับข้อมูลทั้งทีมกลับไป */
  A.fieldSync = function (db, p) {
    var u = auth(db, p);
    if (u.role !== 'sale' && u.role !== 'admin') throw UserError('บัญชีนี้ไม่ได้ตั้งเป็นเซล (role = sale)');
    var pushed = { visits: 0, shops: 0, config: 0 };
    var hasPush = (p.visits && p.visits.length) || (p.shops && p.shops.length) || p.config;
    if (hasPush) db.lock(function () {
      pushed.visits = appendVisits(db, u, p.visits);
      pushed.shops = upsertShops(db, u, p.shops);
      if (p.config && typeof p.config === 'object') {
        if (u.role !== 'admin') throw UserError('ต้องใช้สิทธิ์แอดมินในการแก้การตั้งค่าทีม');
        var cur = {}; db.read('FieldConfig').forEach(function (r) { cur[str(r.key)] = r; });
        var add = [];
        Object.keys(p.config).forEach(function (k) {
          var v = JSON.stringify(p.config[k]); if (v.length > 45000) throw UserError('การตั้งค่ายาวเกินไป');
          var o = { key: k, value: v, updated_at: nowTH(), staff: u.name };
          if (cur[k]) db.update('FieldConfig', cur[k]._row, o); else add.push(o);
          pushed.config++;
        });
        if (add.length) db.append('FieldConfig', add);
      }
    });
    var pm = products(db), ledger = db.read('Ledger'), wh = stockAt(ledger, WH), whOut = {};
    Object.keys(wh).forEach(function (b) { if (wh[b]) whOut[b] = wh[b]; });
    var config = {}; db.read('FieldConfig').forEach(function (r) { config[str(r.key)] = parse(r.value); });
    return {
      me: u, pushed: pushed, server_time: nowTH(),
      staff: db.read('Staff').filter(function (r) { return str(r.name) && str(r.active).toUpperCase() !== 'FALSE'; })
        .map(function (r) { return { name: str(r.name), role: str(r.role).toLowerCase() || 'pc' }; }),
      visits: db.read('FieldVisits').map(function (r) { var d = parse(r.data) || {}; d.id = str(r.id); d.synced = true; return d; }),
      shops: db.read('FieldShops').map(function (r) { var d = parse(r.data) || {}; return { id: str(r.shop_id), updatedAt: str(r.updated_at), edit: d.edit || {}, custom: d.custom || null }; }),
      config: config,
      products: Object.keys(pm).filter(function (b) { return pm[b].active; }).map(function (b) { return pm[b]; }),
      photos: db.read('FieldPhotos').map(function (r) { return { id: str(r.id), ts: str(r.ts), shop_id: str(r.shop_id), visit_id: str(r.visit_id), staff: str(r.staff), url: str(r.url) }; }),
      wh: u.role === 'admin' ? whOut : {},                          // ยอดโกดังให้แอดมินดูเท่านั้น
      inv: shopInventory(ledger)
    };
  };

  /* ส่งของ / ตัวอย่างให้ร้าน: ตัดจากคลัง (WH) เข้าสต๊อกร้าน */
  A.shopOrder = function (db, p) {
    var u = auth(db, p);
    if (u.role !== 'sale' && u.role !== 'admin') throw UserError('บัญชีนี้ไม่ได้ตั้งเป็นเซล');
    return db.lock(function () {
      var ledger = db.read('Ledger');
      var dup = seenClient(ledger, str(p.client_id));
      if (dup) return { duplicate: true, bill_id: str(dup.bill_id) };
      var id = shopIdOk(p.shop_id), kind = p.kind === 'sample' ? 'sample' : 'order', pm = products(db), wh = stockAt(ledger, WH);
      if (u.role !== 'admin') {
        var cur = shopEdit(db, id), h = heldBy(cur, u, todayTH());
        if (h) throw UserError('ร้านนี้เป็นของ ' + h + (str(cur.ownerUntil) === '9999-12-31' ? ' (ลูกค้าถาวร)' : ' ถึง ' + str(cur.ownerUntil)) + ' ลงขายแทนไม่ได้ แจ้งเจ้าของร้านหรือแอดมิน');
      }
      var items = [];
      (p.items || []).forEach(function (it) {
        var q = Math.round(num(it.qty)), b = str(it.barcode);
        if (!b || q <= 0) return;
        if (!pm[b]) throw UserError('ไม่พบสินค้า ' + b);
        if (q > 10000) throw UserError('จำนวนมากเกินไป');
        items.push({ barcode: b, qty: q, price: kind === 'sample' ? 0 : Math.max(0, num(it.price)) });
      });
      if (!items.length) throw UserError('ยังไม่ได้ใส่จำนวนสินค้า');
      var ts = nowTH();
      if (u.role === 'admin' && /^\d{4}-\d{2}-\d{2}$/.test(str(p.date)) && str(p.date) !== todayTH()) ts = str(p.date) + ' 12:00:00';
      var bill = rid('F'), who = u.role === 'admin' && p.rep ? cut(p.rep, 60) : u.name, rows = [], warnings = [];
      var label = (kind === 'sample' ? 'ตัวอย่าง → ' : 'ส่งร้านยา → ') + cut(p.shop_name || id, 80) + (p.note ? ' · ' + cut(p.note, 120) : '');
      items.forEach(function (it, i) {
        var x = pm[it.barcode];
        if (u.role === 'admin' && (wh[it.barcode] || 0) - it.qty < 0) warnings.push(x.name + ' ' + x.color + ' ในคลังเหลือ ' + (wh[it.barcode] || 0) + ' (ระบบติดลบ)');
        rows.push({ ts: ts, client_id: i === 0 ? str(p.client_id) : '', bill_id: bill, location: WH, type: 'XFER_OUT', barcode: it.barcode, qty: -it.qty, unit_price: 0, amount: 0, pay: '', staff: who, note: label });
        rows.push({ ts: ts, client_id: '', bill_id: bill, location: PREFIX + id, type: 'XFER_IN', barcode: it.barcode, qty: it.qty, unit_price: it.price, amount: it.price * it.qty, pay: kind === 'sample' ? 'ตัวอย่าง' : 'ร้านยา', staff: who, note: label });
      });
      db.append('Ledger', rows);
      if (p.shop) upsertShops(db, u, [p.shop]);
      return { bill_id: bill, total: items.reduce(function (a, it) { return a + it.price * it.qty; }, 0), warnings: warnings };
    });
  };

  /* นับสต๊อกที่ร้าน: ปรับยอดให้ตรงของจริง ส่วนที่ลดลง = ร้านขายออก */
  A.shopCount = function (db, p) {
    var u = auth(db, p);
    if (u.role !== 'sale' && u.role !== 'admin') throw UserError('บัญชีนี้ไม่ได้ตั้งเป็นเซล');
    return db.lock(function () {
      var ledger = db.read('Ledger');
      var dup = seenClient(ledger, str(p.client_id));
      if (dup) return { duplicate: true, bill_id: str(dup.bill_id) };
      var id = shopIdOk(p.shop_id), loc = PREFIX + id, st = stockAt(ledger, loc), ref = rid('K'), ts = nowTH(), rows = [], sold = 0;
      (p.items || []).forEach(function (it) {
        var b = str(it.barcode); if (!b || it.counted === '' || it.counted == null) return;
        var c = Math.max(0, Math.round(num(it.counted))), diff = c - (st[b] || 0);
        if (diff < 0) sold += -diff;
        rows.push({ ts: ts, client_id: rows.length ? '' : str(p.client_id), bill_id: ref, location: loc, type: 'ADJ', barcode: b, qty: diff, unit_price: 0, amount: 0, pay: '', staff: u.name, note: 'นับสต๊อกร้าน ' + cut(p.shop_name || id, 80) });
      });
      if (!rows.length) throw UserError('ยังไม่ได้กรอกจำนวนที่นับได้');
      db.append('Ledger', rows);
      return { counted: rows.length, sold: sold };
    });
  };

  function handle(db, p) {
    try {
      var fn = A[p && p.action];
      if (!fn) throw UserError('ไม่รู้จักคำสั่ง ' + (p && p.action));
      var res = fn(db, p || {});
      res.ok = true;
      return res;
    } catch (e) {
      return { ok: false, error: e.userError ? e.message : ('ระบบขัดข้อง: ' + e.message) };
    }
  }
  /* ให้ตัวเชื่อม Google Sheet ใน Stock.gs รู้จักคอลัมน์ของชีตใหม่ */
  function register(sheets) { Object.keys(SHEETS).forEach(function (k) { sheets[k] = SHEETS[k]; }); }

  return { SHEETS: SHEETS, BASE: BASE, ACTIONS: ACTIONS, handle: handle, register: register, isField: function (a) { return !!ACTIONS[a]; } };
})();
if (typeof module !== 'undefined') module.exports = FIELD;


/* ===== เฉพาะ Apps Script (หน้าเว็บไม่ได้ใช้ส่วนนี้) ===== */

/* รันครั้งเดียว: สร้างชีต FieldShops, FieldVisits, FieldConfig (ชีตเดิมไม่ถูกแตะ) */
function setupField() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(FIELD.SHEETS).forEach(function (name) {
    if (ss.getSheetByName(name)) return;
    var s = ss.insertSheet(name), cols = FIELD.SHEETS[name];
    s.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold').setBackground('#eeeeee');
    s.getRange(1, 1, s.getMaxRows(), cols.length).setNumberFormat('@');
    s.setFrozenRows(1);
  });
  /* โฟลเดอร์เก็บรูปหน้าร้านใน Drive (รันครั้งแรกจะขอสิทธิ์ Google Drive) */
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FIELD_PHOTO_FOLDER')) props.setProperty('FIELD_PHOTO_FOLDER', DriveApp.createFolder('MINANA Field – รูปหน้าร้าน').getId());
  Logger.log('setupField เสร็จแล้ว · โฟลเดอร์รูป: ' + DriveApp.getFolderById(props.getProperty('FIELD_PHOTO_FOLDER')).getUrl());
}
