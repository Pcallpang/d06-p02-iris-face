#!/usr/bin/env python3
"""
sync-iris-apps.py
1. IRIS-Face에서 나눈 Claude Code 대화(.jsonl)를 Claude Desktop(Code 탭) 목록에 동기화하고,
   [IRIS-Face 안내] 등으로 깨진 제목을 실제 제목으로 정리한다.
2. Codex 앱(state_5.sqlite + session_index.jsonl)에 [IRIS-Face 안내] 때문에
   "파일 미리보기 표시하기" 등으로 잘못 붙은 제목도 실제 제목으로 정리한다.
"""

import json
import os
import re
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

# Windows 콘솔 UTF-8 출력
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

IRIS_ROOT = Path(os.environ.get("IRIS_ROOT") or r"C:\IRIS")
CLAUDE_CONFIG_DIR = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (IRIS_ROOT / "_agent" / "claude"))
CODEX_HOME = Path(os.environ.get("CODEX_HOME") or (IRIS_ROOT / "_agent" / "codex"))
FACE_SESSIONS_JSON = IRIS_ROOT / "_agent" / "shared" / "tools" / "face" / "state" / "sessions.json"

NOTE_RE = re.compile(r"\[IRIS-Face 안내\][\s\S]*?아래가 실제 요청이다\.\s*")
POLICY_RE = re.compile(r"^\[IRIS-Face 위임 정책[\s\S]*?아래가 실제 요청이다\.\s*")
PASTE_OPEN_RE = re.compile(r"<pasted_content\b[^>]*>\r?\n?")
PASTE_CLOSE_RE = re.compile(r"\r?\n?</pasted_content\b[^>]*>")
SYS_REMINDER_RE = re.compile(r"<system-reminder>[\s\S]*?</system-reminder>")
ATTACH_RE = re.compile(r"\n\s*\[첨부 파일\][\s\S]*$")
CODE_BLOCK_RE = re.compile(r"```[\s\S]*?(?:```|$)")
LEAD_RE = re.compile(r"^(?:#{1,6}\s*|[-*•>]\s+|\d+[.)]\s+|(?:안녕(?:하세요)?|저기|음|자|그럼|이제|일단|우선|먼저)[,\s]+)")
TAIL_RE = re.compile(
    r"\s*(?:(?:해\s*)?주(?:세요|십시오|시겠어요|시겠습니까|실래요|라)|해\s*줘(?:요)?|해\s*줄래(?:요)?|줘(?:요)?|"
    r"해\s*봐(?:요)?|해\s*보자|하자|해라|하세요|해요|합시다|해\s*주면\s*좋겠(?:어|다|습니다)|"
    r"부탁(?:해|합니다|드립니다|드려요))\s*[.!?~…]*$"
)

BAD_TITLE_RE = re.compile(
    r"(\[IRIS-Face 안내\]|\[IRIS-Face 자동 재개\]|\[이전 대화 이어받기|<pasted_content|"
    r"이 세션은 IRIS-Face 대화 화면에서)"
)
CODEX_PREVIEW_HALLUCINATION_RE = re.compile(
    r"(IRIS-Face|미리보기|표시하라|경로만 표시|전체 경로로|파일 경로|원본 파일)"
)


def clip_title(text: str, max_len: int = 36) -> str:
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(t) <= max_len:
        return t
    head = t[:max_len]
    sp = head.rfind(" ")
    cut = head[:sp] if sp >= max_len * 0.6 else head
    return cut.rstrip(",，· ") + "…"


