// Exam platform for Mr. Ehab Masry, Cloudflare Workers version.
// One Durable Object (SQLite storage) holds all data. Static page comes from ./public.
import { DurableObject } from 'cloudflare:workers';

const PING_GAP = 15000, GRACE = 1500;
const now = () => Date.now();
const randInt = (lo, hi) => { // [lo, hi)
  const n = hi - lo, max = Math.floor(0x100000000 / n) * n; const b = new Uint32Array(1);
  do { crypto.getRandomValues(b); } while (b[0] >= max); return lo + (b[0] % n);
};
const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, '0')).join('');
const uid = () => hex(6);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = randInt(0, i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const digits = s => String(s || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/\D/g, '');
const normPhone = p => { p = String(p || ''); if (p.startsWith('0020')) p = p.slice(4); else if (p.startsWith('20') && p.length === 12) p = p.slice(2); if (/^1[0125]\d{8}$/.test(p)) p = '0' + p; return /^01[0125]\d{8}$/.test(p) ? p : ''; };
const validPhone = p => /^0?1[0125]\d{8}$/.test(p) || /^20?1[0125]\d{8}$/.test(p) || (p.length >= 10 && p.length <= 13);
const clean = (s, n = 80) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);
const json = (obj, code = 200, extra = {}) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const fail = (msg, code = 400) => json({ error: msg }, code);
const safeEq = (a, b) => { a = String(a); b = String(b); if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

export default {
  async fetch(request, env) {
    const stub = env.EXAMS.get(env.EXAMS.idFromName('main'));
    return stub.handle(request);
  },
};

export class ExamDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rate = {}; this.dirty = new Set();
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const s = ctx.storage;
      this.students = (await s.get('students')) || {};
      this.exams = (await s.get('exams')) || {};
      this.tokens = (await s.get('tokens')) || [];
      this.attempts = {};
      for (const [k, v] of await s.list({ prefix: 'attempts:' })) this.attempts[k.slice(9)] = v;
    });
  }
  mark(k) { this.dirty.add(k); }
  async flush() {
    if (!this.dirty.size) return; const o = {};
    for (const k of this.dirty) { if (k === 'students') o[k] = this.students; else if (k === 'exams') o[k] = this.exams; else if (k === 'tokens') o[k] = this.tokens; else if (k.startsWith('attempts:')) o[k] = this.attempts[k.slice(9)] || {}; }
    this.dirty.clear(); await this.ctx.storage.put(o);
  }
  limited(key, max, ms) { const t = now(); const l = (this.rate[key] = (this.rate[key] || []).filter(x => t - x < ms)); if (l.length >= max) return true; l.push(t); return false; }

  examStatus(e, t = now()) { if (e.endedAt) return 'closed'; if (t < e.startAt) return 'upcoming'; if (t > e.startAt + e.windowMin * 60000) return 'closed'; return 'open'; }
  att(eid, code) { return (this.attempts[eid] || {})[code]; }
  advance(a, e) { a.cur++; a.servedAt = null; if (a.cur >= a.order.length) this.finish(a); this.mark('attempts:' + e.id); }
  finish(a) { a.done = true; a.finishedAt = a.finishedAt || now(); }
  voidCurrent(a, e, why) {
    if (a.done || a.servedAt == null) return false;
    a.answers.push({ q: a.order[a.cur], status: 'void', pts: 0, ms: 0, why }); a.violations = (a.violations || 0) + 1;
    this.advance(a, e); return true;
  }
  sweep(a, e) {
    const t = now();
    while (!a.done && a.servedAt != null) {
      const limit = e.secPerQ * 1000;
      if (t - a.servedAt > limit + GRACE) {
        if (t - (a.lastPing || 0) > PING_GAP + limit) this.voidCurrent(a, e, 'left');
        else { a.answers.push({ q: a.order[a.cur], status: 'timeout', pts: 0, ms: limit }); this.advance(a, e); }
      } else if (t - (a.lastPing || a.servedAt) > PING_GAP) this.voidCurrent(a, e, 'left');
      else break;
    }
  }
  score(a) { return a.answers.reduce((s, x) => s + x.pts, 0); }
  pubExam(e, teacher) {
    const o = { id: e.id, title: e.title, subject: e.subject, grade: e.grade, startAt: e.startAt, windowMin: e.windowMin, secPerQ: e.secPerQ,
      count: e.questions.length, maxPoints: e.questions.reduce((s, q) => s + q.points, 0), status: this.examStatus(e), endedAt: e.endedAt || null };
    if (teacher) o.questions = e.questions; return o;
  }
  board(e) {
    const rows = Object.entries(this.attempts[e.id] || {}).map(([code, a]) => {
      this.sweep(a, e); const s = this.students[code] || {};
      const c = st => a.answers.filter(x => x.status === st).length; const totalMs = a.answers.reduce((m, x) => m + (x.ms || 0), 0);
      return { code, name: s.name, phone: s.phone, parentPhone: s.parentPhone, grade: s.grade, score: this.score(a), answered: a.answers.length,
        correct: c('correct'), wrong: c('wrong'), voided: c('void'), timeouts: c('timeout'), done: a.done, avgMs: a.answers.length ? Math.round(totalMs / a.answers.length) : 0,
        online: !a.done && now() - (a.lastPing || 0) < PING_GAP, violations: a.violations || 0 };
    });
    rows.sort((x, y) => y.score - x.score || x.avgMs - y.avgMs); rows.forEach((r, i) => r.rank = i + 1);
    return { exam: this.pubExam(e, true), status: this.examStatus(e), total: e.questions.length, registered: Object.values(this.students).filter(s => e.grade === 'all' || s.grade == e.grade).length, rows };
  }

  async handle(req) { await this.ready; try { const r = await this.route(req); await this.flush(); return r; } catch (err) { console.error(err); return fail('خطأ في السيرفر', 500); } }

  async route(req) {
    const env = this.env; const u = new URL(req.url); const p = u.pathname; const ip = req.headers.get('cf-connecting-ip') || 'x';
    const teacherPass = env.TEACHER_PASS;
    let b = {}; if (req.method === 'POST' || req.method === 'PUT') { try { b = await req.json(); } catch { b = {}; } }
    let m;
    if (p === '/api/register' && req.method === 'POST') {
      if (this.limited('reg' + ip, 30, 600000)) return fail('محاولات كتير، جرب بعد شوية', 429);
      const name = clean(b.name), phone = normPhone(digits(b.phone)), parentPhone = normPhone(digits(b.parentPhone)), grade = Number(b.grade);
      if (name.split(/\s+/).length < 2) return fail('اكتب الاسم ثنائي على الأقل');
      if (![4, 5, 6].includes(grade)) return fail('اختار الصف');
      if (!phone) return fail('رقم تليفونك لازم يكون رقم موبايل مصري من 11 رقم، يبدأ بـ 010 أو 011 أو 012 أو 015');
      if (!parentPhone) return fail('رقم ولي الأمر لازم يكون موبايل مصري من 11 رقم، يبدأ بـ 010 أو 011 أو 012 أو 015');
      if (Object.values(this.students).find(s => s.phone === phone)) return fail('الرقم ده مسجل قبل كده. ادخل بالكود بتاعك، ولو ضاع منك كلم الأستاذ إيهاب.', 409);
      let code; do { code = String(randInt(100000, 1000000)); } while (this.students[code]);
      this.students[code] = { code, name, phone, parentPhone, grade, createdAt: now() }; this.mark('students');
      return json({ code, name, parentPhone });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (this.limited('login' + ip, 40, 600000)) return fail('محاولات كتير، جرب بعد شوية', 429);
      const code = digits(b.code); const s = this.students[code]; if (!s) return fail('الكود غلط', 404);
      return json({ code, name: s.name, grade: s.grade });
    }
    if (p === '/api/teacher/login' && req.method === 'POST') {
      if (!teacherPass) return fail('كلمة سر الأستاذ مش متظبطة على السيرفر', 500);
      if (this.limited('tl' + ip, 10, 600000)) return fail('محاولات كتير، جرب بعد شوية', 429);
      if (!safeEq(b.password ?? '', teacherPass)) return fail('كلمة السر غلط', 401);
      const t = hex(18); this.tokens.push(t); this.tokens = this.tokens.slice(-20); this.mark('tokens'); return json({ token: t });
    }
    const code = digits(req.headers.get('x-code') || u.searchParams.get('code'));
    if (p.startsWith('/api/student') || p.startsWith('/api/exam/')) {
      const s = this.students[code]; if (!s) return fail('سجل دخول الأول', 401);
      if (p === '/api/student/state') {
        const exams = Object.values(this.exams).filter(e => e.grade === 'all' || e.grade == s.grade).sort((x, y) => y.startAt - x.startAt).map(e => {
          const o = this.pubExam(e); const a = this.att(e.id, code);
          if (a) { this.sweep(a, e); o.attempt = { done: a.done, score: this.score(a), answered: a.answers.length }; if (a.done) { const bd = this.board(e); o.attempt.rank = (bd.rows.find(r => r.code === code) || {}).rank; o.attempt.of = bd.rows.length; } }
          return o; });
        return json({ student: { name: s.name, code: s.code, grade: s.grade }, now: now(), exams });
      }
      if ((m = p.match(/^\/api\/exam\/(\w+)\/(\w+)$/))) {
        const e = this.exams[m[1]]; if (!e) return fail('الامتحان مش موجود', 404);
        if (!(e.grade === 'all' || e.grade == s.grade)) return fail('الامتحان ده لصف تاني', 403);
        let a = this.att(e.id, code); const act = m[2];
        if (act === 'start' && req.method === 'POST') {
          if (!a) {
            const st = this.examStatus(e); if (st !== 'open') return fail(st === 'upcoming' ? 'الامتحان لسه ماجاش وقته' : 'الامتحان خلص', 403);
            const order = shuffle(e.questions.map((_, i) => i)); const optOrder = {}; e.questions.forEach((q, i) => optOrder[i] = shuffle(q.options.map((_, j) => j)));
            a = (this.attempts[e.id] = this.attempts[e.id] || {})[code] = { order, optOrder, cur: 0, servedAt: null, answers: [], done: false, startedAt: now(), lastPing: now(), violations: 0 };
          }
          a.lastPing = now(); this.sweep(a, e); this.mark('attempts:' + e.id); return json({ ok: true, done: a.done });
        }
        if (!a) return fail('ابدأ الامتحان الأول', 409);
        this.sweep(a, e);
        if (act === 'ping') { a.lastPing = now(); return json({ ok: true, done: a.done }); }
        if (act === 'leave') { const v = this.voidCurrent(a, e, 'left'); return json({ voided: v, done: a.done }); }
        if (act === 'question') {
          a.lastPing = now(); if (a.done) return json({ done: true });
          const qi = a.order[a.cur], q = e.questions[qi]; if (a.servedAt == null) a.servedAt = now(); this.mark('attempts:' + e.id);
          const limit = e.secPerQ * 1000;
          return json({ index: a.cur + 1, total: a.order.length, text: q.text, points: q.points, options: a.optOrder[qi].map(j => q.options[j]), limitMs: limit, remainingMs: Math.max(0, limit - (now() - a.servedAt)), score: this.score(a) });
        }
        if (act === 'answer' && req.method === 'POST') {
          if (a.done) return json({ done: true, score: this.score(a) });
          if (a.servedAt == null) return fail('مفيش سؤال مفتوح', 409);
          const qi = a.order[a.cur], q = e.questions[qi], limit = e.secPerQ * 1000, ms = now() - a.servedAt, choice = Number(b.choice); let r1;
          if (ms > limit + GRACE) r1 = { status: 'timeout', pts: 0 };
          else if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return fail('اختيار غلط');
          else if (a.optOrder[qi][choice] === q.correct) { const f = 0.5 + 0.5 * (1 - Math.min(ms, limit) / limit); r1 = { status: 'correct', pts: Math.round(q.points * f) }; }
          else r1 = { status: 'wrong', pts: 0 };
          a.answers.push({ q: qi, status: r1.status, pts: r1.pts, ms: Math.min(ms, limit) }); this.advance(a, e); a.lastPing = now();
          return json({ result: r1.status, pts: r1.pts, score: this.score(a), done: a.done });
        }
        if (act === 'result') {
          if (!a.done) return fail('لسه ماخلصتش', 409);
          const bd = this.board(e); const r = bd.rows.find(x => x.code === code);
          return json({ score: this.score(a), max: this.pubExam(e).maxPoints, rank: r.rank, of: bd.rows.length, correct: r.correct, wrong: r.wrong, voided: r.voided, timeouts: r.timeouts, total: e.questions.length });
        }
      }
      return fail('غير موجود', 404);
    }
    if (p.startsWith('/api/teacher')) {
      const tok = req.headers.get('x-teacher') || u.searchParams.get('token');
      if (!this.tokens.includes(tok)) return fail('سجل دخول المدرس', 401);
      if (p === '/api/teacher/overview') return json({ students: Object.keys(this.students).length, exams: Object.values(this.exams).sort((x, y) => y.startAt - x.startAt).map(e => this.pubExam(e)) });
      if (p === '/api/teacher/students') return json(Object.values(this.students).sort((x, y) => y.createdAt - x.createdAt));
      if ((m = p.match(/^\/api\/teacher\/students\/(\d+)$/)) && req.method === 'DELETE') { delete this.students[m[1]]; this.mark('students'); for (const k in this.attempts) { if (this.attempts[k][m[1]]) { delete this.attempts[k][m[1]]; this.mark('attempts:' + k); } } return json({ ok: true }); }
      if (p === '/api/teacher/exams' && req.method === 'POST') {
        const q = (b.questions || []).map(q => ({ text: clean(q.text, 500), options: (q.options || []).map(o => clean(o, 200)).filter(Boolean), correct: Number(q.correct), points: Math.max(1, Math.min(1000, Number(q.points) || 1)) }));
        if (!clean(b.title)) return fail('اكتب عنوان الامتحان'); if (!q.length) return fail('ضيف سؤال واحد على الأقل');
        for (const [i, x] of q.entries()) { if (!x.text) return fail(`السؤال ${i + 1} فاضي`); if (x.options.length < 2) return fail(`السؤال ${i + 1} محتاج اختيارين على الأقل`); if (!(x.correct >= 0 && x.correct < x.options.length)) return fail(`حدد الإجابة الصحيحة للسؤال ${i + 1}`); }
        const startAt = Number(b.startAt); if (!startAt) return fail('حدد وقت البداية');
        const id = b.id && this.exams[b.id] ? b.id : uid();
        if (this.exams[id] && this.attempts[id] && Object.keys(this.attempts[id]).length) return fail('مينفعش تعدل امتحان فيه طلاب بدأوا. اعمل نسخة جديدة.', 409);
        this.exams[id] = { id, title: clean(b.title), subject: clean(b.subject, 40), grade: b.grade === 'all' ? 'all' : Number(b.grade), startAt, windowMin: Math.max(1, Math.min(600, Number(b.windowMin) || 30)), secPerQ: Math.max(5, Math.min(300, Number(b.secPerQ) || 30)), questions: q, createdAt: now() };
        this.mark('exams'); return json(this.pubExam(this.exams[id], true));
      }
      if ((m = p.match(/^\/api\/teacher\/exams\/(\w+)(?:\/(\w+))?$/))) {
        const e = this.exams[m[1]]; if (!e) return fail('مش موجود', 404);
        if (!m[2] && req.method === 'GET') return json(this.pubExam(e, true));
        if (!m[2] && req.method === 'DELETE') { delete this.exams[e.id]; delete this.attempts[e.id]; this.mark('exams'); await this.ctx.storage.delete('attempts:' + e.id); return json({ ok: true }); }
        if (m[2] === 'live') return json(this.board(e));
        if (m[2] === 'end' && req.method === 'POST') { e.endedAt = now(); this.mark('exams'); for (const a of Object.values(this.attempts[e.id] || {})) { if (!a.done) { if (a.servedAt != null) this.voidCurrent(a, e, 'ended'); this.finish(a); } } this.mark('attempts:' + e.id); return json({ ok: true }); }
        if (m[2] === 'csv') {
          const bd = this.board(e); const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
          const lines = [['الترتيب', 'الاسم', 'الصف', 'تليفون الطالب', 'تليفون ولي الأمر', 'الدرجة', 'صح', 'غلط', 'خرج/لغيت', 'انتهى الوقت', 'متوسط زمن الإجابة (ث)'].map(q).join(',')]
            .concat(bd.rows.map(r => [r.rank, r.name, r.grade, r.phone, r.parentPhone, r.score, r.correct, r.wrong, r.voided, r.timeouts, (r.avgMs / 1000).toFixed(1)].map(q).join(',')));
          return new Response('\ufeff' + lines.join('\r\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="results.csv"' } });
        }
        if (m[2] === 'stats') {
          const as = Object.values(this.attempts[e.id] || {});
          return json(e.questions.map((q, i) => { const xs = as.flatMap(a => a.answers.filter(x => x.q === i)); const c = xs.filter(x => x.status === 'correct'); return { text: q.text, attempts: xs.length, correctPct: xs.length ? Math.round(100 * c.length / xs.length) : 0, avgSec: c.length ? +(c.reduce((s, x) => s + x.ms, 0) / c.length / 1000).toFixed(1) : null }; }));
        }
      }
    }
    return fail('غير موجود', 404);
  }
        }
