import { deriveEnv, readVaultSettings } from '../../shared/install/env';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  const root = mkdtempSync(join(tmpdir(), 'ogs-env-'));
  try {
    // data.json 읽기
    const vault = join(root, 'vault');
    mkdirSync(join(vault, '.obsidian', 'plugins', 'gitvault-live'), { recursive: true });
    writeFileSync(
      join(vault, '.obsidian', 'plugins', 'gitvault-live', 'data.json'),
      JSON.stringify({
        deviceId: 'dev-abc',
        repoUrl: 'https://github.com/o/r.git',
        token: 'ghp_SUPERSECRET',
        aiCommitEnabled: true,
        aiBackend: 'claude',
        aiModel: '',
        aiCustomCommand: '',
      }),
    );
    const s = readVaultSettings(vault);
    assert(s.deviceId === 'dev-abc', 'data.json 에서 deviceId 읽음');

    const env = deriveEnv({ vaultPath: vault, settings: s });
    assert(env.VAULT_PATH === vault, 'VAULT_PATH');
    assert(env.DEVICE_ID === 'dev-abc', 'DEVICE_ID');
    assert(env.REMOTE === 'https://github.com/o/r.git', 'REMOTE');
    assert(env.AI_COMMIT === '1' && env.AI_BACKEND === 'claude', 'AI 설정 반영');
    assert(!('AI_MODEL' in env), '빈 모델은 넣지 않음');

    // [CRITICAL] 토큰이 어떤 키로도 새면 안 된다
    const serialized = JSON.stringify(env);
    assert(!serialized.includes('ghp_SUPERSECRET'), '토큰이 env 에 들어가지 않음');
    assert(!serialized.includes('ghp_'), '토큰 접두사조차 없음');

    // AI 꺼짐 → 관련 키 없음
    const off = deriveEnv({ vaultPath: vault, settings: { ...s, aiCommitEnabled: false } });
    assert(!('AI_COMMIT' in off), 'AI 꺼짐이면 AI_COMMIT 없음');

    // 백엔드 미선택이면 켜도 넣지 않는다(daemon 이 어차피 못 쓴다)
    const noBackend = deriveEnv({ vaultPath: vault, settings: { ...s, aiBackend: '' } });
    assert(!('AI_COMMIT' in noBackend), '백엔드 미선택이면 AI env 없음');

    // data.json 이 없는 vault(서버 설치) → 인자만 사용
    const bare = join(root, 'bare');
    mkdirSync(bare);
    assert(Object.keys(readVaultSettings(bare)).length === 0, 'data.json 없으면 빈 설정');
    const manual = deriveEnv({
      vaultPath: bare,
      settings: {},
      deviceId: 'server-1',
      remote: 'https://git.example.com/r.git',
      debounceMs: 5000,
    });
    assert(manual.DEVICE_ID === 'server-1', '인자 deviceId 사용');
    assert(manual.REMOTE === 'https://git.example.com/r.git', '인자 remote 사용');
    assert(manual.DEBOUNCE_MS === '5000', 'debounceMs 반영');

    // 깨진 JSON 도 죽지 않는다
    const broken = join(root, 'broken');
    mkdirSync(join(broken, '.obsidian', 'plugins', 'gitvault-live'), { recursive: true });
    writeFileSync(join(broken, '.obsidian', 'plugins', 'gitvault-live', 'data.json'), '{ not json');
    assert(Object.keys(readVaultSettings(broken)).length === 0, '깨진 data.json → 빈 설정');

    console.log('INSTALL ENV OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
