/**
 * `gitvault-live` CLI — daemon 설치·설정·조회의 단일 진입점.
 * 플러그인은 번들본(plugin/cli.js)을 실행하고, 터미널 사용자는 install.sh 가 심은 것을 쓴다.
 * 출력은 사람이 읽는 텍스트다 — 플러그인이 그대로 모달에 보여준다.
 */
import { spawnSync } from 'child_process';
import { existsSync, fstatSync, readSync } from 'fs';
import { homedir } from 'os';
import { InstallMode, instanceName } from '../../shared/install/paths';
import { Instance, Runner, formatStatusTable, listInstances } from '../../shared/install/inventory';
import { readVaultSettings } from '../../shared/install/env';
import { ManagerDeps, configure, install, uninstall } from '../../shared/install/manager';
import { detectBackends } from '../../shared/ai/backends';
import {
  ConfigAnswers,
  ConfigCurrent,
  backendNeedsModel,
  deriveCurrent,
  isCustomBackend,
  knownBackendIds,
  parseBackendChoice,
  parseConfirm,
  parseDebounceMs,
  parseDeviceId,
  parseFreeText,
  parseYesNo,
  summarizeChanges,
} from './prompt';

const USAGE = `gitvault-live — Obsidian vault 를 git 으로 동기화하는 daemon 관리

사용법:
  gitvault-live install [<vault>] [--system]   설치 + 설정 + 기동
    [--remote <url>] [--device <id>] [--debounce <ms>]
                                                data.json 없는 서버 설치용 — 인자가 data.json 보다 우선
  gitvault-live config  [<vault>] [--yes]      대화형으로 현재 설정을 확인·수정 후 재시작
                                                (Enter 는 현재값 유지, 변경 없으면 재시작 안 함)
                                                --yes 는 예전처럼 data.json 을 그대로 적용(질문 없음,
                                                자동화·스크립트용). 표준입력을 못 읽으면 --yes 안내 후 종료(2)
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
  /** `config` 전용 — 대화형 질문 없이 예전처럼 data.json 을 그대로 적용(자동화·스크립트용). */
  yes: boolean;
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
  let yes = false;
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
    } else if (a === '--yes') {
      yes = true;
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
    yes,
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

/**
 * 표준입력을 지금 안전하게(=영원히 안 끝나는 블로킹 없이) 읽을 수 있는지 판정한다.
 *
 * [CRITICAL] `config` 의 대화형 질문은 사람이 답할 때까지 블로킹 read 를 건다 — cron·스크립트·
 * `stdio: 'ignore'` 로 뜬 자식처럼 **아무도 답을 줄 수 없는** 상황에서 그대로 블로킹하면 영원히
 * 걸린다(이 기능이 제일 피해야 하는 실패 방식). TTY 면 사람이 붙어있다고 보고, 파이프면 반대편에
 * 누군가 쓰고 있다고 본다(플러그인 터미널이 그 경우 — 입력창이 자식 stdin 에 직접 쓴다). 그 둘 다
 * 아니면(닫힘·/dev/null 로 리다이렉트) 절대 블로킹하지 않고 `--yes` 안내로 즉시 빠진다.
 */
function defaultCanReadStdin(): boolean {
  if (process.stdin.isTTY) return true;
  try {
    const st = fstatSync(0);
    return st.isFIFO() || st.isSocket();
  } catch {
    return false; // 닫힌 fd(EBADF) 등 — 읽을 수 없다고 본다.
  }
}

/**
 * fd 0 을 동기로 한 줄씩 읽는 리더를 만든다. `readline` 모듈은 비동기라 `run()` 을 async 로 바꿔야
 * 하는데, 그러면 기존 호출부(테스트·`cli-bin.ts`)가 전부 "동기 함수가 Promise 를 반환"하는 깨진
 * 계약을 보게 된다 — `run()` 의 동기 계약을 지키기 위해 `fs.readSync` 로 직접 구현한다
 * (`readline-sync` 류 패키지와 같은 기법). 한 번에 큰 덩어리를 읽고 남은 바이트는 다음 줄을 위해
 * 버퍼에 보관한다(그러지 않으면 한 번의 read 로 다음 질문 답까지 먼저 읽어와 순서가 어긋난다 —
 * 실제로는 남겨뒀다 다음 호출에서 먼저 소비하므로 안전하다).
 */
function createDefaultReadLine(): () => string | null {
  let leftover = '';
  let eof = false;
  const stripCR = (s: string): string => (s.endsWith('\r') ? s.slice(0, -1) : s);

  return function readLine(): string | null {
    for (;;) {
      const nl = leftover.indexOf('\n');
      if (nl >= 0) {
        const line = leftover.slice(0, nl);
        leftover = leftover.slice(nl + 1);
        return stripCR(line);
      }
      if (eof) {
        if (leftover.length > 0) {
          const line = leftover;
          leftover = '';
          return stripCR(line);
        }
        return null; // 더 올 데이터가 없다 — 진짜 EOF.
      }
      const buf = Buffer.alloc(4096);
      let n: number;
      try {
        n = readSync(0, buf, 0, buf.length, null);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EAGAIN') continue; // 논블로킹 fd 에 아직 데이터 없음 — 재시도.
        eof = true; // EOF 나 그 외 읽기 오류 — 더 못 읽는다고 본다.
        continue;
      }
      if (n === 0) {
        eof = true;
        continue;
      }
      leftover += buf.toString('utf8', 0, n);
    }
  };
}

/** stdin 이 중간에 끊겼음을 나타내는 내부 신호 — `ask()` 가 던지고 대화형 루프가 잡아 안전 종료한다. */
class StdinEnded extends Error {}

interface ConfigIo {
  out: (s: string) => void;
  readLine: () => string | null;
}

/**
 * `gitvault-live config` 대화형 흐름. 질문 순서·기본값 처리·검증은 전부 `prompt.ts` 의 순수 함수에
 * 위임하고, 여기서는 readLine ↔ 함수 연결만 한다.
 *
 * 순서: AI on/off → (켜졌으면) 백엔드 선택 → (그 백엔드가 필요로 하면) 모델/직접입력 명령 → 디바운스
 * → 원격 URL → (기존 값이 없을 때만) 기기 식별자. 매 질문에서 Enter 는 현재값 유지.
 */
function runInteractiveConfig(o: { deps: ManagerDeps; vaultPath: string; io: ConfigIo }): number {
  const { deps, vaultPath, io } = o;
  const name = instanceName(vaultPath);
  const found = listInstances(deps).find((i: Instance) => i.name === name);
  if (!found) {
    io.out(`설치된 daemon 이 없습니다: ${name} — 먼저 install 하세요`);
    return 1;
  }

  const settings = readVaultSettings(vaultPath);
  const current: ConfigCurrent = deriveCurrent(found.env, settings);

  io.out('현재 설정을 읽었습니다 (daemon env 기준)');
  io.out('');

  const ask = (question: string): string => {
    io.out(question);
    const line = io.readLine();
    if (line === null) throw new StdinEnded();
    return line;
  };

  try {
    let aiEnabled = current.aiEnabled;
    for (;;) {
      const r = parseYesNo(ask(`AI 커밋 문구를 쓸까요? (y/n) [현재: ${current.aiEnabled ? '예' : '아니오'}]:`), current.aiEnabled);
      if (r.ok) {
        aiEnabled = r.value as boolean;
        break;
      }
      io.out(r.error ?? '');
    }

    let aiBackend = '';
    let aiModel = '';
    let aiCommand = '';
    if (aiEnabled) {
      const known = knownBackendIds();
      const detected = detectBackends(process.env.PATH ?? '', process.platform === 'win32');
      for (;;) {
        const label = `사용할 AI 도구 [현재: ${current.aiBackend || '없음'}] (감지됨: ${detected.length ? detected.join(', ') : '없음'}):`;
        const r = parseBackendChoice(ask(label), current.aiBackend, known);
        if (r.ok) {
          aiBackend = r.value as string;
          break;
        }
        io.out(r.error ?? '');
      }

      if (isCustomBackend(aiBackend)) {
        aiCommand = parseFreeText(ask(`직접 입력 명령 [현재: ${current.aiCommand || '없음'}]:`), current.aiCommand)
          .value as string;
      } else if (backendNeedsModel(aiBackend)) {
        aiModel = parseFreeText(ask(`모델명 [현재: ${current.aiModel || '없음'}]:`), current.aiModel).value as string;
      }
    }

    let debounceMs = current.debounceMs;
    for (;;) {
      const r = parseDebounceMs(ask(`커밋 묶는 간격(ms) [현재: ${current.debounceMs}]:`), current.debounceMs);
      if (r.ok) {
        debounceMs = r.value as number;
        break;
      }
      io.out(r.error ?? '');
    }

    const remote = parseFreeText(ask(`원격 저장소 URL [현재: ${current.remote || '없음'}]:`), current.remote)
      .value as string;

    let deviceId = current.deviceId;
    if (!current.deviceId) {
      deviceId = parseDeviceId(ask('기기 식별자 [현재: 없음 — 비워두면 자동 생성]:')).value as string;
    }

    const answers: ConfigAnswers = { aiEnabled, aiBackend, aiModel, aiCommand, debounceMs, remote, deviceId };
    const changes = summarizeChanges(current, answers);

    io.out('');
    if (changes.length === 0) {
      io.out('바뀐 항목이 없습니다 — 재시작하지 않습니다.');
      return 0;
    }

    io.out('바뀐 항목:');
    for (const c of changes) io.out(`  ${c.envKey} ${c.from} → ${c.to}`);
    io.out('');

    let confirmed = false;
    for (;;) {
      const r = parseConfirm(ask('적용할까요? (y/n):'));
      if (r.ok) {
        confirmed = r.value as boolean;
        break;
      }
      io.out(r.error ?? '');
    }
    if (!confirmed) {
      io.out('취소했습니다 — 아무것도 바꾸지 않았습니다.');
      return 0;
    }

    const res = configure({
      deps,
      vaultPath,
      deviceId: deviceId || undefined,
      remote: remote || undefined,
      debounceMs,
      ai: { enabled: aiEnabled, backendId: aiBackend, model: aiModel, customCommand: aiCommand },
    });
    io.out(res.log.join('\n'));
    if (res.ok) io.out('✓ 설정 반영 후 재시작 완료');
    return res.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof StdinEnded) {
      io.out('표준입력이 끝났습니다 — 설정을 적용하지 않고 종료합니다.');
      return 2;
    }
    throw e;
  }
}

export function run(
  argv: string[],
  io: {
    cwd: string;
    out: (s: string) => void;
    deps?: Partial<ManagerDeps>;
    /** 테스트 전용 주입 — 없으면 실제 fd 0 을 읽는다. */
    readLine?: () => string | null;
    /** 테스트 전용 주입 — 없으면 TTY/파이프 여부로 실제 판정한다. */
    canReadStdin?: () => boolean;
  },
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

    // install 만 daemon.js 번들을 실제로 복사한다 — daemonSrc 가 필요한 건 이 명령뿐이다.
    // [CRITICAL] config 는 여기 포함시키지 않는다 — configure() 는 이미 설치된 daemon.js 를 그대로
    // 두고 설정만 다시 쓰므로, daemon.js 원본이 없어도(터미널에서 GITVAULT_DAEMON_SRC 를 안 세팅한
    // 흔한 경우 포함) 동작해야 한다. 예전엔 이 게이트가 install/config 를 함께 막아서, 설정만
    // 바꾸려고 `gitvault-live config` 를 친 사용자가 아무 이유 없이 막혔다.
    if (args.command === 'install') {
      if (!deps.daemonSrc || !existsSync(deps.daemonSrc)) {
        io.out('daemon.js 원본을 찾을 수 없습니다 (GITVAULT_DAEMON_SRC 확인)');
        return 1;
      }
      const res = install({
        deps,
        vaultPath: args.vaultPath,
        mode: args.mode,
        deviceId: args.deviceId,
        remote: args.remote,
        debounceMs: args.debounceMs,
      });
      io.out(res.log.join('\n'));
      // [CRITICAL] 서비스 기동 실패를 0 으로 끝내면 "설치 성공인데 daemon 은 안 도는" 상태가 된다.
      return res.ok ? 0 : 1;
    }

    // 여기부턴 config 만 남는다. --yes 가 없으면 대화형이다.
    if (!args.yes) {
      const canReadStdin = io.canReadStdin ?? defaultCanReadStdin;
      if (!canReadStdin()) {
        io.out(
          `대화형 설정을 위한 표준입력을 읽을 수 없습니다 — cron·스크립트 등 자동화에서는 --yes 를 쓰세요.\n\n${USAGE}`,
        );
        return 2;
      }
      const readLine = io.readLine ?? createDefaultReadLine();
      return runInteractiveConfig({ deps, vaultPath: args.vaultPath, io: { out: io.out, readLine } });
    }

    const res = configure({ deps, vaultPath: args.vaultPath });
    io.out(res.log.join('\n'));
    return res.ok ? 0 : 1;
  } catch (e) {
    io.out(`실패: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
