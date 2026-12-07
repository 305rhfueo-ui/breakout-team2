'use strict';
// 팀2 텔레그램 수신기 (Breakout_team2_bot) — 2026-12-07 사용자 요청
//   "DOCU 심층분석"        → 1팀 지우 심층분석 + 13팀 라온 티스토리 점검 글 → 링크 두 개로 답한다
//   "DOCU 매수할게"        → 다음 개장 시가 규칙 안내(시가 ≤ 횡보 고점 × (1+ADR)) → 개장 5분 뒤 실제 시가로 매수/보류 알림
//   "DOCU 취소"            → 매수 알림 취소
//   "어사이드로 로그인했어" → 못 올린 티스토리 글 다시 올리기
// 안전: 등록된 대화(TELEGRAM_CHAT_ID)에서 온 글만 · 티커는 정규식 통과분만 execFile 인자로 · 폴링 위치를 먼저 전진 · 주문은 하지 않는다(알림만).
// launchd com.breakout2.listen 이 상주시킨다. 상태(폴링 위치·매수 알림)는 공개 저장소가 아니라 캐시 폴더에 둔다.
process.env.TG_ALLOW = 'team2';   // notify 가 팀2 봇으로 보내고, 1팀 정기 알림 끄기(state/tg-mute)와 상관없이 보낸다
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFile, execFileSync } = require('child_process');
const { BT, ROOT, req } = require('./lib/shared');
const U = req('lib/util');
const cal = req('lib/market-calendar');
const { notify } = req('lib/notify');

const STATE = path.join(U.paths.cacheDir, 'team2-listen.json');
const SITE1 = 'https://305rhfueo-ui.github.io/breakout-team/';
const TK = /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USAGE = '사용법\n· DOCU 심층분석 — 지우 심층분석 + 티스토리 점검 글 링크\n· DOCU 매수할게 — 개장 시가로 살지 말지 알려 드림\n· DOCU 취소 — 매수·매도 알림 끝내기 (직접 다 팔았거나 안 샀을 때)\n· 어사이드로 로그인했어 — 못 올린 티스토리 글 다시 올리기';

function parse(text) {
  const s = String(text || '').trim().replace(/\s+/g, ' ');
  if (/로그인/.test(s)) return { kind: 'login' };
  const m = s.match(/^\$?([A-Za-z.-]{1,8})\s*(심층\s*분석|분석|매수\s*할게요?|살게요?|매수|취소|안\s*살게요?)[.!]?$/);
  if (!m || !TK.test(m[1].toUpperCase())) return { kind: 'usage' };
  const T = m[1].toUpperCase();
  return { kind: /분석/.test(m[2]) ? 'deep' : /취소|안/.test(m[2]) ? 'cancel' : 'buy', T };
}

// 매수 판정 — 블로그 규칙(2026-11-07, 2년 검증 2026-12-07): 다음 날 시가가 횡보 고점 + 1 ADR 을 넘으면 추격이라 사지 않는다
const capOf = (pivot, adr) => Math.round(pivot * (1 + adr / 100) * 100) / 100;
const decide = (open, b) => (open <= b.cap
  ? `✅ ${b.T} 시가 $${open} — 상한 $${b.cap} 안. 규칙상 매수 OK\n· 손절선 $${Math.round(open * (1 - b.adr / 100) * 100) / 100} (매수가 −${b.adr}%) — 종가가 이 아래로 마감하면 다음 날 매도\n· 비중 ${b.weightPct != null ? `자산의 ${b.weightPct}%` : '규칙상 없음(관망 종목)'}`
  : `⛔ ${b.T} 시가 $${open} — 상한 $${b.cap} 을 넘었습니다. 추격이라 오늘은 사지 않습니다.\n· 다시 횡보한 뒤 고점을 거래량과 함께 넘는 날을 기다립니다.`);

const etNow = (d = new Date()) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const g = (k) => f.find((x) => x.type === k).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: (+g('hour') % 24) * 60 + +g('minute') };
};
function nextOpenSession(now = new Date()) {
  const e = etNow(now);
  if (cal.isTradingDay(e.date) && e.min < 16 * 60) return e.date;
  let d = cal.addDays(e.date, 1); while (!cal.isTradingDay(d)) d = cal.addDays(d, 1);
  return d;
}
function openKst(session) {   // 그 장 09:30 ET 를 한국 시각으로 (서머타임 자동)
  const [y, m, d] = session.split('-').map(Number);
  for (const h of [13, 14]) { const t = new Date(Date.UTC(y, m - 1, d, h, 30)); const e = etNow(t); if (e.date === session && e.min === 570) return t.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }); }
  return `${session} 09:30 ET`;
}

