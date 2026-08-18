# `gitvault-live` CLI

> 상태: **구현됨** (2026-08-13)
> 구현: `shared/install/`, `daemon/src/cli.ts`, `plugin/src/sync/DaemonInstall.ts`(CLI 호출), `install.sh`
> 테스트: `plugin/test/install*.test.ts`, `plugin/test/cliArgs.test.ts`
> daemon 설치·설정을 CLI 한 곳으로 모으고, 플러그인과 `install.sh` 는 그 CLI 를 부르는 껍데기가 된다.

## 왜

daemon 설치 로직이 **세 곳에 중복**돼 있고, 그중 둘은 **같은 plist 를 두고 싸운다**.

| | 플러그인 토글 (`DaemonInstall.ts`) | `install.sh` |
|---|---|---|
| daemon.js | `~/Library/Application Support/gitvault-live/` | `/opt/gitvault-live/` (sudo) |
| plist(macOS) | `~/Library/LaunchAgents/com.gitvault-live.<name>.plist` | **같은 경로** |
| Linux | `systemd --user` | 시스템 유닛(sudo) |

실제로 생기는 사고:

- macOS 에서 한쪽으로 깔았다 다른 쪽으로 다시 깔면 **plist 가 덮어써지고 이전 daemon.js 는 고아**가 된다.
- Linux 에서는 사용자 유닛과 시스템 유닛이 **동시에 떠서 같은 vault 를 두 번 커밋**할 수 있다.

여기에 운영 불편이 더해진다 — 터미널에서 설정을 못 바꾸고(재설치가 유일한 갱신 경로), 어디에 무엇이
깔렸는지 보려면 `launchctl list` 와 `~/Library/LaunchAgents` 를 직접 뒤져야 한다.

## 명령

```
gitvault-live install [<vault>] [--system]   설치 + 설정 도출 + 기동
  [--remote <url>] [--device <id>] [--debounce <ms>]
                                              data.json 없는 서버 설치용 — 인자가 data.json 보다 우선
gitvault-live config  [<vault>] [--yes]      대화형으로 현재 설정을 확인·수정 후 재시작(재설치 없음)
gitvault-live status  [<vault>] [--json]     인자 없으면 설치된 인스턴스 전부
                                              --json 은 기계가 읽는 JSON(listInstances() 그대로) — 플러그인 UI 용
gitvault-live uninstall [<vault>] [--purge]  서비스·잔여물 정리(--purge 는 심어진 CLI 까지)
gitvault-live logs [<vault>] [-f]
```

- `<vault>` 생략 시 cwd(단, `status` 는 생략 시 전체 목록이라 cwd 로 좁히지 않는다). 인스턴스 이름은
  기존 규칙 유지 — vault 디렉터리 이름의 slug.
- `status --json`: 사람이 읽는 표(`formatStatusTable`)는 정렬용 `padEnd` 라 기계가 되짚어 파싱하면
  vault 경로에 공백이 섞였을 때 깨진다. `--json` 은 그 대신 `listInstances()` 결과를 그대로
  `JSON.stringify` 해 내보낸다 — 기본(사람이 읽는 표)은 그대로 유지.
- `--system` 은 서버용(sudo, 전 사용자). 기본은 사용자 설치(sudo 없음).
- `--remote`/`--device`/`--debounce` 는 **`install` 전용** — `config` 는 받지 않는다. `config` 는 대화형
  질문(아래)으로 값을 받거나, `--yes` 로 예전처럼 data.json 을 다시 읽는다.
- 종료코드: 성공 0, 사용법 오류 2, 실행 실패 1. 출력은 사람이 읽는 텍스트 — 플러그인이 그대로 보여준다.
  - **사용법 오류(2)**: 알 수 없는 명령·옵션(오타 `--sytem` 포함), 값이 빠진 옵션. 인자를 아예 안 주면
    사용법만 보여주고 0. `config` 가 표준입력을 못 읽는데 `--yes` 도 없으면(아래) 역시 2.
  - **실행 실패(1)**: `launchctl load`·`systemctl enable/restart` 실패, `config`/`uninstall` 대상 미설치.
    실패한 명령줄과 그 출력을 그대로 찍는다 — daemon 이 안 도는데 성공으로 끝나는 일이 없어야 한다.

