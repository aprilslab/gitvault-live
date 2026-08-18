import { ButtonComponent, Setting } from 'obsidian';
import { homedir } from 'os';
import type GitSyncPlugin from '../main';
import { daemonStateForVault, killCliProcess, writeToChildStdin, type DaemonVaultState } from '../sync/DaemonInstall';
import { DaemonTerminalSession, type TerminalLine } from './DaemonTerminalSession';
import { tokenizeCommandLine, canonicalArgv, parseArgs } from './terminalInput';
import { parseAnsi } from './ansi';

/**
 * 진짜 터미널처럼 보이고 동작하는 daemon 실행 영역 — 상태 행 + 버튼 + 스크롤백 로그 + 입력창.
 * xterm.js 등 프런트엔드 의존성을 새로 들이지 않기로 한 결정에 따라 전부 순수 DOM 으로 그린다.
 *
 * [핵심] 이 함수는 매번 새 DOM 을 만들지만, 실제 상태(scrollback·히스토리·실행 중 프로세스)는
 * `plugin.getDaemonTerminalSession()` 이 돌려주는 세션 객체 하나에 산다. Obsidian 이 설정 탭을
 * 재렌더(display() 재호출)해도 이 세션은 그대로 살아남는다 — 그래서 "재렌더해도 로그가 사라지지
 * 않는다"가 성립한다. 살아있는 실행(execute)은 이 세션을 통해서만 화면과 통신하므로(session.notify),
 * 명령이 도는 중에 설정 탭이 다시 그려져도 다음 줄부터는 새 DOM 에 자동으로 이어진다.
 *
 * [중요] mount 자체는 CLI 를 부르지 않는다 — 과거 회귀(baee944)가 "화면을 열 때마다 조회가
 * 쌓인다"였다. 상태는 세션에 캐시된 마지막 값을 그대로 보여주고, [새로고침]/명령 실행 이후에만
 * 갱신한다.
 */
