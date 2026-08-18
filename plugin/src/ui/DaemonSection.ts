import { ButtonComponent, Setting } from 'obsidian';
import { homedir } from 'os';
import type GitSyncPlugin from '../main';
import { DaemonVaultState, daemonStateForVault } from '../sync/DaemonInstall';

/**
 * 설정 화면의 "로컬 daemon" 섹션 — settings.ts 에 그대로 두면 파일이 계속 커져서 별도 파일로 뺐다
 * (CLAUDE.md 컨벤션: 기능 단위 파일 분리).
 *
 * 이전 UI 가 사용자에게 거부된 이유 3가지를 여기서 고친다:
 * 1) 이 기기의 daemon 전부가 아니라 **이 vault** 하나의 상태만 보여준다(daemonStateForVault).
 * 2) 버튼을 누르면 토스트 한 줄이 아니라, 실제로 실행한 명령과 그 출력을 화면에 그대로 스트리밍한다.
 * 3) 버튼 이름을 "설정 동기화" 같은 애매한 말 대신 "설정 다시 적용" + 설명 문장으로 명확히 한다.
 *
 * [중요] 화면을 그리는 것만으로 CLI 프로세스를 띄우지 않는다 — [새로고침] 을 눌러야 조회가 시작된다.
 * GitSyncSettingTab.display() 는 다른 설정을 바꿀 때도 재호출되므로, 여기서 자동 조회를 걸면
 * 화면을 열고 닫을 때마다 프로세스가 쌓인다(과거 회귀 있었음 — settings.ts 주석 참조).
 */
