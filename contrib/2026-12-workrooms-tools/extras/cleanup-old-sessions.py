#!/usr/bin/env python3
"""
cleanup-old-sessions.py
30일(기본값) 이상 지난 Claude / Codex 대화 기록 파일을 안전하게 영구 삭제한다.
- 현재 IRIS-Face(sessions.json)에 열려 있는 세션은 절대 삭제하지 않는다.
- Claude의 memory 폴더(MEMORY.md 등)는 절대 건드리지 않는다.
- 삭제된 Claude 세션에 연결된 Claude Desktop 목록 파일(fromCliTranscript)도 함께 정리한다.
"""

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

IRIS_ROOT = Path(os.environ.get("IRIS_ROOT") or r"C:\IRIS")
CLAUDE_ROOT = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (IRIS_ROOT / "_agent" / "claude"))
CODEX_ROOT = Path(os.environ.get("CODEX_HOME") or (IRIS_ROOT / "_agent" / "codex"))
CLAUDE_PROJECTS = CLAUDE_ROOT / "projects"
CLAUDE_FILE_HISTORY = CLAUDE_ROOT / "file-history"
CODEX_SESSIONS = CODEX_ROOT / "sessions"
CODEX_GEN_IMAGES = CODEX_ROOT / "generated_images"
CODEX_TMP = CODEX_ROOT / ".tmp"
CODEX_CACHE = CODEX_ROOT / "cache"
FACE_SESSIONS_JSON = IRIS_ROOT / "_agent" / "shared" / "tools" / "face" / "state" / "sessions.json"


def load_active_session_ids() -> set[str]:
    """현재 IRIS-Face에 등록된 세션 ID 목록(열려 있거나 재개 가능한 카드 보호)."""
    ids = set()
    if not FACE_SESSIONS_JSON.exists():
        return ids
    try:
        data = json.loads(FACE_SESSIONS_JSON.read_text(encoding="utf-8"))
        arr = data if isinstance(data, list) else data.get("sessions", [])
        for item in arr:
            sid = item.get("sessionId")
            if sid:
                ids.add(str(sid))
            for prev in item.get("previous") or []:
                psid = prev.get("sessionId")
                if psid:
                    ids.add(str(psid))
    except Exception:
        pass
    return ids


def find_claude_desktop_sessions_dir() -> Path | None:
    local_app = Path(os.environ.get("LOCALAPPDATA") or "")
    claude_data = local_app / "Claude-Data"
    if not claude_data.exists():
        return None
    best_dir = None
    best_count = -1
    for pkg_dir in claude_data.glob("claude_*"):
        ccs = pkg_dir / "claude-code-sessions"
        if not ccs.is_dir():
            continue
        for acct_dir in ccs.iterdir():
            if not acct_dir.is_dir():
                continue
            for org_dir in acct_dir.iterdir():
                if not org_dir.is_dir():
                    continue
                cnt = sum(1 for f in org_dir.iterdir() if f.name.startswith("local_") and f.name.endswith(".json"))
                if cnt > best_count:
                    best_count = cnt
                    best_dir = org_dir
    return best_dir


def dir_stats(p: Path) -> tuple[int, float]:
    total = 0
    latest = 0.0
    try:
        latest = p.stat().st_mtime
    except Exception:
        pass
    for root, _, files in os.walk(p):
        for f in files:
            try:
                st = (Path(root) / f).stat()
                total += st.st_size
                if st.st_mtime > latest:
                    latest = st.st_mtime
            except Exception:
                pass
    return (total, latest)


def is_uuid_like(name: str) -> bool:
    parts = name.split("-")
    return len(parts) == 5 and all(len(p) > 0 and all(c in "0123456789abcdefABCDEF" for c in p) for p in parts)


def cleanup_claude(cutoff: float, active_ids: set[str], dry_run: bool) -> tuple[int, int, list[str]]:
    deleted_items = 0
    freed_bytes = 0
    deleted_ids = []

    if not CLAUDE_PROJECTS.exists():
        return (0, 0, [])

    for slug_dir in CLAUDE_PROJECTS.iterdir():
        if not slug_dir.is_dir():
            continue

        # 1) 30일 이상 지난 세션 .jsonl (+ 같은 이름의 하위 폴더)
        for jsonl in slug_dir.glob("*.jsonl"):
            sid = jsonl.stem
            if sid in active_ids:
                continue
            try:
                st = jsonl.stat()
            except Exception:
                continue
            if st.st_mtime >= cutoff:
                continue

            sz = st.st_size
            sibling_dir = slug_dir / sid
            has_sibling = sibling_dir.is_dir() and sibling_dir.name.lower() != "memory"
            if has_sibling:
                s_sz, _ = dir_stats(sibling_dir)
                sz += s_sz

            if not dry_run:
                try:
                    jsonl.unlink()
                    if has_sibling:
                        shutil.rmtree(sibling_dir, ignore_errors=True)
                except Exception:
                    continue
            deleted_items += 1
            freed_bytes += sz
            deleted_ids.append(sid)

        # 2) 본체 .jsonl은 이미 지워졌지만 남아 있는 30일 지난 고아 세션 폴더(<uuid>\) 정리 (memory 폴더 절대 제외)
        for sub in slug_dir.iterdir():
            if not sub.is_dir():
                continue
            sid = sub.name
            if sid.lower() == "memory" or not is_uuid_like(sid) or sid in active_ids:
                continue
            if (slug_dir / f"{sid}.jsonl").exists():
                continue
            s_sz, latest_mtime = dir_stats(sub)
            if latest_mtime >= cutoff:
                continue
            if not dry_run:
                try:
                    shutil.rmtree(sub, ignore_errors=True)
                except Exception:
                    continue
            deleted_items += 1
            freed_bytes += s_sz
            deleted_ids.append(sid)

    # 삭제된 Claude 세션의 Claude Desktop 메타 파일도 정리 (fromCliTranscript인 경우만)
    if deleted_ids and not dry_run:
        ccs_dir = find_claude_desktop_sessions_dir()
        if ccs_dir:
            for sid in deleted_ids:
                meta = ccs_dir / f"local_{sid}.json"
                if meta.exists():
                    try:
                        j = json.loads(meta.read_text(encoding="utf-8"))
                        if j.get("fromCliTranscript"):
                            meta.unlink()
                    except Exception:
                        pass

    return (deleted_items, freed_bytes, deleted_ids)