## `config` — 대화형 설정

`config` 는 서버에서 daemon 만 따로 돌릴 때(플러그인·`data.json` 없음) "AI 문구를 쓸지, 어떤 도구로,
디바운스는 몇 ms 로" 같은 걸 물어볼 데가 없다는 문제(플러그인이 없으면 설정할 화면 자체가 없다)를
푼다. 기본은 **대화형**이다.

```
$ gitvault-live config ~/.claude/skills

현재 설정을 읽었습니다 (daemon env 기준)

AI 커밋 문구를 쓸까요? (y/n) [현재: 예]:
사용할 AI 도구 [현재: claude] (감지됨: claude, gemini, ollama):
커밋 묶는 간격(ms) [현재: 3000]: 5000
원격 저장소 URL [현재: https://github.com/o/r.git]:

바뀐 항목:
  DEBOUNCE_MS 3000 → 5000

적용할까요? (y/n): y
✓ 설정 반영 후 재시작 완료
```

- **"현재값"의 기준은 daemon 이 실제로 쓰는 env**(설치된 plist/EnvironmentFile)다 — 거기 없는 항목만
  vault 의 `data.json` 으로 보충한다(플러그인이 있는 데스크톱에서는 대개 둘이 같다).
- 질문 순서: AI on/off → (켜졌으면) 백엔드 선택(이 기기 PATH 에서 감지된 목록을 함께 보여줌) →
  (그 백엔드가 모델명이 필요하거나 직접 입력이면) 모델명/명령 → 디바운스 → 원격 URL →
  (기존 값이 없을 때만) 기기 식별자.
- **Enter 는 모든 값 질문에서 현재값을 그대로 유지**한다. **토큰은 절대 묻지 않고 daemon env 로도
  절대 안 나간다** — `data.json` 의 평문 토큰이 새는 경로를 하나도 늘리지 않는다는 이 프로젝트의
  제1원칙(위 "설정 도출" 참고)은 대화형이라고 예외가 아니다.
- 바뀐 항목만 요약해 보여주고 확인을 받는다. **아무것도 안 바뀌었으면 그 사실만 알리고 서비스를
  재시작하지 않는다.** 확인에서 거절하면 아무것도 바꾸지 않는다.
- **`--yes`**: 질문 없이 예전 동작 그대로 — `data.json` 을 다시 읽어 그대로 적용하고 재시작한다.
  플러그인의 버튼·커맨드 팔레트·설치 스크립트는 전부 이 플래그를 붙여 부른다(자동화 경로에 사람이
  답할 수 없다).
- **표준입력을 읽을 수 없으면**(닫힘, 또는 TTY 도 파이프도 아님 — 예: cron, `stdio: 'ignore'` 로 띄운
  자식) 첫 질문을 던지기 전에 `--yes` 안내를 찍고 종료코드 2 로 즉시 끝난다. **절대 블로킹하지
  않는다** — 아무도 답할 수 없는 상황에서 영원히 멈추는 것이 이 기능이 가장 피해야 하는 실패 방식이다.
  대화 도중 표준입력이 끊겨도(EOF) 무한히 재질문하지 않고 같은 방식으로 안전하게 종료한다.
- 구현: `daemon/src/prompt.ts`(질문 정의·기본값·검증·변경 요약 — 순수 함수, I/O 없음),
  `daemon/src/cli.ts`(readline 연결). 플러그인 설정 화면의 터미널(`plugin/src/ui/DaemonTerminal.ts`)은
  실행 중인 자식의 stdin 에 입력창의 답을 그대로 흘려보내 이 대화형 질문에 응답할 수 있다.

`status` 출력 예:

```
인스턴스   vault                      모드    상태     AI
skills     ~/.claude/skills           user    실행 중  꺼짐
sue        ~/Personal/sue             user    실행 중  claude
wiki       ~/Personal/obsidian/wiki   user    멈춤     꺼짐
```

## 경로 (통일)

설치 주체별로 **하나씩만** 둔다. 플러그인으로 깔든 `install.sh` 로 깔든 같은 자리를 쓴다.

