import { exec, execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { join } from 'path';
import type { Instance } from '../../../shared/install/inventory';
import type { InstallMode } from '../../../shared/install/paths';

const pExec = promisify(exec);
const pExecFile = promisify(execFile);

export type DaemonStatus = 'installed' | 'missing' | 'unsupported' | 'unknown';

/**
 * 로컬 daemon 설치 여부 감지 (플랫폼별 heuristic).
 * vaultPath 를 주면 그 vault 의 인스턴스(com.gitvault-live.<name> / gitvault-live@<name>)만 검사한다.
 * 여러 vault 를 쓸 때 다른 vault 의 daemon 을 자기 것으로 오판하지 않도록 인스턴스 단위로 좁힌다.
 * 실패/미지원 플랫폼은 unknown/unsupported 로 폴백.
 */
export async function detectDaemon(vaultPath?: string): Promise<DaemonStatus> {
  const name = vaultPath ? instanceName(vaultPath) : null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await pExec('schtasks /Query /FO CSV /NH', { timeout: 10_000 });
      const needle = (name ? `gitvault-live-${name}` : 'gitvault-live').toLowerCase();
      return stdout.toLowerCase().includes(needle) ? 'installed' : 'missing';
    }
    if (process.platform === 'darwin') {
      const needle = name ? `com.gitvault-live.${name}` : 'gitvault-live';
      const { stdout } = await pExec(`launchctl list | grep -F ${shq(needle)} || true`, {
        timeout: 5_000,
        shell: '/bin/bash',
      });
      return stdout.trim() ? 'installed' : 'missing';
    }
    if (process.platform === 'linux') {
      // system 유닛 + 사용자(--user) 유닛 둘 다 검사 (데스크톱은 --user 로 설치됨).
      const needle = name ? `gitvault-live@${name}` : 'gitvault-live';
      const { stdout } = await pExec(
        '{ systemctl list-units --no-pager --type=service --all 2>/dev/null; ' +
          'systemctl --user list-units --no-pager --type=service --all 2>/dev/null; } ' +
          `| grep -F ${shq(needle)} || true`,
        { timeout: 5_000, shell: '/bin/bash' },
      );
      return stdout.trim() ? 'installed' : 'missing';
    }
    return 'unsupported';
  } catch {
    return 'unknown';
  }
}

/** install.sh 와 동일한 slug 규칙 (소문자화 → 비영숫자 런을 '-' 로 축약 → 양끝 '-' 제거). */
function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** vault 폴더명 기반 인스턴스 이름 (install.sh 기본값과 일치 — 감지/제거가 서로 맞물리게). */
export function instanceName(vaultPath: string): string {
  const base = vaultPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
  return slug(base) || 'vault';
}

export type DaemonVaultState =
  | { kind: 'unknown' }
  | { kind: 'not-installed' }
  | { kind: 'installed'; running: boolean; mode: InstallMode; ai: string; dualMode: boolean };

/**
 * `gitvault-live status --json` 출력에서 **이 vault 하나**의 상태만 골라낸다. 설정 화면은 이 기기에
 * 있는 다른 vault 의 daemon 을 보여주면 안 되므로(사용자가 실제로 헷갈렸던 문제), 항상 name 으로
 * 다시 좁힌다 — 이미 필터링된 JSON 이 와도, 필터링 없이 전체가 와도 안전하다.
 * user·system 두 모드로 동시에 잡히면(같은 name 이 두 개) dualMode=true — 중복 커밋 위험 경고용.
 * JSON 파싱 실패·예상과 다른 형태는 unknown 으로 — 잘못된 정보를 보여주기보다 "모른다"가 낫고,
 * 크래시로 설정 화면 전체를 막지도 않는다.
 */
