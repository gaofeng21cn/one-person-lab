#!/usr/bin/env python3
"""Prepare, publish, and activate one first-party OPL Package."""

from __future__ import annotations

import argparse
import base64
import copy
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

try:
    from package_release.content_lock import content_digest as package_content_digest
except ModuleNotFoundError:
    from scripts.package_release.content_lock import content_digest as package_content_digest

CATALOG_REPOSITORY = "gaofeng21cn/opl-catalog"
CATALOG_CATEGORIES = {
    "agents": "agent",
    "applications": "application",
    "extensions": "extension",
    "channels": "channel",
    "dependencies": "dependency",
}
LEGACY_PACKAGE_DIRECTORY = "contracts/opl-framework/packages"
LEGACY_ALLOWLIST_DIRECTORY = "contracts/opl-framework/package-payload-allowlists"


class ReleaseError(RuntimeError):
    pass


def _command_env(argv: Sequence[str]) -> dict[str, str] | None:
    if not argv or Path(argv[0]).name != "gh":
        return None
    env = os.environ.copy()
    existing = env.get("GODEBUG", "")
    tokens = [token.strip() for token in existing.split(",") if token.strip()]
    if not any(token.startswith("http2client=") for token in tokens):
        tokens.append("http2client=0")
        env["GODEBUG"] = ",".join(tokens)
    return env


