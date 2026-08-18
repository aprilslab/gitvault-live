/**
 * daemon 터미널 입력 파싱 검증 — 따옴표 토크나이저 + (재사용하는) daemon CLI parseArgs 로
 * 알 수 없는 명령 거절 + vault 경로 자동 보정(canonicalArgv)까지 확인한다.
 * 실행: npm run test:terminalinput -w plugin
 */
import { tokenizeCommandLine, canonicalArgv, parseArgs } from '../src/ui/terminalInput';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  // ── 토크나이저: 공백 구분 + 따옴표 ──
  {
    const r = tokenizeCommandLine('install /v/sue --system');
    assert(r.ok && r.argv.join('|') === 'install|/v/sue|--system', '공백 구분 + 플래그 보존');
  }
  {
    const r = tokenizeCommandLine('install "/v/my vault" --device "srv 1"');
    assert(r.ok && r.argv[1] === '/v/my vault' && r.argv[3] === 'srv 1', '큰따옴표로 감싼 공백 포함 인자');
  }
  {
    const r = tokenizeCommandLine("install '/v/my vault'");
    assert(r.ok && r.argv[1] === '/v/my vault', '작은따옴표도 동일하게 지원');
  }
  {
    const r = tokenizeCommandLine('   ');
    assert(r.ok && r.argv.length === 0, '공백뿐인 입력은 빈 argv(에러 아님)');
  }
  {
    const r = tokenizeCommandLine('');
    assert(r.ok && r.argv.length === 0, '빈 입력도 빈 argv');
  }
  {
    const r = tokenizeCommandLine('status "닫히지 않음');
    assert(!r.ok && !!r.error, '닫히지 않은 따옴표는 에러');
  }
  {
    const r = tokenizeCommandLine('  status   --json  ');
    assert(r.ok && r.argv.join('|') === 'status|--json', '연속 공백은 하나로 처리, 양끝 공백 무시');
  }
  {
    const r = tokenizeCommandLine('install ""');
    assert(r.ok && r.argv.length === 2 && r.argv[1] === '', '빈 따옴표(" ")도 빈 문자열 토큰으로 보존');
  }

  // ── 알 수 없는 첫 토큰(임의 명령)은 daemon CLI 의 parseArgs 가 그대로 거절 ──
  {
    const tok = tokenizeCommandLine('bogus');
    const parsed = parseArgs(tok.argv, '/vault');
    assert(!!parsed.error && /알 수 없는 명령/.test(parsed.error), '알 수 없는 명령은 한국어 오류로 거절');
  }
  {
    const tok = tokenizeCommandLine('rm -rf /');
    const parsed = parseArgs(tok.argv, '/vault');
    assert(!!parsed.error, '임의 셸 명령(rm)도 알 수 없는 명령으로 거절 — 셸을 타지 않는다');
  }
  {
    const tok = tokenizeCommandLine('');
    const parsed = parseArgs(tok.argv, '/vault');
    assert(!!parsed.error, '빈 입력은 사용법 오류로 거절');
  }

  // ── vault 경로 자동 보정: 생략하면 이 터미널이 흉내 내는 위치(cwd=vault)로 채워진다 ──
  {
    const tok = tokenizeCommandLine('install');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(!parsed.error, '유효한 명령');
    assert(canonicalArgv(parsed).join('|') === 'install|/vault/x', 'vault 생략 시 자동으로 채워짐(동등성 보장)');
  }
  {
    const tok = tokenizeCommandLine('install /other/vault');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(canonicalArgv(parsed).join('|') === 'install|/other/vault', '명시한 vault 는 그대로 존중');
  }
  {
    const tok = tokenizeCommandLine('status');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(canonicalArgv(parsed).join('|') === 'status', 'status 는 생략 시 전체 조회 유지(vault 강제 안 함)');
  }
  {
    const tok = tokenizeCommandLine('status --json');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(canonicalArgv(parsed).join('|') === 'status|--json', 'status 옵션은 그대로 보존');
  }
  {
    const tok = tokenizeCommandLine('install --system --debounce 500');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(
      canonicalArgv(parsed).join('|') === 'install|/vault/x|--system|--debounce|500',
      '플래그와 vault 자동 보정이 함께 동작',
    );
  }
  {
    const tok = tokenizeCommandLine('logs -f');
    const parsed = parseArgs(tok.argv, '/vault/x');
    assert(canonicalArgv(parsed).join('|') === 'logs|/vault/x|--follow', 'logs -f 도 vault 보정 + canonical 플래그로 정규화');
  }

  // ── canonicalArgv 경계: uninstall --purge 왕복 ──
  {
    const parsed = parseArgs(['uninstall', '/v', '--purge'], '/cwd');
    assert(canonicalArgv(parsed).join('|') === 'uninstall|/v|--purge', 'uninstall --purge 왕복');
  }

  console.log('TERMINAL INPUT OK');
}

main();
