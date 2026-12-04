# Gmail → 출장 일정 자동 연동 (Apps Script v2) 교체·세팅 가이드

대상 파일: `gmail_sync_apps_script.js` (Google Apps Script에 붙여 넣어 실행하는 코드. 웹앱 빌드에는 포함되지 않음)
검증: `node tools/gmail-sync/test-gmail-sync.mjs` (가짜 Gmail·DB·캘린더로 41개 시나리오, 운영 접속 없음)

---

## 1. 무엇이 바뀌었나

| 문제 (v1) | v2 |
|---|---|
| 답장이 올 때마다 스레드 전체를 "새 일정"으로 다시 뽑아, 장소명 표기가 조금만 달라져도 같은 출장이 또 등록됨 | 이 스레드로 이미 등록된 일정 목록(id 포함)을 ChatGPT에 같이 넘기고, **새 메일 때문에 바뀌는 것만** id 기준 `create / update / cancel` 로 받음. 그 위에 날짜+담당자+장소 유사도로 한 번 더 걸러서 create를 update로 바꿈 |
| 답장 인용문까지 분석에 들어가 같은 일정이 한 번에 두 번 추출됨 | `>` 인용 줄, "…님이 작성:", "On … wrote:" 이하를 제거하고 분석 |
| 캘린더 일정을 제목 단어 겹침으로 찾음 → 못 찾으면 새로 생성 | 만들 때 캘린더 일정 ID를 `businessTrips/{key}/calendarEventId`에 저장하고 항상 그 ID로 수정·삭제. (예전 일정은 설명란의 `[FaWW 출장연동 ID: …]` 태그로 찾아 연결) |
| 조율중 → 확정으로 바뀌면 캘린더에 올라가지 않음 | 확정되는 순간 캘린더 일정이 없으면 생성 |
| 후보 여러 개 중 하나를 확정하면 엉뚱한 날짜가 확정으로 남음 | 확정된 id만 `확정`, 같은 장소의 나머지 후보는 삭제 (ChatGPT가 빠뜨려도 자동 정리) |
| 캘린더에서 지운 일정이 앱(`external_events`)에 영원히 남음 | 조회 범위(과거 3개월~미래 6개월) 안에서 캘린더에 없는 항목은 앱에서도 삭제 |
| 같은 캘린더 일정이 앱 DB에 두 키로 저장됨 (웹앱: `abc`, 스크립트: `abc_google_com`) | 스크립트도 웹앱과 같은 키(`abc`)를 사용. 옛 `_google_com` 키는 첫 실행 때 자동 정리 |
| 앱에서 바꾼 담당자/상태가 10분마다 초기값으로 덮어써짐 | 앱 관리 필드(담당자·상태·우선순위)는 보존, 구글 쪽 필드(제목·설명·장소·날짜)만 갱신 |
| DB 읽기가 실패해도 빈 목록으로 진행 → 전부 신규 등록 | DB를 못 읽으면 실행 중단 |
| ChatGPT 분석이 실패한 메일도 별표가 찍혀 영영 누락 | 실패한 메일은 표식을 남기지 않아 다음 실행에서 재시도 |

### DB에 추가되는 것
- `businessTrips/{key}`: `calendarEventId`, `sourceMessageId`, `lastSyncedAt` 필드 추가 (기존 필드는 그대로)
- `businessCommunications/{key}`: `sourceThreadId`, `sourceMessageId` 추가
- 새 노드 `gmailSync/processed/{messageId}`: 처리한 메일 기록. 보안 규칙에 없는 노드라 **앱에서는 접근 불가**, 스크립트만 DB 시크릿으로 씀. 규칙 변경 불필요.

### 바뀌지 않는 것
- 함수 이름 `autoRegisterTripsWithChatGPT` (기존 트리거 그대로 사용 가능)
- 스크립트 속성 이름 (`FIREBASE_AUTH_TOKEN` 또는 `FIREBASE_DB_SECRET`, `OPENAI_API_KEY`)
- 라벨 규칙 ("회사명/담당자명" 계층형 라벨), 별표로 처리 완료 표시
- 휴가 → 캘린더 동기화 로직

---

## 2. 교체 전 준비 (10분)

1. **백업**
   - Firebase 콘솔 → Realtime Database → `businessTrips`, `external_events`, `businessCommunications` 각각 ⋮ → JSON 내보내기
   - Google 캘린더 → 설정 → FAWW 캘린더 → 내보내기 (.ics)