def clean_prompt_text(raw: str) -> str:
    s = str(raw or "")
    s = PASTE_OPEN_RE.sub("", s)
    s = PASTE_CLOSE_RE.sub("", s)
    s = NOTE_RE.sub("", s)
    s = POLICY_RE.sub("", s)
    s = SYS_REMINDER_RE.sub("", s)
    s = s.strip()

    # [이전 대화 이어받기 ...] 핸드오프 메시지 처리
    if s.startswith("[이전 대화 이어받기"):
        marker = "위 대화를 이어받았으면 한 줄로 확인만 하고, 다음 요청을 기다려라."
        idx = s.find(marker)
        if idx != -1:
            after = s[idx + len(marker):].strip()
            if after:
                s = after
            else:
                # 핸드오프 본문 안의 마지막 [사용자] 요청을 추출
                users = re.findall(r"\[사용자\]\s*\n([^\[\n][^\n]*)", s)
                real_users = [u.strip() for u in users if u.strip() and not BAD_TITLE_RE.search(u)]
                if real_users:
                    s = real_users[-1]
                else:
                    return ""

    # [IRIS-Face 자동 재개] 메시지인 경우 비워두고 다음 사용자 메시지를 찾게 함
    if s.startswith("[IRIS-Face 자동 재개]"):
        return ""

    s = ATTACH_RE.sub("", s)
    s = CODE_BLOCK_RE.sub(" ", s)
    lines = [
        l.strip()
        for l in s.splitlines()
        if l.strip() and not re.match(r"^(---+|<[a-z-]+|\[Image #\d+\]$)", l.strip(), re.I)
    ]
    if not lines:
        return ""
    line = next((l for l in lines if not l.startswith("#")), lines[0])
    line = re.sub(r"`([^`]*)`", r"\1", line)
    line = re.sub(r"\[Image #\d+\]\s*", "", line)
    line = LEAD_RE.sub("", line)
    line = re.sub(r"\*\*|__", "", line).strip()

    m = re.search(r"[.!?;。！？](?=\s|$)", line)
    if m and m.start() > 3:
        line = line[: m.start() + 1]
    line = re.sub(r"[.!?;。！？\s]+$", "", line)
    line = TAIL_RE.sub("", line)
    line = re.sub(r"[,，\s]+$", "", line)
    line = re.sub(r"\s{2,}", " ", line).strip()
    return clip_title(line) if line else ""


def load_face_titles() -> dict:
    """IRIS-Face state/sessions.json에서 사용자가 지정했거나 AI가 생성한 제목을 읽는다."""
    titles = {}
    if not FACE_SESSIONS_JSON.exists():
        return titles
    try:
        data = json.loads(FACE_SESSIONS_JSON.read_text(encoding="utf-8"))
        arr = data if isinstance(data, list) else data.get("sessions", [])
        for item in arr:
            sid = item.get("sessionId")
            t = (item.get("title") or "").strip()
            if not t and isinstance(item.get("autoTitle"), dict):
                t = (item["autoTitle"].get("title") or "").strip()
            if sid and t and not BAD_TITLE_RE.search(t):
                titles[sid] = t
    except Exception:
        pass
    return titles


def parse_iso_ms(ts) -> int | None:
    if isinstance(ts, (int, float)):
        return int(ts) if ts > 1e12 else int(ts * 1000)
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except Exception:
        return None


def find_claude_desktop_sessions_dir() -> Path | None:
    """Claude Desktop(MSIX)의 활성 claude-code-sessions/<account>/<org> 폴더를 찾는다."""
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


