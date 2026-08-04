# 종료 시 git 상태 정리

> 구현: `plugin/src/git/shutdown.ts`, `GitManager.shutdownCleanup`, `main.ts`(`quit` / `onunload`)
> 테스트: `plugin/test/shutdownCleanup.test.ts` (`npm run test:shutdown -w plugin`)

## 왜

세션 중에는 HEAD 를 항상 `wip/<device>/<ts>` 에 둔다. 같은 기기에서 외부 도구(Claude Code·git CLI·cron)가
`git commit` 을 실행해도 그 커밋이 main 을 직접 오염시키지 않게 하는 방어다(`GitManager` 상단 주석 참조).

그런데 **Obsidian 을 끄고 나면 이 방어가 오히려 방해가 된다.** 사용자가 터미널이나 Claude Code 로 vault 를
다룰 때 HEAD 가 낯선 wip 브랜치에 있고, 그 위에 커밋이 쌓인다. 그래서 나갈 때 정상 상태로 돌려놓는다.

## 무엇을 하나

1. 에디터 버퍼 flush — **`quit` 경로에서만** (동기 `onunload` 는 await 불가)
2. **위험 상태면 중단** — `MERGE_HEAD`/`REBASE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD`/`rebase-merge`/`rebase-apply`
   가 있거나 미해소 충돌(`ls-files -u`)이면 손대지 않는다. 이 상태에서 HEAD 를 옮기면 사용자가 스스로
   복구하기 훨씬 어려워진다.
3. `symbolic-ref HEAD refs/heads/main` — HEAD 를 main 으로
4. `reset --mixed` — index 만 main 기준. **워킹트리는 건드리지 않는다**
5. 자기 wip 로컬 삭제 (`wip/<device>` + `wip/<device>/*`) — 타 참여자 wip 은 그대로 둔다
6. 자기 wip 원격 삭제 — **3초 상한**, 실패해도 무시
7. **마지막에** heartbeat(`.git/ogs-plugin-alive`) 삭제

## 왜 이 순서·이 선택인가

| 결정 | 이유 |
|------|------|
| `--mixed` (`--soft` 아님) | 시작(`ensureOnMain`)·daemon 인계(`ensureOnMainTakeover`)와 같은 규칙으로 통일 |
| heartbeat 를 **마지막에** 삭제 | 먼저 지우면 daemon 이 그 즉시 인계해 정리 중인 플러그인과 같은 index 를 동시에 건드린다 |
| 원격 삭제 3초 상한 | 네트워크 op 라 오프라인·인증 지연 시 앱이 안 닫힌다. 실패해도 다음 실행의 `deleteOwnWips` 가 정리 |
| 전부 **동기**(`spawnSync`) | `onunload` 는 동기 훅이라 비동기로 시작만 하면 앱이 먼저 죽어 *HEAD 만 옮기고 reset 못 한* 반쪽 상태가 남는다. `quit` 도 같은 함수를 써서 두 경로의 결과를 일치시킨다 |
| 위험 상태는 skip | 이 repo 의 "자동 파괴적 복구 금지" 원칙과 같은 맥락 |

## 두 경로

| 상황 | 훅 | 방식 | flush |
|------|-----|------|-------|
| 앱 종료 | `workspace.on('quit', tasks)` | `tasks.add()` 로 등록 → Obsidian 이 완료까지 대기, git 큐 경유 | ✅ |
| 플러그인 끄기·vault 전환·업데이트 | `onunload()` | `cleanupToMainSync` 직접 호출(동기, 큐 우회) | ❌ |

앱 종료 시 둘 다 불릴 수 있어 `shutdownDone` 플래그로 1회만 실행한다.

## 파괴적이지 않다

워킹트리 파일은 어느 경로에서도 쓰지 않는다. 저장하지 않은 편집은 디스크에 그대로 남고, `git status` 에
미커밋 변경으로 보인다. 종료 시점의 wip 커밋 이력은 사라지지만(브랜치 삭제) **파일 내용은 보존**된다.

## 한계

- daemon 이 설치된 환경에서는 종료 후 daemon 이 워킹트리의 미저장 변경을 main 에 자동 커밋·push 한다.
  이는 daemon 의 원래 동작이며(헤드리스 자동 커밋) 이 정리와 무관하다.
- 종료 후 외부 도구가 main 에 커밋만 하고 push 하지 않으면, `ensureOnMain` 이 전제하는 "idle main 은 미푸시
  로컬 커밋을 갖지 않는다" 불변식이 일시적으로 깨진다. 다음 저장 때 tree 전체가 squash 되어 push 되므로
  **내용은 보존**되고, 잃는 것은 그 커밋들의 이력 구분뿐이다.

## 테스트 실행 주의

`simple-git` 은 `GIT_EDITOR`·`PAGER`·`GIT_ASKPASS`·`GIT_CONFIG_COUNT` 같은 환경변수가 있으면 unsafe 로
거부한다. 일부 개발 환경(에이전트 CLI 등)이 이 변수들을 주입하므로, 실패하면 제거하고 실행한다:

```sh
env -u EDITOR -u GIT_EDITOR -u PAGER -u VISUAL -u GIT_ASKPASS -u SSH_ASKPASS \
    -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 \
    -u GIT_CONFIG_KEY_1 -u GIT_CONFIG_VALUE_1 node test/_shutdown.cjs
```

(플러그인 런타임에는 해당 없음 — Obsidian 은 이 변수들을 설정하지 않는다.)