export function renderDaemonSection(containerEl: HTMLElement, plugin: GitSyncPlugin): void {
  new Setting(containerEl).setName('로컬 daemon (백그라운드 커밋)').setHeading();
  containerEl.createEl('p', {
    cls: 'setting-item-description',
    text: 'Obsidian 이 닫혀 있어도 이 vault 의 변경을 origin/main 에 반영합니다.',
  });

  const detectedBase = plugin.getBasePath();
  if (!detectedBase) {
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: '데스크톱 전용 기능입니다.',
    });
    return;
  }
  // [TS] 아래 중첩 함수(클로저)들이 캡처하는 값은 명시적으로 `string` 타입인 새 const 로 한 번 더
  // 옮겨 담는다 — `string | null` 인 변수를 좁혀도(if(!x) return) 그 좁혀진 타입은 같은 함수
  // 스코프 안에서만 유지되고, 나중에 선언되는 중첩 함수 본문 안에서는 다시 넓은 타입으로 보인다.
  const base: string = detectedBase;

  let state: UiDaemonState = { kind: 'unloaded' };
  let busy = false;

  new Setting(containerEl).setName('이 vault').setDesc(displayVaultPath(base));

  const statusRow = new Setting(containerEl).setName('상태');
  const statusText = statusRow.descEl.createEl('div', { cls: 'ogs-daemon-status-text' });
  const warningText = statusRow.descEl.createEl('div', { cls: 'ogs-daemon-warning' });

  let installBtn!: ButtonComponent;
  let configBtn!: ButtonComponent;
  let removeBtn!: ButtonComponent;
  let refreshBtn!: ButtonComponent;
  new Setting(containerEl)
    .setDesc('설정 다시 적용: 플러그인 설정(AI 문구 등)을 daemon 에 반영합니다.')
    .addButton((b) => {
      installBtn = b;
      b.onClick(() => void runInstall());
    })
    .addButton((b) => {
      configBtn = b.setButtonText('설정 다시 적용');
      b.onClick(() => void runTracked(['config', base]));
    })
    .addButton((b) => {
      removeBtn = b.setButtonText('제거').setWarning();
      b.onClick(() => void runTracked(['uninstall', base]));
    })
    .addButton((b) => {
      refreshBtn = b.setButtonText('새로고침');
      b.onClick(() => void runRefresh());
    });

  new Setting(containerEl).setName('실행 기록').setHeading();
  const logBox = containerEl.createEl('div', { cls: 'ogs-daemon-log' });
  showPlaceholder('아직 실행한 명령이 없습니다 — 위 버튼을 눌러보세요.');

  render();

  // ── 내부 헬퍼 ──────────────────────────────────────────────────────────

  function showPlaceholder(text: string): void {
    logBox.empty();
    logBox.createEl('div', { cls: 'ogs-daemon-log-placeholder', text });
  }

  function clearLog(): void {
    logBox.empty();
  }

  function appendLine(line: string, cls?: string): void {
    const el = logBox.createEl('div', { cls: 'ogs-daemon-log-line', text: line });
    if (cls) el.addClass(cls);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function render(): void {
    const line = describeState(state);
    statusText.setText(line.text);
    statusText.removeClass('is-on', 'is-warn', 'is-off');
    statusText.addClass(`is-${line.dot}`);
    warningText.setText(line.warning ?? '');
    warningText.toggle(!!line.warning);

    const installed = state.kind === 'installed';
    installBtn.setButtonText(installed ? '재설치' : '설치');
    installBtn.setDisabled(busy);
    configBtn.setDisabled(busy);
    removeBtn.setDisabled(busy);
    refreshBtn.setDisabled(busy);
  }

  /** 조용히(로그 표시 없이) 상태만 다시 읽어 이 vault 행을 갱신한다 — 설치·설정·제거 직후 호출. */
  async function silentRefreshState(): Promise<void> {
    const res = await plugin.runDaemonCommandStreaming(['status', base, '--json'], () => {
      /* 화면에 표시하지 않는다 — 상태 요약 계산용 내부 조회 */
    });
    if (res) state = daemonStateForVault(res.output, base);
  }

  /** CLI 를 실행하고 로그박스를 실시간으로 채운 뒤, 완료되면 상태 행도 조용히 갱신한다. */
  async function runTracked(args: string[]): Promise<void> {
    if (busy) return;
    busy = true;
    clearLog();
    appendLine(commandLine(args, base), 'is-cmd');
    render();

    const started = Date.now();
    const res = await plugin.runDaemonCommandStreaming(args, (line) => appendLine(line));
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (!res) {
      appendLine('✗ 실패 (다른 daemon 작업이 이미 진행 중입니다 — 잠시 후 다시 시도하세요)', 'is-fail');
    } else if (res.ok) {
      appendLine(`✓ 완료 (${elapsed}초)`, 'is-ok');
    } else {
      appendLine(`✗ 실패 (종료코드 ${res.code ?? '알 수 없음'})`, 'is-fail');
    }

    busy = false;
    await silentRefreshState();
    render();
  }

  function runInstall(): Promise<void> {
    return runTracked(['install', base]);
  }

  /** [새로고침]: 사람이 읽는 `status` 를 그대로 로그에 보여준다 — 그래야 로그 첫 줄을 터미널에
   * 그대로 쳤을 때도 같은 출력을 보게 된다(--json 은 화면 뒤에서 상태 행 계산에만 쓴다). */
  async function runRefresh(): Promise<void> {
    await runTracked(['status', base]);
  }
}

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
function displayVaultPath(base: string): string {
  const home = homedir();
  if (!home) return base;
  if (base === home) return '~';
  if (base.startsWith(`${home}/`) || base.startsWith(`${home}\\`)) return `~${base.slice(home.length)}`;
  return base;
}

/**
 * 로그박스 첫 줄 `$ gitvault-live …`. 실제로 실행하는 args 배열에서 vaultPath 토큰만 표시용으로
 * 축약해 만든다 — 표시용 문자열을 따로 조립하면 "터미널에서 그대로 돌려볼 수 있다"는 말이
 * 거짓말이 될 수 있어, 반드시 같은 배열에서 파생시킨다.
 */
function commandLine(args: string[], base: string): string {
  const shown = args.map((a) => (a === base ? displayVaultPath(base) : a));
  return `$ gitvault-live ${shown.join(' ')}`;
}