def command(
    argv: Sequence[str],
    *,
    cwd: Path | None = None,
    input_text: str | None = None,
    timeout: int = 600,
    check: bool = True,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            list(argv),
            cwd=cwd,
            input=input_text,
            text=True,
            capture_output=True,
            timeout=timeout,
            env=env if env is not None else _command_env(argv),
            check=False,
        )
    except FileNotFoundError as exc:
        raise ReleaseError(f"command not found: {argv[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ReleaseError(f"command timed out after {timeout}s: {' '.join(argv)}") from exc
    if check and result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or "no output"
        raise ReleaseError(f"command failed ({result.returncode}): {' '.join(argv)}: {detail}")
    return result


def command_json(
    argv: Sequence[str], *, cwd: Path | None = None, timeout: int = 600,
    env: dict[str, str] | None = None,
) -> Any:
    output = command(argv, cwd=cwd, timeout=timeout, **({"env": env} if env is not None else {})).stdout.strip()
    try:
        return json.loads(output)
    except json.JSONDecodeError as exc:
        raise ReleaseError(f"command returned invalid JSON: {' '.join(argv)}") from exc


_TRANSIENT_GH_PATTERNS = (
    "unexpected eof",
    "unexpected end of json input",
    "command returned invalid json",
    "connection reset by peer",
    "connection closed",
    "connection refused",
    "broken pipe",
    "proxyconnect",
    "no such host",
    "temporary failure in name resolution",
    "tls handshake timeout",
    "i/o timeout",
    "client.timeout exceeded",
    "context deadline exceeded",
    "http2",
    "stream error",
    "server closed idle connection",
    "error connecting to api.github.com",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "http 502",
    "http 503",
    "http 504",
    "timed out after",
)


def _is_transient_gh_error(message: str) -> bool:
    lowered = message.lower()
    if any(token in lowered for token in ("http 400", "http 401", "http 403", "http 404", "http 422")):
        return False
    return bool(re.search(r"\beof\b", lowered)) or any(pattern in lowered for pattern in _TRANSIENT_GH_PATTERNS)


def _gh_read_json(
    argv: Sequence[str],
    *,
    cwd: Path | None = None,
    timeout: int = 30,
    attempts: int = 4,
) -> Any:
    for attempt in range(attempts):
        try:
            return command_json(argv, cwd=cwd, timeout=timeout)
        except ReleaseError as exc:
            if attempt + 1 < attempts and _is_transient_gh_error(str(exc)):
                time.sleep(min(2, attempt + 1))
                continue
            raise


def read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ReleaseError(f"cannot read JSON object: {path}") from exc
    if not isinstance(value, dict):
        raise ReleaseError(f"JSON root must be an object: {path}")
    return value


def write_json(path: Path, value: dict[str, Any]) -> None:
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def sha256_bytes(value: bytes) -> str:
    return f"sha256:{hashlib.sha256(value).hexdigest()}"


def git_value(root: Path, *args: str) -> str:
    return command(["git", *args], cwd=root).stdout.strip()


def repo_slug(root: Path) -> str:
    remote = git_value(root, "remote", "get-url", "origin")
    match = re.fullmatch(
        r"(?:https?://github\.com/|git@github\.com:|"
        r"ssh://git@(?:ssh\.)?github\.com(?::\d+)?/)"
        r"([^/]+)/([^/]+?)(?:\.git)?",
        remote,
    )
    if not match:
        raise ReleaseError(f"origin is not a canonical GitHub repository: {remote}")
    return f"{match.group(1)}/{match.group(2)}"


def safe_owner_ref(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or "\\" in value or Path(value).is_absolute() or ".." in Path(value).parts:
        raise ReleaseError(f"invalid {label}: expected a checkout-relative path")
    return value


def committed_json(root: Path, commit: str, relative: str) -> dict[str, Any]:
    safe_owner_ref(relative, "owner ref")
    try:
        value = json.loads(git_value(root, "show", f"{commit}:{relative}"))
    except json.JSONDecodeError as exc:
        raise ReleaseError(f"committed owner ref is not JSON: {relative}") from exc
    if not isinstance(value, dict):
        raise ReleaseError(f"committed owner ref is not an object: {relative}")
    return value


def require_canonical_checkout(root: Path, label: str) -> str:
    if git_value(root, "status", "--porcelain"):
        raise ReleaseError(f"{label} checkout must be clean before projection")
    command(["git", "fetch", "origin", "main", "--tags", "--quiet"], cwd=root)
    source_commit = git_value(root, "rev-parse", "HEAD")
    if source_commit != git_value(root, "rev-parse", "origin/main"):
        raise ReleaseError(f"{label} HEAD must equal fresh origin/main")
    return source_commit


def catalog_checkout(args: argparse.Namespace, framework_root: Path) -> Path | None:
    configured = getattr(args, "catalog_root", None) or os.environ.get("OPL_CATALOG_ROOT")
    if configured:
        return Path(configured).expanduser().resolve()
    sibling = framework_root.parent / "opl-catalog"
    return sibling.resolve() if (sibling / "catalog-index.json").is_file() else None


def canonical_catalog_commit(root: Path) -> str:
    if repo_slug(root).lower() != CATALOG_REPOSITORY:
        raise ReleaseError("Catalog origin must be gaofeng21cn/opl-catalog")
    return require_canonical_checkout(root, "Catalog")


def package_manifest_path(package_directory: Path, package_id: str) -> Path:
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", package_id):
        raise ReleaseError("invalid Package id")
    filename = f"{package_id}.json"
    paths = [package_directory / filename, *(
        package_directory / category / filename for category in CATALOG_CATEGORIES
    )]
    candidates = [path for path in paths if path.is_file()]
    if len(candidates) != 1:
        raise ReleaseError(f"expected one projection for Package {package_id} under {package_directory}")
    return candidates[0]


def root_v2_owner(owner_root: Path, package_id: str, *, require_tag: bool) -> tuple[str, str] | None:
    manifest_path = owner_root / "opl-package.json"
    if not manifest_path.is_file() or read_json(manifest_path).get("schema_version") != "opl.package.v2":
        return None
    commit = require_canonical_checkout(owner_root, "owner")
    manifest = committed_json(owner_root, commit, "opl-package.json")
    identity = manifest.get("identity")
    if (
        manifest.get("schema_version") != "opl.package.v2" or not isinstance(identity, dict)
        or identity.get("id") != package_id or not re.fullmatch(r"\d+\.\d+\.\d+", str(identity.get("version", "")))
    ):
        raise ReleaseError("v2 Package identity differs from the requested owner or version")
    version = identity["version"]
    if require_tag:
        require_release_tag(owner_root, commit, version)
    return version, commit


def require_release_tag(owner_root: Path, source_commit: str, version: str) -> None:
    tag = f"v{version}"
    if git_value(owner_root, "cat-file", "-t", f"refs/tags/{tag}") != "tag":
        raise ReleaseError(f"owner release tag must be annotated: {tag}")
    if git_value(owner_root, "rev-parse", f"{tag}^{{}}") != source_commit:
        raise ReleaseError(f"owner release tag does not select HEAD: {tag}")


def assert_checkout_unchanged(root: Path, commit: str, label: str) -> None:
    if git_value(root, "status", "--porcelain") or git_value(root, "rev-parse", "HEAD") != commit:
        raise ReleaseError(f"{label} checkout changed during source preparation")


def require_owner_source(
    owner_root: Path, package_id: str, *, owner_manifest_ref: str,
    source_root: str, workflow_profile: bool = False, require_tag: bool = False,
) -> tuple[dict[str, Any], str, str]:
    safe_owner_ref(owner_manifest_ref, "owner manifest ref")
    safe_owner_ref(source_root, "payload source root")
    source_commit = require_canonical_checkout(owner_root, "owner")
    canonical = committed_json(owner_root, source_commit, owner_manifest_ref)
    descriptor_ref = (Path(source_root) / "opl-package.json").as_posix()
    descriptor = committed_json(owner_root, source_commit, descriptor_ref)
    manifest = descriptor if workflow_profile else canonical
    version = str(manifest.get("version") or "")
    if manifest.get("package_id") != package_id or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ReleaseError("owner opl-package.json has an invalid package id or stable SemVer")
    if require_tag:
        require_release_tag(owner_root, source_commit, version)
    owner_identity = canonical.get("package") if workflow_profile else canonical
    if not isinstance(owner_identity, dict) or (
        owner_identity.get("package_id", owner_identity.get("id")) != package_id
        or owner_identity.get("version") != version
    ):
        raise ReleaseError("canonical owner manifest identity differs from the carrier descriptor")
    descriptors = [descriptor]
    if source_root != "." and (owner_root / "opl-package.json").is_file():
        descriptors.append(committed_json(owner_root, source_commit, "opl-package.json"))
    surface = manifest.get("codex_surface", {})
    for candidate in descriptors:
        candidate_surface = candidate.get("codex_surface", {})
        if (
            candidate.get("package_id") != package_id or candidate.get("version") != version
            or candidate_surface.get("plugin_id") != surface.get("plugin_id")
            or candidate_surface.get("configured_codex_plugin_carrier") != surface.get("configured_codex_plugin_carrier")
        ):
            raise ReleaseError("owner and carrier descriptor identity or version differ")
    plugin_refs = [(Path(source_root) / ".codex-plugin/plugin.json").as_posix()]
    if source_root != "." and (owner_root / ".codex-plugin/plugin.json").is_file():
        plugin_refs.append(".codex-plugin/plugin.json")
    for relative in plugin_refs:
        plugin = committed_json(owner_root, source_commit, relative)
        if plugin.get("name") != surface.get("plugin_id") or plugin.get("version") != version:
            raise ReleaseError("committed carrier plugin identity or version differs from owner")
    return manifest, version, source_commit


def require_owner_release(
    owner_root: Path, package_id: str, *, owner_manifest_ref: str,
    source_root: str, workflow_profile: bool = False,
) -> tuple[dict[str, Any], str, str]:
    return require_owner_source(
        owner_root, package_id, owner_manifest_ref=owner_manifest_ref,
        source_root=source_root, workflow_profile=workflow_profile, require_tag=True,
    )


def package_skill_ids(package: dict[str, Any]) -> list[str]:
    exports = package.get("exports")
    surface = package.get("codex_surface")
    skills = exports.get("core_skill_ids") if isinstance(exports, dict) else (
        surface.get("required_skill_ids") if isinstance(surface, dict) else None
    )
    if not isinstance(skills, list) or any(
        not isinstance(skill, str) or not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", skill)
        for skill in skills
    ):
        raise ReleaseError("Package must declare required or core skill ids")
    return skills


def owner_projection(
    owner: dict[str, Any], previous: dict[str, Any], owner_root: Path
) -> dict[str, Any]:
    # Framework registration and carrier metadata survive from the old projection.
    framework_fields = (
        "registry_entry", "source", "source_repo", "schema_ref",
        "publication_projection_order", "publication_source", "publication_channel_admission",
        "compatibility_projection", "owner_package_manifest_ref", "owner_package_descriptor_ref",
        "source_manifest_ref", "package_core", "runtime_source_carrier", "carrier_adapters",
        "opl_managed_surface", "managed_shell",
    )
    projected = copy.deepcopy(owner)
    for field in framework_fields:
        if field in previous:
            projected[field] = copy.deepcopy(previous[field])
    # Presentation fields inherit central defaults; explicit owner values win.
    previous_presentation = previous.get("presentation")
    if isinstance(previous_presentation, dict):
        if "presentation" not in owner:
            projected["presentation"] = copy.deepcopy(previous_presentation)
        elif isinstance(owner["presentation"], dict):
            projected["presentation"] = {
                **copy.deepcopy(previous_presentation), **projected["presentation"],
            }
    if "machine_boundary" not in projected and "machine_boundary" in previous:
        projected["machine_boundary"] = previous["machine_boundary"]
    if "standard_agent_descriptor_projection" in previous:
        registration = copy.deepcopy(previous["standard_agent_descriptor_projection"])
        relative = owner.get("domain_descriptor_ref", registration.get("source_ref"))
        if not isinstance(relative, str):
            raise ReleaseError("standard Agent owner has no domain_descriptor_ref")
        descriptor_path = (owner_root / relative).resolve()
        if not descriptor_path.is_relative_to(owner_root):
            raise ReleaseError("owner domain descriptor escapes the checkout")
        descriptor = read_json(descriptor_path)
        interface = descriptor.get("standard_agent_interface")
        if not isinstance(interface, dict):
            raise ReleaseError("owner domain descriptor has no standard Agent interface")
        interface_ref = f"{relative}#/standard_agent_interface"
        if interface.get("ref_kind") == "repo_json_pointer":
            interface_ref = interface.get("ref")
            if not isinstance(interface_ref, str) or "#/" not in interface_ref:
                raise ReleaseError("owner standard Agent interface has no JSON pointer ref")
            filename, pointer = interface_ref.split("#", 1)
            safe_owner_ref(filename, "standard Agent interface ref")
            interface_path = (owner_root / filename).resolve()
            if not interface_path.is_relative_to(owner_root):
                raise ReleaseError("owner standard Agent interface escapes the checkout")
            interface = read_json(interface_path)
            for segment in pointer[1:].split("/"):
                segment = segment.replace("~1", "/").replace("~0", "~")
                interface = interface.get(segment) if isinstance(interface, dict) else None
            if not isinstance(interface, dict):
                raise ReleaseError("owner standard Agent interface JSON pointer is unresolved")
        registration.update(
            source_ref=relative,
            interface_source_ref=interface_ref,
            domain_id=descriptor.get("domain_id"),
            runtime_domain_id=interface.get("runtime", {}).get("runtime_domain_id"),
            explicit_aliases=interface.get("routing", {}).get("explicit_aliases"),
        )
        projected["standard_agent_descriptor_projection"] = registration
    package_skill_ids(projected)
    return projected


def prepare(
    args: argparse.Namespace, *, source_only: bool = False, projection_root: Path | None = None,
) -> dict[str, Any]:
    owner_root = Path(args.owner_root).resolve()
    framework_root = Path(args.framework_root).resolve()
    catalog_root = None if projection_root else catalog_checkout(args, framework_root)
    catalog_commit = canonical_catalog_commit(catalog_root) if catalog_root else None
    projection_root = projection_root or catalog_root
    package_directory = projection_root / "packages" if projection_root else framework_root / LEGACY_PACKAGE_DIRECTORY
    allowlist_directory = projection_root / "allowlists" if projection_root else framework_root / LEGACY_ALLOWLIST_DIRECTORY
    package_path = package_manifest_path(package_directory, args.package_id)
    allowlist_path = allowlist_directory / f"{args.package_id}.json"
    previous = read_json(package_path)
    publication_source = previous.get("publication_source")
    if not isinstance(publication_source, dict):
        raise ReleaseError("Framework projection has no owner publication source")
    v2 = root_v2_owner(owner_root, args.package_id, require_tag=not source_only)
    if v2:
        if not catalog_root:
            raise ReleaseError("v2 Package publication requires the official Catalog")
        version, commit = v2
        if str(previous.get("source_repo", "")).removesuffix(".git") != f"https://github.com/{repo_slug(owner_root)}":
            raise ReleaseError("Catalog source_repo does not match the v2 owner")
        staged = command_json([
            sys.executable, "-m", "package_release.v2_projection",
            "--framework-root", str(framework_root), "--catalog-root", str(catalog_root),
            "--owner-root", str(owner_root), "--package-id", args.package_id,
            "--version", version, "--source-commit", commit,
        ], cwd=framework_root / "scripts")
        return {
            **staged, "catalog_source_commit": catalog_commit,
            "updated_files": [str(package_path), str(package_directory / "payloads" / f"{args.package_id}-{version}.json"),
                              str(catalog_root / "catalog-index.json")],
        }
    allowlist = read_json(allowlist_path)
    source_reader = require_owner_source if source_only else require_owner_release
    owner_manifest, version, source_commit = source_reader(
        owner_root, args.package_id,
        owner_manifest_ref=publication_source.get("owner_package_manifest_ref"),
        source_root=allowlist.get("source_root"),
        workflow_profile=previous.get("surface_kind") == "opl_workflow_profile_package_manifest.v1",
    )
    expected_repo = str(allowlist.get("source_repo") or "")
    origin_repo = f"https://github.com/{repo_slug(owner_root)}"
    for label, value in (
        ("payload allowlist", expected_repo),
        ("Framework projection", previous.get("source_repo")),
        ("owner", owner_manifest.get("source_repo", expected_repo)),
    ):
        if not isinstance(value, str) or value.removesuffix(".git") != origin_repo:
            raise ReleaseError(f"{label} source_repo does not match origin")
    owner_codex_surface = owner_manifest.get("codex_surface")
    if (
        previous.get("package_id") != args.package_id
        or previous.get("surface_kind") != owner_manifest.get("surface_kind")
        or allowlist.get("package_id") != args.package_id
        or not isinstance(owner_codex_surface, dict)
        or allowlist.get("plugin_id") != owner_codex_surface.get("plugin_id")
    ):
        raise ReleaseError("Framework package projection has an invalid identity")
    package = owner_projection(owner_manifest, previous, owner_root)
    if package_path.parent.name in CATALOG_CATEGORIES and package_path.parent.parent == package_directory:
        expected_type = CATALOG_CATEGORIES[package_path.parent.name]
        presentation = package.setdefault("presentation", {})
        if not isinstance(presentation, dict) or presentation.get("software_type", "capability") not in (
            expected_type, "capability",
        ):
            raise ReleaseError(f"Package software type must match its Catalog category: {expected_type}")
        presentation["software_type"] = expected_type
    package["source_repo"] = expected_repo
    codex_surface = package["codex_surface"]
    payload_ref = f"payloads/{args.package_id}-{version}.json"
    package["version"] = version
    if "source_commit" in previous or "source_commit" in package:
        package["source_commit"] = source_commit
    codex_surface["plugin_payload_manifest_url"] = payload_ref
    codex_surface["carrier_source_commit"] = source_commit
    payload_path = package_directory / payload_ref
    content_lock = package.get("content_lock")
    if isinstance(content_lock, dict):
        paths = content_lock.get("paths")
        if not isinstance(paths, list):
            raise ReleaseError("owner content_lock has no paths array")
        allowlist["paths"] = copy.deepcopy(paths)
        descriptor_ref = package.get("owner_package_descriptor_ref")
        if isinstance(descriptor_ref, str) and descriptor_ref not in paths:
            allowlist["paths"].append(descriptor_ref)

    with tempfile.TemporaryDirectory(prefix="opl-package-projection-") as temporary:
        temporary_root = Path(temporary)
        staged_package = temporary_root / "packages" / package_path.name
        staged_allowlist = temporary_root / "allowlists" / allowlist_path.name
        staged_package.parent.mkdir()
        staged_allowlist.parent.mkdir()
        write_json(staged_package, package)
        write_json(staged_allowlist, allowlist)
        staged_payload = staged_package.parent / payload_ref
        if payload_path.exists() or payload_path.is_symlink():
            if payload_path.is_symlink() or not payload_path.is_file():
                raise ReleaseError("immutable payload path must be a regular file")
            staged_payload.parent.mkdir()
            staged_payload.write_bytes(payload_path.read_bytes())
        generation = command_json(
            [
                "node",
                str(framework_root / "scripts/first-party-package-payload.mjs"),
                "--manifest",
                str(staged_package),
                "--allowlist",
                str(staged_allowlist),
                "--repo",
                str(owner_root),
                "--source-commit",
                source_commit,
            ],
            cwd=framework_root,
        )
        payload = read_json(staged_payload)
        if (
            payload.get("package_id") != args.package_id
            or payload.get("package_version") != version
            or payload.get("source_commit") != source_commit
        ):
            raise ReleaseError("generated Framework payload projection has an invalid identity")
        if not isinstance(generation, dict):
            raise ReleaseError("Framework payload generation result must be a JSON object")
        if "projected_allowlist_paths" in generation:
            projected_paths = generation["projected_allowlist_paths"]
            files = payload.get("files")
            if (
                not isinstance(projected_paths, list)
                or not projected_paths
                or not all(isinstance(path, str) for path in projected_paths)
                or not isinstance(files, list)
                or projected_paths != [
                    entry.get("path") if isinstance(entry, dict) else None for entry in files
                ]
            ):
                raise ReleaseError("generated Framework allowlist paths do not match the payload")
            allowlist["paths"] = projected_paths
        payload_bytes = staged_payload.read_bytes()
        index_bytes = None
        if catalog_root:
            staged_catalog = temporary_root / "catalog"
            for directory in (package_directory, allowlist_directory):
                shutil.copytree(directory, staged_catalog / directory.name)
            public_listings = catalog_root / "public-listings.json"
            if public_listings.is_file():
                shutil.copyfile(public_listings, staged_catalog / public_listings.name)
            write_json(staged_catalog / package_path.relative_to(catalog_root), package)
            write_json(staged_catalog / allowlist_path.relative_to(catalog_root), allowlist)
            staged_catalog_payload = staged_catalog / payload_path.relative_to(catalog_root)
            staged_catalog_payload.parent.mkdir(exist_ok=True)
            staged_catalog_payload.write_bytes(payload_bytes)
            index_bytes = command([
                "node", "--input-type=module", "-e",
                "const {buildCatalogIndex, canonicalJson} = await import('./scripts/build-index.mjs');"
                "process.stdout.write(canonicalJson(buildCatalogIndex(process.argv[1]).index));",
                str(staged_catalog),
            ], cwd=catalog_root).stdout.encode("utf-8")
    if catalog_root and (git_value(catalog_root, "rev-parse", "HEAD") != catalog_commit
                         or git_value(catalog_root, "status", "--porcelain")):
        raise ReleaseError("Catalog checkout changed during Package preparation")
    payload_path.parent.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=payload_path.parent, prefix=f".{payload_path.name}.") as output:
        output.write(payload_bytes)
        output.flush()
        os.fsync(output.fileno())
        os.chmod(output.name, 0o644)
        try:
            os.link(output.name, payload_path)
        except FileExistsError:
            if payload_path.is_symlink() or not payload_path.is_file() or payload_path.read_bytes() != payload_bytes:
                raise ReleaseError("same-version immutable payload bytes differ")
    if package != previous:
        write_json(package_path, package)
    updated_files = [str(package_path), str(payload_path)]
    if allowlist != read_json(allowlist_path):
        write_json(allowlist_path, allowlist)
        updated_files.append(str(allowlist_path))
    if index_bytes is not None:
        index_path = catalog_root / "catalog-index.json"
        if index_bytes != index_path.read_bytes():
            index_path.write_bytes(index_bytes)
            updated_files.append(str(index_path))
    return {
        "action": "prepare",
        "status": "projection_ready",
        "package_id": args.package_id,
        "version": version,
        "owner_source_commit": source_commit,
        "payload_sha256": sha256_bytes(payload_bytes),
        **({"catalog_source_commit": catalog_commit} if catalog_commit else {}),
        "updated_files": updated_files,
    }


def prepare_source(args: argparse.Namespace) -> dict[str, Any]:
    """Prepare exact canonical source for the existing developer carrier transport."""
    owner_root = Path(args.owner_root).resolve()
    framework_root = Path(args.framework_root).resolve()
    catalog_root = catalog_checkout(args, framework_root)
    requested_output = Path(args.output_root).expanduser()
    output_root = requested_output.resolve()
    source_roots = [owner_root, framework_root, *([catalog_root] if catalog_root else [])]
    if any(output_root.is_relative_to(root) or root.is_relative_to(output_root)
           for root in source_roots):
        raise ReleaseError("source output must be independent of the owner, Framework, and Catalog checkouts")
    if requested_output.is_symlink() or output_root.exists():
        raise ReleaseError("source output root must not already exist")
    framework_commit = require_canonical_checkout(framework_root, "Framework")
    catalog_commit = canonical_catalog_commit(catalog_root) if catalog_root else None
    output_root.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".opl-source-projection-", dir=output_root.parent) as temporary:
        staging = Path(temporary) / "projection"
        v2 = root_v2_owner(owner_root, args.package_id, require_tag=False)
        if v2:
            version, commit = v2
            if catalog_root:
                registered = read_json(package_manifest_path(catalog_root / "packages", args.package_id))
                if str(registered.get("source_repo", "")).removesuffix(".git") != f"https://github.com/{repo_slug(owner_root)}":
                    raise ReleaseError("Catalog source_repo does not match the v2 owner")
            built = command_json([
                "node", "--conditions=opl-source", "--experimental-strip-types",
                str(framework_root / "scripts/prepare-v2-package-publication.mjs"),
                "--owner-root", str(owner_root), "--source-commit", commit, "--package-id", args.package_id,
                "--package-version", version, "--output-directory", str(staging),
            ], cwd=framework_root)
            name = f"{args.package_id}-{version}.oplpack"
            artifact = staging / name
            if (
                built.get("archive_path") != str(artifact) or built.get("source_commit") != commit
                or built.get("package_id") != args.package_id or built.get("package_version") != version
                or not artifact.is_file() or sha256_bytes(artifact.read_bytes()) != built.get("archive_sha256")
            ):
                raise ReleaseError("Framework v2 candidate readback differs from its exact owner source")
            assert_checkout_unchanged(owner_root, commit, "owner")
            assert_checkout_unchanged(framework_root, framework_commit, "Framework")
            if catalog_root:
                assert_checkout_unchanged(catalog_root, catalog_commit, "Catalog")
            staging.rename(output_root)
            return {
                "action": "prepare-source", "status": "source_package_ready", "package_id": args.package_id,
                "version": version, "owner_source_commit": commit, "framework_source_commit": framework_commit,
                **({"catalog_source_commit": catalog_commit} if catalog_commit else {}),
                "archive_path": str(output_root / name), "archive_sha256": built["archive_sha256"],
                "content_digest": built["content_digest"], "publication_performed": False, "native_carrier_mutation": False,
            }
        # Export a complete immutable baseline for dependency resolution.
        source_directories = (
            {"packages": "packages", **({"allowlists": "allowlists"} if (catalog_root / "allowlists").is_dir() else {})}
            if catalog_root
            else {
                LEGACY_PACKAGE_DIRECTORY: "packages",
                LEGACY_ALLOWLIST_DIRECTORY: "allowlists",
            }
        )
        archive = Path(temporary) / "package-projection.tar"
        command(["git", "archive", "--format=tar", f"--output={archive}", catalog_commit or framework_commit,
                 *source_directories], cwd=catalog_root or framework_root)
        with tarfile.open(archive) as snapshot:
            for member in snapshot:
                if member.isdir():
                    continue
                prefix = next((name for name in source_directories if member.name.startswith(f"{name}/")), None)
                if not prefix or not member.isfile():
                    raise ReleaseError("Package projection snapshot must contain regular files only")
                relative = safe_owner_ref(member.name[len(prefix) + 1:], "Package projection snapshot path")
                target = staging / source_directories[prefix] / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                stream = snapshot.extractfile(member)
                if stream is None:
                    raise ReleaseError("Package projection snapshot file is unreadable")
                target.write_bytes(stream.read())
        result = prepare(args, source_only=True, projection_root=staging)
        assert_checkout_unchanged(owner_root, result["owner_source_commit"], "owner")
        assert_checkout_unchanged(framework_root, framework_commit, "Framework")
        if catalog_root:
            assert_checkout_unchanged(catalog_root, catalog_commit, "Catalog")
        package_path = package_manifest_path(staging / "packages", args.package_id)
        package = read_json(package_path)
        carrier = package["codex_surface"].get("configured_codex_plugin_carrier", {})
        selector = carrier.get("plugin_selector")
        if not isinstance(selector, str) or selector.count("@") != 1:
            raise ReleaseError("source Package must retain its declared native plugin identity")
        updated_files = [str(output_root / Path(filename).relative_to(staging)) for filename in result["updated_files"]]
        if output_root.exists():
            raise ReleaseError("source output root was created during preparation")
        staging.rename(output_root)
    projection_directory = output_root / "packages"
    return {
        **result, "action": "prepare-source", "status": "source_projection_ready",
        "updated_files": updated_files, "package_projection_dir": str(projection_directory),
        "framework_source_commit": framework_commit,
        **({"catalog_source_commit": catalog_commit} if catalog_commit else {}),
        "plugin_selector": selector,
        "source_mode": "git_checkout", "publication_performed": False,
        "native_carrier_mutation": False,
        "installation_environment": {
            "OPL_PACKAGE_PROJECTION_DIR": str(projection_directory),
            "OPL_MODULE_SOURCE_MODE": "git_checkout",
            f"OPL_MODULE_PATH_{re.sub(r'[^A-Za-z0-9]', '', args.package_id).upper()}": str(owner_root),
        },
    }


