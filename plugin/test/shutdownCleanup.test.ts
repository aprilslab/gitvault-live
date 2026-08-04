/**
 * 종료 정리 테스트: 임시 bare repo 로 실제 git 시퀀스를 검증한다 (Obsidian 비의존).
 * - 정상 경로: HEAD=wip → main 복귀, 자기 wip 로컬·원격 삭제, 편집 내용 보존(파괴적이지 않음)
 * - 타 참여자 wip 은 건드리지 않음
 * - merge 진행 중(MERGE_HEAD)·미해소 충돌이면 손대지 않고 skip
 * 실행: npm run test:shutdown -w plugin
 */
import { GitManager } from '../src/git/GitManager';
import { cleanupToMainSync, ownWipBranches, isMidOperation } from '../src/git/shutdown';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8' });
}
function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}
function git(cwd: string, args: string[]): string {
  return sh('git', ['-C', cwd, ...args]).trim();
}
function initBare(root: string, name: string): string {
  const bare = join(root, name);
  sh('git', ['init', '--bare', '-b', 'main', bare]);
  return bare;
}

let cloneN = 0;
/** 외부 참여자 모사: clone → files 기록 → main 에 commit/push. */
function pushToMain(root: string, bare: string, files: Record<string, string>): void {
  const dir = join(root, `ext-${cloneN++}`);
  sh('git', ['clone', '-q', bare, dir]);
  sh('git', ['-C', dir, 'config', 'user.email', 't@t']);
  sh('git', ['-C', dir, 'config', 'user.name', 't']);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  sh('git', ['-C', dir, 'add', '-A']);
  sh('git', ['-C', dir, 'commit', '-qm', 'ext']);
  sh('git', ['-C', dir, 'push', '-q', 'origin', 'main']);
}

function newManager(basePath: string, remote: string, deviceId: string): GitManager {
  return new GitManager({ basePath, authedRemote: remote, deviceId, flushEditors: async () => undefined });
}