export function daemonStateForVault(jsonOutput: string, vaultPath: string): DaemonVaultState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonOutput);
  } catch {
    return { kind: 'unknown' };
  }
  if (!Array.isArray(parsed)) return { kind: 'unknown' };

  const name = instanceName(vaultPath);
  const mine = parsed.filter(
    (i): i is Instance => !!i && typeof i === 'object' && (i as Instance).name === name,
  );
  if (mine.length === 0) return { kind: 'not-installed' };

  // 실행 중인 쪽을 대표로 보여준다 — 사용자가 알고 싶은 건 "동기화가 실제로 도는가" 이지,
  // 두 모드 중 어느 쪽이 파일 목록에 먼저 나왔는가가 아니다. 전부 멈춰 있으면 첫 항목을 대표로.
  const primary = mine.find((i) => i.running) ?? mine[0];
  return {
    kind: 'installed',
    running: primary.running,
    mode: primary.mode,
    ai: primary.ai,
    dualMode: mine.length > 1,
  };
}

/**
 * 번들된 cli.js 를 실행한다. 설치·설정·제거·상태 조회가 전부 이 경로를 지난다 —
 * 설치 로직을 CLI 한 곳에만 두기 위해서다(터미널에서 쓰는 것과 같은 코드).
 *
 * `spawn` 으로 띄워 stdout/stderr 를 **줄 단위로 실시간 스트리밍**한다(설정 화면의 실행 기록
 * 로그박스가 이 콜백으로 채워진다). 예전엔 execFile 로 프로세스가 끝나야만 결과를 받았는데,
 * 그러면 "진행 상황이 안 보인다"는 문제가 그대로 남는다 — 이게 이 기능의 핵심이라 줄마다 바로
 * 내보내야 한다. 그래도 반환값에는 전체 출력을 모아 돌려줘 기존 호출부(토스트만 쓰는 곳)는
 * 그대로 동작한다.
 *
 * stdout/stderr 는 각자 개행 버퍼(carry)를 따로 갖는다 — 하나로 합치면 두 스트림의 마지막(개행
 * 없는) 조각이 서로 뒤섞일 수 있다. onLine 의 두 번째 인자로 어느 스트림인지 알려줘 UI 가 stderr
 * 를 시각적으로 구분할 수 있게 한다(기존 콜백 `(line) => …` 도 인자 하나만 받으면 그대로 호환된다).
 *
 * onChild 는 실제 자식 프로세스 핸들을 호출부에 넘긴다 — 터미널 UI 의 [중단] 버튼이 이걸로
 * killCliProcess() 를 불러 실행 중인 명령을 죽인다.
 *
 * `interactive` 는 spawn 타임아웃 여부를 가른다. 대화형 `config` 는 사람이 답을 생각하는 동안
 * 몇 분이고 멈춰 있을 수 있는 게 정상이라, 고정 타임아웃을 걸면 답변 도중 프로세스가 강제 종료된다
 * (버그 D2). 그 외(설치·상태조회·`config --yes` 등)는 사람이 안 볼 수도 있는 배치 실행이라, 자식이
 * 어떤 이유로든 멈춰버렸을 때 계속 떠 있지 않도록 타임아웃으로 회수한다 — 판단은 호출부(터미널)만
 * 할 수 있다: 지금 돌리는 argv 가 사람 입력을 기다릴 수 있는지는 여기서 알 방법이 없다.
 * `nonInteractiveTimeoutMs` 는 테스트 전용 주입 — 기본 120초를 그대로 기다리지 않고도 "타임아웃에
 * 걸리면 실제로 죽는다"를 짧은 시간에 검증하기 위해서다.
 */
