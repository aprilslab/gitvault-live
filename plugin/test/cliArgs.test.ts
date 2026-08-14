import { parseArgs } from '../../daemon/src/cli';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  const a = parseArgs(['install', '/v/sue'], '/cwd');
  assert(a.command === 'install' && a.vaultPath === '/v/sue' && a.mode === 'user', 'install 기본은 user 모드');

  const b = parseArgs(['install', '/v/sue', '--system'], '/cwd');
  assert(b.mode === 'system', '--system 플래그');

  const c = parseArgs(['status'], '/cwd');
  assert(c.command === 'status' && c.vaultPath === '', 'status 는 vault 없이 전체 조회');

  const d = parseArgs(['config'], '/cwd');
  assert(d.vaultPath === '/cwd', 'vault 생략 시 cwd 사용');

  const e = parseArgs(['uninstall', '/v/sue', '--purge'], '/cwd');
  assert(e.purge === true, '--purge 플래그');

  const f = parseArgs(['logs', '/v/sue', '-f'], '/cwd');
  assert(f.follow === true, '-f 플래그');

  const g = parseArgs(['bogus'], '/cwd');
  assert(!!g.error, '알 수 없는 명령은 error');

  const h = parseArgs([], '/cwd');
  assert(!!h.error, '명령 없으면 error(사용법 출력)');

  const i = parseArgs(['install', '/v/sue', '--remote', 'https://example.com/r.git', '--device', 'srv-1', '--debounce', '500'], '/cwd');
  assert(i.remote === 'https://example.com/r.git', '--remote 파싱');
  assert(i.deviceId === 'srv-1', '--device 파싱');
  assert(i.debounceMs === 500, '--debounce 파싱');

  const j = parseArgs(['install', '/v/sue'], '/cwd');
  assert(j.remote === undefined, '--remote 없으면 undefined');
  assert(j.deviceId === undefined, '--device 없으면 undefined');
  assert(j.debounceMs === undefined, '--debounce 없으면 undefined');

  const k = parseArgs(['install', '/v/sue', '--debounce', 'abc'], '/cwd');
  assert(k.debounceMs === undefined, '--debounce 값이 숫자가 아니면 크래시 없이 무시');

  const l = parseArgs(['install', '/v/sue', '--system', '--remote', 'https://example.com/r.git', '--device', 'srv-1'], '/cwd');
  assert(l.mode === 'system' && l.remote === 'https://example.com/r.git' && l.deviceId === 'srv-1', '--system 과 조합');

  const m = parseArgs(['install', '--remote', 'https://example.com/r.git', '--device', 'srv-1'], '/cwd');
  assert(m.vaultPath === '/cwd' && m.remote === 'https://example.com/r.git' && m.deviceId === 'srv-1', 'vault 생략(위치인자 없음) 과 조합');

  console.log('CLI ARGS OK');
}

main();