2. **기존 트리거 중지**: Apps Script 편집기 → 왼쪽 ⏰ 트리거 → `autoRegisterTripsWithChatGPT` 트리거 삭제 (교체 작업 중에 v1이 돌면 안 됨)
3. **스크립트 속성 확인**: ⚙️ 프로젝트 설정 → 스크립트 속성에 `FIREBASE_AUTH_TOKEN`(또는 `FIREBASE_DB_SECRET`)과 `OPENAI_API_KEY`가 있는지 확인

---

## 3. 교체 순서

### 3-1. 코드 붙여넣기
`Code.gs`(기존 파일) 내용을 전부 지우고 레포의 `gmail_sync_apps_script.js` 내용을 붙여 넣고 저장(⌘S / Ctrl+S).

### 3-2. 권한 승인
함수 선택 상자에서 `previewLatestThreadParse` 를 고르고 ▶ 실행. 처음 한 번 "승인 필요" 창이 뜹니다 → 계정 선택 → "고급" → "…(안전하지 않음)으로 이동" → 허용.
필요한 권한: Gmail 읽기·수정(별표), 캘린더, 외부 서비스 연결(Firebase·OpenAI). 이전 버전과 동일.

### 3-3. 분석 품질 확인 (DB·캘린더 변경 없음)
`previewLatestThreadParse` 실행 → 실행 로그(Ctrl+Enter)에서 확인:
- `입력:` 의 `registered_trips` 에 이 스레드의 기존 일정이 id와 함께 들어갔는지
- `결과:` 의 `trips` 가 기존 일정 id로 `update` 를 내는지 (`create` 가 아니라)
- `message_type` 이 메일 성격과 맞는지

이상하면 여기서 멈추고 로그를 저에게 주세요. 코드가 아직 운영 데이터를 건드리지 않은 상태입니다.

### 3-4. 기존 일정에 캘린더 ID 연결 (1회)
`migrateLinkCalendarEventIds` 실행. 로그 예: `✅ calendarEventId 연결 37건 (ID 중복 2건)`.
"ID 중복"은 같은 출장 태그를 가진 캘린더 일정이 2개 이상이라는 뜻 → 다음 단계에서 정리됩니다.

### 3-5. 이미 생긴 중복 정리
1. `cleanupDuplicatesDryRun` 실행 → 로그 검토. **아무것도 지우지 않습니다.**
   - `[DB 중복] 유지: … / 삭제 예정: …` — 같은 날짜·담당자·비슷한 장소의 DB 레코드
   - `[DB 중복 · 유사도 낮음, 확인 필요]` — 장소명이 많이 다른데 같은 날·같은 담당자라서 묶인 것. **진짜 다른 출장이면** 이 단계에서 멈추고 알려 주세요 (해당 레코드의 담당자나 날짜를 앱에서 먼저 바꿔 두면 묶이지 않습니다)
   - `[캘린더 중복]` — FaWW가 만든 캘린더 일정 중 같은 날·같은 제목이 2개 이상
   - `[캘린더 고아]` — DB에는 없는데 캘린더에 남은 FaWW 일정. **지우지 않고 보고만** 하니 직접 확인 후 캘린더에서 삭제
   - `[앱 잔여]` — 캘린더에 없는데 앱에 남은 일정 (실행 시 삭제)
2. 삭제 예정 목록이 맞으면 `cleanupDuplicatesApply` 실행.

### 3-6. 수동 1회 실행
`autoRegisterTripsWithChatGPT` 실행 → 로그 마지막 줄 확인:
`=== 완료: 스레드 N, 메일 N, 생성 N, 수정 N, 취소 N, 소통 N, 오류 0 ===`
별표가 없는 메일이 많으면(이전 버전에서 실패해 쌓인 것) 첫 실행은 길 수 있습니다. 실행당 40개 메일까지만 처리하고 나머지는 다음 실행으로 넘깁니다(6분 제한 보호).

### 3-7. 트리거 재생성
⏰ 트리거 → + 트리거 추가 → 함수 `autoRegisterTripsWithChatGPT`, 이벤트 소스 "시간 기반", "분 단위 타이머", **10분마다** (이전과 같게). 실패 알림 "매일" 권장.

---

## 4. 운영 중 확인

### 매일 보면 좋은 것
Apps Script 편집기 → 왼쪽 "실행" 메뉴 → 최근 실행의 로그.
- `🛡️ 이미 등록된 일정이라 create → update 로 전환` : ChatGPT가 중복을 내려 했지만 막은 것. 자주 보이면 알려 주세요(프롬프트 조정).
- `⚠️ update 대상 id(…)를 찾지 못해 건너뜀` : ChatGPT가 없는 id를 말한 것. 해당 메일은 처리 표식이 남아 다시 분석되지 않으니, 필요하면 §5의 재동기화.
- `🔥` : 오류. 메일 단위 오류는 표식 없이 다음 실행에 재시도됩니다.

