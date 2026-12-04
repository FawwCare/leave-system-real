/**
 * ==============================================================================
 * FaWW Workspace - 지메일 출장/업무소통 자동 연동 시스템 (v2: 스레드 상태 조정 방식)
 * ==============================================================================
 *
 * [v2에서 바뀐 것 — 중복 일정 문제의 근본 수정]
 * 1. 답장이 올 때마다 스레드 전체를 "새 일정"으로 다시 뽑지 않습니다.
 *    이미 등록된 이 스레드의 일정 목록(id 포함)을 ChatGPT에 함께 넘기고,
 *    "새 메일 때문에 바뀌는 것만" id 기준으로 create / update / cancel 을 받습니다.
 *    → 장소명 표기가 달라져도 같은 일정으로 인식합니다.
 * 2. 답장 본문에서 인용문(> 로 시작하는 줄, "...님이 작성:" 이하)을 제거하고 분석합니다.
 * 3. 구글 캘린더 일정은 만들 때 ID를 DB(businessTrips/{key}/calendarEventId)에 저장하고,
 *    이후 수정·삭제는 항상 그 ID로만 합니다. 제목 유사도로 찾지 않습니다.
 * 4. 조율중 → 확정으로 바뀌는 순간 캘린더 일정이 없으면 만듭니다. (예전엔 안 만들어졌음)
 * 5. 캘린더 → 앱(external_events) 동기화 키를 웹앱과 같은 Google REST ID로 통일하고,
 *    캘린더에서 지워진 일정은 앱에서도 지웁니다. (예전엔 영원히 남았음)
 * 6. 처리한 메일은 별표 + DB(gmailSync/processed/{messageId}) 두 곳에 기록합니다.
 *
 * [설정] 스크립트 속성(Script Properties)에 아래 두 값을 등록해야 합니다.
 *   FIREBASE_AUTH_TOKEN (또는 FIREBASE_DB_SECRET), OPENAI_API_KEY
 *
 * [실행 함수]
 *   autoRegisterTripsWithChatGPT  — 메인 (시간 기반 트리거에 연결)
 *   migrateLinkCalendarEventIds   — 1회: 기존 일정에 calendarEventId 채우기
 *   cleanupDuplicatesDryRun       — 중복 정리 미리보기 (아무것도 지우지 않음)
 *   cleanupDuplicatesApply        — 중복 정리 실행
 *   previewLatestThreadParse      — 가장 최근 스레드의 ChatGPT 분석 결과만 로그 (DB 쓰기 없음)
 *   resetThreadSyncStateBySubject — 특정 스레드를 다시 동기화하도록 표식 제거
 */

// ------------------------------------------------------------------------------
// 설정
// ------------------------------------------------------------------------------
const CONFIG = {
  FIREBASE_DB_ROOT: 'https://coworking-tool-default-rtdb.firebaseio.com',
  CALENDAR_NAME: 'FAWW',
  OPENAI_MODEL: 'gpt-4o-mini',
  TIMEZONE: 'Asia/Seoul',

  MAX_THREADS_PER_RUN: 50,          // 한 번 실행에 살펴볼 스레드 수 (최신순)
  GMAIL_NEWER_THAN_DAYS: 0,         // 0이면 제한 없음. 예: 90 → 최근 90일 스레드만 검색
  MAX_MESSAGES_PER_RUN: 40,         // 한 번 실행에 ChatGPT로 분석할 새 메일 수 상한 (6분 실행 제한 보호)

  CREATE_CALENDAR_ONLY_WHEN_CONFIRMED: true,  // '확정'일 때만 캘린더 일정 생성
  DELETE_CALENDAR_WHEN_UNCONFIRMED: false,    // 확정→조율중으로 되돌아가면 캘린더 일정 삭제(true) / 제목만 [조율중]으로(false)
  AUTO_CANCEL_OTHER_CANDIDATES: true,         // 한 후보가 확정되면 같은 스레드·담당자의 다른 '조율중' 후보 자동 삭제
  MARK_PROCESSED_WITH_STAR: true,             // 처리한 메일에 별표 (이전 버전과 호환)

  SYNC_WINDOW_PAST_MONTHS: 3,       // 캘린더 조회 범위 (과거)
  SYNC_WINDOW_FUTURE_MONTHS: 6,     // 캘린더 조회 범위 (미래)
  EXTERNAL_EVENTS_PRESERVE_APP_FIELDS: true,  // 앱에서 바꾼 담당자/상태/우선순위 보존
};

const FIREBASE_DB_SECRET = PropertiesService.getScriptProperties().getProperty('FIREBASE_AUTH_TOKEN')
  || PropertiesService.getScriptProperties().getProperty('FIREBASE_DB_SECRET') || '';
const OPENAI_API_KEY = PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY') || '';

const TRIP_ID_TAG = 'FaWW 출장연동 ID';
const LEAVE_ID_TAG = 'FaWW 휴가연동 ID';
const THREAD_ID_TAG = 'Gmail Thread ID';

