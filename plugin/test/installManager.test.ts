import { install, uninstall } from '../../shared/install/manager';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function makeDeps(home: string, daemonSrc: string) {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      platform: 'darwin' as NodeJS.Platform,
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

function main(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-mgr-'));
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
    const { deps, calls } = makeDeps(home, daemonSrc);
    install({ deps, vaultPath: vaultA, mode: 'user' });
    install({ deps, vaultPath: vaultB, mode: 'user' });

    const plistA = join(home, 'Library', 'LaunchAgents', 'com.gitvault-live.alpha.plist');
    const sharedDaemon = join(home, 'Library', 'Application Support', 'gitvault-live', 'daemon.js');
    assert(existsSync(plistA), '설치 시 plist 생성');
    assert(existsSync(sharedDaemon), '설치 시 daemon.js 복사');
    assert(calls.some((c) => c[0] === 'launchctl' && c.includes('load')), 'launchctl load 호출');

    // [CRITICAL] 하나만 제거 — 공유 daemon.js 는 남아야 한다
    const log1 = uninstall({ deps, vaultPath: vaultA });
    assert(!existsSync(plistA), 'alpha plist 삭제');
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

    console.log('INSTALL MANAGER OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
