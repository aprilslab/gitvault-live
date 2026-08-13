import { instanceName, resolvePaths } from '../../shared/install/paths';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  // 인스턴스 이름 — 기존 설치와 맞물려야 한다
  assert(instanceName('/Users/me/Personal/sue') === 'sue', '경로 마지막 세그먼트');
  assert(instanceName('/Users/me/.claude/skills') === 'skills', '숨김 디렉터리 부모도 동일');
  assert(instanceName('/Users/me/My Vault/') === 'my-vault', '공백·대문자 → slug, 끝 슬래시 무시');
  assert(instanceName('/') === 'vault', '이름 없으면 vault 로 폴백');

  // macOS user 모드
  const mac = resolvePaths({ mode: 'user', platform: 'darwin', name: 'sue', home: '/Users/me' });
  assert(mac.daemonJs === '/Users/me/Library/Application Support/gitvault-live/daemon.js', 'mac user daemon.js');
  assert(mac.servicePath === '/Users/me/Library/LaunchAgents/com.gitvault-live.sue.plist', 'mac plist 경로');
  assert(mac.label === 'com.gitvault-live.sue', 'mac label');
  assert(mac.envFile === null, 'mac 은 env 파일을 쓰지 않는다');
  assert(mac.logFile === '/tmp/ogs-daemon-sue.log', 'mac 로그 경로');

  // Linux user 모드
  const lin = resolvePaths({ mode: 'user', platform: 'linux', name: 'sue', home: '/home/me' });
  assert(lin.daemonJs === '/home/me/.local/share/gitvault-live/daemon.js', 'linux user daemon.js');
  assert(lin.servicePath === '/home/me/.config/systemd/user/gitvault-live@.service', 'linux user 유닛');
  assert(lin.envFile === '/home/me/.config/gitvault-live/sue.env', 'linux env 파일');

  // system 모드 — 두 플랫폼 모두 /opt
  const macSys = resolvePaths({ mode: 'system', platform: 'darwin', name: 'sue', home: '/Users/me' });
  assert(macSys.daemonJs === '/opt/gitvault-live/daemon.js', 'mac system daemon.js 는 /opt');
  const linSys = resolvePaths({ mode: 'system', platform: 'linux', name: 'sue', home: '/home/me' });
  assert(linSys.daemonJs === '/opt/gitvault-live/daemon.js', 'linux system daemon.js 는 /opt');
  assert(linSys.servicePath === '/etc/systemd/system/gitvault-live@.service', 'linux system 유닛');
  assert(linSys.envFile === '/etc/gitvault-live/sue.env', 'linux system env 파일');

  console.log('INSTALL PATHS OK');
}

main();