const load = () => U.readJson(STATE, { offset: 0, buys: {} });
const save = (st) => U.writeJson(STATE, st);
function team2() {
  const sb = { window: {} }; vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data', 'team2.js'), 'utf8'), sb);
  return sb.window.TEAM2 || {};
}

async function buy(T, st) {
  const D = team2(), x = (D.signals || []).filter((s) => s.ticker === T).sort((a, b) => b.session.localeCompare(a.session))[0];
  if (!x) return notify(`ℹ️ ${T}: 팀2 돌파 신호 종목이 아니라 매수 시기를 계산할 수 없습니다. (팀2 신호 종목만 알려 드립니다)`);
  const cin = U.readJson(path.join(ROOT, 'state', 'chief-input.json'), { candidates: [] }), c = (cin.candidates || []).find((q) => q.ticker === T && cin.session === x.session);
  const pivot = x.base && x.base.pivot, ref = pivot || x.price, cap = capOf(ref, x.adr), plan = c && c.plan;
  const target = nextOpenSession();
  const late = cal.prevTradingDay(target) !== x.session;
  st.buys[T] = { T, target, cap, pivot: ref, adr: x.adr, catalyst: !!x.sa, weightPct: plan ? plan.weightPct : null, riskPct: plan ? plan.riskPct : null, signal: x.session, done: false };
  save(st);
  return notify([`🛒 ${T} 매수 계획 — ${openKst(target)} 개장 (미국 ${target})`,
    `· 시가가 $${cap} 이하 → 매수`, `· 시가가 $${cap} 초과 → 오늘은 안 삼 (추격 금지)`,
    `  상한 = ${pivot ? '횡보 고점' : '돌파일 종가'} $${ref} + 1 ADR ${x.adr}%`,
    `· 손절: 종가가 매수가 −${x.adr}% 아래로 마감하면 다음 날 매도`,
    plan ? `· 비중: 자산의 ${plan.weightPct}% (손실 허용 ${plan.riskPct}%${D.regime && !D.regime.green ? ' · 시장 빨간불' : ''})` : '· ⚠️ 규칙상 매수 계획이 없는 관망 종목입니다 (시장 빨간불 · ★ 아님)',
    late ? `· ⚠️ 돌파(${x.session}) 다음 날이 아닙니다 — 규칙은 다음 날 시가 기준이라 그만큼 늦은 매수입니다` : null,
    '개장 5분 뒤 실제 시가를 확인해 다시 알려 드립니다. 주문은 직접 하셔야 합니다.'].filter(Boolean).join('\n'));
}

// 개장 5분 뒤 시가 확인 — 한투 5분봉(실전 키는 시세만 읽는다. 주문 함수 없음)
async function checkOpens(st) {
  const e = etNow();
  for (const b of Object.values(st.buys)) {
    if (b.done) continue;
    if (e.date > b.target) { b.done = true; save(st); await notify(`⚠️ ${b.T}: ${b.target} 개장 시가를 확인하지 못했습니다 — 직접 확인해 주세요 (상한 $${b.cap})`); continue; }
    if (e.date !== b.target || e.min < 9 * 60 + 35) continue;
    let open = null;
    try {
      // 일봉은 개장 전에도 그날 봉(장전 거래)이 잡혀 시가가 틀린다(2026-12-07 실측) → 정규장 첫 5분봉(09:30)의 시가를 쓴다
      const r = await req('lib/kis').minuteBars(b.T, { nmin: 5, pages: 2, regularOnly: true });
      const bar = r.ok && r.bars.find((x) => x.date === b.target && x.hm === '0930');
      open = bar && bar.o > 0 ? bar.o : null;
    } catch (err) { open = null; }
    if (open == null) { if (e.min >= 10 * 60 + 30) { b.done = true; save(st); await notify(`⚠️ ${b.T}: 시가를 받지 못했습니다 — 직접 확인해 주세요. 시가 $${b.cap} 이하면 매수, 넘으면 보류`); } continue; }
    b.done = true; b.open = open;
    if (open <= b.cap) (st.pos = st.pos || {})[b.T] = { T: b.T, signal: b.signal, entryDate: b.target, adr: b.adr, catalyst: !!b.catalyst, weightPct: b.weightPct };   // 매수 OK → 매도 알림 시작
    save(st);
    await notify(decide(open, b) + (open <= b.cap ? '\n· 사셨다면 매일 장 마감 뒤 종가로 손절·매도를 판단해, 팔 날에만 다음 날 아침 알려 드립니다.' : ''));
  }
}

