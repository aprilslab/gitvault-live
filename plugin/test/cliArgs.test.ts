import { fallbackNodeEnv, parseArgs, run } from '../../daemon/src/cli';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

/**
 * run() 을 실 서비스(launchctl/systemctl) 건드리지 않고 검증하기 위한 가짜 deps.
 * daemonSrc 는 기본적으로 빈 문자열 — GITVAULT_DAEMON_SRC 가 없는 터미널 wrapper 상황을 흉내낸다.
 */
function makeDeps(home: string, daemonSrc = '') {
  return {
    platform: 'linux' as NodeJS.Platform,
    home,
    nodeProgram: '/usr/bin/node',
    daemonSrc,
    runner: { run: (_cmd: string, _args: string[]) => ({ ok: true, out: '' }) },
  };
}

function main(): void {
  const a = parseArgs(['install', '/v/sue'], '/cwd');
  assert(a.command === 'install' && a.vaultPath === '/v/sue' && a.mode === 'user', 'install 기본은 user 모드');

  const b = parseArgs(['install', '/v/sue', '--system'], '/cwd');
  assert(b.mode === 'system', '--system 플래그');

  const c = parseArgs(['status'], '/cwd');
  assert(c.command === 'status' && c.vaultPath === '', 'status 는 vault 없이 전체 조회');

  const d = parseArgs(['config'], '/cwd');
  assert(d.vaultPath === '/cwd', 'vault 생략 시 cwd 사용');

  const e = parseArgs(['uninstall', '/v/sue', '--purge'], '/cwd');
  assert(e.purge === true, '--purge 플래그');

  const f = parseArgs(['logs', '/v/sue', '-f'], '/cwd');
  assert(f.follow === true, '-f 플래그');

  const g = parseArgs(['bogus'], '/cwd');
  assert(!!g.error, '알 수 없는 명령은 error');

  const h = parseArgs([], '/cwd');
  assert(!!h.error, '명령 없으면 error(사용법 출력)');

  const i = parseArgs(['install', '/v/sue', '--remote', 'https://example.com/r.git', '--device', 'srv-1', '--debounce', '500'], '/cwd');
  assert(i.remote === 'https://example.com/r.git', '--remote 파싱');
  assert(i.deviceId === 'srv-1', '--device 파싱');
  assert(i.debounceMs === 500, '--debounce 파싱');

  const j = parseArgs(['install', '/v/sue'], '/cwd');
  assert(j.remote === undefined, '--remote 없으면 undefined');
  assert(j.deviceId === undefined, '--device 없으면 undefined');
  assert(j.debounceMs === undefined, '--debounce 없으면 undefined');

  const k = parseArgs(['install', '/v/sue', '--debounce', 'abc'], '/cwd');
  assert(k.debounceMs === undefined, '--debounce 값이 숫자가 아니면 크래시 없이 무시');

  const l = parseArgs(['install', '/v/sue', '--system', '--remote', 'https://example.com/r.git', '--device', 'srv-1'], '/cwd');
  assert(l.mode === 'system' && l.remote === 'https://example.com/r.git' && l.deviceId === 'srv-1', '--system 과 조합');

  const m = parseArgs(['install', '--remote', 'https://example.com/r.git', '--device', 'srv-1'], '/cwd');
  assert(m.vaultPath === '/cwd' && m.remote === 'https://example.com/r.git' && m.deviceId === 'srv-1', 'vault 생략(위치인자 없음) 과 조합');

  // Finding 1: 값이 빠진 옵션이 다음 토큰(다른 플래그·위치인자)을 삼키면 안 된다 — 사용법 오류로 처리.
  const n = parseArgs(['install', '--remote', '--device', 'srv-1'], '/cwd');
  assert(!!n.error, '--remote 뒤에 다른 플래그가 오면(값 없음) 사용법 오류');
  assert(n.remote === undefined, '값 없는 --remote 는 다음 플래그를 값으로 삼키지 않음');
  assert(n.vaultPath !== 'srv-1', 'vaultPath 가 삼켜진 --device 값(srv-1)으로 오염되지 않음');

  const o = parseArgs(['install', '/v/sue', '--remote'], '/cwd');
  assert(!!o.error, '--remote 가 마지막 인자로 값 없이 오면 사용법 오류');

  const p = parseArgs(['install', '/v/sue', '--device'], '/cwd');
  assert(!!p.error, '--device 가 값 없이 오면 사용법 오류');

  const q = parseArgs(['install', '/v/sue', '--debounce'], '/cwd');
  assert(!!q.error, '--debounce 가 값 없이 오면 사용법 오류');

  // Finding 2 (parse 단계): --debounce 0 은 falsy 라고 버려지면 안 되고 0 으로 파싱돼야 한다.
  // (env.ts 의 deriveEnv 가 DEBOUNCE_MS=0 을 실제로 내보내는지는 shared/install/env.ts 쪽 변경이
  // 필요해 이번 두-파일 범위 밖 — parseArgs 레벨의 정확성만 여기서 검증한다.)
  const r = parseArgs(['install', '/v/sue', '--debounce', '0'], '/cwd');
  assert(r.debounceMs === 0, '--debounce 0 은 debounceMs === 0 으로 파싱됨(undefined 아님)');

  // I5: 모르는 옵션을 조용히 버리면 `--sytem` 오타가 USER 모드 설치로 진행되고, 그 설치의
  // '반대 모드 정리' 가 멀쩡히 돌던 system 설치를 지운다 — 사용법 오류로 막는다.
  const s = parseArgs(['install', '/v/sue', '--sytem'], '/cwd');
  assert(!!s.error, 'I5: 알 수 없는 옵션은 error');
  assert(s.error!.includes('--sytem'), 'I5: 문제의 토큰을 그대로 알려준다');
  assert(s.error!.includes('알 수 없는 옵션'), 'I5: 한국어 안내');
  assert(s.mode === 'user', 'I5: 오타가 system 모드로 해석되지 않는다');

  const t = parseArgs(['uninstall', '/v/sue', '-x'], '/cwd');
  assert(!!t.error && t.error.includes('-x'), 'I5: 짧은 미지원 플래그도 거부');

  const u = parseArgs(['status', '--all'], '/cwd');
  assert(!!u.error, 'I5: 존재하지 않는 옵션은 명령과 무관하게 거부');

  const v = parseArgs(['status', '/v/sue', '--json'], '/cwd');
  assert(v.json === true, '--json 플래그 파싱');
  assert(!v.error, '--json 은 알려진 옵션 — 사용법 오류 아님');
  const w = parseArgs(['status'], '/cwd');
  assert(w.json === false, '--json 없으면 기본 false');

  // C2: Electron 폴백일 때만 ELECTRON_RUN_AS_NODE 를 심는다(진짜 node 에는 불필요).
  assert(
    fallbackNodeEnv({ isElectron: true }).ELECTRON_RUN_AS_NODE === '1',
    'C2: Electron 폴백이면 ELECTRON_RUN_AS_NODE=1',
  );
  assert(
    Object.keys(fallbackNodeEnv({ isElectron: false })).length === 0,
    'C2: 일반 node 면 추가 env 없음',
  );

  console.log('CLI ARGS OK');
}

