/**
 * `runCli` 가 자식 프로세스의 stdin 에 실제로 쓸 수 있는지 왕복 검증 — `gitvault-live config` 같은
 * 대화형 명령을 플러그인 터미널이 몰 수 있으려면 이게 성립해야 한다. 가짜 CLI 는 질문을 stdout 에
 * 찍고, 한 줄을 읽어 그대로 반사한 뒤 끝난다(`node <script>` 로 띄운다 — aiCommitMessage.test.ts,
 * runCliStream.test.ts 와 동일 패턴).
 *
 * 실행: npm run test:clistdin -w plugin
 */
import { runCli } from '../src/sync/DaemonInstall';
import type { ChildProcess } from 'child_process';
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

/** pluginDir/cli.js 자리에 "질문 출력 → 한 줄 읽기 → 반사" 하는 가짜 대화형 CLI 를 심는다. */
function fakeInteractiveCli(dir: string): void {
  const body = [
    "const readline = require('readline');",
    'process.stdout.write("질문: 답을 입력하세요\\n");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.once("line", (line) => {',
    '  process.stdout.write("echo: " + line + "\\n");',
    '  rl.close();',
    '  process.exit(0);',
    '});',
  ].join('\n');
  writeFileSync(join(dir, 'cli.js'), body);
}

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-clistdin-'));
  try {
    fakeInteractiveCli(root);

    const received: string[] = [];
    let child: ChildProcess | null = null;

    const promise = runCli(['x'], {
      pluginDir: root,
      onLine: (line) => received.push(line),
      onChild: (c) => {
        child = c;
      },
    });

    // 질문이 도착할 때까지 기다린다(가짜 CLI 가 즉시 첫 줄을 찍는다) — 자식이 아직 안 떴는데
    // stdin 에 쓰면 유실될 수 있으니, "질문을 실제로 봤다"를 신호로 삼는다.
    await waitUntil(() => received.some((l) => l.includes('질문')), 5_000);
    assert(received.some((l) => l.includes('질문: 답을 입력하세요')), '질문이 stdout 스트리밍으로 도착함');
    assert(child !== null, 'onChild 로 자식 프로세스 핸들을 받음');
    assert(!!(child as unknown as ChildProcess).stdin, '자식의 stdin 이 쓰기 가능한 스트림으로 열려있음');

    // 플러그인 터미널의 입력창이 하는 일과 동일: 자식 stdin 에 한 줄을 쓴다.
    (child as unknown as ChildProcess).stdin?.write('hello from terminal\n');

    const res = await promise;

    assert(received.some((l) => l === 'echo: hello from terminal'), '자식이 stdin 으로 받은 값을 그대로 반사함');
    assert(res.ok === true, '정상 종료(exit 0) → ok');
    assert(res.output.includes('echo: hello from terminal'), '전체 출력에도 반사된 줄이 포함됨');

    console.log(fail === 0 ? 'runCliStdin: 전부 통과' : `runCliStdin: ${fail}건 실패`);
    if (fail > 0) process.exit(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
