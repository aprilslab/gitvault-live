/**
 * `gitvault-live config` 의 대화형 흐름을 `run()` 레벨에서 검증한다. 실제 fd 0/TTY 를 건드리지 않도록
 * `readLine`/`canReadStdin` 을 주입한다(daemon/src/cli.ts 의 io 옵션) — 진짜 stdin 을 쓰면 테스트가
 * 실행 환경(TTY 여부)에 따라 흔들리고, 답을 준비 못 해 멈추는 케이스는 애초에 재현이 안 된다.
 *
 * 실행: npm run test:cliconfig -w plugin
 */
import { run } from '../../daemon/src/cli';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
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

/** 답변 배열을 순서대로 돌려주는 가짜 readLine — 소진되면 null(EOF) 을 준다. */
function fakeReadLine(answers: string[]): () => string | null {
  let i = 0;
  return () => (i < answers.length ? answers[i++] : null);
}

function makeDeps(home: string, daemonSrc: string) {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      platform: 'linux' as NodeJS.Platform,
      home,
      nodeProgram: '/usr/bin/node',
      serviceUser: 'tester',
      daemonSrc,
      runner: {
        run: (cmd: string, args: string[]) => {
          calls.push([cmd, ...args]);
          return { ok: true, out: '' };
        },
      },
    },
  };
}

/** user 모드 linux 인스턴스를 하나 심어둔다(listInstances 가 읽는 실제 자리). */
function seedInstance(home: string, name: string, env: Record<string, string>): void {
  const dir = join(home, '.config', 'gitvault-live');
  mkdirSync(dir, { recursive: true });
  const body = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  writeFileSync(join(dir, `${name}.env`), body);
}

function readEnvFile(home: string, name: string): Record<string, string> {
  const raw = readFileSync(join(home, '.config', 'gitvault-live', `${name}.env`), 'utf8');
  const out: Record<string, string> = {};
  for (const line of raw.split('\n').filter(Boolean)) {
    const i = line.indexOf('=');
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function withRoot(fn: (root: string, home: string, vault: string, name: string, daemonSrc: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cliconfig-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const vault = join(root, 'vault');
    mkdirSync(vault);
    const name = 'vault'; // instanceName(vault) === basename slug === 'vault'
    const daemonSrc = join(root, 'daemon.js');
    writeFileSync(daemonSrc, '// daemon');
    fn(root, home, vault, name, daemonSrc);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A: 전부 Enter(현재값 유지) → 바뀐 게 없으니 재시작하지 않는다. */
function testNoChanges(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, {
      VAULT_PATH: vault,
      AI_COMMIT: '1',
      AI_BACKEND: 'claude',
      DEBOUNCE_MS: '3000',
      REMOTE: 'https://example.com/r.git',
      DEVICE_ID: 'dev-1',
    });
    const { deps, calls } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      readLine: fakeReadLine(['', '', '', '']), // ai on/off, backend, debounce, remote (deviceId 는 이미 있어 생략)
    });
    assert(code === 0, 'A: 전부 Enter → 종료코드 0');
    assert(out.join('\n').includes('바뀐 항목이 없습니다'), 'A: "바뀐 항목이 없습니다" 안내');
    assert(!calls.some((c) => c.includes('restart')), 'A: 서비스 재시작을 하지 않는다');
    assert(!out.join('\n').includes('적용할까요?'), 'A: 변경이 없으면 확인 질문도 하지 않는다');
  });
  console.log('  testNoChanges done');
}

/** B: 디바운스만 바꾸고 승인 → 요약에 그 항목만, env 파일과 서비스가 실제로 갱신된다. */
function testChangeDebounceApplied(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, {
      VAULT_PATH: vault,
      AI_COMMIT: '1',
      AI_BACKEND: 'claude',
      DEBOUNCE_MS: '3000',
      REMOTE: 'https://example.com/r.git',
      DEVICE_ID: 'dev-1',
    });
    const { deps, calls } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      readLine: fakeReadLine(['', '', '5000', '', 'y']),
    });
    assert(code === 0, 'B: 승인 후 종료코드 0');
    assert(out.join('\n').includes('DEBOUNCE_MS 3000 → 5000'), 'B: 변경 요약에 바뀐 항목만 정확히 표시');
    assert(!out.join('\n').includes('AI_BACKEND'), 'B: 안 바뀐 항목(AI_BACKEND)은 요약에 없음');
    assert(calls.some((c) => c.includes('restart')), 'B: 서비스 재시작 명령이 실행됨');
    const env = readEnvFile(home, name);
    assert(env.DEBOUNCE_MS === '5000', 'B: env 파일에 새 디바운스 값이 실제로 반영됨');
    assert(env.DEVICE_ID === 'dev-1', 'B: 안 건드린 값(DEVICE_ID)은 그대로 유지');
  });
  console.log('  testChangeDebounceApplied done');
}

