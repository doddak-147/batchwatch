# BatchWatch

정기 수집 작업의 **시작 누락·실행 오류·데이터 이상을 감지하고, 재실행 결과까지 검증하는 운영 대시보드**입니다. 공모전 수집기가 오류 없이 끝나더라도 목록 구조가 바뀌면 결과가 0건이 될 수 있습니다. BatchWatch는 이 상황을 장애로 기록하고, 문제가 있는 실행이 직전 정상 데이터를 덮어쓰지 않게 합니다.

[로그인 없이 데모 열기](https://batchwatch-doyoon.dle7908.chatgpt.site/) · [56초 시연 영상](docs/batchwatch-demo.mp4) · [CI 결과](https://github.com/doddak-147/batchwatch/actions/workflows/ci.yml) · [예약 감시 이력](https://github.com/doddak-147/batchwatch/actions/workflows/scheduled-monitor.yml)

![BatchWatch 현황과 장애 시뮬레이션 화면](docs/batchwatch-preview.jpg)

## 장애를 재현하고 복구하기

1. **목록 구조 변경 → 시나리오 실행**을 누릅니다. 제목 요소가 바뀐 테스트 HTML이 들어오면 파서 결과가 0건이 되고 **수집 건수 기준 미달** 장애가 열립니다. 직전 정상 스냅샷 6건은 그대로 남습니다.
2. **로그 보기**에서 어떤 입력을 사용했고 어느 검증이 실패했는지 확인합니다. 원본을 복원하기 전에 재실행하면 같은 장애의 시도 이력이 늘어나고 미해결 상태가 유지됩니다.
3. **원본 복원 → 재실행**을 누릅니다. 새 실행에서 고유 ID 6개와 중복 0건이 검증되면 정상 스냅샷을 갱신하고 같은 장애를 해결합니다.
4. **시작 신호 누락**에서는 예약 후 5초 동안 시작 기록이 없으면 장애가 열립니다. **응답 오류**와 **중복 수집**도 실습할 수 있습니다. **시연 초기화**는 현재 브라우저의 시연 환경을 새로 시작합니다.
5. **응답 오류 → 시나리오 실행**으로 HTTP 503을 재현합니다. 자동 재시도 전에 **원본 복원**을 누르면, 다음 시도가 정상 데이터를 검증해 같은 장애를 해결합니다. 원본 오류가 계속되면 두 번 시도한 뒤 열린 장애를 남깁니다. 장애의 **시간 이력**에서 재시도 사유와 다음 시각을 확인할 수 있습니다.

테스트 수집기는 Contestly의 위비티 목록 어댑터와 같은 `ul.list > li .tit a[href]` 선택자와 `ix` 식별자를 사용합니다. 시연은 저장소에 포함한 HTML과 응답 오류를 사용합니다. [Contestly 수집 어댑터](https://github.com/doddak-147/contest-project/blob/main/scripts/sources/wevity.py)

## 연동 수집과 감시 상태

- **감시 정상·지연**은 GitHub 정기 예약(30분 기준)과 독립 보조 예약(75분 기준)의 마지막 기록을 사용합니다. 로컬에서는 서버 타이머의 점검 시각을 사용합니다. [외부 헬스체크](https://batchwatch-doyoon.dle7908.chatgpt.site/api/monitor/health)는 동작 중인 예약 경로를 반환하며, 첫 점검 대기 또는 지연 중일 때 HTTP 503을 반환합니다.
- **Contestly 연동 수집**에서 별도 GitHub Actions 워크플로의 시작과 종료 상태, 파싱 건수, 실패 원인, 원본 실행 로그를 확인할 수 있습니다. 워크플로는 매시 12분(UTC)에 Contestly의 기존 Python 파서에 테스트 HTML을 전달합니다. GitHub OIDC로 검증한 실행 ID와 시도 번호를 사용하며 공개 데모나 운영 수집 DB에 테스트 데이터를 쓰지 않습니다. [Contestly 연동 워크플로](https://github.com/doddak-147/contest-project/actions/workflows/batchwatch-staging.yml)
- **Contestly 운영 수집**에는 실제 공모전 데이터를 갱신하는 워크플로의 시작·종료 시각, 출처별 이번 수집 건수와 보관 건수, 캐시 사용 여부, 원본 로그가 표시됩니다. 워크플로는 GitHub OIDC로 자신을 인증하고 정해진 지표만 전송합니다. 수동 실행에서 `publish`를 해제하면 실수집을 검증하며 운영 정상 상태와 예약 집계는 유지됩니다. [Contestly 운영 워크플로](https://github.com/doddak-147/contest-project/actions/workflows/update-contests.yml)
- **출처 수집량 급감**은 페이지 제한이 같은 최근 운영 정상 실행을 출처별로 최대 7회 비교합니다. 표본이 3회 이상이고 중앙값이 10건 이상이면 이번 수집 건수가 그 중앙값의 절반 미만일 때 장애를 기록합니다. 캐시로 대체한 출처는 별도 실패로 표시합니다. 각 실행의 **출처별 지표**에서 기준과 실측값을 확인할 수 있습니다.
- **공개 전 검증**은 Contestly 저장소의 JSON 후보를 검사해 급감 또는 수집 실패 출처의 공개를 보류합니다. 보류한 출처에는 직전 정상 캐시를 사용하며 정상 출처만 갱신합니다. 공개 전 검증을 완료하지 못하면 해당 실행의 푸시도 보류합니다. 운영 장애는 출처별로 열리고 회복한 출처부터 닫힙니다.
- **장애·복구 알림**에서 최초 감지와 복구 완료를 각각 한 건씩 보여줍니다. 연속 실패는 열린 장애에 시도로 추가되고, 정상 결과가 확인되면 같은 장애가 해결됩니다. 시간 이력을 열면 예정·시작·감지·복구 시각과 시도별 결과를 볼 수 있습니다.

## SQLite 백업 복원과 운영 리포트

[백업 복원 워크플로](https://github.com/doddak-147/batchwatch/actions/workflows/backup-restore.yml)에서 정상 또는 필수 테이블 누락 시나리오를 실행할 수 있습니다. 워크플로가 임시 SQLite 원본을 만들고, 백업 파일에서 다시 별도 DB로 복원합니다. 무결성 검사, 필수 테이블, 행 수, 체크섬을 모두 검증합니다. 실패 시나리오는 **SQLite 파일은 정상이고 행 수도 같지만 필수 테이블이 빠진 백업**을 재현합니다. 공개 사이트에는 검증 결과와 해당 실행 ID만 기록합니다.

[최근 7일 운영 리포트](https://batchwatch-doyoon.dle7908.chatgpt.site/#report)는 작업별 정시 완료 건수와 판정한 예약 건수, 지연·실패·누락, 최근 예약 성공, 복구 시간 중앙값을 표시합니다. 마감이 남은 미완료 건은 판정 대기로 표시합니다. 수동 호출, 배포 후 점검과 방문자 시연은 예약 통계에서 제외합니다. 기간 내 복구가 검증된 예약 장애의 소요 시간만 중앙값에 포함합니다.

**집계 근거**를 열면 예정 시각을 기준으로 한 슬롯별 판정과 시도를 볼 수 있습니다. **해결된 장애**에서는 해결 시각을 기준으로 복구 시간 집계에 포함된 기록을 확인할 수 있습니다.

예정 슬롯은 UTC 기준으로 Contestly 운영이 매일 00시, Contestly 테스트가 매시 12분, SQLite 복원이 매일 00시 23분입니다. 정시 완료 기준은 각각 60분, 20분, 30분입니다. 예약 실행이 늦게 전달되면 서버가 확인한 일정과 실행 기록을 함께 봅니다.

## 동작 방식

```mermaid
flowchart LR
    Browser["방문자별 브라우저 세션"] --> Demo["장애 시연과 재실행 API"]
    Actions["GitHub Actions 예약 실행"] --> Tick["OIDC 검증 후 예약 점검"]
    Demo --> Monitor["실행 및 복구 상태 관리"]
    Tick --> Monitor
    Monitor --> Collector["Contestly 테스트 파서"]
    Collector --> Validate{"건수 및 중복 통과"}
    Validate -->|실패| Incident["장애 기록 및 직전 정상 데이터 유지"]
    Validate -->|통과| Snapshot["새 정상 스냅샷 저장"]
```

- **방문자별 상태**는 서버가 발급한 만료 쿠키로 구분합니다. 다른 세션의 실행 로그나 장애에는 접근할 수 없습니다. 시연 세션은 2시간 뒤 만료되며 서버가 만료된 기록을 정리합니다.
- **공용 예약 감시**는 매시 5·20·35·50분(UTC)에 GitHub Actions가 실행합니다. Worker는 서명된 GitHub 토큰의 대상, 저장소, 브랜치, 워크플로 및 실행 이벤트를 확인합니다. 독립 보조 예약은 매시 7분에 소유자로 인증된 Sites 도구를 호출합니다. 두 경로는 같은 슬롯의 시작 기록을 공유합니다. 대시보드에서는 GitHub 정기 예약·보조 예약·수동·CI 후 점검을 각각 확인할 수 있습니다.
- **5분 타이머**는 매 5분마다 보호된 점검 경로를 호출합니다. 같은 예정 슬롯에는 5분 타이머, GitHub 예약, Sites 보조 예약 중 한 경로만 시작 기록을 남깁니다. 화면은 감시 신호 상태와 실제 7일 배치 정시 완료율을 함께 표시합니다.
- **Ubuntu 연동**은 서버 타이머와 운영 DB 수집을 각각 다른 서비스 자격 증명으로 받습니다. 공개 DB 현황에는 Contestly 공개 API의 최신 출처별 건수를 표시합니다. 서버에서 인증해 전송한 실행만 운영 DB 예약 리포트와 장애 이력에 반영합니다. [Ubuntu 설치와 단계별 연동](https://github.com/doddak-147/contest-project/blob/main/docs/operations.md#batchwatch-ubuntu-연동)
- **웹훅 알림**은 운영 수집의 출처 장애가 열릴 때와 해결될 때 각각 대기열에 저장합니다. Ubuntu 서비스는 전송 성공 후 처리 확인을 보냅니다. 실패한 알림을 재시도할 때 동일한 `Idempotency-Key`를 사용하므로 수신 서버에서도 중복을 제거할 수 있습니다.
- **누락 기록**은 15분 단위의 예정 슬롯별로 남깁니다. 시작 기록 없이 10분 유예가 끝난 슬롯에 장애를 기록합니다. 보조 예약은 예정 시각에서 7분이 지난 뒤 아직 시작하지 않은 최근 75분의 슬롯을 실행합니다. 마감 후 성공하면 기존 누락 장애를 해결하고 7일 리포트에는 지연으로 기록합니다. 이 보조 경로가 실행하는 작업은 BatchWatch 자체의 예약 수집입니다.
- **자동 재시도**는 HTTP 503과 일시적인 연결 오류에만 최대 두 번 적용합니다. 운영 지연은 30초와 2분, 시연 지연은 3초와 8초입니다. 해당 시각 이후 처음 도착한 점검이 재시도를 시작합니다. 시연에서는 현재 브라우저가 자신의 시연 작업을 점검합니다. 예약 수집에서 자동 재시도로 성공한 경우 최초 슬롯의 완료 시각으로 판정합니다.
- **복구 일관성**을 위해 실행 결과, 스냅샷, 장애 상태를 한 DB 트랜잭션에 반영합니다. 슬롯마다 예약 실행을 하나만 허용하고, 같은 장애의 동시 재실행이 중복 예약되지 않도록 제약을 적용했습니다.

## 감지 기준

| 유형 | 판정 |
| --- | --- |
| 수집 건수 | 고유 출처 ID 3개 미만이면 품질 실패 |
| 중복 | 같은 출처 ID가 1건 이상 반복되면 품질 실패 |
| 원본 오류 | 테스트 응답 HTTP 503이면 실행 실패 |
| 시작 누락 | 일반 예약은 10분, 시연은 5초 유예 후 시작 기록이 없으면 장애 |
| 실행 시간 초과 | 시작 기록 이후 60초 안에 완료 기록이 없으면 장애 |
| 해결 | 해당 장애에 연결된 재실행이 건수·중복 검증을 통과하면 해결 |

## 실행과 검증

Node.js 24 이상에서 실행합니다.

```bash
npm ci
npm run dev
```

브라우저에서 [127.0.0.1:4280](http://127.0.0.1:4280/)을 엽니다. 로컬 데이터는 기본적으로 `.batchwatch/monitor.sqlite`에 저장합니다. `BATCHWATCH_PORT`와 `BATCHWATCH_DB`로 변경할 수 있습니다. 로컬에서는 Node.js 서버의 타이머가 공용 예약을 점검합니다.

```bash
npm test
npm run build
npx playwright install --only-shell chromium
npm run test:e2e
```

자동 테스트는 정상 데이터 보존, 실패·복구, 동시 실행, 예약 누락 수집, 방문자 격리, 저장소 재시작, 예약 인증, 재시도 횟수 제한과 예약 집계를 검증합니다. Chromium으로 실행하는 브라우저 테스트는 실제 시연 화면에서 데이터 품질 장애의 수동 복구, 브라우저 간 격리, HTTP 503의 자동 복구를 검증합니다. GitHub Actions에서 두 테스트와 배포 빌드를 실행합니다.

Sites에 배포할 때 프로젝트 소유자의 계정 이메일을 서버 암호화 환경 변수 `BATCHWATCH_SCHEDULER_OWNER_EMAIL`에 지정합니다. 배포를 갱신한 뒤 그 소유자에게 연결된 예약 작업이 `batchwatch_scheduled_check`의 `run` 모드를 호출합니다. Sites가 인증한 계정 이메일을 확인하며 `status`는 점검 기록을 변경하지 않습니다.

공개 환경의 5분 점검은 Contestly Ubuntu 서버의 `batchwatch-monitor.timer`가 실행합니다. Windows에서 별도로 점검이 필요할 때는 `scripts/run-timer.ps1`을 실행합니다. `-Repeat`를 주면 PC가 켜져 있고 사용자가 로그인한 동안 반복합니다. 스크립트는 DPAPI로 암호화한 토큰을 `%LOCALAPPDATA%\BatchWatch\timer-token`에서 읽고 Sites는 `BATCHWATCH_TIMER_TOKEN_SHA256`으로 검증합니다.

| 구성 | 역할 |
| --- | --- |
| `public/` | 시연, 배치 상태, 장애 로그 대시보드 |
| `src/collector.mjs` | Contestly 테스트 목록 파싱과 검증 |
| `src/monitor.mjs` | 일정 슬롯·장애·복구 상태 관리 |
| `src/sessions.mjs` | 익명 시연 세션과 만료 기록 정리 |
| `src/worker.mjs` | 웹 화면, 조회 API 및 인증된 점검 진입점 |
| `src/staging.mjs`, `src/incident-feed.mjs` | Contestly 연동 실행·알림 및 장애 시간 이력 |
| `drizzle/` | SQLite와 Cloudflare D1에 공통 적용하는 마이그레이션 |
| `.github/workflows/` | CI 및 방문 여부와 무관한 예약 점검 |

GitHub Actions의 예약 실행 시간은 GitHub 실행 환경에 따라 지연될 수 있습니다. 대시보드에는 예약 시각과 최근 확인 시각을 함께 표시합니다. [GitHub 예약 워크플로 문서](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule)
