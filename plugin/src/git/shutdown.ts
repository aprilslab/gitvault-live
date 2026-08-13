/**
 * 종료 시 git 상태 정리 — HEAD 를 main 으로 되돌리고 세션 wip 을 치운다.
 *
 * 세션 중에는 HEAD 를 항상 `wip/<device>/<ts>` 에 두어 외부 도구(Claude/git CLI/cron)의 커밋이 main 을
 * 직접 오염시키지 않게 한다(GitManager 참조). 그런데 Obsidian 을 끄고 나면 그 방어가 오히려 방해가 된다 —
 * 사용자가 터미널·Claude Code 로 vault 를 다룰 때 HEAD 가 낯선 wip 브랜치에 있고 그 위에 커밋이 쌓인다.
 * 그래서 **종료 시점에** main 으로 되돌린다.
 *
 * 전부 **동기**(spawnSync)다. Obsidian 의 `onunload` 는 동기 훅이라 await 을 걸 수 없고, 비동기로 시작만
 * 해두면 앱이 먼저 죽어 반쪽 상태(HEAD 만 옮기고 reset 못 함)가 남을 수 있다. `quit` 경로도 같은 함수를
 * 써서 두 경로의 결과가 항상 같게 한다.
 *
 * 파괴적이지 않다: 워킹트리 파일은 건드리지 않는다. 편집 내용은 디스크에 그대로 남고, `reset --mixed` 로
 * index 만 main 기준이 되어 `git status` 에 미추적/수정 상태로 보인다.
 */
import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { gitChildEnv } from '../../../shared/gitEnv';

/** 원격 wip 삭제 상한 — 오프라인·인증 지연으로 앱 종료가 붙잡히지 않게. 실패해도 다음 실행이 정리한다. */
const REMOTE_DELETE_TIMEOUT_MS = 3_000;

export type ShutdownResult =
  | 'cleaned' // 정리 완료
  | 'skipped' // 위험 상태(merge/rebase/충돌) 또는 main 부재 — 손대지 않음
  | 'no-repo'; // git repo 아님(미연결 vault)

export interface ShutdownOptions {
  /** vault 워킹트리 절대경로. */
  basePath: string;
  /** 자기 소유 wip 판별용 기기 식별자. */
  deviceId: string;
  /** 원격 wip 삭제 상한(ms). 기본 3초. */
  remoteTimeoutMs?: number;
  log?: (msg: string) => void;
}

/**
 * 자기 소유 wip 만 추린다: 영속 `wip/<device>` 와 세션 `wip/<device>/<ts>`.
 * 타 참여자의 wip(`wip/<other>/...`)은 건드리면 안 된다 — 그들의 진행 중 편집이다.
 * (원격 목록은 `origin/` 접두를 제거해 넘긴다.)
 */
export function ownWipBranches(names: string[], deviceId: string): string[] {
  const own = `wip/${deviceId}`;
  return names.map((n) => n.trim()).filter((n) => n === own || n.startsWith(`${own}/`));
}

/**
 * merge/rebase/cherry-pick 등이 진행 중인가.
 * 이 상태에서 HEAD 를 옮기면 사용자가 스스로 복구하기 훨씬 어려운 상태로 만든다 → 아예 손대지 않는다.
 */
export function isMidOperation(gitDir: string): boolean {
  const markers = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  return markers.some((m) => existsSync(join(gitDir, m)));
}

interface GitRun {
  ok: boolean;
  out: string;
}

function run(cwd: string, args: string[], timeoutMs?: number): GitRun {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitChildEnv(),
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? '').trim() };
}

/**
 * HEAD 를 main 으로 되돌리고(워킹트리 보존) 자기 wip 을 로컬·원격에서 삭제한다.
 * 전 과정 best-effort — 실패는 로그만 남긴다. 다음 실행의 `ensureOnMain`/`deleteOwnWips` 가 어차피 정상화한다.
 */
export function cleanupToMainSync(opts: ShutdownOptions): ShutdownResult {
  const { basePath, deviceId } = opts;
  const log = opts.log ?? ((): void => undefined);
  const remoteTimeout = opts.remoteTimeoutMs ?? REMOTE_DELETE_TIMEOUT_MS;

  const gitDir = run(basePath, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir.ok || !gitDir.out) return 'no-repo';

  if (isMidOperation(gitDir.out)) {
    log('종료 정리 건너뜀 — merge/rebase 진행 중');
    return 'skipped';
  }
  if (run(basePath, ['ls-files', '-u']).out) {
    log('종료 정리 건너뜀 — 미해소 충돌');
    return 'skipped';
  }
  if (!run(basePath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).out) {
    log('종료 정리 건너뜀 — main 브랜치 없음');
    return 'skipped';
  }

  // HEAD → main. 워킹트리는 불변이고 index 만 main 기준이 된다(`--mixed`, 시작·daemon 인계와 동일 규칙).
  const head = run(basePath, ['symbolic-ref', '--short', '-q', 'HEAD']).out;
  if (head !== 'main') {
    if (!run(basePath, ['symbolic-ref', 'HEAD', 'refs/heads/main']).ok) {
      log('종료 정리 실패 — HEAD 를 main 으로 옮기지 못함');
      return 'skipped';
    }
    if (!run(basePath, ['reset', '--mixed']).ok) log('종료 정리: index 리셋 실패(무시)');
  }

  // 로컬 wip 삭제 — HEAD 가 main 으로 옮겨진 뒤라 현재 브랜치 삭제 문제가 없다.
  const localWips = ownWipBranches(
    run(basePath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/wip']).out.split('\n'),
    deviceId,
  );
  if (localWips.length > 0 && !run(basePath, ['branch', '-D', ...localWips]).ok) {
    log('종료 정리: 로컬 wip 삭제 실패(무시)');
  }

  // 원격 wip 삭제 — 네트워크 op 라 상한을 둔다. 실패해도 다음 실행의 deleteOwnWips 가 치운다.
  const remoteWips = ownWipBranches(
    run(basePath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/wip']).out
      .split('\n')
      .map((n) => n.replace(/^origin\//, '')),
    deviceId,
  );
  if (remoteWips.length > 0 && !run(basePath, ['push', 'origin', '--delete', ...remoteWips], remoteTimeout).ok) {
    log('종료 정리: 원격 wip 삭제 실패(무시) — 다음 실행 때 정리됨');
  }

  return 'cleaned';
}
