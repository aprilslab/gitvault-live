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

    console.log('INSTALL INVENTORY OK');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

main();
