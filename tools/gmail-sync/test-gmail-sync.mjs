// gmail_sync_apps_script.js 를 가짜 Gmail·Firebase·Calendar·OpenAI 로 실행하는 특성화 테스트.
// 실행: node tools/gmail-sync/test-gmail-sync.mjs   (운영 서비스에 접속하지 않음)
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '../../gmail_sync_apps_script.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, msg) { if (cond) pass++; else { fail++; console.log('  ❌ ' + msg); } }
function eq(a, b, msg) { const ok = JSON.stringify(a) === JSON.stringify(b); if (!ok) console.log(`     기대 ${JSON.stringify(b)} / 실제 ${JSON.stringify(a)}`); check(ok, msg); }

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 가짜 환경 생성. gpt: (context) => result */
function makeEnv({ gpt, preTrips = {}, preExternal = {}, preCalendar = [] }) {
  const db = { businessTrips: structuredClone(preTrips), businessCommunications: {}, external_events: structuredClone(preExternal), leaves: {}, gmailSync: { processed: {} } };
  let seq = 0;
  const logs = [];
  const gptInputs = [];
  const resp = (c, t) => ({ getResponseCode: () => c, getContentText: () => t });
  const getPath = p => p.split('/').reduce((o, k) => (o == null ? undefined : o[k]), db);
  const setPath = (p, v) => { const ks = p.split('/'); let o = db; for (const k of ks.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; } if (v === null) delete o[ks.at(-1)]; else o[ks.at(-1)] = v; };

  const UrlFetchApp = { fetch(url, o = {}) {
    if (url.includes('openai')) { const ctx = JSON.parse(JSON.parse(o.payload).messages[1].content); gptInputs.push(ctx); const r = gpt(ctx); return resp(200, JSON.stringify({ choices: [{ message: { content: r === null ? 'not json' : JSON.stringify(r) } }] })); }
    const m = url.match(/firebaseio\.com\/(.+?)\.json/); const p = m[1]; const meth = (o.method || 'get').toLowerCase();
    if (meth === 'get') return resp(200, JSON.stringify(getPath(p) ?? null));
    if (meth === 'post') { const k = 'k' + (++seq); setPath(p + '/' + k, JSON.parse(o.payload)); return resp(200, JSON.stringify({ name: k })); }
    if (meth === 'patch') { const obj = JSON.parse(o.payload); for (const k of Object.keys(obj)) setPath(p + '/' + k, obj[k]); return resp(200, '{}'); }
    if (meth === 'delete') { setPath(p, null); return resp(200, 'null'); }
    throw new Error('unknown method ' + meth);
  } };

  // 캘린더
  const cal = [];
  let evSeq = 0;
  const mkEvent = (title, s, e, opt = {}) => {
    const ev = { id: 'ev' + (++evSeq) + '@google.com', title, s, e, desc: opt.description || '', loc: opt.location || '', deleted: false, color: '',
      getId() { return this.id; }, getTitle() { return this.title; }, setTitle(t) { this.title = t; }, getDescription() { return this.desc; }, setDescription(d) { this.desc = d; },
      getLocation() { return this.loc; }, setLocation(l) { this.loc = l; }, setAllDayDates(a, b) { this.s = a; this.e = b; }, deleteEvent() { this.deleted = true; },
      getStartTime() { return this.s; }, getEndTime() { return this.e; }, isAllDayEvent() { return true; }, isRecurringEvent() { return false; },
      getAllDayStartDate() { return this.s; }, getAllDayEndDate() { return this.e; }, getColor() { return this.color; }, setColor(c) { this.color = c; } };
    return ev;
  };
  preCalendar.forEach(c => cal.push(mkEvent(c.title, c.s, c.e, c)));
  const calendar = { getEvents(a, b) { return cal.filter(ev => !ev.deleted && ev.s < b && ev.e > a); }, createAllDayEvent(t, s, e, o) { const ev = mkEvent(t, s, e, o); cal.push(ev); return ev; }, getEventById(id) { return cal.find(ev => ev.id === id && !ev.deleted) || null; } };

  // Gmail
  const threads = [];
  let msgSeq = 0;
  function addThread({ id, label = '1. 텔러스헬스/홍길동', messages }) {
    const th = { id, msgs: [], getId() { return id; }, getLabels() { return [{ getName: () => label }]; }, getMessages() { return this.msgs; } };
    messages.forEach(body => addMessage(th, body));
    threads.push(th); return th;
  }
  function addMessage(th, body) {
    const m = { id: 'm' + (++msgSeq), body, starred: false, isStarred() { return this.starred; }, star() { this.starred = true; }, unstar() { this.starred = false; }, getId() { return this.id; }, getSubject() { return '출장 문의'; }, getPlainBody() { return this.body; }, getDate() { return new Date(2026, 11, 1, 9, 0); }, getFrom() { return 'client@example.com'; }, getThread() { return th; } };
    th.msgs.push(m); return m;
  }

  const ctx = {
    console: { log(m) { logs.push(String(m)); } }, Logger: { log(m) { logs.push(String(m)); } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'secret' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    GmailApp: { getUserLabels: () => [{ getName: () => '1. 텔러스헬스/홍길동' }], search: () => threads.slice() },
    UrlFetchApp,
    CalendarApp: { getCalendarsByName: () => [calendar], getDefaultCalendar: () => calendar, EventColor: { GRAY: '8' } },
    Utilities: { formatDate: (d, tz, f) => f === 'yyyy-MM-dd' ? ymd(d) : f === 'HH:mm' ? '09:00' : f === 'yyyyMMdd' ? ymd(d).replace(/-/g, '') : ymd(d) + ' 09:00' },
    Date, JSON, Object, Array, parseInt, Math, String, RegExp, Number, encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, db, cal, logs, gptInputs, addThread, addMessage, run: () => ctx.autoRegisterTripsWithChatGPT(),
    trips: () => Object.values(db.businessTrips).map(t => `${t.name}|${t.startDate}|${t.status}`),
    events: () => cal.filter(e => !e.deleted).map(e => `${e.title} @${ymd(e.s)}`),
    external: () => Object.keys(db.external_events) };
}

const trip = (id, action, name, date, status, extra = {}) => ({ id, action, name, startDate: date, endDate: date, assignee: '홍길동', contact: '', address: '동대문구청', requiredPersonnel: 1, requiredGender: 'any', status, ...extra });
const T = (...trips) => ({ message_type: 'trip', trips });

console.log('\n[1] 신규 확정 메일 → DB 1건, 캘린더 1건, calendarEventId 저장');
{
  const env = makeEnv({ gpt: () => T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '확정')) });
  env.addThread({ id: 'T1', messages: ['12/10 방문 확정합니다'] });
  env.run();
  eq(env.trips(), ['동대문구청 피지컬 상담실|2026-12-10|확정'], 'DB 1건');
  eq(env.events(), ['[확정] 동대문구청 피지컬 상담실 @2026-12-10'], '캘린더 1건');
  const t = Object.values(env.db.businessTrips)[0];
  check(t.calendarEventId === env.cal[0].id, 'calendarEventId 저장됨');
  check(t.id === 'k1' && t.sourceThreadId === 'T1', 'id/sourceThreadId 기록');
  check(!!env.db.gmailSync.processed.m1 && env.db.gmailSync.processed.m1.threadId === 'T1', '처리 표식 기록');
}