function localBranches(cwd: string): string[] {
  return git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);
}
function remoteBranches(bare: string): string[] {
  return git(bare, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-sd-'));
  try {
    // ── A) 순수 함수: 자기 소유 wip 만 추린다 ──
    {
      const names = ['main', 'wip/dev1', 'wip/dev1/123', 'wip/dev1/456', 'wip/dev2/789', 'wip/dev10/1', '', 'feature/x'];
      const own = ownWipBranches(names, 'dev1');
      assert(own.length === 3, 'A: 자기 wip 3개만 매칭');
      assert(own.includes('wip/dev1'), 'A: 레거시 영속 wip 포함');
      assert(own.includes('wip/dev1/123') && own.includes('wip/dev1/456'), 'A: 세션 wip 포함');
      assert(!own.includes('wip/dev2/789'), 'A: 타 참여자 wip 제외');
      assert(!own.includes('wip/dev10/1'), 'A: 접두사만 같은 다른 기기(dev10) 제외');
      assert(!own.includes('main') && !own.includes('feature/x'), 'A: 비-wip 브랜치 제외');
    }

    // ── B) 정상 경로: 편집 세션 → 종료 정리 ──
    const bare = initBare(root, 'r1.git');
    pushToMain(root, bare, { 'note.md': 'line1\n' });
    const vault = join(root, 'v1');
    mkdirSync(vault);
    const g = newManager(vault, bare, 'dev1');
    await g.ensureRepo();

    writeFileSync(join(vault, 'note.md'), 'line1\nlocal edit\n');
    await g.commitAndPushWip(); // wip 커밋 + 원격 push

    const headBefore = git(vault, ['symbolic-ref', '--short', 'HEAD']);
    assert(headBefore.startsWith('wip/dev1/'), 'B: 세션 중 HEAD 는 wip');
    assert(remoteBranches(bare).some((b) => b.startsWith('wip/dev1/')), 'B: 원격에 wip 존재');

    const result = cleanupToMainSync({ basePath: vault, deviceId: 'dev1' });
    assert(result === 'cleaned', 'B: 정리 성공');
    assert(git(vault, ['symbolic-ref', '--short', 'HEAD']) === 'main', 'B: HEAD 가 main 으로 복귀');
    assert(!localBranches(vault).some((b) => b.startsWith('wip/')), 'B: 로컬 wip 삭제됨');
    assert(!remoteBranches(bare).some((b) => b.startsWith('wip/')), 'B: 원격 wip 삭제됨');
    assert(
      readFileSync(join(vault, 'note.md'), 'utf8') === 'line1\nlocal edit\n',
      'B: 편집 내용 보존 (파괴적이지 않음)',
    );
    // --mixed 라 편집분은 unstaged 로 남는다 — 외부 도구가 그대로 이어서 다룰 수 있다.
    assert(git(vault, ['status', '--porcelain']).includes('note.md'), 'B: 편집분이 미커밋 상태로 남음');
    assert(git(vault, ['diff', '--cached', '--name-only']) === '', 'B: index 는 main 기준(staged 없음)');

    // ── C) 타 참여자 wip 은 건드리지 않는다 ──
    {
      sh('git', ['-C', vault, 'branch', 'wip/dev2/999']);
      const r = cleanupToMainSync({ basePath: vault, deviceId: 'dev1' });
      assert(r === 'cleaned', 'C: 정리 성공');
      assert(localBranches(vault).includes('wip/dev2/999'), 'C: 타 참여자 wip 은 남아 있음');
      sh('git', ['-C', vault, 'branch', '-D', 'wip/dev2/999']);
    }

    // ── D) merge 진행 중이면 손대지 않는다 ──
    {
      const vault2 = join(root, 'v2');
      mkdirSync(vault2);
      const g2 = newManager(vault2, bare, 'dev3');
      await g2.ensureRepo();
      writeFileSync(join(vault2, 'note.md'), 'line1\nd3\n');
      await g2.commitAndPushWip();
      const head = git(vault2, ['symbolic-ref', '--short', 'HEAD']);

      writeFileSync(join(vault2, '.git', 'MERGE_HEAD'), git(vault2, ['rev-parse', 'HEAD']) + '\n');
      assert(isMidOperation(join(vault2, '.git')), 'D: MERGE_HEAD 를 진행 중으로 인식');
      const r = cleanupToMainSync({ basePath: vault2, deviceId: 'dev3' });
      assert(r === 'skipped', 'D: merge 중이면 skip');
      assert(git(vault2, ['symbolic-ref', '--short', 'HEAD']) === head, 'D: HEAD 를 건드리지 않음');
      assert(localBranches(vault2).includes(head), 'D: wip 브랜치도 남아 있음');
      rmSync(join(vault2, '.git', 'MERGE_HEAD'));

      // 정리 후엔 정상 동작 — skip 이 일회성 상태 때문임을 확인
      assert(cleanupToMainSync({ basePath: vault2, deviceId: 'dev3' }) === 'cleaned', 'D: 상태 해소 후 정상 정리');
    }

    // ── E) git repo 가 아니면 no-repo ──
    {
      const plain = join(root, 'plain');
      mkdirSync(plain);
      assert(cleanupToMainSync({ basePath: plain, deviceId: 'dev1' }) === 'no-repo', 'E: repo 아니면 no-repo');
    }

    // ── F) 이미 main 이면 멱등 ──
    {
      const r = cleanupToMainSync({ basePath: vault, deviceId: 'dev1' });
      assert(r === 'cleaned', 'F: 재실행도 성공');
      assert(git(vault, ['symbolic-ref', '--short', 'HEAD']) === 'main', 'F: HEAD 는 그대로 main');
      assert(
        readFileSync(join(vault, 'note.md'), 'utf8') === 'line1\nlocal edit\n',
        'F: 재실행해도 편집 내용 보존',
      );
    }

    console.log('SHUTDOWN OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
