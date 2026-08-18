/**
 * ANSI 파서 검증 — 색상·bold·reset 적용, 처리 못하는 시퀀스는 조용히 무시, 원문 이스케이프
 * 바이트가 결과에 남지 않는지 확인한다. 순수 함수라 DOM/Obsidian 없이 바로 검증할 수 있다.
 * 실행: npm run test:ansi -w plugin
 */
import { parseAnsi, hasRawEscape } from '../src/ui/ansi';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

const ESC = '\u001b';

function main(): void {
  // 평범한 텍스트는 그대로
  {
    const segs = parseAnsi('안녕하세요');
    assert(segs.length === 1 && segs[0].text === '안녕하세요', '평범한 텍스트는 변형 없이 한 구간');
    assert(!segs[0].fg && segs[0].bold === false, '색·bold 없음');
  }

  // 전경색
  {
    const segs = parseAnsi(`${ESC}[31m실패${ESC}[0m`);
    assert(segs.length === 1 && segs[0].text === '실패' && segs[0].fg === 'red', '31m → red');
  }

  // bright 색
  {
    const segs = parseAnsi(`${ESC}[92m성공${ESC}[0m`);
    assert(segs[0].fg === 'bright-green', '92m → bright-green');
  }

  // bold
  {
    const segs = parseAnsi(`${ESC}[1m강조${ESC}[0m`);
    assert(segs[0].bold === true, '1m → bold');
  }

  // 색 + bold 동시 적용(세미콜론으로 이어진 여러 코드)
  {
    const segs = parseAnsi(`${ESC}[1;31m위험${ESC}[0m`);
    assert(segs[0].fg === 'red' && segs[0].bold === true, '1;31m → bold+red 동시 적용');
  }

  // reset 이후 스타일 해제
  {
    const segs = parseAnsi(`${ESC}[31m빨강${ESC}[0m기본`);
    assert(segs.length === 2 && segs[1].text === '기본' && !segs[1].fg && !segs[1].bold, 'reset 이후 스타일 해제');
  }

  // 22m(bold off)만 단독으로 색은 유지한 채 bold 만 해제
  {
    const segs = parseAnsi(`${ESC}[1;32m굵게${ESC}[22m안굵게`);
    assert(segs[0].bold === true && segs[0].fg === 'green', '첫 구간: bold+green');
    assert(segs[1].bold === false && segs[1].fg === 'green', '22m 은 bold 만 끄고 색은 유지');
  }

  // 알 수 없는 CSI(커서 숨김/보임)는 텍스트에 영향 없이 소비됨
  {
    const segs = parseAnsi(`${ESC}[?25l보임${ESC}[?25h`);
    assert(segs.length === 1 && segs[0].text === '보임', '커서 제어 시퀀스는 텍스트에 영향 없이 소비됨');
  }

  // 화면/줄 지우기 시퀀스도 무시
  {
    const segs = parseAnsi(`${ESC}[2K지움`);
    assert(segs.length === 1 && segs[0].text === '지움', '화면 지우기 시퀀스도 무시');
  }

  // OSC 시퀀스(터미널 제목 등, BEL 종료)도 무시
  {
    const segs = parseAnsi(`${ESC}]0;title본문`);
    assert(segs.length === 1 && segs[0].text === '본문', 'BEL 로 끝나는 OSC 시퀀스는 텍스트에 남지 않음');
  }

  // OSC 시퀀스(ESC \ 종료)도 무시
  {
    const segs = parseAnsi(`${ESC}]0;title${ESC}\\본문`);
    assert(segs.length === 1 && segs[0].text === '본문', 'ST(ESC \\) 로 끝나는 OSC 시퀀스도 무시');
  }

  // 지원 범위 밖 확장 코드(256색 등)는 무시하고 크래시하지 않음
  {
    const segs = parseAnsi(`${ESC}[38;5;196m확장색`);
    assert(segs.length === 1 && segs[0].text === '확장색' && !segs[0].fg, '지원 범위 밖 코드는 무시(크래시 없음)');
  }

  // 여러 색이 연속으로 섞인 실제 CLI 출력과 유사한 문자열
  {
    const complex = `${ESC}[1;33m경고${ESC}[0m 평문 ${ESC}[31m오류${ESC}[0m`;
    const segs = parseAnsi(complex);
    const joined = segs.map((s) => s.text).join('');
    assert(joined === '경고 평문 오류', '이스케이프를 걷어낸 순수 텍스트가 정확히 일치');
    assert(!hasRawEscape(joined), '결과 텍스트에 원문 ESC 바이트가 전혀 남지 않는다');
    assert(segs[0].fg === 'yellow' && segs[0].bold === true, '첫 구간: bold+yellow');
    assert(!segs[1].fg && !segs[1].bold, '중간 평문 구간: 스타일 없음');
    assert(segs[2].fg === 'red', '마지막 구간: red');
  }

  // 스트림 중간에 잘린 불완전 이스케이프도 무한루프 없이 안전하게 종료
  {
    const segs = parseAnsi(`${ESC}[31`);
    const joined = segs.map((s) => s.text).join('');
    assert(!hasRawEscape(joined), '잘린 이스케이프도 원문 ESC 바이트를 남기지 않음');
  }
  {
    // 문자열이 ESC 하나로 끝나는 극단적인 경우도 무한루프 없이 종료.
    const segs = parseAnsi(`평문${ESC}`);
    const joined = segs.map((s) => s.text).join('');
    assert(!hasRawEscape(joined), '문자열이 ESC 로 끝나도 안전하게 종료');
  }

  console.log('ANSI PARSER OK');
}

main();