def oci_descriptor(ref: str) -> dict[str, Any]:
    value = command_json(["oras", "manifest", "fetch", "--descriptor", ref], timeout=120)
    if not isinstance(value, dict) or not re.fullmatch(r"sha256:[0-9a-f]{64}", str(value.get("digest") or "")):
        raise ReleaseError(f"OCI descriptor has no valid digest: {ref}")
    return value


def latest_stable_predecessor(image: str, *, resolve_in_publisher: bool = False) -> str:
    ref = f"{image}:latest-stable"
    result = command(
        ["oras", "manifest", "fetch", "--descriptor", ref],
        timeout=120,
        check=False,
    )
    if result.returncode == 0:
        try:
            value = json.loads(result.stdout)
            digest = str(value.get("digest") or "")
        except (json.JSONDecodeError, AttributeError) as exc:
            raise ReleaseError(f"latest-stable descriptor is invalid: {ref}") from exc
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise ReleaseError(f"latest-stable descriptor has no valid digest: {ref}")
        return digest
    lowered = f"{result.stdout}\n{result.stderr}".lower()
    if any(token in lowered for token in ("manifest unknown", "name unknown", "not found", "404")):
        return "none"
    if resolve_in_publisher and any(token in lowered for token in ("denied", "unauthorized")):
        # A protected publisher can read with its Package-scoped credential.
        # This is an instruction to resolve there, never an absence assertion.
        return "resolve-authenticated"
    raise ReleaseError(f"cannot read latest-stable predecessor: {ref}")


