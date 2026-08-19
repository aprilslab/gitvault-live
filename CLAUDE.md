# CLAUDE.md

> 이 파일은 프롬프트에 포함된다 — 한 줄 = 한 개념, 간결 유지. 상세 설계는 `README.md` / `docs/*` 참조(중복 금지).

## 무엇

Obsidian vault(=git repo 1:1)를 순수 git 으로 동기화. 대상=git 비개발자. SoT=호스팅 git repo `main`. 벤더 API 안 씀. 전체 그림은 [`README.md`](./README.md), 아키텍처 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), 충돌정책 [`docs/CONFLICT-POLICY.md`](./docs/CONFLICT-POLICY.md).

## 레이아웃 (npm workspaces: `plugin`, `daemon`)

- `plugin/` — Obsidian 데스크톱 플러그인. git 로직 `plugin/src/git/GitManager.ts`, UI `plugin/src/ui/`, `plugin/src/main.ts`.
- `daemon/` — 헤드리스 git 클라이언트(에이전트/서버용). 핵심 `daemon/src/committer.ts`.
- `shared/` — 양쪽이 함께 쓰는 순수 모듈(`ai/` AI 커밋 문구, `gitEnv.ts` git child 환경, `install/` daemon 설치·경로·설정 도출). 워크스페이스는 아니고 esbuild 가 번들한다.
- `templates/` — vault 에 심는 seed(`vault.gitattributes` union, `vault.gitignore`).
- `install.sh` (Linux/macOS), `install.ps1` (Windows), `README.md`, `docs/`.

## ⚠️ Parity 규약 (이 repo 제1원칙)

`plugin` 과 `daemon` 은 **같은 git 불변식을 각자 중복 구현**한다(공유 vault·.git 을 교대로 소유). 한쪽 로직을 바꾸면 **반드시 다른 쪽·README·templates 를 함께** 맞춰라. 과거 data.json 팀원 덮어쓰기 버그가 이 drift 에서 나왔다.

| 불변식 | `plugin/src/git/GitManager.ts` | `daemon/src/committer.ts` |
|--------|-------------------------------|---------------------------|
| seed(.gitattributes union) | `seedRepoFiles` | `seedRepoFiles` |
| `.gitignore` 필수 규칙 보장 | `ensureGitignoreRules` | `ensureGitignoreRules`(포팅본) |
| 무시 규칙 목록 | `shared/gitignoreRules.ts` | 〃 — **복제 아님, 공유** |
| 무시대상 untrack(인덱스) | `untrackIgnoredFiles` | 〃 (ensureRepo 내) |
| union merge(.md), non-md=theirs | mergeDown | mergeDown |
| push=일반 ff (force 금지) | `push … HEAD:refs/heads/main` | 〃 |
| device 식별 | deviceId | deviceId |
| AI 커밋 문구 | `shared/ai/` (예열 캐시) | `shared/ai/` (인라인) — **복제 아님, 공유** |

**로직·문구·seed 규칙 변경 시 체크:** committer.ts / GitManager.ts / README.md / templates/ / 양쪽 테스트.

## 빌드·테스트·타입체크

- `npm run build` — 워크스페이스 전체. `npm run build -w plugin` 은 `plugin/main.js` + 번들 `plugin/daemon.js`(= `../daemon/src/index.ts`)와 `plugin/cli.js`(= `../daemon/src/cli-bin.ts`) 생성. `-w daemon` 은 `daemon/dist/index.js` + `daemon/dist/cli.js`.
- 테스트: `npm test -w plugin` (esbuild 번들→node), `npm run smoke -w daemon` (임시 bare repo + 실제 git 시퀀스). 타입: `npm run typecheck -w plugin|daemon`.
- 새 순수함수는 `plugin/test/<name>.test.ts` 추가 + `package.json` `test:<name>` 등록 + `test` 체인에 연결. git 시퀀스 회귀는 `daemon/test/smoke.ts` 에 시나리오 추가.

## 불변식·함정

