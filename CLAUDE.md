# CLAUDE.md — FaWW Workspace (leave-system-real)

Claude가 이 저장소에서 작업할 때 먼저 읽는 안내서입니다. 응답·커밋 메시지·문서는 **한국어**로 작성합니다.

## 프로젝트 개요

FaWW 사내 업무 도구(휴가·출장·업무 칸반·캘린더·파일·채팅). 빌드 도구는 Vite, 배포는 GitHub Pages(`main` 푸시 시 `.github/workflows/deploy.yml`, base `/leave-system-real/`).

- 프런트엔드: `index.html` + `public/` 아래 **전역 스크립트**(ES 모듈 아님). `index.html`의 `<script>` 로드 순서가 곧 의존성입니다.
- 백엔드: Firebase Realtime DB(`coworking-tool-default-rtdb`), Auth(Google), Storage, Functions(v8 compat SDK).
- 외부 연동: Kakao 지도·모빌리티(`index.js` Functions `getKakaoRoute`), Google Calendar(`public/services/services.js`), Gmail→OpenAI Apps Script(`gmail_sync_apps_script.js`, 별도 배포 — 교체 절차는 `docs/gmail-sync/SETUP.md`). 레포의 이 파일이 실제 배포 코드와 같도록 유지합니다.
- 보안 규칙: `database.rules.json`.

## 실제로 실행되는 파일 vs 실행되지 않는 파일

| 런타임에 로드됨 (수정 대상) | 로드되지 않음 (참고용·별도 배포) |
|---|---|
| `public/js/*.js`, `public/services/*.js`, `public/features/**` | 루트 `config.js`, `main.js`, `kanban_v2.js` (구버전 중복본) |
| `index.html` 인라인 스크립트 | `index.js` (Firebase Functions), `gmail_sync_apps_script.js` (Apps Script) |

루트 중복본은 `public/` 본과 내용이 다릅니다. **앱 동작을 바꿀 때는 `public/` 쪽만 수정**하고, 루트 파일은 사용자가 지시할 때만 건드립니다.

## 작업 규칙

1. **운영 DB·Storage·Google 계정에 쓰지 않습니다.** 검증은 정적 분석, 가짜 Firebase(`tools/mobile-audit`), 에뮬레이터(`tools/security-rules`)로만 합니다.
2. **비밀값을 커밋하지 않습니다.** API 키는 GitHub Secrets(`VITE_FIREBASE_API_KEY`, `VITE_KAKAO_APP_KEY`, `VITE_KAKAO_JS_KEY`)와 Apps Script 속성(`FIREBASE_AUTH_TOKEN`, `OPENAI_API_KEY`)에서 주입됩니다. `.env` 파일은 만들거나 커밋하지 않습니다.
3. 전역 함수는 **나중에 로드된 정의가 이깁니다**(예: `allowDrop`, `setCalendarFilter`, `switchTab`). 함수를 추가·이동할 때 중복 정의 여부를 `node tools/refactoring/audit-globals.mjs`로 확인합니다.
4. 관리자 판별(`ADMIN_UIDS`, `ADMIN_EMAILS` in `public/js/config.js`)을 바꾸면 `database.rules.json`의 같은 값도 함께 바꿔야 합니다.
5. 사용자에게 보이는 변경을 배포할 때는 `public/js/config.js`의 `APP_VERSION`과 `sw.js`의 `CACHE_NAME`을 함께 올려 PWA 캐시를 갱신합니다.
6. 기존 동작의 버그를 발견하면 바로 고치지 말고, "동작 보존 vs 수정"을 사용자에게 먼저 확인합니다(`docs/refactoring/PHASE1_REPORT.md`의 위험 목록 참고).
7. 기본 브랜치(`main`)에 직접 푸시하지 않습니다. 작업 브랜치를 만들고 PR로 올립니다 — `main` 푸시는 곧바로 운영 배포입니다.

## 데이터 계약 요약 (자세한 내용은 PHASE1_REPORT.md)

- `tasks`: 업무(`status: todo|doing|done|archived`), 회의 피드(`status:'feed'`), `tasks/dailyRoutine`, `tasks/notifications/{uid}`가 한 노드에 공존. `done`은 최근 50건만 구독.
- `leaves`: 날짜별 1레코드, 상태 `pending|approved|rejected|cancel_requested`.
- `businessTrips`, `businessCommunications`: Gmail 동기화 Apps Script가 기록.
- `external_events`: Google Calendar 동기화 결과(통째로 `set`됨 — 앱 쪽 수정이 덮어써질 수 있음).
- 담당자 `assignee`는 UID가 아니라 **표시 이름의 쉼표 연결 문자열**.

## 자동화(출장 배정 검토) 모듈

`public/features/automation/` — 엔진은 순수 함수, 조회는 읽기 전용, 화면은 관리자 전용. 세부 설계는 `public/features/automation/README.md`.

## 명령어

```bash
npm install                    # 의존성
npx vite                       # 로컬 개발 서버
npx vite build                 # dist 빌드 (배포와 같게: --base=/leave-system-real/)

# 테스트 (모두 운영 DB 미접속)
node tools/automation/test-phase1a.mjs        # 충돌 엔진
node tools/automation/test-phase1b.mjs        # 조회·모델
node tools/refactoring/audit-globals.mjs      # 전역 함수·로드 순서 점검
node tools/gmail-sync/test-gmail-sync.mjs     # Gmail 연동 Apps Script (가짜 Gmail·DB·캘린더)
cd tools/mobile-audit && npm install && cd - && npx vite build && node tools/mobile-audit/shoot.mjs   # 모바일 화면 스크린샷 (/tmp/shots)
cd tools/security-rules && npm install && npm test                                                     # 보안 규칙 (에뮬레이터)
```

`tools/automation/test-*-ui.mjs`는 `tools/mobile-audit` 준비(npm install + 빌드)가 필요합니다.