def run_id_from_dispatch(output: str) -> int | None:
    match = re.search(r"/actions/runs/(\d+)", output)
    return int(match.group(1)) if match else None


def find_run_id(repo: str, request_id: str, caller_commit: str) -> int | None:
    runs = _gh_read_json(
        [
            "gh",
            "run",
            "list",
            "--repo",
            repo,
            "--workflow",
            "publish-package.yml",
            "--branch",
            "main",
            "--limit",
            "20",
            "--json",
            "databaseId,displayTitle,headSha",
        ],
        timeout=60,
    )
    if not isinstance(runs, list):
        return None
    matches = [
        item
        for item in runs
        if isinstance(item, dict)
        and request_id in str(item.get("displayTitle") or "")
        and item.get("headSha") == caller_commit
    ]
    if len(matches) > 1:
        raise ReleaseError("publication request id matched more than one workflow run")
    return int(matches[0]["databaseId"]) if matches else None


def wait_for_run_id(repo: str, request_id: str, caller_commit: str) -> int:
    for _ in range(30):
        run_id = find_run_id(repo, request_id, caller_commit)
        if run_id is not None:
            return run_id
        time.sleep(2)
    raise ReleaseError("dispatched publication run did not become visible")


def _approval_stage_still_pending(run: dict[str, Any]) -> bool:
    status = str(run.get("status") or "")
    if status in ("queued", "waiting"):
        return True
    if status != "in_progress":
        return False
    jobs = run.get("jobs")
    if not isinstance(jobs, list) or not jobs:
        return False
    job_dicts = [job for job in jobs if isinstance(job, dict)]
    if not job_dicts:
        return False
    authority_jobs = [
        job
        for job in job_dicts
        if str(job.get("name") or "") == "publication-authority"
        or str(job.get("name") or "").endswith("/ publication-authority")
    ]
    if authority_jobs:
        if any(str(job.get("status") or "") != "completed" for job in authority_jobs):
            return True
        if any(str(job.get("conclusion") or "") not in ("", "success") for job in authority_jobs):
            return False
        downstream = [job for job in job_dicts if job not in authority_jobs]
        if not downstream:
            return True
        return any(
            str(job.get("status") or "") in ("queued", "waiting", "pending", "requested")
            for job in downstream
        )
    return any(str(job.get("status") or "") in ("waiting", "pending") for job in job_dicts)


