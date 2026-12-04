"""Pure-stdlib Python 3.12+ client & guest helper SDK for OPL Framework v2 (`opld`)."""

from __future__ import annotations

from .client import OplClient, connect
from .errors import OplClientError, OplRpcError
from .helpers import (
    DEFAULT_MAX_CONTAINED_BYTES,
    REQUEST_SCHEMA_VERSION,
    RESPONSE_SCHEMA_VERSION,
    AppContributionError,
    action_response_envelope,
    atomic_write_bytes,
    atomic_write_json,
    exclusive_file_lock,
    is_within_directory,
    parse_frontmatter,
    read_contained_bytes,
    read_contained_json,
    read_stdin_json,
    ready_envelope,
    resolve_contained_path,
    resolve_workspace_root,
    run_contribution_cli,
    sha256_bytes,
    sha256_file,
    unavailable_envelope,
    verify_work_item_identity,
    write_json_stdout,
)
from .transport import resolve_session_path, resolve_state_dir

__all__ = [
    "AppContributionError",
    "DEFAULT_MAX_CONTAINED_BYTES",
    "OplClient",
    "OplClientError",
    "OplRpcError",
    "REQUEST_SCHEMA_VERSION",
    "RESPONSE_SCHEMA_VERSION",
    "action_response_envelope",
    "atomic_write_bytes",
    "atomic_write_json",
    "connect",
    "exclusive_file_lock",
    "is_within_directory",
    "parse_frontmatter",
    "read_contained_bytes",
    "read_contained_json",
    "read_stdin_json",
    "ready_envelope",
    "resolve_contained_path",
    "resolve_session_path",
    "resolve_state_dir",
    "resolve_workspace_root",
    "run_contribution_cli",
    "sha256_bytes",
    "sha256_file",
    "unavailable_envelope",
    "verify_work_item_identity",
    "write_json_stdout",
]
