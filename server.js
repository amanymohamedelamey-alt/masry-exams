// Exam platform for Mr. Ehab Masry. Zero dependencies. Run: TEACHER_PASS=xxxx node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = __dirname; // flat layout: only index.html is ever served
const PING_GAP = 12000;      // no heartbeat for this long while a question is open => question voided
const GRACE = 1500;          // network grace on answer time

let db = { teacherPass: null, tokens: [], students: {}, exams: {}, attempts: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch {}
if (process.env.TEACHER_PASS) db.teacherPass = process.env.TEACHER_PASS;
if (!db.teacherPass) { db.teacherPass = String(crypto.randomInt(100000, 999999)); console.log('Teacher password:', db.teacherPass); }
let saveT = null;
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DATA + '.tmp', JSON.stringify(db), e => { if (!e) fs.rename(DATA + '.tmp', DATA, () => {}); }), 200); };
save();

const now = () => Date.now();
const uid = () => crypto.randomBytes(6).toString('hex');
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const digits = s => String(s || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/\D/g, '');
const validPhone = p => /^0?1[0125]\d{8}$/.test(p) || /^20?1[0125]\d{8}$/.test(p) || (p.length >= 10 && p.length <= 13);
const clean = (s, n = 80) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);

function examStatus(e, t = now()) {
  if (e.endedAt) return 'closed';
  if (t < e.startAt) return 'upcoming';
  if (t > e.startAt + e.windowMin * 60000) return 'closed';
  return 'open';
}
const att = (eid, code) => (db.attempts[eid] || {})[code];

function advance(a, e) { a.cur++; a.servedAt = null; if (a.cur >= a.order.length) finish(a); }
function finish(a) { a.done = true; a.finishedAt = a.finishedAt || now(); }
function voidCurrent(a, e, why) {
  if (a.done || a.servedAt == null) return false;
  const q = a.order[a.cur];
  a.answers.push({ q, status: 'void', pts: 0, ms: 0, why });
  a.violations = (a.violations || 0) + 1;
  advance(a, e); return true;
}
function sweep(a, e) { // resolve timeouts / abandoned questions lazily
  const t = now();
  while (!a.done && a.servedAt != null) {
    const limit = e.secPerQ * 1000;
    if (t - a.servedAt > limit + GRACE) {
      // if the student also disappeared, count as left, otherwise plain timeout
      if (t - (a.lastPing || 0) > PING_GAP + limit) { voidCurrent(a, e, 'left'); }
      else { a.answers.push({ q: a.order[a.cur], status: 'timeout', pts: 0, ms: limit }); advance(a, e); }
    } else if (t - (a.lastPing || a.servedAt) > PING_GAP) { voidCurrent(a, e, 'left'); }
    else break;
  }
  if (!a.done && examStatus(e) === 'closed' && a.servedAt == null && e.endedAt) finish(a);
}
const score = a => a.answers.reduce((s, x) => s + x.pts, 0);

function board(e) {
  const rows = Object.entries(db.attempts[e.id] || {}).map(([code, a]) => {
    sweep(a, e); const s = db.students[code] || {};
    const correct = a.answers.filter(x => x.status === 'correct').length;
    const totalMs = a.answers.reduce((m, x) => m + (x.ms || 0), 0);
    return { code, name: s.name, phone: s.phone, parentPhone: s.parentPhone, grade: s.grade, score: score(a), answered: a.answers.length,
      correct, wrong: a.answers.filter(x => x.status === 'wrong').length, voided: a.answers.filter(x => x.status === 'void').length,
      timeouts: a.answers.filter(x => x.status === 'timeout').length, done: a.done, avgMs: a.answers.length ? Math.round(totalMs / a.answers.length) : 0,
      online: !a.done && now() - (a.lastPing || 0) < PING_GAP, violations: a.violations || 0 };
  });
  rows.sort((x, y) => y.score - x.score || x.avgMs - y.avgMs);
  rows.forEach((r, i) => r.rank = i + 1);
  return { exam: pubExam(e, true), status: examStatus(e), total: e.questions.length, registered: Object.values(db.students).filter(s => e.grade === 'all' || s.grade == e.grade).length, rows };
}
function pubExam(e, teacher) {
  const o = { id: e.id, title: e.title, subject: e.subject, grade: e.grade, startAt: e.startAt, windowMin: e.windowMin, secPerQ: e.secPerQ,
    count: e.questions.length, maxPoints: e.questions.reduce((s, q) => s + q.points, 0), status: examStatus(e), endedAt: e.endedAt || null };
  if (teacher) o.questions = e.questions;
  return o;
}

