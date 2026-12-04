# BatchWatch

정기 수집 작업의 시작 누락, 실행 오류, 데이터 이상을 감지하고 복구 결과까지 확인하는 **배치 운영 대시보드**입니다. 공모전 목록 구조가 바뀌면 수집기가 오류 없이 종료해도 결과가 0건일 수 있습니다. BatchWatch는 실행 결과를 검증해 직전 정상 데이터를 보존하고, 검증을 통과한 재실행을 같은 장애의 복구로 기록합니다.

[공개 데모](https://batchwatch-doyoon.dle7908.chatgpt.site/) · [56초 시연 영상](docs/batchwatch-demo.mp4) · [연동 작업](https://batchwatch-doyoon.dle7908.chatgpt.site/#staging) · [7일 운영 리포트](https://batchwatch-doyoon.dle7908.chatgpt.site/#report)

![BatchWatch 작업 운영 현황과 장애 시뮬레이션](docs/batchwatch-preview.jpg)

## 장애를 재현하고 복구하기

1. 공개 데모에서 **목록 구조 변경 → 시나리오 실행**을 누릅니다. 정상 스냅샷 6건은 유지되고, 파서가 0건을 반환한 실행에 **수집 건수 기준 미달** 장애가 열립니다.
2. **로그 보기**에서 실패한 검증을 확인합니다. 입력을 복원하기 전에 재실행하면 같은 장애에 실패 시도가 추가됩니다.
3. **원본 복원 → 재실행**을 누릅니다. 고유 ID 6개와 중복 0건을 검증하면 정상 스냅샷을 갱신하고 장애를 해결합니다.
4. **응답 오류**, **중복 수집**, **시작 신호 누락**도 재현할 수 있습니다. HTTP 503 시나리오에서 자동 재시도 전에 원본을 복원하면, 다음 시도가 복구를 검증합니다.

시연 수집기는 Contestly의 위비티 어댑터와 같은 목록 선택자와 식별자를 사용합니다. 입력은 저장소에 포함된 테스트 HTML이며, 실행·로그·초기화는 브라우저별 세션에 격리됩니다. 시연 세션은 2시간 뒤 만료됩니다. [Contestly 위비티 어댑터](https://github.com/doddak-147/contest-project/blob/main/scripts/sources/wevity.py)

## 감지와 복구

| 작업 | 구현 |
| --- | --- |
| 예약 감시 | 15분 단위 슬롯의 시작·실행·완료를 추적합니다. 시작 유예 10분과 실행 제한 60초를 넘긴 경우를 감지합니다. 누락 시연의 시작 유예는 5초입니다. |
| 데이터 검증 | 시연과 공용 테스트 수집에서는 고유 ID 3개 미만 또는 중복 ID가 있는 결과를 실패로 처리합니다. 정상 스냅샷은 검증이 끝난 뒤 갱신합니다. |
| 재시도 | HTTP 503과 일시적 연결 오류는 최대 두 번 다시 시도합니다. 대기 시간은 공용 수집에서 30초와 2분, 시연에서 3초와 8초입니다. |
| 장애 이력 | 최초 감지, 재실행, 복구 시각과 로그를 한 장애에 기록합니다. 슬롯마다 시작 기록을 하나만 허용하고 실행 결과, 스냅샷, 장애 상태는 한 트랜잭션으로 반영합니다. |
| 백업 복원 | 테스트 SQLite를 별도 DB로 복원해 무결성, 필수 테이블, 행 수, 체크섬을 검증합니다. 파일과 행 수가 정상이어도 필수 테이블이 빠진 경우를 실패 시나리오로 검증합니다. |

[예약 감시 이력](https://github.com/doddak-147/batchwatch/actions/workflows/scheduled-monitor.yml) · [SQLite 복원 워크플로](https://github.com/doddak-147/batchwatch/actions/workflows/backup-restore.yml)

## Contestly 연동과 공개 전 검증

| 실행 경로 | 다루는 데이터 | 확인할 수 있는 기록 |
| --- | --- | --- |
| Contestly 테스트 수집 | 기존 Python 파서에 테스트 HTML을 전달하는 GitHub Actions 작업 | 시작·종료 시각, 파싱 건수, 실패 원인, 원본 로그 |
| Contestly 운영 수집 | GitHub 저장소에서 공개하는 공모전 JSON | 출처별 수집 건수와 캐시 사용, 공개 전 검증 결과, 원본 로그 |
| Contestly 운영 DB 수집 | Ubuntu의 실제 공모전 수집과 DB 반영 | 인증된 예약 실행, 관찰·강제 모드, 출처별 검증 결과 |
| Contestly 공개 DB 현황 | 공개 API에서 확인한 출처별 건수 | 자료 기준 시각과 마지막 확인 기록. 공개 API가 일시적으로 응답하지 않으면 확인한 데이터를 표시합니다. |

GitHub Actions는 OIDC로 실행을 인증합니다. Ubuntu 점검과 운영 DB 수집에는 별도의 서비스 자격 증명을 사용합니다. 공개 API에서 읽은 건수는 연동 작업 화면에서 조회할 수 있으며, 운영 DB 예약 리포트는 인증된 실행으로 집계합니다. [테스트 수집 워크플로](https://github.com/doddak-147/contest-project/actions/workflows/batchwatch-staging.yml) · [운영 수집 워크플로](https://github.com/doddak-147/contest-project/actions/workflows/update-contests.yml)

- **출처별 품질 판정**은 페이지 제한이 같은 최근 정상 수집 최대 7회를 비교합니다. 정상 표본이 3회 이상이고 중앙값이 10건 이상이면, 이번 수집 건수가 중앙값의 절반 미만일 때 급감으로 판정합니다. 캐시로 대체한 출처는 별도 실패로 표시합니다.
- **GitHub 공개 JSON**은 문제가 있는 출처를 직전 정상 자료로 유지하고 정상 출처만 갱신합니다. 검토를 완료하지 못한 실행은 저장소 공개를 보류합니다.
- **Ubuntu 운영 DB**의 관찰 모드는 기존 DB 반영을 계속하면서 검증 결과를 기록합니다. 강제 모드는 정상 출처의 새 자료와 보류 출처의 직전 정상 자료를 합쳐 반영합니다. 검증할 수 없거나 모든 출처가 보류되면 기존 DB를 유지합니다.
- **출처별 장애·복구 웹훅**은 상태가 바뀔 때 알림을 대기열에 넣습니다. 전송에 실패하면 같은 `Idempotency-Key`로 재시도하고, 성공 응답을 받은 뒤 처리 완료로 기록합니다. 운영 전송에는 수신 주소 설정이 필요합니다.

## 운영 구성과 리포트

```mermaid
flowchart LR
    Visitor["방문자 브라우저"] --> Demo["세션별 장애 시연"]
    Scheduler["Ubuntu systemd · GitHub Actions · Sites"] --> Monitor["공용 예약 감시"]
    Contestly["Contestly 테스트·공개 JSON·운영 DB"] --> Evidence["실행 및 출처별 검증 기록"]
    Demo --> Store["개발 SQLite · 공개 Cloudflare D1"]
    Monitor --> Store
    Evidence --> Store
    Store --> Dashboard["대시보드 · 장애 이력 · 7일 리포트"]
```

- **Ubuntu `systemd`**가 5분마다 공용 점검을 호출합니다. GitHub Actions는 매시 5·20·35·50분(UTC)에 실행되고, 소유자 인증을 사용하는 Sites 예약은 매시 7분에 보조 경로를 실행합니다. 여러 경로가 도착해도 같은 슬롯은 한 번만 시작됩니다. 보조 예약은 지연된 BatchWatch 자체 슬롯을 점검합니다.
- **외부 헬스체크**는 최근 점검 시각과 현재 사용할 수 있는 예약 경로를 반환합니다. 점검 대기 또는 지연 상태는 HTTP 503으로 확인할 수 있습니다. [헬스체크](https://batchwatch-doyoon.dle7908.chatgpt.site/api/monitor/health)
- **최근 7일 리포트**에는 작업별 정시 완료율, 지연·실패·누락·판정 대기, 최근 예약 성공과 복구 시간 중앙값이 표시됩니다. `집계 근거`에서는 예정 시각의 슬롯과 시도를, `해결된 장애`에서는 해결 시각을 기준으로 집계한 복구 기록을 확인합니다. 방문자 시연과 수동 실행은 예약 통계에서 제외합니다.

| 연동 예약 | 예정 시각 | 정시 완료 기준 |
| --- | --- | --- |
| Contestly 테스트 수집 | 매시 12분 UTC | 20분 |
| Contestly 운영 수집 | 매일 오전 9시 KST | 60분 |
| Contestly 운영 DB 수집 | 매일 오전 9시 KST | 45분 |
| SQLite 백업 복원 | 매일 오전 9시 23분 KST | 30분 |

## 운영 반영과 검증 결과

- **Ubuntu 전환**은 2026년 12월 4일에 확인했습니다. Windows의 자동 시작을 끈 뒤에도 Naver Cloud의 Ubuntu에서 **22:10:07 KST** 예약 점검이 공개 대시보드에 기록됐고, Contestly 공개 수집 API는 HTTP 200으로 응답했습니다.
- **운영 DB**는 관찰 모드로 연결했습니다. 전환 시점에 수집 서비스의 DB 읽기와 BatchWatch 인증을 확인했습니다. 정규 수집 결과는 운영 DB 리포트에서 확인할 수 있습니다.
- **자동 검증**에서는 BatchWatch 서버 테스트 30개와 Chromium 시나리오 3개가 통과했습니다. 장애와 복구, 중복 실행 제어, 방문자 격리, 재시도, 인증과 스냅샷 보존을 검증합니다. [BatchWatch CI 검증](https://github.com/doddak-147/batchwatch/actions/runs/47278462539/attempts/2) · [Contestly systemd·통합 검증](https://github.com/doddak-147/contest-project/actions/runs/47278462441)

## 로컬 실행과 테스트

Node.js 24 이상이 필요합니다.

```bash
npm ci
npm run dev
```

[127.0.0.1:4280](http://127.0.0.1:4280/)에서 시연을 엽니다. 로컬 데이터는 기본적으로 `.batchwatch/monitor.sqlite`에 저장합니다. `BATCHWATCH_PORT`와 `BATCHWATCH_DB`로 포트와 DB 경로를 바꿀 수 있습니다.

```bash
npm test
npm run build
npx playwright install --only-shell chromium
npm run test:e2e
```

| 구성 | 역할 |
| --- | --- |
| `public/` | 공개 대시보드, 장애 시연, 연동 실행과 리포트 |
| `src/collector.mjs`, `src/monitor.mjs` | 파싱과 데이터 검증, 예약 슬롯과 장애 상태 관리 |
| `src/worker.mjs`, `src/sessions.mjs` | API 요청 인증과 방문자 격리 |
| `src/staging.mjs`, `src/operating-report.mjs` | 연동 실행 기록, 출처별 판정과 운영 통계 |
| `drizzle/`, `.github/workflows/` | 공통 DB 마이그레이션, CI와 정기 작업 |

## 배포와 운영 설정

공개 서비스는 ChatGPT Sites의 Cloudflare Worker와 D1을 사용합니다. Sites 보조 예약은 `BATCHWATCH_SCHEDULER_OWNER_EMAIL`에 등록된 소유자를 확인합니다. Ubuntu의 보안 토큰은 운영 서버에 보관하고 SHA-256 해시를 각각 `BATCHWATCH_SYSTEMD_TOKEN_SHA256`, `BATCHWATCH_COLLECTION_TOKEN_SHA256`에 설정합니다. 운영 DB의 강제 모드는 비교할 수 있는 정상 실행을 세 번 이상 확인한 뒤 적용합니다. [Ubuntu 연동 및 웹훅 설정](https://github.com/doddak-147/contest-project/blob/main/docs/operations.md#batchwatch-ubuntu-연동)

Windows에서 별도로 점검할 때는 `scripts/run-timer.ps1`을 실행합니다. `-Repeat`는 PC가 켜져 있고 사용자가 로그인한 동안 반복합니다. 토큰은 DPAPI로 암호화해 `%LOCALAPPDATA%\BatchWatch\timer-token`에서 읽고 Sites는 `BATCHWATCH_TIMER_TOKEN_SHA256`으로 검증합니다.
