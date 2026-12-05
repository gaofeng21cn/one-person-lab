"""Pure-stdlib digest, contained-workspace IO, file-lock, frontmatter, and stdio contribution helpers."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager
import hashlib
import importlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from typing import Any

try:
    import fcntl as _fcntl
except ImportError:  # pragma: no cover - Windows fallback
    _fcntl = None  # type: ignore[assignment]

REQUEST_SCHEMA_VERSION = "opl-package-app-contribution-request.v1"
RESPONSE_SCHEMA_VERSION = "opl-package-app-contribution-response.v1"
DEFAULT_MAX_CONTAINED_BYTES = 1024 * 1024


def sha256_bytes(data: bytes) -> str:
    """Return prefixed SHA-256 digest `sha256:<hex>` for raw bytes."""
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


def sha256_file(path: str | Path) -> str:
    """Return lowercase hex SHA-256 digest of a file using stdlib file_digest."""
    with Path(path).open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def read_stdin_json() -> dict[str, Any]:
    """Read and parse a JSON object from standard input."""
    raw = sys.stdin.read().strip()
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object on stdin")
    return parsed


def write_json_stdout(payload: Mapping[str, Any]) -> None:
    """Write compact JSON payload line to standard output."""
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def ready_envelope(
    *,
    package_id: str,
    data: Mapping[str, Any] | None = None,
    summary: str = "",
) -> dict[str, Any]:
    """Build a standard ready contribution envelope."""
    return {
        "status": "ready",
        "package_id": package_id,
        "summary": summary,
        "data": dict(data or {}),
    }


def unavailable_envelope(
    *,
    package_id: str,
    reason: str,
    code: str = "UNAVAILABLE",
) -> dict[str, Any]:
    """Build a standard unavailable contribution envelope."""
    return {
        "status": "unavailable",
        "package_id": package_id,
        "error": {"code": code, "message": reason},
    }


def action_response_envelope(
    *,
    package_id: str | None = None,
    ref: str,
    ok: bool = True,
    result: Mapping[str, Any] | None = None,
    error: Mapping[str, Any] | None = None,
    operation: str = "execute",
) -> dict[str, Any]:
    """Build a standard `opl-package-app-contribution-response.v1` action receipt."""
    envelope: dict[str, Any] = {
        "schema_version": RESPONSE_SCHEMA_VERSION,
        "operation": operation,
        "ref": ref,
        "ok": bool(ok),
    }
    if package_id is not None:
        envelope["package_id"] = package_id
    if ok:
        envelope["result"] = dict(result or {})
    elif error is not None:
        envelope["error"] = dict(error)
    return envelope


class AppContributionError(ValueError):
    """Domain-neutral App contribution validation or boundary error."""

    def __init__(self, message: str, *, reason_code: str = "app_contribution_invalid") -> None:
        super().__init__(message)
        self.reason_code = reason_code


def is_within_directory(root_dir: str | Path, target_path: str | Path) -> bool:
    """Return True iff resolved `target_path` stays inside resolved `root_dir`."""
    try:
        real_root = Path(root_dir).resolve(strict=True)
        real_target = Path(target_path).resolve(strict=False)
    except (OSError, RuntimeError, ValueError):
        return False
    return real_target == real_root or real_target.is_relative_to(real_root)


def resolve_contained_path(
    root_dir: str | Path,
    relative_or_target: str | Path,
    *,
    must_exist: bool = False,
    disallow_root: bool = False,
) -> Path | None:
    """Resolve `relative_or_target` safely inside `root_dir`, rejecting symlink/traversal escapes."""
    raw = str(relative_or_target)
    if not raw or "\x00" in raw:
        return None
    try:
        real_root = Path(root_dir).resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        return None
    candidate = Path(raw)
    joined = candidate if candidate.is_absolute() else (real_root / candidate)
    try:
        resolved = joined.resolve(strict=must_exist)
    except (OSError, RuntimeError, ValueError):
        return None
    if disallow_root and resolved == real_root:
        return None
    if resolved != real_root and not resolved.is_relative_to(real_root):
        return None
    return resolved


def read_contained_bytes(
    root_dir: str | Path,
    relative_or_target: str | Path,
    *,
    max_bytes: int = DEFAULT_MAX_CONTAINED_BYTES,
) -> bytes | None:
    """Read a regular file inside `root_dir` up to `max_bytes`; return None if missing or unsafe."""
    safe = resolve_contained_path(root_dir, relative_or_target, must_exist=True, disallow_root=True)
    if safe is None or not safe.is_file():
        return None
    try:
        size = safe.stat().st_size
        if size > max_bytes:
            raise AppContributionError(
                f"File '{relative_or_target}' exceeds {max_bytes} bytes limit.",
                reason_code="file_too_large",
            )
        data = safe.read_bytes()
    except OSError:
        return None
    if len(data) > max_bytes:
        raise AppContributionError(
            f"File '{relative_or_target}' exceeds {max_bytes} bytes limit.",
            reason_code="file_too_large",
        )
    return data


def read_contained_json(
    root_or_path: str | Path,
    relative_or_target: str | Path | None = None,
    *,
    default: Any = None,
    max_bytes: int = DEFAULT_MAX_CONTAINED_BYTES,
) -> Any:
    """Read and parse UTF-8 JSON inside `root_dir` (or at an already resolved `Path`); return `default` if missing."""
    if relative_or_target is None:
        p = Path(root_or_path)
        if not p.is_file():
            return default
        try:
            if p.stat().st_size > max_bytes:
                return default
            raw: bytes | None = p.read_bytes()
        except OSError:
            return default
    else:
        raw = read_contained_bytes(root_or_path, relative_or_target, max_bytes=max_bytes)
    if raw is None:
        return default
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return default


def atomic_write_bytes(
    target_path: str | Path,
    data: bytes,
    *,
    root_dir: str | Path | None = None,
    mode: int = 0o600,
) -> Path:
    """Atomically write bytes via temp file + fsync + os.replace, enforcing optional `root_dir` containment."""
    target = Path(target_path)
    if root_dir is not None:
        resolved_parent = resolve_contained_path(root_dir, target.parent, must_exist=False)
        if resolved_parent is None:
            raise AppContributionError("Target path escapes workspace root.", reason_code="path_outside_workspace")
        resolved_parent.mkdir(parents=True, exist_ok=True)
        safe_target = resolve_contained_path(root_dir, resolved_parent / target.name, must_exist=False, disallow_root=True)
        if safe_target is None:
            raise AppContributionError("Target file escapes workspace root.", reason_code="path_outside_workspace")
        target = safe_target
    else:
        target.parent.mkdir(parents=True, exist_ok=True)

    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        os.chmod(fd, mode)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return target


def atomic_write_json(
    target_path: str | Path,
    payload: Any,
    *,
    root_dir: str | Path | None = None,
    mode: int = 0o600,
    indent: int | None = 2,
) -> Path:
    """Atomically write UTF-8 JSON with trailing newline."""
    serialized = json.dumps(payload, ensure_ascii=False, indent=indent, sort_keys=False) + "\n"
    return atomic_write_bytes(target_path, serialized.encode("utf-8"), root_dir=root_dir, mode=mode)


@contextmanager
def exclusive_file_lock(lock_path: str | Path, *, timeout_sec: float = 10.0) -> Iterator[Path]:
    """Acquire an advisory exclusive file lock using `filelock` when installed or POSIX `fcntl.flock` floor."""
    path = Path(lock_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        filelock_mod = importlib.import_module("filelock")
        file_lock_cls = getattr(filelock_mod, "FileLock", None)
    except ImportError:
        file_lock_cls = None

    if file_lock_cls is not None:
        lock = file_lock_cls(str(path), timeout=timeout_sec)
        with lock:
            yield path
        return

    fd = os.open(str(path), os.O_CREAT | os.O_RDWR, 0o600)
    deadline = time.monotonic() + max(0.0, timeout_sec)
    try:
        if _fcntl is not None:
            while True:
                try:
                    _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
                    break
                except BlockingIOError as exc:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out acquiring lock: {path}") from exc
                    time.sleep(0.02)
        yield path
    finally:
        try:
            if _fcntl is not None:
                _fcntl.flock(fd, _fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _parse_simple_yaml_block(frontmatter_text: str) -> dict[str, Any]:
    """Minimal zero-dependency YAML frontmatter fallback for scalar & simple list keys."""
    result: dict[str, Any] = {}
    current_list_key: str | None = None
    for raw_line in frontmatter_text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- ") and current_list_key is not None:
            item = stripped[2:].strip().strip("'\"")
            result.setdefault(current_list_key, []).append(item)
            continue
        current_list_key = None
        if ":" not in raw_line:
            continue
        key, raw_val = raw_line.split(":", 1)
        clean_key = key.strip()
        val = raw_val.strip()
        if not val:
            current_list_key = clean_key
            result[clean_key] = []
        elif val in ("true", "True"):
            result[clean_key] = True
        elif val in ("false", "False"):
            result[clean_key] = False
        elif val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            result[clean_key] = [x.strip().strip("'\"") for x in inner.split(",") if x.strip()] if inner else []
        else:
            result[clean_key] = val.strip("'\"")
    return result


def parse_frontmatter(markdown_text: str) -> tuple[dict[str, Any], str]:
    """Parse Markdown YAML frontmatter using `frontmatter` / `PyYAML` when available, or stdlib floor."""
    if not markdown_text.startswith("---"):
        return {}, markdown_text
    lines = markdown_text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, markdown_text
    end_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() in ("---", "..."):
            end_idx = idx
            break
    if end_idx is None:
        return {}, markdown_text
    fm_raw = "".join(lines[1:end_idx])
    body = "".join(lines[end_idx + 1 :])

    try:
        frontmatter_mod = importlib.import_module("frontmatter")
        post = frontmatter_mod.loads(markdown_text)
        return dict(post.metadata), post.content
    except Exception:  # noqa: BLE001 - fall through on missing lib or malformed YAML
        pass

    try:
        yaml_mod = importlib.import_module("yaml")
        loaded = yaml_mod.safe_load(fm_raw)
        return (dict(loaded) if isinstance(loaded, Mapping) else {}), body
    except Exception:  # noqa: BLE001 - fall back to tolerant line parser on malformed YAML
        return _parse_simple_yaml_block(fm_raw), body


def resolve_workspace_root(
    workspace: str | None = None,
    *,
    env_var: str = "OPL_PROFILE_WORKSPACE",
) -> Path | None:
    """Resolve explicit workspace or env workspace cleanly; return None if unset or non-absolute."""
    selected = workspace if workspace is not None else os.environ.get(env_var, "")
    if not selected or not Path(selected).is_absolute():
        return None
    return Path(selected).resolve(strict=True)


def verify_work_item_identity(
    input_value: Mapping[str, Any],
    *,
    expected_agent_ids: Iterable[str] = (),
    expected_domain_ids: Iterable[str] = (),
    require_resolved: bool = True,
) -> tuple[dict[str, Any], str | None]:
    """Validate optional `work_item_identity` envelope and extract domain work-item id."""
    identity = input_value.get("work_item_identity") or {}
    if not isinstance(identity, dict):
        raise AppContributionError("work_item_identity must be an object.")
    if not identity:
        return {}, None
    allowed_agents = set(expected_agent_ids)
    allowed_domains = set(expected_domain_ids)
    if require_resolved and identity.get("identity_state") != "resolved":
        raise AppContributionError("work_item_identity must have identity_state 'resolved'.")
    if allowed_agents and identity.get("agent_id") not in allowed_agents:
        raise AppContributionError("work_item_identity agent_id does not match the selected package.")
    if allowed_domains and identity.get("domain_id") not in allowed_domains:
        raise AppContributionError("work_item_identity domain_id does not match the selected package.")
    work_item_id = identity.get("domain_work_item_id") or identity.get("work_item_id")
    return identity, str(work_item_id) if isinstance(work_item_id, str) and work_item_id else None


def run_contribution_cli(
    package_id: str,
    handler: Callable[[dict[str, Any]], Mapping[str, Any]],
    *,
    unavailable_reason: str = "contribution_unavailable",
) -> int:
    """Execute a stdin->stdout JSON contribution handler with standard error containment."""
    try:
        request = read_stdin_json()
        response = dict(handler(request))
    except AppContributionError as error:
        response = {
            "state": "unavailable",
            "status": "unavailable",
            "package_id": package_id,
            "reason": error.reason_code,
            "message": str(error),
        }
    except Exception as error:  # noqa: BLE001
        response = {
            "state": "unavailable",
            "status": "unavailable",
            "package_id": package_id,
            "reason": unavailable_reason,
            "message": str(error),
        }
    write_json_stdout(response)
    return 0