// ------------------------------------------------------------------------------
// 메인
// ------------------------------------------------------------------------------
function autoRegisterTripsWithChatGPT() {
  log('=== FaWW Gmail Sync v2 시작 ===');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    log('⚠️ 이미 실행 중이라 이번 실행은 건너뜁니다.');
    return;
  }

  const stats = { threads: 0, messages: 0, created: 0, updated: 0, cancelled: 0, communications: 0, errors: 0 };

  try {
    if (!FIREBASE_DB_SECRET) { log('❌ 스크립트 속성 FIREBASE_AUTH_TOKEN(또는 FIREBASE_DB_SECRET)이 없습니다.'); return; }
    if (!OPENAI_API_KEY) { log('❌ 스크립트 속성 OPENAI_API_KEY가 없습니다.'); return; }

    const threads = findTargetThreads_();
    if (!threads) return;

    const processedRaw = dbGet_('gmailSync/processed');
    const allTripsRaw = dbGet_('businessTrips');
    if (processedRaw === undefined || allTripsRaw === undefined) {
      log('❌ DB를 읽지 못해 이번 실행을 중단합니다. (빈 목록으로 진행하면 모든 일정이 신규로 등록되어 중복이 생기므로)');
      return;
    }
    const processed = processedRaw || {};
    const allTrips = allTripsRaw || {};
    let analyzed = 0;

    for (let i = 0; i < threads.length; i++) {
      if (analyzed >= CONFIG.MAX_MESSAGES_PER_RUN) { log(`⏸️ 실행당 분석 상한(${CONFIG.MAX_MESSAGES_PER_RUN})에 도달. 나머지는 다음 실행에서 처리합니다.`); break; }

      const thread = threads[i];
      const labelInfo = parseTripLabel_(thread);
      if (!labelInfo) continue;

      const messages = thread.getMessages();
      const pending = messages.filter(m => !m.isStarred() && !processed[m.getId()]);
      if (pending.length === 0) continue;

      stats.threads++;
      const threadId = thread.getId();

      for (let p = 0; p < pending.length; p++) {
        if (analyzed >= CONFIG.MAX_MESSAGES_PER_RUN) break;
        const msg = pending[p];
        const msgIndex = messages.indexOf(msg);
        analyzed++;
        stats.messages++;

        try {
          const threadTrips = tripsForThread_(allTrips, threadId);
          const context = buildThreadContext_(messages, msgIndex, labelInfo, threadTrips);
          log(`🚀 [${labelInfo.category}/${labelInfo.assignee}] 분석: "${msg.getSubject()}" (스레드 내 ${msgIndex + 1}/${messages.length}번째, 등록된 일정 ${Object.keys(threadTrips).length}건)`);

          const result = parseWithChatGPT_(context);
          if (!result) { stats.errors++; continue; }   // 분석 실패: 표식 남기지 않고 다음 실행에 재시도

          applyParseResult_(result, { thread, threadId, msg, labelInfo, allTrips, threadTrips, stats });
          markProcessed_(msg, processed);
        } catch (e) {
          stats.errors++;
          log(`🔥 메일 처리 오류 (${msg.getSubject()}): ${e.message}`);
        }
      }
    }

    try {
      syncGoogleCalendarDirectlyToFirebase();
      syncLeavesToGoogleCalendar();
    } catch (e) {
      log('⚠️ 캘린더 동기화 오류: ' + e.message);
    }
  } catch (e) {
    log('🔥 전역 오류: ' + e);
  } finally {
    lock.releaseLock();
  }

  log(`=== 완료: 스레드 ${stats.threads}, 메일 ${stats.messages}, 생성 ${stats.created}, 수정 ${stats.updated}, 취소 ${stats.cancelled}, 소통 ${stats.communications}, 오류 ${stats.errors} ===`);
}

// ------------------------------------------------------------------------------
// Gmail 조회
// ------------------------------------------------------------------------------
function findTargetThreads_() {
  const labels = GmailApp.getUserLabels().filter(l => l.getName().indexOf('/') !== -1);
  if (labels.length === 0) { log('⚠️ "회사명/담당자명" 형태의 계층형 라벨이 없습니다.'); return null; }

  let query = '(' + labels.map(l => `label:"${l.getName()}"`).join(' OR ') + ')';
  if (CONFIG.GMAIL_NEWER_THAN_DAYS > 0) query += ` newer_than:${CONFIG.GMAIL_NEWER_THAN_DAYS}d`;

  const threads = GmailApp.search(query, 0, CONFIG.MAX_THREADS_PER_RUN);
  log(`대상 라벨 ${labels.length}개, 스레드 ${threads.length}개`);
  return threads;
}

function parseTripLabel_(thread) {
  const label = thread.getLabels().find(l => l.getName().indexOf('/') !== -1);
  if (!label) return null;
  const parts = label.getName().split('/');
  return {
    category: parts[0].replace(/^\d+[\.\s]*/, '').trim() || '일반출장',
    assignee: parts.length > 1 ? parts[1].trim() : ''
  };
}

