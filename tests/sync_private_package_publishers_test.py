from __future__ import annotations

import base64
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from package_release.common import ReleaseError, write

spec = importlib.util.spec_from_file_location(
    'sync_private_package_publishers', ROOT / 'scripts/sync-private-package-publishers.py'
)
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class PrivatePackagePublisherTests(unittest.TestCase):
    def test_v2_private_publishers_require_v2_and_pin_controller(self):
        with tempfile.TemporaryDirectory() as temporary:
            catalog = Path(temporary)
            repo = 'https://github.com/example/owner.git'
            write(catalog / 'daily-release-packages.json', ['missing-v2', 'modern'])
            for package_id in ('missing-v2', 'modern', 'manual-only'):
                manifest = {'package_id': package_id, 'source_repo': repo, 'visibility': 'authorized_only'}
                if package_id == 'modern':
                    manifest['v2_release'] = {'version': '1.0.0'}
                write(catalog / 'packages' / 'agents' / f'{package_id}.json', manifest)

            head_commit = 'b' * 40
            controller_commit = 'c' * 40
            with patch.object(publisher, 'git', return_value=head_commit), \
                    patch.object(publisher, 'gh', side_effect=ReleaseError('HTTP 404')), \
                    patch.object(publisher, 'sync_publisher', return_value='unchanged') as sync_publisher:
                results = publisher.sync(catalog, catalog=catalog, controller_source_commit=controller_commit)
                self.assertEqual(
                    [(row['package_id'], row['status']) for row in results],
                    [('missing-v2', 'blocked'), ('modern', 'unchanged')],
                )
                sync_publisher.assert_called_once_with(
                    {'package_id': 'modern', 'source_repo': repo, 'visibility': 'authorized_only', 'v2_release': {'version': '1.0.0'}},
                    controller_commit,
                    catalog=True,
                )
                sync_publisher.reset_mock()
                results = publisher.sync(catalog, catalog=catalog)
                self.assertEqual(
                    [(row['package_id'], row['status']) for row in results],
                    [('missing-v2', 'blocked'), ('modern', 'unchanged')],
                )
                self.assertEqual(sync_publisher.call_args.args[1], head_commit)

    def test_first_v2_pin_uses_valid_main_descriptor_at_root_or_declared_subdirectory(self):
        controller = 'c' * 40
        for source_root, version, expected_status in (
                ('.', '1.2.4', 'synchronized'),
                ('plugins/fixture', '1.2.4', 'synchronized'),
                ('plugins/fixture', '1.2.4-beta.1', 'blocked')):
            with self.subTest(source_root=source_root, version=version), tempfile.TemporaryDirectory() as temporary:
                catalog = Path(temporary)
                manifest = {'package_id': 'sample', 'visibility': 'authorized_only',
                            'source_repo': 'https://github.com/example/owner.git'}
                if source_root == '.':
                    manifest['source_root'] = source_root
                else:
                    write(catalog / 'allowlists/sample.json', {'source_root': source_root})
                write(catalog / 'packages/agents/sample.json', manifest)
                label = {'en-US': 'Sample', 'zh-CN': '样例'}
                descriptor = {
                    'schema_version': 'opl.package.v2',
                    'identity': {'id': 'sample', 'version': version, 'intent': 'extension', 'publisher': 'sample',
                                 'name': label, 'summary': label},
                }
                response = {'type': 'file', 'encoding': 'base64',
                            'content': base64.b64encode(json.dumps(descriptor).encode()).decode()}
                with patch.object(publisher, 'gh', return_value=response) as api, \
                        patch.object(publisher, 'sync_publisher', return_value='synchronized') as sync:
                    result = publisher.sync(catalog, ['sample'], catalog=catalog, controller_source_commit=controller)
                api.assert_called_once_with(f'repos/example/owner/contents/{Path(source_root) / "opl-package.json"}?ref=main')
                if expected_status == 'synchronized':
                    sync.assert_called_once_with(manifest, controller, catalog=True)
                else:
                    sync.assert_not_called()
                self.assertEqual([(row['package_id'], row['status']) for row in result], [('sample', expected_status)])

    def test_failed_pin_keeps_healthy_packages_eligible_for_detection(self):
        with tempfile.TemporaryDirectory() as temporary:
            work = Path(temporary)
            tooling = work / 'tooling'
            tooling.mkdir()
            subprocess.run(['git', 'init', '-q', str(tooling)], check=True)
            subprocess.run(
                ['git', '-C', str(tooling), '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                 'commit', '-qm', 'Select publisher tooling', '--allow-empty'],
                check=True,
            )
            commit = subprocess.check_output(['git', '-C', str(tooling), 'rev-parse', 'HEAD'], text=True).strip()
            catalog = work / 'catalog'
            write(catalog / 'daily-release-packages.json', ['alpha', 'beta', 'public'])
            for package_id, visibility in [('alpha', 'authorized_only'), ('beta', 'authorized_only'), ('public', 'public')]:
                write(catalog / 'packages' / 'agents' / f'{package_id}.json', {
                    'package_id': package_id,
                    'source_repo': f'https://github.com/example/{package_id}.git',
                    'visibility': visibility,
                    'v2_release': {'version': '1.0.0'},
                })

            writes = []
            expected_beta = publisher.wrapper('beta', commit, catalog=True)
            beta_content = base64.b64encode(expected_beta.encode()).decode()

            def gh(endpoint, *, method='GET', payload=None):
                if endpoint.startswith('repos/example/alpha/'):
                    raise ReleaseError('HTTP 403')
                self.assertTrue(endpoint.startswith('repos/example/beta/'))
                if method == 'PUT':
                    writes.append(payload)
                    raise TimeoutError('Lost PUT response after writing')
                return {'content': beta_content if writes else '', 'sha': 'previous-sha'}

            with patch.object(publisher, 'gh', side_effect=gh):
                results = publisher.sync(tooling, catalog=catalog)
            self.assertEqual([(row['package_id'], row['status']) for row in results], [
                ('alpha', 'blocked'), ('beta', 'synchronized'),
            ])
            self.assertEqual(len(writes), 1)
            self.assertEqual(writes[0]['sha'], 'previous-sha')
            self.assertEqual(writes[0]['content'], beta_content)

            preparation = work / 'prepared.json'
            write(preparation, {'catalog_source_commit': 'a' * 40, 'packages': [
                {'package_id': 'alpha', 'status': 'prepared'},
                {'package_id': 'beta', 'status': 'prepared'},
                {'package_id': 'public', 'status': 'prepared'},
            ]})
            publisher.record_blocked_pins(preparation, results)
            report = json.loads(preparation.read_text())
            self.assertEqual(report['catalog_source_commit'], 'a' * 40)
            self.assertEqual({row['package_id']: row['status'] for row in report['packages']}, {
                'alpha': 'blocked', 'beta': 'prepared', 'public': 'prepared',
            })
            self.assertIn('Private publisher pin synchronization failed', report['packages'][0]['reason'])

    def test_v2_projection_and_source_roots_work_without_allowlists_dir(self):
        from package_release.projection import PackageProjection, package_source_roots
        from package_release import v2_projection

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            framework = root / 'framework'
            catalog = root / 'catalog'
            owner = root / 'owner'
            framework.mkdir()
            owner.mkdir()
            manifest = {
                'package_id': 'photo-steward',
                'version': '0.4.15',
                'source_repo': 'https://github.com/example/photo-steward.git',
                'source_root': 'plugins/photo-steward',
                'visibility': 'public',
            }
            write(catalog / 'packages/applications/photo-steward.json', manifest)
            write(catalog / 'packages/payloads/placeholder.json', {})
            write(catalog / 'public-listings.json', {})
            write(catalog / 'catalog-index.json', {})
            self.assertFalse((catalog / 'allowlists').exists())

            paths = PackageProjection(framework, catalog)
            self.assertEqual(package_source_roots(manifest), ('plugins/photo-steward',))
            self.assertEqual(package_source_roots(manifest, None), ('plugins/photo-steward',))
            self.assertNotIn(paths.allowlist('photo-steward'), paths.changed_files('photo-steward'))

            candidate = {
                'package_format': 'v2',
                'package_id': 'photo-steward',
                'package_version': '0.4.16',
                'source_commit': 'd' * 40,
                'source_root': 'plugins/photo-steward',
                'archive_sha256': 'sha256:' + 'a' * 64,
                'content_digest': 'sha256:' + 'b' * 64,
                'file_count': 1,
                'lock': {
                    'package_id': 'photo-steward',
                    'version': '0.4.16',
                    'git_commit': 'd' * 40,
                    'digest': 'sha256:' + 'b' * 64,
                    'file_count': 1,
                    'canonicalization': 'opl-content-lock.v2',
                    'algorithm': 'sha256',
                },
                'manifest': {
                    'schema_version': 'opl.package.v2',
                    'identity': {'id': 'photo-steward', 'version': '0.4.16'},
                },
            }
            class _Proc:
                stdout = '{}'
            with patch.object(v2_projection, 'run', return_value=_Proc()):
                result = v2_projection.prepare_v2_projection(
                    framework, paths, owner, 'photo-steward', '0.4.16', 'd' * 40, candidate=candidate,
                )
            self.assertEqual(result['status'], 'projection_ready')
