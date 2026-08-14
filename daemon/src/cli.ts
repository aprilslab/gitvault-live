/**
 * `gitvault-live` CLI — daemon 설치·설정·조회의 단일 진입점.
 * 플러그인은 번들본(plugin/cli.js)을 실행하고, 터미널 사용자는 install.sh 가 심은 것을 쓴다.
 * 출력은 사람이 읽는 텍스트다 — 플러그인이 그대로 모달에 보여준다.
 */
import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { InstallMode, instanceName } from '../../shared/install/paths';
import { Runner, formatStatusTable, listInstances } from '../../shared/install/inventory';
import { ManagerDeps, configure, install, uninstall } from '../../shared/install/manager';

const USAGE = `gitvault-live — Obsidian vault 를 git 으로 동기화하는 daemon 관리

사용법:
  gitvault-live install [<vault>] [--system]   설치 + 설정 + 기동
    [--remote <url>] [--device <id>] [--debounce <ms>]
                                                data.json 없는 서버 설치용 — 인자가 data.json 보다 우선
  gitvault-live config  [<vault>]              설정만 갱신하고 재시작
  gitvault-live status  [<vault>]              설치 상태 (vault 생략 시 전체)
  gitvault-live uninstall [<vault>] [--purge]  제거 + 잔여물 정리
  gitvault-live logs [<vault>] [-f]            로그 보기

<vault> 를 생략하면 현재 디렉터리를 vault 로 봅니다.`;

export interface ParsedArgs {
  command: string;
  vaultPath: string;
  mode: InstallMode;
  purge: boolean;
  follow: boolean;
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
  error?: string;
}

const COMMANDS = ['install', 'config', 'status', 'uninstall', 'logs'];

export function parseArgs(argv: string[], cwd: string): ParsedArgs {
  const positional: string[] = [];
  let mode: InstallMode = 'user';
  let purge = false;
  let follow = false;
  let deviceId: string | undefined;
  let remote: string | undefined;
  let debounceMs: number | undefined;
  let optionError: string | undefined;

  // 값을 받는 플래그(--remote/--device/--debounce) 전용: 다음 토큰이 없거나 그 자체가 `-` 로
  // 시작하는 다른 플래그면 값으로 삼키지 않고 사용법 오류로 처리한다. 그러지 않으면(예:
  // `install --remote --device srv-1`) `--device` 가 `--remote` 의 값으로 먹히고 `srv-1` 이
  // vault 경로 위치인자로 잘못 흘러들어간다 — 오타 하나로 엉뚱한 경로에 설치가 진행되는
  // 위험한 실패 방식이라 조용히 넘기지 않는다.
  const takeValue = (flag: string, i: number): string | undefined => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('-')) {
      optionError = `${flag} 뒤에 값이 필요합니다\n\n${USAGE}`;
      return undefined;
    }
    return v;
  };

  for (let i = 0; i < argv.length && !optionError; i++) {
    const a = argv[i];
    if (a === '--system') {
      mode = 'system';
    } else if (a === '--purge') {
      purge = true;
    } else if (a === '-f' || a === '--follow') {
      follow = true;
    } else if (a === '--remote') {
      remote = takeValue('--remote', i);
      i++;
    } else if (a === '--device') {
      deviceId = takeValue('--device', i);
      i++;
    } else if (a === '--debounce') {
      const v = takeValue('--debounce', i);
      i++;
      if (v !== undefined && /^\d+$/.test(v)) debounceMs = Number(v);
      // 숫자가 아니면 조용히 무시(크래시 금지) — debounceMs 는 undefined 로 남는다.
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }

  const command = positional[0] ?? '';
  const base: ParsedArgs = {
    command,
    vaultPath: '',
    mode,
    purge,
    follow,
    deviceId,
    remote,
    debounceMs,
  };
  if (optionError) return { ...base, error: optionError };
  if (!command) return { ...base, error: USAGE };
  if (!COMMANDS.includes(command)) return { ...base, error: `알 수 없는 명령: ${command}\n\n${USAGE}` };
  // status 만 vault 없이도 의미가 있다(전체 목록).
  const vault = positional[1] ?? (command === 'status' ? '' : cwd);
  return { ...base, vaultPath: vault };
}

const realRunner: Runner = {
  run: (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    return { ok: !r.error && r.status === 0, out: (r.stdout ?? '') + (r.stderr ?? '') };
  },
};

/** daemon 을 돌릴 node 경로. 없으면 현재 프로세스 실행 파일. */
function resolveNodeProgram(): string {
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (existsSync(p)) return p;
  }
  return process.execPath;
}

export function run(
  argv: string[],
  io: { cwd: string; out: (s: string) => void; deps?: Partial<ManagerDeps> },
): number {
  const args = parseArgs(argv, io.cwd);
  if (args.error) {
    io.out(args.error);
    return args.command ? 2 : 0;
  }

  const deps: ManagerDeps = {
    platform: process.platform,
    home: homedir(),
    runner: realRunner,
    nodeProgram: resolveNodeProgram(),
    // 기본값: 이 CLI 와 같은 디렉터리의 daemon.js (번들 배포 형태)
    daemonSrc: process.env.GITVAULT_DAEMON_SRC ?? '',
    ...io.deps,
  };

  try {
    if (args.command === 'status') {
      const all = listInstances(deps);
      const shown = args.vaultPath
        ? all.filter((i) => i.name === instanceName(args.vaultPath))
        : all;
      io.out(formatStatusTable(shown));
      const dup = new Map<string, number>();
      for (const i of all) dup.set(i.name, (dup.get(i.name) ?? 0) + 1);
      for (const [name, n] of dup) {
        if (n > 1) io.out(`\n경고: ${name} 이(가) user·system 두 모드로 설치돼 있습니다 — 중복 커밋 위험`);
      }
      return 0;
    }

    if (args.command === 'logs') {
      const name = instanceName(args.vaultPath);
      const log = `/tmp/ogs-daemon-${name}.log`;
      if (!existsSync(log)) {
        io.out(`로그 파일이 없습니다: ${log}`);
        return 1;
      }
      const r = spawnSync('tail', args.follow ? ['-f', log] : ['-n', '200', log], { stdio: 'inherit' });
      return r.status ?? 0;
    }

    if (args.command === 'uninstall') {
      // uninstall 은 파일 삭제·서비스 정지만 한다 — daemon.js 원본을 복사하지 않으므로
      // GITVAULT_DAEMON_SRC 가 없어도(터미널 wrapper 가 세팅 못 하는 경우 포함) 동작해야 한다.
      const log = uninstall({ deps, vaultPath: args.vaultPath, purge: args.purge });
      io.out(log.join('\n'));
      return 0;
    }

    // install/config 만 daemon.js 번들을 실제로 복사한다(configure() 도 내부에서 install() 을 호출).
    if (!deps.daemonSrc || !existsSync(deps.daemonSrc)) {
      io.out('daemon.js 원본을 찾을 수 없습니다 (GITVAULT_DAEMON_SRC 확인)');
      return 1;
    }

    const log =
      args.command === 'install'
        ? install({
            deps,
            vaultPath: args.vaultPath,
            mode: args.mode,
            deviceId: args.deviceId,
            remote: args.remote,
            debounceMs: args.debounceMs,
          })
        : configure({ deps, vaultPath: args.vaultPath });
    io.out(log.join('\n'));
    return 0;
  } catch (e) {
    io.out(`실패: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