def cleanup_codex(cutoff: float, active_ids: set[str], dry_run: bool) -> tuple[int, int]:
    deleted_files = 0
    freed_bytes = 0

    if not CODEX_SESSIONS.exists():
        return (0, 0)

    for p in CODEX_SESSIONS.rglob("*"):
        if not p.is_file():
            continue
        if not (p.name.endswith(".jsonl") or p.name.endswith(".zst")):
            continue
        name = p.name
        if any(aid in name for aid in active_ids):
            continue
        try:
            st = p.stat()
        except Exception:
            continue
        if st.st_mtime >= cutoff:
            continue

        sz = st.st_size
        if not dry_run:
            try:
                p.unlink()
            except Exception:
                continue
        deleted_files += 1
        freed_bytes += sz

    # 비어 있는 날짜 폴더(YYYY/MM/DD) 정리
    if not dry_run:
        for root, dirs, files in os.walk(CODEX_SESSIONS, topdown=False):
            p = Path(root)
            if p == CODEX_SESSIONS:
                continue
            try:
                if not any(p.iterdir()):
                    p.rmdir()
            except Exception:
                pass

    return (deleted_files, freed_bytes)


def cleanup_old_tree(root: Path, cutoff: float, active_ids: set[str], dry_run: bool) -> tuple[int, int]:
    """지정 폴더 아래에서 cutoff보다 오래된 파일/하위폴더를 정리한다."""
    deleted = 0
    freed = 0
    if not root.exists():
        return (0, 0)
    for item in list(root.iterdir()):
        if item.name in active_ids or any(aid in item.name for aid in active_ids):
            continue
        try:
            if item.is_dir():
                sz, latest = dir_stats(item)
                if latest >= cutoff:
                    continue
                if not dry_run:
                    shutil.rmtree(item, ignore_errors=True)
                deleted += 1
                freed += sz
            else:
                st = item.stat()
                if st.st_mtime >= cutoff:
                    continue
                if not dry_run:
                    item.unlink()
                deleted += 1
                freed += st.st_size
        except Exception:
            continue
    return (deleted, freed)


def main():
    parser = argparse.ArgumentParser(description="30일 이상 지난 IRIS Claude/Codex 대화 기록·임시/캐시 영구 삭제")
    parser.add_argument("--days", type=int, default=30, help="보관 기간(일), 기본 30일")
    parser.add_argument("--cache-days", type=int, default=7, help="임시/캐시 보관 기간(일), 기본 7일")
    parser.add_argument("--dry-run", action="store_true", help="삭제하지 않고 대상만 미리 확인")
    parser.add_argument("--quiet", action="store_true", help="출력 생략")
    args = parser.parse_args()

    now = time.time()
    cutoff = now - (args.days * 86400)
    cache_cutoff = now - (args.cache_days * 86400)
    active_ids = load_active_session_ids()

    c_cnt, c_bytes, _ = cleanup_claude(cutoff, active_ids, args.dry_run)
    x_cnt, x_bytes = cleanup_codex(cutoff, active_ids, args.dry_run)
    fh_cnt, fh_bytes = cleanup_old_tree(CLAUDE_FILE_HISTORY, cutoff, active_ids, args.dry_run)
    img_cnt, img_bytes = cleanup_old_tree(CODEX_GEN_IMAGES, cutoff, active_ids, args.dry_run)
    tmp_cnt, tmp_bytes = cleanup_old_tree(CODEX_TMP, cache_cutoff, set(), args.dry_run)
    cac_cnt, cac_bytes = cleanup_old_tree(CODEX_CACHE, cache_cutoff, set(), args.dry_run)

    total_mb = (c_bytes + x_bytes + fh_bytes + img_bytes + tmp_bytes + cac_bytes) / (1024 * 1024)

    if not args.quiet:
        tag = "[미리보기]" if args.dry_run else "[삭제 완료]"
        print(f"=== {tag} {args.days}일 이상 지난 기록 & {args.cache_days}일 지난 임시/캐시 정리 ===")
        print(f"  Claude 세션        : {c_cnt}개 ({c_bytes / (1024 * 1024):.1f} MB)")
        print(f"  Claude file-history: {fh_cnt}개 ({fh_bytes / (1024 * 1024):.1f} MB)")
        print(f"  Codex 세션         : {x_cnt}개 ({x_bytes / (1024 * 1024):.1f} MB)")
        print(f"  Codex 생성 이미지  : {img_cnt}개 ({img_bytes / (1024 * 1024):.1f} MB)")
        print(f"  Codex 임시/캐시    : {tmp_cnt + cac_cnt}개 ({(tmp_bytes + cac_bytes) / (1024 * 1024):.1f} MB)")
        print(f"  합계               : {total_mb:.1f} MB 확보")


if __name__ == "__main__":
    main()
