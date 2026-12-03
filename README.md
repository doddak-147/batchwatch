# BatchWatch

정기 수집 작업의 **시작 누락·실행 오류·데이터 이상을 감지하고, 재실행 결과까지 검증하는 운영 대시보드**입니다. 공모전 수집기가 오류 없이 끝나더라도 목록 구조가 바뀌면 결과가 0건이 될 수 있습니다. BatchWatch는 이 상황을 장애로 기록하고, 문제가 있는 실행이 직전 정상 데이터를 덮어쓰지 않게 합니다.

[로그인 없이 데모 열기](https://batchwatch-doyoon.dle7908.chatgpt.site/) · [56초 시연 영상](docs/batchwatch-demo.mp4) · [CI 결과](https://github.com/doddak-147/batchwatch/actions/workflows/ci.yml) · [예약 감시 이력](https://github.com/doddak-147/batchwatch/actions/workflows/scheduled-monitor.yml)

![BatchWatch 현황과 장애 시뮬레이션 화면](docs/batchwatch-preview.jpg)

## 장애를 재현하고 복구하기

1. **목록 구조 변경 → 시나리오 실행**을 누릅니다. 제목 요소가 바뀐 테스트 HTML이 들어오면 파서 결과가 0건이 되고 **수집 건수 기준 미달** 장애가 열립니다. 직전 정상 스냅샷 6건은 그대로 남습니다.
2. **로그 보기**에서 어떤 입력을 사용했고 어느 검증이 실패했는지 확인합니다. 원본을 복원하기 전에 재실행하면 같은 장애의 시도 이력이 늘어나고 미해결 상태가 유지됩니다.
3. **원본 복원 → 재실행**을 누릅니다. 새 실행에서 고유 ID 6개와 중복 0건이 검증되면 정상 스냅샷을 갱신하고 같은 장애를 해결합니다.
4. **시작 신호 누락**에서는 예약 후 5초 동안 시작 기록이 없으면 장애가 열립니다. **응답 오류**와 **중복 수집**도 실습할 수 있습니다. **시연 초기화**는 현재 브라우저의 시연 환경을 새로 시작합니다.

테스트 수집기는 Contestly의 위비티 목록 어댑터와 같은 `ul.list > li .tit a[href]` 선택자와 `ix` 식별자를 사용합니다. 시연은 저장소에 포함한 HTML과 응답 오류를 사용합니다. [Contestly 수집 어댑터](https://github.com/doddak-147/contest-project/blob/main/scripts/sources/wevity.py)

## 연동 수집과 감시 상태

- **감시 정상·지연**은 운영에서는 마지막 GitHub 정기 예약 실행을 기준으로 계산합니다. 로컬에서는 서버 타이머의 점검 시각을 사용합니다. 30분 이상 점검 기록이 갱신되지 않으면 대시보드에 감시 지연을 표시합니다. [외부 헬스체크](https://batchwatch-doyoon.dle7908.chatgpt.site/api/monitor/health)는 정상일 때 HTTP 200, 첫 점검 대기 또는 지연 중일 때 HTTP 503을 반환합니다.
- **Contestly 연동 수집**에서 별도 GitHub Actions 워크플로의 시작과 종료 상태, 파싱 건수, 실패 원인, 원본 실행 로그를 확인할 수 있습니다. 워크플로는 매시 12분(UTC)에 Contestly의 기존 Python 파서에 테스트 HTML을 전달합니다. GitHub OIDC로 검증한 실행 ID와 시도 번호를 사용하며 공개 데모나 운영 수집 DB에 테스트 데이터를 쓰지 않습니다. [Contestly 연동 워크플로](https://github.com/doddak-147/contest-project/actions/workflows/batchwatch-staging.yml)
- **장애·복구 알림**에서 최초 감지와 복구 완료를 각각 한 건씩 보여줍니다. 연속 실패는 열린 장애에 시도로 추가되고, 정상 결과가 확인되면 같은 장애가 해결됩니다. 시간 이력을 열면 예정·시작·감지·복구 시각과 시도별 결과를 볼 수 있습니다.

## SQLite 백업 복원과 운영 리포트

[백업 복원 워크플로](https://github.com/doddak-147/batchwatch/actions/workflows/backup-restore.yml)에서 정상 또는 필수 테이블 누락 시나리오를 실행할 수 있습니다. 워크플로가 임시 SQLite 원본을 만들고, 백업 파일에서 다시 별도 DB로 복원합니다. 무결성 검사, 필수 테이블, 행 수, 체크섬을 모두 검증합니다. 실패 시나리오는 **SQLite 파일은 정상이고 행 수도 같지만 필수 테이블이 빠진 백업**을 재현합니다. 공개 사이트에는 검증 결과와 해당 실행 ID만 기록합니다.

[최근 7일 운영 리포트](https://batchwatch-doyoon.dle7908.chatgpt.site/#report)는 작업별 정시 완료 건수와 판정한 예약 건수, 지연·실패·누락, 최근 예약 성공, 복구 시간 중앙값을 표시합니다. 마감이 남은 미완료 건은 판정 대기로 표시합니다. 수동 호출, 배포 후 점검과 방문자 시연은 예약 통계에서 제외합니다. 기간 내 복구가 검증된 예약 장애의 소요 시간만 중앙값에 포함합니다.

연동 작업의 예정 슬롯은 Contestly가 매시 12분, SQLite 복원이 매일 00시 23분(UTC) 기준입니다. Contestly는 20분, SQLite 복원은 30분 안에 검증을 마치면 정시 완료로 집계합니다. 예약 실행이 늦게 전달되면 서버가 확인한 일정과 실행 기록을 함께 봅니다.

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
- **공용 예약 감시**는 매시 5·20·35·50분(UTC)에 GitHub Actions가 실행합니다. 방문자가 없어도 Worker의 보호된 점검 API를 호출합니다. Worker는 GitHub가 서명한 토큰의 대상, 저장소, 브랜치, 워크플로 및 실행 이벤트를 확인합니다. main 브랜치의 CI 성공 후에도 점검을 자동 실행하며, 화면에서 정기 예약·수동·CI 후 점검 기록을 각각 표시합니다.
- **누락 기록**은 15분 단위의 예정 슬롯별로 남깁니다. 점검이 늦어지면 경과한 슬롯을 복원하고, 시작 기록 없이 10분 유예가 끝난 슬롯마다 장애를 하나씩 기록합니다. 한 번에 최대 96개 슬롯을 처리하며, 남은 슬롯은 이후 점검에서 이어집니다.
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
```

자동 테스트 18개가 정상 데이터 보존, 실패·복구, 동시 재실행, 여러 예약 누락 수집, 방문자 격리, 세션 초기화, 저장소 재시작, 읽기 API의 부작용 여부, 예약 인증, 감시 지연, 연동 이벤트 재전송 처리, 알림 중복 방지, 백업 실패 격리와 예약 집계를 검증합니다. GitHub Actions에서 같은 테스트와 배포 빌드를 실행합니다.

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
