#!/usr/bin/env python3
"""SSH forced command for frontend BRANCH PREVIEWS. PREPARED, NOT INSTALLED.

This is the only thing the branch-preview deploy key can run
(authorized_keys: command="/usr/local/bin/foliwake-branch-preview",restrict).
It can update or delete a branch preview of ONE site and nothing else: it never
runs `code release`, `code rollback`, `publish`, `preview` or any other engine
command, and it refuses the default branch (main is deployed by the separate
production command with its own key). See
website/guide/branch-previews.md.

Request: one JSON object on stdin (never arguments, never credentials):
  {"action": "update", "branch": "<git branch>", "revision": "<40 hex>", "sequence": <run id>, "site": "<site id>"}
  {"action": "update", "branch": "<git branch>", "buildRef": "<prefix><git branch>", "revision": "<40 hex>", ...}
  {"action": "delete", "branch": "<git branch>", "sequence": <run id>, "site": "<site id>"}

update: fetch the branch into the site's frontend checkout; the revision must
        be the fetched tip (otherwise a newer push exists: "superseded", nothing
        changed); then `foliwake branch update <branch> --rev <sha> --sequence <n>`
        (the sequence is the request's `expect`; the answer is a core operation)
        (immutable code release from exactly that commit, selected for the
        branch; live and preview content untouched). The engine refuses an
        older sequence (BRANCH_SUPERSEDED), so a delayed run never overwrites
        a newer revision even when it passed the tip check first.
        With `buildRef` (a site whose server code is built, like a Next.js app: CI
        commits the build of the branch to `<prefix><branch>`), that ref is
        fetched and checked instead and its commit is prepared; the preview
        keeps the source branch's name. The server allows it only with
        FOLIWAKE_DEPLOY_BUILD_PREFIX set, and only as exactly prefix + branch.
delete: `foliwake branch delete <branch> --sequence <n>` (generation-safe
        retire; refused when a newer push revived the branch).

Output: one JSON object on stdout: state, branch, revision, codeRelease, url,
sequence, code, message. Exit 0 for done / noop / superseded, 1 otherwise.

Server configuration (environment of the forced command, set by the server
owner; no secrets): FOLIWAKE_DEPLOY_SITE (required), FOLIWAKE_DEPLOY_FRONTEND
(checkout, default /opt/foliwake/site/frontend), FOLIWAKE_DEPLOY_CLI (JSON
array: the engine CLI prefix, default the hosted `docker compose run` of the
`cli` service), FOLIWAKE_DEPLOY_DEFAULT_BRANCH (default main),
FOLIWAKE_DEPLOY_BUILD_PREFIX (unset: no `buildRef`; e.g. `builds/`).
"""
import fcntl, json, os, re, subprocess, sys

SITE = os.environ.get('FOLIWAKE_DEPLOY_SITE', '')
FRONTEND = os.environ.get('FOLIWAKE_DEPLOY_FRONTEND', '/opt/foliwake/site/frontend')
DEPLOY = os.environ.get('FOLIWAKE_DEPLOY_DIR', '/opt/foliwake/deploy')
DEFAULT_BRANCH = os.environ.get('FOLIWAKE_DEPLOY_DEFAULT_BRANCH', 'main')
BUILD_PREFIX = os.environ.get('FOLIWAKE_DEPLOY_BUILD_PREFIX', '')
CLI = json.loads(os.environ['FOLIWAKE_DEPLOY_CLI']) if os.environ.get('FOLIWAKE_DEPLOY_CLI') else [
    'docker', 'compose', '--project-directory', DEPLOY, '-f', os.path.join(DEPLOY, 'compose.yaml'), 'run', '--rm', '-T', 'cli']
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,99}')
SHA = re.compile(r'[0-9a-f]{40}')
SITE_ID = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?')
# The only engine commands this key may run.
ALLOWED = {('branch', 'update'), ('branch', 'delete')}
KEEP = ('state', 'branch', 'label', 'host', 'hostNote', 'codeRelease', 'sourceRevision', 'releasedHost', 'siteBranchUrl', 'generation', 'code', 'message')


class Refused(Exception):
    pass


def branch_problem(name):
    """Mirror of branchNameProblem() in src/branches/names.ts."""
    if not isinstance(name, str) or not NAME.fullmatch(name):
        return 'use 1-100 characters from A-Z a-z 0-9 . _ / -, starting with a letter or digit'
    if '..' in name or '//' in name or name.endswith('/') or name.endswith('.'):
        return 'no "..", "//", trailing "/" or trailing "."'
    if any(part.startswith('.') or part.endswith('.lock') for part in name.split('/')):
        return 'no component starting with "." or ending with ".lock"'
    return None


def git(*args):
    return subprocess.run(['git', '-C', FRONTEND, *args], check=True, capture_output=True, text=True).stdout.strip()


def branch_result(answer):
    """The branch outcome in the engine's answer: `branch update|delete --json` prints the core
    operation (its `result`, and its `error` when it failed), or `{"error": …}` when core refused
    the request before it started."""
    result = dict(answer.get('result')) if isinstance(answer.get('result'), dict) else {}
    error = answer.get('error') if isinstance(answer.get('error'), dict) else {}
    if not result:
        result = {'state': 'failed'}
    for key in ('code', 'message'):
        if not result.get(key) and error.get(key):
            result[key] = error[key]
    return result


