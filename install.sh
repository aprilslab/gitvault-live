#!/usr/bin/env bash
# gitvault-live 설치 (Linux / macOS)
#
#   플러그인:  ./install.sh plugin --vault ~/Documents/my-vault
#   daemon:    ./install.sh daemon --vault <vault> --remote https://github.com/OWNER/REPO.git
#
# curl 원격 실행(공개 repo):
#   curl -fsSL https://raw.githubusercontent.com/aprilslab/gitvault-live/main/install.sh | bash -s -- plugin --vault ~/vault
#
# 플래그:
#   --vault  <path>   플러그인=Obsidian vault 폴더 / daemon=감시할 vault 폴더 (필수)
#   --remote <url>    daemon: 대상 repo URL (origin 미설정 시). 토큰은 아래 --token 또는 git credential
#   --token  <tok>    daemon: 액세스 토큰(선택). 주면 remote URL 에 삽입. 생략 시 기존 git 자격증명 사용
#   --name   <name>   daemon: 인스턴스 이름 (기본 vault 폴더명). 한 머신에 vault 여러 개면 이걸로 분리
#                     → 서비스 gitvault-live@<name>, env /etc/gitvault-live/<name>.env
#   --device <id>     daemon: 기기 식별자 (기본 <hostname>-<name>)
#   --repo   <url>    소스 repo (기본 공개 repo). 로컬 clone 에서 실행 시 무시
set -euo pipefail

REPO_URL_DEFAULT="https://github.com/aprilslab/gitvault-live.git"
MODE="${1:-}"; shift || true
VAULT=""; REMOTE=""; TOKEN=""; DEVICE=""; NAME=""; SRC_REPO="$REPO_URL_DEFAULT"; PURGE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --vault)  VAULT="${2:-}"; shift 2 ;;
    --remote) REMOTE="${2:-}"; shift 2 ;;
    --token)  TOKEN="${2:-}"; shift 2 ;;
    --device) DEVICE="${2:-}"; shift 2 ;;
    --name)   NAME="${2:-}"; shift 2 ;;
    --repo)   SRC_REPO="${2:-}"; shift 2 ;;
    --purge)  PURGE=1; shift ;;   # 재설치 시 data.json(기기 설정·토큰)까지 완전 삭제 = fresh
    *) echo "알 수 없는 플래그: $1" >&2; exit 1 ;;
  esac
done

slug(){ printf '%s' "$1" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | sed 's/^-*//;s/-*$//'; }

die(){ echo "✗ $*" >&2; exit 1; }
info(){ echo "→ $*"; }
have(){ command -v "$1" >/dev/null 2>&1; }

case "$MODE" in plugin|daemon) ;; *) die "사용법: install.sh [plugin|daemon] --vault <path> [...]"; esac
have git  || die "git 필요"
have node || die "Node 18+ 필요 (node --version)"
have npm  || die "npm 필요"
[ -n "$VAULT" ] || die "--vault <path> 필수"

OS="$(uname -s)"  # Linux / Darwin

# ── 소스 확보: repo 안이면 그대로, 아니면 clone ──────────────────────────
if [ -f "package.json" ] && grep -q '"gitvault-live"' package.json 2>/dev/null; then
  SRC="$(pwd)"
else
  SRC="${TMPDIR:-/tmp}/gitvault-live-src"
  info "소스 clone: $SRC_REPO"
  rm -rf "$SRC"; git clone --depth 1 -q "$SRC_REPO" "$SRC"
fi
cd "$SRC"

info "의존성 설치 + 빌드"
npm install --silent
npm run build --silent