def parse_claude_jsonl(path: Path) -> dict | None:
    """Claude Code .jsonl 파일에서 메타데이터와 깔끔한 제목 후보를 추출한다."""
    cwd = None
    first_ts = None
    last_ts = None
    model = None
    perm_mode = None
    ai_title = None
    custom_title = None
    first_user_title = None
    has_user = False

    try:
        with path.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue

                if not cwd and isinstance(d.get("cwd"), str) and d["cwd"]:
                    cwd = d["cwd"]

                ts_ms = parse_iso_ms(d.get("timestamp"))
                if ts_ms:
                    if first_ts is None or ts_ms < first_ts:
                        first_ts = ts_ms
                    if last_ts is None or ts_ms > last_ts:
                        last_ts = ts_ms

                t = d.get("type")
                if t == "permission-mode" and isinstance(d.get("permissionMode"), str):
                    perm_mode = d["permissionMode"]
                elif t == "custom-title" and isinstance(d.get("customTitle"), str) and d["customTitle"].strip():
                    custom_title = d["customTitle"].strip()
                elif t == "ai-title" and isinstance(d.get("aiTitle"), str) and d["aiTitle"].strip():
                    ai_title = d["aiTitle"].strip()
                elif t == "assistant":
                    msg = d.get("message")
                    if isinstance(msg, dict) and isinstance(msg.get("model"), str):
                        model = msg["model"]
                elif t == "user" and not d.get("isMeta"):
                    msg = d.get("message")
                    txt = ""
                    if isinstance(msg, dict):
                        c = msg.get("content")
                        if isinstance(c, str):
                            txt = c
                        elif isinstance(c, list):
                            txt = "\n".join(
                                b.get("text", "")
                                for b in c
                                if isinstance(b, dict) and b.get("type") == "text"
                            )
                    if txt.strip():
                        has_user = True
                        if not first_user_title:
                            cand = clean_prompt_text(txt)
                            if cand:
                                first_user_title = cand
    except Exception:
        return None

    if not has_user or not cwd:
        return None

    st = path.stat()
    created_ms = first_ts or int(st.st_ctime * 1000)
    last_ms = last_ts or int(st.st_mtime * 1000)

    # 유효한 permissionMode만 사용
    valid_perms = {"acceptEdits", "bypassPermissions", "default", "plan", "dontAsk", "auto"}
    if perm_mode not in valid_perms:
        perm_mode = "acceptEdits"

    return {
        "cwd": cwd,
        "createdAt": created_ms,
        "lastActivityAt": last_ms,
        "model": model or "claude-opus-5-5",
        "permissionMode": perm_mode,
        "customTitle": custom_title,
        "aiTitle": ai_title,
        "firstUserTitle": first_user_title,
    }


def write_json_atomic(path: Path, obj: dict):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def sync_claude(face_titles: dict) -> dict:
    stats = {"added": 0, "titled": 0, "updated_time": 0, "skipped": 0, "target_dir": None}
    ccs_dir = find_claude_desktop_sessions_dir()
    if not ccs_dir:
        return stats
    stats["target_dir"] = str(ccs_dir)

    projects_dir = CLAUDE_CONFIG_DIR / "projects"
    if not projects_dir.exists():
        return stats

    # 기존 Claude Desktop 세션과 삭제 마커 스캔
    deleted_ids = set()
    existing_by_cli_id = {}
    for entry in ccs_dir.iterdir():
        name = entry.name
        if name.startswith("deleted_"):
            deleted_ids.add(name[len("deleted_"):])
        elif name.startswith("local_") and name.endswith(".json"):
            try:
                j = json.loads(entry.read_text(encoding="utf-8"))
                cid = j.get("cliSessionId")
                if cid:
                    existing_by_cli_id[cid] = (entry, j)
            except Exception:
                pass

    now_ms = int(time.time() * 1000)

    for slug_dir in projects_dir.iterdir():
        if not slug_dir.is_dir():
            continue
        for jsonl_path in slug_dir.glob("*.jsonl"):
            cli_id = jsonl_path.stem
            if cli_id in deleted_ids:
                stats["skipped"] += 1
                continue

            if cli_id in existing_by_cli_id:
                meta_path, existing = existing_by_cli_id[cli_id]
                cur_title = existing.get("title") or ""
                needs_title_fix = (not cur_title.strip()) or bool(BAD_TITLE_RE.search(cur_title))
                file_mtime_ms = int(jsonl_path.stat().st_mtime * 1000)
                cur_last = max(existing.get("lastActivityAt") or 0, existing.get("indexedAt") or 0)
                needs_time_bump = (file_mtime_ms > cur_last + 60_000) and existing.get("fromCliTranscript")

                if not needs_title_fix and not needs_time_bump:
                    continue

                info = parse_claude_jsonl(jsonl_path)
                if not info:
                    continue

                changed = False
                if needs_title_fix:
                    best_title = (
                        face_titles.get(cli_id)
                        or info["customTitle"]
                        or info["aiTitle"]
                        or info["firstUserTitle"]
                        or Path(info["cwd"]).name
                    )
                    if best_title and best_title != cur_title and not BAD_TITLE_RE.search(best_title):
                        existing["title"] = best_title
                        changed = True
                        stats["titled"] += 1

                if needs_time_bump:
                    new_last = max(info["lastActivityAt"], file_mtime_ms)
                    if new_last > (existing.get("lastActivityAt") or 0):
                        existing["lastActivityAt"] = new_last
                        stats["updated_time"] += 1
                    existing["indexedAt"] = now_ms
                    changed = True

                if changed:
                    write_json_atomic(meta_path, existing)
                continue

            # 신규 세션 등록
            info = parse_claude_jsonl(jsonl_path)
            if not info:
                stats["skipped"] += 1
                continue

            best_title = (
                face_titles.get(cli_id)
                or info["customTitle"]
                or info["aiTitle"]
                or info["firstUserTitle"]
                or Path(info["cwd"]).name
            )
            record = {
                "sessionId": f"local_{cli_id}",
                "cliSessionId": cli_id,
                "cwd": info["cwd"],
                "originCwd": info["cwd"],
                "createdAt": info["createdAt"],
                "lastActivityAt": info["lastActivityAt"],
                "model": info["model"],
                "isArchived": False,
                "title": best_title,
                "permissionMode": info["permissionMode"],
                "interruptedAwaitingPerson": None,
                "indexedAt": now_ms,
                "steeredByRemoteClient": None,
                "alwaysAllowedReasons": [],
                "sessionPermissionUpdates": [],
                "adoptedFromOtherSurface": True,
                "fromCliTranscript": True,
            }
            out_path = ccs_dir / f"local_{cli_id}.json"
            write_json_atomic(out_path, record)
            stats["added"] += 1

    return stats


