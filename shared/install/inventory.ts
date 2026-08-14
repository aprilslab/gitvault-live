/**
 * 설치된 인스턴스 스캔 + 실행 상태.
 * 서비스 정의 파일이 진실의 원천이다 — 파일을 훑어 vault 경로·AI 설정을 읽고, 실행 여부만
 * launchctl/systemctl 에 묻는다. 외부 명령은 Runner 로 주입해 테스트가 실제 서비스를 건드리지 않게 한다.
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { InstallMode, resolvePaths } from './paths';

export interface Runner {
  run(cmd: string, args: string[]): { ok: boolean; out: string };
}

export interface Instance {
  name: string;
  vaultPath: string;
  mode: InstallMode;
  servicePath: string;
  daemonJs: string;
  running: boolean;
  /** 표시용 — AI 백엔드 id 또는 '꺼짐'. */
  ai: string;
}

const LABEL_RE = /^com\.gitvault-live\.(.+)\.plist$/;

/** plist 의 EnvironmentVariables 에서 키 하나를 뽑는다(정규식 — 의존성 없이 충분하다). */
function plistEnv(content: string, key: string): string | null {
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(content);
  return m ? m[1] : null;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export function listInstances(deps: { platform: NodeJS.Platform; home: string; runner: Runner }): Instance[] {
  const { platform, home, runner } = deps;
  if (platform === 'darwin') return listDarwin(home, runner);
  if (platform === 'linux') return listLinux(home, runner);
  return [];
}

function listDarwin(home: string, runner: Runner): Instance[] {
  const dirs: Array<{ dir: string; mode: InstallMode }> = [
    { dir: join(home, 'Library', 'LaunchAgents'), mode: 'user' },
    { dir: '/Library/LaunchDaemons', mode: 'system' },
  ];
  const runningOut = runner.run('launchctl', ['list']).out;
  const runningLabels = new Set(
    runningOut
      .split('\n')
      .map((line) => line.split('\t')[2])
      .filter(Boolean),
  );

  const out: Instance[] = [];
  for (const { dir, mode } of dirs) {
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      const m = LABEL_RE.exec(file);
      if (!m) continue;
      const name = m[1];
      const servicePath = join(dir, file);
      let content = '';
      try {
        content = readFileSync(servicePath, 'utf8');
      } catch {
        continue;
      }
      const vaultPath = unescapeXml(plistEnv(content, 'VAULT_PATH') ?? '');
      const backend = plistEnv(content, 'AI_BACKEND');
      out.push({
        name,
        vaultPath,
        mode,
        servicePath,
        daemonJs: resolvePaths({ mode, platform: 'darwin', name, home }).daemonJs,
        running: runningLabels.has(`com.gitvault-live.${name}`),
        ai: plistEnv(content, 'AI_COMMIT') === '1' && backend ? unescapeXml(backend) : '꺼짐',
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 인스턴스 하나의 실행 여부. `systemctl is-active` 로 **인스턴스마다** 묻는다.
 *
 * `list-units --all` 로는 안 된다 — 그 목록에는 로드만 되고 멈춰 있는(inactive/failed) 유닛도 들어가서
 * 멈춘 daemon 을 '실행 중' 으로 보고한다. `status` 는 "내 vault 가 동기화되고 있나?" 에 답하는
 * 유일한 화면이라 여기서 틀리면 사용자가 멈춘 걸 모른다.
 */
function isActive(runner: Runner, mode: InstallMode, name: string): boolean {
  const scope = mode === 'user' ? ['--user'] : [];
  const r = runner.run('systemctl', [...scope, 'is-active', `gitvault-live@${name}.service`]);
  // is-active 는 멈춰 있으면 비-0 으로 끝나므로 종료코드만으로도 판정되지만, 출력까지 확인해
  // Runner 구현(권한 오류 등으로 빈 출력)에 흔들리지 않게 한다.
  return r.out.trim().split('\n')[0] === 'active';
}

function listLinux(home: string, runner: Runner): Instance[] {
  const sources: Array<{ dir: string; mode: InstallMode }> = [
    { dir: join(home, '.config', 'gitvault-live'), mode: 'user' },
    { dir: '/etc/gitvault-live', mode: 'system' },
  ];
  const out: Instance[] = [];
  for (const { dir, mode } of sources) {
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.env')) continue;
      const name = file.slice(0, -4);
      let content = '';
      try {
        content = readFileSync(join(dir, file), 'utf8');
      } catch {
        continue;
      }
      const kv = new Map(
        content
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf('=');
            return [l.slice(0, i), l.slice(i + 1)] as [string, string];
          }),
      );
      const backend = kv.get('AI_BACKEND');
      out.push({
        name,
        vaultPath: kv.get('VAULT_PATH') ?? '',
        mode,
        servicePath: resolvePaths({ mode, platform: 'linux', name, home }).servicePath,
        daemonJs: resolvePaths({ mode, platform: 'linux', name, home }).daemonJs,
        running: isActive(runner, mode, name),
        ai: kv.get('AI_COMMIT') === '1' && backend ? backend : '꺼짐',
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** `status` 출력용 표. 고정폭 정렬로 터미널·모달 어디서든 읽힌다. */
export function formatStatusTable(list: Instance[]): string {
  if (list.length === 0) return '설치된 daemon 이 없습니다.';
  const rows = [
    ['인스턴스', 'vault', '모드', '상태', 'AI'],
    ...list.map((i) => [i.name, i.vaultPath, i.mode, i.running ? '실행 중' : '멈춤', i.ai]),
  ];
  const width = rows[0].map((_, c) => Math.max(...rows.map((r) => [...r[c]].length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(width[c])).join('  ').trimEnd()).join('\n');
}