def approve_release_environment(repo: str, run_id: int, request_id: str) -> dict[str, Any]:
    endpoint = f"repos/{repo}/actions/runs/{run_id}/pending_deployments"
    last_status = ""
    approval_unknown = False
    environment_id = None
    for attempt in range(60):
        try:
            pending = _gh_read_json(["gh", "api", endpoint], timeout=30)
        except ReleaseError as exc:
            message = str(exc)
            if (
                not approval_unknown
                and attempt < 5
                and ("HTTP 404" in message or ("404" in message and "Not Found" in message))
            ):
                last_status = "queued"
                time.sleep(1)
                continue
            raise
        if not isinstance(pending, list):
            raise ReleaseError("GitHub pending deployments readback is invalid")
        if pending:
            matches = [
                item
                for item in pending
                if isinstance(item, dict)
                and isinstance(item.get("environment"), dict)
                and item["environment"].get("name") == "release-stable"
            ]
            if len(pending) != 1 or len(matches) != 1:
                raise ReleaseError("publication has an unexpected pending deployment set")
            deployment = matches[0]
            pending_environment_id = deployment["environment"].get("id")
            if approval_unknown and pending_environment_id != environment_id:
                raise ReleaseError("release-stable environment identity changed during approval reconciliation")
            environment_id = pending_environment_id
            if not isinstance(environment_id, int):
                raise ReleaseError("release-stable pending deployment has no environment identity")
            if not approval_unknown:
                if deployment.get("current_user_can_approve") is not True:
                    environment = _gh_read_json(["gh", "api", f"repos/{repo}/environments/release-stable"], timeout=30)
                    if (
                        not isinstance(environment, dict) or environment.get("id") != environment_id
                        or environment.get("name") != "release-stable"
                        or not isinstance(environment.get("protection_rules"), list)
                        or any(not isinstance(rule, dict) for rule in environment["protection_rules"])
                    ):
                        raise ReleaseError("release-stable protection metadata is invalid")
                    if any(rule.get("type") == "required_reviewers" for rule in environment["protection_rules"]):
                        raise ReleaseError("current GitHub identity cannot approve release-stable")
                    # Branch policy/timer transitions are observed by the existing run watch.
                    return {"status": "automatic_pending", "environment": "release-stable", "environment_id": environment_id}
                try:
                    command_json(
                        [
                            "gh", "api", "--method", "POST", endpoint,
                            "-F", f"environment_ids[]={environment_id}",
                            "-f", "state=approved",
                            "-f", f"comment=Authorized OPL Package publication {request_id}",
                        ],
                        timeout=30,
                    )
                except ReleaseError:
                    # The write may have landed. Reconcile this run without another POST.
                    approval_unknown = True
                    continue
                return {
                    "status": "approved",
                    "environment": "release-stable",
                    "environment_id": environment_id,
                }
        run = _gh_read_json(
            ["gh", "run", "view", str(run_id), "--repo", repo, "--json", "status,conclusion,jobs"],
            timeout=30,
        )
        last_status = str(run.get("status") or "") if isinstance(run, dict) else ""
        if approval_unknown:
            if last_status == "completed" and run.get("conclusion") != "success":
                raise ReleaseError(
                    f"publication workflow ended without verified environment approval: https://github.com/{repo}/actions/runs/{run_id}"
                )
            if not pending and last_status in ("in_progress", "completed"):
                return {"status": "approval_reconciled", "environment": "release-stable", "environment_id": environment_id}
            time.sleep(1)
            continue
        if not _approval_stage_still_pending(run if isinstance(run, dict) else {}):
            return {"status": "not_required", "environment": None, "environment_id": None}
        time.sleep(1)
    if approval_unknown:
        raise ReleaseError(
            f"release-stable approval outcome remains unknown; inspect https://github.com/{repo}/actions/runs/{run_id} before any retry"
        )
    if last_status == "waiting":
        raise ReleaseError("release-stable approval did not become available within 60s")
    return {"status": "not_required", "environment": None, "environment_id": None}


def watch_publication_run(repo: str, run_id: int) -> None:
    for attempt in range(4):
        watched = subprocess.run(
            [
                "gh",
                "run",
                "watch",
                str(run_id),
                "--repo",
                repo,
                "--compact",
                "--exit-status",
                "--interval",
                "5",
            ],
            text=True,
            stdout=sys.stderr,
            stderr=sys.stderr,
            env=_command_env(["gh"]),
            check=False,
        )
        if watched.returncode == 0:
            return
        state = _gh_read_json(
            ["gh", "run", "view", str(run_id), "--repo", repo, "--json", "status,conclusion"],
            timeout=30,
        )
        if isinstance(state, dict):
            status = str(state.get("status") or "")
            conclusion = str(state.get("conclusion") or "")
            if status == "completed":
                if conclusion == "success":
                    return
                raise ReleaseError(f"publication workflow failed: {run_id}")
            if attempt < 3:
                time.sleep(2)
                continue
        raise ReleaseError(f"publication workflow failed: {run_id}")


def validate_receipt(
    receipt: dict[str, Any],
    *,
    package_id: str,
    version: str,
    owner_commit: str,
    framework_commit: str,
    request_id: str,
    expected_predecessor: str | None = None,
    catalog_commit: str | None = None,
) -> str:
    package = receipt.get("package")
    immutable = receipt.get("immutable")
    latest = receipt.get("latest_stable")
    attestations = receipt.get("attestations")
    if (
        receipt.get("status") != "published_and_verified"
        or receipt.get("publication_request_id") != request_id
        or not isinstance(package, dict)
        or package.get("package_id") != package_id
        or package.get("version") != version
        or package.get("owner_source_commit") != owner_commit
        or package.get("framework_source_commit") != framework_commit
        or (catalog_commit is not None and package.get("catalog_source_commit") != catalog_commit)
        or not isinstance(immutable, dict)
        or not isinstance(latest, dict)
        or immutable.get("digest") != latest.get("digest")
        or not isinstance(attestations, dict)
        or attestations.get("status") != "verified"
    ):
        raise ReleaseError("publication receipt does not match the requested release")
    observed_predecessor = str(latest.get("predecessor_digest") or "")
    if observed_predecessor != "none" and not re.fullmatch(r"sha256:[0-9a-f]{64}", observed_predecessor):
        raise ReleaseError("publication receipt has no resolved predecessor")
    if expected_predecessor not in (None, "resolve-authenticated", observed_predecessor):
        raise ReleaseError("publication receipt predecessor differs from the requested release")
    digest = str(immutable.get("digest") or "")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ReleaseError("publication receipt has an invalid digest")
    return digest


def seconds_between(start: str, end: str) -> float:
    def parsed(value: str) -> datetime:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))

    return round((parsed(end) - parsed(start)).total_seconds(), 3)


PRIVATE_PUBLICATION_INPUTS = (
    "expected_package_version", "expected_owner_source_commit",
    "expected_latest_stable_predecessor", "publication_request_id",
)
PRIVATE_OPTIONAL_PUBLICATION_INPUTS = {"automation_source_run_id", "expected_catalog_source_commit"}


def parse_private_wrapper(source: str) -> dict[str, Any]:
    """Read the registered wrapper's mapping/scalar YAML subset without evaluation."""
    document: dict[str, Any] = {}
    stack: list[tuple[int, dict[str, Any]]] = [(-2, document)]
    for line in source.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.fullmatch(r"( *)([A-Za-z_][A-Za-z0-9_-]*):(?: +(.*))?", line.rstrip())
        if not match or len(match[1]) % 2:
            raise ReleaseError("private publisher wrapper requires plain mapping/scalar YAML")
        indent, key, value = len(match[1]), match[2], match[3]
        while stack[-1][0] >= indent:
            stack.pop()
        if indent != stack[-1][0] + 2 or key in stack[-1][1]:
            raise ReleaseError("private publisher wrapper has duplicate keys or invalid indentation")
        parent = stack[-1][1]
        if value is None:
            parent[key] = {}
            stack.append((indent, parent[key]))
        else:
            if value[0] in "!&*[{|>" or " #" in value:
                raise ReleaseError("private publisher wrapper contains unsupported YAML values")
            if value[0] in "\"'":
                if len(value) < 2 or value[-1] != value[0]:
                    raise ReleaseError("private publisher wrapper contains an invalid quoted value")
                value = value[1:-1]
            parent[key] = value
    return document


