#!/usr/bin/env bash
# Bump application SemVer across package manifests and lockfiles, commit, and tag.
set -Eeuo pipefail

usage() {
  cat <<'HELP'
Kullanım: bash scripts/bump-version.sh <patch|minor|major|X.Y.Z> [SEÇENEKLER]

Seçenekler:
  --dry-run           Dosya ve Git değişikliği yapmadan hedef sürümü gösterir.
  --no-commit         Yalnızca sürüm dosyalarını günceller; commit ve tag oluşturmaz.
  --no-tag            Commit oluşturur ancak Git etiketi (tag) oluşturmaz.
  --allow-branch      main/master dışındaki bir dalda çalıştırmaya izin verir.
  -m, --message METİN Etiket (annotated tag) açıklaması (varsayılan: "Release vX.Y.Z").
  -h, --help          Bu yardımı gösterir.
HELP
}

die() {
  echo "Hata: $*" >&2
  exit 1
}

warn() {
  echo "Uyarı: $*" >&2
}

DRY_RUN=false
NO_COMMIT=false
NO_TAG=false
ALLOW_BRANCH=false
TAG_MESSAGE=""
BUMP_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --no-commit)
      NO_COMMIT=true
      shift
      ;;
    --no-tag)
      NO_TAG=true
      shift
      ;;
    --allow-branch)
      ALLOW_BRANCH=true
      shift
      ;;
    -m|--message)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        die "$1 seçeneği bir metin değeri gerektirir."
      fi
      TAG_MESSAGE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "Bilinmeyen seçenek: $1 (yardım için --help kullanın)"
      ;;
    *)
      if [[ -n "$BUMP_ARG" ]]; then
        die "Birden fazla sürüm argümanı verildi: '$BUMP_ARG' ve '$1'"
      fi
      BUMP_ARG="$1"
      shift
      ;;
  esac
done

if [[ -z "$BUMP_ARG" ]]; then
  usage
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

command -v node >/dev/null 2>&1 || die "node komutu bulunamadı."

PKG_FILE="$REPO_ROOT/package.json"
LOCK_FILE="$REPO_ROOT/package-lock.json"

[[ -f "$PKG_FILE" ]] || die "package.json bulunamadı: $PKG_FILE"

CURRENT_VERSION="$(node -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (typeof pkg.version !== "string") process.exit(1);
  process.stdout.write(pkg.version.trim());
' "$PKG_FILE")" || die "package.json içinden geçerli sürüm okunamadı."

