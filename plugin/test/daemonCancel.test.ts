/**
 * daemon 터미널의 [중단] 버튼 검증 — runCli 로 띄운 자식 프로세스를 실제로 죽여서
 * Promise 가 걸리지 않고(hang 없이) 정리되는지 확인한다.
 * 가짜 CLI 는 `node <script>` 로 띄운다(shebang·chmod 불필요) — aiCommitMessage.test.ts 와 동일 패턴.
 * 실행: npm run test:daemoncancel -w plugin
 */
import { runCli, killCliProcess } from '../src/sync/DaemonInstall';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChildProcess } from 'child_process';

let fail = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    fail++;
    console.log(`  FAIL: ${msg}`);
  } else {
    console.log(`  ok: ${msg}`);
  }
}

/** 5초 동안 안 끝나는 가짜 CLI — 중단하지 않으면 테스트가 그만큼 걸린다(=hang 을 실증). */
function slowFakeCli(dir: string): void {
  writeFileSync(
    join(dir, 'cli.js'),
    [
      'process.stdout.write("시작\\n");',
      'setTimeout(() => {',
      '  process.stdout.write("여기까지 오면 안 됨(중단 실패)\\n");',
      '  process.exit(0);',
      '}, 5000);',
    ].join('\n'),
  );
}

async function testCancelSettlesPromise(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cancel-'));
  try {
    slowFakeCli(root);

    let child: ChildProcess | null = null;
    const t0 = Date.now();
    const promise = runCli(['x'], {
      pluginDir: root,
      onChild: (c) => {
        child = c;
      },
    });

    // 자식이 실제로 뜨고 첫 줄을 낼 시간을 준 뒤 죽인다.
    await new Promise((r) => setTimeout(r, 300));
    assert(child !== null, 'onChild 로 실제 자식 프로세스 핸들을 받는다');
    killCliProcess(child as unknown as ChildProcess);

    const res = await promise;
    const elapsed = Date.now() - t0;

    assert(elapsed < 4000, `중단하면 5초 타이머를 기다리지 않고 곧바로 끝난다(실제: ${elapsed}ms)`);
    assert(res.ok === false, '중단된 실행은 ok=false');
    assert(!res.output.includes('중단 실패'), '중단 후 원래 로직이 계속 돌지 않는다(5초짜리 출력이 안 나옴)');
    assert(res.output.includes('시작'), '중단 전에 이미 나온 출력은 보존된다');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testKillCliProcessIsIdempotent(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cancel-idem-'));
  try {
    writeFileSync(join(root, 'cli.js'), 'process.stdout.write("ok\\n"); process.exit(0);');
    let child: ChildProcess | null = null;
    const promise = runCli(['x'], {
      pluginDir: root,
      onChild: (c) => {
        child = c;
      },
    });
    const res = await promise;
    assert(res.ok === true, '정상 종료 CLI 는 여전히 성공으로 끝난다');
    // 이미 끝난 프로세스에 kill 을 불러도 예외 없이 조용히 무시되어야 한다.
    let threw = false;
    try {
      killCliProcess(child as unknown as ChildProcess);
    } catch {
      threw = true;
    }
    assert(!threw, '이미 종료된 프로세스에 killCliProcess 를 불러도 예외가 나지 않는다');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await testCancelSettlesPromise();
  await testKillCliProcessIsIdempotent();
  console.log(fail === 0 ? 'DAEMON CANCEL OK' : `DAEMON CANCEL: ${fail}건 실패`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