/** C: 변경 후 확인에서 거절 → 아무것도 바뀌지 않는다. */
function testDecline(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    // DEVICE_ID 도 없이 심어서 "거절하면 기기 식별자 자동생성도 취소된다"까지 함께 확인한다.
    seedInstance(home, name, { VAULT_PATH: vault, DEBOUNCE_MS: '3000' });
    const { deps, calls } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      // ai=off, debounce=9000, remote=Enter, deviceId=Enter(빈 채로), 거절
      readLine: fakeReadLine(['n', '9000', '', '', 'n']),
    });
    assert(code === 0, 'C: 거절해도 종료코드 0');
    assert(out.join('\n').includes('취소했습니다'), 'C: 취소 안내');
    assert(!calls.some((c) => c.includes('restart')), 'C: 재시작하지 않는다');
    const env = readEnvFile(home, name);
    assert(env.DEBOUNCE_MS === '3000', 'C: 거절했으니 파일은 그대로');
  });
  console.log('  testDecline done');
}

/** D: 표준입력을 읽을 수 없는 상황(닫힘/TTY·파이프 아님) → 질문 없이 즉시 --yes 안내로 종료(2). */
function testNoStdinGuard(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => false,
      readLine: () => {
        throw new Error('readLine 이 호출되면 안 된다 — canReadStdin=false 일 땐 블로킹 read 를 절대 시도하지 않아야 한다');
      },
    });
    assert(code === 2, 'D: 표준입력을 못 읽으면 종료코드 2');
    assert(out.join('\n').includes('--yes'), 'D: --yes 사용을 안내');
    assert(out.join('\n').includes('표준입력'), 'D: 한국어로 사유를 알림');
  });
  console.log('  testNoStdinGuard done — 즉시 반환됨(블로킹 없음)');
}

/** E: stdin 이 중간에 끊기면(EOF) 무한 재질문 대신 안전하게 종료(2) — 진짜 "멈추지 않는다"의 핵심. */
function testStdinEndsMidway(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault, AI_COMMIT: '1', AI_BACKEND: 'claude' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      readLine: fakeReadLine(['']), // ai on/off 만 답하고 이후 EOF
    });
    assert(code === 2, 'E: 중간에 stdin 이 끊기면 종료코드 2(무한 재질문 아님)');
    assert(out.join('\n').includes('표준입력이 끝났습니다'), 'E: 끊김을 한국어로 안내');
  });
  console.log('  testStdinEndsMidway done');
}

/** F: --yes 는 질문을 전혀 하지 않는다(readLine/canReadStdin 이 아예 호출되지 않음 = 예전 동작 그대로). */
function testYesFlagSkipsQuestions(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault, DEBOUNCE_MS: '3000' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault, '--yes'], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => {
        throw new Error('--yes 경로는 canReadStdin 을 호출하면 안 된다');
      },
      readLine: () => {
        throw new Error('--yes 경로는 readLine 을 호출하면 안 된다');
      },
    });
    assert(code === 0, 'F: --yes 는 (data.json 없어도) 정상 종료');
    assert(!out.join('\n').includes('바뀐 항목'), 'F: --yes 는 변경 요약을 보여주지 않는다(예전 동작 그대로)');
  });
  console.log('  testYesFlagSkipsQuestions done');
}

/** G: AI 를 켜고 ollama 를 고르면 모델명을 추가로 묻는다 — needsModel 백엔드 분기. */
function testBackendNeedsModel(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault, AI_COMMIT: '1', AI_BACKEND: 'claude', DEVICE_ID: 'dev-1' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      // ai=Enter(유지, true), backend=ollama, model=qwen3:4b, debounce=Enter, remote=Enter, confirm=y
      readLine: fakeReadLine(['', 'ollama', 'qwen3:4b', '', '', 'y']),
    });
    assert(code === 0, 'G: 정상 종료');
    const env = readEnvFile(home, name);
    assert(env.AI_BACKEND === 'ollama', 'G: 백엔드가 ollama 로 바뀜');
    assert(env.AI_MODEL === 'qwen3:4b', 'G: 모델명이 반영됨');
    assert(env.AI_COMMAND === undefined, 'G: custom 이 아니므로 AI_COMMAND 는 없음');
  });
  console.log('  testBackendNeedsModel done');
}