export async function runCli(
  args: string[],
  opts: {
    pluginDir: string;
    onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
    onChild?: (child: ChildProcess) => void;
    interactive?: boolean;
    nonInteractiveTimeoutMs?: number;
  },
): Promise<{ ok: boolean; output: string; code: number | null }> {
  const cli = join(opts.pluginDir, 'cli.js');
  if (!existsSync(cli)) {
    return { ok: false, output: 'cli.js 가 없습니다 — 플러그인을 다시 설치하세요.', code: null };
  }
  const node = await resolveNode();

  return new Promise((resolve) => {
    const lines: string[] = [];
    const carry: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };

    const feed = (stream: 'stdout' | 'stderr') => (chunk: Buffer): void => {
      carry[stream] += chunk.toString('utf8');
      const parts = carry[stream].split('\n');
      carry[stream] = parts.pop() ?? '';
      for (const line of parts) {
        lines.push(line);
        opts.onLine?.(line, stream);
      }
    };

    const finish = (ok: boolean, code: number | null): void => {
      // 마지막 줄에 개행이 없어도(프로세스가 flush 없이 종료) 버리지 않는다.
      for (const stream of ['stdout', 'stderr'] as const) {
        if (carry[stream]) {
          lines.push(carry[stream]);
          opts.onLine?.(carry[stream], stream);
          carry[stream] = '';
        }
      }
      resolve({ ok, output: lines.join('\n').trim(), code });
    };

    let child: ChildProcess;
    try {
      // stdio 를 명시한다 — 기본값도 'pipe'라 child.stdin 은 원래도 쓰기 가능한 스트림이지만, 여기서
      // 명시해 "대화형 config 질문에 답을 흘려보낼 수 있다"는 게 우연이 아니라 의도임을 코드로 남긴다.
      // 실제로 답을 쓰는 쪽은 DaemonTerminal 의 입력창 — onChild 로 넘겨준 child.stdin 에 쓴다.
      //
      // [CRITICAL] interactive 일 땐 timeout 을 아예 안 건다 — 사람이 답을 고민하는 중에 spawn 의
      // 고정 타임아웃이 프로세스를 죽이면 안 된다(D2). [중단] 버튼(killCliProcess)이 여전히 유일한
      // 종료 수단이고, 그건 timeout 옵션과 무관하게 이미 동작한다.
      child = spawn(node.program, [cli, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(opts.interactive ? {} : { timeout: opts.nonInteractiveTimeoutMs ?? 120_000 }),
        env: { ...process.env, ...node.env, GITVAULT_DAEMON_SRC: join(opts.pluginDir, 'daemon.js') },
      });
    } catch (e) {
      resolve({ ok: false, output: e instanceof Error ? e.message : String(e), code: null });
      return;
    }

    opts.onChild?.(child);
    child.stdout?.on('data', feed('stdout'));
    child.stderr?.on('data', feed('stderr'));
    // spawn 자체 실패(실행파일 없음 등) — 'close' 가 안 오므로 여기서 마무리한다.
    child.on('error', () => finish(false, null));
    child.on('close', (code) => finish(code === 0, code));
  });
}

/**
 * 실행 중인 자식의 stdin 에 한 줄을 흘려보낸다 — `gitvault-live config` 의 대화형 질문에 터미널
 * 입력창이 답하는 경로. 자식이 이미 끝났거나(exitCode !== null) stdin 이 닫혀있으면 조용히 false —
 * 이미 끝난 프로세스에 쓰면 EPIPE 로 죽는데, 그건 사용자 입력 실수(타이밍)일 뿐 앱을 흔들 이유가 아니다.
 */
export function writeToChildStdin(child: ChildProcess, line: string): boolean {
  if (child.exitCode !== null || child.killed) return false;
  if (!child.stdin || child.stdin.destroyed) return false;
  try {
    child.stdin.write(`${line}\n`);
    return true;
  } catch {
    return false;
  }
}

/** [중단] 버튼이 부르는 종료 헬퍼. SIGTERM 으로 얌전히 요청하고, 안 죽으면 잠시 후 SIGKILL 로 확정한다. */
const KILL_ESCALATE_MS = 2_000;
export function killCliProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  }, KILL_ESCALATE_MS);
}

/**
 * "동등성" 요구사항용: 실제로 spawn 하는 argv(node 바이너리 + cli.js 경로 + 인자)와 cwd 를 그대로
 * 노출한다. 화면에 표시하는 문자열을 따로 조립하면 "복사해서 터미널에 그대로 돌려볼 수 있다"는
 * 말이 거짓이 될 수 있어, runCli 가 실제로 spawn 하는 것과 같은 재료(node.program, cli 경로)에서
 * 파생시킨다. PATH 에 `gitvault-live` wrapper 가 있으면(install.sh 로 별도 설치된 경우) 그 형태도
 * 함께 알려줘 UI 가 더 짧고 익숙한 명령을 우선 보여줄 수 있게 한다.
 */
export interface InvocationInfo {
  cwd: string;
  /** 실제로 실행하는 것과 100% 동일한 argv: [node 바이너리, cli.js 경로, ...args]. */
  argv: string[];
  /** PATH 위 gitvault-live wrapper 로 대체 가능한 형태(있을 때만). */
  wrapper?: string[];
}

