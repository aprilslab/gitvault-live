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
    user: 'jaei',
    home: '/home/jaei',
  });
  assert(sysUnit.includes('WantedBy=multi-user.target'), 'system 유닛은 multi-user.target');
  assert(unit.includes('WantedBy=default.target'), 'user 유닛은 default.target');

  // C1: system 유닛이 root 로 뜨면 vault(일반 사용자 소유) 에서 git 이 dubious ownership 으로 죽고
  // .git 이 root 소유가 된다 — User=/HOME= 은 이 모드의 존재 이유를 지키는 최소 조건이다.
  assert(sysUnit.includes('User=jaei'), 'system 유닛은 User= 로 실제 사용자 지정');
  assert(sysUnit.includes('Environment=HOME=/home/jaei'), 'system 유닛은 HOME 을 심는다');
  assert(sysUnit.includes('NoNewPrivileges=true'), 'system 유닛은 NoNewPrivileges 하드닝');
  assert(!unit.includes('User='), 'user 유닛(systemd --user)에는 User= 를 넣지 않는다');
  assert(!unit.includes('NoNewPrivileges'), 'user 유닛에는 하드닝 지시어를 넣지 않는다');
  assert(sysUnit.includes('Wants=network-online.target'), 'network-online 을 실제로 끌어온다');

  // user/home 가 없으면(테스트·구버전 호출) 잘못된 지시어를 만들지 않고 생략한다.
  const bare = systemdUnit({
    nodeProgram: '/usr/bin/node',
    daemonJs: '/opt/gitvault-live/daemon.js',
    envFileTemplate: '/etc/gitvault-live/%i.env',
    system: true,
  });
  assert(!bare.includes('User='), 'user 미지정 system 유닛은 빈 User= 를 쓰지 않는다');

  const envFile = envFileContent({ VAULT_PATH: '/home/me/v', DEVICE_ID: 'dev1' });
  assert(envFile === 'VAULT_PATH=/home/me/v\nDEVICE_ID=dev1\n', 'env 파일 포맷(끝 개행 포함)');

  // M3: 줄바꿈이 든 값(자유 입력 AI_COMMAND)은 systemd 가 거부하는 파일을 만든다 — 조용히 쓰지 말고 실패.
  let threw = '';
  try {
    envFileContent({ VAULT_PATH: '/home/me/v', AI_COMMAND: 'claude -p\nrm -rf /' });
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  }
  assert(threw.includes('AI_COMMAND'), '줄바꿈 값은 어떤 키인지 밝히며 예외');
  assert(threw.includes('줄바꿈'), '한국어 오류 메시지');

  let threwCr = '';
  try {
    envFileContent({ AI_MODEL: 'sonnet\r4.6' });
  } catch (e) {
    threwCr = e instanceof Error ? e.message : String(e);
  }
  assert(threwCr.includes('AI_MODEL'), 'CR(\\r) 도 거부');

  console.log('INSTALL UNITS OK');
}

main();