def private_publication_target(
    package: dict[str, Any], framework_root: Path, selected_commit: str,
    *, catalog_root: Path | None = None, catalog_commit: str | None = None,
) -> dict[str, str | None]:
    source_repo = package.get("source_repo")
    match = re.fullmatch(r"https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)\.git", str(source_repo or ""))
    if not match:
        raise ReleaseError("private Package has no canonical owner repository")
    repo = match[1]
    metadata = _gh_read_json(["gh", "api", f"repos/{repo}"])
    if (
        not isinstance(metadata, dict) or metadata.get("private") is not True
        or str(metadata.get("full_name") or "").lower() != repo.lower()
        or metadata.get("default_branch") != "main"
    ):
        raise ReleaseError("private publication requires the private owner repository's main branch")
    reference = _gh_read_json(["gh", "api", f"repos/{repo}/git/ref/heads/main"])
    caller_commit = reference.get("object", {}).get("sha") if isinstance(reference, dict) else None
    if not isinstance(caller_commit, str) or not re.fullmatch(r"[0-9a-f]{40}", caller_commit):
        raise ReleaseError("private publisher main has no exact commit")
    content = _gh_read_json([
        "gh", "api", f"repos/{repo}/contents/.github/workflows/publish-package.yml?ref={caller_commit}",
    ])
    try:
        if not isinstance(content, dict) or content.get("encoding") != "base64":
            raise ValueError("not a base64 file")
        wrapper = parse_private_wrapper(base64.b64decode(content["content"]).decode("utf-8"))
        inputs = wrapper["on"]["workflow_dispatch"]["inputs"]
        jobs = wrapper["jobs"]
        job = jobs["publish-package"]
        bindings = job["with"]
        optional_inputs = set(inputs) & PRIVATE_OPTIONAL_PUBLICATION_INPUTS
        uses = re.fullmatch(
            r"gaofeng21cn/one-person-lab/\.github/workflows/publish-package\.yml@([0-9a-f]{40})",
            str(job.get("uses") or ""),
        )
        framework_commit = uses[1] if uses else ""
        if (
            set(inputs) != set(PRIVATE_PUBLICATION_INPUTS) | optional_inputs
            or any(inputs[name].get("required") != "false" or inputs[name].get("type") != "string"
                   or inputs[name].get("default") != "" for name in optional_inputs)
            or any(inputs[name].get("required") != "true" or inputs[name].get("type") != "string" for name in PRIVATE_PUBLICATION_INPUTS)
            or set(jobs) != {"publish-package"}
            or not framework_commit
            or job.get("if") != "github.ref == 'refs/heads/main'"
            or job.get("secrets") != "inherit"
            or set(bindings) != {*PRIVATE_PUBLICATION_INPUTS, *optional_inputs, "package_id", "expected_framework_source_commit"}
            or bindings.get("package_id") != package["package_id"]
            or bindings.get("expected_framework_source_commit") != framework_commit
            or any(bindings[name] != "${{ inputs." + name + " }}" for name in PRIVATE_PUBLICATION_INPUTS)
            or any(bindings[name] != "${{ inputs." + name + " }}" for name in optional_inputs)
        ):
            raise ReleaseError("private publisher wrapper identity, inputs, or fixed Framework pin differ")
    except (KeyError, TypeError, ValueError, AttributeError, UnicodeDecodeError) as exc:
        raise ReleaseError("private publisher wrapper is invalid") from exc
    ancestry = command(
        ["git", "merge-base", "--is-ancestor", framework_commit, selected_commit],
        cwd=framework_root, check=False,
    )
    if ancestry.returncode != 0:
        raise ReleaseError("private publisher Framework pin is not a known canonical ancestor")
    target = {"repo": repo, "caller_commit": caller_commit, "framework_commit": framework_commit}
    if catalog_commit and "expected_catalog_source_commit" in optional_inputs:
        return {**target, "catalog_commit": catalog_commit}

    if package.get("v2_release") is not None:
        raise ReleaseError("v2 private publication requires a publisher that accepts the Catalog commit")
    manifest_ref = f"{LEGACY_PACKAGE_DIRECTORY}/{package['package_id']}.json"
    pinned = committed_json(framework_root, framework_commit, manifest_ref)
    def release_identity(manifest: dict[str, Any]) -> dict[str, Any]:
        surface = manifest.get("codex_surface", {})
        carrier = surface.get("configured_codex_plugin_carrier", {})
        return {
            **{key: manifest.get(key) for key in (
                "package_id", "version", "source_repo", "visibility", "access_policy_ref",
                "credential_provider", "content_lock",
            )},
            **{key: surface.get(key) for key in ("plugin_id", "carrier_source_commit", "plugin_payload_manifest_url")},
            "publication_ref": carrier.get("publication_ref"),
        }
    if release_identity(pinned) != release_identity(package):
        raise ReleaseError("private publisher Framework pin selects a different Package projection")
    payload_ref = safe_owner_ref(package["codex_surface"].get("plugin_payload_manifest_url"), "Package payload ref")
    payload_path = f"{LEGACY_PACKAGE_DIRECTORY}/{payload_ref}"
    if catalog_root and catalog_commit:
        pinned_payload = git_value(framework_root, "rev-parse", f"{framework_commit}:{payload_path}")
        selected_payload = git_value(catalog_root, "rev-parse", f"{catalog_commit}:packages/{payload_ref}")
    else:
        pinned_payload = command(["git", "show", f"{framework_commit}:{payload_path}"], cwd=framework_root).stdout
        selected_payload = command(["git", "show", f"{selected_commit}:{payload_path}"], cwd=framework_root).stdout
    if pinned_payload != selected_payload:
        raise ReleaseError("private publisher Framework pin selects different Package payload bytes")
    return {**target, "catalog_commit": None}


PRIVATE_REGISTRY_ADAPTER = r"""
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
let temporary;
let safeError = 'Private Package registry readback failed.';
const fail = (message) => { safeError = message; throw new Error(message); };
try {
  const root = process.argv[1];
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const package_ = input.package;
  if (typeof package_.package_id !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(package_.package_id)) {
    fail('Private Package identity is invalid.');
  }
  if (input.action !== 'receipt' && input.action !== 'predecessor') fail('Unknown private Package readback action.');
  const packagePublicKey = path.join(root, 'contracts/opl-framework/keys/private-packages', `${package_.package_id}.pub`);
  const publicKey = fs.existsSync(packagePublicKey)
    ? packagePublicKey : path.join(root, 'contracts/opl-framework/keys/private-package-signing.pub');
  const publicationRef = package_.codex_surface.configured_codex_plugin_carrier.publication_ref;
  const image = publicationRef.replace(/:latest-stable$/, '');
  const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
  const { preparePrivatePackageRegistryAccess } = await load('scripts/private-package-source-access.mjs');
  if (input.action === 'receipt') temporary = input.registryConfigRoot;
  const access = preparePrivatePackageRegistryAccess(publicationRef, temporary);
  if (access === 'source_not_configured') {
    fail('Private Package software source is disabled or has no configured credential.');
  }
  if (access !== 'ready') fail('Private Package configured credential is unavailable.');
  if (input.action === 'predecessor') {
    // Private 404s can conceal authorization failure; the protected publisher resolves it.
    process.stdout.write(JSON.stringify({ predecessor: 'resolve-authenticated' }));
  } else {
    const env = { ...process.env, DOCKER_CONFIG: temporary };
    const descriptor = (ref) => {
      const result = spawnSync('oras', ['manifest', 'fetch', '--descriptor', ref], {
        env, encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 * 1024,
      });
      if (result.error) fail('Private Package OCI descriptor is unavailable.');
      if (result.status !== 0) {
        fail('Private Package OCI descriptor is unavailable.');
      }
      const digest = JSON.parse(result.stdout).digest;
      if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) fail('Private Package OCI descriptor has an invalid digest.');
      return digest;
    };
    const digest = descriptor(`${image}:${input.version}`);
    if (descriptor(publicationRef) !== digest) fail('Private Package latest-stable differs from the selected version.');
    const { verifyPrivatePackagePublication } = await load('scripts/oci-publication-receipt-readback.mjs');
    const output = verifyPrivatePackagePublication({
      subject: `${image}@${digest}`, packageId: package_.package_id, version: input.version,
      sourceRepo: package_.source_repo, sourceCommit: input.sourceCommit,
      accessPolicyRef: package_.access_policy_ref, credentialProvider: package_.credential_provider,
      publicKey,
      includeReceipt: true,
      publicationRequestId: input.receiptSelector?.publicationRequestId,
      workflowRepository: input.receiptSelector?.workflowRepository,
      workflowRunId: input.receiptSelector?.workflowRunId,
    }, env);
    if (output?.status !== 'verified' || !output.receipt) fail('Shared private Package verifier did not return a verified receipt.');
    process.stdout.write(JSON.stringify(output));
  }
} catch {
  process.stderr.write(safeError + '\n');
  process.exitCode = 1;
} finally {
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
}
"""


def package_publication_identity(package: dict[str, Any]) -> tuple[str, str]:
    if "v2_release" not in package:
        return str(package.get("version") or ""), str(package["codex_surface"].get("carrier_source_commit") or "")
    release = package["v2_release"]
    if isinstance(release, dict):
        version, commit = release.get("version"), release.get("source_commit")
        if (
            isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+", version)
            and isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit)
        ):
            return version, commit
    raise ReleaseError("Catalog v2 release has an invalid Package version or owner commit")


def private_registry_readback(
    framework_root: Path, package: dict[str, Any], *, action: str,
    receipt_selector: dict[str, str] | None = None,
) -> dict[str, Any]:
    # Credentials remain inside the Framework adapter process and its temporary config.
    # Python also owns cleanup when the child is terminated before its finally block.
    version, source_commit = package_publication_identity(package)
    with tempfile.TemporaryDirectory(prefix="opl-flow-private-registry-") as temporary:
        result = command(
            ["node", "--input-type=module", "-e", PRIVATE_REGISTRY_ADAPTER, str(framework_root)],
            input_text=json.dumps({
                "action": action, "package": package, "registryConfigRoot": temporary,
                "version": version, "sourceCommit": source_commit,
                "receiptSelector": receipt_selector,
            }),
            timeout=600, check=False,
        )
    if result.returncode != 0:
        known_errors = {
            "Private Package software source is disabled or has no configured credential.",
            "Private Package configured credential is unavailable.",
        }
        detail = result.stderr.strip()
        raise ReleaseError(detail if detail in known_errors else "private Package registry readback failed")
    try:
        output = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise ReleaseError("private Package readback did not return JSON") from exc
    if not isinstance(output, dict):
        raise ReleaseError("private Package readback did not return an object")
    return output


