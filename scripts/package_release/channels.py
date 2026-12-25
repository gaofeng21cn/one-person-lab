"""Read Package channel fingerprints without treating permission denial as absence."""
from __future__ import annotations
import base64
import hashlib
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from .common import ReleaseError, gh, request_id, slug, version_tuple


def _registry_error_codes(detail: str) -> set[str]:
    try:
        return {x['code'] for x in json.loads(detail).get('errors', []) if isinstance(x, dict) and 'code' in x}
    except ValueError:
        return set()


def _verify_absent_with_registry_token(repo: str, owner: str, get_fn) -> bool:
    """Distinguish never-created GHCR packages from private packages on anonymous HTTP 403."""
    read_token = (os.environ.get('GHCR_READ_TOKEN') or os.environ.get('GITHUB_TOKEN') or '').strip()
    if not read_token:
        return False
    basic = base64.b64encode(f'{owner}:{read_token}'.encode('utf-8')).decode('ascii')
    token_url = 'https://ghcr.io/token?' + urllib.parse.urlencode({'service': 'ghcr.io', 'scope': f'repository:{repo}:pull'})
    try:
        _, token_body = get_fn(token_url, {'Authorization': f'Basic {basic}'})
        bearer = json.loads(token_body).get('token')
        if not isinstance(bearer, str) or not bearer:
            return False
        headers = {
            'Authorization': 'Bearer ' + bearer,
            'Accept': 'application/vnd.oci.image.manifest.v1+json',
        }
        get_fn(f'https://ghcr.io/v2/{repo}/manifests/latest-stable', headers)
    except urllib.error.HTTPError as auth_exc:
        detail = auth_exc.read().decode(errors='replace')
        if auth_exc.code == 404 and _registry_error_codes(detail).intersection({'NAME_UNKNOWN', 'MANIFEST_UNKNOWN'}):
            return True
        return False
    except (urllib.error.URLError, ValueError, KeyError):
        return False
    raise ReleaseError('Public registry read failed (HTTP 403); package exists in registry without public access')


def public_channel(package_id, owner):
    repo = f'{owner}/one-person-lab-packages/{package_id}'
    url = 'https://ghcr.io/token?' + urllib.parse.urlencode({'service': 'ghcr.io', 'scope': f'repository:{repo}:pull'})
    def get(address, headers=None):
        with urllib.request.urlopen(urllib.request.Request(address, headers=headers or {}), timeout=30) as response:
            return response.headers, response.read()
    try:
        _, token = get(url)
        headers = {'Authorization': 'Bearer ' + json.loads(token)['token'],
                   'Accept': 'application/vnd.oci.image.manifest.v1+json'}
        metadata, body = get(f'https://ghcr.io/v2/{repo}/manifests/latest-stable', headers)
        if metadata['Docker-Content-Digest'] != 'sha256:' + hashlib.sha256(body).hexdigest():
            raise ReleaseError('Registry manifest digest differs')
        manifest = json.loads(body)
        layers = [x for x in manifest['layers'] if x['mediaType'] == 'application/vnd.onepersonlab.package.payload.v1+json']
        if len(layers) != 1:
            raise ReleaseError('Expected one Package payload layer')
        _, body = get(f"https://ghcr.io/v2/{repo}/blobs/{layers[0]['digest']}", headers)
        if len(body) != layers[0]['size'] or layers[0]['digest'] != 'sha256:' + hashlib.sha256(body).hexdigest():
            raise ReleaseError('Registry payload digest differs')
        payload = json.loads(body)
        if payload['package_id'] != package_id:
            raise ReleaseError('Registry Package identity mismatch')
        version_tuple(payload['package_version'])
        return {'status': 'present', 'digest': metadata['Docker-Content-Digest'],
                'fingerprint': {'package_version': payload['package_version'],
                                'package_content_digest': payload['content_lock']['digest'],
                                'owner_source_commit': payload['source_commit']}}
    except urllib.error.HTTPError as exc:
        # Only the authenticated public registry's explicit name/manifest absence is absence.
        try:
            detail = exc.read().decode(errors='replace')
            codes = _registry_error_codes(detail)
            code = exc.code
        finally:
            exc.close()
        if code == 404 and codes.intersection({'NAME_UNKNOWN', 'MANIFEST_UNKNOWN'}):
            return {'status': 'absent', 'digest': None, 'fingerprint': None}
        if code == 403 and _verify_absent_with_registry_token(repo, owner, get):
            return {'status': 'absent', 'digest': None, 'fingerprint': None}
        raise ReleaseError(f'Public registry read failed (HTTP {code}); absence is unverified') from exc


def publication_entry(package_id, manifest, fingerprint, predecessor, framework_commit):
    owner = slug(manifest['source_repo'])
    repository = gh(f'repos/{owner}')
    private = manifest.get('visibility', 'public') == 'authorized_only'
    if repository['private'] and not private:
        raise ReleaseError('Private source is registered for public archive publication')
    version = fingerprint['package_version']
    # Repository accessibility was established separately, so a tag 404 is no longer a masked repository denial.
    try:
        ref = gh(f'repos/{owner}/git/ref/tags/v{version}')['object']
    except ReleaseError as exc:
        raise ReleaseError('Owner version tag is missing or cannot be verified') from exc
    if ref['type'] != 'tag':
        raise ReleaseError('Owner version tag must be annotated')
    tagged = gh(f"repos/{owner}/git/tags/{ref['sha']}")['object']
    if tagged['type'] != 'commit' or tagged['sha'] != fingerprint['owner_source_commit']:
        raise ReleaseError('Owner version tag selects different source bytes')
    return {'package_id': package_id, 'owner_repository': owner, 'visibility': 'authorized_only' if private else 'public',
            'owner_tag': f'v{version}', 'owner_tag_status': 'ready',
            'expected_package_version': version,
            'expected_owner_source_commit': fingerprint['owner_source_commit'],
            'expected_framework_source_commit': framework_commit,
            'expected_latest_stable_predecessor': predecessor,
            'publication_request_id': request_id(package_id, version, fingerprint['owner_source_commit'])}