def extract_codex_clean_title(thread_id: str, first_user_message: str, rollout_path: str, cwd: str, face_titles: dict) -> str:
    if thread_id in face_titles:
        return face_titles[thread_id]

    cand = clean_prompt_text(first_user_message)
    if cand:
        return cand

    # first_user_message에서 못 뽑았으면 rollout .jsonl의 다음 사용자 메시지에서 시도
    if rollout_path:
        rp = rollout_path[4:] if rollout_path.startswith("\\\\?\\") else rollout_path
        p = Path(rp)
        if p.exists():
            try:
                with p.open("r", encoding="utf-8", errors="replace") as f:
                    for line in f:
                        if '"user_message"' not in line and '"role":"user"' not in line:
                            continue
                        try:
                            d = json.loads(line)
                        except Exception:
                            continue
                        payload = d.get("payload") or {}
                        txt = ""
                        if d.get("type") == "event_msg" and payload.get("type") == "user_message":
                            txt = payload.get("message") or ""
                        elif d.get("type") == "response_item" and payload.get("role") == "user":
                            content = payload.get("content") or []
                            if isinstance(content, list):
                                txt = "\n".join(
                                    c.get("text", "")
                                    for c in content
                                    if isinstance(c, dict) and c.get("type") in ("input_text", "text")
                                )
                        if txt.strip():
                            cand = clean_prompt_text(txt)
                            if cand:
                                return cand
            except Exception:
                pass

    return Path(cwd).name if cwd else "IRIS 대화"