| 모드 | daemon.js | 서비스 정의 |
|------|-----------|-------------|
| user (기본) | macOS `~/Library/Application Support/gitvault-live/`<br>Linux `~/.local/share/gitvault-live/` | macOS `~/Library/LaunchAgents/com.gitvault-live.<name>.plist`<br>Linux `systemd --user` |
| system (`--system`) | `/opt/gitvault-live/` | Linux 시스템 유닛 (`gitvault-live@<name>`) |

OS 관행은 유지한다(macOS 의 Application Support 를 `~/.local/share` 로 옮기지 않는다). 통일의 대상은
"같은 모드인데 설치 도구마다 다른 경로"였다.

**한 vault 에 두 모드를 동시에 두지 않는다.** `install` 은 반대 모드가 이미 있으면 먼저 그것을 제거하고
진행하며, 무엇을 정리했는지 출력한다. `status` 는 두 모드가 함께 잡히면 경고를 낸다.

## 설정 도출

`install`·`config` 는 vault 의 `.obsidian/plugins/gitvault-live/data.json` 을 **읽어** env 를 만든다.

| daemon env | 출처 |
|------------|------|
| `VAULT_PATH` | 인자 |
| `DEVICE_ID` | data.json `deviceId` |
| `REMOTE` | data.json `repoUrl` — **토큰 없는 URL** |
| `AI_COMMIT` / `AI_BACKEND` / `AI_MODEL` / `AI_COMMAND` | data.json `aiCommitEnabled` 외 |
| `PATH` | node 실행부 디렉터리 + 표준 도구 경로 (`shared/gitEnv.ts` 목록 재사용) |
| `ELECTRON_RUN_AS_NODE` | node 를 못 찾아 Obsidian(Electron) 바이너리로 폴백했을 때만 |

launchd·systemd 는 `/usr/bin:/bin` 수준의 최소 PATH 로 서비스를 띄운다 — 그대로 두면 daemon 이
`git-lfs`(CLAUDE.md 의 Electron 최소 PATH 함정)와 `~/.local/bin` 의 AI CLI 를 못 찾아 조용히 실패한다.
`ELECTRON_RUN_AS_NODE` 가 빠지면 launchd 가 `KeepAlive` 로 Obsidian 앱 자체를 무한 재기동한다.

`--system` 유닛은 `User=`·`Environment=HOME=`·`NoNewPrivileges=true` 를 심는다. root 로 돌면 일반
사용자 소유 vault 에서 git 이 "dubious ownership" 으로 매 사이클 중단하고 `.git` 이 root 소유로 오염된다.
`systemd --user` 유닛은 이미 그 사용자로 돌므로 `User=` 를 넣지 않는다.

Linux 는 설정을 다시 심은 뒤 **`systemctl restart`** 로 기동한다 — `enable --now` 는 이미 도는 유닛을
재시작하지 않아 `config` 로 바꾼 설정이 반영되지 않았다.

**토큰은 어떤 경우에도 daemon 에 심지 않는다** — 인증은 기기의 git credential helper·SSH 키를 재사용한다.
`data.json` 은 읽기만 하고 **쓰지 않는다**: Obsidian 이 켜져 있으면 메모리 상태로 덮어써 사라진다.
플러그인 설정은 플러그인에서만 바꾼다.

data.json 이 없으면(플러그인 미설치 vault) 인자로 받은 값만 쓴다 — 서버 설치가 이 경우다.

## 플러그인 변경

- 설정 화면의 **daemon 온/오프 토글 제거** → 상태 표시 + 버튼(설치 / 설정 동기화 / 제거).
- 커맨드 팔레트에 4개: `daemon 설치`, `daemon 설정 동기화`, `daemon 상태`, `daemon 제거`.
- 버튼·커맨드 모두 **번들된 `cli.js` 를 실행**하고 출력을 모달로 보여준다.
- 플러그인 설정(AI 등)을 바꾼 뒤 `설정 동기화` 를 부르면 daemon 에 반영된다.
- `config` 가 기본으로 대화형이 된 뒤에도 이 버튼·커맨드는 **`--yes` 를 붙여** 예전처럼 질문 없이
  바로 적용한다(자동화 경로에는 답할 사람이 없다). 설정 화면의 터미널(`DaemonTerminal.ts`)에 직접
  `config` 를 입력할 때만 대화형이 되고, 이때는 실행 중인 자식의 stdin 에 입력창의 답을 그대로
  흘려보내 질문에 응답할 수 있다.