if [[ ! "$CURRENT_VERSION" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
  die "Mevcut sürüm geçerli bir SemVer (X.Y.Z) değil: $CURRENT_VERSION"
fi

CUR_MAJOR="${BASH_REMATCH[1]}"
CUR_MINOR="${BASH_REMATCH[2]}"
CUR_PATCH="${BASH_REMATCH[3]}"

case "$BUMP_ARG" in
  patch)
    NEW_VERSION="${CUR_MAJOR}.${CUR_MINOR}.$((CUR_PATCH + 1))"
    ;;
  minor)
    NEW_VERSION="${CUR_MAJOR}.$((CUR_MINOR + 1)).0"
    ;;
  major)
    NEW_VERSION="$((CUR_MAJOR + 1)).0.0"
    ;;
  *)
    if [[ ! "$BUMP_ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      die "Geçersiz sürüm argümanı: '$BUMP_ARG'. <patch|minor|major|X.Y.Z> bekleniyor."
    fi
    NEW_VERSION="$BUMP_ARG"
    ;;
esac

if [[ "$NEW_VERSION" == "$CURRENT_VERSION" ]]; then
  die "Hedef sürüm zaten mevcut sürümle aynı: $CURRENT_VERSION"
fi

TAG_NAME="v${NEW_VERSION}"
if [[ -z "$TAG_MESSAGE" ]]; then
  TAG_MESSAGE="Release ${TAG_NAME}"
fi

TARGET_FILES=("package.json")
if [[ -f "$LOCK_FILE" ]]; then
  TARGET_FILES+=("package-lock.json")
fi

CURRENT_BRANCH=""
if [[ "$NO_COMMIT" == false ]]; then
  command -v git >/dev/null 2>&1 || die "git komutu bulunamadı."
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "Geçerli bir Git deposu içinde değilsiniz."

  CURRENT_BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
  if [[ -z "$CURRENT_BRANCH" ]]; then
    if [[ "$ALLOW_BRANCH" == false ]]; then
      die "Detached HEAD durumundasınız. Devam etmek için main/master dalına geçin veya --allow-branch kullanın."
    fi
  elif [[ "$CURRENT_BRANCH" != "main" && "$CURRENT_BRANCH" != "master" && "$ALLOW_BRANCH" == false ]]; then
    die "Mevcut dal '${CURRENT_BRANCH}'. Sürüm artırma yalnızca main/master dalında yapılır (geçersiz kılmak için --allow-branch kullanın)."
  fi

  if [[ -n "$(git status --porcelain)" ]]; then
    if [[ "$DRY_RUN" == true ]]; then
      warn "Çalışma ağacında commit edilmemiş değişiklikler var; gerçek çalıştırmada temiz olmalıdır."
    else
      die "Çalışma ağacında commit edilmemiş değişiklikler var. Önce değişiklikleri commit edin veya stash'leyin."
    fi
  fi

  if [[ "$NO_TAG" == false ]] && git rev-parse -q --verify "refs/tags/${TAG_NAME}" >/dev/null; then
    die "Git etiketi zaten mevcut: ${TAG_NAME}"
  fi
fi

if [[ "$DRY_RUN" == true ]]; then
  echo "[dry-run] Mevcut sürüm : ${CURRENT_VERSION}"
  echo "[dry-run] Hedef sürüm  : ${NEW_VERSION} (${TAG_NAME})"
  echo "[dry-run] Güncellenecek dosyalar: ${TARGET_FILES[*]}"
  if [[ "$NO_COMMIT" == true ]]; then
    echo "[dry-run] Git işlemi   : Atlanacak (--no-commit)"
  else
    echo "[dry-run] Dal          : ${CURRENT_BRANCH:-detached HEAD}"
    echo "[dry-run] Commit       : chore(release): ${TAG_NAME}"
    if [[ "$NO_TAG" == true ]]; then
      echo "[dry-run] Tag          : Atlanacak (--no-tag)"
    else
      echo "[dry-run] Tag          : ${TAG_NAME} (\"${TAG_MESSAGE}\")"
    fi
  fi
  exit 0
fi

# Update package.json and package-lock.json cleanly (preserving 2-space indent + trailing newline)
node -e '
  const fs = require("node:fs");
  const [pkgPath, lockPath, newVersion] = process.argv.slice(1);

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.version = newVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    lock.version = newVersion;
    if (lock.packages && typeof lock.packages[""] === "object" && lock.packages[""] !== null) {
      lock.packages[""].version = newVersion;
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf8");
  }
' "$PKG_FILE" "$LOCK_FILE" "$NEW_VERSION"

echo "Sürüm güncellendi: ${CURRENT_VERSION} -> ${NEW_VERSION} (${TARGET_FILES[*]})"

if [[ "$NO_COMMIT" == true ]]; then
  echo "Commit ve tag atlandı (--no-commit)."
  exit 0
fi

git add -- "${TARGET_FILES[@]}"
git commit -m "chore(release): ${TAG_NAME}"

if [[ "$NO_TAG" == false ]]; then
  git tag -a "${TAG_NAME}" -m "${TAG_MESSAGE}"
  echo "Commit ve etiket oluşturuldu: ${TAG_NAME} (\"${TAG_MESSAGE}\")"
  echo "Uzak depoya göndermek için: git push origin ${CURRENT_BRANCH:-HEAD} --follow-tags"
else
  echo "Commit oluşturuldu; etiket atlandı (--no-tag)."
  echo "Uzak depoya göndermek için: git push origin ${CURRENT_BRANCH:-HEAD}"
fi
