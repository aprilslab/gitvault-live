/**
 * daemon 터미널 입력창의 ↑/↓ 히스토리 내비게이션 — 순수 클래스라 DOM 없이 검증한다.
 * 실행: npm run test:cmdhistory -w plugin
 */
import { CommandHistory } from '../src/ui/DaemonTerminalSession';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  // 비어있을 때는 입력값 그대로(경계)
  {
    const h = new CommandHistory();
    assert(h.up('') === '', '비어있으면 ↑ 눌러도 그대로');
    assert(h.down('draft') === 'draft', '비어있으면 ↓ 눌러도 그대로');
  }

  // 기본 왕복 — draft(↑ 로 진입하기 직전 입력창 내용)는 처음 ↑ 를 누른 시점에 한 번만 저장된다.
  // 이미 훑는 중일 때 up()/down() 에 넘기는 current 는 그 사이엔 쓰이지 않는다(실제 입력창도
  // 훑는 동안은 값이 히스토리 항목으로 대체돼 있어 같은 텍스트를 계속 넘기게 된다).
  {
    const h = new CommandHistory();
    h.push('status');
    h.push('install /v');
    h.push('config /v');

    assert(h.up('내가 치던 것') === 'config /v', '↑ 첫 번째는 가장 최근 명령(동시에 현재 초안을 저장)');
    assert(h.up('') === 'install /v', '↑ 두 번째는 그 이전 명령');
    assert(h.up('') === 'status', '↑ 세 번째는 가장 오래된 명령');
    assert(h.up('') === 'status', '↑ 맨 위 경계에서 더 눌러도 멈춤');

    assert(h.down('') === 'install /v', '↓ 로 다시 최근 쪽으로');
    assert(h.down('') === 'config /v', '↓ 계속하면 최신 명령으로');
    assert(h.down('') === '내가 치던 것', '↓ 로 맨 끝을 넘으면 처음 저장해둔 초안으로 복귀');
  }

  // 초안 보존: 타이핑 중 ↑ 로 히스토리에 들어갔다가 ↓ 로 맨 끝까지 오면 원래 초안이 복원된다
  {
    const h = new CommandHistory();
    h.push('a');
    h.push('b');
    assert(h.up('내가 타이핑하던 중') === 'b', '↑ 진입 시 현재 초안을 저장');
    assert(h.up('') === 'a', '계속 ↑');
    assert(h.down('') === 'b', '↓');
    assert(h.down('') === '내가 타이핑하던 중', '↓ 로 끝까지 오면 저장해둔 초안 복원');
  }

  // 새 명령을 실행(push)하면 내비게이션 위치가 리셋된다
  {
    const h = new CommandHistory();
    h.push('one');
    h.push('two');
    h.up('');
    h.up('');
    h.push('three'); // 새 실행 → 위치 리셋
    assert(h.up('') === 'three', 'push 이후 ↑ 는 방금 실행한 명령부터 다시 시작');
  }

  // 빈 문자열/공백뿐인 명령은 히스토리에 기록하지 않는다
  {
    const h = new CommandHistory();
    h.push('  ');
    assert(h.up('x') === 'x', '빈 명령은 기록되지 않아 히스토리가 비어있다');
  }

  // 연속 중복은 한 번만 기록
  {
    const h = new CommandHistory();
    h.push('status');
    h.push('status');
    h.push('status');
    assert(h.up('') === 'status', '연속 중복은 1개로 합쳐짐');
    assert(h.up('') === 'status', '더 위로 가도 여전히 status(중복 저장 안 됐으므로 이게 끝)');
  }

  console.log('COMMAND HISTORY OK');
}

main();
