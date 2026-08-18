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
import { AiEnvOverride, deriveEnv, readVaultSettings, servicePathEnv } from './env';
import { darwinPlist, envFileContent, systemdUnit } from './units';
import { Instance, Runner, listInstances } from './inventory';

export interface ManagerDeps {
  platform: NodeJS.Platform;
  home: string;
  runner: Runner;
  /** daemon 을 실행할 node 경로. */
  nodeProgram: string;
  /** node 실행부가 요구하는 추가 env — Electron 을 node 로 쓸 때의 `ELECTRON_RUN_AS_NODE=1` 등. */
  nodeEnv?: Record<string, string>;
  /** system 모드 유닛에 심을 실행 사용자(= 설치를 부른 사용자). user 모드는 쓰지 않는다. */
  serviceUser?: string;
  /** 복사해 올 daemon.js 원본(번들 산출물). */
  daemonSrc: string;
}

/**
 * 설치·설정·제거의 결과.
 *
 * [CRITICAL] `ok` 를 반드시 호출측(CLI)이 종료코드로 반영해야 한다 — 예전에는 `launchctl load`·
 * `systemctl enable` 실패를 버리고 "서비스 등록: …" 를 찍은 뒤 0 으로 끝나, **daemon 이 안 도는데
 * 설치 성공으로 보이는** 최악의 실패 방식이었다(동기화가 조용히 멈춘다).
 */
export interface ManagerResult {
  ok: boolean;
  log: string[];
}

/**
 * 서비스 명령 실행. 실패하면 명령줄과 출력을 로그에 남기고 false 를 돌려준다.
 * `tolerate` 는 "없는 것을 멈추는" 최선노력 명령용(예: 아직 로드 안 된 plist 의 unload, 아직 등록
 * 안 된 유닛의 disable) — 실패해도 설치 자체는 성공이므로 ok 를 떨어뜨리지 않는다.
 *
 * [CRITICAL] 그렇다고 실패를 조용히 버리면 안 된다 — 이 두 명령은 정확히 "daemon 을 멈추는" 역할이라,
 * 정말로 실패한 경우(권한 문제, 반대 모드 정리 중 잘못된 스코프 등)엔 옛 daemon 이 계속 돌아 vault 를
 * 이중 커밋하는데도 uninstall 은 성공(exit 0)으로 보인다 — 이 repo 가 제일 경계하는 "로그에만 찍히고
 * 아무도 안 보는" 실패 패턴 그 자체다. 그래서 tolerate 실패도 반드시 로그엔 남기되, 치명적 실패와
 * 구분되게 다른 문구를 쓴다(정상 경로의 "이미 중지됨"과 진짜 실패를 사용자가 눈으로 가를 수 있게).
 */
function runStep(
  deps: ManagerDeps,
  log: string[],
  cmd: string,
  args: string[],
  opts?: { tolerate?: boolean },
): boolean {
  const r = deps.runner.run(cmd, args);
  if (r.ok) return true;
  const out = r.out.trim();
  if (opts?.tolerate) {
    log.push(`명령 무시함(이미 중지됨일 수 있음): ${[cmd, ...args].join(' ')}${out ? `\n${out}` : ''}`);
    return true;
  }
  log.push(`명령 실패: ${[cmd, ...args].join(' ')}${out ? `\n${out}` : ''}`);
  return false;
}

/**
 * install()·configure() 가 공유하는 서비스 정의 적용 로직.
 *
 * `copyDaemon` 이 핵심 분기다 — install() 은 daemon.js 번들을 새로 복사해야 하니 true, configure()
 * 는 이미 설치된 daemon.js 를 그대로 두고 서비스 정의(plist/systemd env)만 다시 써야 하니 false.
 * `paths.daemonJs` 는 `resolvePaths(mode, platform, name, home)` 로 결정되는 값이라 install() 이 원래
 * 복사했던 자리, configure() 가 재사용하는 자리(= listInstances() 가 돌려주는 found.daemonJs)와
 * 항상 같은 경로를 가리킨다 — 별도로 "찾아서 넘겨줄" 필요가 없다.
 */