// ---- live push to teacher
const clients = new Set(); let bt = null;
function broadcast() { clearTimeout(bt); bt = setTimeout(() => { for (const c of clients) { const e = db.exams[c.eid]; if (e) c.res.write('data: ' + JSON.stringify(board(e)) + '\n\n'); } }, 250); }

// ---- http helpers
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, msg, code = 400) => send(res, code, { error: msg });
const body = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
const rate = {}; const limited = (key, max, ms) => { const t = now(); const l = (rate[key] = (rate[key] || []).filter(x => t - x < ms)); if (l.length >= max) return true; l.push(t); return false; };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; const ip = req.socket.remoteAddress;
  try {
    if (!p.startsWith('/api/')) {
            res.writeHead(200, { 'content-type': MIME['.html'] }); return res.end(fs.readFileSync(path.join(PUB, 'index.html')));
    }
    const b = req.method === 'GET' || req.method === 'DELETE' ? {} : await body(req);
    let m;
    // ---------- public
    if (p === '/api/register' && req.method === 'POST') {
      if (limited('reg' + ip, 20, 600000)) return fail(res, 'محاولات كتير، جرب بعد شوية', 429);
      const name = clean(b.name), phone = digits(b.phone), parentPhone = digits(b.parentPhone), grade = Number(b.grade);
      if (name.split(/\s+/).length < 2) return fail(res, 'اكتب الاسم ثنائي على الأقل');
      if (![4, 5, 6].includes(grade)) return fail(res, 'اختار الصف');
      if (!validPhone(phone)) return fail(res, 'رقم تليفونك مش صحيح');
      if (!validPhone(parentPhone)) return fail(res, 'رقم تليفون ولي الأمر مش صحيح');
      const dup = Object.values(db.students).find(s => s.phone === phone);
      if (dup) return fail(res, 'الرقم ده مسجل قبل كده. ادخل بالكود بتاعك، ولو ضاع منك كلم الأستاذ إيهاب.', 409);
      let code; do { code = String(crypto.randomInt(100000, 999999)); } while (db.students[code]);
      db.students[code] = { code, name, phone, parentPhone, grade, createdAt: now() }; save();
      return send(res, 200, { code, name });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (limited('login' + ip, 30, 600000)) return fail(res, 'محاولات كتير، جرب بعد شوية', 429);
      const code = digits(b.code); const s = db.students[code];
      if (!s) return fail(res, 'الكود غلط', 404);
      return send(res, 200, { code, name: s.name, grade: s.grade });
    }
    if (p === '/api/teacher/login' && req.method === 'POST') {
      if (limited('tl' + ip, 8, 600000)) return fail(res, 'محاولات كتير، جرب بعد شوية', 429);
      if (String(b.password) !== String(db.teacherPass)) return fail(res, 'كلمة السر غلط', 401);
      const t = crypto.randomBytes(18).toString('hex'); db.tokens.push(t); db.tokens = db.tokens.slice(-20); save();
      return send(res, 200, { token: t });
    }
    // ---------- student
    const code = digits(req.headers['x-code'] || u.searchParams.get('code'));
    if (p.startsWith('/api/student') || p.startsWith('/api/exam/')) {
      const s = db.students[code]; if (!s) return fail(res, 'سجل دخول الأول', 401);
      if (p === '/api/student/state') {
        const exams = Object.values(db.exams).filter(e => e.grade === 'all' || e.grade == s.grade).sort((x, y) => y.startAt - x.startAt).map(e => {
          const o = pubExam(e); const a = att(e.id, code);
          if (a) { sweep(a, e); o.attempt = { done: a.done, score: score(a), answered: a.answers.length }; if (a.done) { const bd = board(e); o.attempt.rank = (bd.rows.find(r => r.code === code) || {}).rank; o.attempt.of = bd.rows.length; } }
          return o; });
        return send(res, 200, { student: { name: s.name, code: s.code, grade: s.grade }, now: now(), exams });
      }
      if ((m = p.match(/^\/api\/exam\/(\w+)\/(\w+)$/))) {
        const e = db.exams[m[1]]; if (!e) return fail(res, 'الامتحان مش موجود', 404);
        if (!(e.grade === 'all' || e.grade == s.grade)) return fail(res, 'الامتحان ده لصف تاني', 403);
        let a = att(e.id, code); const act = m[2];
        if (act === 'start' && req.method === 'POST') {
          if (!a) {
            if (examStatus(e) !== 'open') return fail(res, examStatus(e) === 'upcoming' ? 'الامتحان لسه ماجاش وقته' : 'الامتحان خلص', 403);
            const order = shuffle(e.questions.map((_, i) => i));
            const optOrder = {}; e.questions.forEach((q, i) => optOrder[i] = shuffle(q.options.map((_, j) => j)));
            a = (db.attempts[e.id] = db.attempts[e.id] || {})[code] = { order, optOrder, cur: 0, servedAt: null, answers: [], done: false, startedAt: now(), lastPing: now(), violations: 0 };
          }
          a.lastPing = now(); sweep(a, e); save(); broadcast(); return send(res, 200, { ok: true, done: a.done });
        }
        if (!a) return fail(res, 'ابدأ الامتحان الأول', 409);
        sweep(a, e);
        if (act === 'ping') { a.lastPing = now(); return send(res, 200, { ok: true, done: a.done }); }
        if (act === 'leave') { const v = voidCurrent(a, e, 'left'); if (v) { save(); broadcast(); } return send(res, 200, { voided: v, done: a.done }); }
        if (act === 'question') {
          a.lastPing = now();
          if (a.done) return send(res, 200, { done: true });
          const qi = a.order[a.cur], q = e.questions[qi];
          if (a.servedAt == null) a.servedAt = now();
          const limit = e.secPerQ * 1000;
          save(); broadcast();
          return send(res, 200, { index: a.cur + 1, total: a.order.length, text: q.text, points: q.points, options: a.optOrder[qi].map(j => q.options[j]), limitMs: limit, remainingMs: Math.max(0, limit - (now() - a.servedAt)), score: score(a) });
        }
        if (act === 'answer' && req.method === 'POST') {
          if (a.done) return send(res, 200, { done: true, score: score(a) });
          if (a.servedAt == null) return fail(res, 'مفيش سؤال مفتوح', 409);
          const qi = a.order[a.cur], q = e.questions[qi], limit = e.secPerQ * 1000, ms = now() - a.servedAt;
          const choice = Number(b.choice); let res1;
          if (ms > limit + GRACE) res1 = { status: 'timeout', pts: 0 };
          else if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return fail(res, 'اختيار غلط');
          else if (a.optOrder[qi][choice] === q.correct) { const f = 0.5 + 0.5 * (1 - Math.min(ms, limit) / limit); res1 = { status: 'correct', pts: Math.round(q.points * f) }; }
          else res1 = { status: 'wrong', pts: 0 };
          a.answers.push({ q: qi, status: res1.status, pts: res1.pts, ms: Math.min(ms, limit) });
          advance(a, e); a.lastPing = now(); save(); broadcast();
          return send(res, 200, { result: res1.status, pts: res1.pts, score: score(a), done: a.done });
        }
        if (act === 'result') {
          if (!a.done) return fail(res, 'لسه ماخلصتش', 409);
          const bd = board(e); const r = bd.rows.find(x => x.code === code);
          return send(res, 200, { score: score(a), max: pubExam(e).maxPoints, rank: r.rank, of: bd.rows.length, correct: r.correct, wrong: r.wrong, voided: r.voided, timeouts: r.timeouts, total: e.questions.length });
        }
      }
      return fail(res, 'غير موجود', 404);
    }
    // ---------- teacher
    if (p.startsWith('/api/teacher')) {
      const tok = req.headers['x-teacher'] || u.searchParams.get('token');
      if (!db.tokens.includes(tok)) return fail(res, 'سجل دخول المدرس', 401);
      if (p === '/api/teacher/overview') return send(res, 200, { students: Object.keys(db.students).length, exams: Object.values(db.exams).sort((x, y) => y.startAt - x.startAt).map(e => pubExam(e)) });
      if (p === '/api/teacher/students') return send(res, 200, Object.values(db.students).sort((x, y) => y.createdAt - x.createdAt));
      if ((m = p.match(/^\/api\/teacher\/students\/(\d+)$/)) && req.method === 'DELETE') { delete db.students[m[1]]; for (const k in db.attempts) delete db.attempts[k][m[1]]; save(); broadcast(); return send(res, 200, { ok: true }); }
      if (p === '/api/teacher/exams' && req.method === 'POST') {
        const q = (b.questions || []).map(q => ({ text: clean(q.text, 500), options: (q.options || []).map(o => clean(o, 200)).filter(Boolean), correct: Number(q.correct), points: Math.max(1, Math.min(1000, Number(q.points) || 1)) }));
        if (!clean(b.title)) return fail(res, 'اكتب عنوان الامتحان');
        if (!q.length) return fail(res, 'ضيف سؤال واحد على الأقل');
        for (const [i, x] of q.entries()) { if (!x.text) return fail(res, `السؤال ${i + 1} فاضي`); if (x.options.length < 2) return fail(res, `السؤال ${i + 1} محتاج اختيارين على الأقل`); if (!(x.correct >= 0 && x.correct < x.options.length)) return fail(res, `حدد الإجابة الصحيحة للسؤال ${i + 1}`); }
        const startAt = Number(b.startAt); if (!startAt) return fail(res, 'حدد وقت البداية');
        const id = b.id && db.exams[b.id] ? b.id : uid(); const old = db.exams[id];
        if (old && db.attempts[id] && Object.keys(db.attempts[id]).length) return fail(res, 'مينفعش تعدل امتحان فيه طلاب بدأوا. اعمل نسخة جديدة.', 409);
        db.exams[id] = { id, title: clean(b.title), subject: clean(b.subject, 40), grade: b.grade === 'all' ? 'all' : Number(b.grade), startAt, windowMin: Math.max(1, Math.min(600, Number(b.windowMin) || 30)), secPerQ: Math.max(5, Math.min(300, Number(b.secPerQ) || 30)), questions: q, createdAt: now() };
        save(); return send(res, 200, pubExam(db.exams[id], true));
      }
      if ((m = p.match(/^\/api\/teacher\/exams\/(\w+)(?:\/(\w+))?$/))) {
        const e = db.exams[m[1]]; if (!e) return fail(res, 'مش موجود', 404);
        if (!m[2] && req.method === 'GET') return send(res, 200, pubExam(e, true));
        if (!m[2] && req.method === 'DELETE') { delete db.exams[e.id]; delete db.attempts[e.id]; save(); return send(res, 200, { ok: true }); }
        if (m[2] === 'live') return send(res, 200, board(e));
        if (m[2] === 'end' && req.method === 'POST') { e.endedAt = now(); for (const a of Object.values(db.attempts[e.id] || {})) { if (!a.done) { if (a.servedAt != null) voidCurrent(a, e, 'ended'); finish(a); } } save(); broadcast(); return send(res, 200, { ok: true }); }
        if (m[2] === 'csv') {
          const bd = board(e); const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
          const lines = [['الترتيب', 'الاسم', 'الصف', 'تليفون الطالب', 'تليفون ولي الأمر', 'الدرجة', 'صح', 'غلط', 'خرج/لغيت', 'انتهى الوقت', 'متوسط زمن الإجابة (ث)'].map(q).join(',')]
            .concat(bd.rows.map(r => [r.rank, r.name, r.grade, r.phone, r.parentPhone, r.score, r.correct, r.wrong, r.voided, r.timeouts, (r.avgMs / 1000).toFixed(1)].map(q).join(',')));
          res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="results.csv"' }); return res.end('\ufeff' + lines.join('\r\n'));
        }
        if (m[2] === 'stats') {
          const as = Object.values(db.attempts[e.id] || {});
          return send(res, 200, e.questions.map((q, i) => { const xs = as.flatMap(a => a.answers.filter(x => x.q === i)); const c = xs.filter(x => x.status === 'correct'); return { text: q.text, attempts: xs.length, correctPct: xs.length ? Math.round(100 * c.length / xs.length) : 0, avgSec: c.length ? +(c.reduce((s, x) => s + x.ms, 0) / c.length / 1000).toFixed(1) : null }; }));
        }
      }
      if (p === '/api/teacher/stream') {
        const eid = u.searchParams.get('exam'); const e = db.exams[eid]; if (!e) return fail(res, 'مش موجود', 404);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        const c = { res, eid }; clients.add(c); res.write('data: ' + JSON.stringify(board(e)) + '\n\n');
        const hb = setInterval(() => res.write(': hb\n\n'), 15000); req.on('close', () => { clearInterval(hb); clients.delete(c); }); return;
      }
    }
    return fail(res, 'غير موجود', 404);
  } catch (err) { console.error(err); try { fail(res, 'خطأ في السيرفر', 500); } catch {} }
}).listen(PORT, () => console.log('Listening on', PORT));
setInterval(() => { for (const e of Object.values(db.exams)) if (clients.size) broadcast(); }, 5000);
