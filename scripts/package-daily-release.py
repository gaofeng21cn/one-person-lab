#!/usr/bin/env python3
"""Prepare changed owner Packages and refresh their existing Catalog projections."""
from __future__ import annotations
import argparse
import base64
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from package_release.common import ReleaseError, gh, git, read, run, slug, write
from package_release.github_app_token import configure_token_refresh_from_env
from package_release.owner import normalize_owner_settings, prepare_owner, merge_release_changes
from package_release.projection import CATALOG_REPOSITORY, PackageProjection, catalog_root_from
from package_release.v2_projection import prepare_v2_projection


def changed_owner_files(repo, previous, current):
    if not all(isinstance(commit, str) and re.fullmatch(r'[a-f0-9]{40}', commit)
               for commit in (previous, current)):
        raise ReleaseError('Owner comparison requires exact source commits')
    try:
        difference = gh(f'repos/{repo}/compare/{previous}...{current}')
    except ReleaseError as exc:
        message = str(exc)
        if f'No common ancestor between {previous} and {current}.' not in message or '(HTTP 404)' not in message:
            raise
        # A retained payload may predate the owner's current Git lineage. Verify
        # both immutable sources before bypassing only the compare optimization.
        for commit in (previous, current):
            observed = gh(f'repos/{repo}/commits/{commit}')
            if not isinstance(observed, dict) or observed.get('sha') != commit:
                raise ReleaseError('Owner comparison source does not match the exact commit')
        return None
    return [row['filename'] for row in difference.get('files', [])]


def refresh_framework_base(checkout, current_commit):
    git(checkout, 'fetch', 'origin', 'main', '--quiet')
    remote_main = git(checkout, 'rev-parse', 'origin/main')
    if remote_main != current_commit and run(
        ['git', 'merge-base', '--is-ancestor', remote_main, current_commit],
        cwd=checkout,
        check=False,
    ).returncode != 0:
        git(checkout, 'reset', '--hard', remote_main)
        return remote_main
    return current_commit


def verify_publisher_checkout(framework, framework_commit, catalog):
    if git(framework, 'status', '--porcelain'):
        raise ReleaseError('Framework checkout must be clean')
    if not catalog:
        raise ReleaseError('v2 Package publication requires the official Catalog')
    git(framework, 'fetch', 'origin', 'main', '--quiet')
    if git(framework, 'rev-parse', 'origin/main') != framework_commit:
        raise ReleaseError('Framework must select fresh canonical main')