// 매수 뒤 매도 알림 — 모의투자와 같은 규칙(lib/paper.js step)을 그 종목 봉에 처음부터 다시 돌린다(상태를 쌓지 않아 틀어지지 않는다).
// 판단은 그날 종가, 실행은 다음 날 시가. 팔 일이 생긴 날에만 알린다. (2026-12-07 사용자: "매수 후 손절 익절 다 종가 기준으로 다음 날 알려 줘")
function exitPlan(pos, bars) {
  const { newPos, step } = require('./lib/paper');
  const i0 = bars.findIndex((b) => b.__d === pos.entryDate);
  if (i0 < 1) return null;
  const hi52 = Math.max(...bars.slice(Math.max(0, i0 - 252), i0).map((b) => b.h));
  let p = newPos({ ticker: pos.T, session: pos.signal, adr: pos.adr, weightPct: pos.weightPct || 0, hi52, catalyst: pos.catalyst }, bars[i0], 'adrClose');
  for (let k = i0; k < bars.length && p.open; k++) p = step(p, bars, k, pos.catalyst);
  return p;
}
const exitMsg = (pos, p, last) => {
  if (!p.open) return `🏁 ${pos.T} 규칙상 전부 정리됐습니다 — 매수 $${p.entry} · 최종 ${p.steps.map((x) => `${x.date} ${x.why}`).join(' → ')}. 알림을 끝냅니다.`;
  if (!p.pending) return `✅ ${pos.T} 종가 $${last.c} · 매수 $${p.entry} 대비 ${Math.round((last.c / p.entry - 1) * 1000) / 10}% · ${!p.s1 && !p.s20 ? `손절선 $${p.stop}` : '이동평균선 사다리 단계'} → 오늘은 할 일 없음 (보유 유지)`;
  const sell = p.pending.frac >= 1 ? '보유분 전부' : `보유분의 ${p.pending.frac < 0.5 ? '1/3' : '2/3'}`;
  return [`${/손절/.test(p.pending.why) ? '🔻' : '📤'} ${pos.T} — 오늘(${last.__d}) 종가 $${last.c}`, `→ 다음 장 시가에 ${sell} 매도`, `이유: ${p.pending.why}${/손절/.test(p.pending.why) ? ` (손절선 $${p.stop})` : ''}`, `매수 $${p.entry} 대비 ${Math.round((last.c / p.entry - 1) * 1000) / 10}% · 남은 양 ${Math.round(p.left * 100)}%`].join('\n');
};
async function checkExits(st) {
  const e = etNow();
  if (!cal.isTradingDay(e.date) || e.min < 16 * 60 + 15 || st.exitDay === e.date) return;
  st.exitDay = e.date; save(st);
  const held = Object.values(st.pos || {}); if (!held.length) return;
  const lines = [`📋 보유 종목 아침 보고 — 미국 ${e.date} 장 마감 기준 (종가로 판단 → 다음 장 시가 실행)`];
  for (const pos of held) {
    let bars = null;
    try { const r = await req('lib/kis').dailyBars(pos.T, { pages: 3 }); bars = r.ok ? r.bars.map((b) => ({ ...b, __d: etNow(new Date(b.t)).date })).filter((b) => b.__d <= e.date) : null; } catch (err) { bars = null; }
    if (!bars || bars[bars.length - 1].__d !== e.date) { lines.push(`⚠️ ${pos.T}: 종가를 받지 못해 판단 못 함 — 손절선(매수가 −${pos.adr}%)을 직접 확인해 주세요`); continue; }
    const p = exitPlan(pos, bars), msg = p && exitMsg(pos, p, bars[bars.length - 1]);
    if (p && !p.open) delete st.pos[pos.T];
    save(st);
    if (msg) lines.push('', msg);
  }
  await notify(lines.join('\n'));
  // 보유 종목 소식 — 1팀 보유 소식 에이전트(뉴스·CNBC·8-K 공시·국내 증권사 리포트 + 한 줄 요약)를 팀2 종목으로 부른다
  try {
    await req('holdings-watch').run({ list: held.filter((x) => st.pos[x.T]).map((x) => ({ ticker: x.T, side: 'long' })), seenFile: path.join(U.paths.cacheDir, 'team2-holdings-seen.json'), board: false, publish: false, force: true });
  } catch (err) { await notify(`⚠️ 보유 종목 소식을 모으지 못했습니다 (${String(err.message).slice(0, 100)})`); }
}