function applyServiceDefinition(o: {
  deps: ManagerDeps;
  vaultPath: string;
  mode: InstallMode;
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
  ai?: AiEnvOverride;
  copyDaemon: boolean;
}): ManagerResult {
  const { deps, vaultPath, mode, copyDaemon } = o;
  const name = instanceName(vaultPath);
  const log: string[] = [];
  let ok = true;

  // 반대 모드가 이미 있으면 먼저 정리 — 한 vault 에 두 모드가 동시에 뜨면 같은 vault 를 두 번 커밋한다.
  const other = listInstances(deps).find((i) => i.name === name && i.mode !== mode);
  if (other) {
    log.push(`기존 ${other.mode} 모드 설치를 정리합니다`);
    const removed = removeInstance(deps, other, false);
    log.push(...removed.log);
    ok = ok && removed.ok;
  }

  const paths = resolvePaths({ mode, platform: deps.platform, name, home: deps.home });
  mkdirSync(paths.dataDir, { recursive: true });
  if (copyDaemon) {
    copyFileSync(deps.daemonSrc, paths.daemonJs);
    log.push(`daemon.js 설치: ${paths.daemonJs}`);
  }

  // 서비스 env = vault 설정에서 도출한 값 + node 실행부 요구 env(Electron-as-node) + 보강 PATH.
  // PATH 는 마지막에 둬서 다른 출처가 덮지 않게 한다(최소 PATH 로 뜨면 git-lfs·AI CLI 를 못 찾는다).
  const env = {
    ...deriveEnv({
      vaultPath,
      settings: readVaultSettings(vaultPath),
      deviceId: o.deviceId,
      remote: o.remote,
      debounceMs: o.debounceMs,
      ai: o.ai,
    }),
    ...(deps.nodeEnv ?? {}),
    PATH: servicePathEnv(deps.nodeProgram, deps.home),
  };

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
    // unload 는 아직 로드 안 됐으면 실패하는 게 정상 — 최선노력.
    runStep(deps, log, 'launchctl', ['unload', paths.servicePath], { tolerate: true });
    ok = runStep(deps, log, 'launchctl', ['load', paths.servicePath]) && ok;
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
        user: deps.serviceUser,
        home: deps.home,
      }),
    );
    const sc = mode === 'system' ? ['systemctl'] : ['systemctl', '--user'];
    ok = runStep(deps, log, sc[0], [...sc.slice(1), 'daemon-reload']) && ok;
    // enable 은 부팅 시 자동기동 심볼릭 링크만 만든다(`--now` 를 쓰지 않는다).
    // [CRITICAL] `enable --now` 는 **이미 도는 유닛을 재시작하지 않는다** — config 로 설정을 바꿔도
    // 옛 env 를 물고 있는 프로세스가 계속 돌아 변경이 조용히 반영되지 않았다. 기동은 restart 로 한다
    // (멈춰 있으면 그냥 시작된다).
    ok = runStep(deps, log, sc[0], [...sc.slice(1), 'enable', `gitvault-live@${name}`]) && ok;
    ok = runStep(deps, log, sc[0], [...sc.slice(1), 'restart', `gitvault-live@${name}`]) && ok;
  }
  log.push(`서비스 등록: ${paths.servicePath}`);
  return { ok, log };
}

export function install(o: {
  deps: ManagerDeps;
  vaultPath: string;
  mode: InstallMode;
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
  /** 지정하면 data.json 의 AI 설정 대신 이 값을 쓴다 — `gitvault-live config` 대화형 프롬프트 전용. */
  ai?: AiEnvOverride;
}): ManagerResult {
  return applyServiceDefinition({ ...o, copyDaemon: true });
}

/**
 * 설정만 다시 심고 재시작한다(재설치 없이).
 *
 * [CRITICAL] daemon.js 를 복사하지 않는다 — 이미 설치된 daemon.js 가 그대로 있으므로 설정만 바꾸는데
 * daemon.js 원본(`deps.daemonSrc`)이 있어야 할 이유가 없다. 예전엔 install() 을 그대로 호출해 매번
 * 복사까지 했는데, 그러면 `GITVAULT_DAEMON_SRC` 없이 터미널에서 `gitvault-live config` 만 쳐도 실패했다
 * (설정을 안 바꿔도 되는데 daemon.js 원본부터 찾는 건 배보다 배꼽). `deviceId`/`remote`/`debounceMs`/`ai`
 * 를 받는 이유는 대화형 프롬프트(cli.ts runInteractiveConfig)가 사용자가 방금 답한 값을 그대로
 * 반영해야 하기 때문 — 안 주면 예전처럼 data.json 값을 그대로 다시 적용한다.
 */
export function configure(o: {
  deps: ManagerDeps;
  vaultPath: string;
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
  ai?: AiEnvOverride;
}): ManagerResult {
  const { deps, vaultPath } = o;
  const name = instanceName(vaultPath);
  const found = listInstances(deps).find((i) => i.name === name);
  // 설치가 없으면 갱신할 대상이 없다 = 실패(0 으로 끝내면 스크립트가 성공으로 오해한다).
  if (!found) return { ok: false, log: [`설치된 daemon 이 없습니다: ${name} — 먼저 install 하세요`] };
  return applyServiceDefinition({
    deps,
    vaultPath,
    mode: found.mode,
    deviceId: o.deviceId,
    remote: o.remote,
    debounceMs: o.debounceMs,
    ai: o.ai,
    copyDaemon: false,
  });
}

export function uninstall(o: { deps: ManagerDeps; vaultPath: string; purge?: boolean }): ManagerResult {
  const { deps, vaultPath } = o;
  const name = instanceName(vaultPath);
  const target = listInstances(deps).find((i) => i.name === name);
  if (!target) return { ok: false, log: [`설치된 daemon 이 없습니다: ${name}`] };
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
function removeInstance(deps: ManagerDeps, target: Instance, purge: boolean): ManagerResult {
  const log: string[] = [];
  let ok = true;
  const paths = resolvePaths({
    mode: target.mode,
    platform: deps.platform,
    name: target.name,
    home: deps.home,
  });

  // 중지·등록해제는 최선노력이다 — 이미 멈춰 있거나 로드 안 된 경우가 정상 경로에 있고, 여기서 실패해도
  // 이어지는 파일 삭제로 제거 자체는 완료된다.
  if (deps.platform === 'darwin') {
    runStep(deps, log, 'launchctl', ['unload', target.servicePath], { tolerate: true });
  } else {
    const sc = target.mode === 'system' ? ['systemctl'] : ['systemctl', '--user'];
    runStep(deps, log, sc[0], [...sc.slice(1), 'disable', '--now', `gitvault-live@${target.name}`], {
      tolerate: true,
    });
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
    ok = runStep(deps, log, sc[0], [...sc.slice(1), 'daemon-reload']) && ok;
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
  return { ok, log };
}