- **무시 규칙의 단일 진실은 `shared/gitignoreRules.ts` (`VAULT_IGNORE_RULES`)** — plugin·daemon·`templates/vault.gitignore` 셋이 같은 목록을 쓴다(과거엔 세 곳 하드코딩 → drift). 규칙을 늘리면 `plugin/test/gitignoreRules.test.ts` 의 templates 일치 검사가 누락을 잡는다. 목록에는 **재생성 가능한 것만** 넣는다(캐시·의존성·기기별 설정·비밀) — 노트 확장자는 절대 금지(테스트가 방어).
- **`.gitignore` 는 이미 추적 중인 파일에 소급 적용되지 않는다** — 규칙만 늘리면 원격에서 상속된 `__pycache__`·`node_modules` 가 계속 동기화된다. `untrackIgnoredFiles`(양쪽 ensureRepo)가 `git ls-files -i -c` 로 찾아 인덱스에서만 제거한다(디스크 파일 보존). 무시 규칙에 없는 파일은 목록에 안 잡히므로 노트가 지워질 경로는 없다.
- **`.obsidian/`·`data.json` 은 절대 추적 금지** — data.json 에 기기별 deviceId·평문 토큰. 추적되면 팀원끼리 서로 덮어씀. `.gitignore` 에 두 규칙 이미 있음.
- **force push 없음.** non-ff 는 `fetch → union merge → 재시도`. protected `main` 이 직접 push 를 막으면 이 도구 자체가 동작 못 함(PR 워크플로와 근본 충돌).
- push 실패는 daemon 로그(`journalctl`/`/tmp/ogs-daemon-*.log`)에만 찍힘 — UI 로 안 올라옴(조용한 실패).
- 빌드 산출물(`main.js`, `plugin/daemon.js`, `daemon/dist/`)은 gitignore. 소스만 커밋.
- **원라이너(`curl … | bash`)는 공개 github `aprilslab/gitvault-live` `main` 을 clone·빌드** — 로컬 미커밋 fix 는 안 나감. 배포하려면 먼저 `main` 에 push. repo 안에서 `./install.sh` 실행 시엔 로컬 소스 사용.
- **Electron(Obsidian) 최소 PATH** — GUI 앱은 `/opt/homebrew/bin`·`/usr/local/bin` 빠진 PATH 로 실행 → 거기 설치된 `git-lfs`(및 훅 도구)를 못 찾아 LFS repo 의 checkout 훅·필터가 매번 실패한다. GitManager 가 git child PATH 를 보강(`enrichedGitPath`)해 해결. 터미널·launchd 데몬은 PATH 갖춰져 무영향 → **증상이 플러그인에서만 나고 데몬이 가려서 진단이 어려움**.
- **데몬↔플러그인 공존 = heartbeat lease + 히스테리시스.** 플러그인이 `.git/ogs-plugin-alive` 를 주기 갱신(정상 종료 시 삭제 → 즉시 인계). 데몬은 파일이 `TAKEOVER_GRACE_MS`(90s) 안이면 후퇴 — 일시 stale(플러그인이 자기 git op 로 바쁨)에 takeover 하면 HEAD 를 뺏어 wip 재fork → 경합·churn 이 났었다.
- **자동 파괴적 복구 금지.** 실패 시 자동 `reset --hard`/stash 복구를 돌리면, 복구의 워킹트리 쓰기가 vault 이벤트→재커밋→재경합 **피드백 루프**를 만든다(회귀 있었음). 복구는 수동(`recoverSession`/'기기 ID 재설정')만. 네트워크/오프라인 에러는 복구 대상 아님(`isNetworkError`) — '오프라인' 표시 후 다음 사이클 재시도.
- **AI 커밋 문구는 `shared/ai/` 공유 구현** ([`docs/AI-COMMIT-MESSAGE.md`](./docs/AI-COMMIT-MESSAGE.md)) — 이 기능만은 복제하지 않고 plugin·daemon 이 같은 모듈을 쓴다(400줄 drift 방지). 기본 꺼짐(켜면 diff 가 AI 로 전송). AI CLI 는 부팅 오버헤드가 커 6~20초 걸린다 → **plugin 은 저장 시점에 부르지 않고** idle 30초에 예열해 캐시(키=diff 해시, tree sha 아님), **daemon 은 기다리는 사용자가 없어 커밋 직전 인라인 호출**. 실패·미스는 전부 조용한 폴백 — 커밋·저장을 절대 막지 않는다.
- **종료 시 HEAD→main 정리** (`plugin/src/git/shutdown.ts`, [`docs/SHUTDOWN-CLEANUP.md`](./docs/SHUTDOWN-CLEANUP.md)). 세션 중 HEAD=wip 는 외부 도구 커밋의 main 직행을 막는 방어지만, 앱을 끈 뒤엔 터미널·Claude Code 작업을 방해한다 → 나갈 때 main 복귀 + 자기 wip 삭제. **전부 동기(`spawnSync`)** — `onunload` 가 동기 훅이라 비동기면 반쪽 상태가 남는다. heartbeat 삭제는 **정리 후 마지막**(먼저 지우면 데몬이 즉시 인계해 경합). merge/rebase/충돌 중이면 손대지 않는다.
- **daemon 설치는 `gitvault-live` CLI 가 단일 진실** (`shared/install/`, `daemon/src/cli.ts`, [`docs/CLI.md`](./docs/CLI.md)) — 플러그인·`install.sh` 모두 이 CLI 를 부른다(과거엔 셋이 중복 구현돼 같은 plist 를 두고 daemon.js 위치가 갈렸다). **`daemon.js` 는 인스턴스 공유 파일** — 제거 시 남은 인스턴스를 세고 마지막일 때만 지운다. `data.json` 은 읽기 전용(쓰면 Obsidian 이 덮어씀), 토큰은 daemon 에 절대 심지 않는다. **예외: `uninstall.sh` 는 아직 CLI 로 옮겨지지 않았다** — 예전 방식 그대로 plist·env 파일을 직접 계산해 지운다(위험하진 않으나 CLI 의 정리 규칙과 다르다).