console.log('\n[2] 답장에서 GPT가 (잘못) 다른 장소명으로 create 반환 → 백스톱으로 update, 중복 0');
{
  let n = 0;
  const env = makeEnv({ gpt: () => (++n === 1) ? T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '확정'))
    : T(trip(null, 'create', '찾아가는 건강상담(동대문)', '2026-12-10', '확정', { address: '서울 동대문구 천호대로 145', assignee: '홍길동, 김철수' })) });
  env.addThread({ id: 'T1', messages: ['12/10 방문 확정', '네 감사합니다'] });
  env.run();
  check(env.trips().length === 1, 'DB 1건 (중복 없음)');
  eq(env.events(), ['[확정] 찾아가는 건강상담(동대문) @2026-12-10'], '캘린더 1건, 제목은 최신 이름');
  check(env.gptInputs[1].registered_trips.length === 1 && env.gptInputs[1].registered_trips[0].id === 'k1', '2번째 분석에 등록 일정(id) 전달됨');
  check(env.gptInputs[1].thread.filter(m => m.is_new).length === 1 && env.gptInputs[1].thread[1].is_new, 'is_new 는 새 메일에만');
}

console.log('\n[3] 후보 2개(조율중) → "12/11로 확정" 답장: update t2 확정 + cancel t1');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '조율중'), trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-11', '조율중'))
    : T(trip(c.registered_trips.find(r => r.startDate === '2026-12-11').id, 'update', '동대문구청 피지컬 상담실', '2026-12-11', '확정'), trip(c.registered_trips.find(r => r.startDate === '2026-12-10').id, 'cancel', '동대문구청 피지컬 상담실', '2026-12-10', '조율중')) });
  env.addThread({ id: 'T1', messages: ['12/10, 12/11 중 가능한 날?', '12/11로 확정합니다'] });
  env.run();
  eq(env.trips(), ['동대문구청 피지컬 상담실|2026-12-11|확정'], '12/11 만 확정으로 남음');
  eq(env.events(), ['[확정] 동대문구청 피지컬 상담실 @2026-12-11'], '조율중→확정 시 캘린더 생성됨');
  eq(env.external(), ['ev1'], 'external_events 키가 REST ID 형식');
}

