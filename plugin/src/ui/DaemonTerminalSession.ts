import type { ChildProcess } from 'child_process';
import type { DaemonVaultState } from '../sync/DaemonInstall';

// 'input': 실행 중인 명령(예: 대화형 config)에 사용자가 답으로 보낸 줄 — 자식이 다시 그려주는 게
// 아니라 터미널이 직접 에코한다(진짜 터미널이 타이핑을 즉시 보여주는 것과 같은 이유).
export type TerminalLineKind = 'cmd' | 'stdout' | 'stderr' | 'ok' | 'fail' | 'info' | 'cancelled' | 'input';

export interface TerminalLine {
  text: string;
  kind: TerminalLineKind;
}

/** 줄 수 상한 — 오래 켜둔 채로 daemon 명령을 반복 실행해도 메모리가 무한히 늘지 않게. */
const MAX_LINES = 2000;

/**
 * 입력창의 ↑/↓ 히스토리. 순수 클래스라 DOM/Obsidian 없이 검증 가능하다.
 * - 히스토리를 훑는 도중 타이핑하던 내용(draft)은 ↓ 로 맨 끝까지 오면 그대로 복원된다.
 * - 새 명령을 push 하면(=실제로 실행) 훑던 위치가 리셋되어 다음 ↑ 는 항상 방금 실행한 명령부터 시작한다.
 * - 연속 중복 실행은 한 항목으로 합친다(같은 명령 반복 실행해도 히스토리가 늘어지지 않게).
 */
export class CommandHistory {
  private entries: string[] = [];
  private index: number | null = null;
  private draft = '';

  push(cmd: string): void {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (this.entries[this.entries.length - 1] !== trimmed) this.entries.push(trimmed);
    this.index = null;
    this.draft = '';
  }

  up(current: string): string {
    if (this.entries.length === 0) return current;
    if (this.index === null) {
      this.draft = current;
      this.index = this.entries.length - 1;
    } else if (this.index > 0) {
      this.index -= 1;
    }
    return this.entries[this.index];
  }

  down(current: string): string {
    if (this.index === null) return current;
    if (this.index < this.entries.length - 1) {
      this.index += 1;
      return this.entries[this.index];
    }
    this.index = null;
    const draft = this.draft;
    this.draft = '';
    return draft;
  }
}

/**
 * 설정 탭 재렌더를 넘어 살아남는 daemon 터미널 상태 — 버퍼(scrollback)·히스토리·실행 중 프로세스.
 * Obsidian 은 다른 설정이 바뀔 때도 GitSyncSettingTab.display() 를 통째로 다시 부르며 DOM 을
 * 새로 만드는데, 이 객체는 플러그인 인스턴스에 붙어 그대로 재사용된다("상태 정합" 요구사항).
 * vault 하나당 플러그인 인스턴스가 하나라 vault 별 키잉은 불필요하다.
 *
 * `onUpdate` 는 **현재 마운트된** 터미널 뷰가 자신을 다시 그리라고 등록해 두는 콜백이다. 실행 중인
 * 명령(execute)은 이 객체를 통해서만 통신하므로, 명령이 시작된 뒤 설정 탭이 재렌더돼도(=새
 * DOM+새 onUpdate 로 교체) 다음 줄부터는 자동으로 최신 화면에 반영된다 — 예전 마운트가 들고 있던
 * 죽은 DOM 을 계속 건드릴 일이 없다.
 */
export class DaemonTerminalSession {
  readonly history = new CommandHistory();
  lines: TerminalLine[] = [];
  /** MAX_LINES 상한으로 맨 앞에서 잘려나간 누적 줄 수 — 마운트가 들고 있는 렌더 위치(절대 인덱스)를
   *  `lines` 의 상대 인덱스로 바꿀 때 필요하다(그러지 않으면 상한을 넘긴 아주 긴 세션에서 재렌더가
   *  어긋난다). */
  trimmedCount = 0;
  child: ChildProcess | null = null;
  busy = false;
  cancelRequested = false;
  startedAt: number | null = null;
  lastState: DaemonVaultState | { kind: 'unloaded' } = { kind: 'unloaded' };
  onUpdate: (() => void) | null = null;

  push(line: TerminalLine): void {
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) {
      const excess = this.lines.length - MAX_LINES;
      this.lines.splice(0, excess);
      this.trimmedCount += excess;
    }
  }

  notify(): void {
    this.onUpdate?.();
  }
}