## 배포(수동 갱신)

`GITVAULT_DAEMON_SRC` 가 필요한 명령은 `install` 뿐이다 — daemon.js 번들을 실제로 복사하는 유일한
경로라서다. `config` 는 이미 설치된 daemon.js 를 그대로 두고 서비스 정의(plist/systemd env)만 다시
쓰고 재시작하므로 이 값이 아예 필요 없다(`uninstall`/`status`/`logs` 와 마찬가지). 그래서 `config` 는
**항상 설정 재적용일 뿐 코드 재배포가 아니다** — daemon.js 자체를 절대 건드리지 않는다. 새 빌드로
실제 코드를 바꾸려면 여전히 아래처럼 수동으로 daemon.js 를 먼저 교체해야 한다.

- 데스크톱 플러그인: `plugin/{main.js,daemon.js,cli.js}` 를 각 vault `.obsidian/plugins/gitvault-live/` 로 복사(data.json·manifest·styles 는 유지) → Obsidian 플러그인 리로드 필요(코드 반영). **`cli.js` 를 빠뜨리면** 설정 화면의 설치/설정동기화/제거 버튼과 daemon 커맨드가 전부 "cli.js 가 없습니다" 로 실패한다 — 플러그인은 daemon 작업을 전적으로 이 번들에 위임한다.
- 로컬 daemon(macOS launchd): `~/Library/Application Support/gitvault-live/daemon.js` 교체 후 `launchctl kickstart -k gui/$UID/com.gitvault-live.<name>`.
- 서버 daemon(systemd): `daemon/dist/index.js` → `/opt/gitvault-live/daemon.js` 복사 후 `sudo systemctl restart gitvault-live@<name>`.

## 커밋

`<type>: <설명>` (feat/fix/refactor/docs/test/chore). 논리단위 분리. 첨부(attribution) 전역 비활성.
