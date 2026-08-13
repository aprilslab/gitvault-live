import { darwinPlist, envFileContent, systemdUnit } from '../../shared/install/units';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  const plist = darwinPlist({
    label: 'com.gitvault-live.sue',
    nodeProgram: '/opt/homebrew/bin/node',
    daemonJs: '/Users/me/Library/Application Support/gitvault-live/daemon.js',
    env: { VAULT_PATH: '/Users/me/A & B', DEVICE_ID: 'dev1' },
    logFile: '/tmp/ogs-daemon-sue.log',
  });
  assert(plist.includes('<key>Label</key><string>com.gitvault-live.sue</string>'), 'label 포함');
  assert(plist.includes('A &amp; B'), 'XML 이스케이프 — & 가 &amp; 로');
  assert(!plist.includes('A & B'), '원문 & 가 남지 않음');
  assert(plist.includes('<key>RunAtLoad</key><true/>'), 'RunAtLoad');
  assert(plist.includes('/tmp/ogs-daemon-sue.log'), '로그 경로');

  const unit = systemdUnit({
    nodeProgram: '/usr/bin/node',
    daemonJs: '/home/me/.local/share/gitvault-live/daemon.js',
    envFileTemplate: '%h/.config/gitvault-live/%i.env',
    system: false,
  });
  assert(unit.includes('ExecStart=/usr/bin/node /home/me/.local/share/gitvault-live/daemon.js'), 'ExecStart');
  assert(unit.includes('EnvironmentFile=%h/.config/gitvault-live/%i.env'), 'EnvironmentFile 템플릿');
  assert(unit.includes('Restart=always'), '재시작 정책');

  const sysUnit = systemdUnit({
    nodeProgram: '/usr/bin/node',
    daemonJs: '/opt/gitvault-live/daemon.js',
    envFileTemplate: '/etc/gitvault-live/%i.env',
    system: true,
  });
  assert(sysUnit.includes('WantedBy=multi-user.target'), 'system 유닛은 multi-user.target');
  assert(unit.includes('WantedBy=default.target'), 'user 유닛은 default.target');

  const envFile = envFileContent({ VAULT_PATH: '/home/me/v', DEVICE_ID: 'dev1' });
  assert(envFile === 'VAULT_PATH=/home/me/v\nDEVICE_ID=dev1\n', 'env 파일 포맷(끝 개행 포함)');

  console.log('INSTALL UNITS OK');
}

main();