### 중복이 또 보이면
1. 캘린더 일정 설명란을 열어 `[FaWW 출장연동 ID: …]` 의 키가 두 일정에서 같은지 다른지 확인
2. 같으면 → `cleanupDuplicatesDryRun` 로 정리 가능. 다르면 → DB에 레코드가 2개라는 뜻. 그 메일 스레드 제목과 실행 로그를 저에게 주세요.

### 앱 화면에서 사라져야 할 일정이 남아 있으면
스크립트가 10분마다 조회 범위 안에서 정리합니다. 범위 밖(3개월 이전 / 6개월 이후)은 건드리지 않으니 직접 지워야 합니다.

---

## 5. 운영 도구

| 함수 | 용도 | 쓰기 |
|---|---|---|
| `previewLatestThreadParse` | 최근 스레드 분석 결과만 로그 | 없음 |
| `migrateLinkCalendarEventIds` | 옛 일정에 `calendarEventId` 연결 | DB 필드 추가만 |
| `cleanupDuplicatesDryRun` | 중복 정리 미리보기 | 없음 |
| `cleanupDuplicatesApply` | 중복 정리 실행 | DB·캘린더 삭제 |
| `resetThreadSyncStateBySubject` | 특정 스레드를 다시 분석하게 표식 제거 | 별표 해제, `gmailSync/processed` 삭제 |

`resetThreadSyncStateBySubject` 는 편집기에서 인자를 줄 수 없으므로, 스크립트 속성에 `RESET_SUBJECT` = (메일 제목 일부) 를 넣고 실행한 뒤 속성을 지웁니다. 일정 레코드는 지우지 않으므로 재분석 때 `update` 로 처리됩니다.

---

## 6. 설정값 (`CONFIG`, 코드 상단)

| 키 | 기본 | 의미 |
|---|---|---|
| `MAX_THREADS_PER_RUN` | 50 | 한 번에 살펴볼 스레드 수 (최신순) |
| `GMAIL_NEWER_THAN_DAYS` | 0 | 0=제한 없음. 메일이 많아 느리면 90 권장 |
| `MAX_MESSAGES_PER_RUN` | 40 | 한 번에 ChatGPT로 분석할 새 메일 수 |
| `CREATE_CALENDAR_ONLY_WHEN_CONFIRMED` | true | 확정일 때만 캘린더 생성 (조율중 후보는 캘린더에 안 올림) |
| `DELETE_CALENDAR_WHEN_UNCONFIRMED` | false | 확정→조율중으로 되돌아가면 캘린더 삭제(true) / 제목만 `[조율중]`(false) |
| `AUTO_CANCEL_OTHER_CANDIDATES` | true | 한 후보가 확정되면 같은 장소의 다른 조율중 후보 자동 삭제 |
| `EXTERNAL_EVENTS_PRESERVE_APP_FIELDS` | true | 앱에서 바꾼 담당자·상태 보존 |
| `SYNC_WINDOW_PAST_MONTHS` / `FUTURE_MONTHS` | 3 / 6 | 캘린더 조회·정리 범위 |

---

## 7. 롤백

v1 코드로 되돌리면 동작은 하지만, v1은 `external_events` 를 `_google_com` 키로 다시 만들어 앱에 같은 일정이 두 줄씩 생깁니다(앱이 화면에서 제목 비교로 합쳐 가립니다). v2가 추가한 DB 필드와 `gmailSync` 노드는 v1에 영향을 주지 않습니다.

---

## 8. 알려진 한계

- 일정이 같은 건인지의 1차 판단은 여전히 ChatGPT입니다. 코드의 안전장치는 "같은 스레드 + 같은 날짜 + 같은 담당자 + 장소가 분명히 다르지 않음"일 때만 같은 건으로 묶습니다. 같은 스레드에서 같은 날 비슷한 이름의 두 장소를 방문하는 경우는 하나로 합쳐질 수 있습니다.
- 반복(recurring) 캘린더 일정은 Apps Script와 웹앱이 만드는 키가 다를 수 있습니다. FAWW 캘린더에 반복 일정이 있다면 알려 주세요.
- 라벨이 없는 스레드, 최근 50개 밖의 스레드는 보지 않습니다 (v1과 동일).
- ChatGPT 호출은 새 메일 1통당 1회. 인용문을 빼고 보내므로 v1보다 토큰은 줄어듭니다.
