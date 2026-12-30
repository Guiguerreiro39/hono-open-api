#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/worktree.sh add <branch> [base] [slug]   Create .worktrees/<slug> on <branch> (new from [base|HEAD] or existing)
  scripts/worktree.sh detach <slug> [base]         Create detached .worktrees/<slug> at [base|HEAD]
  scripts/worktree.sh rm <slug>...                 Remove .worktrees/<slug> worktree(s) and prune metadata
  scripts/worktree.sh -h | --help                  Show this help message
EOF
}

validate_slug() {
  local slug="$1"
  if [ -z "$slug" ] || [ "$slug" = "." ] || [[ "$slug" == *".."* ]] || [[ ! "$slug" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Error: invalid worktree slug '$slug' (allowed: ^[A-Za-z0-9._-]+$, no '..' or '.')" >&2
    exit 1
  fi
}

resolve_repo_root() {
  local common_dir
  common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
  cd "$(dirname "$common_dir")" && pwd
}

link_node_modules() {
  local repo_root="$1"
  local wt_dir="$2"
  local src="$repo_root/node_modules"
  local dst="$wt_dir/node_modules"

  if [ -e "$src" ] || [ -L "$src" ]; then
    if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
      ln -s "$src" "$dst"
    fi
  fi
}

check_registered_worktree() {
  local repo_root="$1"
  local target="$2"
  local target_real=""
  if [ -d "$target" ]; then
    target_real="$(cd "$target" && pwd -P)"
  fi

  local line current_wt="" matched=0 locked=0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "worktree "*)
        current_wt="${line#worktree }"
        if [ "$current_wt" = "$target" ] || { [ -n "$target_real" ] && [ "$current_wt" = "$target_real" ]; }; then
          matched=1
        fi
        ;;
      locked|locked\ *)
        if [ "$matched" -eq 1 ]; then
          locked=1
        fi
        ;;
      "")
        if [ "$matched" -eq 1 ]; then
          break
        fi
        current_wt=""
        ;;
    esac
  done < <(git -C "$repo_root" worktree list --porcelain)

  if [ "$matched" -ne 1 ]; then
    echo "Error: '$target' is not a registered git worktree" >&2
    return 1
  fi
  if [ "$locked" -eq 1 ]; then
    echo "Error: '$target' is a locked git worktree; unlock it before removing" >&2
    return 1
  fi
}

cmd="${1:-}"
case "$cmd" in
  -h|--help|"")
    usage
    if [ -z "$cmd" ]; then
      exit 1
    fi
    exit 0
    ;;
  add|detach|rm)
    shift
    ;;
  *)
    echo "Error: unknown command '$cmd'" >&2
    usage >&2
    exit 1
    ;;
esac

repo_root="$(resolve_repo_root)"
worktrees_dir="$repo_root/.worktrees"

case "$cmd" in
  add)
    if [ "$#" -lt 1 ] || [ "$#" -gt 3 ]; then
      echo "Error: 'add' expects <branch> [base] [slug]" >&2
      usage >&2
      exit 1
    fi
    branch="$1"
    base="${2:-HEAD}"
    slug="${3:-${branch//\//-}}"
    validate_slug "$slug"

    mkdir -p "$worktrees_dir"
    wt_dir="$worktrees_dir/$slug"
    if git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
      if [ "$#" -ge 2 ] && [ -n "${2:-}" ]; then
        echo "Warning: branch '$branch' already exists; ignoring base '$base'" >&2
      fi
      git -C "$repo_root" worktree add "$wt_dir" "$branch"
    else
      git -C "$repo_root" worktree add -b "$branch" "$wt_dir" "$base"
    fi
    link_node_modules "$repo_root" "$wt_dir"
    echo "$wt_dir"
    ;;
  detach)
    if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
      echo "Error: 'detach' expects <slug> [base]" >&2
      usage >&2
      exit 1
    fi
    slug="$1"
    base="${2:-HEAD}"
    validate_slug "$slug"

    mkdir -p "$worktrees_dir"
    wt_dir="$worktrees_dir/$slug"
    git -C "$repo_root" worktree add --detach "$wt_dir" "$base"
    link_node_modules "$repo_root" "$wt_dir"
    echo "$wt_dir"
    ;;
  rm)
    if [ "$#" -lt 1 ]; then
      echo "Error: 'rm' expects at least one <slug>" >&2
      usage >&2
      exit 1
    fi
    for slug in "$@"; do
      validate_slug "$slug"
      wt_dir="$worktrees_dir/$slug"
      check_registered_worktree "$repo_root" "$wt_dir"
      if [ -L "$wt_dir/node_modules" ]; then
        rm -f "$wt_dir/node_modules"
      fi
      git -C "$repo_root" worktree remove --force "$wt_dir"
    done
    git -C "$repo_root" worktree prune
    ;;
esac