export function mountDaemonTerminal(containerEl: HTMLElement, plugin: GitSyncPlugin, base: string): void {
  const session = plugin.getDaemonTerminalSession();

  const statusRow = new Setting(containerEl).setName('상태');
  const statusText = statusRow.descEl.createEl('div', { cls: 'ogs-daemon-status-text' });
  const warningText = statusRow.descEl.createEl('div', { cls: 'ogs-daemon-warning' });

  let installBtn!: ButtonComponent;
  let configBtn!: ButtonComponent;
  let removeBtn!: ButtonComponent;
  let refreshBtn!: ButtonComponent;
  new Setting(containerEl)
    .setDesc('설정 다시 적용: 플러그인 설정(AI 문구 등)을 daemon 에 반영합니다. 버튼은 아래 터미널과 같은 경로로 실행됩니다.')
    .addButton((b) => {
      installBtn = b;
      b.onClick(() => void execute(['install']));
    })
    .addButton((b) => {
      configBtn = b.setButtonText('설정 다시 적용');
      // --yes: 이 버튼은 "플러그인 설정을 그대로 반영"이 계약이다 — config 가 기본으로 대화형이 된
      // 뒤에도 버튼 클릭은 질문 없이 곧장 적용해야 한다(대화형은 터미널에 직접 타이핑할 때만).
      b.onClick(() => void execute(['config', '--yes']));
    })
    .addButton((b) => {
      removeBtn = b.setButtonText('제거').setWarning();
      b.onClick(() => void execute(['uninstall']));
    })
    .addButton((b) => {
      refreshBtn = b.setButtonText('새로고침');
      // status 는 vault 인자를 생략하면(터미널에 그냥 "status"만 쳤을 때와 달리) 전체 목록으로
      // 빠진다 — 버튼은 "이 vault" 전용이라는 원래 설계를 지키려면 여기서만 명시적으로 붙여야 한다.
      b.onClick(() => void execute(['status', base]));
    });

  new Setting(containerEl).setName('터미널').setHeading();
  containerEl.createEl('p', {
    cls: 'setting-item-description',
    text: 'gitvault-live 로 알려진 명령만 실행됩니다(install · config · status · uninstall · logs). 임의 셸 명령은 거절됩니다.',
  });

  const term = containerEl.createDiv({ cls: 'ogs-terminal' });
  const logEl = term.createDiv({ cls: 'ogs-terminal-log' });
  const runStatusEl = term.createDiv({ cls: 'ogs-terminal-run-status' });
  const inputRow = term.createDiv({ cls: 'ogs-terminal-input-row' });
  const inputEl = inputRow.createEl('input', {
    cls: 'ogs-terminal-input',
    attr: { type: 'text', spellcheck: 'false' },
  });
  inputEl.placeholder = 'gitvault-live 명령 입력 — install · config · status · uninstall · logs';
  const runBtn = inputRow.createEl('button', { text: '실행', cls: 'mod-cta ogs-terminal-run-btn' });
  const cancelBtn = inputRow.createEl('button', { text: '중단', cls: 'mod-warning ogs-terminal-cancel-btn' });

  let renderedCount = 0;
  let pinnedToBottom = true;
  let placeholderEl: HTMLElement | null = null;

  logEl.addEventListener('scroll', () => {
    const threshold = 4; // px — 딱 맞아떨어지지 않는 소수점 스크롤 오차 허용
    pinnedToBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight <= threshold;
  });

  session.onUpdate = syncDom;
  syncDom(); // 세션에 쌓여있던 scrollback 을 그대로 복원 — CLI 는 부르지 않는다.

  inputEl.addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter') {
      evt.preventDefault();
      submit();
    } else if (evt.key === 'ArrowUp') {
      evt.preventDefault();
      inputEl.value = session.history.up(inputEl.value);
    } else if (evt.key === 'ArrowDown') {
      evt.preventDefault();
      inputEl.value = session.history.down(inputEl.value);
    }
  });
  runBtn.addEventListener('click', () => submit());
  cancelBtn.addEventListener('click', () => cancel());

  // ── 렌더 ────────────────────────────────────────────────────────────────

  function ensurePlaceholder(): void {
    if (session.lines.length > 0) {
      placeholderEl?.remove();
      placeholderEl = null;
      return;
    }
    if (!placeholderEl) {
      placeholderEl = logEl.createDiv({
        cls: 'ogs-terminal-placeholder',
        text: '아직 실행한 명령이 없습니다 — 아래 입력창에 명령을 치거나 위 버튼을 눌러보세요.',
      });
    }
  }

  function appendLineEl(line: TerminalLine): void {
    const div = logEl.createDiv({ cls: `ogs-terminal-line is-${line.kind}` });
    for (const seg of parseAnsi(line.text)) {
      const cls = ['ogs-terminal-span'];
      if (seg.fg) cls.push(`ogs-ansi-fg-${seg.fg}`);
      if (seg.bold) cls.push('ogs-ansi-bold');
      div.createSpan({ cls: cls.join(' '), text: seg.text });
    }
  }

  function updateRunStatus(): void {
    if (session.busy && session.startedAt !== null) {
      const elapsedMs = Date.now() - session.startedAt;
      const frame = SPINNER[Math.floor(elapsedMs / 120) % SPINNER.length];
      // "입력 가능" 안내 — 실행 중인 명령이 대화형 질문(예: config)을 기다리고 있을 수 있다.
      // 자식이 실제로 stdin 을 읽는 중인지는 부모가 알 수 없으니 단정하지 않고 "가능"만 알린다.
      runStatusEl.setText(`${frame} 실행 중… ${(elapsedMs / 1000).toFixed(1)}초 · 입력 가능(질문이 있으면 아래에 답하세요)`);
      runStatusEl.show();
    } else {
      runStatusEl.setText('');
      runStatusEl.hide();
    }
    // 입력창은 실행 중에도 잠그지 않는다 — 대화형 config 질문에 답할 유일한 통로다. 새 명령을
    // 동시에 시작하는 것만 막으면 되므로(동시 실행 방지) [실행] 버튼만 잠근다.
    inputEl.disabled = false;
    inputEl.placeholder = session.busy
      ? '실행 중인 명령에 보낼 답을 입력하고 Enter'
      : 'gitvault-live 명령 입력 — install · config · status · uninstall · logs';
    runBtn.toggleAttribute('disabled', session.busy);
    cancelBtn.toggleAttribute('disabled', !session.busy);
  }

  function renderStatusRow(): void {
    const line = describeState(session.lastState);
    statusText.setText(line.text);
    statusText.removeClass('is-on', 'is-warn', 'is-off');
    statusText.addClass(`is-${line.dot}`);
    warningText.setText(line.warning ?? '');
    warningText.toggle(!!line.warning);

    const installed = session.lastState.kind === 'installed';
    installBtn.setButtonText(installed ? '재설치' : '설치');
    installBtn.setDisabled(session.busy);
    configBtn.setDisabled(session.busy);
    removeBtn.setDisabled(session.busy);
    refreshBtn.setDisabled(session.busy);
  }

  function syncDom(): void {
    if (renderedCount < session.trimmedCount) {
      // 오래된 scrollback 이 상한(MAX_LINES)으로 잘려나가 이 마운트의 렌더 위치가 무효화됐다 —
      // 아주 긴 세션에서만 벌어지는 드문 경로. 통째로 다시 그린다.
      logEl.empty();
      placeholderEl = null;
      renderedCount = session.trimmedCount;
    }
    ensurePlaceholder();
    while (renderedCount < session.trimmedCount + session.lines.length) {
      appendLineEl(session.lines[renderedCount - session.trimmedCount]);
      renderedCount += 1;
    }
    if (pinnedToBottom) logEl.scrollTop = logEl.scrollHeight;
    updateRunStatus();
    renderStatusRow();
  }

  // ── 동작 ────────────────────────────────────────────────────────────────

  /** [새로고침] 등 조회 전용 호출 뒤 상태 행만 조용히 갱신한다(로그에는 남기지 않음). */
  async function silentStatusRefresh(): Promise<void> {
    const res = await plugin.runDaemonCommandStreaming(['status', base, '--json'], () => {
      /* 화면에 표시하지 않는다 — 상태 요약 계산용 내부 조회 */
    });
    if (res) session.lastState = daemonStateForVault(res.output, base);
    session.notify();
  }

  /**
   * 버튼과 입력창이 공유하는 단일 실행 경로. rawArgv 는 버튼이면 `['install']` 처럼 vault 없는
   * 축약형, 입력창이면 tokenizeCommandLine 결과다 — 어느 쪽이든 parseArgs(rawArgv, base) 로
   * 검증·정규화해 vault 경로가 항상 명시된 canonical argv 를 만든 뒤에만 실행한다.
   */
  async function execute(rawArgv: string[]): Promise<void> {
    if (session.busy) return;

    session.push({ text: `$ gitvault-live ${rawArgv.map(shq).join(' ')}`, kind: 'cmd' });
    session.notify();

    const parsed = parseArgs(rawArgv, base);
    if (parsed.error) {
      session.push({ text: parsed.error, kind: 'fail' });
      session.notify();
      return;
    }
    const argv = canonicalArgv(parsed);
    session.history.push(argv.join(' '));

    session.busy = true;
    session.cancelRequested = false;
    session.startedAt = Date.now();
    session.notify();

    const info = await plugin.describeDaemonInvocation(argv);
    if (info) {
      session.push({ text: `cwd: ${displayVaultPath(info.cwd)}`, kind: 'info' });
      const shown = info.wrapper ?? info.argv;
      session.push({ text: `실제 실행: ${shown.map(shq).join(' ')}`, kind: 'info' });
      if (info.wrapper) {
        session.push({
          text: `(PATH 의 gitvault-live 사용 — 번들 cli.js 직접 실행은 ${info.argv.map(shq).join(' ')})`,
          kind: 'info',
        });
      }
    }
    session.notify();

    const ticker = window.setInterval(() => session.notify(), 200);
    plugin.registerInterval(ticker);

    // config(--yes 없이)만 사람이 답할 수 있는 대화형이다 — 그 경우에만 spawn 타임아웃을 끈다(D2).
    // 나머지는 배치 실행이라 타임아웃으로 회수되는 게 정상(멈춘 프로세스가 계속 떠 있으면 안 된다).
    const interactive = argv[0] === 'config' && !argv.includes('--yes');
    const res = await plugin.runDaemonCommandStreaming(
      argv,
      (line, stream) => {
        session.push({ text: line, kind: stream === 'stderr' ? 'stderr' : 'stdout' });
        session.notify();
      },
      (child) => {
        session.child = child;
      },
      { interactive },
    );

    window.clearInterval(ticker);
    session.child = null;
    const elapsedSec = ((Date.now() - (session.startedAt ?? Date.now())) / 1000).toFixed(1);

    if (session.cancelRequested) {
      session.push({ text: `^C 중단됨 (${elapsedSec}초)`, kind: 'cancelled' });
    } else if (!res) {
      session.push({ text: '✗ 실패 — 다른 daemon 작업이 이미 진행 중입니다. 잠시 후 다시 시도하세요.', kind: 'fail' });
    } else if (res.ok) {
      session.push({ text: `✓ 완료 · 종료코드 0 (${elapsedSec}초)`, kind: 'ok' });
    } else {
      session.push({ text: `✗ 실패 · 종료코드 ${res.code ?? '알 수 없음'} (${elapsedSec}초)`, kind: 'fail' });
    }

    session.busy = false;
    session.startedAt = null;
    session.cancelRequested = false;
    session.notify();

    await silentStatusRefresh();
  }

  function cancel(): void {
    if (!session.busy || !session.child) return;
    session.cancelRequested = true;
    killCliProcess(session.child);
    session.notify();
  }

  /**
   * 실행 중(session.busy)일 때 Enter 는 새 명령이 아니라 **떠 있는 자식의 stdin 으로 보낼 답**이다
   * (예: `config` 의 "AI 커밋 문구를 쓸까요?"). 진짜 터미널처럼 타이핑한 줄을 먼저 화면에 에코하고,
   * 자식에 보낸다 — 자식이 그 답을 다시 stdout 으로 반사해줄 거라는 보장이 없으므로(질문 뒤 프롬프트만
   * 찍고 답 자체는 안 찍는 CLI 가 흔하다) 에코를 자식에게 맡기면 사용자가 자기가 뭘 쳤는지 못 본다.
   */
  function submit(): void {
    const raw = inputEl.value;
    inputEl.value = '';

    if (session.busy) {
      if (raw.length === 0) return; // 빈 줄 Enter — 실행 중엔 조용히 무시(실수로 빈 줄 보내지 않게).
      session.push({ text: raw, kind: 'input' });
      if (!session.child || !writeToChildStdin(session.child, raw)) {
        session.push({ text: '(입력을 보낼 수 없습니다 — 프로세스가 이미 끝났을 수 있습니다)', kind: 'fail' });
      }
      session.notify();
      return;
    }

    const tok = tokenizeCommandLine(raw);
    if (!tok.ok) {
      session.push({ text: `$ ${raw}`, kind: 'cmd' });
      session.push({ text: tok.error ?? '입력을 해석할 수 없습니다.', kind: 'fail' });
      session.notify();
      return;
    }
    if (tok.argv.length === 0) return; // 빈 줄 Enter — 실제 셸처럼 아무 것도 하지 않는다.
    void execute(tok.argv);
  }
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

