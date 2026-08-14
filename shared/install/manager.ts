/**
 * 설치·설정·제거 오케스트레이션.
 *
 * 정리 규칙의 핵심은 **공유 파일 보호**다. daemon.js 는 모든 인스턴스가 같은 파일을 실행하고, Linux
 * 유닛 템플릿(`resolvePaths().servicePath`)은 같은 모드의 모든 인스턴스가 파일명에 이름 없이 하나를
 * 공유한다 — 인스턴스 하나를 지우면서 이 파일들까지 지우면 나머지가 죽는다 → 제거 전에 남은 인스턴스를
 * 세고 마지막일 때만 삭제한다. vault 안의 것(.git/ogs-device-id 등)은 설치물이 아니므로 건드리지 않는다.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { InstallMode, instanceName, resolvePaths } from './paths';
import { deriveEnv, readVaultSettings } from './env';
import { darwinPlist, envFileContent, systemdUnit } from './units';
import { Instance, Runner, listInstances } from './inventory';

export interface ManagerDeps {
  platform: NodeJS.Platform;
  home: string;
  runner: Runner;
  /** daemon 을 실행할 node 경로. */
  nodeProgram: string;
  /** 복사해 올 daemon.js 원본(번들 산출물). */
  daemonSrc: string;
}

export function install(o: {
  deps: ManagerDeps;
  vaultPath: string;
  mode: InstallMode;
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
}): string[] {
  const { deps, vaultPath, mode } = o;
  const name = instanceName(vaultPath);
  const log: string[] = [];

  // 반대 모드가 이미 있으면 먼저 정리 — 한 vault 에 두 모드가 동시에 뜨면 같은 vault 를 두 번 커밋한다.
  const other = listInstances(deps).find((i) => i.name === name && i.mode !== mode);
  if (other) {
    log.push(`기존 ${other.mode} 모드 설치를 정리합니다`);
    log.push(...removeInstance(deps, other, false));
  }

  const paths = resolvePaths({ mode, platform: deps.platform, name, home: deps.home });
  mkdirSync(paths.dataDir, { recursive: true });
  copyFileSync(deps.daemonSrc, paths.daemonJs);
  log.push(`daemon.js 설치: ${paths.daemonJs}`);

  const env = deriveEnv({
    vaultPath,
    settings: readVaultSettings(vaultPath),
    deviceId: o.deviceId,
    remote: o.remote,
    debounceMs: o.debounceMs,
  });

  if (deps.platform === 'darwin') {
    mkdirSync(dirname(paths.servicePath), { recursive: true });
    writeFileSync(
      paths.servicePath,
      darwinPlist({
        label: paths.label,
        nodeProgram: deps.nodeProgram,
        daemonJs: paths.daemonJs,
        env,
        logFile: paths.logFile,
      }),
    );
    deps.runner.run('launchctl', ['unload', paths.servicePath]);
    deps.runner.run('launchctl', ['load', paths.servicePath]);
  } else {
    if (paths.envFile) {
      mkdirSync(dirname(paths.envFile), { recursive: true });
      writeFileSync(paths.envFile, envFileContent(env));
    }
    mkdirSync(dirname(paths.servicePath), { recursive: true });
    writeFileSync(
      paths.servicePath,
      systemdUnit({
        nodeProgram: deps.nodeProgram,
        daemonJs: paths.daemonJs,
        envFileTemplate: mode === 'system' ? '/etc/gitvault-live/%i.env' : '%h/.config/gitvault-live/%i.env',
        system: mode === 'system',
      }),
    );
    const sc = mode === 'system' ? ['systemctl'] : ['systemctl', '--user'];
    deps.runner.run(sc[0], [...sc.slice(1), 'daemon-reload']);
    deps.runner.run(sc[0], [...sc.slice(1), 'enable', '--now', `gitvault-live@${name}`]);
  }
  log.push(`서비스 등록: ${paths.servicePath}`);
  return log;
}