# ── 플러그인 설치 ──────────────────────────────────────────────────────
if [ "$MODE" = "plugin" ]; then
  DEST="$VAULT/.obsidian/plugins/gitvault-live"
  [ -d "$VAULT/.obsidian" ] || die "vault 에 .obsidian 없음: $VAULT (Obsidian 으로 한 번 연 폴더인지 확인)"
  # ── 재설치: 기존 설치를 깨끗이 비운다(오래된/orphan 파일 제거). 단 data.json(기기 deviceId·토큰)은
  #    기본 보존 — 지우면 기기 식별자가 바뀌어 wip 브랜치/커밋 주체가 흔들린다. --purge 면 그것도 삭제(fresh).
  if [ -d "$DEST" ]; then
    KEEP=""
    if [ -f "$DEST/data.json" ] && [ -z "$PURGE" ]; then
      KEEP="$(mktemp)"; cp "$DEST/data.json" "$KEEP"
    fi
    rm -rf "$DEST"
    info "기존 설치 정리(재설치)$([ -n "$KEEP" ] && echo ' — data.json 보존' || { [ -n "$PURGE" ] && echo ' — --purge: data.json 삭제'; })"
    mkdir -p "$DEST"
    [ -n "$KEEP" ] && { cp "$KEEP" "$DEST/data.json"; rm -f "$KEEP"; }
  fi
  mkdir -p "$DEST"
  cp plugin/main.js plugin/manifest.json plugin/styles.css "$DEST/"
  # 번들된 daemon.js 동봉 — 플러그인 설정에서 sudo 없이 로컬 daemon 자동/수동 설치에 사용.
  [ -f plugin/daemon.js ] && cp plugin/daemon.js "$DEST/"
  echo "✓ 플러그인 설치됨: $DEST"
  echo "  다음: Obsidian → 설정 → 커뮤니티 플러그인 → 제한모드 해제 → gitvault-live 활성화 → repo URL+토큰 입력 → [연결 테스트]"
  exit 0
fi

# ── daemon 설치 ────────────────────────────────────────────────────────
# 유닛(plist/systemd) 생성·daemon.js 배치는 더 이상 여기서 하지 않는다 — gitvault-live CLI 가
# 플러그인과 같은 코드로 처리한다(shared/install/*). install.sh 는 CLI 를 PATH 에 심고 위임만 한다.
[ -f daemon/dist/index.js ] || die "daemon 빌드 산출물 없음 (daemon/dist/index.js)"
[ -f daemon/dist/cli.js ]   || die "CLI 빌드 산출물 없음 (daemon/dist/cli.js)"
# 인스턴스 이름 = --name, 기본은 vault 폴더명 slug. 한 머신에 vault 여러 개면 이걸로 분리된다.
NAME="${NAME:-$(slug "$(basename "$VAULT")")}"
[ -n "$NAME" ] || die "--name 유추 실패 — --name <이름> 명시"
# DEVICE_ID 기본 = <hostname>-<name> → 같은 머신 vault 마다 고유 identity (커밋 주체 충돌 방지)
DEVICE="${DEVICE:-$(slug "$(hostname)")-$NAME}"
# origin 미설정이면 --remote 필수. 토큰 주면 URL 에 삽입.
REMOTE_EFF="$REMOTE"
if [ -n "$TOKEN" ] && [ -n "$REMOTE" ]; then
  REMOTE_EFF="$(printf '%s' "$REMOTE" | sed -E "s#^https://#https://${TOKEN}@#")"
fi
if [ -z "$REMOTE_EFF" ]; then
  if git -C "$VAULT" remote get-url origin >/dev/null 2>&1; then
    REMOTE_EFF="$(git -C "$VAULT" remote get-url origin)"  # 기존 origin + git 자격증명 재사용
    info "기존 origin 재사용 (토큰 미삽입 — git credential 사용)"
  else
    die "daemon: --remote <url> 필수 (vault 에 origin 도 없음)"
  fi
fi
info "인스턴스: $NAME (device=$DEVICE, vault=$VAULT)"

