import { Plugin, MarkdownView, FileSystemAdapter, Notice, Platform, Menu, TFile, debounce } from 'obsidian';
import { existsSync } from 'fs';
import { join, dirname } from 'path';
import type { ChildProcess } from 'child_process';
import type { EditorView } from '@codemirror/view';
import {
  OgsSettings,
  DEFAULT_SETTINGS,
  GitSyncSettingTab,
  generateDeviceId,
  buildAuthedRemote,
  detectDisplayName,
} from './settings';
import { GitManager, isNetworkError } from './git/GitManager';
import { runCli, describeInvocation, type InvocationInfo } from './sync/DaemonInstall';
import { DaemonTerminalSession } from './ui/DaemonTerminalSession';
import { CommitMessageService } from '../../shared/ai/CommitMessageService';
import { cleanupToMainSync } from './git/shutdown';
import { AutoSync } from './sync/AutoSync';
import { Heartbeat } from './sync/Heartbeat';
import { StatusBar, outgoingSummary, statusLabel } from './ui/StatusBar';
import type { OutgoingFile } from './ui/StatusBar';
import { HistoryPanel, VIEW_TYPE_OGS_HISTORY } from './ui/HistoryPanel';
import { collabDecorations, pushHunks } from './editor/CollabDecorations';
import { blameGutter, pushBlame } from './editor/BlameGutter';
import { alignBlame } from './editor/blameLines';
import type { BlameLine } from './git/GitManager';
import { saveKeymap } from './editor/saveKeymap';
import { diffLines } from './editor/lineDiff';
import { mergePeerHunks } from './editor/peerPresence';
import type { PeerWip } from './git/GitManager';

const COMMIT_DEBOUNCE_MS = 3_000;
const DECO_DEBOUNCE_MS = 300; // 타이핑 → 인라인 데코 갱신 지연 (키입력마다가 아닌 잠깐 멈출 때)

export default class GitSyncPlugin extends Plugin {
  settings!: OgsSettings;
  private git?: GitManager;
  private autoSync?: AutoSync;
  private heartbeat?: Heartbeat;
  private statusBar?: StatusBar;
  private saveBadge?: HTMLElement;
  private saveNotice?: Notice;
  private publishing = false;
  /** AI 커밋 문구 서비스 — 캐시를 살리려 세션 내내 같은 인스턴스를 쓴다(설정 변경 시 reset). */
  commitMessageService?: CommitMessageService;
  /** CLI 동시 실행 방지 — 자식 프로세스가 쌓이는 것을 막는다. */
  private daemonCommandRunning = false;
  /** 설정 탭 daemon 터미널의 scrollback·히스토리·실행 중 프로세스 — 탭 재렌더를 넘어 산다. */
  private daemonTerminalSession?: DaemonTerminalSession;
  /** 종료 정리 1회 보장 — 앱 종료 시 `quit` 과 `onunload` 가 모두 불릴 수 있다. */
  private shutdownDone = false;
  private applyChain: Promise<void> = Promise.resolve();
  /** path → origin/main 파일 내용(없으면 null). fetch/커밋/저장 후(refreshCollab) 무효화. */
  private readonly mainCache = new Map<string, string | null>();
  private readonly blameCache = new Map<string, BlameLine[]>();
  /** 자기 제외 타 참여자의 진행 중 wip 브랜치 목록. refreshCollab(sync 시)에서만 갱신. */
  private peerWips: PeerWip[] = [];
  /** peer wip 파일 내용 캐시. key: `${ref}\0${path}`. refreshCollab 에서 무효화 — 타이핑 중엔 git 호출 없음. */
  private readonly peerContentCache = new Map<string, string | null>();
  /** 에디터별 마지막 hunk 직렬화 키 — 불변이면 dispatch/데코 재빌드 생략. */
  private readonly lastHunksKey = new WeakMap<EditorView, string>();
  /** 에디터별 마지막 blame 작성자 직렬화 키 — 불변이면 dispatch/거터 재빌드 생략. */
  private readonly lastBlameKey = new WeakMap<EditorView, string>();
  /** 타이핑 중 데코 갱신 디바운서 (editor-change 마다 타이머 리셋). */
  private readonly decoDebounce = debounce(
    () => {
      void this.refreshActiveDecorations();
      void this.refreshLineBlame();
    },
    DECO_DEBOUNCE_MS,
    true,
  );

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBar = new StatusBar(this.addStatusBarItem(), (files, evt) =>
      this.showOutgoingMenu(files, evt),
    );
    this.addSettingTab(new GitSyncSettingTab(this.app, this));

    // 협업 인라인 데코레이션 + Cmd/Ctrl+S 저장 keymap (CM6, Source/라이브프리뷰).
    this.registerEditorExtension([
      collabDecorations(),
      blameGutter(),
      saveKeymap(() => void this.publishNow()),
    ]);