/** 설정만 다시 심고 재시작한다(재설치 없이). */
export function configure(o: { deps: ManagerDeps; vaultPath: string }): string[] {
  const { deps, vaultPath } = o;
  const name = instanceName(vaultPath);
  const found = listInstances(deps).find((i) => i.name === name);
  if (!found) return [`설치된 daemon 이 없습니다: ${name} — 먼저 install 하세요`];
  return install({ deps, vaultPath, mode: found.mode });
}

export function uninstall(o: { deps: ManagerDeps; vaultPath: string; purge?: boolean }): string[] {
  const { deps, vaultPath } = o;
  const name = instanceName(vaultPath);
  const target = listInstances(deps).find((i) => i.name === name);
  if (!target) return [`설치된 daemon 이 없습니다: ${name}`];
  return removeInstance(deps, target, o.purge ?? false);
}

/**
 * 서비스 중지·정의 삭제 → 잔여물 정리. daemon.js 는 남은 인스턴스가 없을 때만 지운다.
 *
 * [CRITICAL] servicePath 도 daemon.js 와 같은 이유로 무조건 지우면 안 된다 — Linux 는
 * `resolvePaths()` 가 모드×플랫폼별로 유닛 템플릿 파일을 **하나만** 두므로(파일명에 인스턴스 이름이
 * 들어가지 않는다) 같은 모드의 다른 인스턴스가 그 파일을 공유해서 쓴다. macOS 는 plist 경로 자체에
 * 인스턴스 이름이 들어가 항상 유일하므로, 이 가드를 걸어도 기존 동작(항상 삭제)이 그대로 유지된다.
 */
function removeInstance(deps: ManagerDeps, target: Instance, purge: boolean): string[] {
  const log: string[] = [];
  const paths = resolvePaths({
    mode: target.mode,
    platform: deps.platform,
    name: target.name,
    home: deps.home,
  });

  if (deps.platform === 'darwin') {
    deps.runner.run('launchctl', ['unload', target.servicePath]);
  } else {
    const sc = target.mode === 'system' ? ['systemctl'] : ['systemctl', '--user'];
    deps.runner.run(sc[0], [...sc.slice(1), 'disable', '--now', `gitvault-live@${target.name}`]);
  }

  const remainingService = listInstances(deps).filter(
    (i) => i.servicePath === target.servicePath && i.name !== target.name,
  );
  if (remainingService.length > 0) {
    log.push(`서비스 정의 유지 — ${remainingService.map((i) => i.name).join('·')} 가 사용 중`);
  } else {
    rmSync(target.servicePath, { force: true });
    log.push(`서비스 정의 삭제: ${target.servicePath}`);
  }

  if (paths.envFile) {
    rmSync(paths.envFile, { force: true });
    log.push(`env 파일 삭제: ${paths.envFile}`);
  }
  rmSync(paths.logFile, { force: true });

  if (deps.platform !== 'darwin') {
    const sc = target.mode === 'system' ? ['systemctl'] : ['systemctl', '--user'];
    deps.runner.run(sc[0], [...sc.slice(1), 'daemon-reload']);
  }

  // [CRITICAL] daemon.js 는 공유 파일 — 남은 인스턴스가 있으면 지우면 안 된다.
  const remaining = listInstances(deps).filter((i) => i.daemonJs === paths.daemonJs);
  if (remaining.length > 0) {
    log.push(`daemon.js 유지 — ${remaining.map((i) => i.name).join('·')} 가 사용 중`);
  } else {
    rmSync(paths.daemonJs, { force: true });
    log.push(`daemon.js 삭제: ${paths.daemonJs}`);
    if (existsSync(paths.dataDir) && readdirSync(paths.dataDir).length === 0) {
      rmSync(paths.dataDir, { recursive: true, force: true });
      log.push(`빈 디렉터리 정리: ${paths.dataDir}`);
    }
  }

  if (purge) {
    const cli = join(deps.home, '.local', 'bin', 'gitvault-live');
    if (existsSync(cli)) {
      rmSync(cli, { force: true });
      log.push(`CLI 삭제: ${cli}`);
    }
  }
  return log;
}
