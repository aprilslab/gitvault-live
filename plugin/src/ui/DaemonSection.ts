import { Setting } from 'obsidian';
import type GitSyncPlugin from '../main';
import { mountDaemonTerminal, displayVaultPath } from './DaemonTerminal';

/**
 * 설정 화면의 "로컬 daemon" 섹션 — settings.ts 에 그대로 두면 파일이 계속 커져서 별도 파일로 뺐다
 * (CLAUDE.md 컨벤션: 기능 단위 파일 분리).
 *
 * 이 파일은 "이 vault" 안내 + 데스크톱 전용 가드만 맡고, 상태 행·버튼·터미널(scrollback·입력창·
 * ANSI 색·중단 등)은 전부 DaemonTerminal.ts 에 위임한다 — 그쪽이 plugin.getDaemonTerminalSession()
 * 으로 재렌더를 넘어 살아남는 세션 상태를 갖고 있다.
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
  // [TS] 아래로 넘기는 base 는 명시적으로 `string` 타입인 새 const 로 한 번 더 옮겨 담는다 —
  // `string | null` 인 변수를 좁혀도(if(!x) return) 그 좁혀진 타입은 이 함수 스코프에서만
  // 유지되고, mountDaemonTerminal 에 그대로 넘기면 타입이 다시 넓어져 보일 수 있다.
  const base: string = detectedBase;

  new Setting(containerEl).setName('이 vault').setDesc(displayVaultPath(base));

  mountDaemonTerminal(containerEl, plugin, base);
}