## 구조

| 파일 | 역할 |
|------|------|
| `shared/install/` | 경로 규칙, plist·systemd 유닛 생성, 인스턴스 조회, env 도출 — 순수 로직 |
| `daemon/src/cli.ts` | 순수 모듈 — `parseArgs`/`run`(인자 파싱 → shared 호출 → 출력, `config` 대화형 readline 연결 포함). 테스트가 이 파일을 직접 import 한다 |
| `daemon/src/prompt.ts` | `config` 대화형 질문 정의·기본값 처리·검증·변경 요약 — 순수 함수만(I/O 없음), `cli.ts` 가 readline 결과를 여기에 넣어 위임한다 |
| `daemon/src/cli-bin.ts` | 실행 진입점. `run` 을 호출하고 `process.exit` 만 한다 — 이 가드를 `cli.ts` 에 두면 esbuild 가 테스트 번들과 합칠 때 이 파일이 "메인 모듈"이 되어 테스트 도중 프로세스가 종료돼버린다 |
| `plugin/cli.js` | `cli-bin.ts` 를 esbuild 로 번들(`daemon.js` 와 같은 방식) |
| `plugin/src/sync/DaemonInstall.ts` | 얇아진다 — `cli.js` 실행 + 결과 전달만 |
| `install.sh` | plist·유닛 생성 코드를 걷어내고 `gitvault-live install --system` 호출 |

`install.sh` 는 모드와 무관하게 항상 `~/.local/bin/gitvault-live` 에 CLI 를 심는다(`--system` 도
같은 자리 — CLI 래퍼는 사용자 PATH 도구고, `/opt`·`/etc`·`/Library/LaunchDaemons` 는 daemon.js·서비스
정의가 놓이는 자리다. sudo 로 시스템 경로에 쓰는 건 CLI *프로세스*이지 CLI *바이너리 위치*가 아니다).
플러그인은 번들본을 쓰므로 **CLI 를 미리 설치하지 않아도 동작한다**.

부수 효과로 `DaemonInstall.ts`(315줄에 설치·제거·감지·plist·systemd·Windows 안내가 뭉쳐 있다)가 쪼개진다.

## 호환·마이그레이션

- 인스턴스 이름·plist 경로·label 규칙은 그대로다 → 이미 도는 인스턴스(`skills`·`sue`·`wiki`)는 그대로
  `status` 에 잡히고 `config` 로 갱신된다.
- `/opt` 에 깔린 기존 설치가 있으면 `install`(user 모드)이 이를 감지해 **정리 후 재설치**하고 무엇을
  옮겼는지 알린다. 반대 방향(`--system` 이 user 설치를 발견)도 같다.
## 제거·재설치 시 정리

`uninstall`(과 `install` 의 재설치 경로)은 **자기가 만든 것을 전부** 훑어 정리한다. 지금은 서비스 등록만
풀고 나머지가 남아 쌓인다.

| 대상 | 규칙 |
|------|------|
| 서비스 정의 (plist / systemd 유닛) | 중지 후 삭제 |
| env 파일 (Linux `~/.config/gitvault-live/<name>.env`) | 삭제 |
| 로그 (`/tmp/ogs-daemon-<name>.log`) | 삭제 |
| **`daemon.js`** | **다른 인스턴스가 아직 쓰면 남긴다** — 마지막 인스턴스를 지울 때만 삭제 |
| 설치 디렉터리 (`~/…/gitvault-live/`, `/opt/gitvault-live/`) | 비었을 때만 삭제 |
| 심어진 CLI (`~/.local/bin/gitvault-live`) | `--purge` 일 때만 삭제 |
| vault 안의 것(`.git/ogs-device-id`, `.git/ogs-plugin-alive`) | **건드리지 않는다** — vault 상태이지 설치물이 아니다 |

