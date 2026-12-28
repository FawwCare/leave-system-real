// 연차 갱신 기간 계산 테스트 (DB 연결 없음) / 실행: node tools/refactoring/test-leave-period.mjs
import fs from 'node:fs'; import vm from 'node:vm'; import path from 'node:path'; import assert from 'node:assert/strict'; import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ctx = { console }; ctx.window = ctx; vm.createContext(ctx);
for (const f of ['public/features/automation/staff-roster.js', 'public/services/textUtils.js', 'public/services/leavePeriod.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
const LP = ctx.LeavePeriod; let n = 0;
const plain = (v) => JSON.parse(JSON.stringify(v));
const eq = (name, a, b) => { assert.deepEqual(plain(a), b, name); n++; console.log('PASS ' + name); };
const user = (displayName, leaveTotal = 15) => ({ displayName, leaveTotal, approved: true });
const leave = (date, type = 1, status = 'approved', uid = 'u') => ({ uid, date, type, status });

const months = { '이동현': 2, '류재진': 2, '이지희': 1, '김동휘': 5, '나강현': 5, '문채이': 9, '장성진': 10, 'sungjin J': 10, '민홍': 10, 'Hong Min': 10 };
for (const [name, m] of Object.entries(months)) eq(`갱신월: ${name} ${m}월`, LP.resetMonthOf(user(name)), m);
eq('갱신월 없는 계정은 null', [LP.resetMonthOf(user('대장')), LP.resetMonthOf(user('외부인')), LP.resetMonthOf(null)], [null, null, null]);

eq('갱신 전날은 이전 연차', LP.periodOf('2027-01-31', 2), { start: '2026-02-01', end: '2027-02-01' });
eq('갱신 당일부터 새 연차', LP.periodOf('2027-02-01', 2), { start: '2027-02-01', end: '2028-02-01' });
eq('1월 갱신: 12/31 과 1/1 경계', [LP.periodOf('2026-12-31', 1).start, LP.periodOf('2027-01-01', 1).start], ['2026-01-01', '2027-01-01']);

const T = '2026-12-28';
const L = { a: leave('2026-01-20'), b: leave('2026-03-02', 2), c: leave('2027-01-29', 0.5, 'pending'), d: leave('2027-02-01'), e: leave('2027-02-02', 1, 'cancel_requested'), f: leave('2027-02-03', 1, 'rejected'), g: leave('2026-04-01', 1, 'approved', 'other') };
const s = LP.summary(user('류재진'), 'u', L, T);
eq('현재 연차: 지난 기간·갱신 후·반려·타인 제외', [s.current.used, s.current.remain], [2.5, 12.5]);
eq('갱신 후 연차: 갱신일 이후 휴가만 차감', [s.next.used, s.next.remain, s.next.period.start], [2, 13, '2027-02-01']);
const after = LP.summary(user('류재진'), 'u', L, '2027-02-01');
eq('갱신일이 되면 자동 초기화', [after.current.used, after.current.remain], [2, 13]);
const none = LP.summary(user('대장'), 'u', L, T);
eq('갱신월 없는 계정은 기존처럼 전체 합산', [none.current.used, none.next], [5.5, null]);
eq('갱신 후 표시 여부', ['2027-01-31', '2027-02-01', '2026-01-20'].map(d => LP.isAfterRenewal(user('이동현'), d, T)), [false, true, false]);
eq('갱신일에 걸친 기간 신청은 나눠서 차감', LP.previewDeduction(user('이동현'), 'u', L, ['2027-01-28', '2027-01-29', '2027-02-01'], 1, T).map(p => [p.period.start, p.days, p.before, p.after, p.afterRenewal]), [['2026-02-01', 2, 12.5, 10.5, false], ['2027-02-01', 1, 13, 12, true]]);
const bonus = LP.summary(user('류재진', 17), 'u', L, T);
eq('보상 연차 17일은 현재 기간만, 갱신 후는 15일', [bonus.current.total, bonus.next.total, bonus.next.remain], [17, 15, 13]);
eq('갱신일이 되면 17일 → 15일', LP.summary(user('류재진', 17), 'u', L, '2027-02-01').current.total, 15);
eq('이지희: 갱신 후 매년 17일', ['2026-12-31', '2027-01-01', '2028-01-01', '2035-01-01'].map(d => LP.summary(user('이지희', 15), 'u', {}, d).current.total), [15, 17, 17, 17]);
eq('갱신 시 총 연차: 이지희 17일, 나머지 15일', ['이지희', '이동현', '류재진', '김동휘', '나강현', '문채이', '장성진', '민홍'].map(x => LP.yearlyTotalOf(user(x))), [17, 15, 15, 15, 15, 15, 15, 15]);
eq('이지희: 갱신 전에도 갱신 후 잔여를 17일로 표시', LP.summary(user('이지희', 15), 'u', {}, T).next.remain, 17);
eq('이지희: 갱신 후 관리자가 수정하면 수정값 우선', LP.summary({ ...user('이지희', 18), leaveTotalPeriod: '2027-01-01' }, 'u', {}, '2027-03-01').current.total, 18);
const later = { ...user('류재진', 18), leaveTotalPeriod: '2027-02-01' };
eq('갱신 후 수정한 총 연차는 그 기간에만 적용', ['2027-01-31', '2027-02-01', '2028-02-01'].map(d => LP.summary(later, 'u', {}, d).current.total), [15, 18, 15]);
eq('갱신월 없는 계정은 설정한 총 연차 유지', LP.summary(user('대장', 17), 'u', {}, '2028-01-01').current.total, 17);
console.log(`\n${n}개 통과`);
