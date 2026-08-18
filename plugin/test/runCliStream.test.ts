/**
 * runCli 스트리밍 검증 — 이전 UI 가 거부된 이유 중 하나는 "진행상황이 안 보인다" 였다.
 * execFile 기반 구현은 프로세스가 끝나야만 결과를 반환하므로, 줄이 도착하는 대로 콜백이
 * 불려야 한다는 걸 **타이밍으로** 확인한다 — 마지막 결과만 검사하는 테스트는 옛 구현도 통과하므로
 * 여기서는 의미가 없다(요청사항).
 *
 * 가짜 CLI 는 `node <script>` 로 띄운다(shebang·chmod 불필요) — aiCommitMessage.test.ts 와 동일 패턴.
 * runCli 는 `join(pluginDir, 'cli.js')` 를 실행하므로, 임시 디렉터리에 정확히 그 이름으로 심는다.
 *
 * 실행: npm run test:clistream -w plugin
 */
import { runCli } from '../src/sync/DaemonInstall';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let fail = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    fail++;
    console.log(`  FAIL: ${msg}`);
  } else {
    console.log(`  ok: ${msg}`);
  }
}

const LINE_DELAY_MS = 250;

/** pluginDir/cli.js 자리에 "줄마다 지연 후 출력" 하는 가짜 CLI 를 심는다. */
function fakeCli(dir: string): void {
  const body = [
    'const lines = ["첫째 줄", "둘째 줄", "셋째 줄"];',
    'async function main() {',
    '  for (const l of lines) {',
    `    await new Promise((r) => setTimeout(r, ${LINE_DELAY_MS}));`,
    '    process.stdout.write(l + "\\n");',
    '  }',
    '  process.exit(0);',
    '}',
    'main();',
  ].join('\n');
  writeFileSync(join(dir, 'cli.js'), body);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-clistream-'));
  try {
    fakeCli(root);

    const received: { line: string; t: number }[] = [];
    const t0 = Date.now();
    const promise = runCli(['x'], {
      pluginDir: root,
      onLine: (line) => received.push({ line, t: Date.now() - t0 }),
    });

    // 첫 줄(≈250ms)은 도착했을 시점, 전체(≈750ms + 프로세스 기동)는 아직인 시점에 중간 점검한다.
    // node 프로세스 기동 오버헤드를 감안해 넉넉히 잡는다 — 그래도 마지막 줄(≈750ms)보다는 한참 이르다.
    await new Promise((r) => setTimeout(r, LINE_DELAY_MS + 150));
    assert(
      received.length >= 1 && received.length < 3,
      `중간 시점엔 일부 줄만 도착(과거 execFile 구현이면 여기서 0 이어야 정상 — 실제: ${received.length}개)`,
    );

    const res = await promise;

    assert(received.length === 3, '완료 후엔 세 줄 모두 콜백으로 도착');
    assert(received[0].line === '첫째 줄', '첫 줄 내용');
    assert(received[2].line === '셋째 줄', '마지막 줄 내용');
    // 스트리밍이라면 줄 사이에 실제 시간 간격이 있어야 한다 — 전부 한 번에 도착(끝나고 나서야
    // 콜백)했다면 이 간격이 거의 0 에 가깝다.
    const gap = received[2].t - received[0].t;
    assert(gap > LINE_DELAY_MS, `첫 줄과 마지막 줄 사이에 실제 시간 간격이 있음(${gap}ms > ${LINE_DELAY_MS}ms)`);

    assert(res.ok === true, '정상 종료(exit 0) → ok');
    assert(res.code === 0, '종료코드 0 그대로 노출');
    assert(res.output.includes('첫째 줄') && res.output.includes('셋째 줄'), '전체 출력에도 모든 줄 포함');

    console.log(fail === 0 ? 'runCliStream: 전부 통과' : `runCliStream: ${fail}건 실패`);
    if (fail > 0) process.exit(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
