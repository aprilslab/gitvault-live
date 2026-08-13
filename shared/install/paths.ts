/**
 * 설치 경로 규칙 — 모드(user/system) × 플랫폼별로 **하나씩**만 둔다.
 * 플러그인으로 깔든 install.sh 로 깔든 같은 자리를 쓰게 해, 같은 plist 를 두고 daemon.js 위치가
 * 갈리던 문제(고아 파일·이중 실행)를 없앤다.
 * 순수 함수다 — home·platform 을 인자로 받아 테스트가 실제 환경에 의존하지 않는다.
 */
import { join } from 'path';

export type InstallMode = 'user' | 'system';

export interface InstallPaths {
  /** daemon.js 를 두는 디렉터리. */
  dataDir: string;
  daemonJs: string;
  /** launchd plist 또는 systemd 유닛 파일. */
  servicePath: string;
  /** systemd 용 EnvironmentFile. launchd 는 plist 안에 env 를 담으므로 null. */
  envFile: string | null;
  logFile: string;
  /** launchd label / systemd 인스턴스 식별에 쓰는 이름. */
  label: string;
}

/** vault 폴더명 기반 인스턴스 이름. install.sh 기본값과 반드시 일치해야 한다(감지·제거가 맞물린다). */
export function instanceName(vaultPath: string): string {
  const base = vaultPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
  return slug(base) || 'vault';
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function resolvePaths(opts: {
  mode: InstallMode;
  platform: NodeJS.Platform;
  name: string;
  home: string;
}): InstallPaths {
  const { mode, platform, name, home } = opts;
  const logFile = `/tmp/ogs-daemon-${name}.log`;
  const label = `com.gitvault-live.${name}`;

  if (mode === 'system') {
    const dataDir = '/opt/gitvault-live';
    return {
      dataDir,
      daemonJs: join(dataDir, 'daemon.js'),
      servicePath:
        platform === 'darwin'
          ? join('/Library/LaunchDaemons', `${label}.plist`)
          : '/etc/systemd/system/gitvault-live@.service',
      envFile: platform === 'darwin' ? null : join('/etc/gitvault-live', `${name}.env`),
      logFile,
      label,
    };
  }

  if (platform === 'darwin') {
    const dataDir = join(home, 'Library', 'Application Support', 'gitvault-live');
    return {
      dataDir,
      daemonJs: join(dataDir, 'daemon.js'),
      servicePath: join(home, 'Library', 'LaunchAgents', `${label}.plist`),
      envFile: null,
      logFile,
      label,
    };
  }

  const dataDir = join(home, '.local', 'share', 'gitvault-live');
  return {
    dataDir,
    daemonJs: join(dataDir, 'daemon.js'),
    servicePath: join(home, '.config', 'systemd', 'user', 'gitvault-live@.service'),
    envFile: join(home, '.config', 'gitvault-live', `${name}.env`),
    logFile,
    label,
  };
}
