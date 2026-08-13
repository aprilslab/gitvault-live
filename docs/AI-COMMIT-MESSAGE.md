# AI 커밋 문구

> 상태: **구현됨** (2026-08-04). 기본 꺼짐 — 설정에서 켜야 동작한다.
> 저장(squash→main) 커밋의 제목을, 사용자 기기에 **이미 설치된 AI CLI** 에 위임해 생성한다.
>
> 구현: `plugin/src/ai/{backends,commitMessage,CommitMessageService}.ts`,
> `GitManager.{prewarmCommitMessage,collectAiInput,aiCommitMessage}`, `AutoSync.schedulePrewarm`, `settings.ts`
> 테스트: `plugin/test/aiCommitMessage.test.ts` (`npm run test:aimsg -w plugin`)

## 무엇을 바꾸나

지금 main 히스토리에 남는 저장 커밋 제목은 `저장: <표시이름> <ISO시각>` 이다(`GitManager.ts` `saveLocked`).
이걸 `회의록·기획 문서 갱신 (3개 파일)` 처럼 **내용 요약**으로 바꾼다. 실패하면 기존 문구 그대로.

**적용 범위**

| 커밋 | 기존 문구 | AI 적용 |
|------|-----------|---------|
| plugin 저장 (`saveLocked` → main) | `저장: <이름> <ISO>` | ✅ 예열 캐시 사용 |
| daemon 커밋 (`committer.flushCommit` → main) | `<deviceId>: <ISO>` | ✅ 커밋 직전 인라인 |
| plugin wip 자동커밋 (`flushCommit`) | `<deviceId>: <ISO>` | ❌ squash 후 사라짐 |
| `adopt:` / `sync-down:` | 〃 | ❌ |

## 왜 "저장 시점 호출" 이 아닌가 (실측)

이 기기(macOS)에서 작은 diff 로 측정한 값:

| 백엔드 | 소요 | 비고 |
|--------|------|------|
| `claude` (기본 모델) | **6.05초** | `user time` 5.4초 = CLI 부팅 오버헤드가 지배적 |
| `claude --model haiku` | **7.87 / 10.03초** | 모델을 낮춰도 **더 느림** |
| `gemini` | **18.41초** | |
| `ollama qwen3:4b` | **103~115초** | 입력 없이 프롬프트만으로도 이 정도. 출력에 ANSI 제어문자 혼입 |

→ 지연의 주범이 모델 추론이 아니라 **CLI 프로세스 부팅**이라, 프롬프트를 줄이거나 모델을 낮춰도 5초 밑으로 내려가지 않는다.
저장은 사용자가 버튼을 누르고 기다리는 동작이므로(`main.ts` `publishNow`), 호출을 저장 시점에 두면 매 저장이 6~20초 멈춘다.
**그래서 미리 만들어 캐시한다.**

## 동작

```
편집 → (debounce) wip 커밋 → 30초 무입력 + 지난 생성 이후 변경 있음
                                   → 백그라운드 1회 생성 (상한 60초)
                                   → **AI 입력으로 쓴 diff 의 해시**를 키로 메모리 캐시

저장 클릭 → mergeDown 후 diff 재계산 → 해시 일치 → 지연 0, AI 문구로 커밋
                                    → 불일치 → 진행 중 생성이 있으면 그것을, 없으면 새로 시작해
                                               **최대 7초** 대기 (토스트 `저장 중… (문구 생성 중)`)
                                             → 7초 내 못 받으면 폴백
```

- 캐시 키는 **tree sha 가 아니라 diff 해시**다. `saveLocked` 은 `mergeDown` 으로 남의 저장분을 흡수한 뒤 tree 를 계산하므로, tree sha 를 키로 쓰면 *내 변경이 그대로인데도* 팀원이 그 사이 저장한 것만으로 미스가 난다. diff(`origin/main..HEAD`)는 내 변경분만 담으므로 그 해시가 안정적인 키다.
- idle 감지는 `AutoSync` 의 `lastKeystroke`(`editor-change` 로 갱신) 재사용. 타이머는 `commitTimer` 와 같은 리셋 패턴.
- 캐시는 **메모리만**. `data.json` 에 저장하지 않는다 — 노트 요약이 디스크에 남지 않게.
- diff 조회는 read-only 라 git 큐를 우회한다(`fileHistory` 와 동일 근거). AI 호출은 큐 밖에서 수행해 저장·커밋을 막지 않는다.
- `saveLocked` 은 push 경합 시 `SAVE_RETRIES`(3회) 루프를 도는데, **문구는 첫 시도에서 한 번만 만들고 재시도에 재사용**한다. 재시도마다 호출하면 최악 3×7초가 된다.