console.log('\n[4] 후보 2개 → GPT가 cancel 을 빠뜨림 → AUTO_CANCEL 백스톱');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '조율중'), trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-11', '조율중'))
    : T(trip(c.registered_trips.find(r => r.startDate === '2026-12-11').id, 'update', '동대문구청 피지컬 상담실', '2026-12-11', '확정')) });
  env.addThread({ id: 'T1', messages: ['후보', '12/11 확정'] });
  env.run();
  eq(env.trips(), ['동대문구청 피지컬 상담실|2026-12-11|확정'], '잔여 후보 자동 삭제');
}

console.log('\n[5] 확정 후 날짜 변경 → 같은 캘린더 일정이 옮겨짐 (새로 안 만듦)');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '확정'))
    : T(trip(c.registered_trips[0].id, 'update', '동대문구청 상담', '2026-12-12', '확정')) });
  env.addThread({ id: 'T1', messages: ['12/10 확정', '12/12로 변경 부탁드립니다'] });
  env.run();
  eq(env.trips(), ['동대문구청 상담|2026-12-12|확정'], 'DB 날짜 변경');
  eq(env.events(), ['[확정] 동대문구청 상담 @2026-12-12'], '캘린더 1건, 날짜 변경');
  check(env.cal.length === 1, '캘린더 일정 객체 총 1개(새로 만들지 않음)');
}

console.log('\n[6] 확정(1차 실행) → 취소 답장(2차 실행): DB·캘린더·앱(external_events) 모두 삭제');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청 피지컬 상담실', '2026-12-10', '확정'))
    : T(trip(c.registered_trips[0].id, 'cancel', '동대문구청 피지컬 상담실', '2026-12-10', '확정')) });
  const th = env.addThread({ id: 'T1', messages: ['12/10 확정'] });
  env.run();
  eq(env.external(), ['ev1'], '1차 실행 후 앱에 일정 있음');
  env.db.external_events.ev1.assignee = '김철수'; env.db.external_events.ev1.status = 'doing';
  env.addMessage(th, '죄송하지만 취소합니다');
  env.run();
  eq(env.trips(), [], 'DB 삭제');
  eq(env.events(), [], '캘린더 삭제');
  eq(env.external(), [], '앱 external_events 에서도 삭제 (예전엔 남았음)');
}

console.log('\n[7] external_events: 앱에서 바꾼 담당자/상태 보존, 옛 _google_com 키 정리, 조회 범위 밖 항목은 유지');
{
  const env = makeEnv({ gpt: () => ({ message_type: 'ignore', trips: [] }),
    preCalendar: [{ title: '수동 일정', s: new Date(2026, 11, 20), e: new Date(2026, 11, 21) }],
    preExternal: { ev1: { id: 'ev1', title: '수동 일정', startDate: '2026-12-20', dueDate: '2026-12-20', assignee: '김철수', status: 'doing', priority: 'high' },
                   ev1_google_com: { id: 'ev1_google_com', title: '수동 일정', startDate: '2026-12-20', dueDate: '2026-12-20' },
                   old1: { id: 'old1', title: '아주 옛날 일정', startDate: '2020-01-01', dueDate: '2020-01-01' } } });
  env.run();
  eq(env.external().sort(), ['ev1', 'old1'], '_google_com 중복 키 삭제, 범위 밖 항목 유지');
  const e = env.db.external_events.ev1;
  check(e.assignee === '김철수' && e.status === 'doing' && e.priority === 'high', '앱 관리 필드 보존');
  check(e.title === '수동 일정' && e.isExternal === true, '구글 필드 갱신');
}