/** 답장 본문에서 인용문·서명 블록을 제거 */
function stripQuotedText_(body) {
  const lines = (body || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    // 인용 시작 패턴: 이 줄부터 끝까지 버림
    if (/^(On .+ wrote:|.+님이 작성:|.+(이|가) 작성:|\d{4}[.년].{0,40}(작성|wrote):?|-{2,}\s*Original Message\s*-{2,}|-{2,}\s*원본 메.지\s*-{2,}|From:\s.+|보낸 사람:\s.+|발신:\s.+)$/i.test(t)) break;
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildThreadContext_(messages, newIndex, labelInfo, threadTrips) {
  const thread = [];
  for (let k = 0; k <= newIndex; k++) {
    const m = messages[k];
    let body = stripQuotedText_(m.getPlainBody());
    if (k < newIndex && body.length > 1500) body = body.slice(0, 1500) + '\n…(이하 생략)';
    thread.push({
      index: k + 1,
      from: m.getFrom(),
      date: Utilities.formatDate(m.getDate(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm'),
      is_new: k === newIndex,
      subject: m.getSubject(),
      body: body
    });
  }
  const registered = Object.keys(threadTrips).map(key => {
    const t = threadTrips[key];
    return { id: key, name: t.name, startDate: t.startDate || t.date, endDate: t.endDate || t.startDate || t.date, assignee: t.assignee, address: t.address, status: t.status || '조율중' };
  });
  return {
    today: todayString_(),
    label: { category: labelInfo.category, assignee: labelInfo.assignee },
    registered_trips: registered,
    thread: thread
  };
}

// ------------------------------------------------------------------------------
// ChatGPT 분석
// ------------------------------------------------------------------------------
function systemPrompt_(today) {
  const year = today.split('-')[0];
  return `너는 회사(FaWW) 메일 스레드를 읽고, 출장 일정 등록 시스템의 "현재 상태"를 어떻게 바꿔야 하는지 JSON으로 답하는 담당자다.
오늘은 ${today} 이고 기준 연도는 ${year}년이다.

입력 JSON:
- registered_trips: 이 스레드로 이미 등록된 출장 목록 (id, name, startDate, endDate, assignee, address, status)
- thread: 스레드의 메일들. is_new: true 인 메일이 "이번에 새로 도착한 메일"이고, 나머지는 이미 처리된 과거 메일이다.
- label: 메일 라벨에서 나온 회사명(category)과 기본 담당자(assignee)

너의 일: **is_new 메일 때문에 바뀌어야 하는 것만** 출력한다. 과거 메일의 내용은 이미 registered_trips 에 반영되어 있다고 가정하라.

출력 JSON 형식:
{
  "message_type": "trip" | "communication" | "ignore",
  "communication": { "summary": "...", "category": "업무보고|공지사항|일정공유|일반문의", "sender": "..." },   // communication 일 때만
  "trips": [
    { "id": "<registered_trips의 id 또는 null>", "action": "create" | "update" | "cancel",
      "name": "...", "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD", "assignee": "...", "contact": "...",
      "address": "...", "requiredPersonnel": 1, "requiredGender": "any|male|female", "status": "조율중" | "확정" }
  ]
}

규칙 (엄격히):
1. message_type
   - "trip": 새 메일이 현장 출장(강의·피지컬 상담·점검·현장 미팅 등 실제 방문) 일정을 새로 제안/변경/확정/취소하거나, 기존 일정에 대한 답변인 경우.
   - "communication": 서류 송부, 사인/결재 요청, 출입신청서, 비용/계약 질의, 단순 공지 등 방문 일정이 없는 업무 소통.
   - "ignore": 자동 응답, 광고, 빈 메일, 단순 인사("감사합니다")처럼 아무것도 바꾸지 않는 메일. (기존 일정이 있고 아무 변화가 없으면 "trip" 에 trips: [] 로 답해도 된다.)
2. trips 는 새 메일이 바꾸는 일정만. **registered_trips 에 이미 있는 일정(같은 장소, 같은 날짜)은 절대 create 하지 말고, 그 id 로 update 하라.** 장소명 표기가 조금 달라도(예: "동대문구청 피지컬 상담실" vs "찾아가는 건강상담(동대문)") 같은 방문이면 같은 일정이다.
3. 일정 조율 메일(후보 날짜 여러 개 제안)은 "각 장소 × 각 후보 날짜"마다 trip 1개, status "조율중".
4. 새 메일이 후보 중 하나를 확정하면("좋습니다", "확인했습니다", "진행하겠습니다", "픽스" 등): 그 후보 id 를 update + status "확정" 으로, 같은 장소의 나머지 후보 id 들은 action "cancel" 로 출력하라.
5. 날짜 변경("12/10 → 12/12")은 기존 id 를 update 하고 startDate/endDate 에 **새 날짜**를 넣는다. 새 일정을 만들지 않는다.
6. 취소/철회/제외 메일은 해당 id 를 action "cancel".
7. update 할 때 name/assignee/address/contact 는 새 메일에 없으면 registered_trips 의 기존 값을 그대로 넣어라. 비워 두지 마라.
8. 날짜: 연도가 없으면 ${year}년. 단일일 출장은 endDate = startDate. 날짜를 알 수 없는 출장은 출력하지 마라.
9. assignee: 메일에 담당자/강사명이 명시되면 그 이름, 없으면 label.assignee. address: 목적지 주소 (발신자 서명란의 주소는 무시). 주소가 없으면 기관명.
10. status 는 "조율중" 또는 "확정" 만 사용. 날짜를 제안/문의/조정 중이면 "조율중", 확정·동의가 명확하면 "확정".
11. summary(communication)는 경어체 한 문장. 예: "준공검사보고서 사인 요청 건입니다."

예시 A — 과거에 후보 2개(id t1: 12-10, id t2: 12-11)가 조율중이고, 새 메일이 "12/11로 진행하겠습니다":
{"message_type":"trip","trips":[
 {"id":"t2","action":"update","name":"동대문구청 피지컬 상담실","startDate":"${year}-12-11","endDate":"${year}-12-11","assignee":"홍길동","contact":"","address":"동대문구청","requiredPersonnel":1,"requiredGender":"any","status":"확정"},
 {"id":"t1","action":"cancel","name":"동대문구청 피지컬 상담실","startDate":"${year}-12-10","endDate":"${year}-12-10","assignee":"홍길동","status":"조율중"}]}

예시 B — 등록된 일정 없음, 새 메일이 "12월 10일 서울시청 방문 가능할까요?":
{"message_type":"trip","trips":[
 {"id":null,"action":"create","name":"서울시청 찾아가는 피지컬 상담실","startDate":"${year}-12-10","endDate":"${year}-12-10","assignee":"홍길동","contact":"","address":"서울시청","requiredPersonnel":1,"requiredGender":"any","status":"조율중"}]}

예시 C — 새 메일이 "네, 확인했습니다. 감사합니다." 이고 등록된 일정이 이미 확정 상태:
{"message_type":"trip","trips":[]}

예시 D — 서류 송부 메일:
{"message_type":"communication","communication":{"summary":"준공검사보고서 사인 요청 건입니다.","category":"업무보고","sender":"박지영"},"trips":[]}`;
}

function parseWithChatGPT_(context) {
  const payload = {
    model: CONFIG.OPENAI_MODEL,
    response_format: { type: 'json_object' },
    temperature: 0.1,
    messages: [
      { role: 'system', content: systemPrompt_(context.today) },
      { role: 'user', content: JSON.stringify(context) }
    ]
  };
  try {
    const res = UrlFetchApp.fetch('https://api.openai.com/v1/chat/completions', {
      method: 'post', contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + OPENAI_API_KEY },
      payload: JSON.stringify(payload), muteHttpExceptions: true
    });
    const json = JSON.parse(res.getContentText());
    if (json.error) { log('❌ OpenAI 오류: ' + json.error.message); return null; }
    let raw = json.choices[0].message.content.trim().replace(/^```json/i, '').replace(/^```/, '').replace(/```$/, '').trim();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Array.isArray(parsed.trips)) parsed.trips = [];
    return parsed;
  } catch (e) {
    log('🔥 ChatGPT 분석 실패: ' + e);
    return null;
  }
}

// ------------------------------------------------------------------------------
// 분석 결과 적용
// ------------------------------------------------------------------------------
function applyParseResult_(result, ctx) {
  const { msg, threadId, labelInfo, allTrips, threadTrips, stats } = ctx;

  if (result.message_type === 'ignore') { log('⏭️ 변화 없음(ignore)'); return; }

  if (result.message_type === 'communication') {
    const c = result.communication || {};
    const data = {
      title: msg.getSubject(),
      summary: c.summary || '업무 소통 내용 요약이 없습니다.',
      category: c.category || '일반문의',
      sender: c.sender || labelInfo.assignee || '미상',
      categoryLabel: labelInfo.category,
      sourceThreadId: threadId,
      sourceMessageId: msg.getId(),
      emailDate: msg.getDate().getTime(),
      timestamp: Date.now()
    };
    const key = dbPost_('businessCommunications', data);
    if (key) { dbPatch_(`businessCommunications/${key}`, { id: key }); stats.communications++; log(`📧 소통 등록: ${data.summary}`); }
    return;
  }

  // message_type === 'trip'
  const touched = {};
  let confirmedAny = false;

  for (let i = 0; i < result.trips.length; i++) {
    const a = normalizeAction_(result.trips[i], labelInfo);
    if (!a) continue;

    // 대상 레코드 결정 (id 검증 → 결정적 중복 방지 → 전역 중복 방지)
    let key = (a.id && threadTrips[a.id]) ? a.id : null;
    if (!key && a.action !== 'create') {
      key = findInThreadByDate_(threadTrips, a) || findInThreadByName_(threadTrips, a);
      if (!key) { log(`⚠️ ${a.action} 대상 id(${a.id})를 찾지 못해 건너뜀: ${a.name} ${a.startDate}`); continue; }
    }
    if (!key && a.action === 'create') {
      key = findInThreadByDate_(threadTrips, a);
      if (!key) {
        const g = findGlobalDuplicate_(allTrips, a);
        if (g) log(`⚠️ 다른 스레드에 같은 일정이 있어 신규 대신 보완합니다 (Key: ${g})`);
        key = g;
      }
      if (key) { log(`🛡️ 이미 등록된 일정이라 create → update 로 전환 (Key: ${key})`); a.action = 'update'; }
    }

    if (a.action === 'cancel') {
      cancelTrip_(key, allTrips);
      delete threadTrips[key];
      touched[key] = true;
      stats.cancelled++;
      continue;
    }

    if (a.action === 'create') {
      const created = createTrip_(a, threadId, labelInfo, msg);
      if (!created) { stats.errors++; continue; }
      const newKey = created.id;
      allTrips[newKey] = created;
      threadTrips[newKey] = created;
      touched[newKey] = true;
      stats.created++;
      if (a.status === '확정') confirmedAny = true;
      continue;
    }

    // update
    const prevStatus = allTrips[key].status;
    updateTrip_(key, a, allTrips, msg);
    threadTrips[key] = allTrips[key];
    touched[key] = true;
    stats.updated++;
    if (a.status === '확정' && prevStatus !== '확정') confirmedAny = true;
  }

  // 확정이 생기면 같은 스레드·담당자의 남은 '조율중' 후보 정리
  if (confirmedAny && CONFIG.AUTO_CANCEL_OTHER_CANDIDATES) {
    const confirmed = Object.keys(threadTrips).filter(k => touched[k] && threadTrips[k].status === '확정').map(k => threadTrips[k]);
    Object.keys(threadTrips).forEach(k => {
      if (touched[k]) return;
      const t = threadTrips[k];
      if ((t.status || '조율중') !== '조율중') return;
      const sameCase = confirmed.some(c => sameAssignee_(c.assignee, t.assignee) && (similarName_(c.name, t.name) || sameAddress_(c.address, t.address)));
      if (sameCase) {
        log(`🧹 확정에 따라 잔여 후보 삭제: ${t.name} ${t.startDate} (Key: ${k})`);
        cancelTrip_(k, allTrips);
        delete threadTrips[k];
        stats.cancelled++;
      }
    });
  }
}

function normalizeAction_(raw, labelInfo) {
  if (!raw || typeof raw !== 'object') return null;
  const action = String(raw.action || '').toLowerCase();
  if (['create', 'update', 'cancel'].indexOf(action) === -1) return null;
  const s = normalizeDate_(raw.startDate);
  const e = normalizeDate_(raw.endDate) || s;
  if (action !== 'cancel' && !s) { log(`⚠️ 날짜가 없는 일정은 건너뜀: ${raw.name}`); return null; }
  return {
    id: raw.id ? String(raw.id) : null,
    action,
    name: String(raw.name || '').trim(),
    startDate: s, endDate: (e && e < s) ? s : e,
    assignee: String(raw.assignee || labelInfo.assignee || '미정').trim(),
    contact: String(raw.contact || '').trim(),
    address: String(raw.address || '').trim() || '주소 미상',
    requiredPersonnel: parseInt(raw.requiredPersonnel, 10) || 1,
    requiredGender: ['any', 'male', 'female'].indexOf(raw.requiredGender) !== -1 ? raw.requiredGender : 'any',
    status: raw.status === '확정' ? '확정' : '조율중'
  };
}

function normalizeDate_(v) {
  if (!v) return null;
  const m = String(v).match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

// ------------------------------------------------------------------------------
// 일정 레코드 쓰기 (DB + 캘린더)
// ------------------------------------------------------------------------------
function tripRecordFromAction_(a, threadId, labelInfo, msg) {
  return {
    name: a.name,
    startDate: a.startDate,
    endDate: a.endDate,
    date: a.startDate === a.endDate ? a.startDate : `${a.startDate} to ${a.endDate}`,
    assignee: a.assignee,
    contact: a.contact,
    address: a.address,
    requiredPersonnel: a.requiredPersonnel,
    requiredGender: a.requiredGender,
    category: labelInfo.category,
    status: a.status,
    sourceThreadId: threadId,
    sourceMessageId: msg.getId(),
    lastSyncedAt: Date.now()
  };
}

function createTrip_(a, threadId, labelInfo, msg) {
  const rec = Object.assign(tripRecordFromAction_(a, threadId, labelInfo, msg), {
    roomType: 'single', bookedHotel: '', author: 'Gmail 자동 등록', timestamp: Date.now()
  });
  const key = dbPost_('businessTrips', rec);
  if (!key) { log(`❌ DB 등록 실패: ${rec.name}`); return null; }
  rec.id = key;
  const patch = { id: key };
  const eventId = syncCalendarForTrip_(key, rec);
  if (eventId) { patch.calendarEventId = eventId; rec.calendarEventId = eventId; }
  dbPatch_(`businessTrips/${key}`, patch);
  log(`✅ 신규 등록: ${rec.name} | ${rec.date} | ${rec.assignee} | ${rec.status} (Key: ${key})`);
  return rec;
}

function updateTrip_(key, a, allTrips, msg) {
  const prev = allTrips[key] || {};
  const patch = tripRecordFromAction_(a, prev.sourceThreadId || '', { category: prev.category || '' }, msg);
  if (!patch.name) patch.name = prev.name;
  if (patch.address === '주소 미상' && prev.address) patch.address = prev.address;
  if (!patch.contact && prev.contact) patch.contact = prev.contact;
  if (prev.category) patch.category = prev.category; else delete patch.category;
  delete patch.sourceThreadId;  // 원래 스레드 유지

  const merged = Object.assign({}, prev, patch);
  const eventId = syncCalendarForTrip_(key, merged);
  if (eventId && eventId !== prev.calendarEventId) patch.calendarEventId = eventId;
  if (eventId === null && prev.calendarEventId && CONFIG.DELETE_CALENDAR_WHEN_UNCONFIRMED) patch.calendarEventId = null;

  dbPatch_(`businessTrips/${key}`, patch);
  allTrips[key] = Object.assign(merged, { calendarEventId: patch.calendarEventId !== undefined ? patch.calendarEventId : prev.calendarEventId });
  log(`🔄 수정: ${merged.name} | ${merged.date} | ${merged.assignee} | ${prev.status || '-'} → ${merged.status} (Key: ${key})`);
}

function cancelTrip_(key, allTrips) {
  const t = allTrips[key] || {};
  deleteCalendarEventForTrip_(key, t);
  dbDelete_(`businessTrips/${key}`);
  delete allTrips[key];
  log(`🗑️ 삭제: ${t.name} | ${t.startDate} | ${t.assignee} (Key: ${key})`);
}

// ------------------------------------------------------------------------------
// 중복 방지 헬퍼 (결정적 규칙)
// ------------------------------------------------------------------------------
const norm_ = s => String(s || '').replace(/\s+/g, '').toLowerCase();
function sameAssignee_(a, b) { a = norm_(a); b = norm_(b); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); }
function sameAddress_(a, b) {
  a = norm_(a); b = norm_(b);
  if (!a || !b || a === '주소미상' || b === '주소미상') return false;
  return a === b || a.includes(b) || b.includes(a);
}
function similarName_(a, b) {
  const na = norm_(a), nb = norm_(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const words = s => String(s || '').split(/[\s()\[\],/·]+/).filter(w => w.length >= 2).map(w => w.toLowerCase());
  const wa = words(a), wb = words(b);
  const common = wa.filter(w => wb.some(x => x.includes(w) || w.includes(x))).length;
  return common >= 2 || (wa.length === 1 && common === 1);
}
/** 정리 도구 전용 느슨한 비교: 3글자 이상 핵심 단어가 하나라도 겹치면 같은 건으로 '의심' */
const GENERIC_WORDS_ = ['피지컬', '상담실', '상담', '출장', '프로그램', '케어', '찾아가는', '건강', '방문', '교육', '강의', '본부', '지사', '센터', '사업소'];
function looselySimilarName_(a, b) {
  const words = s => String(s || '').split(/[\s()\[\],/·]+/).map(w => w.toLowerCase()).filter(w => w.length >= 3 && !GENERIC_WORDS_.some(g => w === g));
  const wa = words(a), wb = words(b);
  return wa.some(w => wb.some(x => x.includes(w) || w.includes(x)));
}
function tripsForThread_(allTrips, threadId) {
  const out = {};
  Object.keys(allTrips).forEach(k => { if (allTrips[k] && allTrips[k].sourceThreadId === threadId) out[k] = allTrips[k]; });
  return out;
}
/** 같은 스레드에서 날짜+담당자가 같은 일정 (장소명이 달라도 같은 건) */
function findInThreadByDate_(threadTrips, a) {
  const keys = Object.keys(threadTrips).filter(k => {
    const t = threadTrips[k];
    return (t.startDate || t.date) === a.startDate && sameAssignee_(t.assignee, a.assignee);
  });
  if (keys.length === 0) return null;
  // 이름 표기가 달라도 핵심 단어·주소가 하나라도 통하면 같은 건. 장소가 분명히 다르면(같은 날 두 곳 방문) 별개.
  const related = k => similarName_(threadTrips[k].name, a.name) || looselySimilarName_(threadTrips[k].name, a.name) || sameAddress_(threadTrips[k].address, a.address);
  const strong = keys.find(k => similarName_(threadTrips[k].name, a.name) || sameAddress_(threadTrips[k].address, a.address));
  if (strong) return strong;
  const loose = keys.filter(related);
  return loose.length === 1 ? loose[0] : null;
}
function findInThreadByName_(threadTrips, a) {
  const keys = Object.keys(threadTrips).filter(k => sameAssignee_(threadTrips[k].assignee, a.assignee) && (similarName_(threadTrips[k].name, a.name) || sameAddress_(threadTrips[k].address, a.address)));
  return keys.length === 1 ? keys[0] : null;
}
/** 다른 스레드(전달 메일 등)에 같은 날짜·담당자·장소의 일정이 있으면 그 키 */
function findGlobalDuplicate_(allTrips, a) {
  const keys = Object.keys(allTrips).filter(k => {
    const t = allTrips[k];
    if (!t || (t.startDate || t.date) !== a.startDate) return false;
    if (!sameAssignee_(t.assignee, a.assignee)) return false;
    return norm_(t.name) === norm_(a.name) || sameAddress_(t.address, a.address);
  });
  return keys.length === 1 ? keys[0] : null;
}

// ------------------------------------------------------------------------------
// 구글 캘린더
// ------------------------------------------------------------------------------
function getTargetCalendar_() {
  const cals = CalendarApp.getCalendarsByName(CONFIG.CALENDAR_NAME);
  return (cals && cals.length > 0) ? cals[0] : CalendarApp.getDefaultCalendar();
}
function parseYmdLocal_(ymd) { const p = ymd.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); }
function syncWindow_() {
  const now = new Date();
  return { start: new Date(now.getFullYear(), now.getMonth() - CONFIG.SYNC_WINDOW_PAST_MONTHS, 1), end: new Date(now.getFullYear(), now.getMonth() + CONFIG.SYNC_WINDOW_FUTURE_MONTHS + 1, 0) };
}
function eventTitle_(trip) { return `[${trip.status || '조율중'}] ${trip.name}`; }
function eventDescription_(key, trip) {
  let d = `카테고리: ${trip.category || '외부 연동'}\n담당자: ${trip.assignee || '미지정'}\n연락처: ${trip.contact || '없음'}\n주소: ${trip.address || '없음'}\n[${TRIP_ID_TAG}: ${key}]`;
  if (trip.sourceThreadId) d += `\n[${THREAD_ID_TAG}: ${trip.sourceThreadId}]`;
  return d;
}

/** 저장된 calendarEventId → 없으면 설명란 태그로 검색 */
function findCalendarEventForTrip_(cal, key, trip) {
  if (trip && trip.calendarEventId) {
    try { const ev = cal.getEventById(trip.calendarEventId); if (ev) return ev; } catch (e) { /* 삭제된 일정 */ }
  }
  const w = syncWindow_();
  const events = cal.getEvents(w.start, w.end);
  const tag = `[${TRIP_ID_TAG}: ${key}]`;
  for (let i = 0; i < events.length; i++) {
    if ((events[i].getDescription() || '').indexOf(tag) !== -1) return events[i];
  }
  return null;
}

/**
 * 일정 상태에 맞게 캘린더 일정을 생성/수정/삭제. 반환: 캘린더 일정 ID (없으면 null)
 */
function syncCalendarForTrip_(key, trip) {
  try {
    const cal = getTargetCalendar_();
    if (!cal) return null;
    const existing = findCalendarEventForTrip_(cal, key, trip);
    const confirmed = trip.status === '확정';

    if (!confirmed && CONFIG.CREATE_CALENDAR_ONLY_WHEN_CONFIRMED) {
      if (!existing) return null;
      if (CONFIG.DELETE_CALENDAR_WHEN_UNCONFIRMED) { existing.deleteEvent(); log(`📅 확정 해제로 캘린더 일정 삭제 (Key: ${key})`); return null; }
      // 제목만 상태 반영
    }

    const start = parseYmdLocal_(trip.startDate || trip.date.split(' to ')[0]);
    const end = parseYmdLocal_(trip.endDate || trip.date.split(' to ')[1] || trip.startDate);
    end.setDate(end.getDate() + 1); // 종일 일정 종료일은 exclusive

    if (existing) {
      existing.setTitle(eventTitle_(trip));
      existing.setDescription(eventDescription_(key, trip));
      existing.setLocation(trip.address && trip.address !== '주소 미상' ? trip.address : '');
      existing.setAllDayDates(start, end);
      log(`📅 캘린더 수정: ${eventTitle_(trip)} ${trip.startDate}`);
      return existing.getId();
    }

    const ev = cal.createAllDayEvent(eventTitle_(trip), start, end, {
      description: eventDescription_(key, trip),
      location: trip.address && trip.address !== '주소 미상' ? trip.address : ''
    });
    log(`📅 캘린더 생성: ${eventTitle_(trip)} ${trip.startDate}`);
    return ev.getId();
  } catch (e) {
    log(`⚠️ 캘린더 동기화 실패 (Key: ${key}): ${e.message}`);
    return trip.calendarEventId || null;
  }
}

function deleteCalendarEventForTrip_(key, trip) {
  try {
    const cal = getTargetCalendar_();
    const ev = findCalendarEventForTrip_(cal, key, trip);
    if (ev) { ev.deleteEvent(); log(`📅 캘린더 삭제: ${ev.getTitle()}`); }
  } catch (e) { log(`⚠️ 캘린더 삭제 실패 (Key: ${key}): ${e.message}`); }
}

/** CalendarApp의 getId()("xxx@google.com")를 웹앱(REST API)과 같은 키로 변환 */
function restEventKey_(event) {
  let base = String(event.getId()).replace(/@google\.com$/i, '');
  try {
    if (event.isRecurringEvent && event.isRecurringEvent()) {
      const s = event.getStartTime();
      base += '_' + (event.isAllDayEvent() ? Utilities.formatDate(s, CONFIG.TIMEZONE, 'yyyyMMdd') : Utilities.formatDate(s, 'UTC', "yyyyMMdd'T'HHmmss'Z'"));
    }
  } catch (e) { /* 무시 */ }
  return base.replace(/[.#$\[\]\/]/g, '_');
}

// ------------------------------------------------------------------------------
// 캘린더 → 앱 (external_events)
// ------------------------------------------------------------------------------
function syncGoogleCalendarDirectlyToFirebase() {
  log('=== 캘린더 → external_events 동기화 ===');
  if (!FIREBASE_DB_SECRET) return;
  try {
    const cal = getTargetCalendar_();
    if (!cal) { log('⚠️ 캘린더 없음'); return; }
    const w = syncWindow_();
    const events = cal.getEvents(w.start, w.end);
    const tz = CONFIG.TIMEZONE;
    const wStart = Utilities.formatDate(w.start, tz, 'yyyy-MM-dd');
    const wEnd = Utilities.formatDate(w.end, tz, 'yyyy-MM-dd');

    const current = {};
    events.forEach(ev => {
      const key = restEventKey_(ev);
      const s = ev.getStartTime(), e = ev.getEndTime();
      let sDate = Utilities.formatDate(s, tz, 'yyyy-MM-dd');
      let eDate = Utilities.formatDate(e, tz, 'yyyy-MM-dd');
      let timePrefix = '';
      if (ev.isAllDayEvent()) {
        const adj = new Date(e.getTime() - 86400000);
        if (adj >= s) eDate = Utilities.formatDate(adj, tz, 'yyyy-MM-dd');
      } else {
        timePrefix = ` [${Utilities.formatDate(s, tz, 'HH:mm')}]`;
      }
      let desc = String(ev.getDescription() || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\n\s*\n/g, '\n').trim();
      const cat = desc.match(/카테고리:\s*([^\n]+)/);
      current[key] = {
        google: { id: key, title: `${timePrefix} ${ev.getTitle() || '(제목 없음)'}`.trim(), description: desc, location: ev.getLocation() || '', startDate: sDate, dueDate: eDate, colorId: ev.getColor() || '' },
        category: cat ? cat[1].trim() : '외부 연동'
      };
    });

    const existing = dbGet_('external_events') || {};
    const patch = {};
    let created = 0, updated = 0, deleted = 0;

    Object.keys(current).forEach(key => {
      const g = current[key].google;
      if (existing[key] && CONFIG.EXTERNAL_EVENTS_PRESERVE_APP_FIELDS) {
        patch[key] = Object.assign({}, existing[key], g, { isExternal: true, category: existing[key].category || current[key].category });
        updated++;
      } else {
        patch[key] = Object.assign({}, g, { isExternal: true, status: 'todo', priority: 'low', assignee: 'FAWW 자동 연동', type: 'task', category: current[key].category });
        existing[key] ? updated++ : created++;
      }
    });
    // 조회 범위 안에 있는데 캘린더에 더는 없는 항목 삭제 (옛 "_google_com" 키 포함)
    Object.keys(existing).forEach(key => {
      if (current[key]) return;
      const sd = existing[key] && existing[key].startDate;
      if (!sd || sd < wStart || sd > wEnd) return;
      patch[key] = null; deleted++;
    });

    if (Object.keys(patch).length > 0) dbPatch_('external_events', patch);
    log(`✅ external_events: 생성 ${created}, 갱신 ${updated}, 삭제 ${deleted} (캘린더 ${events.length}건)`);
  } catch (e) {
    log('🔥 external_events 동기화 오류: ' + e.message);
  }
}

// ------------------------------------------------------------------------------
// 휴가 → 캘린더
// ------------------------------------------------------------------------------
function syncLeavesToGoogleCalendar() {
  log('=== 휴가 → 캘린더 동기화 ===');
  if (!FIREBASE_DB_SECRET) return;
  try {
    const leaves = dbGet_('leaves') || {};
    const cal = getTargetCalendar_();
    if (!cal) return;
    const now = new Date();
    const events = cal.getEvents(new Date(now.getFullYear() - 1, 0, 1), new Date(now.getFullYear() + 2, 11, 31));
    const existing = {};
    const re = new RegExp(`\\[${LEAVE_ID_TAG}:\\s*([^\\]]+)\\]`);
    events.forEach(ev => { const m = (ev.getDescription() || '').match(re); if (m) existing[m[1]] = ev; });

    let c = 0, u = 0, d = 0;
    Object.keys(leaves).forEach(key => {
      const leave = leaves[key];
      if (!leave || leave.status !== 'approved') return;
      const dateStr = normalizeDate_(leave.date || leave.startDate);
      if (!dateStr) return;
      const userName = leave.userName || leave.name || '알수없음';
      const title = leave.type === 0.5 ? `[반차] ${userName} ${leave.subType || '오전/오후'}` : `[휴가] ${userName} 연차`;
      const desc = `사유: ${leave.reason || '없음'}\n[${LEAVE_ID_TAG}: ${key}]`;
      const s = parseYmdLocal_(dateStr), e = parseYmdLocal_(dateStr); e.setDate(e.getDate() + 1);

      if (existing[key]) {
        const ev = existing[key]; let changed = false;
        if (ev.getTitle() !== title) { ev.setTitle(title); changed = true; }
        if (ev.getDescription() !== desc) { ev.setDescription(desc); changed = true; }
        const cs = ev.getAllDayStartDate(), ce = ev.getAllDayEndDate();
        if (!cs || !ce || cs.getTime() !== s.getTime() || ce.getTime() !== e.getTime()) { ev.setAllDayDates(s, e); changed = true; }
        if (ev.getColor() !== CalendarApp.EventColor.GRAY) { ev.setColor(CalendarApp.EventColor.GRAY); changed = true; }
        if (changed) u++;
        delete existing[key];
      } else {
        const ev = cal.createAllDayEvent(title, s, e, { description: desc });
        ev.setColor(CalendarApp.EventColor.GRAY); c++;
      }
    });
    Object.keys(existing).forEach(key => { existing[key].deleteEvent(); d++; });
    log(`✅ 휴가: 생성 ${c}, 수정 ${u}, 삭제 ${d}`);
  } catch (e) { log('🔥 휴가 동기화 오류: ' + e.message); }
}

// ------------------------------------------------------------------------------
// 처리 표식
// ------------------------------------------------------------------------------
function markProcessed_(msg, processed) {
  const id = msg.getId();
  processed[id] = true;
  dbPatch_('gmailSync/processed', { [id]: { at: Date.now(), threadId: msg.getThread().getId() } });
  if (CONFIG.MARK_PROCESSED_WITH_STAR) { try { msg.star(); } catch (e) { /* 무시 */ } }
}

// ------------------------------------------------------------------------------
// Firebase REST 헬퍼
// ------------------------------------------------------------------------------
function dbUrl_(path) { return `${CONFIG.FIREBASE_DB_ROOT}/${path}.json?auth=${encodeURIComponent(FIREBASE_DB_SECRET)}`; }
function dbGet_(path) {
  const r = UrlFetchApp.fetch(dbUrl_(path), { method: 'get', muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) { log(`❌ DB 읽기 실패 ${path}: ${r.getContentText()}`); return undefined; }
  return JSON.parse(r.getContentText());  // 데이터 없음 = null
}
function dbPost_(path, obj) {
  const r = UrlFetchApp.fetch(dbUrl_(path), { method: 'post', contentType: 'application/json', payload: JSON.stringify(obj), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) { log(`❌ DB 등록 실패 ${path}: ${r.getContentText()}`); return null; }
  const j = JSON.parse(r.getContentText()); return j && j.name ? j.name : null;
}
function dbPatch_(path, obj) {
  const r = UrlFetchApp.fetch(dbUrl_(path), { method: 'patch', contentType: 'application/json', payload: JSON.stringify(obj), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) log(`❌ DB 수정 실패 ${path}: ${r.getContentText()}`);
  return r.getResponseCode() === 200;
}
function dbDelete_(path) {
  const r = UrlFetchApp.fetch(dbUrl_(path), { method: 'delete', muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) log(`❌ DB 삭제 실패 ${path}: ${r.getContentText()}`);
  return r.getResponseCode() === 200;
}
function todayString_() { return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd'); }
function log(m) { Logger.log(m); }

// ==============================================================================
// 운영 도구 (편집기에서 직접 실행)
// ==============================================================================

/**
 * [1회 실행] 예전 버전이 만든 일정에 calendarEventId 를 채웁니다.
 * 캘린더 설명란의 "[FaWW 출장연동 ID: key]" 태그로 찾아 연결합니다. 아무것도 삭제하지 않습니다.
 */
function migrateLinkCalendarEventIds() {
  const trips = dbGet_('businessTrips') || {};
  const cal = getTargetCalendar_();
  const w = syncWindow_();
  const events = cal.getEvents(w.start, w.end);
  const byKey = {};
  const re = new RegExp(`\\[${TRIP_ID_TAG}:\\s*([^\\]]+)\\]`);
  events.forEach(ev => { const m = (ev.getDescription() || '').match(re); if (m) { byKey[m[1]] = byKey[m[1]] || []; byKey[m[1]].push(ev); } });

  let linked = 0, multi = 0;
  Object.keys(trips).forEach(key => {
    if (trips[key].calendarEventId) return;
    const evs = byKey[key];
    if (!evs) return;
    if (evs.length > 1) { multi++; log(`⚠️ 같은 ID 태그 일정이 ${evs.length}개: ${trips[key].name} (Key: ${key}) → cleanupDuplicatesDryRun 으로 확인`); }
    dbPatch_(`businessTrips/${key}`, { calendarEventId: evs[0].getId() });
    linked++;
  });
  log(`✅ calendarEventId 연결 ${linked}건 (ID 중복 ${multi}건)`);
}

function cleanupDuplicatesDryRun() { auditAndCleanupDuplicates_(true); }
function cleanupDuplicatesApply() { auditAndCleanupDuplicates_(false); }

/**
 * 중복 정리.
 * 1) businessTrips: 같은 날짜·담당자·(이름 유사 또는 주소 동일) 그룹에서 1건만 남김 (확정 > calendarEventId 있음 > 가장 오래된 순)
 * 2) 구글 캘린더: FaWW가 만든 일정(ID 태그 있음) 중 같은 날짜·같은 제목이 여러 개면 1건만 남김.
 *    남는 일정이 가리키는 DB 레코드가 없으면(고아) 보고만 함.
 * 3) external_events: 조회 범위 안에서 캘린더에 없는 항목 삭제 (메인 동기화와 같은 규칙)
 * dryRun=true 면 로그만 남기고 아무것도 바꾸지 않습니다.
 */
function auditAndCleanupDuplicates_(dryRun) {
  log(`=== 중복 정리 ${dryRun ? '(미리보기)' : '(실행)'} ===`);
  const trips = dbGet_('businessTrips') || {};
  const cal = getTargetCalendar_();

  // 1) DB 중복
  const keys = Object.keys(trips).sort((a, b) => (trips[a].timestamp || 0) - (trips[b].timestamp || 0));
  const used = {}; let dbRemoved = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]; if (used[k]) continue;
    const t = trips[k];
    const group = [k];
    let weak = false;
    for (let j = i + 1; j < keys.length; j++) {
      const k2 = keys[j]; if (used[k2]) continue; const t2 = trips[k2];
      if ((t.startDate || t.date) !== (t2.startDate || t2.date)) continue;
      if (!sameAssignee_(t.assignee, t2.assignee)) continue;
      const strong = similarName_(t.name, t2.name) || sameAddress_(t.address, t2.address);
      const sameThread = t.sourceThreadId && t.sourceThreadId === t2.sourceThreadId;
      if (strong || sameThread || looselySimilarName_(t.name, t2.name)) { group.push(k2); if (!strong) weak = true; }
    }
    if (group.length < 2) continue;
    group.forEach(g => used[g] = true);
    const score = g => (trips[g].status === '확정' ? 2 : 0) + (trips[g].calendarEventId ? 1 : 0);
    group.sort((a, b) => score(b) - score(a) || (trips[a].timestamp || 0) - (trips[b].timestamp || 0));
    const keep = group[0];
    log(`[DB 중복${weak ? ' · 유사도 낮음, 확인 필요' : ''}] 유지: "${trips[keep].name}" ${trips[keep].startDate} ${trips[keep].assignee} (Key ${keep})`);
    group.slice(1).forEach(g => {
      log(`   삭제 예정: "${trips[g].name}" ${trips[g].startDate} ${trips[g].assignee} ${trips[g].status} (Key ${g})`);
      if (!dryRun) { cancelTrip_(g, trips); dbRemoved++; }
    });
  }

  // 2) 캘린더 중복 (FaWW 생성분만)
  const w = syncWindow_();
  const events = cal.getEvents(w.start, w.end);
  const re = new RegExp(`\\[${TRIP_ID_TAG}:\\s*([^\\]]+)\\]`);
  const groups = {}; let calRemoved = 0, orphans = 0;
  events.forEach(ev => {
    const m = (ev.getDescription() || '').match(re); if (!m) return;
    const day = Utilities.formatDate(ev.getStartTime(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
    const title = norm_(ev.getTitle().replace(/^\[[^\]]*\]\s*/, ''));
    const gk = `${day}|${title}`;
    (groups[gk] = groups[gk] || []).push({ ev, tripKey: m[1] });
  });
  Object.keys(groups).forEach(gk => {
    const g = groups[gk];
    const live = g.filter(x => trips[x.tripKey]);
    if (live.length === 0) { orphans += g.length; g.forEach(x => log(`[캘린더 고아] "${x.ev.getTitle()}" ${gk.split('|')[0]} → DB에 없는 Key ${x.tripKey} (수동 확인 필요, 삭제하지 않음)`)); return; }
    if (g.length < 2) return;
    const keep = live.find(x => trips[x.tripKey].calendarEventId === x.ev.getId()) || live[0];
    log(`[캘린더 중복] 유지: "${keep.ev.getTitle()}" ${gk.split('|')[0]}`);
    g.forEach(x => {
      if (x === keep) return;
      log(`   삭제 예정: "${x.ev.getTitle()}" (Key ${x.tripKey})`);
      if (!dryRun) { x.ev.deleteEvent(); calRemoved++; }
    });
    if (!dryRun && trips[keep.tripKey].calendarEventId !== keep.ev.getId()) dbPatch_(`businessTrips/${keep.tripKey}`, { calendarEventId: keep.ev.getId() });
  });

  // 3) external_events
  if (!dryRun) syncGoogleCalendarDirectlyToFirebase();
  else {
    const existing = dbGet_('external_events') || {};
    const liveKeys = {}; events.forEach(ev => liveKeys[restEventKey_(ev)] = true);
    const wStart = Utilities.formatDate(w.start, CONFIG.TIMEZONE, 'yyyy-MM-dd'), wEnd = Utilities.formatDate(w.end, CONFIG.TIMEZONE, 'yyyy-MM-dd');
    let stale = 0;
    Object.keys(existing).forEach(k => { const sd = existing[k] && existing[k].startDate; if (!liveKeys[k] && sd && sd >= wStart && sd <= wEnd) { stale++; log(`[앱 잔여] "${existing[k].title}" ${sd} (key ${k}) → 캘린더에 없음, 실행 시 삭제`); } });
    log(`external_events 잔여 ${stale}건`);
  }

  log(`=== ${dryRun ? '미리보기 끝' : `정리 완료: DB ${dbRemoved}건, 캘린더 ${calRemoved}건 삭제`} (고아 ${orphans}건은 수동 확인) ===`);
}

/** 가장 최근 스레드의 마지막 메일을 분석만 해 봅니다. DB·캘린더·별표 변경 없음. */
function previewLatestThreadParse() {
  const threads = findTargetThreads_(); if (!threads || threads.length === 0) { log('스레드 없음'); return; }
  const thread = threads[0];
  const labelInfo = parseTripLabel_(thread); if (!labelInfo) { log('출장 라벨 없음'); return; }
  const messages = thread.getMessages();
  const allTrips = dbGet_('businessTrips') || {};
  const ctx = buildThreadContext_(messages, messages.length - 1, labelInfo, tripsForThread_(allTrips, thread.getId()));
  log('입력:\n' + JSON.stringify(ctx, null, 2));
  log('결과:\n' + JSON.stringify(parseWithChatGPT_(ctx), null, 2));
}

/** 제목으로 찾은 스레드의 처리 표식(별표 + DB)을 지워 다음 실행 때 다시 분석하게 합니다. 일정 자체는 지우지 않습니다. */
function resetThreadSyncStateBySubject(subject) {
  subject = subject || PropertiesService.getScriptProperties().getProperty('RESET_SUBJECT');
  if (!subject) { log('제목을 인자로 주거나 스크립트 속성 RESET_SUBJECT 에 넣으세요.'); return; }
  const threads = GmailApp.search(`subject:"${subject}"`, 0, 5);
  if (threads.length === 0) { log('해당 제목 스레드 없음'); return; }
  const patch = {};
  threads.forEach(th => th.getMessages().forEach(m => { if (m.isStarred()) m.unstar(); patch[m.getId()] = null; }));
  dbPatch_('gmailSync/processed', patch);
  log(`✅ ${threads.length}개 스레드, ${Object.keys(patch).length}개 메일 표식 제거. (주의: 이 스레드의 등록 일정이 DB에 그대로 있으므로 재분석 시 update 로 처리됩니다.)`);
}
