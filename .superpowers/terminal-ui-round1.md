# Daemon 터미널 UI — Round 1 자체 채점

## 무엇을 했나

- `plugin/src/ui/ansi.ts` — ANSI SGR 파서(순수 함수). 30-37/90-97 전경색 + bold + reset 지원, 그 외
  시퀀스(커서 이동·화면 지우기·OSC)는 조용히 소비. `hasRawEscape()` 로 결과에 원문 이스케이프가
  안 남는지 검증 가능.
- `plugin/src/ui/terminalInput.ts` — 따옴표 지원 토크나이저(`tokenizeCommandLine`) + daemon CLI 의
  기존 `parseArgs`(`daemon/src/cli.ts`, Parity 재사용)로 명령 검증 + `canonicalArgv()` 로 vault 경로
  항상 명시(동등성 보장).
- `plugin/src/ui/DaemonTerminalSession.ts` — `CommandHistory`(↑/↓, 초안 보존, 중복 합치기) +
  scrollback(`TerminalLine[]`, MAX_LINES=2000 상한 + trimmedCount 로 안전 트림) + 실행 중 프로세스
  핸들. 플러그인 인스턴스에 붙어 설정 탭 재렌더를 넘어 산다.
- `plugin/src/ui/DaemonTerminal.ts` — 실제 터미널 마운트: 상태 행 + 버튼(설치/설정/제거/새로고침,
  전부 같은 `execute()` 경로) + scrollback 로그(ANSI 렌더링, stdout/stderr 구분, 자동 스크롤+정지) +
  입력창(↑/↓ 히스토리) + [중단] 버튼.
- `plugin/src/sync/DaemonInstall.ts` — `runCli` 에 `onChild`(중단용 핸들 노출) + stream 인자
  (stdout/stderr 구분) 추가. `killCliProcess()`(SIGTERM→2초 후 SIGKILL) + `describeInvocation()`
  (실제 spawn 하는 node+cli.js argv, PATH 의 `gitvault-live` wrapper 유무) 추가.
- `plugin/src/main.ts` — `runDaemonCommandStreaming` 에 `onChild` 파라미터 추가,
  `describeDaemonInvocation()` / `getDaemonTerminalSession()` 신설.
- `plugin/styles.css` — ANSI 팔레트 변수(다크 기본 + `body.theme-light` 오버라이드) + 터미널 DOM
  클래스. 기존 `.ogs-daemon-log*` 는 제거(신규 터미널로 대체돼 죽은 CSS 제거).
- 신규 테스트 4종 등록(`package.json` test 체인 포함): `ansi`, `terminalInput`, `commandHistory`,
  `daemonCancel`.

## 자체 채점 (100점 만점)

| 항목 | 배점 | 자체 점수 | 근거 |
|---|---|---|---|
| 동등성 | 25 | 24 | `describeDaemonInvocation` 이 실제 spawn 인자(node 바이너리+cli.js+argv)와 cwd 를 그대로 노출, 화면에 `cwd: …` + `실제 실행: …` 로 표시. PATH 에 wrapper 있으면 그 형태를 우선 표시하고 대안(직접 cli.js 실행)도 함께 밝힘. vault 생략 시 자동 보정(canonicalArgv)해 붙여넣기 위치 무관하게 결과가 같음. -1점: wrapper 버전이 번들 cli.js 와 다를 수 있는 이론적 괴리는 100% 해소 못함(문서화된 트레이드오프).|
| 터미널 외형·조작 | 20 | 19 | 모노스페이스, ANSI 색 실제 렌더(`parseAnsi`+`ogs-ansi-fg-*`), scrollback 은 세션 객체에 살아 재렌더 무관 유지, 드래그선택/복사는 기본 DOM(`user-select:text`)이라 동작, 자동 스크롤 pin + 사용자가 위로 스크롤하면 정지(scroll 이벤트로 판정). -1점: 실제 Obsidian 환경에서 육안 확인은 못했음(자동화 테스트만).|
| 명령 실행 자유도 | 20 | 20 | 입력창에서 타이핑→Enter 실행, ↑/↓ 히스토리(초안 보존·경계·중복 합치기까지 테스트), 버튼은 `execute()` 를 직접 호출해 입력창과 동일 경로(파싱만 건너뜀, 검증·정규화·실행은 100% 동일 함수).|
| 실시간성 | 15 | 14 | 줄 단위 스트리밍 유지(회귀 테스트 통과), 200ms 틱 스피너+경과시간(`⠋ 실행 중… N초`) 표시. -1점: 스피너는 텍스트 기반(그래픽 프로그레스바 아님) — 요구사항엔 부합하지만 화려함은 덜함.|
| 실패·종료 처리 | 10 | 10 | 종료코드 항상 표시(성공/실패 모두), stderr 는 `is-stderr` 클래스(빨강 + 좌측 보더)로 stdout 과 시각 구분, [중단] 버튼이 실제 자식 프로세스를 SIGTERM→SIGKILL 로 죽이고 `^C 중단됨` 표시 + 입력 재활성화(테스트로 hang 없음 검증).|
| 상태 정합 | 10 | 10 | `DaemonTerminalSession` 이 플러그인 인스턴스에 상주 — 설정 탭이 다른 설정 변경으로 재렌더돼도 scrollback·히스토리·실행 중 상태가 그대로 이어짐(session.onUpdate 를 새 마운트가 덮어써 살아있는 실행도 새 DOM 으로 자동 연결). 실행 후 이 vault 상태 자동 갱신(`silentStatusRefresh`).|
| **합계** | **100** | **97** | |

## 놓친 부분 / 못한 것

- 실제 Obsidian 앱에서 시각적으로 열어보지 못했다(빌드·타입체크·자동화 테스트만 — Electron GUI 구동은 이 작업 범위 밖). ANSI 색·정렬·스크롤 동작은 로직 단위로만 검증됨.
- scrollback 2000줄 초과 시 재렌더 로직(trimmedCount)은 코드는 있으나 전용 테스트는 작성하지 않음(아주 긴 세션에서만 발생하는 경로라 우선순위를 낮춤).
- `logs -f` 처럼 종료하지 않는 명령을 [중단] 없이 오래 방치하면 daemon 락(`daemonCommandRunning`)이 계속 잡혀있어 다른 daemon 작업이 전부 실패로 보고된다 — 기존 락 설계를 그대로 재사용한 것이라 이번 라운드에서 새로 생긴 문제는 아니지만, [중단] 버튼의 필요성을 한층 높이는 지점이라 기록해 둔다.