def prepare(args):
    framework = args.framework_root.resolve()
    catalog = catalog_root_from(args)
    if not catalog:
        raise ReleaseError('v2 Package publication requires an official Catalog checkout')
    paths = PackageProjection(framework, catalog)
    controller = Path(__file__).resolve().parents[1]
    projection_repo = os.environ.get('OPL_CATALOG_REPOSITORY') or CATALOG_REPOSITORY
    framework_commit = git(framework, 'rev-parse', 'HEAD')
    projection_commit = git(catalog, 'rev-parse', 'HEAD')
    os.environ['OPL_FRAMEWORK_ROOT'] = str(framework)
    if args.apply:
        verify_publisher_checkout(framework, framework_commit, catalog)
        if git(catalog, 'status', '--porcelain'):
            raise ReleaseError('Catalog checkout must be clean')
        origin = git(catalog, 'remote', 'get-url', 'origin').removesuffix('.git')
        if origin.lower() not in (f'https://github.com/{projection_repo}', f'git@github.com:{projection_repo}'):
            raise ReleaseError('Catalog origin must select the official Catalog')
        git(catalog, 'fetch', 'origin', 'main', '--quiet')
        if git(catalog, 'rev-parse', 'origin/main') != projection_commit:
            raise ReleaseError('Catalog must select fresh canonical main')
    specs = paths.release_package_specs(args.package_id)
    if args.apply:
        configure_token_refresh_from_env()
        git(paths.root, 'config', 'user.name', 'OPL Package Publisher')
        git(paths.root, 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
    results = []
    with tempfile.TemporaryDirectory(prefix='opl-daily-owner-') as temporary:
        for spec in specs:
            pid = spec['package_id']
            if args.apply:
                projection_commit = refresh_framework_base(paths.root, projection_commit)
            projection_path = paths.manifest(pid)
            projection = read(projection_path)
            allowlist_path = paths.allowlist(pid)
            allowlist = read(allowlist_path) if allowlist_path.is_file() else {}
            repo = slug(projection['source_repo'])
            result = {'package_id': pid, 'owner_repository': repo}
            snapshot_paths = paths.changed_files(pid)
            before = {p: p.read_bytes() for p in snapshot_paths}
            print(f'Checking {pid}', file=sys.stderr, flush=True)
            expected_projection_blobs = None
            try:
                repository = gh(f'repos/{repo}')
                if repository['private'] and projection.get('visibility', 'public') != 'authorized_only':
                    raise ReleaseError('Private source cannot enter a public source archive channel')
                main = gh(f'repos/{repo}/commits/main')['sha']
                v2_release = projection.get('v2_release')
                if not isinstance(v2_release, dict):
                    raise ReleaseError('Package manifest must declare v2_release metadata')
                payload_path = paths.v2_payload(projection)
                payload = read(payload_path)
                if main == payload['source_commit']:
                    result.update(status='unchanged', owner_source_commit=main)
                else:
                    files = changed_owner_files(repo, payload['source_commit'], main)
                    if files and len(files) < 300 and all(
                        name in ('release-automation.json', '.opl-release.json') or name.startswith('.github/')
                        for name in files
                    ):
                        remote_settings = None
                        for cfg_name in ('.opl-release.json', 'release-automation.json'):
                            try:
                                candidate_cfg = gh(f'repos/{repo}/contents/{cfg_name}?ref={main}')
                                if isinstance(candidate_cfg, dict) and candidate_cfg.get('content'):
                                    remote_settings = candidate_cfg
                                    break
                            except ReleaseError:
                                continue
                        if isinstance(remote_settings, dict) and remote_settings.get('content'):
                            settings = normalize_owner_settings(json.loads(base64.b64decode(remote_settings['content'])))
                            product_paths = list(settings.get('release_paths', []))
                            product_paths += [f'.github/workflows/{name}' for name in settings.get('release_workflows', [])]
                            if not any(name == p or name.startswith(p.rstrip('/') + '/') for name in files for p in product_paths):
                                result.update(status='unchanged_payload', owner_source_commit=main)
                                results.append(result)
                                continue
                    root = Path(temporary) / pid
                    run(['git', 'clone', '--filter=blob:none', '--branch', 'main', '--single-branch',
                         '--quiet', projection['source_repo'], root])
                    git(root, 'fetch', 'origin', '--tags', '--quiet')
                    if files is None:
                        # Single-branch clones omit unrelated retained history;
                        # fetch the exact predecessor for the owner's byte check.
                        git(root, 'fetch', 'origin', payload['source_commit'], '--quiet')
                    result.update(prepare_owner(root, projection, allowlist, framework, repo,
                                                apply=args.apply, payload_path=payload_path,
                                                v2_controller=controller))
                    candidate = result.pop('candidate', None)
                    if result['status'] == 'prepared':
                        if result.get('package_format') != 'v2':
                            raise ReleaseError('Daily package preparation only supports opl.package.v2 packages')
                        if args.apply:
                            allowlist_path = paths.allowlist(pid)
                            previously_paths = (projection_path, payload_path, *((allowlist_path,) if allowlist_path.is_file() else ()))
                            previously_read = {p: p.read_bytes() for p in previously_paths}
                            projection_commit = refresh_framework_base(paths.root, projection_commit)
                            snapshot_paths = paths.changed_files(pid)
                            before = {p: p.read_bytes() for p in snapshot_paths}
                            if any(before.get(p) != body for p, body in previously_read.items()):
                                raise ReleaseError('Catalog changed the selected Package during owner preparation')
                        result['projection'] = prepare_v2_projection(
                            controller, paths, root, pid, result['version'], result['owner_source_commit'],
                            candidate=candidate,
                        )
                        if args.apply:
                            # Isolate each Package projection PR so one failure leaves healthy packages eligible.
                            stage_paths = sorted(before.keys() | set(paths.changed_files(pid)))
                            stage_names = [str(path.relative_to(paths.root)) for path in stage_paths]
                            git(paths.root, 'add', '--', *stage_names)
                            if run(['git', 'diff', '--cached', '--quiet'], cwd=paths.root, check=False).returncode != 0:
                                git(paths.root, 'commit', '-m', f'chore: refresh daily Package {pid} {result["version"]} projection')
                                expected_projection_blobs = {
                                    path: path.read_bytes() if path.is_file() else None
                                    for path in stage_paths
                                }
                                projection_commit = merge_release_changes(
                                    paths.root,
                                    projection_repo,
                                    projection_commit,
                                    f'catalog-projection-{pid}',
                                    result['version'],
                                )
            except Exception as exc:
                recovered = False
                if args.apply:
                    run(['git', 'reset', '--hard', projection_commit], cwd=paths.root, check=False)
                    for path in paths.changed_files(pid):
                        if path not in before and not git(paths.root, 'ls-files', '--', str(path.relative_to(paths.root))):
                            path.unlink(missing_ok=True)
                    try:
                        projection_commit = refresh_framework_base(paths.root, projection_commit)
                        comparable = [
                            (path, body)
                            for path, body in (expected_projection_blobs or {}).items()
                            if path != paths.root / 'catalog-index.json'
                        ]
                        if expected_projection_blobs and all(
                            (path.read_bytes() if path.is_file() else None) == body for path, body in comparable
                        ):
                            result['merge_recovered'] = True
                            recovered = True
                    except Exception:
                        pass
                else:
                    for path in paths.changed_files(pid):
                        if path not in before:
                            path.unlink(missing_ok=True)
                    for path, body in before.items():
                        path.write_bytes(body)
                if not recovered:
                    result.update(status='blocked', reason=str(exc)[-3000:])
            results.append(result)
            print(f"{pid}: {result['status']}", file=sys.stderr, flush=True)
    report = {'surface_kind': 'opl_daily_package_preparation.v1',
              'framework_source_commit': framework_commit,
              'catalog_source_commit': projection_commit,
              'applied': args.apply,
              'packages': results}
    write(args.output, report)
    if os.getenv('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write(f'framework_source_commit={framework_commit}\n')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--framework-root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--catalog-root', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--package-id', action='append')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    print(json.dumps(prepare(args), indent=2))

if __name__ == '__main__':
    main()