    // 저장 안 된 변경이 있을 때 우측하단에 뜨는 클릭형 저장 버튼(리본 대체 + 미저장 표시).
    this.saveBadge = document.body.createDiv({ cls: 'ogs-save-badge' });
    this.saveBadge.hide();
    this.saveBadge.addEventListener('click', () => void this.publishNow());
    this.register(() => this.saveBadge?.remove());

    // 파일 이력 패널 (활성 노트의 git 커밋 이력).
    this.registerView(VIEW_TYPE_OGS_HISTORY, (leaf) => new HistoryPanel(leaf, () => this.git));

    this.addRibbonIcon('git-branch', 'GitVault Live: 지금 동기화', () => void this.applySettings());
    this.addRibbonIcon('history', 'GitVault Live: 파일 이력', () => void this.activateHistoryPanel());
    this.addRibbonIcon('save', 'GitVault Live: 저장(공식본에 반영)', () => void this.publishNow());
    this.addCommand({
      id: 'ogs-sync-now',
      name: '지금 동기화 / 다시 연결',
      callback: () => void this.applySettings(),
    });
    this.addCommand({
      id: 'ogs-open-history-panel',
      name: '파일 이력 패널 열기',
      callback: () => void this.activateHistoryPanel(),
    });
    this.addCommand({
      id: 'ogs-save',
      name: '저장 — 공식본에 반영',
      callback: () => void this.publishNow(),
    });
    this.addCommand({
      id: 'ogs-reset-device-id',
      name: '기기 식별자 재설정 (동기화 오류/충돌 복구)',
      callback: () => void this.resetDeviceIdentity(),
    });
    this.addCommand({
      id: 'ogs-toggle-line-blame',
      name: '라인 작성자(blame) 거터 토글',
      callback: async () => {
        this.settings.showLineBlame = !this.settings.showLineBlame;
        await this.saveSettings();
        new Notice(`라인 blame ${this.settings.showLineBlame ? '켜짐' : '꺼짐'}`);
        void this.refreshLineBlame();
      },
    });
    const daemonCommands: Array<[string, string, string[]]> = [
      ['ogs-daemon-install', 'daemon 설치 (백그라운드 동기화)', ['install']],
      // --yes: 커맨드 팔레트는 사람이 타이핑으로 답할 수 없는 자동화 경로다 — `config` 가 기본으로
      // 대화형이 되면서, 여기서도 --yes 를 안 붙이면 첫 질문에서 표준입력 없이 멈춘 것처럼 보인다.
      ['ogs-daemon-config', 'daemon 설정 동기화', ['config', '--yes']],
      ['ogs-daemon-status', 'daemon 상태 보기', ['status']],
      ['ogs-daemon-uninstall', 'daemon 제거', ['uninstall']],
    ];
    for (const [id, name, args] of daemonCommands) {
      this.addCommand({ id, name: `GitVault Live: ${name}`, callback: () => void this.runDaemonCommand(args) });
    }
    // Cmd/Ctrl+S 는 위 registerEditorExtension 의 saveKeymap(Prec.highest)이 처리한다.

