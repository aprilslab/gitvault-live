import { formatStatusTable, listInstances } from '../../shared/install/inventory';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function plistFor(vault: string, ai?: string): string {
  const aiXml = ai ? `    <key>AI_COMMIT</key><string>1</string>\n    <key>AI_BACKEND</key><string>${ai}</string>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>EnvironmentVariables</key><dict>
    <key>VAULT_PATH</key><string>${vault}</string>
${aiXml}  </dict>
</dict></plist>
`;
}

function main(): void {
  const home = mkdtempSync(join(tmpdir(), 'ogs-inv-'));
  try {
    const agents = join(home, 'Library', 'LaunchAgents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'com.gitvault-live.sue.plist'), plistFor('/Users/me/Personal/sue', 'claude'));
    writeFileSync(join(agents, 'com.gitvault-live.wiki.plist'), plistFor('/Users/me/wiki'));
    writeFileSync(join(agents, 'com.other.app.plist'), '<plist/>'); // 무관한 파일

    const runner = {
      run: (_cmd: string, _args: string[]) => ({ ok: true, out: '123\t0\tcom.gitvault-live.sue\n' }),
    };
    const list = listInstances({ platform: 'darwin', home, runner });

    assert(list.length === 2, '자기 plist 2개만 잡음(무관 파일 제외)');
    const sue = list.find((i) => i.name === 'sue')!;
    assert(sue.vaultPath === '/Users/me/Personal/sue', 'plist 에서 VAULT_PATH 추출');
    assert(sue.mode === 'user', 'LaunchAgents 는 user 모드');
    assert(sue.running === true, 'launchctl 목록에 있으면 실행 중');
    assert(sue.ai === 'claude', 'AI 백엔드 표시');
    const wiki = list.find((i) => i.name === 'wiki')!;
    assert(wiki.running === false, 'launchctl 목록에 없으면 멈춤');
    assert(wiki.ai === '꺼짐', 'AI 없으면 꺼짐');

    const table = formatStatusTable(list);
    assert(table.includes('sue') && table.includes('claude'), '표에 인스턴스와 AI 표시');
    assert(table.split('\n')[0].includes('인스턴스'), '헤더 행 존재');

    assert(formatStatusTable([]).includes('설치된 daemon 이 없습니다'), '빈 목록 안내');

    // Finding 1: 접두사 충돌 테스트 — sue 와 sue-work 두 plist, runner 는 sue-work 만 실행 중
    const home2 = mkdtempSync(join(tmpdir(), 'ogs-inv2-'));
    try {
      const agents2 = join(home2, 'Library', 'LaunchAgents');
      mkdirSync(agents2, { recursive: true });
      writeFileSync(join(agents2, 'com.gitvault-live.sue.plist'), plistFor('/Users/me/sue'));
      writeFileSync(join(agents2, 'com.gitvault-live.sue-work.plist'), plistFor('/Users/me/sue-work'));
      const runner2 = {
        run: (_cmd: string, _args: string[]) => ({ ok: true, out: '123\t0\tcom.gitvault-live.sue-work\n' }),
      };
      const list2 = listInstances({ platform: 'darwin', home: home2, runner: runner2 });
      const suePrefix = list2.find((i) => i.name === 'sue')!;
      const sueWork = list2.find((i) => i.name === 'sue-work')!;
      assert(suePrefix.running === false, '접두사 충돌: sue 는 멈춤');
      assert(sueWork.running === true, '접두사 충돌: sue-work 는 실행 중');
    } finally {
      rmSync(home2, { recursive: true, force: true });
    }

    // Finding 2: XML 이스케이프 테스트 — VAULT_PATH 에 &amp; 들어간 plist
    const home3 = mkdtempSync(join(tmpdir(), 'ogs-inv3-'));
    try {
      const agents3 = join(home3, 'Library', 'LaunchAgents');
      mkdirSync(agents3, { recursive: true });
      const plistWithEscape = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>EnvironmentVariables</key><dict>
    <key>VAULT_PATH</key><string>/Users/me/notes&amp;backup</string>
    <key>AI_COMMIT</key><string>1</string>
    <key>AI_BACKEND</key><string>claude&lt;test&gt;</string>
  </dict>
</dict></plist>
`;
      writeFileSync(join(agents3, 'com.gitvault-live.escaped.plist'), plistWithEscape);
      const runner3 = {
        run: (_cmd: string, _args: string[]) => ({ ok: true, out: '123\t0\tcom.gitvault-live.escaped\n' }),
      };
      const list3 = listInstances({ platform: 'darwin', home: home3, runner: runner3 });
      const escaped = list3.find((i) => i.name === 'escaped')!;
      assert(escaped.vaultPath === '/Users/me/notes&backup', '이스케이프된 VAULT_PATH 복원');
      assert(escaped.ai === 'claude<test>', '이스케이프된 AI_BACKEND 복원');
    } finally {
      rmSync(home3, { recursive: true, force: true });
    }

    // Finding 3: 디렉터리 읽기 불가 시에도 다른 인스턴스 정상 반환 — 존재하지 않는 디렉터리 혼합
    const home4 = mkdtempSync(join(tmpdir(), 'ogs-inv4-'));
    try {
      const agents4 = join(home4, 'Library', 'LaunchAgents');
      mkdirSync(agents4, { recursive: true });
      writeFileSync(join(agents4, 'com.gitvault-live.good.plist'), plistFor('/Users/me/good'));
      // 시스템 디렉터리는 존재하지 않음 — readdirSync 스킵되어야 함
      const runner4 = {
        run: (_cmd: string, _args: string[]) => ({ ok: true, out: '123\t0\tcom.gitvault-live.good\n' }),
      };
      const list4 = listInstances({ platform: 'darwin', home: home4, runner: runner4 });
      assert(list4.length === 1, '존재하지 않는 디렉터리 무시, good 인스턴스 반환');
      assert(list4[0].name === 'good', 'good 인스턴스 정상 반환');
    } finally {
      rmSync(home4, { recursive: true, force: true });
    }

    console.log('INSTALL INVENTORY (darwin) OK');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Linux 인벤토리 경로 직접 검증 (지금까지 테스트가 없어 M4 를 못 잡았다).
 *
 * 핵심은 실행 여부다 — 예전 구현은 `systemctl list-units --all` 출력에 이름이 있으면 '실행 중' 으로
 * 봤는데, 그 목록에는 **로드만 되고 멈춘 유닛도 들어간다** → 멈춘 daemon 을 실행 중으로 보고했다.
 * `status` 는 "내 vault 가 동기화되고 있나?" 에 답하는 유일한 화면이라 이 오보가 가장 위험하다.
 */
function testLinux(): void {
  const home = mkdtempSync(join(tmpdir(), 'ogs-inv-linux-'));
  try {
    const cfg = join(home, '.config', 'gitvault-live');
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'sue.env'), 'VAULT_PATH=/home/me/sue\nAI_COMMIT=1\nAI_BACKEND=claude\n');
    // wiki 는 유닛이 로드는 돼 있지만 멈춘 상태 (list-units --all 에는 잡히는 그 케이스)
    writeFileSync(join(cfg, 'wiki.env'), 'VAULT_PATH=/home/me/wiki\nDEVICE_ID=box-wiki\n');

    const calls: string[][] = [];
    const runner = {
      run: (cmd: string, args: string[]) => {
        calls.push([cmd, ...args]);
        // 옛 구현이 쓰던 list-units 출력을 흉내낸다 — 멈춘 wiki 도 목록에는 들어간다.
        if (args.includes('list-units')) {
          return {
            ok: true,
            out: 'gitvault-live@sue.service loaded active running\ngitvault-live@wiki.service loaded inactive dead\n',
          };
        }
        const active = args.includes('gitvault-live@sue.service');
        return { ok: active, out: active ? 'active\n' : 'inactive\n' };
      },
    };

    // system 모드 소스는 실제 `/etc/gitvault-live` 라 이 기기 상태에 좌우된다 → user 모드만 본다.
    const list = listInstances({ platform: 'linux', home, runner }).filter((i) => i.mode === 'user');
    assert(list.length === 2, 'env 파일 2개를 인스턴스로 인식');

    const sue = list.find((i) => i.name === 'sue')!;
    assert(sue.vaultPath === '/home/me/sue', 'env 파일에서 VAULT_PATH 추출');
    assert(sue.mode === 'user', '~/.config/gitvault-live 는 user 모드');
    assert(sue.ai === 'claude', 'AI 백엔드 표시');
    assert(sue.servicePath.includes('.config/systemd/user'), 'user 유닛 경로');
    assert(sue.running === true, 'is-active 가 active 면 실행 중');

    const wiki = list.find((i) => i.name === 'wiki')!;
    assert(wiki.ai === '꺼짐', 'AI 없으면 꺼짐');
    assert(
      wiki.running === false,
      'M4: 로드됐지만 멈춘 유닛을 실행 중으로 보고하지 않는다(list-units 오탐)',
    );

    // 인스턴스별로 정확한 스코프의 is-active 를 물어야 한다.
    assert(
      calls.some(
        (c) => c.join(' ') === 'systemctl --user is-active gitvault-live@sue.service',
      ),
      'user 모드는 --user 스코프로 is-active 조회',
    );
    assert(
      calls.some(
        (c) => c.join(' ') === 'systemctl --user is-active gitvault-live@wiki.service',
      ),
      '인스턴스마다 개별 조회',
    );
    assert(!calls.some((c) => c.includes('list-units')), 'list-units 로 판정하지 않는다');

    console.log('INSTALL INVENTORY (linux) OK');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

main();
testLinux();
console.log('INSTALL INVENTORY OK');