def foliwake(*args):
    if tuple(args[:2]) not in ALLOWED:
        raise Refused('this key may only update or delete branch previews')
    done = subprocess.run([*CLI, *args, '--site', SITE, '--json'], capture_output=True, text=True)
    try:
        result = branch_result(json.loads(done.stdout))
    except (ValueError, AttributeError):
        result = {'state': 'failed', 'message': 'no JSON result from the engine (see the server logs)'}
    return done.returncode, {k: result.get(k) for k in KEEP if result.get(k) is not None}


def validate(data):
    if not SITE_ID.fullmatch(SITE):
        raise Refused('the server has no FOLIWAKE_DEPLOY_SITE configured')
    if not isinstance(data, dict):
        raise Refused('the request must be a JSON object')
    if data.get('site') != SITE:
        raise Refused(f'this key deploys site {SITE!r}; the request names {data.get("site")!r}')
    action, branch, sequence = data.get('action'), data.get('branch'), data.get('sequence')
    if action not in ('update', 'delete'):
        raise Refused('invalid action: this key may only update or delete branch previews')
    problem = branch_problem(branch)
    if problem:
        raise Refused(f'invalid branch name: {problem}')
    if branch == DEFAULT_BRANCH:
        raise Refused(f'{DEFAULT_BRANCH} is deployed by the production command, not as a branch preview')
    if not isinstance(sequence, int) or isinstance(sequence, bool) or not 0 < sequence < 2 ** 53:
        raise Refused('invalid sequence: a positive integer (the workflow run id) is required')
    if action == 'update' and not (isinstance(data.get('revision'), str) and SHA.fullmatch(data['revision'])):
        raise Refused('invalid revision: a full 40-hex commit SHA is required')
    build_ref = data.get('buildRef')
    if build_ref is not None:
        # The prefix is one Git ref component plus "/"; with a valid branch behind it the whole ref is
        # valid, so the branch's own 100-character limit is not applied to the prefixed ref.
        prefix_ok = re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*/', BUILD_PREFIX) and len(BUILD_PREFIX) <= 32 and not BUILD_PREFIX.endswith('.lock/')
        if action != 'update' or not prefix_ok:
            raise Refused('buildRef is not enabled for this site (FOLIWAKE_DEPLOY_BUILD_PREFIX)')
        if build_ref != BUILD_PREFIX + branch:
            raise Refused(f'buildRef must be exactly {BUILD_PREFIX}<branch>')
    return action, branch, sequence


def update(branch, revision, sequence, build_ref=None):
    ref = build_ref or branch
    # A leftover build ref never revives a preview: the source branch must still exist too.
    if build_ref and not git('ls-remote', '--heads', 'origin', f'refs/heads/{branch}'):
        return 0, {'state': 'superseded', 'branch': branch, 'message': f'{branch} no longer exists on the remote (deleted); its build {build_ref} is not previewed. Nothing was changed.'}
    if not git('ls-remote', '--heads', 'origin', f'refs/heads/{ref}'):
        return 0, {'state': 'superseded', 'branch': branch, 'message': f'{ref} no longer exists on the remote (deleted); nothing was changed.'}
    git('fetch', '--no-tags', '--quiet', 'origin', f'+refs/heads/{ref}:refs/remotes/origin/{ref}')
    tip = git('rev-parse', f'refs/remotes/origin/{ref}^{{commit}}')
    if tip != revision:
        return 0, {'state': 'superseded', 'branch': branch, 'message': f'{ref} has moved on to {tip}; the run for that push updates the preview. Nothing was changed.'}
    for attempt in range(3):
        code, result = foliwake('branch', 'update', branch, '--rev', revision, '--sequence', str(sequence))
        if result.get('code') != 'BRANCH_CONFLICT':
            break
    if result.get('code') == 'BRANCH_SUPERSEDED':
        return 0, {**result, 'state': 'superseded'}
    return code, result


def delete(branch, sequence):
    code, result = foliwake('branch', 'delete', branch, '--sequence', str(sequence))
    if result.get('code') == 'BRANCH_NOT_FOUND':
        code, result = 0, {**result, 'state': 'noop', 'message': 'the branch was never previewed'}
    elif result.get('code') == 'BRANCH_SUPERSEDED':
        code, result = 0, {**result, 'state': 'superseded'}
    if code == 0 and result.get('state') != 'superseded':
        subprocess.run(['git', '-C', FRONTEND, 'update-ref', '-d', f'refs/remotes/origin/{branch}'], capture_output=True)
    return code, result


def main():
    try:
        data = json.loads(sys.stdin.read(65536) or 'null')
        action, branch, sequence = validate(data)
        # One deployment at a time per checkout (the engine's state lock serializes engine writes too).
        with open(os.path.join(FRONTEND, '.git', 'foliwake-deploy.lock'), 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if action == 'update':
                code, result = update(branch, data['revision'], sequence, data.get('buildRef'))
            else:
                code, result = delete(branch, sequence)
        result.update({'site': SITE, 'action': action, 'branch': branch, 'sequence': sequence})
        if action == 'update':
            result['revision'] = data['revision']
            result['url'] = result.get('siteBranchUrl')
    except (Refused, ValueError) as error:
        code, result = 1, {'state': 'refused', 'message': str(error)}
    except subprocess.CalledProcessError as error:
        code, result = 1, {'state': 'failed', 'message': f'git {error.cmd[3] if len(error.cmd) > 3 else ""} failed (see the server logs)'}
    print(json.dumps(result, indent=2, sort_keys=True))
    sys.exit(0 if code == 0 else 1)


if __name__ == '__main__':
    main()
