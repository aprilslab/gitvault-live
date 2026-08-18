import { install, uninstall, configure } from '../../shared/install/manager';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

/**
 * `fail` 로 특정 명령만 실패시킬 수 있다(부분 문자열 매칭) — 실제 서비스를 건드리지 않고
 * "launchctl load 가 실패했다" 같은 상황을 재현하기 위한 장치.
 */
function makeDeps(
  platform: NodeJS.Platform,
  home: string,
  daemonSrc: string,
  opts?: { fail?: string; failOut?: string; nodeEnv?: Record<string, string> },
) {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      platform,
      home,
      nodeProgram: '/usr/bin/node',
      nodeEnv: opts?.nodeEnv,
      serviceUser: 'tester',
      daemonSrc,
      runner: {
        run: (cmd: string, args: string[]) => {
          calls.push([cmd, ...args]);
          const line = [cmd, ...args].join(' ');
          if (opts?.fail && line.includes(opts.fail)) {
            return { ok: false, out: opts.failOut ?? 'boom' };
          }
          return { ok: true, out: '' };
        },
      },
    },
  };
}

function testDarwin(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-mgr-darwin-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const daemonSrc = join(root, 'daemon.js');
    writeFileSync(daemonSrc, '// daemon');

    const vaultA = join(root, 'alpha');
    const vaultB = join(root, 'beta');
    mkdirSync(vaultA);
    mkdirSync(vaultB);

    // 설치 2개
    const { deps, calls } = makeDeps('darwin', home, daemonSrc);
    install({ deps, vaultPath: vaultA, mode: 'user' });
    install({ deps, vaultPath: vaultB, mode: 'user' });

    const plistA = join(home, 'Library', 'LaunchAgents', 'com.gitvault-live.alpha.plist');
    const sharedDaemon = join(home, 'Library', 'Application Support', 'gitvault-live', 'daemon.js');
    assert(existsSync(plistA), '설치 시 plist 생성');
    assert(existsSync(sharedDaemon), '설치 시 daemon.js 복사');
    assert(calls.some((c) => c[0] === 'launchctl' && c.includes('load')), 'launchctl load 호출');

    // [CRITICAL] 하나만 제거 — 공유 daemon.js 는 남아야 한다.
    // macOS 는 plist 경로 자체가 인스턴스별로 유일하므로(파일명에 alpha 가 들어감), servicePath 공유
    // 가드가 있어도 여기서 alpha 의 plist 는 항상 즉시 삭제된다 — beta 가 남아 있어도 영향받지 않는다.
    const log1 = uninstall({ deps, vaultPath: vaultA }).log;
    assert(!existsSync(plistA), 'alpha plist 삭제 — servicePath 가드가 macOS 동작을 바꾸지 않는다');
    assert(existsSync(sharedDaemon), 'beta 가 쓰는 중이므로 daemon.js 유지');
    assert(log1.some((l) => l.includes('유지')), '유지 사유를 로그로 알림');

    // 마지막 인스턴스 제거 — 이제 파일·디렉터리까지 정리
    uninstall({ deps, vaultPath: vaultB });
    assert(!existsSync(sharedDaemon), '마지막 인스턴스 제거 시 daemon.js 삭제');
    assert(
      !existsSync(join(home, 'Library', 'Application Support', 'gitvault-live')),
      '빈 디렉터리도 정리',
    );

    // 재설치는 이전 잔여물을 정리하고 진행한다
    const again = install({ deps, vaultPath: vaultA, mode: 'user' });
    assert(existsSync(plistA), '재설치 성공');
    assert(again.log.length > 0, '수행 내역을 로그로 반환');
    assert(again.ok === true, '명령이 다 성공하면 ok');

    // I1/C2: 서비스 env 에 보강 PATH 와 (Electron 폴백 시) ELECTRON_RUN_AS_NODE 가 실제로 들어가야 한다.
    const plistBody = readFileSync(plistA, 'utf8');
    assert(plistBody.includes('<key>PATH</key>'), 'I1: plist 에 PATH 를 심는다');
    assert(plistBody.includes('/opt/homebrew/bin'), 'I1: brew 경로 포함(git-lfs 탐색)');
    assert(plistBody.includes(`${home}/.local/bin`), 'I1: ~/.local/bin 포함(AI CLI 탐색)');
    assert(plistBody.includes('/usr/bin:'), 'I1: 표준 경로도 유지');

    const { deps: elDeps } = makeDeps('darwin', home, daemonSrc, {
      nodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
    install({ deps: elDeps, vaultPath: vaultA, mode: 'user' });
    const elBody = readFileSync(plistA, 'utf8');
    assert(
      elBody.includes('<key>ELECTRON_RUN_AS_NODE</key><string>1</string>'),
      'C2: Electron 을 node 로 쓸 때 ELECTRON_RUN_AS_NODE 가 서비스 env 에 들어간다',
    );

    // I2: launchctl load 가 실패하면 성공으로 끝내면 안 된다(daemon 이 안 도는데 설치 성공 표시).
    const { deps: badDeps } = makeDeps('darwin', home, daemonSrc, {
      fail: 'launchctl load',
      failOut: 'Load failed: 5: Input/output error',
    });
    const bad = install({ deps: badDeps, vaultPath: vaultA, mode: 'user' });
    assert(bad.ok === false, 'I2: launchctl load 실패 시 ok=false');
    assert(bad.log.some((l) => l.includes('launchctl load')), 'I2: 실패한 명령을 로그에 남긴다');
    assert(bad.log.some((l) => l.includes('Load failed')), 'I2: 명령 출력도 함께 남긴다');

    // unload 는 아직 로드 안 된 정상 상황에서도 실패한다 — 이건 실패로 치지 않는다.
    const { deps: unloadFail } = makeDeps('darwin', home, daemonSrc, { fail: 'launchctl unload' });
    const unloadFailResult = install({ deps: unloadFail, vaultPath: vaultA, mode: 'user' });
    assert(unloadFailResult.ok === true, 'I2: unload 실패는 최선노력이라 ok 를 떨어뜨리지 않는다');
    // R1: 그렇다고 조용히 삼키면 안 된다 — 진짜로 실패했을 때 로그에조차 안 남으면 daemon 이 안 멈춘 걸
    // 아무도 못 알아챈다. tolerate 든 아니든 실패는 항상 로그에 남아야 한다.
    assert(
      unloadFailResult.log.some((l) => l.includes('무시함') && l.includes('launchctl unload')),
      'R1: tolerate 된 실패도 로그에 남는다(ok 는 유지)',
    );

    // 미설치 vault 의 config/uninstall 은 성공이 아니다 — CLI 가 1 로 끝내야 한다.
    const vaultGhost = join(root, 'ghost');
    mkdirSync(vaultGhost);
    assert(configure({ deps, vaultPath: vaultGhost }).ok === false, 'I2: 미설치 config 는 ok=false');
    assert(uninstall({ deps, vaultPath: vaultGhost }).ok === false, 'I2: 미설치 uninstall 은 ok=false');

    uninstall({ deps, vaultPath: vaultA });
    console.log('INSTALL MANAGER (darwin) OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * [CRITICAL] Linux 는 systemd 유닛 템플릿(`gitvault-live@.service`)이 모드 전체에 하나뿐이라
 * 파일명에 인스턴스 이름이 없다 — macOS 의 plist 테스트로는 이 공유를 구조적으로 검증할 수 없다.
 * alpha·beta 둘 다 설치한 뒤 alpha 만 제거해도 beta 가 의존하는 유닛 템플릿·daemon.js 가 살아남는지,
 * 마지막 인스턴스를 지울 때만 둘 다 정리되는지 확인한다.
 */
function testLinux(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-mgr-linux-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const daemonSrc = join(root, 'daemon.js');
    writeFileSync(daemonSrc, '// daemon');

    const vaultA = join(root, 'alpha');
    const vaultB = join(root, 'beta');
    mkdirSync(vaultA);
    mkdirSync(vaultB);

    const { deps, calls } = makeDeps('linux', home, daemonSrc);
    install({ deps, vaultPath: vaultA, mode: 'user' });
    install({ deps, vaultPath: vaultB, mode: 'user' });

    const unitPath = join(home, '.config', 'systemd', 'user', 'gitvault-live@.service');
    const sharedDaemon = join(home, '.local', 'share', 'gitvault-live', 'daemon.js');
    const envA = join(home, '.config', 'gitvault-live', 'alpha.env');
    const envB = join(home, '.config', 'gitvault-live', 'beta.env');
    assert(existsSync(unitPath), '설치 시 (공유) 유닛 템플릿 생성');
    assert(existsSync(sharedDaemon), '설치 시 daemon.js 복사');
    assert(existsSync(envA) && existsSync(envB), '설치 시 인스턴스별 env 파일 생성');
    assert(
      calls.some((c) => c[0] === 'systemctl' && c.includes('daemon-reload')),
      '설치 시 daemon-reload 호출',
    );

    // I3: `enable --now` 는 이미 도는 유닛을 재시작하지 않는다 → config 로 바꾼 설정이 조용히
    // 반영 안 됐다. 반드시 restart 로 기동해야 한다.
    assert(
      calls.some((c) => c.join(' ') === 'systemctl --user restart gitvault-live@alpha'),
      'I3: 설치·설정 후 restart 로 기동',
    );
    assert(
      !calls.some((c) => c.includes('enable') && c.includes('--now')),
      'I3: enable --now 에 기동을 맡기지 않는다',
    );

    // I1: env 파일에도 보강 PATH 가 들어가야 한다(systemd 도 최소 PATH 로 띄운다).
    const envBody = readFileSync(envA, 'utf8');
    assert(/^PATH=.*\/opt\/homebrew\/bin/m.test(envBody), 'I1: env 파일에 보강 PATH');
    assert(envBody.endsWith('\n'), 'env 파일은 개행으로 끝난다');

    // I2: config 는 설치된 모드로 다시 심고 재시작한다 — 여기서도 restart 가 나가야 한다.
    const beforeConfig = calls.length;
    const cfg = configure({ deps, vaultPath: vaultA });
    assert(cfg.ok === true, 'config 성공');
    assert(
      calls.slice(beforeConfig).some((c) => c.join(' ') === 'systemctl --user restart gitvault-live@alpha'),
      'I3: config 도 restart 를 호출',
    );

    // I2: enable/restart 실패는 설치 실패다.
    const { deps: badDeps } = makeDeps('linux', home, daemonSrc, {
      fail: 'restart',
      failOut: 'Job for gitvault-live@alpha.service failed',
    });
    const bad = install({ deps: badDeps, vaultPath: vaultA, mode: 'user' });
    assert(bad.ok === false, 'I2: restart 실패 시 ok=false');
    assert(bad.log.some((l) => l.includes('restart')), 'I2: 실패 명령을 로그에 남긴다');
    assert(bad.log.some((l) => l.includes('Job for')), 'I2: systemctl 출력도 남긴다');

    // disable --now 실패(이미 멈춤)는 제거 실패가 아니다.
    const { deps: disableFail } = makeDeps('linux', home, daemonSrc, { fail: 'disable' });
    const disableFailResult = uninstall({ deps: disableFail, vaultPath: vaultA });
    assert(disableFailResult.ok === true, 'I2: disable 실패는 최선노력이라 제거를 실패로 만들지 않는다');
    // R1: disable 은 daemon 을 멈추는 명령이다 — 진짜로 실패했다면(권한 문제 등) 로그에 남아야
    // 사용자가 "제거됨" 을 보고도 옛 daemon 이 계속 도는 걸 알아챌 수 있다.
    assert(
      disableFailResult.log.some((l) => l.includes('무시함') && l.includes('disable')),
      'R1: tolerate 된 disable 실패도 로그에 남는다(ok 는 유지)',
    );
    install({ deps, vaultPath: vaultA, mode: 'user' }); // 뒤 시나리오를 위해 원복

    // [CRITICAL] 하나만 제거 — 공유 유닛 템플릿·daemon.js 는 beta 가 쓰는 중이므로 남아야 한다
    // R2: reload 호출을 uninstall 호출 자체에 귀속시키려면 그 직전 시점을 기준선으로 잡아야 한다 —
    // 절대 카운트(예: >=3)는 뒤에 이어지는 configure()/install() 호출들이 계속 쌓아 올려 임계값을
    // 항상 통과시켜버린다(재검토자가 manager.ts 의 uninstall daemon-reload 호출을 실제로 지워도 통과함을
    // 확인함). I3 에서 쓴 것과 같은 calls.slice(baseline) 기법으로 이 uninstall 호출 자체가
    // daemon-reload 를 냈는지를 검증한다.
    const beforeUninstall1 = calls.length;
    const log1 = uninstall({ deps, vaultPath: vaultA }).log;
    assert(!existsSync(envA), 'alpha env 파일 삭제');
    assert(existsSync(unitPath), 'beta 가 쓰는 중이므로 유닛 템플릿 유지');
    assert(existsSync(sharedDaemon), 'beta 가 쓰는 중이므로 daemon.js 유지');
    assert(log1.some((l) => l.includes('서비스') && l.includes('유지')), '유닛 템플릿 유지 사유를 로그로 알림');
    assert(log1.some((l) => l.includes('daemon.js') && l.includes('유지')), 'daemon.js 유지 사유를 로그로 알림');
    assert(
      log1.some((l) => l.includes('삭제') && l.includes('서비스')) === false,
      '유지될 때는 서비스 정의 삭제 로그를 남기지 않는다',
    );

    // Finding 3: 제거 후에도 daemon-reload 를 호출해야 한다(파일이 유지되더라도)
    assert(
      calls.slice(beforeUninstall1).some((c) => c[0] === 'systemctl' && c.includes('daemon-reload')),
      '제거 후에도 daemon-reload 호출',
    );

    // 마지막 인스턴스 제거 — 이제 유닛 템플릿·daemon.js·디렉터리까지 정리
    const log2 = uninstall({ deps, vaultPath: vaultB }).log;
    assert(!existsSync(unitPath), '마지막 인스턴스 제거 시 유닛 템플릿 삭제');
    assert(!existsSync(sharedDaemon), '마지막 인스턴스 제거 시 daemon.js 삭제');
    assert(
      !existsSync(join(home, '.local', 'share', 'gitvault-live')),
      '빈 디렉터리도 정리',
    );
    assert(log2.some((l) => l.includes('서비스 정의 삭제')), '마지막 인스턴스는 유닛 템플릿 삭제 로그를 남긴다');

    console.log('INSTALL MANAGER (linux) OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * D1 회귀: configure() 는 daemon.js 원본이 없어도(=deps.daemonSrc 가 존재하지 않는 경로여도)
 * 성공해야 한다 — 이미 설치된 daemon.js 를 재사용하고 복사를 시도하지 않는다는 뜻이다. 복사를
 * 시도했다면 존재하지 않는 경로라 copyFileSync 가 ENOENT 로 던졌을 것이므로, 예외 없이 성공하는
 * 것 자체가 "복사 안 함"의 증거다. 그래도 서비스 정의는 다시 쓰고 재시작해야 한다(설정 재적용은
 * 진짜로 일어나야 하니까).
 */
function testConfigureWithoutDaemonSrc(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-mgr-noSrc-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const daemonSrc = join(root, 'daemon.js');
    writeFileSync(daemonSrc, '// daemon');
    const vault = join(root, 'vault');
    mkdirSync(vault);

    // 정상 daemonSrc 로 먼저 설치해 둔다(설치 자체는 이 테스트 범위 밖).
    const { deps } = makeDeps('linux', home, daemonSrc);
    install({ deps, vaultPath: vault, mode: 'user' });

    const daemonJsPath = join(home, '.local', 'share', 'gitvault-live', 'daemon.js');
    const before = readFileSync(daemonJsPath, 'utf8');

    // daemonSrc 를 존재하지 않는 경로로 바꾼 deps 로 configure() 를 부른다.
    const missingSrc = join(root, 'does-not-exist.js');
    const { deps: noSrcDeps, calls } = makeDeps('linux', home, missingSrc);
    const res = configure({ deps: noSrcDeps, vaultPath: vault });

    assert(res.ok === true, 'D1: daemon.js 원본이 없어도 configure() 성공');
    assert(!res.log.some((l) => l.includes('daemon.js 설치')), 'D1: daemon.js 복사 로그가 없다(복사 안 함)');
    assert(readFileSync(daemonJsPath, 'utf8') === before, 'D1: 설치된 daemon.js 내용이 그대로 유지된다');
    assert(
      calls.some((c) => c.join(' ') === 'systemctl --user restart gitvault-live@vault'),
      'D1: 그래도 서비스 정의는 다시 쓰고 재시작한다',
    );

    console.log('CONFIGURE WITHOUT DAEMON SRC OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main(): void {
  testDarwin();
  testLinux();
  testConfigureWithoutDaemonSrc();
  console.log('INSTALL MANAGER OK');
}

main();
