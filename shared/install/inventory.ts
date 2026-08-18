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
  /**
   * 서비스 정의(plist EnvironmentVariables / systemd EnvironmentFile)에 실제로 심긴 env 전체.
   * `gitvault-live config` 대화형 프롬프트가 "지금 daemon 에 뭐가 설정돼 있나"를 판단하는 근거다 —
   * 여기서 한 번 파싱해 두면 대화형 프롬프트가 두 번째 파서를 새로 만들 필요가 없다.
   */
  env: Record<string, string>;
}

const LABEL_RE = /^com\.gitvault-live\.(.+)\.plist$/;

/**
 * plist 의 `EnvironmentVariables` dict 안에 있는 키·값 전부를 뽑는다. dict 블록으로 먼저 범위를
 * 좁히는 이유는 `<key>Label</key><string>…</string>` 처럼 plist 다른 곳의 키·문자열 쌍까지
 * env 로 오인하면 안 되기 때문이다.
 */
function plistEnvAll(content: string): Record<string, string> {
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(content);
  const body = block ? block[1] : '';
  const out: Record<string, string> = {};
  const re = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    out[unescapeXml(m[1])] = unescapeXml(m[2]);
  }
  return out;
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
      const env = plistEnvAll(content);
      const vaultPath = env.VAULT_PATH ?? '';
      const backend = env.AI_BACKEND;
      out.push({
        name,
        vaultPath,
        mode,
        servicePath,
        daemonJs: resolvePaths({ mode, platform: 'darwin', name, home }).daemonJs,
        running: runningLabels.has(`com.gitvault-live.${name}`),
        ai: env.AI_COMMIT === '1' && backend ? backend : '꺼짐',
        env,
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
        env: Object.fromEntries(kv),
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
