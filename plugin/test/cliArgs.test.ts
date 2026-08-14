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

  console.log('CLI ARGS OK');
}

main();
