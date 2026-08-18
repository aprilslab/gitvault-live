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
  gitvault-live status  [<vault>] [--json]     설치 상태 (vault 생략 시 전체)
                                                --json 은 기계가 읽는 JSON 출력(플러그인 UI 용)
  gitvault-live uninstall [<vault>] [--purge]  제거 + 잔여물 정리
  gitvault-live logs [<vault>] [-f]            로그 보기

<vault> 를 생략하면 현재 디렉터리를 vault 로 봅니다.`;

export interface ParsedArgs {
  command: string;
  vaultPath: string;
  mode: InstallMode;
  purge: boolean;
  follow: boolean;
  json: boolean;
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
  let json = false;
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
    } else if (a === '--json') {
      json = true;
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
    } else if (a.startsWith('-')) {
      // [CRITICAL] 모르는 옵션을 조용히 버리면 안 된다 — `install --sytem` 오타는 USER 모드로 설치되고,
      // 그 설치의 '반대 모드 정리' 가 멀쩡히 돌던 system 설치를 지워버린다(동기화가 조용히 멈춘다).
      optionError = `알 수 없는 옵션: ${a}\n\n${USAGE}`;
    } else {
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
    json,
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

/**
 * 폴백으로 현재 실행 파일을 쓸 때 필요한 추가 env.
 *
 * [CRITICAL] 플러그인은 번들 cli.js 를 **Obsidian(Electron) 바이너리**로 실행한다(nvm·asdf 로만 node 를
 * 깐 흔한 환경). 그때 `process.execPath` 는 Obsidian 이라, `ELECTRON_RUN_AS_NODE=1` 없이 서비스로
 * 등록하면 launchd 가 KeepAlive 로 **Obsidian 앱 전체를 무한 재기동**하고 daemon 은 영영 안 돈다.
 * 순수 함수로 빼서 실제 Electron 없이도 검증한다.
 */
export function fallbackNodeEnv(o: { isElectron: boolean }): Record<string, string> {
  return o.isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
}

/**
 * daemon 을 돌릴 node 실행부. PATH 조회 → 흔한 절대경로 → 현재 실행 파일 순.
 * PATH 조회를 맨 앞에 두는 이유는 nvm/asdf 처럼 절대경로 목록에 없는 곳의 node 를 살리기 위해서다.
 */
function resolveNodeProgram(): { program: string; env: Record<string, string> } {
  const found = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' });
  const fromPath = (found.stdout ?? '').trim().split('\n')[0];
  if (!found.error && fromPath && existsSync(fromPath)) return { program: fromPath, env: {} };

  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (existsSync(p)) return { program: p, env: {} };
  }

  const isElectron = !!(process.versions as { electron?: string }).electron ||
    process.env.ELECTRON_RUN_AS_NODE === '1';
  return { program: process.execPath, env: fallbackNodeEnv({ isElectron }) };
}

/** 유닛에 심을 실행 사용자. sudo 로 불렸으면 원래 사용자(SUDO_USER)가 vault 소유자다. */
function resolveServiceUser(): string {
  return process.env.SUDO_USER || process.env.USER || process.env.LOGNAME || '';
}

export function run(
  argv: string[],
  io: { cwd: string; out: (s: string) => void; deps?: Partial<ManagerDeps> },
): number {
  const args = parseArgs(argv, io.cwd);
  if (args.error) {
    io.out(args.error);
    // 인자를 아예 안 준 경우(순수 사용법 안내)만 0 — 잘못된 명령·옵션은 사용법 오류라 2.
    return args.error === USAGE ? 0 : 2;
  }

  const node = resolveNodeProgram();
  const deps: ManagerDeps = {
    platform: process.platform,
    home: homedir(),
    runner: realRunner,
    nodeProgram: node.program,
    nodeEnv: node.env,
    serviceUser: resolveServiceUser(),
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
      // --json 은 플러그인 UI 가 쓴다. vault 경로에 공백이 섞이면 표를 파싱해야 하는데, 그건
      // 깨지기 쉬워서(정렬용 padEnd 는 사람이 읽기 위한 것이지 기계가 되짚을 형식이 아니다)
      // listInstances() 가 이미 만든 구조를 그대로 내보낸다. 사람이 읽는 표는 기본값으로 유지.
      if (args.json) {
        io.out(JSON.stringify(shown));
        return 0;
      }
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
      const res = uninstall({ deps, vaultPath: args.vaultPath, purge: args.purge });
      io.out(res.log.join('\n'));
      return res.ok ? 0 : 1;
    }

    // install/config 만 daemon.js 번들을 실제로 복사한다(configure() 도 내부에서 install() 을 호출).
    if (!deps.daemonSrc || !existsSync(deps.daemonSrc)) {
      io.out('daemon.js 원본을 찾을 수 없습니다 (GITVAULT_DAEMON_SRC 확인)');
      return 1;
    }

    const res =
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
    io.out(res.log.join('\n'));
    // [CRITICAL] 서비스 기동 실패를 0 으로 끝내면 "설치 성공인데 daemon 은 안 도는" 상태가 된다.
    return res.ok ? 0 : 1;
  } catch (e) {
    io.out(`실패: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