## AI 입력

- `git diff --stat origin/main HEAD` 전체 (항상 포함)
- `.md` 파일의 diff 본문, **총 40KB 상한** — 초과분은 잘라내고 `…이하 생략` 표기
- 그 외 파일(이미지·PDF·canvas 등)은 **경로만**
- 토큰·비밀번호 패턴(`sk-`, `ghp_`, `AKIA`, `비밀번호|패스워드|password:` 뒤 값)은 `***` 로 마스킹
- 프롬프트에 "한 줄 요약만 출력, 다른 작업 금지" 명시

`saveLocked` 은 이미 `mergeDown` 으로 남의 저장분을 흡수한 뒤 `origin/main` 을 부모로 커밋하므로,
`diff origin/main HEAD` 에는 **내 변경분만** 잡힌다(남이 쓴 내용을 내가 요약하는 일은 없음).

## AI 출력 → 커밋 문구

- **subject**: `<AI 요약> (<N>개 파일)` — 개수는 `outgoingFiles()` 값을 **코드가 부착**(환각 방지)
- **body**: `git diff --stat` 기계적 목록 (AI 생성 아님)

정제 파이프라인 (하나라도 실패하면 폴백):
1. **ANSI 제어문자 제거** (ollama 에서 실증됨)
2. 첫 번째 비어있지 않은 줄만 채택
3. 백틱·따옴표·마크다운 장식 제거
4. 60자 컷
5. `<토큰>: <ISO>` 꼴이면 폴백 — `AUTO_COMMIT_SUBJECT`(`GitManager.ts:18`) 필터에 걸려 히스토리에서 사라지는 것 방지
6. 빈 문자열이면 폴백

## 백엔드

PATH 에서 **감지된 것만** 설정 드롭다운에 활성화. Windows 는 `.cmd`/`.exe`/`.bat` 까지 탐색해 절대경로로 `execFile`(shell 미사용 — 인젝션 회피).

| 구분 | CLI | 호출 형태 (diff 는 stdin) | 검증 |
|------|-----|---------------------------|------|
| 에이전틱 | `claude` | `claude -p <프롬프트>` | ✅ 실측 |
| | `codex` | `codex exec <프롬프트>` | 미검증 |
| | `gemini` | `gemini -p <프롬프트>` | ✅ 실측 |
| | `copilot` | `copilot -p <프롬프트>` | 미검증 |
| | `cursor-agent` | `cursor-agent -p <프롬프트>` | 미검증 |
| | `opencode` | `opencode run <프롬프트>` | 미검증 |
| | `amp` | `amp -x <프롬프트>` | 미검증 |
| | `qwen` | `qwen -p <프롬프트>` | 미검증 |
| 경량 | `llm` | `llm -s <프롬프트>` | 미검증 |
| | `mods` | `mods <프롬프트>` | 미검증 |
| | `sgpt` | `sgpt <프롬프트>` | 미검증 |
| | `aichat` | `aichat <프롬프트>` | 미검증 |
| 로컬 | `ollama` | `ollama run <모델>` | ✅ 실측(느림) |
| 탈출구 | 직접 입력 | 사용자가 명령·인자 지정 | — |

미검증 항목의 플래그는 CLI 버전에 따라 달라질 수 있다. 그래서 설정에 **[테스트] 버튼**을 둬서 사용자가 즉시 확인하게 한다(틀려도 피해는 폴백뿐).

**안전**: 에이전틱 CLI 는 파일을 읽고 쓰려 들 수 있으므로 **cwd 를 vault 밖 임시 디렉터리**로 두고 실행한다. vault 파일에 접근할 경로 자체를 주지 않는다.

## 실패 정책

- 기능 꺼짐 / CLI 미감지 / 타임아웃 / 종료코드≠0 / 빈·이상 출력 → **조용히 폴백**, 저장·푸시는 정상 완료
- **연속 3회 실패 → 이번 세션 동안 AI 호출 중단** + 설정 화면에 마지막 실패 사유 표시 (재시작·설정변경으로 해제)
- 저장 플로우에 실패 토스트를 띄우지 않는다 — 부가기능 실패로 저장 UX 를 어지럽히지 않기 위해

