import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { join } from 'path';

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

/**
 * 번들된 cli.js 를 실행한다. 설치·설정·제거·상태 조회가 전부 이 경로를 지난다 —
 * 설치 로직을 CLI 한 곳에만 두기 위해서다(터미널에서 쓰는 것과 같은 코드).
 */
export async function runCli(
  args: string[],
  opts: { pluginDir: string },
): Promise<{ ok: boolean; output: string }> {
  const cli = join(opts.pluginDir, 'cli.js');
  if (!existsSync(cli)) return { ok: false, output: 'cli.js 가 없습니다 — 플러그인을 다시 설치하세요.' };
  const node = await resolveNode();
  try {
    const { stdout, stderr } = await pExecFile(node.program, [cli, ...args], {
      timeout: 120_000,
      env: { ...process.env, ...node.env, GITVAULT_DAEMON_SRC: join(opts.pluginDir, 'daemon.js') },
    });
    return { ok: true, output: (stdout + stderr).trim() };
  } catch (e) {
    // CLI 는 실패 사유를 **stdout 한국어 문장**으로 찍고 종료코드로만 실패를 알린다(예: 서비스 기동
    // 실패, 미설치). execFile 의 Error.message 에는 stdout 이 안 들어가므로 직접 꺼내야 사용자가
    // 무엇이 잘못됐는지 본다 — 안 그러면 "Command failed" 만 뜬다.
    const err = e as { stdout?: string; stderr?: string };
    const captured = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim();
    return { ok: false, output: captured || (e instanceof Error ? e.message : String(e)) };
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