console.log('\n[8] 소통 메일 → businessCommunications 등록, 일정 없음');
{
  const env = makeEnv({ gpt: () => ({ message_type: 'communication', communication: { summary: '보고서 사인 요청 건입니다.', category: '업무보고', sender: '박지영' }, trips: [] }) });
  env.addThread({ id: 'T1', messages: ['보고서 첨부드립니다'] });
  env.run();
  const comms = Object.values(env.db.businessCommunications);
  check(comms.length === 1 && comms[0].summary === '보고서 사인 요청 건입니다.' && comms[0].id === 'k1', '소통 1건');
  eq(env.trips(), [], '일정 없음');
}

console.log('\n[9] ChatGPT 응답 실패 → 표식 남기지 않음 (다음 실행에 재시도), 성공하면 처리');
{
  let n = 0;
  const env = makeEnv({ gpt: () => (++n === 1) ? null : T(trip(null, 'create', '동대문구청', '2026-12-10', '확정')) });
  const th = env.addThread({ id: 'T1', messages: ['12/10 확정'] });
  env.run();
  check(!th.msgs[0].starred && !env.db.gmailSync.processed.m1 && env.trips().length === 0, '실패 시 표식·등록 없음');
  env.run();
  check(th.msgs[0].starred && env.trips().length === 1, '재실행 시 처리됨');
}

console.log('\n[10] 이미 별표된 메일(이전 버전 처리분)은 건너뜀');
{
  let calls = 0;
  const env = makeEnv({ gpt: () => { calls++; return T(); } });
  const th = env.addThread({ id: 'T1', messages: ['옛 메일', '새 메일'] });
  th.msgs[0].starred = true;
  env.run();
  check(calls === 1, '새 메일만 분석');
}

console.log('\n[11] 예전 버전 일정(calendarEventId 없음)도 설명란 태그로 캘린더 일정을 찾아 수정/삭제');
{
  const preTrips = { oldKey: { id: 'oldKey', name: '동대문구청 피지컬 상담실', startDate: '2026-12-10', endDate: '2026-12-10', date: '2026-12-10', assignee: '홍길동', address: '동대문구청', status: '확정', sourceThreadId: 'T1', timestamp: 1 } };
  const env = makeEnv({ gpt: (c) => T(trip('oldKey', 'update', '동대문구청 피지컬 상담실', '2026-12-15', '확정')), preTrips,
    preCalendar: [{ title: '[확정] 동대문구청 피지컬 상담실', s: new Date(2026, 11, 10), e: new Date(2026, 11, 11), description: '담당자: 홍길동\n[FaWW 출장연동 ID: oldKey]' }] });
  env.addThread({ id: 'T1', messages: ['12/15로 변경'] });
  env.run();
  eq(env.events(), ['[확정] 동대문구청 피지컬 상담실 @2026-12-15'], '기존 캘린더 일정이 옮겨짐');
  check(env.db.businessTrips.oldKey.calendarEventId === env.cal[0].id, 'calendarEventId 가 채워짐');
}

console.log('\n[12] 인용문 제거');
{
  const env = makeEnv({ gpt: () => T() });
  const s = env.ctx.stripQuotedText_('12/12로 변경 부탁드립니다.\n\n2026년 12월 1일 (월) 오전 9:00, 홍길동 <a@b.c>님이 작성:\n> 12/10 방문 확정합니다\n> 감사합니다');
  eq(s, '12/12로 변경 부탁드립니다.', '"님이 작성:" 이하 제거');
  eq(env.ctx.stripQuotedText_('본문\n> 인용1\n> 인용2\n본문2'), '본문\n본문2', '> 줄 제거');
  eq(env.ctx.stripQuotedText_('답장입니다\nOn Mon, Dec 1, 2026 at 9:00 AM Kim <k@x.com> wrote:\n> old'), '답장입니다', 'On ... wrote: 제거');
}

