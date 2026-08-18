/**
 * daemon 터미널 입력창 전용 — 타이핑한 한 줄을 셸을 거치지 않고 바로 argv 로 바꾼다.
 * "gitvault-live 로 알려진 명령만 실행한다"(임의 셸 명령 금지) 결정에 따라, 여기서 첫 토큰이
 * 알려진 명령인지 반드시 확인한다. 실제 검증·정규화는 daemon CLI 가 이미 갖고 있는 parseArgs 를
 * 그대로 재사용한다(Parity 원칙 — "알 수 없는 명령/옵션" 판정 로직을 두 곳에 복제하지 않는다).
 *
 * 여기서 새로 추가하는 것은 두 가지뿐이다.
 * 1) 문자열 → argv 쪼개기(따옴표 지원, 셸 없이 직접 파싱).
 * 2) vault 경로가 항상 명시되도록 정규화(canonicalArgv) — "동등성" 요구사항 때문에 필요하다.
 *    runCli 가 spawn 할 때 cwd 를 넘기지 않으므로(Obsidian 프로세스의 cwd 를 그대로 물려받는다),
 *    vault 를 생략한 채로 install/config/uninstall/logs 를 실행하면 실제로는 예측 불가능한
 *    위치를 가리킬 위험이 있다. 그래서 vault 생략 시 parseArgs 가 채워주는 값(cwd 인자로 넘긴
 *    이 vault 경로)을 항상 argv 에 명시적으로 박아 넣는다 — 그래야 화면에 보여주는 명령을 복사해
 *    아무 위치에서나 실행해도 같은 결과가 나온다.
 */
import { parseArgs, type ParsedArgs } from '../../../daemon/src/cli';

export interface TokenizeResult {
  ok: boolean;
  argv: string[];
  error?: string;
}

/** 따옴표(단일/이중)로 감싼 인자를 지원하는 최소 토크나이저. 셸은 절대 거치지 않는다. */
export function tokenizeCommandLine(line: string): TokenizeResult {
  const argv: string[] = [];
  let i = 0;
  const n = line.length;

  while (i < n) {
    while (i < n && isSpace(line[i])) i += 1;
    if (i >= n) break;

    let token = '';
    let quote: '"' | "'" | null = null;
    while (i < n && (quote !== null || !isSpace(line[i]))) {
      const ch = line[i];
      if (quote) {
        if (ch === quote) {
          quote = null;
          i += 1;
          continue;
        }
        token += ch;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      token += ch;
      i += 1;
    }
    if (quote) return { ok: false, argv: [], error: `닫히지 않은 따옴표(${quote})입니다.` };
    argv.push(token);
  }

  return { ok: true, argv };
}

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

/** ParsedArgs → 항상 vault 경로가 명시된 canonical argv(=실제로 실행·화면에 표시할 배열). */
export function canonicalArgv(p: ParsedArgs): string[] {
  const out = [p.command];
  // status 는 vault 생략 = "설치된 전체 목록"이라는 의미 있는 CLI 동작이라 강제로 채우지 않는다.
  if (p.command !== 'status' || p.vaultPath) out.push(p.vaultPath);
  if (p.mode === 'system') out.push('--system');
  if (p.purge) out.push('--purge');
  if (p.follow) out.push('--follow');
  if (p.json) out.push('--json');
  if (p.remote) out.push('--remote', p.remote);
  if (p.deviceId) out.push('--device', p.deviceId);
  if (p.debounceMs !== undefined) out.push('--debounce', String(p.debounceMs));
  if (p.yes) out.push('--yes');
  return out;
}

export { parseArgs };
export type { ParsedArgs };