# CLI(gitvault-live install)는 REMOTE·DEVICE_ID 를 vault 의 플러그인 설정(data.json)에서 구한다.
# daemon 전용 서버 vault 는 Obsidian 플러그인이 없어 data.json 도 없으므로, --remote/--device 로
# 받은 값을 vault(.git) 자체에 미리 심어둔다 — daemon 은 이미 이 두 폴백을 표준으로 지원한다:
#   · REMOTE env 없어도 origin 이 있으면 그대로 재사용 (committer.ts ensureRepo)
#   · DEVICE_ID env 없으면 .git/ogs-device-id 영속값을 읽는다 (committer.ts resolveDeviceId)
# 토큰이 섞인 REMOTE_EFF 를 env 파일에 남기지 않는 효과도 있다(git remote 자체에만 저장).
[ -d "$VAULT/.git" ] || git -C "$VAULT" init -q
printf '%s\n' "$DEVICE" > "$VAULT/.git/ogs-device-id"
if [ -n "$REMOTE" ]; then
  if git -C "$VAULT" remote get-url origin >/dev/null 2>&1; then
    git -C "$VAULT" remote set-url origin "$REMOTE_EFF"
  else
    git -C "$VAULT" remote add origin "$REMOTE_EFF"
  fi
fi

# 재설치 시 옛 코드가 계속 도는 문제(systemd 의 `enable --now` 는 실행 중 유닛을 재시작하지 않는다)는
# 이제 CLI 가 직접 `systemctl restart` 로 처리한다 — 여기서 미리 멈출 필요가 없다.
# macOS 도 CLI 의 install() 이 launchctl unload→load 를 항상 수행한다.

# CLI 를 PATH 에 심고, 설치·설정은 CLI 에 위임한다(플러그인과 같은 코드 경로 — parity 유지).
CLI_DIR="$HOME/.local/bin"
mkdir -p "$CLI_DIR"
cp daemon/dist/cli.js "$CLI_DIR/gitvault-live.js"
# node 절대경로를 박아넣는다 — sudo 의 secure_path 는 보통 homebrew/nvm 경로를 빼버려서 bare
# `node` 를 못 찾는다(Electron 최소 PATH 문제와 같은 부류 — GitManager 의 enrichedGitPath 참고).
NODE_BIN="$(command -v node)"
cat > "$CLI_DIR/gitvault-live" <<EOF
#!/usr/bin/env bash
# GITVAULT_DAEMON_SRC 가 이미 세팅돼 있으면(예: 플러그인이 넘긴 값) 그대로 두고, 없으면
# 이 install.sh --system 이 심어둔 daemon.js 원본을 기본값으로 쓴다 — 터미널에서 바로
# install/config 를 부를 수 있어야 한다(uninstall/status/logs 는 원래 이 값이 필요 없다).
: "\${GITVAULT_DAEMON_SRC:=/opt/gitvault-live/daemon.js}"
export GITVAULT_DAEMON_SRC
exec "$NODE_BIN" "\$(dirname "\$0")/gitvault-live.js" "\$@"
EOF
chmod +x "$CLI_DIR/gitvault-live"

# --system: install.sh 는 sudo 로 /opt·/etc(또는 macOS /Library/LaunchDaemons)에 설치하는
# 서버 경로이므로 항상 system 모드로 위임한다. 그 경로들에 쓰려면 CLI 프로세스 자체가 root 여야
# 하므로 sudo 로 감싼다. `sudo env VAR=val cmd` 는 sudoers env_keep 설정과 무관하게 항상 전달된다.
#
# [CRITICAL] HOME 도 함께 넘긴다. Linux 의 기본 sudoers 는 HOME 을 /root 로 바꾸는데, 그러면 CLI 가
# `/root/.config/gitvault-live` 를 스캔해 **사용자 모드로 깔린 같은 vault 를 못 본다** → "한 vault
# 한 모드" 보장이 깨져 user 유닛과 system 유닛이 같은 vault 를 동시에 커밋한다. 유닛에 심는
# `Environment=HOME=` 과 `--purge` 대상(~/.local/bin)도 같은 값을 따른다.
# (macOS 의 sudoers 는 HOME 을 보존해 이 문제가 안 보인다 — 여기서만 터진다.)
sudo env HOME="$HOME" GITVAULT_DAEMON_SRC="$PWD/daemon/dist/index.js" \
  "$CLI_DIR/gitvault-live" install "$VAULT" --system
echo "✓ daemon 설치 완료 (system 모드) — 상태: gitvault-live status   로그: gitvault-live logs \"$VAULT\" -f"