`daemon.js` 공유 규칙이 핵심이다. 이 파일은 **모든 인스턴스가 함께 쓰므로**(이 기기에서 `skills`·`sue`·
`wiki` 셋이 같은 파일을 실행 중) 인스턴스 하나를 지우면서 파일까지 지우면 나머지가 죽는다.
그래서 제거 전에 **남은 인스턴스를 먼저 센다.**

`uninstall` 은 지운 것을 항목별로 출력하고, 남긴 것은 이유와 함께 알린다
(예: `daemon.js 유지 — sue·wiki 가 사용 중`).

- 고아 `daemon.js`(어떤 서비스 정의도 가리키지 않는 파일)는 `uninstall`·`install` 이 발견하면 정리한다.

## 테스트

- **순수 함수**: 인스턴스 이름, 경로 규칙(모드×OS), data.json → env 도출(**토큰이 새지 않는지 포함**),
  plist·systemd 유닛 문자열, `status` 표 조립 → `plugin/test/` 단위 테스트
- **왕복**: 임시 HOME 에서 install → status → config → uninstall. `launchctl`·`systemctl` 실행은
  주입 가능한 실행기로 분리해 호출 인자만 검증한다(개발 기기에 서비스를 심지 않는다)
- **모드 충돌**: user 설치가 있는 상태에서 `--system` 설치 → 이전 것이 정리되는지
- **공유 파일 보호**: 인스턴스 2개 중 1개만 `uninstall` → `daemon.js` 가 남고 나머지 인스턴스가 계속 도는지.
  마지막 1개를 지우면 파일·빈 디렉터리까지 사라지는지
- **대화형 `config`**: 질문 로직(Enter=현재값 유지, y/n 한/영 표기, 알 수 없는 백엔드 재질문, 변경 요약)은
  `plugin/test/configPrompt.test.ts` 가 순수 함수 레벨로, 전체 흐름(env 기준 현재값 산출 → 질문 →
  적용/거절 → 재시작 여부)은 `plugin/test/cliConfigInteractive.test.ts` 가 `readLine`/`canReadStdin`
  주입으로 `run()` 레벨로 검증한다(실제 fd 0/서비스는 건드리지 않는다). `--yes` 는 이 두 함수가
  아예 호출되지 않는지까지 확인해 "예전 동작 그대로"를 보장한다. 표준입력을 못 읽는 상황·대화 도중
  EOF 두 경우 모두 블로킹 없이 즉시 종료(2)하는지도 여기서 검증한다.
- **플러그인 터미널의 stdin 왕복**: `plugin/test/runCliStdin.test.ts` — 가짜 대화형 CLI(질문 출력 →
  한 줄 읽기 → 반사)를 `runCli` 로 띄우고 `onChild` 로 받은 자식의 stdin 에 실제로 써서 응답이
  돌아오는지 확인한다. 플러그인 설정 화면의 터미널이 대화형 명령을 몰 수 있다는 근거.
- 실제 기동 검증은 수동 — 이 기기의 3개 인스턴스로 확인

## 하지 않는 것

- `data.json` 쓰기 — Obsidian 과 경쟁한다
- 토큰을 daemon 에 전달 — 평문 유출 경로를 만든다
- Windows 서비스 설치 — 현행대로 `install.ps1`·안내 유지(별도 복잡도, 검증 수단도 없다)
- `agent-context` 같은 머신리더블 스키마 — 필요해지면 그때

## 알려진 갭

- **`uninstall.sh` 는 이 CLI 로 옮겨지지 않았다.** 여전히 예전 방식대로 손으로 plist·systemd 유닛·
  env 파일 경로를 직접 계산해 지운다 — 위 "제거·재설치 시 정리" 표의 정리 규칙(고아 `daemon.js` 청소,
  `--purge`, 통일된 경로 재사용)을 공유하지 않는다. 위험하지는 않다(인스턴스별 plist·env 파일만 지우고,
  공유 `/opt/gitvault-live/daemon.js` 삭제는 명령을 **출력만** 할 뿐 직접 지우지 않는다) — 다만 CLI 의
  `uninstall` 명령과 동작이 다르므로 후속 작업으로 CLI 위임으로 옮겨야 한다.