    // 활성 노트 전환 시 데코레이션 재계산. active-leaf-change 는 같은 탭 내 파일 전환(link/뒤로가기)엔
    // 안 뜨므로 file-open 도 함께 등록 — 안 그러면 이전 파일 데코가 새 문서에 남는다.
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        void this.refreshActiveDecorations();
        void this.refreshLineBlame();
      }),
    );
    this.registerEvent(
      this.app.workspace.on('file-open', () => {
        void this.refreshActiveDecorations();
        void this.refreshLineBlame();
      }),
    );
    // 타이핑(엔터 포함)에 즉시 반응 — 버퍼 기준 인메모리 diff 라 디스크 저장을 기다리지 않는다.
    this.registerEvent(this.app.workspace.on('editor-change', () => this.decoDebounce()));

    // 앱 종료: HEAD 를 main 으로 되돌리고 세션 wip 을 정리한다. Tasks 에 등록하면 Obsidian 이 완료까지
    // 기다려 주므로(동기 onunload 와 달리) 에디터 버퍼 flush 까지 안전하게 끝낼 수 있다.
    this.registerEvent(
      this.app.workspace.on('quit', (tasks) => {
        tasks.add(() => this.shutdownCleanup());
      }),
    );

    // 시작 커밋 폭주 방지: 레이아웃 준비 후에 감시 시작. 이후 daemon 설치상태를 1회 조정.
    this.app.workspace.onLayoutReady(() => {
      void this.applySettings().then(() => this.reconcileDaemonOnce());
    });
  }

  /**
   * 플러그인 비활성화·vault 전환·업데이트 경로. 동기 훅이라 await 이 불가능하므로 spawnSync 로 직접 정리한다
   * (비동기로 시작만 해두면 앱이 먼저 죽어 HEAD 만 옮기고 reset 못 한 반쪽 상태가 남는다).
   * 앱 종료는 `quit` 이벤트가 먼저 처리하고, 여기서는 shutdownDone 으로 중복 실행을 막는다.
   */
  onunload(): void {
    if (this.shutdownDone) return;
    this.shutdownDone = true;
    this.autoSync?.stop();
    const base = this.getBasePath();
    if (base) {
      try {
        cleanupToMainSync({
          basePath: base,
          deviceId: this.settings.deviceId,
          log: (m) => console.error('[gitvault-live]', m),
        });
      } catch (e) {
        console.error('[gitvault-live]', `종료 정리 실패(무시): ${firstLine(e)}`);
      }
    }
    this.heartbeat?.stop(); // 정리 뒤에 삭제 — daemon 이 깨끗한 main 상태를 인계받게
  }

  /**
   * AI 커밋 문구 서비스(지연 생성). 설정은 콜백으로 읽어 항상 최신 값을 본다 —
   * 인스턴스를 유지해야 예열해 둔 문구 캐시가 살아남는다.
   */
  private ensureCommitMessageService(): CommitMessageService {
    if (!this.commitMessageService) {
      this.commitMessageService = new CommitMessageService(
        () => ({
          enabled: this.settings.aiCommitEnabled,
          backendId: this.settings.aiBackend,
          model: this.settings.aiModel,
          customCommand: this.settings.aiCustomCommand,
        }),
        (m) => console.error('[gitvault-live]', m),
      );
    }
    return this.commitMessageService;
  }

  /** 설정이 바뀌면 중단 상태·캐시를 푼다 — 백엔드를 고쳤을 수 있다. */
  resetCommitMessageService(): void {
    this.commitMessageService?.reset();
  }

  /**
   * 앱 종료(`quit`) 경로의 정리. 에디터 버퍼 flush → HEAD 를 main 으로 → 자기 wip 삭제 → heartbeat 삭제.
   * 실패해도 종료를 막지 않는다(다음 실행의 ensureRepo 가 정상화).
   */
  private async shutdownCleanup(): Promise<void> {
    if (this.shutdownDone) return;
    this.shutdownDone = true;
    this.autoSync?.stop();
    try {
      await this.git?.shutdownCleanup(true);
    } catch (e) {
      console.error('[gitvault-live]', `종료 정리 실패(무시): ${firstLine(e)}`);
    }
    this.heartbeat?.stop(); // 정리 뒤에 삭제 — daemon 이 깨끗한 main 상태를 인계받게
  }

  /** vault 워킹트리 절대경로 (데스크톱 전용 — 아니면 null). */
  getBasePath(): string | null {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
  }

  /**
   * 설정으로 GitManager/AutoSync 를 (재)구성하고 repo 를 보장한다. 설정 변경·리본·시작 시 호출.
   * 동시/중첩 호출은 직렬화한다 — 두 GitManager 가 같은 `.git/index.lock` 에서 충돌하는 것 방지.
   */
  applySettings(): Promise<void> {
    this.applyChain = this.applyChain.catch(() => undefined).then(() => this.applySettingsLocked());
    return this.applyChain;
  }

  private async applySettingsLocked(): Promise<void> {
    this.autoSync?.stop();
    this.heartbeat?.stop();

    const base = this.getBasePath();
    if (!base) {
      this.statusBar?.set('error', '데스크톱 전용');
      return;
    }
    // Obsidian 이 이 vault 에 떠 있는 동안 daemon 을 후퇴시킨다 — remote 설정 여부와 무관하게 시작.
    this.heartbeat = new Heartbeat(base);
    this.heartbeat.start();

    const authedRemote = buildAuthedRemote(this.settings);
    // 토큰(및 URL) 없이도 vault 에 이미 origin 이 있으면 그걸로 동작 — 기기의 git 자격증명 재사용.
    const vaultIsRepo = existsSync(join(base, '.git'));
    if (!authedRemote && !vaultIsRepo) {
      this.statusBar?.set('off');
      return;
    }

    const flushEditors = async (): Promise<void> => {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (view instanceof MarkdownView) await view.save();
      }
    };

    // displayName 비었으면 git global user.name → OS 로그인 이름 → 홈 디렉터리 이름 자동 감지.
    const displayName = this.settings.displayName.trim() || (await detectDisplayName(base));

    this.git = new GitManager({
      basePath: base,
      authedRemote,
      bakeCredentials: !!this.settings.token.trim(), // 토큰 입력 시에만 origin URL 덮어씀
      deviceId: this.settings.deviceId,
      displayName,
      flushEditors,
      aiCommitMessage: this.ensureCommitMessageService(),
      log: (m) => console.error('[gitvault-live]', m),
    });

    this.statusBar?.set('syncing');
    try {
      await this.git.ensureRepo();
      this.statusBar?.set('synced');
    } catch (e) {
      if (isNetworkError(e)) {
        this.statusBar?.set('pending', '오프라인'); // 오프라인 — 연결되면 다음 사이클에 자동 재개
        return;
      }
      this.statusBar?.set('error', e instanceof Error ? e.message.split('\n')[0] : String(e));
      return;
    }

    this.autoSync = new AutoSync({
      app: this.app,
      git: this.git,
      debounceMs: COMMIT_DEBOUNCE_MS,
      syncSeconds: this.settings.autoSyncSeconds,
      onState: (s, d) => this.statusBar?.set(s, d),
      onSynced: () => void this.refreshCollab(),
    });
    this.autoSync.start();
    void this.refreshCollab();
  }

  /** daemon 설치·push 가 가능한 remote 가 갖춰졌는지 — repo URL 입력됐거나 vault 가 이미 git repo(origin 보유). */
  isRemoteConfigured(): boolean {
    const base = this.getBasePath();
    if (!base) return false;
    return !!buildAuthedRemote(this.settings) || existsSync(join(base, '.git'));
  }

  /** 플러그인에 번들된 daemon.js 절대경로 (설치 시 사용자 위치로 복사). */
  private daemonSrcPath(base: string): string {
    const dir = this.manifest.dir ?? join('.obsidian', 'plugins', this.manifest.id);
    return join(base, dir, 'daemon.js');
  }

  /** CLI 를 실행하고 결과를 토스트로 보여준다. 설정 화면 버튼과 커맨드가 함께 쓴다. */
  async runDaemonCommand(args: string[], opts: { silent?: boolean } = {}): Promise<string> {
    const base = this.getBasePath();
    if (!base) {
      this.toast('데스크톱 전용 기능입니다.');
      return '';
    }
    // 동시 실행 방지 — 버튼 연타·화면 재렌더로 자식 프로세스가 쌓이면 앱이 느려진다.
    if (this.daemonCommandRunning) return '';
    this.daemonCommandRunning = true;
    const started = Date.now();
    console.log('[gitvault-live] CLI 시작:', args.join(' '));
    try {
      const target = args[0] === 'status' ? args : [...args, base];
      const res = await runCli(target, { pluginDir: dirname(this.daemonSrcPath(base)) });
      console.log(`[gitvault-live] CLI 종료(${Date.now() - started}ms, ok=${res.ok})`);
      if (!opts.silent) this.toast(res.output || (res.ok ? '완료' : '실패'));
      return res.output;
    } catch (e) {
      console.error('[gitvault-live] CLI 예외:', e);
      if (!opts.silent) this.toast(`실패: ${firstLine(e)}`);
      return '';
    } finally {
      this.daemonCommandRunning = false;
    }
  }

  /**
   * CLI 를 실행하며 출력이 줄 단위로 도착하는 대로 콜백한다 — 설정 화면 daemon 터미널이 이걸로
   * 실시간 진행상황을 보여준다("설치 눌렀는데 아무 표시가 없다" 문제의 핵심 수정).
   * `runDaemonCommand` 와 달리 vault 경로를 자동으로 붙이지 않는다 — 호출부가 로그에 그대로
   * 보여줄 완성된 인자 배열을 넘긴다(표시와 실행이 같은 배열이어야 "터미널에서 똑같이 돌려볼 수
   * 있다"는 말이 거짓이 되지 않는다). 토스트도 띄우지 않는다 — 결과 표시는 호출부(터미널) 몫이다.
   * 동시 실행 방지 락은 runDaemonCommand 와 공유한다.
   *
   * onChild 는 실제 자식 프로세스 핸들을 넘긴다 — 터미널의 [중단] 버튼이 이걸 붙잡아 뒀다가
   * killCliProcess() 로 죽인다. onLine 의 두 번째 인자(stream)는 stdout/stderr 구분용이다.
   */
  async runDaemonCommandStreaming(
    args: string[],
    onLine: (line: string, stream: 'stdout' | 'stderr') => void,
    onChild?: (child: ChildProcess) => void,
    opts: { interactive?: boolean } = {},
  ): Promise<{ ok: boolean; output: string; code: number | null } | null> {
    const base = this.getBasePath();
    if (!base) return null;
    if (this.daemonCommandRunning) return null;
    this.daemonCommandRunning = true;
    try {
      return await runCli(args, {
        pluginDir: dirname(this.daemonSrcPath(base)),
        onLine,
        onChild,
        interactive: opts.interactive,
      });
    } finally {
      this.daemonCommandRunning = false;
    }
  }

  /**
   * "동등성" 요구사항 — 터미널이 실제로 spawn 할 argv(node 바이너리 + cli.js 경로 + 인자)와 cwd 를
   * 그대로 알려준다. runDaemonCommandStreaming 이 내부적으로 만드는 것과 같은 재료(daemonSrcPath
   * 기준 pluginDir)에서 파생시켜, 화면에 보여주는 명령과 실제로 도는 명령이 어긋나지 않게 한다.
   */
  async describeDaemonInvocation(args: string[]): Promise<InvocationInfo | null> {
    const base = this.getBasePath();
    if (!base) return null;
    return describeInvocation(args, { pluginDir: dirname(this.daemonSrcPath(base)), cwd: base });
  }

  /** 설정 탭 daemon 터미널 세션(지연 생성, 이후 재사용) — 탭 재렌더를 넘어 scrollback 을 보존한다. */
  getDaemonTerminalSession(): DaemonTerminalSession {
    if (!this.daemonTerminalSession) this.daemonTerminalSession = new DaemonTerminalSession();
    return this.daemonTerminalSession;
  }

  /**
   * 로컬 daemon 설치 시도. remote 미설정이면 설치하지 않고 false.
   * 성공 시 daemonEnabled=true, 실패 시 false 로 내려 매 로드마다 재시도하지 않는다.
   */
  async enableDaemon(): Promise<boolean> {
    const base = this.getBasePath();
    if (!base) {
      new Notice('daemon: vault 경로를 얻지 못했습니다(데스크톱 전용).');
      return false;
    }
    if (!this.isRemoteConfigured()) {
      new Notice('daemon 설치 전에 저장소 URL(또는 기존 origin)을 먼저 설정하세요.', 8_000);
      return false;
    }
    try {
      if (process.platform === 'win32') {
        // Windows 는 CLI 범위 밖 — 기존 UAC 기반 install.ps1 경로 그대로 유지.
        const { installDaemonWindows } = await import('./sync/DaemonInstall');
        // 토큰은 넘기지 않는다 — 데스크톱은 기기 git 자격증명(osxkeychain 등) 재사용. vault 에 origin 있으면 remote 생략.
        const vaultIsRepo = existsSync(join(base, '.git'));
        const remote = vaultIsRepo ? undefined : this.settings.repoUrl.trim() || undefined;
        await installDaemonWindows(base, remote);
        new Notice('✓ 로컬 daemon 설치됨 — Obsidian 종료 후에도 변경을 origin/main 에 반영합니다.', 6_000);
      } else {
        // macOS·Linux 는 번들 CLI(cli.js) 에 위임 — 설치 로직을 한 곳에만 둔다.
        const { runCli } = await import('./sync/DaemonInstall');
        const res = await runCli(['install', base], { pluginDir: dirname(this.daemonSrcPath(base)) });
        if (!res.ok) throw new Error(res.output);
        new Notice(`✓ daemon 설치됨\n${res.output}`, 8_000);
      }
      this.settings.daemonEnabled = true;
      await this.saveSettings();
      return true;
    } catch (e) {
      this.settings.daemonEnabled = false;
      await this.saveSettings();
      new Notice('daemon 설치 실패: ' + (e instanceof Error ? e.message.split('\n')[0] : String(e)), 10_000);
      return false;
    }
  }

  /** 로컬 daemon 중지·제거 + 토글 off 저장. */
  async disableDaemon(): Promise<void> {
    this.settings.daemonEnabled = false;
    await this.saveSettings();
    const base = this.getBasePath();
    if (!base) return;
    try {
      if (process.platform === 'win32') {
        const { uninstallDaemonWindows } = await import('./sync/DaemonInstall');
        await uninstallDaemonWindows(base);
      } else {
        const { runCli } = await import('./sync/DaemonInstall');
        const res = await runCli(['uninstall', base], { pluginDir: dirname(this.daemonSrcPath(base)) });
        // 설치된 게 없으면 CLI 는 종료코드 1 로 끝난다(계약상 맞다 — "제거한 것 없음"은 성공이 아니다.
        // docs/CLI.md 참조). 하지만 사용자가 daemon 을 끄려던 목적은 이미 달성된 상태이므로, 이 경우만은
        // 실패로 포장하지 않고 CLI 문구를 그대로 보여준다.
        if (!res.ok && res.output.includes('설치된 daemon 이 없습니다')) {
          new Notice(res.output);
          return;
        }
        if (!res.ok) throw new Error(res.output);
      }
      new Notice('로컬 daemon 을 중지·제거했습니다.');
    } catch (e) {
      new Notice('daemon 제거 실패(수동 확인 필요): ' + (e instanceof Error ? e.message.split('\n')[0] : String(e)), 8_000);
    }
  }

  /**
   * 기기 식별자 재설정 — 과거 .obsidian 동기화로 data.json 의 deviceId 가 팀원 값으로 덮이거나
   * 수동 편집으로 실행중 id 와 어긋나 wip 브랜치가 충돌·churn 하는 상태를 클린 복구한다.
   * 순서: 현재 편집 저장(main 반영) → 새 id 발급·영속 → 재초기화(fresh wip fork) →
   * 오래된 wip 정리(미반영분은 wip-orphan/ 로 보존) → daemon 있으면 새 id 로 재설치(plist 동기화).
   */
  async resetDeviceIdentity(): Promise<void> {
    const base = this.getBasePath();
    if (!base || !this.git) {
      new Notice('데스크톱 vault + 저장소 연결이 필요합니다.', 6_000);
      return;
    }
    const oldId = this.settings.deviceId || '(빈값)';
    try {
      new Notice('기기 id 재설정 중… 현재 작업을 먼저 저장합니다.', 4_000);
      await this.publishNow(); // 현재 편집 → 공식본(main). 손실 방지.
      this.settings.deviceId = generateDeviceId(); // 새 고유 id
      await this.saveSettings(); // data.json 영속
      await this.applySettings(); // 새 id 로 GitManager 재구성 → fresh wip fork
      const { deleted, archived } = this.git
        ? await this.git.cleanupStaleWips()
        : { deleted: [], archived: [] };
      // daemon 이 켜져 있으면 새 id 로 재설치 — plist/env 의 DEVICE_ID 를 플러그인과 일치시켜 재발 방지.
      if (this.settings.daemonEnabled) await this.enableDaemon();
      const parts = [`기기 id: ${oldId} → ${this.settings.deviceId}`];
      if (deleted.length) parts.push(`오래된 wip ${deleted.length}개 정리`);
      if (archived.length) parts.push(`미반영 wip ${archived.length}개는 wip-orphan/* 로 보존`);
      new Notice(parts.join('\n'), 9_000);
    } catch (e) {
      new Notice('기기 id 재설정 실패: ' + (e instanceof Error ? e.message.split('\n')[0] : String(e)), 9_000);
    }
  }

  /** 세션당 1회만 실행되는 daemon 상태 조정 가드. */
  private daemonReconciled = false;

  private reconcileDaemonOnce(): void {
    if (this.daemonReconciled) return;
    this.daemonReconciled = true;
    void this.reconcileDaemon();
  }

  /**
   * 토글(daemonEnabled)과 실제 설치상태를 일치시킨다.
   * - 설치돼 있으면 토글 on 으로 맞춤.
   * - 미설치 + 토글 on + remote 설정됨 → 기본 동작으로 설치(무음). 실패하면 enableDaemon 이 off 로 내림.
   * - 미설치 + 토글 on + remote 미설정 → 설치 불가 → off.
   * - 미설치 + 토글 off → 사용자가 끈 것, 아무것도 안 함.
   */
  private async reconcileDaemon(): Promise<void> {
    try {
      const { detectDaemon } = await import('./sync/DaemonInstall');
      const status = await detectDaemon(this.getBasePath() ?? undefined);
      if (status === 'unsupported' || status === 'unknown') return;
      if (status === 'installed') {
        if (!this.settings.daemonEnabled) {
          this.settings.daemonEnabled = true;
          await this.saveSettings();
        }
        return;
      }
      // status === 'missing'
      if (!this.settings.daemonEnabled) return;
      if (this.isRemoteConfigured()) {
        await this.enableDaemon();
      } else {
        this.settings.daemonEnabled = false;
        await this.saveSettings();
      }
    } catch {
      /* 감지 실패는 조용히 무시 — 수동 설치 경로 유지 */
    }
  }

  /** 패널 + 활성 에디터 데코레이션 + "저장 대기 N" 상태바를 함께 갱신 (sync/커밋/저장 시). */
  private async refreshCollab(): Promise<void> {
    this.mainCache.clear(); // origin/main 이 움직였을 수 있는 시점 — 데코 diff 기준 무효화
    this.blameCache.clear();
    this.peerContentCache.clear(); // peer wip 내용도 이 시점 이후 stale — 무효화
    this.refreshPanels();
    try {
      this.peerWips = this.git ? await this.git.listPeerWips() : [];
    } catch {
      this.peerWips = [];
    }
    await this.refreshActiveDecorations();
    await this.refreshLineBlame();
    await this.updatePublishStatus();
  }

  /** main 대비 미저장(outgoing) 파일 수를 상태바 + 플로팅 저장 버튼에 반영. */
  private async updatePublishStatus(): Promise<void> {
    if (!this.git) return;
    try {
      const outgoing = await this.git.outgoingFiles();
      this.statusBar?.setOutgoing(outgoing);
      this.updateSaveBadge(outgoing);
    } catch {
      /* 오프라인/일시 오류 — 상태 유지 */
    }
  }

  private updateSaveBadge(files: OutgoingFile[]): void {
    const badge = this.saveBadge;
    if (!badge) return;
    if (files.length > 0) {
      const key = Platform.isMacOS ? '⌘⇧S' : 'Ctrl+Shift+S';
      badge.setText(`● ${files.length}개 저장 안 됨 — 저장 (${key})`);
      // Obsidian 툴팁(aria-label) 사용 — 네이티브 title 은 Electron 에서 안 뜨거나 지연. 상태바와 동일 방식.
      badge.setAttr('aria-label', `클릭하면 저장\n${outgoingSummary(files)}`);
      badge.setAttr('aria-label-position', 'top'); // 하단 고정 배지 위로 표시
      badge.show();
    } else {
      badge.hide();
    }
  }

  /** 상태바 "저장 대기 N" 클릭 → 미저장 파일 목록 메뉴. 파일 클릭 시 열기. */
  private showOutgoingMenu(files: OutgoingFile[], evt: MouseEvent): void {
    const MAX = 15;
    const menu = new Menu();
    for (const f of files.slice(0, MAX)) {
      menu.addItem((item) => {
        item.setTitle(`${statusLabel(f.status)} · ${f.path}`);
        item.setIcon(f.status.startsWith('D') ? 'trash-2' : 'file-text');
        if (!f.status.startsWith('D')) {
          item.onClick(() => {
            const af = this.app.vault.getAbstractFileByPath(f.path);
            if (af instanceof TFile) void this.app.workspace.getLeaf().openFile(af);
          });
        }
      });
    }
    if (files.length > MAX) {
      menu.addItem((item) => item.setTitle(`…외 ${files.length - MAX}개`).setDisabled(true));
    }
    menu.addSeparator();
    menu.addItem((item) =>
      item.setTitle('지금 저장 — 공식본에 반영').setIcon('save').onClick(() => void this.publishNow()),
    );
    menu.showAtMouseEvent(evt);
  }

  private refreshPanels(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_OGS_HISTORY)) {
      const view = leaf.view;
      if (view instanceof HistoryPanel) void view.refresh();
    }
  }

  /**
   * 활성 markdown 노트의 origin/main 대비 hunk 를 CM6 데코레이션으로 반영(설정 켜졌을 때만).
   * 에디터 버퍼를 직접 인메모리 diff — 디스크 저장/git 프로세스에 의존하지 않아 타이핑에 즉시 반응.
   * origin/main 내용은 mainCache 에 캐시(sync 시점 무효화) → 키입력 빈도 갱신은 git spawn 0회.
   */
  private async refreshActiveDecorations(): Promise<void> {
    if (!this.git) return;
    const git = this.git; // await 넘어 좁혀진 타입 유실 방지용 로컬 바인딩
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file) return;
    const cm = editorViewOf(view);
    if (!cm) return; // 리딩 모드 등 — 무시
    if (!this.settings.showInlineChanges) {
      pushHunks(cm, []); // 꺼졌으면 남은 데코 제거
      return;
    }
    const path = view.file.path;
    try {
      let base = this.mainCache.get(path);
      if (base === undefined) {
        base = await git.mainFileContent(path);
        this.mainCache.set(path, base);
      }
      const buffer = cm.state.doc.toString();
      // (a) 내 편집 하이라이트: origin/main 대비 내가 추가/변경한 줄(newCount>0 훅만)
      const mineHunks = base === null ? [] : diffLines(base, buffer).filter((h) => h.newCount > 0);
      // (b) 작성 중 배지: 타 참여자 wip 내용 vs 공유 base(origin/main) — 내 버퍼가 아니다.
      // [CRITICAL] 버퍼 기준으로 diff 하면 내가 편집 중인 origin/main 줄이 peer 의 원본과 달라져
      // "peer 가 작성 중"으로 오탐된다(실은 내 편집). base 기준이면 peer 배지는 내 편집과 무관해진다.
      // base 가 없으면(신규 노트 등 origin/main 에 없음) 비교할 공유 기준이 없으므로 presence 를 건너뛴다.
      const peers: { author: string; content: string }[] = [];
      if (base !== null) {
        for (const p of this.peerWips) {
          const cacheKey = `${p.ref}\0${path}`;
          let content = this.peerContentCache.get(cacheKey);
          if (content === undefined) {
            content = await git.peerWipContent(p.ref, path);
            this.peerContentCache.set(cacheKey, content);
          }
          if (content !== null) peers.push({ author: p.author, content });
        }
      }
      const peerHunks = base === null ? [] : mergePeerHunks(peers, base);
      const hunks = [...mineHunks, ...peerHunks];
      const key = JSON.stringify(hunks); // hunks 가 author 를 포함 → 별도 키 불필요
      if (this.lastHunksKey.get(cm) === key) return; // 불변 — dispatch/재빌드 생략
      this.lastHunksKey.set(cm, key);
      pushHunks(cm, hunks);
    } catch {
      /* 일시 오류 — 데코레이션 갱신만 건너뜀 */
    }
  }

  /**
   * 활성 노트 각 줄에 origin/main 작성자를 거터로 표시(showLineBlame 켜졌을 때).
   * blame git 페치는 file-open/sync 시점만 → blameCache. 타이핑은 인메모리 alignBlame(git 0회).
   */
  private async refreshLineBlame(): Promise<void> {
    if (!this.git) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file) return;
    const cm = editorViewOf(view);
    if (!cm) return; // 리딩 모드 등 — 무시
    if (!this.settings.showLineBlame) {
      this.lastBlameKey.set(cm, '[]');
      pushBlame(cm, []); // 꺼졌으면 거터 비움
      return;
    }
    const path = view.file.path;
    try {
      let base = this.mainCache.get(path);
      if (base === undefined) {
        base = await this.git.mainFileContent(path);
        this.mainCache.set(path, base);
      }
      // origin/main 에 없는 신규 노트 → 전부 로컬 → 거터 빈칸 (blame git 페치 자체를 생략)
      let authors: (BlameLine | null)[] = [];
      if (base !== null) {
        let blame = this.blameCache.get(path);
        if (blame === undefined) {
          blame = await this.git.mainBlameLines(path);
          this.blameCache.set(path, blame);
        }
        authors = alignBlame(base, cm.state.doc.toString(), blame);
      }
      const key = JSON.stringify(authors);
      if (this.lastBlameKey.get(cm) === key) return; // 불변 — dispatch/재빌드 생략
      this.lastBlameKey.set(cm, key);
      pushBlame(cm, authors);
    } catch {
      /* 일시 오류 — blame 갱신만 건너뜀 */
    }
  }

  private async activateHistoryPanel(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_OGS_HISTORY)[0];
    if (existing) {
      workspace.revealLeaf(existing);
      return;
    }
    const leaf = workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE_OGS_HISTORY, active: true });
    workspace.revealLeaf(leaf);
  }

  /** 확인 모달 없이 바로 발행(squash-to-main). 결과는 단일 토스트(쌓이지 않게 이전 것 교체). */
  private async publishNow(): Promise<void> {
    if (!this.git) {
      this.toast('아직 연결되지 않았습니다 — 설정에서 저장소를 연결하세요.');
      return;
    }
    if (this.publishing) return; // 중복 실행 방지
    this.publishing = true;
    try {
      const files = await this.git.outgoingFiles();
      if (files.length === 0) {
        this.toast('저장할 변경이 없습니다.');
        return;
      }
      this.toast('저장 중…');
      const result = await this.git.squashMergeToMain();
      if (result === 'saved') {
        const shown = files.slice(0, 8).map((f) => `${statusMark(f.status)} ${f.path}`);
        const more = files.length - shown.length;
        const body = shown.join('\n') + (more > 0 ? `\n… 외 ${more}개` : '');
        this.toast(`✓ 저장됨 (${files.length}개)\n${body}`);
      } else {
        this.toast('저장할 변경이 없습니다.');
      }
      await this.refreshCollab();
    } catch (e) {
      this.toast(`저장 실패: ${firstLine(e)}`);
    } finally {
      this.publishing = false;
    }
  }

  /** 단일 토스트 — 이전 것을 숨기고 새로 띄워 쌓이지 않게 한다. 여러 줄(\n)은 줄바꿈 렌더. */
  private toast(text: string): void {
    this.saveNotice?.hide();
    const frag = document.createDocumentFragment();
    text.split('\n').forEach((line, i) => {
      if (i > 0) frag.appendChild(document.createElement('br'));
      frag.appendChild(document.createTextNode(line));
    });
    this.saveNotice = new Notice(frag, 6000);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.deviceId) {
      this.settings.deviceId = generateDeviceId();
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

/** Obsidian 의 MarkdownView 에서 내부 CM6 EditorView 를 꺼낸다(공식 타입 미노출 → 캐스팅). */
function editorViewOf(view: MarkdownView): EditorView | undefined {
  return (view.editor as unknown as { cm?: EditorView }).cm;
}

function firstLine(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split('\n')[0].slice(0, 120);
}

function statusMark(status: string): string {
  const c = status[0];
  if (c === 'A') return '＋';
  if (c === 'D') return '－';
  if (c === 'R') return '↦';
  return '·';
}
