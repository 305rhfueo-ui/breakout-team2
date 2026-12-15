'use strict';
// node tests/listen.test.js — 팀2 봇 명령 해석 · 시가 상한 판정
const assert = require('assert');
const { parse, capOf, decide } = require('../scripts/listen');
let pass = 0, fail = 0;
const ok = (n, f) => { try { f(); console.log('  ✅ ' + n); pass++; } catch (e) { console.log('  ❌ ' + n + '\n     ' + e.message); fail++; } };
ok('명령 해석', () => {
  assert.deepStrictEqual(parse('DOCU 심층분석'), { kind: 'deep', T: 'DOCU' });
  assert.deepStrictEqual(parse('docu 매수할게'), { kind: 'buy', T: 'DOCU' });
  assert.deepStrictEqual(parse('BRK.B 살게'), { kind: 'buy', T: 'BRK.B' });
  assert.deepStrictEqual(parse('DOCU 취소'), { kind: 'cancel', T: 'DOCU' });
  assert.strictEqual(parse('어사이드로 로그인했어').kind, 'login');
  assert.strictEqual(parse('rm -rf / 심층분석').kind, 'usage');
  assert.strictEqual(parse('안녕').kind, 'usage');
});
ok('시가 상한 = 횡보 고점 × (1+ADR) · 넘으면 보류', () => {
  assert.strictEqual(capOf(85.9, 4.17), 89.48);   // DOCU 2026-12-04 — 라온 화면의 cap 과 같다
  const b = { T: 'DOCU', cap: 89.48, adr: 4.17, weightPct: 12 };
  assert.ok(decide(89.48, b).startsWith('✅'));
  assert.ok(decide(89.49, b).startsWith('⛔'));
  assert.ok(decide(88, b).includes('$84.33'));
});
ok('매도 알림: 팔 날만 알리고 손절선을 적는다', () => {
  const { exitMsg } = require('../scripts/listen');
  const pos = { T: 'DOCU' }, last = { __d: '2026-12-09', c: 84.1 };
  assert.ok(exitMsg(pos, { open: true, entry: 88, stop: 84.33, left: 1, pending: null }, last).includes('할 일 없음'));
  const m = exitMsg(pos, { open: true, entry: 88, stop: 84.33, left: 1, pending: { frac: 1, why: '손절(ADR 종가)' } }, last);
  assert.ok(m.includes('보유분 전부') && m.includes('$84.33'));
});
console.log(`listen: ${pass} 통과 · ${fail} 실패`); if (fail) process.exit(1);

// 체결 기록 명령 (2026-12-09)
{
  const { parse: P } = require('../scripts/listen');
  const A = require('assert');
  A.deepStrictEqual(P('DOCU 88.25 10주 샀어'), { kind: 'fill', T: 'DOCU', px: 88.25, qty: 10 });
  A.deepStrictEqual(P('docu $88.25에 10주'), { kind: 'fill', T: 'DOCU', px: 88.25, qty: 10 });
  A.deepStrictEqual(P('DOCU 88달러 3주 매수했어'), { kind: 'fill', T: 'DOCU', px: 88, qty: 3 });
  A.strictEqual(P('DOCU 0 10주').kind, 'usage');
  A.deepStrictEqual(P('DOCU 매수할게'), { kind: 'buy', T: 'DOCU' });
  console.log('fill parse ok');
}