const busy = () => { try { return execFileSync('pgrep', ['-f', 'run-ondemand.sh|run-claude-job.sh|run-breakout.js|deploy/run-job.sh|checklist-watch.js']).toString().trim().length > 0; } catch (e) { return false; } };
const queue = []; let running = false;
async function drain() {
  if (running) return; running = true;
  try { while (queue.length) { const T = queue.shift(); while (busy()) await sleep(60e3); await deep(T); } } finally { running = false; }
}
async function deep(T) {
  await new Promise((res) => execFile('bash', [path.join(BT, 'deploy/macmini/run-ondemand.sh'), T], { cwd: BT, env: { ...process.env, ONDEMAND_QUIET: '1' }, timeout: 30 * 60e3, maxBuffer: 1e7 }, () => res()));
  const day = U.today(), PO = req('prepare-ondemand');
  const rec = U.readJson(path.join(PO.dirOf(day), `${PO.tagOf(T)}-final.json`), null);
  if (!rec) return notify(`❌ ${T} 심층분석이 끝나지 못했습니다 — 잠시 뒤 "${T} 심층분석"을 다시 보내 주세요.`);
  const head = `🔎 ${T}${rec.nameKo ? ` (${rec.nameKo})` : ''} 심층분석 — 지우 판정: ${rec.verdict}\n${String(rec.verdictLine || '').slice(0, 200)}`;
  const site = `📊 브레이크아웃팀 심층분석: ${SITE1}#tk=${encodeURIComponent(T)}`, tail = '판단 보조이며 최종 결정은 사장님입니다.';
  const CW = req('checklist-watch'), sc = CW.screen(day), x = sc.ok && sc.items.find((i) => i.ticker === T);
  if (!x) return notify([head, site, '📝 티스토리 점검 글: 직전 장에 횡보 고점을 돌파한 종목만 씁니다 — 이 종목은 해당 없음', tail].join('\n'));
  const r = await CW.writeAndPublish(x, { sc, text: [head, '📝 티스토리 점검 글: {{URL}}', site, tail].join('\n') });
  if (r.queued) return notify([head, site, '📝 티스토리 글은 써 두었습니다 — 로그인되면 올리고 링크를 보내 드립니다', tail].join('\n'));
  if (!r.ok) return notify([head, site, `⚠️ 티스토리 글은 올리지 못했습니다 — ${String(r.error).slice(0, 150)}`, tail].join('\n'));
}

async function handle(text, st) {
  const c = parse(text);
  if (c.kind === 'usage') return notify(USAGE);
  if (c.kind === 'login') { await notify('🔁 못 올린 티스토리 글을 다시 올립니다.'); return execFile('node', [path.join(BT, 'scripts/lib/tistory.js'), 'retry'], { cwd: BT, env: process.env, timeout: 15 * 60e3 }, () => {}); }
  if (c.kind === 'cancel') { const had = !!(st.buys[c.T] || (st.pos || {})[c.T]); delete st.buys[c.T]; if (st.pos) delete st.pos[c.T]; save(st); return notify(had ? `🗑 ${c.T} 매수·매도 알림을 끝냈습니다.` : `${c.T}: 걸어 둔 알림이 없습니다.`); }
  if (c.kind === 'buy') return buy(c.T, st);
  queue.push(c.T);
  await notify(`🔎 ${c.T} 심층분석을 시작합니다 — 지우 분석 약 15분 + 티스토리 글${busy() || running ? ' (다른 작업이 끝나면 바로)' : ''}.`);
  drain();
}

async function main() {
  U.loadEnv();
  const TOKEN = process.env.TEAM2_TELEGRAM_TOKEN, CHAT = String(process.env.TELEGRAM_CHAT_ID || '');
  if (!TOKEN || !CHAT) { U.say('WARN', '팀2 봇 토큰 또는 대화 번호 없음 — 종료'); process.exit(1); }
  const api = async (method, body) => { try { return await (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(70e3) })).json(); } catch (e) { return { ok: false, error: e.message }; } };
  const st = load();
  U.say('T2', '팀2 수신기 시작');
  for (;;) {
    const r = await api('getUpdates', { offset: st.offset, timeout: 50, allowed_updates: ['message'] });
    if (r.ok) for (const u of r.result) {
      st.offset = u.update_id + 1; save(st);   // 먼저 전진 — 한 메시지가 죽여도 재시작 뒤 같은 일을 또 하지 않는다
      const m = u.message;
      if (!m || String(m.chat && m.chat.id) !== CHAT) continue;
      try { await handle(m.text, st); } catch (e) { U.say('ERROR', e.stack || e.message); }
    } else await sleep(5000);
    try { await checkOpens(st); await checkExits(st); } catch (e) { U.say('ERROR', e.stack || e.message); }
  }
}

module.exports = { parse, capOf, decide, nextOpenSession, exitPlan, exitMsg };
if (require.main === module) main();
