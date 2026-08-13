/**
 * 저장 커밋 제목을 AI CLI 로 생성 — 프롬프트 조립 / 입력 가공 / 출력 정제 / CLI 실행.
 *
 * 순수 함수와 실행부를 나눠 둔다. 순수 함수(마스킹·잘라내기·정제)는 테스트로 고정하고,
 * 실행부는 타임아웃·비정상 출력에서 반드시 null 을 돌려 호출자가 폴백하도록 만든다.
 * 실패는 전부 조용한 폴백 — 저장 자체는 절대 막지 않는다.
 */
import { spawn } from 'child_process';

/** AI 에 넘길 diff 본문 상한. 초과분은 잘라내고 표시를 남긴다. */
export const DIFF_LIMIT_BYTES = 40 * 1024;
/** 커밋 제목 최대 길이. */
export const SUBJECT_MAX = 60;

/**
 * 이력 패널에서 숨겨지는 자동 커밋 subject 패턴 (`<token>: <ISO-8601>`).
 * AI 가 우연히 이 꼴을 뱉으면 저장 커밋이 이력에서 사라지므로 폴백 처리한다.
 * (GitManager 의 이력 필터가 이 상수를 함께 쓴다.)
 */
export const AUTO_COMMIT_SUBJECT = /^\S+: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export const PROMPT = [
  '다음은 Obsidian 노트 저장소의 변경 내용(git diff)이다.',
  '이 변경을 요약하는 한국어 제목을 한 줄로 만들어라.',
  '',
  '규칙:',
  '- 한 줄, 40자 이내',
  '- 무엇이 바뀌었는지 내용 중심으로 (파일 개수나 시각은 쓰지 마라)',
  '- 따옴표·마크다운·접두사 없이 제목 문장만 출력',
  '- 설명하지 말고, 파일을 읽거나 명령을 실행하지 마라',
].join('\n');

/**
 * 노트에 적힌 비밀번호·토큰을 가린다. 오탐·미탐이 있지만 비용이 거의 없는 보험이다.
 * (vault 는 개인 메모라 "OO사이트 비밀번호 abc123" 같은 줄이 흔하다.)
 */
export function maskSecrets(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{12,})/g, '***')
    .replace(/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g, '***') // JWT
    .replace(
      /((?:비밀번호|비번|패스워드|password|passwd|pwd|token|api[_-]?key|secret)\s*[:=]\s*)(\S+)/gi,
      (_m, head: string) => `${head}***`,
    );
}

/** UTF-8 바이트 기준으로 자른다(멀티바이트 중간 절단 방지 — Buffer 경계 보정). */
export function truncateDiff(diff: string, limitBytes: number = DIFF_LIMIT_BYTES): string {
  const buf = Buffer.from(diff, 'utf8');
  if (buf.length <= limitBytes) return diff;
  // toString 은 잘린 멀티바이트를 U+FFFD 로 바꾸므로, 마지막 깨진 문자를 떼어낸다.
  const cut = buf.subarray(0, limitBytes).toString('utf8').replace(/�+$/, '');
  return `${cut}\n… (이하 생략 — 변경이 많아 일부만 전달)`;
}

export interface AiInputParts {
  /** `git diff --stat` 결과 (항상 포함). */
  stat: string;
  /** `.md` 파일들의 diff 본문. */
  mdDiff: string;
  /** 본문을 싣지 않는 파일 경로(이미지·PDF 등). */
  otherPaths: string[];
}

/** AI 에 stdin 으로 넘길 본문을 조립한다. 마스킹 → 잘라내기 순. */
export function buildAiInput(parts: AiInputParts): string {
  const sections = [`## 변경 요약\n${parts.stat.trim()}`];
  const body = truncateDiff(maskSecrets(parts.mdDiff).trim());
  if (body) sections.push(`## 노트 본문 변경\n${body}`);
  if (parts.otherPaths.length > 0) {
    sections.push(`## 기타 변경 파일 (본문 미포함)\n${parts.otherPaths.map((p) => `- ${p}`).join('\n')}`);
  }
  return sections.join('\n\n');
}

/** ANSI 이스케이프 제거 — ollama 등은 커서 제어 시퀀스를 출력에 섞는다(실측). */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\[[0-9;?]*[A-Za-z]/g, '').replace(/\][^]*/g, '');
}

/**
 * CLI 원문 출력 → 커밋 제목. 규칙에 안 맞으면 null(=폴백).
 * 첫 줄만 채택하고 장식을 걷어낸 뒤 길이를 자른다.
 */
export function sanitizeSubject(raw: string): string | null {
  const first = stripAnsi(raw)
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return null;

  const cleaned = first
    .replace(/^[`"'*#\s-]+/, '')
    .replace(/[`"'*\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  // 모델이 설명문을 뱉은 경우(줄바꿈 없이 장문) 앞부분만 쓰면 뜻이 잘리므로 그냥 폴백한다.
  if (cleaned.length > SUBJECT_MAX * 3) return null;
  const subject = cleaned.length > SUBJECT_MAX ? cleaned.slice(0, SUBJECT_MAX).trimEnd() : cleaned;
  if (AUTO_COMMIT_SUBJECT.test(subject)) return null; // 이력 패널에서 숨겨지는 꼴
  return subject;
}

/** 최종 제목: 요약 + 기계적 파일 수(환각 방지 앵커). */
export function composeSubject(summary: string, fileCount: number): string {
  return `${summary} (${fileCount}개 파일)`;
}

export interface RunResult {
  ok: boolean;
  /** 성공 시 stdout, 실패 시 사람이 읽을 사유. */
  out: string;
}

export interface RunOptions {
  /** 실행파일 절대경로(PATH 탐색은 호출자가 끝낸 상태). */
  bin: string;
  args: string[];
  /** stdin 으로 넘길 diff 본문. */
  stdin: string;
  timeoutMs: number;
  /** vault 밖 임시 디렉터리 — 에이전틱 CLI 가 vault 파일에 접근하지 못하게. */
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * AI CLI 를 1회 실행한다. 타임아웃이면 프로세스를 죽이고 실패로 돌린다.
 * 예외를 던지지 않는다 — 호출자는 ok 만 보고 폴백하면 된다.
 */
export function runAiCli(opts: RunOptions): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let child;
    try {
      child = spawn(opts.bin, opts.args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
    } catch (e) {
      resolve({ ok: false, out: `실행 실패: ${String(e)}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r: RunResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, out: `시간 초과 (${Math.round(opts.timeoutMs / 1000)}초)` });
    }, opts.timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (e) => finish({ ok: false, out: `실행 실패: ${e.message}` }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true, out: stdout });
      else finish({ ok: false, out: `종료코드 ${code}: ${stripAnsi(stderr).split('\n')[0].slice(0, 120)}` });
    });

    // stdin 이 막혀도(CLI 가 안 읽어도) 죽지 않게 EPIPE 무시.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.stdin, 'utf8');
  });
}