/**
 * 실 결함 재현: install.sh 가 심는 터미널 wrapper 는 GITVAULT_DAEMON_SRC 를 세팅하지 않는다.
 * uninstall/status/logs/config 는 daemon.js 원본이 필요 없으므로 이 값 없이도 동작해야 하고,
 * install 만 실제로 daemon.js 를 복사하므로 여전히 한국어 오류로 깔끔하게 실패해야 한다.
 * (D1: config 는 예전엔 install() 을 그대로 호출해 daemonSrc 를 요구했지만, 이제 configure() 가
 * 이미 설치된 daemon.js 를 재사용하고 복사하지 않으므로 이 게이트를 안 탄다.)
 */
function testRunDaemonSrcGate(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cli-run-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const vault = join(root, 'vault');
    mkdirSync(vault);

    const savedEnv = process.env.GITVAULT_DAEMON_SRC;
    delete process.env.GITVAULT_DAEMON_SRC;
    try {
      // status: 설치된 것이 없어도 daemonSrc 관련 오류 없이 표(또는 빈 안내)를 출력해야 한다.
      {
        const out: string[] = [];
        const code = run(['status'], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
        assert(code === 0, 'status 는 GITVAULT_DAEMON_SRC 없이도 성공 종료');
        assert(!out.join('\n').includes('daemon.js 원본을 찾을 수 없습니다'), 'status 는 daemonSrc 오류를 내지 않음');
      }

      // logs: daemonSrc 오류가 아니라 "로그 파일이 없습니다" 로 실패해야 한다(daemonSrc 게이트를 안 탐).
      {
        const out: string[] = [];
        const code = run(['logs', vault], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
        assert(code === 1, 'logs 는 로그 파일이 없으면 실패 종료(그러나 daemonSrc 때문은 아님)');
        assert(!out.join('\n').includes('daemon.js 원본을 찾을 수 없습니다'), 'logs 는 daemonSrc 오류를 내지 않음');
      }

      // uninstall: daemonSrc 게이트를 타지 않는다. 다만 지울 대상이 없으면 그건 실행 실패(1)다 —
      // 스펙의 "실행 실패 1" 대로, 아무것도 못 지웠는데 0 으로 끝나면 스크립트가 성공으로 오해한다.
      {
        const out: string[] = [];
        const code = run(['uninstall', vault], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
        assert(!out.join('\n').includes('daemon.js 원본을 찾을 수 없습니다'), 'uninstall 은 daemonSrc 오류를 내지 않음');
        assert(out.join('\n').includes('설치된 daemon 이 없습니다'), 'uninstall 은 미설치를 한국어로 안내');
        assert(code === 1, 'I2: 미설치 uninstall 은 1 로 끝난다(0 이 아님)');
      }

      // install: daemon.js 를 실제로 복사해야 하므로 daemonSrc 가 없으면 여전히 깔끔하게 실패해야 한다.
      {
        const out: string[] = [];
        const code = run(['install', vault], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
        assert(code === 1, 'install 은 GITVAULT_DAEMON_SRC 없으면 실패 종료');
        assert(out.join('\n').includes('daemon.js 원본을 찾을 수 없습니다'), 'install 은 한국어 오류로 실패');
      }

      // config: configure() 는 이미 설치된 daemon.js 를 재사용하고 복사하지 않으므로 daemonSrc 가
      // 필요 없다 — daemonSrc 오류 없이 진짜 로직(미설치 안내)까지 도달해야 한다. --yes 로 대화형
      // 경로(표준입력 대기)를 피해 결정적으로 검증한다.
      {
        const out: string[] = [];
        const code = run(['config', vault, '--yes'], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
        assert(!out.join('\n').includes('daemon.js 원본을 찾을 수 없습니다'), 'D1: config 는 daemonSrc 오류를 내지 않음');
        assert(out.join('\n').includes('설치된 daemon 이 없습니다'), 'D1: config 는 미설치를 한국어로 안내(실제 로직에 도달)');
        assert(code === 1, 'D1: 미설치 config 는 1 로 끝난다(daemonSrc 때문이 아니라 미설치라서)');
      }
    } finally {
      if (savedEnv === undefined) delete process.env.GITVAULT_DAEMON_SRC;
      else process.env.GITVAULT_DAEMON_SRC = savedEnv;
    }

    console.log('CLI RUN daemonSrc GATE OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 종료코드 계약 검증 (docs/CLI.md: 성공 0, 사용법 오류 2, 실행 실패 1).
 * 스크립트·플러그인이 이 코드로만 성패를 판단하므로, 여기가 거짓말하면 실패가 조용히 묻힌다.
 */
function testRunExitCodes(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cli-exit-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const vault = join(root, 'vault');
    mkdirSync(vault);
    const daemonSrc = join(root, 'daemon.js');
    writeFileSync(daemonSrc, '// daemon');

    // I5: 오타 옵션은 사용법 오류(2) — 조용히 무시하고 설치가 진행되면 안 된다.
    {
      const out: string[] = [];
      const code = run(['install', vault, '--sytem'], {
        cwd: root,
        out: (s) => out.push(s),
        deps: makeDeps(home, daemonSrc),
      });
      assert(code === 2, 'I5: 알 수 없는 옵션은 종료코드 2');
      assert(out.join('\n').includes('--sytem'), 'I5: 어떤 토큰이 문제인지 출력');
      assert(!out.join('\n').includes('서비스 등록'), 'I5: 설치가 진행되지 않는다');
    }

    // 인자 없이 부르면 사용법만 보여주고 0 (기존 동작 유지).
    {
      const out: string[] = [];
      const code = run([], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home, daemonSrc) });
      assert(code === 0, '인자 없는 호출은 사용법 안내 후 0');
    }

    // 알 수 없는 명령도 사용법 오류(2).
    {
      const out: string[] = [];
      const code = run(['bogus'], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home, daemonSrc) });
      assert(code === 2, '알 수 없는 명령은 종료코드 2');
    }

    // I2: 서비스 기동이 실패했는데 0 으로 끝내면 "설치됐는데 안 도는" 상태가 그대로 성공으로 보인다.
    {
      const out: string[] = [];
      const failing = {
        ...makeDeps(home, daemonSrc),
        runner: {
          run: (cmd: string, args: string[]) => ({
            ok: !args.includes('restart'),
            out: args.includes('restart') ? 'Job for gitvault-live@vault.service failed' : '',
          }),
        },
      };
      const code = run(['install', vault], { cwd: root, out: (s) => out.push(s), deps: failing });
      assert(code === 1, 'I2: 서비스 기동 실패 시 종료코드 1');
      assert(out.join('\n').includes('명령 실패'), 'I2: 실패한 명령을 출력에 남긴다');
      assert(out.join('\n').includes('Job for'), 'I2: 명령 출력도 함께 보여준다');
    }

    console.log('CLI RUN EXIT CODE OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * `status --json`: 플러그인 UI(daemonStateForVault)가 파싱할 수 있는 유효한 JSON 이어야 하고,
 * 기본(사람이 읽는 표) 출력은 그대로 유지돼야 한다 — 둘 다 같은 listInstances() 를 쓰지만
 * 표현 형식만 갈린다.
 */
function testStatusJson(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-cli-json-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);

    // 설치된 게 없어도 --json 은 항상 파싱 가능한 배열이어야 한다(플러그인이 크래시하지 않게).
    {
      const out: string[] = [];
      const code = run(['status', '--json'], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
      assert(code === 0, 'status --json 은 설치된 게 없어도 0 으로 끝난다');
      const parsed = JSON.parse(out.join('\n'));
      assert(Array.isArray(parsed) && parsed.length === 0, 'status --json 은 빈 배열을 유효한 JSON 으로 출력');
    }

    // --json 이 없으면 여전히 사람이 읽는 문구(표 또는 안내)를 낸다 — JSON 이 기본을 밀어내지 않는다.
    {
      const out: string[] = [];
      run(['status'], { cwd: root, out: (s) => out.push(s), deps: makeDeps(home) });
      assert(out.join('\n').includes('설치된 daemon 이 없습니다'), 'status(기본) 는 여전히 사람이 읽는 안내');
      assert(!out.join('\n').trim().startsWith('['), 'status(기본) 출력은 JSON 배열로 시작하지 않는다');
    }

    console.log('CLI STATUS --json OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
testRunDaemonSrcGate();
testRunExitCodes();
testStatusJson();