def fix_codex_titles(face_titles: dict) -> dict:
    stats = {"db_updated": 0, "index_updated": 0, "db_locked": False}
    db_path = CODEX_HOME / "state_5.sqlite"
    idx_path = CODEX_HOME / "session_index.jsonl"

    fixed_names: dict[str, str] = {}
    iris_thread_ids = set()

    if db_path.exists():
        try:
            con = sqlite3.connect(str(db_path), timeout=5.0)
            cur = con.cursor()
            rows = cur.execute(
                """
                SELECT id, title, name, preview, first_user_message, rollout_path, cwd
                FROM threads
                WHERE first_user_message LIKE '%IRIS-Face%'
                   OR title LIKE '%IRIS-Face%'
                   OR preview LIKE '%IRIS-Face%'
                   OR title LIKE '%이전 대화 이어받기%'
                   OR name LIKE '%미리보기%'
                   OR name LIKE '%IRIS-Face%'
                """
            ).fetchall()

            updates = []
            for tid, title, name, preview, first_msg, rollout_path, cwd in rows:
                title = title or ""
                name = name or ""
                preview = preview or ""
                first_msg = first_msg or ""

                is_iris = "[IRIS-Face 안내]" in first_msg or "[IRIS-Face 안내]" in title or "[IRIS-Face 안내]" in preview
                if is_iris:
                    iris_thread_ids.add(tid)

                bad_title = bool(BAD_TITLE_RE.search(title))
                bad_preview = bool(BAD_TITLE_RE.search(preview))
                bad_name = bool(BAD_TITLE_RE.search(name)) or (
                    is_iris and bool(CODEX_PREVIEW_HALLUCINATION_RE.search(name))
                )

                if not (bad_title or bad_preview or bad_name):
                    continue

                clean = extract_codex_clean_title(tid, first_msg, rollout_path or "", cwd or "", face_titles)
                if not clean:
                    continue

                new_title = clean if bad_title else title
                new_preview = clean if bad_preview else preview
                new_name = clean if bad_name else name

                if (new_title, new_name, new_preview) != (title, name, preview):
                    updates.append((new_title, new_name, new_preview, tid))
                    if bad_name:
                        fixed_names[tid] = new_name

            if updates:
                cur.executemany(
                    "UPDATE threads SET title = ?, name = ?, preview = ? WHERE id = ?",
                    updates,
                )
                con.commit()
                stats["db_updated"] = len(updates)
            con.close()
        except sqlite3.OperationalError:
            stats["db_locked"] = True
        except Exception as e:
            print(f"[Codex DB 오류] {e}", file=sys.stderr)

    # session_index.jsonl 갱신
    if idx_path.exists() and (fixed_names or iris_thread_ids):
        try:
            bak_path = idx_path.with_suffix(".jsonl.bak-before-sync")
            if not bak_path.exists():
                shutil.copy2(idx_path, bak_path)

            lines = idx_path.read_text(encoding="utf-8", errors="replace").splitlines()
            out_lines = []
            changed_cnt = 0
            for line in lines:
                s = line.strip()
                if not s:
                    continue
                try:
                    d = json.loads(s)
                except Exception:
                    out_lines.append(line)
                    continue

                tid = d.get("id")
                tname = d.get("thread_name") or ""
                if tid in fixed_names:
                    if tname != fixed_names[tid]:
                        d["thread_name"] = fixed_names[tid]
                        changed_cnt += 1
                    out_lines.append(json.dumps(d, ensure_ascii=False))
                elif tid in iris_thread_ids and (
                    BAD_TITLE_RE.search(tname) or CODEX_PREVIEW_HALLUCINATION_RE.search(tname)
                ):
                    if tid in face_titles:
                        d["thread_name"] = face_titles[tid]
                        changed_cnt += 1
                    out_lines.append(json.dumps(d, ensure_ascii=False))
                else:
                    out_lines.append(line)

            if changed_cnt > 0:
                tmp = idx_path.with_suffix(".jsonl.tmp")
                tmp.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
                os.replace(tmp, idx_path)
                stats["index_updated"] = changed_cnt
        except Exception as e:
            print(f"[Codex index 오류] {e}", file=sys.stderr)

    return stats


def main():
    quiet = "--quiet" in sys.argv
    face_titles = load_face_titles()
    c_stats = sync_claude(face_titles)
    x_stats = fix_codex_titles(face_titles)

    if not quiet:
        print("=== IRIS ↔ Claude/Codex 앱 동기화 완료 ===")
        print(
            f"[Claude 앱] 신규 연결: {c_stats['added']}개 | "
            f"제목 정리: {c_stats['titled']}개 | "
            f"시간 갱신: {c_stats['updated_time']}개"
        )
        print(
            f"[Codex 앱]  DB 제목 정리: {x_stats['db_updated']}개 | "
            f"목록(index) 정리: {x_stats['index_updated']}개"
            + (" (DB 잠김 - 다음 주기에 재시도)" if x_stats["db_locked"] else "")
        )


if __name__ == "__main__":
    main()