type UiDaemonState = { kind: 'unloaded' } | DaemonVaultState;

const MODE_LABEL: Record<'user' | 'system', string> = { user: '사용자', system: '시스템' };

function describeState(state: UiDaemonState): { text: string; dot: 'on' | 'warn' | 'off'; warning?: string } {
  if (state.kind === 'unloaded') return { text: '확인 전 — 새로고침을 눌러주세요', dot: 'off' };
  if (state.kind === 'unknown') return { text: '확인할 수 없습니다', dot: 'off' };
  if (state.kind === 'not-installed') return { text: '미설치', dot: 'off' };

  const runLabel = state.running ? '● 실행 중' : '● 멈춤';
  return {
    text: `${runLabel} · ${MODE_LABEL[state.mode]} 모드 · AI 문구: ${state.ai}`,
    dot: state.running ? 'on' : 'warn',
    warning: state.dualMode ? '⚠ user·system 두 모드로 설치됨 — 중복 커밋 위험' : undefined,
  };
}

/** CLI 에는 절대경로를 그대로 넘기지만, 화면·로그에는 홈 아래를 `~` 로 줄여 보여준다
 *  (사용자가 실제로 터미널에 칠 법한 모양 — 셸이 `~` 를 알아서 펼친다). */
export function displayVaultPath(base: string): string {
  const home = homedir();
  if (!home) return base;
  if (base === home) return '~';
  if (base.startsWith(`${home}/`) || base.startsWith(`${home}\\`)) return `~${base.slice(home.length)}`;
  return base;
}

/** POSIX 셸에 붙여넣어도 안전하도록, 필요할 때만 홑따옴표로 감싼다(경로에 공백 등이 있을 때). */
function shq(token: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(token)) return token;
  return `'${token.replace(/'/g, `'\\''`)}'`;
}
