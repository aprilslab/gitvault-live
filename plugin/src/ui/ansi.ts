/**
 * ANSI SGR(색상) 이스케이프를 순수 함수로 파싱한다 — daemon 터미널 로그가 CLI(및 그 하위 프로세스)
 * 가 실제로 찍는 색을 그대로 보여주기 위해서다. xterm.js 같은 프런트엔드 의존성을 새로 들이지
 * 않기로 한 결정에 따라, 우리가 필요한 만큼만(30-37/90-97 전경색, bold, reset) 직접 구현한다.
 *
 * shared/ai/commitMessage.ts 의 stripAnsi 는 반대 방향(색을 버리고 텍스트만 남김 — AI 커밋 문구
 * 정제용)이라 여기와 병합하지 않는다. 이쪽은 UI 레이어 전용이고 스타일 정보를 보존해야 한다.
 *
 * 처리하지 못하는 시퀀스(커서 이동·화면 지우기·OSC 등)는 화면에 깨진 문자로 남기지 않고
 * 조용히 삼킨다 — "지원 범위 밖은 무시, 단 원문 이스케이프 바이트가 결과에 남으면 안 된다"는
 * 원칙을 지킨다.
 */

const ESC = '\u001b';

export type AnsiColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'bright-black'
  | 'bright-red'
  | 'bright-green'
  | 'bright-yellow'
  | 'bright-blue'
  | 'bright-magenta'
  | 'bright-cyan'
  | 'bright-white';

export interface AnsiSegment {
  text: string;
  fg?: AnsiColor;
  bold: boolean;
}

const SGR_FG: Record<number, AnsiColor> = {
  30: 'black',
  31: 'red',
  32: 'green',
  33: 'yellow',
  34: 'blue',
  35: 'magenta',
  36: 'cyan',
  37: 'white',
  90: 'bright-black',
  91: 'bright-red',
  92: 'bright-green',
  93: 'bright-yellow',
  94: 'bright-blue',
  95: 'bright-magenta',
  96: 'bright-cyan',
  97: 'bright-white',
};

// CSI: ESC '[' 파라미터바이트(0x30-0x3F) 중간바이트(0x20-0x2F) 최종바이트(0x40-0x7E). ECMA-48 표준 범위.
const CSI_RE = /^\u001b\[[0-9;:<=>?]*[ -/]*[@-~]/;

/** ANSI 이스케이프가 섞인 문자열을 스타일 구간(segment) 배열로 바꾼다. DOM 을 만들지 않는 순수 함수. */
export function parseAnsi(input: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let fg: AnsiColor | undefined;
  let bold = false;
  let buf = '';
  let i = 0;
  const n = input.length;

  const flush = (): void => {
    if (buf) {
      segments.push({ text: buf, fg, bold });
      buf = '';
    }
  };

  while (i < n) {
    const ch = input[i];
    if (ch !== ESC) {
      buf += ch;
      i += 1;
      continue;
    }

    const csi = CSI_RE.exec(input.slice(i));
    if (csi) {
      const seq = csi[0];
      if (seq[seq.length - 1] === 'm') {
        flush();
        const next = applySgr(seq, { fg, bold });
        fg = next.fg;
        bold = next.bold;
      }
      // 그 외 CSI(커서 이동·화면/줄 지우기 등)는 화면에 아무 영향 없이 소비만 한다.
      i += seq.length;
      continue;
    }

    if (input[i + 1] === ']') {
      // OSC(터미널 제목 등): ESC ']' ... BEL 또는 ESC '\' 로 종료.
      const bel = input.indexOf('\u0007', i);
      const st = input.indexOf(`${ESC}\\`, i);
      let end = -1;
      if (bel !== -1) end = bel + 1;
      if (st !== -1 && (end === -1 || st < end)) end = st + 2;
      i = end !== -1 ? end : n; // 종료자를 못 찾으면(잘린 스트림) 나머지를 통째로 버린다.
      continue;
    }

    // 그 외 알 수 없는 이스케이프(ESC 7/8/c/M 등 2바이트 제어) — ESC 와 다음 한 글자만 조용히 버린다.
    i += input[i + 1] !== undefined ? 2 : 1;
  }

  flush();
  return segments;
}

function applySgr(seq: string, state: { fg?: AnsiColor; bold: boolean }): { fg?: AnsiColor; bold: boolean } {
  const params = seq.slice(2, -1); // "ESC[" 와 마지막 "m" 을 뺀 파라미터 구간
  const codes = params
    .split(';')
    .filter((p) => p !== '')
    .map(Number);
  if (codes.length === 0) codes.push(0);

  let { fg, bold } = state;
  for (const code of codes) {
    if (Number.isNaN(code)) continue;
    if (code === 0) {
      fg = undefined;
      bold = false;
    } else if (code === 1) {
      bold = true;
    } else if (code === 22) {
      bold = false;
    } else if (code === 39) {
      fg = undefined;
    } else if (SGR_FG[code]) {
      fg = SGR_FG[code];
    }
    // 배경색·밑줄·256색 등 나머지 코드는 지원 범위 밖 — 조용히 무시한다.
  }
  return { fg, bold };
}

/** 테스트/검증용: 문자열에 원문 ESC 바이트가 남아있는지 확인한다. */
export function hasRawEscape(s: string): boolean {
  return s.includes(ESC);
}
