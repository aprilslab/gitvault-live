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

    console.log('INSTALL INVENTORY OK');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

main();