## 설정 (기본 **꺼짐**)

| 항목 | 기본값 |
|------|--------|
| AI 커밋 문구 사용 | `false` |
| 백엔드 | (감지된 것 중 선택) |
| ollama 모델명 | `''` |
| 직접 입력 명령 | `''` |
| [테스트] 버튼 | — |

**"켜면 노트 변경 내용(diff)이 선택한 AI 로 전송됩니다"** 를 설정 화면에 명시한다.
`data.json` 은 추적되지 않으므로 기기별 설정으로 남는다.

상수(설정 미노출): idle 30초 · 저장 시 대기 7초 · 백그라운드 상한 60초 · diff 40KB.

## 구조

- `plugin/src/ai/backends.ts` — 프리셋 테이블 + PATH 감지(`findExecutable` 은 경로가 포함된 지정도 처리)
- `plugin/src/ai/commitMessage.ts` — 순수함수(입력 조립·잘라내기·마스킹·출력정제) + 실행부(`spawn` + 타임아웃 kill)
- `plugin/src/ai/CommitMessageService.ts` — 캐시·예열·서킷브레이커·[테스트] 실행
- `GitManager` 는 서비스를 **주입받아** 호출하고, `AutoSync` 가 idle 30초에 예열을 건다
- PATH 는 `enrichedGitPath()` 재사용 (`~/.local/bin` 포함 — `claude` 가 흔히 여기 있다)

## 테스트

`plugin/test/aiCommitMessage.test.ts` — 순수함수(마스킹·40KB 잘라내기·ANSI 제거·60자 컷·`<토큰>: <ISO>` 폴백·
빈 출력 폴백·멀티바이트 안전) + 가짜 CLI(`node <script>`)로 실행부·서비스 검증:
정상 / 타임아웃 / 비정상 종료 / ANSI 혼입 / stdin 미독취 / 캐시 적중 / 연속 3회 실패 후 세션 중단 / reset 복귀.

## daemon

daemon 은 wip 없이 **매 커밋이 그대로 main 이력에 남으므로** 문구의 효용이 오히려 크다. 그리고 기다리는
사용자가 없어 예열이 필요 없다 → `flushCommit` 직전에 인라인으로 부른다(상한 60초, 실패 시 폴백).
입력은 방금 stage 된 변경(`diff --cached`)이며, plugin 과 같은 `shared/ai/` 모듈을 쓴다.

설정은 환경변수다(기본 꺼짐):

| 변수 | 설명 |
|------|------|
| `AI_COMMIT` | `1`/`true`/`yes`/`on` 이면 켬 |
| `AI_BACKEND` | 프리셋 id (`claude`, `gemini`, `ollama`, … 또는 `custom`) |
| `AI_MODEL` | 모델명이 필요한 백엔드(ollama)용 |
| `AI_COMMAND` | `AI_BACKEND=custom` 일 때 실행 명령 |

플러그인이 daemon 을 설치할 때 **플러그인 설정을 그대로 이 env 로 심는다**(`DaemonInstall.aiEnv`) —
설정 한 곳에서 켜면 양쪽이 같이 동작한다. 서버 daemon(systemd)은 유닛 env 에 직접 넣으면 된다.

호출이 잦아 부담되면 `DEBOUNCE_MS` 를 늘려 커밋 자체를 묶는다.

## Parity 노트

이 기능은 **복제하지 않고 `shared/ai/` 를 plugin·daemon 이 공유한다.** 400줄짜리 로직을 양쪽에 복제하면
drift 위험이 크고, 이 코드는 git 불변식이 아니라 순수 유틸이라 공유가 안전하다.
(`ensureGitignoreRules` 같은 git 불변식은 기존대로 각자 구현을 유지한다.)

## 하지 않는 것

- 커밋 후 문구 교정(`--amend` 후 재푸시) — **force push 금지** 원칙과 충돌
- 벤더 API 직접 호출 / API 키 저장 — `data.json` 평문 토큰 문제 재발
- wip·`adopt`·`sync-down` 커밋 문구 변경 — 히스토리에서 필터링되어 사용자에게 안 보임
