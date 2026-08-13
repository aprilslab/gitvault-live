/**
 * AI 커밋 문구 테스트 — 순수 함수(마스킹·잘라내기·정제) + 가짜 CLI 로 실행부·서비스 검증.
 * 가짜 CLI 는 `node <script>` 형태로 띄운다(shebang·chmod 불필요).
 * 실행: npm run test:aimsg -w plugin
 */
import {
  AUTO_COMMIT_SUBJECT,
  buildAiInput,
  composeSubject,
  maskSecrets,
  runAiCli,
  sanitizeSubject,
  stripAnsi,
  truncateDiff,
} from '../../shared/ai/commitMessage';
import { CommitMessageService, diffKey } from '../../shared/ai/CommitMessageService';
import { findExecutable, parseCustomCommand } from '../../shared/ai/backends';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

const ESC = '';

/** 가짜 AI CLI 스크립트를 만들고 `node <path>` 명령 문자열을 돌려준다. */
function fakeCli(dir: string, name: string, body: string): string {
  const file = join(dir, `${name}.js`);
  writeFileSync(file, body);
  return `${process.execPath} ${file}`;
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ogs-ai-'));
  try {
    // ── A) 민감정보 마스킹 ──
    {
      assert(maskSecrets('key sk-abcdefgh1234').includes('***'), 'A: sk- 토큰 마스킹');
      assert(maskSecrets('ghp_abcdefgh1234').includes('***'), 'A: github 토큰 마스킹');
      assert(!maskSecrets('비밀번호: hunter2').includes('hunter2'), 'A: 한국어 비밀번호 값 마스킹');
      assert(maskSecrets('비밀번호: hunter2').startsWith('비밀번호: '), 'A: 라벨은 남김');
      assert(!maskSecrets('password = s3cr3t!').includes('s3cr3t'), 'A: password = 값 마스킹');
      assert(maskSecrets('회의록 정리했습니다').includes('회의록'), 'A: 평범한 본문은 그대로');
    }

    // ── B) diff 잘라내기 ──
    {
      const small = 'a\nb\n';
      assert(truncateDiff(small, 1000) === small, 'B: 한계 이하면 원본 그대로');
      const big = 'x'.repeat(5000);
      const cut = truncateDiff(big, 1000);
      assert(cut.length < big.length && cut.includes('이하 생략'), 'B: 초과분은 잘리고 표시가 붙음');
      const korean = '가'.repeat(2000); // 3바이트 문자
      const kcut = truncateDiff(korean, 1000);
      assert(!kcut.includes('�'), 'B: 멀티바이트 중간 절단으로 깨진 문자가 남지 않음');
    }

    // ── C) 출력 정제 ──
    {
      assert(stripAnsi(`${ESC}[?25l회의록${ESC}[?25h`) === '회의록', 'C: ANSI 제어문자 제거');
      assert(stripAnsi('[중요] 회의록') === '[중요] 회의록', 'C: 정상 대괄호 텍스트는 보존');
      assert(sanitizeSubject('회의록 정리\n추가 설명') === '회의록 정리', 'C: 첫 줄만 채택');
      assert(sanitizeSubject('  "회의록 정리"  ') === '회의록 정리', 'C: 따옴표·공백 제거');
      assert(sanitizeSubject('`회의록 정리`') === '회의록 정리', 'C: 백틱 제거');
      assert(sanitizeSubject('## 회의록 정리') === '회의록 정리', 'C: 마크다운 헤딩 제거');
      assert(sanitizeSubject('') === null, 'C: 빈 출력 → null(폴백)');
      assert(sanitizeSubject('   \n  \n') === null, 'C: 공백뿐인 출력 → null');
      assert(sanitizeSubject('설명 '.repeat(100)) === null, 'C: 장문 설명 → null(폴백)');
      assert(sanitizeSubject('dev1: 2026-08-04T01:02:03Z') === null, 'C: 자동커밋 꼴 → null(이력에서 숨겨짐 방지)');
      // 60자 초과~180자 이하는 잘라서 쓰고, 그보다 길면(=설명문으로 판단) 폴백한다.
      const long = sanitizeSubject('가'.repeat(100));
      assert(long !== null && long.length === 60, 'C: 60자 컷');
      assert(sanitizeSubject('가'.repeat(200)) === null, 'C: 지나치게 길면 폴백');
      assert(AUTO_COMMIT_SUBJECT.test('dev1: 2026-08-04T01:02:03Z'), 'C: 자동커밋 정규식 자체 검증');
      assert(composeSubject('회의록 정리', 3) === '회의록 정리 (3개 파일)', 'C: 파일 수 부착');
    }

    // ── D) 입력 조립 ──
    {
      const text = buildAiInput({
        stat: ' note.md | 2 +-',
        mdDiff: '+회의 내용\n비밀번호: hunter2',
        otherPaths: ['첨부/그림.png'],
      });
      assert(text.includes('## 변경 요약'), 'D: stat 섹션 포함');
      assert(text.includes('## 노트 본문 변경'), 'D: 본문 섹션 포함');
      assert(text.includes('첨부/그림.png'), 'D: 기타 파일은 경로만 포함');
      assert(!text.includes('hunter2'), 'D: 본문 마스킹이 적용됨');
      const noBody = buildAiInput({ stat: ' a.png | Bin', mdDiff: '', otherPaths: ['a.png'] });
      assert(!noBody.includes('## 노트 본문 변경'), 'D: md 변경이 없으면 본문 섹션 생략');
    }

    // ── E) 백엔드 헬퍼 ──
    {
      assert(findExecutable('definitely-not-a-real-binary-xyz', '/usr/bin:/bin', false) === null, 'E: 없는 실행파일 → null');
      assert(findExecutable('sh', '/usr/bin:/bin', false) !== null, 'E: 존재하는 실행파일 절대경로 반환');
      const parsed = parseCustomCommand('  mods -m gpt-4  ');
      assert(parsed?.bin === 'mods' && parsed.args.join(' ') === '-m gpt-4', 'E: 직접 입력 명령 파싱');
      assert(parseCustomCommand('   ') === null, 'E: 빈 명령 → null');
    }

    // ── F) 실행부: 정상 / 타임아웃 / 실패 / ANSI ──
    {
      const env = { ...process.env };
      const okCmd = fakeCli(root, 'ok', 'process.stdin.resume();process.stdout.write("회의록 정리\\n");process.exit(0)');
      const [bin, script] = okCmd.split(' ');
      const okRes = await runAiCli({ bin, args: [script], stdin: 'diff', timeoutMs: 5000, cwd: root, env });
      assert(okRes.ok && sanitizeSubject(okRes.out) === '회의록 정리', 'F: 정상 출력 → 제목 추출');

      const slow = fakeCli(root, 'slow', 'setTimeout(()=>process.exit(0), 5000)');
      const slowRes = await runAiCli({
        bin,
        args: [slow.split(' ')[1]],
        stdin: 'diff',
        timeoutMs: 300,
        cwd: root,
        env,
      });
      assert(!slowRes.ok && slowRes.out.includes('시간 초과'), 'F: 느린 CLI → 타임아웃 실패');

      const bad = fakeCli(root, 'bad', 'process.stderr.write("boom\\n");process.exit(2)');
      const badRes = await runAiCli({ bin, args: [bad.split(' ')[1]], stdin: 'd', timeoutMs: 5000, cwd: root, env });
      assert(!badRes.ok && badRes.out.includes('종료코드 2'), 'F: 비정상 종료 → 실패 사유 포함');

      const ansi = fakeCli(root, 'ansi', `process.stdout.write("\\u001b[?25l노트 정리\\u001b[?25h\\n");process.exit(0)`);
      const ansiRes = await runAiCli({ bin, args: [ansi.split(' ')[1]], stdin: 'd', timeoutMs: 5000, cwd: root, env });
      assert(ansiRes.ok && sanitizeSubject(ansiRes.out) === '노트 정리', 'F: ANSI 섞인 출력도 제목으로 정리됨');

      // stdin 을 읽지 않고 바로 끝내는 CLI 에서도 EPIPE 로 죽지 않아야 한다.
      const nostdin = fakeCli(root, 'nostdin', 'process.stdout.write("요약\\n");process.exit(0)');
      const nRes = await runAiCli({
        bin,
        args: [nostdin.split(' ')[1]],
        stdin: 'x'.repeat(100000),
        timeoutMs: 5000,
        cwd: root,
        env,
      });
      assert(nRes.ok, 'F: stdin 을 안 읽는 CLI 여도 실패하지 않음');
    }

    // ── G) 서비스: 캐시·서킷브레이커 ──
    {
      const okCmd = fakeCli(root, 'svc-ok', 'process.stdin.resume();process.stdout.write("주간 노트 정리\\n");process.exit(0)');
      let cmd = okCmd;
      const svc = new CommitMessageService(
        () => ({ enabled: true, backendId: 'custom', model: '', customCommand: cmd }),
        () => undefined,
      );
      const text = buildAiInput({ stat: ' a.md | 1 +', mdDiff: '+x', otherPaths: [] });
      const input = { key: diffKey(text), text, fileCount: 2 };

      assert(svc.isActive, 'G: 설정이 갖춰지면 활성');
      const subject = await svc.subjectFor(input, 10_000);
      assert(subject === '주간 노트 정리 (2개 파일)', 'G: 생성 결과에 파일 수가 붙음');

      // 캐시 적중 — CLI 를 없는 명령으로 바꿔도 같은 key 면 결과가 나온다.
      cmd = `${process.execPath} ${join(root, 'nonexistent.js')}`;
      const cached = await svc.subjectFor(input, 50);
      assert(cached === '주간 노트 정리 (2개 파일)', 'G: 같은 diff 는 캐시 적중(재호출 없음)');

      // 다른 key + 실패하는 CLI → 폴백(null), 3회 누적되면 세션 중단
      const failCmd = fakeCli(root, 'svc-fail', 'process.stdin.resume();process.exit(3)');
      cmd = failCmd;
      for (let i = 0; i < 3; i++) {
        const other = { key: `k${i}`, text: 'diff', fileCount: 1 };
        assert((await svc.subjectFor(other, 10_000)) === null, `G: 실패 ${i + 1}회 → null 폴백`);
      }
      assert(!svc.isActive, 'G: 연속 3회 실패 후 세션 중단');
      assert(svc.lastFailure !== null, 'G: 실패 사유가 설정에 노출됨');

      svc.reset();
      cmd = okCmd;
      assert(svc.isActive, 'G: reset(설정 변경) 후 다시 활성');
    }

    console.log('AI COMMIT MESSAGE OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
