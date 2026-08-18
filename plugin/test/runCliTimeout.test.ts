/**
 * D2 회귀: 대화형(`config`, `--yes` 없이) 실행은 spawn 타임아웃에 걸려 죽으면 안 되고, 비대화형
 * 실행(그 외 전부)은 여전히 타임아웃으로 회수돼야 한다 — 자식이 멈춰버렸을 때 계속 떠 있으면 안
 * 된다. 실제 120초 기본값을 기다리지 않도록 `nonInteractiveTimeoutMs` 를 짧게 주입해 테스트 시간을
 * 짧게 유지한다(runCli 의 테스트 전용 주입 파라미터).
 * 가짜 CLI 는 `node <script>` 로 띄운다(shebang·chmod 불필요) — 다른 runCli 테스트와 동일 패턴.
 *
 * 실행: npm run test:clitimeout -w plugin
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

const NON_INTERACTIVE_TIMEOUT_MS = 150;
const SLEEP_MS = 500; // 타임아웃보다 확실히 긴 시간 — 안 죽었으면 이만큼 걸려야 한다.

/** 지정된 ms 만큼 자고 나서야 끝나는 가짜 CLI — 그 사이 죽었는지로 타임아웃 적용 여부를 가른다. */
function slowFakeCli(dir: string, sleepMs: number): void {
  writeFileSync(
    join(dir, 'cli.js'),
    [
      'process.stdout.write("시작\\n");',
      `setTimeout(() => { process.stdout.write("끝\\n"); process.exit(0); }, ${sleepMs});`,
    ].join('\n'),
  );
}

/** interactive: true — 짧은 nonInteractiveTimeoutMs 를 넘겨도 죽지 않고 끝까지 돈다. */
async function testInteractiveNotKilledAtTimeoutBoundary(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-clitimeout-int-'));
  try {
    slowFakeCli(root, SLEEP_MS);
    const t0 = Date.now();
    const res = await runCli(['config', '/tmp/gv-x'], {
      pluginDir: root,
      interactive: true,
      nonInteractiveTimeoutMs: NON_INTERACTIVE_TIMEOUT_MS,
    });
    const elapsed = Date.now() - t0;

    assert(
      elapsed >= SLEEP_MS,
      `interactive: 짧은 비대화형 타임아웃(${NON_INTERACTIVE_TIMEOUT_MS}ms)을 넘겨도 살아남아 끝까지 돈다(실제: ${elapsed}ms)`,
    );
    assert(res.ok === true, 'interactive: 정상 종료(exit 0) → ok');
    assert(res.output.includes('끝'), 'interactive: 타임아웃에 안 끊기고 끝까지 출력됨');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** interactive 지정 없음(기본 false) — 짧은 nonInteractiveTimeoutMs 안에 죽어야 한다(멈춘 자식 회수). */
async function testNonInteractiveStillReaped(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-clitimeout-noninteractive-'));
  try {
    slowFakeCli(root, SLEEP_MS);
    const t0 = Date.now();
    const res = await runCli(['status'], {
      pluginDir: root,
      nonInteractiveTimeoutMs: NON_INTERACTIVE_TIMEOUT_MS,
    });
    const elapsed = Date.now() - t0;

    assert(
      elapsed < SLEEP_MS,
      `non-interactive: 짧은 타임아웃(${NON_INTERACTIVE_TIMEOUT_MS}ms) 안에 회수돼 sleep(${SLEEP_MS}ms)을 다 기다리지 않는다(실제: ${elapsed}ms)`,
    );
    assert(res.ok === false, 'non-interactive: 타임아웃으로 죽은 실행은 ok=false');
    assert(!res.output.includes('끝'), 'non-interactive: sleep 이 끝나기 전에 죽어 "끝" 출력이 없다');
    assert(res.output.includes('시작'), 'non-interactive: 죽기 전 출력은 보존된다');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await testInteractiveNotKilledAtTimeoutBoundary();
  await testNonInteractiveStillReaped();
  console.log(fail === 0 ? 'RUN CLI TIMEOUT OK' : `RUN CLI TIMEOUT: ${fail}건 실패`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