export async function describeInvocation(
  args: string[],
  opts: { pluginDir: string; cwd: string },
): Promise<InvocationInfo> {
  const cli = join(opts.pluginDir, 'cli.js');
  const node = await resolveNode();
  const argv = [node.program, cli, ...args];
  const wrapperPath = await findOnPath('gitvault-live');
  return { cwd: opts.cwd, argv, wrapper: wrapperPath ? [wrapperPath, ...args] : undefined };
}

/** PATH 에서 실행파일을 찾는다(없으면 null — 실패를 조용히 흡수). */
async function findOnPath(bin: string): Promise<string | null> {
  try {
    const { stdout } = await pExecFile('bash', ['-c', `command -v ${shq(bin)}`], { timeout: 5_000 });
    const p = stdout.trim();
    return p || null;
  } catch {
    return null;
  }
}

/**
 * daemon 을 돌릴 node 실행부를 정한다.
 * 1) 시스템 node 가 있으면 그걸 사용.
 * 2) 없으면 Obsidian(Electron) 바이너리를 ELECTRON_RUN_AS_NODE=1 로 node 처럼 실행 → 별도 node 설치 불필요.
 */
async function resolveNode(): Promise<{ program: string; env: Record<string, string> }> {
  // 1) PATH 상의 node (GUI 실행 앱은 PATH 가 빈약할 수 있어 실패할 수 있음).
  try {
    const { stdout } = await pExecFile('bash', ['-c', 'command -v node'], { timeout: 5_000 });
    const p = stdout.trim();
    if (p) return { program: p, env: {} };
  } catch {
    /* PATH 에 없음 → 절대경로 탐색 */
  }
  // 2) 흔한 설치 경로 (homebrew arm/intel, 시스템).
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (existsSync(p)) return { program: p, env: {} };
  }
  // 3) 시스템 node 부재 시 Obsidian(Electron) 바이너리를 node 처럼 실행 → 별도 설치 불필요.
  return { program: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

/** POSIX 셸 single-quote 안전 삽입. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Windows 자동 설치: 원격 install.ps1 을 관리자 PowerShell 로 다운로드·실행한다.
 * 사용자에게 UAC prompt 가 뜨고, 승인 시 admin 창이 열려 clone·build·schtasks 등록까지 진행(20~60초).
 * 이 함수는 UAC prompt 후 곧 반환한다 — 완료는 사용자가 로그(C:\gitvault-live\daemon-<name>.log)로 확인.
 * vaultPath 는 홑따옴표(') 를 이중화해 PowerShell 문자열 안에 안전 삽입한다.
 */
export async function installDaemonWindows(vaultPath: string, remote?: string): Promise<void> {
  const safeVault = vaultPath.replace(/'/g, "''");
  const remoteArg = remote?.trim() ? ` -Remote '${remote.trim().replace(/'/g, "''")}'` : '';
  const inner = [
    "$ErrorActionPreference='Stop'",
    "$tmp=Join-Path $env:TEMP 'gv-install.ps1'",
    "iwr -useb https://raw.githubusercontent.com/aprilslab/gitvault-live/main/install.ps1 -OutFile $tmp",
    `& $tmp daemon -Vault '${safeVault}'${remoteArg}`,
    'Read-Host "완료. Enter 눌러 창 닫기"',
  ].join('; ');

  const cmd = [
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-NoExit','-Command','${inner.replace(/'/g, "''")}'`,
  ];
  await pExec(cmd.map(quoteArg).join(' '), { timeout: 15_000 });
}

/** PowerShell 인자 안전 이스케이프 (공백 포함 시 큰따옴표로 감싸고 내부 큰따옴표는 이중화). */
function quoteArg(a: string): string {
  if (!/[\s"']/.test(a)) return a;
  return '"' + a.replace(/"/g, '""') + '"';
}

/** Windows 제거: 관리자 권한 PowerShell 로 예약 작업을 삭제한다. */
export async function uninstallDaemonWindows(vaultPath: string): Promise<void> {
  const name = instanceName(vaultPath);
  await pExec(
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process schtasks -Verb RunAs -ArgumentList '/Delete','/TN','gitvault-live-${name}','/F'"`,
    { timeout: 15_000 },
  );
}
