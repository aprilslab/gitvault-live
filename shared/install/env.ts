/**
 * vault 설정(data.json) → daemon 환경변수.
 *
 * [CRITICAL] `token` 은 **절대** env 로 나가지 않는다. daemon 인증은 기기의 git credential helper·SSH
 * 키를 재사용한다. data.json 은 읽기 전용으로만 다룬다 — 쓰면 Obsidian 이 메모리 상태로 덮어써 사라진다.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { standardToolPaths } from '../gitEnv';

export interface VaultSettings {
  deviceId?: string;
  repoUrl?: string;
  /** 존재는 알지만 **쓰지 않는다**(타입에만 둬서 실수로 퍼뜨리지 않게 명시). */
  token?: string;
  aiCommitEnabled?: boolean;
  aiBackend?: string;
  aiModel?: string;
  aiCustomCommand?: string;
}

/** vault 의 플러그인 설정을 읽는다. 없거나 깨졌으면 빈 객체(서버 설치처럼 플러그인이 없는 경우). */
export function readVaultSettings(vaultPath: string): VaultSettings {
  try {
    const raw = readFileSync(join(vaultPath, '.obsidian', 'plugins', 'gitvault-live', 'data.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as VaultSettings) : {};
  } catch {
    return {};
  }
}

/**
 * 서비스(launchd/systemd)에 심을 PATH.
 *
 * launchd 는 `/usr/bin:/bin:/usr/sbin:/sbin` 만 주고 systemd 도 그에 준한다 — 그대로 두면 daemon 이
 * `/opt/homebrew/bin` 의 `git-lfs`(CLAUDE.md 의 Electron 최소 PATH 함정과 같은 부류)와 `~/.local/bin`
 * 의 AI CLI 를 못 찾아 조용히 실패한다. node 실행부 디렉터리를 맨 앞에 두고(그 node 로 깔린 도구가
 * 우선), 표준 도구 경로 + sbin 을 잇는다. 목록은 shared/gitEnv.ts 하나에서 가져온다.
 */
export function servicePathEnv(nodeProgram: string, home: string): string {
  const nodeDir = nodeProgram ? dirname(nodeProgram) : '';
  const list = [nodeDir, ...standardToolPaths(home), '/usr/sbin', '/sbin'];
  return list.filter((p, i) => p && p !== '.' && list.indexOf(p) === i).join(':');
}

export function deriveEnv(opts: {
  vaultPath: string;
  settings: VaultSettings;
  /** 인자로 온 값이 data.json 보다 우선한다(서버 설치·명시 지정). */
  deviceId?: string;
  remote?: string;
  debounceMs?: number;
}): Record<string, string> {
  const { vaultPath, settings } = opts;
  const env: Record<string, string> = { VAULT_PATH: vaultPath };

  const deviceId = (opts.deviceId ?? settings.deviceId ?? '').trim();
  if (deviceId) env.DEVICE_ID = deviceId;

  const remote = (opts.remote ?? settings.repoUrl ?? '').trim();
  if (remote) env.REMOTE = remote; // 토큰 없는 URL — buildAuthedRemote 결과를 넣지 않는다

  if (opts.debounceMs) env.DEBOUNCE_MS = String(opts.debounceMs);

  const backend = (settings.aiBackend ?? '').trim();
  if (settings.aiCommitEnabled && backend) {
    env.AI_COMMIT = '1';
    env.AI_BACKEND = backend;
    const model = (settings.aiModel ?? '').trim();
    if (model) env.AI_MODEL = model;
    const custom = (settings.aiCustomCommand ?? '').trim();
    if (custom) env.AI_COMMAND = custom;
  }

  return env;
}