def publish(args: argparse.Namespace) -> dict[str, Any]:
    framework_root = Path(args.framework_root).resolve()
    catalog_root = catalog_checkout(args, framework_root)
    catalog_commit = canonical_catalog_commit(catalog_root) if catalog_root else None
    command(["git", "fetch", "origin", "main", "--quiet"], cwd=framework_root)
    framework_commit = git_value(framework_root, "rev-parse", "HEAD")
    if framework_commit != git_value(framework_root, "rev-parse", "origin/main"):
        raise ReleaseError("Framework HEAD must equal fresh origin/main")
    if git_value(framework_root, "status", "--porcelain"):
        raise ReleaseError("Framework checkout must be clean before publication")
    package_directory = catalog_root / "packages" if catalog_root else framework_root / LEGACY_PACKAGE_DIRECTORY
    package_path = package_manifest_path(package_directory, args.package_id)
    package = (
        committed_json(catalog_root, catalog_commit, package_path.relative_to(catalog_root).as_posix())
        if catalog_root and catalog_commit else read_json(package_path)
    )
    if package.get("package_id") != args.package_id:
        raise ReleaseError("Framework Package identity differs from the requested Package")
    codex_surface = package.get("codex_surface")
    if not isinstance(codex_surface, dict):
        raise ReleaseError("Framework package projection has no codex_surface")
    version, owner_commit = package_publication_identity(package)
    carrier = codex_surface.get("configured_codex_plugin_carrier")
    publication_ref = carrier.get("publication_ref") if isinstance(carrier, dict) else None
    if not isinstance(publication_ref, str) or not publication_ref.endswith(":latest-stable"):
        raise ReleaseError("Framework Package has no latest-stable publication_ref")
    visibility = package.get("visibility", "public")
    if visibility not in ("public", "authorized_only"):
        raise ReleaseError("Framework Package has an invalid publication visibility")
    private = visibility == "authorized_only"
    image = publication_ref.removesuffix(":latest-stable")
    selected_commit = framework_commit
    target = private_publication_target(
        package, framework_root, selected_commit, catalog_root=catalog_root, catalog_commit=catalog_commit,
    ) if private else {
        "repo": repo_slug(framework_root), "caller_commit": framework_commit, "framework_commit": framework_commit,
        "catalog_commit": catalog_commit,
    }
    repo, caller_commit = target["repo"], target["caller_commit"]
    framework_commit = target["framework_commit"]
    publisher_catalog_commit = target["catalog_commit"]
    if private:
        if (
            image != f"ghcr.io/{repo.split('/')[0].lower()}/one-person-lab-private-packages/{args.package_id}"
            or package.get("access_policy_ref") != f"github-package:{image.removeprefix('ghcr.io/')}"
            or package.get("credential_provider") != "github_packages"
        ):
            raise ReleaseError("private Package registry and access identity differ from its owner")
        predecessor = private_registry_readback(framework_root, package, action="predecessor").get("predecessor")
        if predecessor not in ("none", "resolve-authenticated") and not re.fullmatch(r"sha256:[0-9a-f]{64}", str(predecessor or "")):
            raise ReleaseError("private Package predecessor is invalid")
    else:
        predecessor = latest_stable_predecessor(image, resolve_in_publisher=True)
    request_id = args.request_id or (
        f"{args.package_id}-{version}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-"
        f"{framework_commit[:10]}"
    )
    dispatch_args = [
        "gh",
        "workflow",
        "run",
        "publish-package.yml",
        "--repo",
        repo,
        "--ref",
        "main",
        "-f",
        f"expected_package_version={version}",
        "-f",
        f"expected_owner_source_commit={owner_commit}",
        "-f",
        f"expected_latest_stable_predecessor={predecessor}",
        "-f",
        f"publication_request_id={request_id}",
    ]
    if not private:
        dispatch_args.extend(["-f", f"package_id={args.package_id}", "-f", f"expected_framework_source_commit={framework_commit}"])
    if publisher_catalog_commit:
        dispatch_args.extend(["-f", f"expected_catalog_source_commit={publisher_catalog_commit}"])
    dispatched = command(dispatch_args, check=False)
    combined_output = f"{dispatched.stdout}\n{dispatched.stderr}"
    run_id = run_id_from_dispatch(combined_output)
    if dispatched.returncode != 0:
        run_id = find_run_id(repo, request_id, caller_commit)
        if run_id is None:
            raise ReleaseError("publication dispatch failed and no matching run exists")
    if run_id is None:
        run_id = wait_for_run_id(repo, request_id, caller_commit)
    environment_approval = approve_release_environment(repo, run_id, request_id)
    sys.stderr.write(f"Watching Package publication run {run_id}\n")
    watch_publication_run(repo, run_id)

    run = _gh_read_json(
        [
            "gh",
            "run",
            "view",
            str(run_id),
            "--repo",
            repo,
            "--json",
            "jobs,createdAt,updatedAt,conclusion,url,headSha",
        ],
        timeout=60,
    )
    if not isinstance(run, dict) or run.get("conclusion") != "success" or run.get("headSha") != caller_commit:
        raise ReleaseError("publication workflow did not finish successfully at the selected caller commit")
    if private:
        verified = private_registry_readback(framework_root, package, action="receipt", receipt_selector={
            "publicationRequestId": request_id, "workflowRepository": repo, "workflowRunId": str(run_id),
        })
        receipt = verified.get("receipt")
        workflow = receipt.get("workflow") if isinstance(receipt, dict) else None
        if (
            verified.get("status") != "verified" or not isinstance(workflow, dict)
            or workflow.get("repository") != repo or str(workflow.get("run_id")) != str(run_id)
        ):
            raise ReleaseError("private Package receipt does not match its owner workflow run")
    else:
        receipt = None
        for attempt in range(3):
            with tempfile.TemporaryDirectory(prefix="opl-package-receipt-") as temporary:
                try:
                    command(
                        ["gh", "run", "download", str(run_id), "--repo", repo, "--dir", temporary]
                    )
                except ReleaseError as exc:
                    if attempt < 2 and _is_transient_gh_error(str(exc)):
                        time.sleep(attempt + 1)
                        continue
                    raise
                receipts = list(Path(temporary).rglob("publication-receipt.json"))
                if len(receipts) != 1:
                    raise ReleaseError("publication workflow did not expose one receipt")
                receipt = read_json(receipts[0])
                break
        assert receipt is not None
    digest = validate_receipt(
        receipt,
        package_id=args.package_id,
        version=version,
        owner_commit=owner_commit,
        framework_commit=framework_commit,
        request_id=request_id,
        expected_predecessor=predecessor,
        catalog_commit=publisher_catalog_commit,
    )
    immutable_ref = str(receipt["immutable"]["ref"])
    latest_ref = str(receipt["latest_stable"]["ref"])
    attestation = receipt["attestations"]
    if not private:
        if oci_descriptor(immutable_ref)["digest"] != digest:
            raise ReleaseError("immutable OCI readback digest differs from receipt")
        if oci_descriptor(latest_ref)["digest"] != digest:
            raise ReleaseError("latest-stable OCI readback digest differs from receipt")
        for predicate_type in ("slsaprovenance1", "spdxjson"):
            command(
                [
                    "cosign", "verify-attestation", "--type", predicate_type,
                    "--certificate-identity", str(attestation["certificate_identity"]),
                    "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com",
                    str(attestation["subject"]),
                ],
                timeout=120,
            )
    jobs = run.get("jobs") if isinstance(run.get("jobs"), list) else []
    job = jobs[0] if jobs and isinstance(jobs[0], dict) else {}
    timings = {
        "total_seconds": seconds_between(str(run["createdAt"]), str(run["updatedAt"])),
        "queue_seconds": seconds_between(str(run["createdAt"]), str(job["startedAt"])),
        "job_seconds": seconds_between(str(job["startedAt"]), str(job["completedAt"])),
    } if job.get("startedAt") and job.get("completedAt") else {}
    return {
        "action": "publish",
        "status": "published_and_verified",
        "package_id": args.package_id,
        "version": version,
        "owner_source_commit": owner_commit,
        "framework_source_commit": framework_commit,
        "framework_projection_commit": selected_commit,
        **({"catalog_source_commit": catalog_commit} if catalog_commit else {}),
        "publisher_repository": repo,
        "publisher_source_commit": caller_commit,
        "publication_request_id": request_id,
        "run_id": run_id,
        "run_url": run.get("url"),
        "digest": digest,
        "latest_stable_predecessor": receipt["latest_stable"]["predecessor_digest"],
        "environment_approval": environment_approval,
        "timings": timings,
    }