/** H: custom 백엔드를 고르면 직접입력 명령을 묻는다. */
function testCustomBackend(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault, AI_COMMIT: '1', AI_BACKEND: 'claude', DEVICE_ID: 'dev-1' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      readLine: fakeReadLine(['', 'custom', 'mods -m gpt-4', '', '', 'y']),
    });
    assert(code === 0, 'H: 정상 종료');
    const env = readEnvFile(home, name);
    assert(env.AI_BACKEND === 'custom', 'H: 백엔드가 custom 으로 바뀜');
    assert(env.AI_COMMAND === 'mods -m gpt-4', 'H: 직접입력 명령이 반영됨');
    assert(env.AI_MODEL === undefined, 'H: custom 이므로 AI_MODEL 은 없음');
  });
  console.log('  testCustomBackend done');
}

/** I: 기기 식별자는 기존 값이 없을 때만 묻는다. */
function testDeviceIdOnlyWhenMissing(): void {
  withRoot((root, home, vault, name, daemonSrc) => {
    // DEVICE_ID 없음, AI 는 명시적으로 꺼서 백엔드 질문을 건너뛰고 흐름을 짧게 유지한다.
    seedInstance(home, name, { VAULT_PATH: vault, AI_COMMIT: '0', REMOTE: 'https://example.com/r.git' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      // ai=Enter(유지 꺼짐), debounce=Enter, remote=Enter, deviceId=srv-9, confirm=y
      readLine: fakeReadLine(['', '', '', 'srv-9', 'y']),
    });
    assert(code === 0, 'I: 정상 종료');
    assert(out.join('\n').includes('기기 식별자'), 'I: 기기 식별자를 물었다(기존 값이 없었으므로)');
    const env = readEnvFile(home, name);
    assert(env.DEVICE_ID === 'srv-9', 'I: 새 기기 식별자가 반영됨');
  });

  withRoot((root, home, vault, name, daemonSrc) => {
    seedInstance(home, name, { VAULT_PATH: vault, AI_COMMIT: '0', DEVICE_ID: 'already-set' });
    const { deps } = makeDeps(home, daemonSrc);
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      // ai=Enter, debounce=Enter, remote=Enter 로 끝 — 기기 식별자는 안 묻는다(이미 있으므로).
      readLine: fakeReadLine(['', '', '']),
    });
    assert(code === 0, 'I: 이미 있으면 정상 종료(질문 없이)');
    assert(!out.join('\n').includes('기기 식별자'), 'I: 이미 값이 있으면 기기 식별자를 묻지 않는다');
  });
  console.log('  testDeviceIdOnlyWhenMissing done');
}

/** J: 설치된 인스턴스가 없으면 대화형 질문 없이 바로 안내하고 실패(1). */
function testNotInstalled(): void {
  withRoot((root, home, vault, _name, daemonSrc) => {
    const { deps } = makeDeps(home, daemonSrc); // seedInstance 를 부르지 않음 = 미설치
    const out: string[] = [];
    const code = run(['config', vault], {
      cwd: root,
      out: (s) => out.push(s),
      deps,
      canReadStdin: () => true,
      readLine: () => {
        throw new Error('미설치면 질문을 시작하면 안 된다');
      },
    });
    assert(code === 1, 'J: 미설치는 종료코드 1');
    assert(out.join('\n').includes('설치된 daemon 이 없습니다'), 'J: 한국어 안내');
  });
  console.log('  testNotInstalled done');
}

testNoChanges();
testChangeDebounceApplied();
testDecline();
testNoStdinGuard();
testStdinEndsMidway();
testYesFlagSkipsQuestions();
testBackendNeedsModel();
testCustomBackend();
testDeviceIdOnlyWhenMissing();
testNotInstalled();

console.log(fail === 0 ? 'CLI CONFIG INTERACTIVE: 전부 통과' : `CLI CONFIG INTERACTIVE: ${fail}건 실패`);
if (fail > 0) process.exit(1);
