import { install, uninstall } from '../../shared/install/manager';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function makeDeps(platform: NodeJS.Platform, home: string, daemonSrc: string) {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      platform,
      home,
      nodeProgram: '/usr/bin/node',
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
    const log1 = uninstall({ deps, vaultPath: vaultA });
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
    assert(again.length > 0, '수행 내역을 로그로 반환');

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

    // [CRITICAL] 하나만 제거 — 공유 유닛 템플릿·daemon.js 는 beta 가 쓰는 중이므로 남아야 한다
    const log1 = uninstall({ deps, vaultPath: vaultA });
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
    const reloadCallsAfterFirstRemove = calls.filter(
      (c) => c[0] === 'systemctl' && c.includes('daemon-reload'),
    ).length;
    assert(reloadCallsAfterFirstRemove >= 3, '제거 후에도 daemon-reload 호출');

    // 마지막 인스턴스 제거 — 이제 유닛 템플릿·daemon.js·디렉터리까지 정리
    const log2 = uninstall({ deps, vaultPath: vaultB });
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

function main(): void {
  testDarwin();
  testLinux();
  console.log('INSTALL MANAGER OK');
}

main();