def profile_delta(
    before: tuple[str | None, bytes | None],
    after: tuple[str | None, bytes | None],
    user_path: Path,
) -> dict[str, Any]:
    before_path, before_bytes = before
    after_path, after_bytes = after
    user_bytes = user_path.read_bytes() if user_path.is_file() else None
    changed = before_bytes != after_bytes
    merge_required = changed and user_bytes != after_bytes
    user_contains_default = (
        user_bytes is not None
        and after_bytes is not None
        and after_bytes.strip() in user_bytes
    )
    diff = ""
    if changed and before_bytes is not None and after_bytes is not None:
        diff = "".join(
            difflib.unified_diff(
                before_bytes.decode("utf-8").splitlines(keepends=True),
                after_bytes.decode("utf-8").splitlines(keepends=True),
                fromfile=before_path or "previous-default",
                tofile=after_path or "current-default",
            )
        )
    status = (
        "profile_merge_required"
        if merge_required
        else "current"
        if user_bytes == after_bytes
        else "default_profile_unchanged"
    )
    return {
        "target_host": "codex",
        "status": status,
        "profile_merge_required": merge_required,
        "user_contains_current_default": user_contains_default,
        "user_profile_path": str(user_path),
        "user_profile_sha256": sha256_bytes(user_bytes) if user_bytes is not None else None,
        "previous_default_sha256": sha256_bytes(before_bytes) if before_bytes is not None else None,
        "current_default_sha256": sha256_bytes(after_bytes) if after_bytes is not None else None,
        "default_profile_changed": changed,
        "default_profile_diff": diff or None,
        "automatic_write_performed": False,
    }


def v2_profile_snapshot(installed: dict[str, Any] | None, profile: dict[str, Any] | None) -> tuple[str | None, bytes | None]:
    if not installed or not profile:
        return None, None
    root = Path(installed["install_path"]).resolve()
    ref = safe_owner_ref(profile.get("runtime_profile", {}).get("source_path"), "default Profile source")
    default = (root / ref).resolve()
    if not default.is_relative_to(root) or not default.is_file():
        raise ReleaseError("installed Package does not contain its declared default Profile")
    return str(default), default.read_bytes()


def activate_v2_release(args, package, package_directory, catalog_commit):
    # Some older v2 clients ignore unknown options on pack.ensure. Check the exact
    # operation before any mutation; its daemon RPC rejects unsupported servers.
    cli = command_json([args.opl_bin, "--version", "--json"])
    if cli.get("api_version") != "2.0" or "pack.ensure.exact-release" not in cli.get("features", []):
        raise ReleaseError("This release requires a Framework CLI supporting pack.ensure.exact-release.")
    selected = package["v2_release"]
    package_id = args.package_id
    if not isinstance(selected, dict) or package.get("package_id") != package_id:
        raise ReleaseError("Invalid Catalog v2 release identity")
    version, commit = selected.get("version"), selected.get("source_commit")
    if (not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version)
            or not isinstance(commit, str) or not re.fullmatch(r"[a-f0-9]{40}", commit)
            or selected.get("payload_manifest_ref") != f"payloads/{package_id}-{version}.json"):
        raise ReleaseError("Invalid v2 release selection in Catalog")
    payload_path = package_directory / selected["payload_manifest_ref"]
    try:
        payload_bytes = payload_path.read_bytes()
        payload = json.loads(payload_bytes)
    except (OSError, ValueError) as exc:
        raise ReleaseError("Catalog v2 release payload is unavailable") from exc
    if (sha256_bytes(payload_bytes) != selected.get("payload_sha256") or not isinstance(payload, dict)
            or payload.get("package_format") != "v2" or payload.get("package_id") != package_id
            or payload.get("source_commit") != commit or payload.get("package_version") != version):
        raise ReleaseError("Catalog v2 payload differs from the selected release")
    digest = (payload.get("content_lock") or {}).get("digest")
    if not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ReleaseError("Invalid Catalog v2 release content digest")

    # Resolve by Package identity even when the caller is inside its source checkout.
    def pack(*args_):
        return command_json([args.opl_bin, "pack", *args_, "--json"], cwd=package_directory,
                            timeout=args.timeout)

    profile = package.get("profile_surface")
    before = None
    if profile:
        installed = pack("list").get("packages")
        if not isinstance(installed, list):
            raise ReleaseError("Framework v2 returned an invalid installed Package list")
        before = next((row for row in installed if row.get("package_id") == package_id), None)
    previous_default = v2_profile_snapshot(before, profile)
    outcome = pack("ensure", package_id, "--release-version", version, "--release-commit", commit,
                   "--release-digest", digest)
    result = pack("inspect", package_id)
    installed = result.get("installed") or {}
    if (outcome.get("package_id") != package_id or outcome.get("status") not in ("already_present", "reconciled", "installed")
            or installed.get("package_id") != package_id or installed.get("version") != version
            or installed.get("content_digest") != digest or installed.get("enabled") is not True
            or installed.get("origin") != "opl" or installed.get("install_mode") != "release"
            or not isinstance(installed.get("install_path"), str)):
        raise ReleaseError("Framework v2 did not confirm the selected installed Package")
    physical = pack("inspect", installed["install_path"])
    lock = physical.get("lock") or {}
    if (lock.get("digest") != digest or (lock.get("lock") or {}).get("git_commit") != commit
            or (physical.get("manifest") or {}).get("identity", {}).get("id") != package_id):
        raise ReleaseError("Installed Package files differ from the selected Catalog release")
    return {
        "action": "activate", "status": "installed_and_read_back", "package_id": package_id,
        "version": version, "owner_source_commit": commit, "catalog_source_commit": catalog_commit,
        "lifecycle_action": "ensure", "package_update": outcome, "installed_evidence": installed,
        "profile": profile_delta(previous_default, v2_profile_snapshot(installed, profile), Path(args.user_profile).expanduser().resolve()) if profile else None,
        "fresh_discovery_required": bool(outcome.get("changed") and installed.get("carrier_synced")),
    }


def activate(args: argparse.Namespace) -> dict[str, Any]:
    framework_root = Path(args.framework_root).resolve()
    catalog_root = catalog_checkout(args, framework_root)
    if catalog_root is None:
        raise ReleaseError("Package activation requires the official Catalog checkout")
    catalog_commit = canonical_catalog_commit(catalog_root)
    package_directory = catalog_root / "packages"
    package = read_json(package_manifest_path(package_directory, args.package_id))
    if not isinstance(package.get("v2_release"), dict):
        raise ReleaseError(f"No Catalog v2 release selected for Package: {args.package_id}")
    return activate_v2_release(args, package, package_directory, catalog_commit)


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description=__doc__)
    commands = root.add_subparsers(dest="action", required=True)
    prepare_parser = commands.add_parser("prepare", help="generate the official Catalog projection")
    prepare_parser.add_argument("--package-id", required=True)
    prepare_parser.add_argument("--owner-root", required=True)
    prepare_parser.add_argument("--framework-root", required=True)

    source_parser = commands.add_parser("prepare-source", help="prepare isolated canonical source projections without publication")
    source_parser.add_argument("--package-id", required=True)
    source_parser.add_argument("--owner-root", required=True)
    source_parser.add_argument("--framework-root", required=True)
    source_parser.add_argument("--output-root", required=True)

    publish_parser = commands.add_parser("publish", help="publish and verify immutable OCI bytes")
    publish_parser.add_argument("--package-id", required=True)
    publish_parser.add_argument("--framework-root", required=True)
    publish_parser.add_argument("--request-id")

    activate_parser = commands.add_parser("activate", help="update the local carrier and read it back")
    activate_parser.add_argument("--package-id", required=True)
    activate_parser.add_argument("--framework-root", required=True)
    activate_parser.add_argument("--opl-bin", default="opl")
    activate_parser.add_argument("--user-profile", default="~/.codex/AGENTS.md")
    activate_parser.add_argument("--timeout", type=int, default=180)
    for subcommand in (prepare_parser, source_parser, publish_parser, activate_parser):
        subcommand.add_argument("--catalog-root", help="OPL Catalog checkout (defaults to OPL_CATALOG_ROOT or sibling opl-catalog)")
    return root


def main(argv: Sequence[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        result = {"prepare": prepare, "prepare-source": prepare_source, "publish": publish, "activate": activate}[args.action](args)
    except ReleaseError as exc:
        print(json.dumps({"status": "failed", "action": args.action, "error": str(exc)}))
        return 1
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