console.log('\n[13] 중복 정리 도구: 미리보기는 아무것도 안 지우고, 실행은 1건만 남김');
{
  const preTrips = {
    a: { id: 'a', name: '동대문구청 피지컬 상담실', startDate: '2026-12-10', date: '2026-12-10', assignee: '홍길동', address: '동대문구청', status: '확정', timestamp: 1 },
    b: { id: 'b', name: '찾아가는 건강상담(동대문)', startDate: '2026-12-10', date: '2026-12-10', assignee: '홍길동', address: '서울 동대문구 천호대로', status: '확정', timestamp: 2 },
    c: { id: 'c', name: '서울시청 상담', startDate: '2026-12-10', date: '2026-12-10', assignee: '홍길동', address: '서울시청', status: '확정', timestamp: 3 } };
  const mk = (t, k) => ({ title: t, s: new Date(2026, 11, 10), e: new Date(2026, 11, 11), description: `[FaWW 출장연동 ID: ${k}]` });
  const env = makeEnv({ gpt: () => T(), preTrips, preCalendar: [mk('[확정] 동대문구청 피지컬 상담실', 'a'), mk('[확정] 동대문구청 피지컬 상담실', 'a'), mk('[확정] 서울시청 상담', 'c'), mk('[확정] 없어진 일정', 'zzz')] });
  env.ctx.cleanupDuplicatesDryRun();
  check(Object.keys(env.db.businessTrips).length === 3 && env.events().length === 4, '미리보기: 변경 없음');
  env.ctx.cleanupDuplicatesApply();
  eq(Object.keys(env.db.businessTrips).sort(), ['a', 'c'], 'DB: 동대문 2건 → 1건(확정·오래된 것 유지), 서울시청 유지');
  eq(env.events().sort(), ['[확정] 동대문구청 피지컬 상담실 @2026-12-10', '[확정] 서울시청 상담 @2026-12-10', '[확정] 없어진 일정 @2026-12-10'], '캘린더: 같은 태그 2건 → 1건, 고아 일정은 보고만');
  check(env.logs.some(l => l.includes('[캘린더 고아]')), '고아 일정 보고');
}

console.log('\n[14] 같은 날 다른 장소 2곳이 조율중일 때 한 곳만 확정 → 다른 장소 후보는 유지');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청 상담실', '2026-12-10', '조율중'), trip(null, 'create', '서울시청 상담실', '2026-12-10', '조율중', { address: '서울시청' }))
    : T(trip(c.registered_trips.find(r => r.name.startsWith('동대문')).id, 'update', '동대문구청 상담실', '2026-12-10', '확정')) });
  env.addThread({ id: 'T1', messages: ['두 곳 후보', '동대문은 확정'] });
  env.run();
  eq(env.trips().sort(), ['동대문구청 상담실|2026-12-10|확정', '서울시청 상담실|2026-12-10|조율중'], '다른 장소는 남음');
  eq(env.events(), ['[확정] 동대문구청 상담실 @2026-12-10'], '확정된 곳만 캘린더');
}

console.log('\n[15] 확정 → 다시 조율중: 캘린더 일정은 삭제하지 않고 제목만 [조율중] (기본 설정)');
{
  let n = 0;
  const env = makeEnv({ gpt: (c) => (++n === 1) ? T(trip(null, 'create', '동대문구청', '2026-12-10', '확정')) : T(trip(c.registered_trips[0].id, 'update', '동대문구청', '2026-12-10', '조율중')) });
  env.addThread({ id: 'T1', messages: ['확정', '다시 조율 필요합니다'] });
  env.run();
  eq(env.events(), ['[조율중] 동대문구청 @2026-12-10'], '제목만 변경');
}

console.log('\n[16] DB 읽기 실패 시 실행 중단 (빈 목록으로 진행하지 않음)');
{
  const env = makeEnv({ gpt: () => T(trip(null, 'create', '동대문구청', '2026-12-10', '확정')) });
  env.addThread({ id: 'T1', messages: ['확정'] });
  const orig = env.ctx.UrlFetchApp.fetch;
  env.ctx.UrlFetchApp.fetch = (url, o) => (url.includes('businessTrips.json') && (!o || !o.method || o.method === 'get')) ? { getResponseCode: () => 500, getContentText: () => 'err' } : orig(url, o);
  env.run();
  check(env.trips().length === 0 && env.gptInputs.length === 0 && env.logs.some(l => l.includes('중단')), '분석·등록 없이 중단');
}

console.log(`\n결과: ${pass}/${pass + fail} 통과`);
process.exit(fail ? 1 : 0);
