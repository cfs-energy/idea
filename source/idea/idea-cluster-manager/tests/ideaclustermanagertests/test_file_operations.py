"""Real-filesystem tests for background file operations and Trash."""

import copy
from email.utils import formatdate
import errno
import json
import logging
import os
import re
import stat
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from zipfile import ZipFile

import boto3
import pytest
from botocore.exceptions import ClientError

from ideadatamodel import Group, User, errorcodes, exceptions
from ideasdk.filesystem.filesystem_helper import GENERATED_ARCHIVE_NAME
from ideasdk.filesystem.user_identity import IdentityWorkerCrashed
from ideaclustermanager.app.api.file_browser_api import ClusterFileBrowserAPI
from ideaclustermanager.app.filesystem import file_operations
from ideaclustermanager.app.filesystem.file_operations import (
    FileOperationsService,
    FileOperationsStore,
    MAX_FAILURES,
    MAX_WAITING_PER_USER,
    TRASH_DIR_NAME,
    TRASH_RETENTION_SECONDS,
)


NOW = 1_800_000_000
DAY = 86400
MAX_DDB_ITEM_BYTES = 400 * 1024


def _ddb_value_bytes(value) -> int:
    if value is None or isinstance(value, bool):
        return 1
    if isinstance(value, (int, float)):
        return max(1, (len(str(value)) + 1) // 2 + 1)
    if isinstance(value, str):
        return len(value.encode('utf-8'))
    if isinstance(value, bytes):
        return len(value)
    if isinstance(value, list):
        return 3 + sum(_ddb_value_bytes(item) + 1 for item in value)
    if isinstance(value, dict):
        return 3 + sum(
            len(str(k).encode('utf-8')) + _ddb_value_bytes(v) + 1
            for k, v in value.items()
        )
    return len(str(value).encode('utf-8'))


def _ddb_item_bytes(item: dict) -> int:
    return sum(len(k.encode('utf-8')) + _ddb_value_bytes(v) for k, v in item.items())


class FakeDynamoTable:
    """Thread-safe in-memory DynamoDB table enforcing 400 KB limits, conditions, and transactions."""

    def __init__(self, server_clock=None):
        self.rows = {}
        self.lock = threading.Lock()
        self.name = 'test.cluster-manager.file-operations'
        self.server_clock = server_clock
        self.max_item_bytes_seen = 0
        self.transact_calls = 0

    def _resp_meta(self):
        if self.server_clock is None:
            return {}
        return {
            'HTTPHeaders': {
                'date': formatdate(float(self.server_clock()), usegmt=True),
            }
        }

    def _check_item(self, item, op_name):
        json.dumps(item, ensure_ascii=False).encode('utf-8')
        size = _ddb_item_bytes(item)
        if size > self.max_item_bytes_seen:
            self.max_item_bytes_seen = size
        if size > MAX_DDB_ITEM_BYTES:
            raise ClientError(
                {
                    'Error': {
                        'Code': 'ValidationException',
                        'Message': f'Item size ({size}) exceeded 400 KB',
                    }
                },
                op_name,
            )

    @property
    def meta(self):
        return SimpleNamespace(client=self)

    @staticmethod
    def _decode_low_level(raw_map):
        # The real client behind a table resource takes plain values, as this one does
        return dict(raw_map)

    @staticmethod
    def _eval_condition(item, expr, names, values):
        if not expr:
            return True

        def resolve(token):
            token = token.strip()
            if token in names:
                return None if item is None else item.get(names[token])
            if token in values:
                return values[token]
            return None if item is None else item.get(token)

        def eval_expr(text):
            text = text.strip()
            while text.startswith('(') and text.endswith(')'):
                depth = 0
                balanced = True
                for idx, ch in enumerate(text):
                    if ch == '(':
                        depth += 1
                    elif ch == ')':
                        depth -= 1
                    if depth == 0 and idx < len(text) - 1:
                        balanced = False
                        break
                if balanced:
                    text = text[1:-1].strip()
                else:
                    break

            parts = FakeDynamoTable._split_top_level(text, ' OR ')
            if len(parts) > 1:
                return any(eval_expr(part) for part in parts)

            parts = FakeDynamoTable._split_top_level(text, ' AND ')
            if len(parts) > 1:
                return all(eval_expr(part) for part in parts)

            if text.startswith('attribute_not_exists(') and text.endswith(')'):
                attr = text[len('attribute_not_exists(') : -1].strip()
                attr_name = names.get(attr, attr)
                return item is None or attr_name not in item

            for op in ('<=', '>=', '<>', '=', '<', '>'):
                if f' {op} ' in text:
                    left, right = text.split(f' {op} ', 1)
                    lv, rv = resolve(left), resolve(right)
                    if lv is None or rv is None:
                        return False
                    if op == '=':
                        return lv == rv
                    if op == '<>':
                        return lv != rv
                    if op == '<':
                        return lv < rv
                    if op == '<=':
                        return lv <= rv
                    if op == '>':
                        return lv > rv
                    if op == '>=':
                        return lv >= rv
            raise AssertionError(f'Unsupported condition expression: {text}')

        return eval_expr(expr)

    @staticmethod
    def _split_top_level(text, sep):
        parts = []
        depth = 0
        start = 0
        i = 0
        while i <= len(text) - len(sep):
            ch = text[i]
            if ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
            elif depth == 0 and text[i : i + len(sep)] == sep:
                parts.append(text[start:i])
                start = i + len(sep)
                i = start
                continue
            i += 1
        parts.append(text[start:])
        return parts

    def put_item(self, Item, **kwargs):
        with self.lock:
            self._check_item(Item, 'PutItem')
            key = (Item['subject'], Item['record'])
            existing = self.rows.get(key)
            if not self._eval_condition(
                existing,
                kwargs.get('ConditionExpression'),
                kwargs.get('ExpressionAttributeNames') or {},
                kwargs.get('ExpressionAttributeValues') or {},
            ):
                raise ClientError(
                    {'Error': {'Code': 'ConditionalCheckFailedException'}}, 'PutItem'
                )
            self.rows[key] = copy.deepcopy(Item)
            return {'ResponseMetadata': self._resp_meta()}

    def get_item(self, Key, ConsistentRead=False):
        with self.lock:
            item = self.rows.get((Key['subject'], Key['record']))
            resp = {'ResponseMetadata': self._resp_meta()}
            if item is not None:
                resp['Item'] = copy.deepcopy(item)
            return resp

    def delete_item(self, Key):
        with self.lock:
            self.rows.pop((Key['subject'], Key['record']), None)
            return {'ResponseMetadata': self._resp_meta()}

    def update_item(
        self,
        Key,
        UpdateExpression,
        ConditionExpression=None,
        ExpressionAttributeNames=None,
        ExpressionAttributeValues=None,
        ReturnValues='NONE',
    ):
        names = ExpressionAttributeNames or {}
        values = ExpressionAttributeValues or {}
        with self.lock:
            key = (Key['subject'], Key['record'])
            item = copy.deepcopy(self.rows.get(key))
            if not self._eval_condition(item, ConditionExpression, names, values):
                raise ClientError(
                    {'Error': {'Code': 'ConditionalCheckFailedException'}},
                    'UpdateItem',
                )
            if item is None:
                item = {'subject': Key['subject'], 'record': Key['record']}
            assert UpdateExpression.startswith('SET ')
            assignments = UpdateExpression[4:]
            chunks = []
            depth = 0
            start = 0
            for idx, ch in enumerate(assignments):
                if ch == '(':
                    depth += 1
                elif ch == ')':
                    depth -= 1
                elif ch == ',' and depth == 0:
                    chunks.append(assignments[start:idx].strip())
                    start = idx + 1
            chunks.append(assignments[start:].strip())

            for assignment in chunks:
                lhs, rhs = [p.strip() for p in assignment.split('=', 1)]
                attr = names.get(lhs, lhs)
                m = re.match(
                    r'^if_not_exists\(([^,]+),\s*([^)]+)\)\s*([+-])\s*(.+)$', rhs
                )
                if m:
                    target = names.get(m.group(1).strip(), m.group(1).strip())
                    default_val = values[m.group(2).strip()]
                    sign = 1 if m.group(3) == '+' else -1
                    inc_val = values[m.group(4).strip()]
                    item[attr] = item.get(target, default_val) + sign * inc_val
                else:
                    item[attr] = copy.deepcopy(values[rhs])
            self._check_item(item, 'UpdateItem')
            self.rows[key] = item
            resp = {'ResponseMetadata': self._resp_meta()}
            if ReturnValues == 'ALL_NEW':
                resp['Attributes'] = copy.deepcopy(item)
            return resp

    def transact_write_items(self, TransactItems):
        with self.lock:
            self.transact_calls += 1
            staged = copy.deepcopy(self.rows)
            reasons = []
            failed = False
            for entry in TransactItems:
                if 'Put' in entry:
                    put = entry['Put']
                    item = self._decode_low_level(put['Item'])
                    self._check_item(item, 'TransactWriteItems')
                    key = (item['subject'], item['record'])
                    existing = staged.get(key)
                    names = put.get('ExpressionAttributeNames') or {}
                    vals = (
                        self._decode_low_level(put['ExpressionAttributeValues'])
                        if put.get('ExpressionAttributeValues')
                        else {}
                    )
                    if not self._eval_condition(
                        existing, put.get('ConditionExpression'), names, vals
                    ):
                        reasons.append({'Code': 'ConditionalCheckFailed'})
                        failed = True
                    else:
                        staged[key] = item
                        reasons.append({'Code': 'None'})
                elif 'Delete' in entry:
                    key_map = self._decode_low_level(entry['Delete']['Key'])
                    staged.pop((key_map['subject'], key_map['record']), None)
                    reasons.append({'Code': 'None'})
                else:
                    raise AssertionError(f'Unsupported transaction entry: {entry}')
            if failed:
                raise ClientError(
                    {
                        'Error': {'Code': 'TransactionCanceledException'},
                        'CancellationReasons': reasons,
                    },
                    'TransactWriteItems',
                )
            self.rows = staged
            return {'ResponseMetadata': self._resp_meta()}

    def query(
        self, KeyConditionExpression, ConsistentRead=False, Limit=None, **_kwargs
    ):
        with self.lock:
            expr = KeyConditionExpression.get_expression()
            subject_expr, range_expr = expr['values']
            subject = subject_expr.get_expression()['values'][1]
            rdict = range_expr.get_expression()
            op = rdict['operator']
            vals = rdict['values']
            items = []
            for (subj, rec), row in sorted(self.rows.items()):
                if subj != subject:
                    continue
                op_lower = op.lower()
                if op_lower == 'begins_with' and rec.startswith(vals[1]):
                    items.append(copy.deepcopy(row))
                elif op_lower == 'between' and vals[1] <= rec <= vals[2]:
                    items.append(copy.deepcopy(row))
            if Limit is not None:
                items = items[:Limit]
            return {'Items': items, 'ResponseMetadata': self._resp_meta()}


class Clock:
    def __init__(self, start=NOW):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


@pytest.fixture
def env():
    tmp = tempfile.TemporaryDirectory(dir='/tmp')
    base = Path(tmp.name)
    base.chmod(0o755)
    mount = base / 'data'
    alice_home = mount / 'home' / 'alice'
    bob_home = mount / 'home' / 'bob'
    shared = mount / 'shared'
    scratch = base / 'scratch'
    for d in (alice_home, bob_home, shared, scratch):
        d.mkdir(parents=True)

    uid = 65534 if os.geteuid() == 0 else os.getuid()
    gid = 65534 if os.geteuid() == 0 else os.getgid()
    gids = [gid] if os.geteuid() == 0 else sorted(set(os.getgroups()) | {gid})
    groups = {str(g): Group(name=str(g), gid=g) for g in gids}
    users = {
        'alice': User(
            username='alice',
            uid=uid,
            gid=gid,
            enabled=True,
            additional_groups=list(groups),
        ),
        'bob': User(
            username='bob',
            uid=uid,
            gid=gid,
            enabled=True,
            additional_groups=list(groups),
        ),
    }
    if os.geteuid() == 0:
        for root, dirs, files in os.walk(base):
            os.chown(root, uid, gid)
            for name in dirs + files:
                os.chown(os.path.join(root, name), uid, gid, follow_symlinks=False)

    accounts = SimpleNamespace(
        get_user=lambda name: users.get(name),
        get_group=groups.__getitem__,
    )
    shared_config = {
        'data': {'mount_dir': str(mount)},
        'scratch': {'mount_dir': str(scratch)},
    }
    config = SimpleNamespace(
        get_string=lambda key, default=None: (
            str(mount) if key == 'shared-storage.data.mount_dir' else default
        ),
        get_config=lambda key, default=None: (
            shared_config if key == 'shared-storage' else default
        ),
    )
    lock = Mock(spec=['acquire', 'release'])
    leader = {'value': True}
    context = SimpleNamespace(
        accounts=accounts,
        config=lambda: config,
        cluster_name=lambda: 'test',
        logger=lambda *args: logging.getLogger('file-ops-test'),
        is_leader=lambda: leader['value'],
        distributed_lock=lambda: lock,
    )
    clock = Clock(NOW)
    table = FakeDynamoTable(server_clock=clock)
    store = FileOperationsStore(context)
    store.table = table
    service = FileOperationsService(
        context,
        store,
        replica_id='replica-1',
        clock=clock,
        lease_seconds=30,
        lease_renew_seconds=5,
        worker_poll_seconds=0.05,
    )
    context.file_operations_store = store
    context.file_operations = service
    try:
        yield SimpleNamespace(
            base=base,
            mount=mount,
            alice_home=alice_home,
            bob_home=bob_home,
            shared=shared,
            scratch=scratch,
            users=users,
            context=context,
            table=table,
            store=store,
            clock=clock,
            service=service,
            leader=leader,
        )
    finally:
        service.stop()
        # Restore permissions on any locked test folders before cleanup
        for root, dirs, _ in os.walk(base):
            try:
                os.chmod(root, 0o755)
            except OSError:
                pass
            for d in dirs:
                try:
                    os.chmod(os.path.join(root, d), 0o755)
                except OSError:
                    pass
        tmp.cleanup()


def _wait_op(service, username, op_id, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        op = service.store.get_operation(username, op_id)
        if op and op['state'] in file_operations.TERMINAL_STATES:
            return service.store.to_public(op)
        time.sleep(0.02)
    raise AssertionError('operation did not finish in time')


# --- Refusals ---


def test_refuses_system_dotdot_home_protected_and_trash_sources(env):
    svc = env.service
    home = env.alice_home
    (home / '.ssh').mkdir()
    (home / 'Desktop').mkdir()
    (home / TRASH_DIR_NAME).mkdir(mode=0o700)
    (home / TRASH_DIR_NAME / 'inner').write_text('x')
    dst = home / 'dest'
    dst.mkdir()

    bad_paths = [
        '/etc/passwd',
        '/usr/bin',
        f'{home}/../bob/secret',
        str(home),
        str(home / '.ssh'),
        str(home / 'Desktop'),
        str(home / TRASH_DIR_NAME),
        str(home / TRASH_DIR_NAME / 'inner'),
    ]

    # TrashFiles refuses every one with protected or permission
    res = svc.trash_files('alice', bad_paths)
    assert res['trashed'] == []
    assert len(res['refused']) == len(bad_paths)
    assert all(r['reason'] in ('protected', 'permission') for r in res['refused'])

    # StartOperation refuses every one for delete, move, copy, archive
    for idx, bad in enumerate(bad_paths):
        for kind in ('delete', 'move', 'copy', 'archive'):
            kwargs = {'destination': str(dst)} if kind in ('move', 'copy') else {}
            with pytest.raises(exceptions.SocaException):
                svc.start_operation(
                    'alice', kind, f'bad-{idx}-{kind}', sources=[bad], **kwargs
                )

    # Trash itself cannot be a move/copy destination either
    ok_file = home / 'ok.txt'
    ok_file.write_text('hi')
    for kind in ('move', 'copy'):
        with pytest.raises(exceptions.SocaException):
            svc.start_operation(
                'alice',
                kind,
                f'bad-dst-{kind}',
                sources=[str(ok_file)],
                destination=str(home / TRASH_DIR_NAME),
            )


def test_refuses_move_or_copy_into_self_or_descendant(env):
    svc = env.service
    folder = env.alice_home / 'project'
    nested = folder / 'sub' / 'deep'
    nested.mkdir(parents=True)
    (nested / 'a.txt').write_text('data')

    for kind in ('move', 'copy'):
        for target in (folder, nested):
            with pytest.raises(exceptions.SocaException) as exc:
                svc.start_operation(
                    'alice',
                    kind,
                    f'self-{kind}-{target.name}',
                    sources=[str(folder)],
                    destination=str(target),
                )
            assert exc.value.error_code == errorcodes.INVALID_PARAMS


def test_refuses_swapped_source_inode(env):
    svc = env.service
    src = env.alice_home / 'swap.txt'
    src.write_text('original')

    started = svc.start_operation('alice', 'delete', 'req-swap', sources=[str(src)])
    op_id = started['operation']['id']

    # Swap source with a new file (different inode) before worker runs
    outside = env.alice_home / 'keep.txt'
    outside.write_text('precious')
    src.unlink()
    src.write_text('replaced')

    assert svc.run_once() is True
    op = svc.store.to_public(svc.store.get_operation('alice', op_id))
    assert op['state'] == 'failed'
    assert op['failures_count'] == 1
    assert 'changed' in op['failures'][0]['message'].lower()
    # Replaced file must not be deleted
    assert src.read_text() == 'replaced'
    assert outside.read_text() == 'precious'


def test_symlink_swapped_in_mid_walk_never_follows_outside(env, monkeypatch):
    svc = env.service
    target = env.alice_home / 'walk'
    sub = target / 'sub'
    sub.mkdir(parents=True)
    (sub / 'victim.txt').write_text('inside')
    precious = env.alice_home / 'precious'
    precious.mkdir()
    (precious / 'must_survive.txt').write_text('do not delete')

    # Also test a pre-existing symlink inside the walked tree
    (target / 'link_to_precious').symlink_to(precious)

    started = svc.start_operation(
        'alice', 'delete', 'req-symwalk', sources=[str(target)]
    )
    op_id = started['operation']['id']

    # Intercept os.open on 'sub' to swap it for a symlink right between lstat and open
    real_open = os.open
    swapped = {'done': False}

    def racing_open(path, flags, *args, **kwargs):
        if path == 'sub' and not swapped['done'] and 'dir_fd' in kwargs:
            swapped['done'] = True
            os.unlink(sub / 'victim.txt')
            os.rmdir(sub)
            os.symlink(str(precious), str(sub))
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, 'open', racing_open)

    assert svc.run_once() is True
    op = svc.store.to_public(svc.store.get_operation('alice', op_id))
    # Verify the swap actually occurred inside the forked worker and was refused via O_NOFOLLOW
    assert sub.is_symlink()
    assert op['state'] == 'partial'
    assert op['failures_count'] >= 1
    # Outside directory and its file must be untouched
    assert (precious / 'must_survive.txt').read_text() == 'do not delete'
    # Pre-existing symlink itself was unlinked as a link
    assert not (target / 'link_to_precious').exists()
    assert not (target / 'link_to_precious').is_symlink()


# --- Trash & Restore ---


def test_trash_list_and_restore_including_conflicts_and_recreated_parent(env):
    svc = env.service
    folder = env.alice_home / 'work'
    folder.mkdir()
    f1 = folder / 'report.txt'
    f1.write_text('v1')
    d1 = folder / 'runs'
    d1.mkdir()
    (d1 / 'out.dat').write_bytes(b'12345')
    shared_file = env.shared / 'shared_note.txt'
    shared_file.write_text('same fs outside home')

    res = svc.trash_files('alice', [str(f1), str(d1), str(shared_file)])
    assert res['refused'] == []
    assert len(res['trashed']) == 3
    assert not f1.exists()
    assert not d1.exists()
    assert not shared_file.exists()

    # Trash dir is 0700 and holds <id>/<name> + <id>.json
    trash_dir = env.alice_home / TRASH_DIR_NAME
    assert stat.S_IMODE(os.lstat(trash_dir).st_mode) == 0o700
    by_name = {entry['name']: entry for entry in res['trashed']}
    assert (trash_dir / by_name['report.txt']['id'] / 'report.txt').read_text() == 'v1'
    assert (trash_dir / f'{by_name["report.txt"]["id"]}.json').is_file()
    assert by_name['report.txt']['bytes'] == 2
    assert by_name['report.txt']['files'] == 1
    assert by_name['runs']['bytes'] is None
    assert by_name['runs']['files'] is None

    listing = svc.list_trash('alice')
    assert listing['retention_days'] == 7
    assert {e['id'] for e in listing['entries']} == {e['id'] for e in res['trashed']}

    # Restore onto taken names
    f1.write_text('new report')
    d1.mkdir()
    restored1 = svc.restore_trash(
        'alice', [by_name['report.txt']['id'], by_name['runs']['id']]
    )
    assert restored1['refused'] == []
    restored_paths = {r['id']: r['path'] for r in restored1['restored']}
    assert restored_paths[by_name['report.txt']['id']] == str(
        folder / 'report (restored).txt'
    )
    assert restored_paths[by_name['runs']['id']] == str(folder / 'runs (restored)')
    assert (folder / 'report (restored).txt').read_text() == 'v1'
    assert f1.read_text() == 'new report'
    assert (folder / 'runs (restored)' / 'out.dat').read_bytes() == b'12345'

    # Trash another report.txt and restore when both report.txt and report (restored).txt exist
    extra = folder / 'report.txt'
    res2 = svc.trash_files('alice', [str(extra)])
    extra.write_text('third')
    restored2 = svc.restore_trash('alice', [res2['trashed'][0]['id']])
    assert restored2['restored'][0]['path'] == str(folder / 'report (restored 2).txt')
    assert (folder / 'report (restored 2).txt').read_text() == 'new report'

    # Delete parent folder and restore shared_note.txt -> parent recreated
    env.shared.rmdir()
    assert not env.shared.exists()
    restored3 = svc.restore_trash('alice', [by_name['shared_note.txt']['id']])
    assert restored3['restored'][0]['path'] == str(shared_file)
    assert shared_file.read_text() == 'same fs outside home'


def test_trash_exdev_returns_other_file_system_without_copy_or_delete(env, monkeypatch):
    svc = env.service
    item = env.scratch / 'big.bin'
    item.write_bytes(b'abcdef')

    real_rename = os.rename

    def fail_exdev(*args, **kwargs):
        raise OSError(errno.EXDEV, 'Invalid cross-device link')

    monkeypatch.setattr(os, 'rename', fail_exdev)
    res = svc.trash_files('alice', [str(item)])
    monkeypatch.setattr(os, 'rename', real_rename)

    assert res['trashed'] == []
    assert len(res['refused']) == 1
    assert res['refused'][0]['reason'] == 'other_file_system'
    # Original untouched and no leftover metadata in trash
    assert item.read_bytes() == b'abcdef'
    trash_dir = env.alice_home / TRASH_DIR_NAME
    assert list(trash_dir.iterdir()) == []


# --- Trash Sweep Safety ---


def test_trash_sweep_respects_due_age_tampered_json_future_date_and_linked_trash(
    env, caplog
):
    svc = env.service
    home = env.alice_home
    trash_dir = home / TRASH_DIR_NAME
    real_now = int(time.time())
    start_now = real_now - 8 * DAY
    env.clock.now = start_now

    f_due = home / 'due.txt'
    f_tampered_age = home / 'tampered_age.txt'
    f_tampered_name = home / 'tampered_name.txt'
    f_future = home / 'future.txt'
    for f in (f_due, f_tampered_age, f_tampered_name, f_future):
        f.write_text(f.name)

    res = svc.trash_files(
        'alice', [str(f_due), str(f_tampered_age), str(f_tampered_name), str(f_future)]
    )
    entries = {e['name']: e for e in res['trashed']}

    # Backdate on-disk metadata mtime to match start_now (8 days ago)
    due_id = entries['due.txt']['id']
    os.utime(trash_dir / f'{due_id}.json', (start_now, start_now))

    # 1. Tamper json of tampered_age.txt to claim it was trashed 30 days ago (DB record says start_now)
    ta_id = entries['tampered_age.txt']['id']
    ta_json_path = trash_dir / f'{ta_id}.json'
    ta_json = json.loads(ta_json_path.read_text())
    ta_json['trashed_at'] = start_now - 30 * DAY
    ta_json['empties_at'] = start_now - 23 * DAY
    ta_json_path.write_text(json.dumps(ta_json))
    os.utime(ta_json_path, (start_now, start_now))

    # 2. Tamper json of tampered_name.txt to alter name
    tn_id = entries['tampered_name.txt']['id']
    tn_json_path = trash_dir / f'{tn_id}.json'
    tn_json = json.loads(tn_json_path.read_text())
    tn_json['name'] = 'other.txt'
    tn_json_path.write_text(json.dumps(tn_json))
    os.utime(tn_json_path, (start_now, start_now))

    # 3. Give future.txt a future trashed_at in both record and json (even after advancing clock by 8 days)
    fut_id = entries['future.txt']['id']
    fut_json_path = trash_dir / f'{fut_id}.json'
    fut_json = json.loads(fut_json_path.read_text())
    fut_json['trashed_at'] = start_now + 30 * DAY
    fut_json['empties_at'] = start_now + 37 * DAY
    fut_json_path.write_text(json.dumps(fut_json))
    fut_rec = env.store.get_trash_entry('alice', fut_id)
    fut_rec['trashed_at'] = start_now + 30 * DAY
    fut_rec['empties_at'] = start_now + 37 * DAY
    env.store.put_trash_entry('alice', fut_rec)

    # 4. Drop an odd folder into trash with no record/json
    odd = trash_dir / 'stray_folder'
    odd.mkdir()
    (odd / 'keep.txt').write_text('stray')

    # Advance clock 1 day: tampered_age is still only 1 day old in DB record -> must NOT be swept
    env.clock.advance(1 * DAY)
    # Even if someone manually queues auto_sweep with ta_id, age = max(record, json) protects it
    svc.start_operation(
        'alice',
        'empty_trash',
        'sweep-tampered-check',
        ids=[ta_id, tn_id, fut_id],
        auto_sweep=True,
    )
    assert svc.run_once() is True
    assert (trash_dir / ta_id / 'tampered_age.txt').exists()
    assert (trash_dir / tn_id / 'tampered_name.txt').exists()
    assert (trash_dir / fut_id / 'future.txt').exists()
    assert (odd / 'keep.txt').exists()

    # Now advance clock another 7 days (total 8 days, matching real_now): due.txt is genuinely due!
    env.clock.advance(7 * DAY)
    with caplog.at_level(logging.WARNING):
        queued = svc.sweep_due_trash()
    assert queued == 1
    assert svc.run_once() is True

    assert not (trash_dir / due_id).exists()
    assert not (trash_dir / f'{due_id}.json').exists()
    assert env.store.get_trash_entry('alice', due_id) is None
    # Tampered name, future date, and stray folder remain completely untouched
    assert (trash_dir / tn_id / 'tampered_name.txt').exists()
    assert (trash_dir / fut_id / 'future.txt').exists()
    assert (odd / 'keep.txt').exists()

    # 5. Linked trash folder: replace ~/.idea-trash with a symlink to outside folder
    outside = home / 'outside_victim'
    outside.mkdir()
    (outside / 'important.txt').write_text('must survive')
    # Move real trash aside and put a symlink in its place
    backup = home / 'real_trash_backup'
    os.rename(trash_dir, backup)
    os.symlink(str(outside), str(trash_dir))

    # Even manual empty_trash and auto_sweep refuse a linked trash folder
    op_linked = svc.start_operation(
        'alice', 'empty_trash', 'sweep-linked', ids=[ta_id], auto_sweep=True
    )
    assert svc.run_once() is True
    assert (outside / 'important.txt').read_text() == 'must survive'
    assert op_linked['operation']['id']


# --- Multi-Replica Claim, Resume, and Cancel ---


def test_two_replicas_claim_one_record_exclusively(env):
    f1 = env.alice_home / 'race.txt'
    f1.write_text('race')
    started = env.service.start_operation(
        'alice', 'delete', 'req-race', sources=[str(f1)]
    )
    op_id = started['operation']['id']

    replica_a = FileOperationsService(
        env.context, env.store, replica_id='replica-a', clock=env.clock
    )
    replica_b = FileOperationsService(
        env.context, env.store, replica_id='replica-b', clock=env.clock
    )

    barrier = threading.Barrier(2)
    claimed = []

    def try_claim(rep):
        barrier.wait()
        item = rep._claim_next()
        if item is not None:
            claimed.append(rep.replica_id)

    t1 = threading.Thread(target=try_claim, args=(replica_a,))
    t2 = threading.Thread(target=try_claim, args=(replica_b,))
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    assert len(claimed) == 1
    op = env.store.get_operation('alice', op_id)
    assert op['state'] == 'running'
    assert op['owner'].startswith(f'{claimed[0]}:')


def test_killed_worker_resumed_by_another_replica_no_loss_no_double_work(env):
    # Delete with 2 sources: replica 1 claims, checkpoints & deletes source 1, then dies (lease expires)
    f1 = env.alice_home / 'first.txt'
    f2 = env.alice_home / 'second.txt'
    f1.write_text('one')
    f2.write_text('two')

    started = env.service.start_operation(
        'alice', 'delete', 'req-resume-del', sources=[str(f1), str(f2)]
    )
    op_id = started['operation']['id']

    # Replica 1 claims, checkpoints active_source 0, deletes f1, then dies before advancing next_source_index
    claimed1 = env.service._claim_next()
    assert claimed1 is not None and claimed1['attempts'] == 1
    payload = dict(claimed1['payload'])
    payload['active_source'] = {'index': 0}
    assert env.store.renew_lease(
        'alice', op_id, claimed1['owner'], env.clock(), 30, payload
    )
    f1.unlink()

    # Before lease expires, Replica 2 must NOT claim it
    replica2 = FileOperationsService(
        env.context, env.store, replica_id='replica-2', clock=env.clock
    )
    assert replica2._claim_next() is None

    # Advance clock past lease -> Replica 2 claims and resumes cleanly
    env.clock.advance(31)
    assert replica2.run_once() is True
    op = env.store.to_public(env.store.get_operation('alice', op_id))
    assert op['state'] == 'done'
    assert op['failures_count'] == 0
    assert not f1.exists()
    assert not f2.exists()


def test_cancel_mid_delete_stops_and_keeps_remaining_files(env):
    big = env.alice_home / 'many'
    big.mkdir()
    for i in range(40):
        (big / f'file_{i:03d}.txt').write_text('x' * 100)

    # Slow unlink slightly inside the worker so cancel lands mid-walk
    svc = env.service
    started = svc.start_operation('alice', 'delete', 'req-cancel', sources=[str(big)])
    op_id = started['operation']['id']

    real_unlink = os.unlink

    def slow_unlink(path, *args, **kwargs):
        time.sleep(0.02)
        return real_unlink(path, *args, **kwargs)

    # Run worker in thread and cancel after a few files are deleted
    worker_thread = threading.Thread(target=svc.run_once)
    orig = os.unlink
    os.unlink = slow_unlink
    try:
        worker_thread.start()
        # the files are deleted in another process: the folder is what shows it
        deadline = time.monotonic() + 10
        while len(os.listdir(big)) == 40 and time.monotonic() < deadline:
            time.sleep(0.01)
        cancelled = svc.cancel_operation('alice', op_id)
        assert cancelled['operation']['state'] in ('cancelling', 'cancelled')
        worker_thread.join(timeout=10)
    finally:
        os.unlink = orig

    op = svc.store.to_public(svc.store.get_operation('alice', op_id))
    assert op['state'] == 'cancelled'
    remaining = list(big.iterdir())
    assert 0 < len(remaining) < 40


# --- Partial Failure & Failure Cap ---


def test_partial_failure_on_readonly_subfolder_and_50_failure_cap(env):
    root = env.alice_home / 'partial_dir'
    locked = root / 'locked'
    locked.mkdir(parents=True)
    (root / 'good_a.txt').write_text('a')
    (root / 'good_b.txt').write_text('b')
    for i in range(55):
        (locked / f'stuck_{i:03d}.txt').write_text('stuck')
    locked.chmod(0o500)

    started = env.service.start_operation(
        'alice', 'delete', 'req-partial', sources=[str(root)]
    )
    op_id = started['operation']['id']
    assert env.service.run_once() is True

    op = env.store.to_public(env.store.get_operation('alice', op_id))
    assert op['state'] == 'partial'
    assert not (root / 'good_a.txt').exists()
    assert not (root / 'good_b.txt').exists()
    assert op['items_done'] >= 2
    assert op['failures_count'] >= 55
    assert len(op['failures']) == MAX_FAILURES
    assert all(f['path'] and f['message'] for f in op['failures'])


# --- Move Across File Systems (EXDEV) Interrupted Between Copy and Delete ---


def test_cross_fs_move_interrupted_between_copy_and_delete_resumes_cleanly(
    env, monkeypatch
):
    src_dir = env.alice_home / 'results'
    src_dir.mkdir()
    f1 = src_dir / 'a.bin'
    f2 = src_dir / 'b.bin'
    f1.write_bytes(b'alpha-data-1234')
    f2.write_bytes(b'beta-data-567890')
    f1.chmod(0o640)
    os.utime(f1, (NOW - 1000, NOW - 1000))
    dst_parent = env.scratch

    # A rename from alice_home to scratch answers EXDEV
    _patch_cross_fs_exdev(monkeypatch)

    # Replica 1 dies immediately after copying the first file, BEFORE unlinking its source!
    copied_in_r1 = []

    def crash_after_first_copy(src_path, _dst_fd, _placed):
        copied_in_r1.append(src_path)
        os._exit(9)

    replica1 = FileOperationsService(
        env.context,
        env.store,
        replica_id='replica-1',
        clock=env.clock,
        lease_seconds=30,
        after_copy_hook=crash_after_first_copy,
    )
    started = replica1.start_operation(
        'alice',
        'move',
        'req-exdev-move',
        sources=[str(src_dir)],
        destination=str(dst_parent),
        on_conflict='skip',
    )
    op_id = started['operation']['id']

    # Simulate replica 1 dying mid-execution while still holding the lease
    claimed = replica1._claim_next()
    assert claimed is not None
    payload = dict(claimed['payload'])
    input_items = env.store.load_input_items('alice', op_id, payload)
    identity = replica1._identity('alice')

    def save_progress(update):
        payload.update(update)
        env.store.renew_lease(
            'alice', op_id, claimed['owner'], env.clock(), 30, payload
        )

    with pytest.raises(IdentityWorkerCrashed):
        identity.run(
            replica1._run_worker,
            identity,
            op_id,
            'move',
            payload,
            input_items,
            str(env.alice_home),
            replica1._mounts(),
            False,
            env.clock(),
            None,
            None,
            crash_after_first_copy,
            300.0,
            on_progress=save_progress,
            timeout=30,
        )

    # Verify interruption state: 1 file exists at BOTH destination and source (zero data loss!)
    dst_dir = dst_parent / 'results'
    assert dst_dir.is_dir()
    copied_names = {p.name for p in dst_dir.iterdir()}
    assert len(copied_names) == 1
    assert f1.exists() and f2.exists()

    # Now advance clock past lease and resume on Replica 2
    env.clock.advance(31)
    r2_log = env.base / 'r2_copies.log'

    def log_r2_copy(src_path, _dfd, _placed):
        with open(r2_log, 'a', encoding='utf-8') as handle:
            handle.write(os.path.basename(src_path) + '\n')

    replica2 = FileOperationsService(
        env.context,
        env.store,
        replica_id='replica-2',
        clock=env.clock,
        after_copy_hook=log_r2_copy,
    )
    assert replica2.run_once() is True

    op = env.store.to_public(env.store.get_operation('alice', op_id))
    assert op['state'] == 'done'
    assert op['failures_count'] == 0
    # Source completely moved, destination has both files with preserved mode and mtime
    assert not src_dir.exists()
    assert (dst_dir / 'a.bin').read_bytes() == b'alpha-data-1234'
    assert (dst_dir / 'b.bin').read_bytes() == b'beta-data-567890'
    assert stat.S_IMODE(os.lstat(dst_dir / 'a.bin').st_mode) == 0o640
    assert int(os.lstat(dst_dir / 'a.bin').st_mtime) == NOW - 1000
    # The file already copied before the crash was NOT copied a second time!
    replica2_copies = r2_log.read_text(encoding='utf-8').splitlines()
    assert len(replica2_copies) == 1
    assert replica2_copies[0] not in copied_names


def test_copy_conflict_skip_and_rename_never_overwrites(env):
    src = env.alice_home / 'doc.txt'
    src.write_text('source-version')
    src.chmod(0o644)
    os.utime(src, (NOW - 500, NOW - 500))
    dst = env.alice_home / 'dest'
    dst.mkdir()
    existing = dst / 'doc.txt'
    existing.write_text('keep-me')

    # on_conflict=skip leaves existing untouched
    op_skip = env.service.start_operation(
        'alice',
        'copy',
        'req-copy-skip',
        sources=[str(src)],
        destination=str(dst),
        on_conflict='skip',
    )
    assert env.service.run_once() is True
    assert (
        env.store.get_operation('alice', op_skip['operation']['id'])['state'] == 'done'
    )
    assert existing.read_text() == 'keep-me'
    assert not (dst / 'doc (1).txt').exists()

    # on_conflict=rename keeps existing and writes doc (1).txt with preserved mode/mtime
    op_ren = env.service.start_operation(
        'alice',
        'copy',
        'req-copy-rename',
        sources=[str(src)],
        destination=str(dst),
        on_conflict='rename',
    )
    assert env.service.run_once() is True
    assert (
        env.store.get_operation('alice', op_ren['operation']['id'])['state'] == 'done'
    )
    assert existing.read_text() == 'keep-me'
    renamed = dst / 'doc (1).txt'
    assert renamed.read_text() == 'source-version'
    assert int(os.lstat(renamed).st_mtime) == NOW - 500


# --- Isolation, App Tokens, Disabled Accounts, Limits, Idempotency, Archive ---


def test_other_users_operation_id_and_app_token_refused(env):
    f1 = env.alice_home / 'private.txt'
    f1.write_text('secret')
    started = env.service.start_operation(
        'alice', 'delete', 'req-iso', sources=[str(f1)]
    )
    alice_op_id = started['operation']['id']

    # Bob cannot see, cancel, or dismiss Alice's operation
    assert env.service.list_operations('bob')['operations'] == []
    with pytest.raises(exceptions.SocaException):
        env.service.cancel_operation('bob', alice_op_id)
    with pytest.raises(exceptions.SocaException):
        env.service.dismiss_operation('bob', alice_op_id)

    # App token refused on every new FileBrowser endpoint
    api = ClusterFileBrowserAPI(env.context)
    for ns, payload in (
        ('FileBrowser.TrashFiles', {'paths': [str(f1)]}),
        ('FileBrowser.ListTrash', {}),
        ('FileBrowser.RestoreTrash', {'ids': ['0' * 32]}),
        (
            'FileBrowser.StartOperation',
            {'kind': 'delete', 'request_id': 'r1', 'sources': [str(f1)]},
        ),
        ('FileBrowser.ListOperations', {}),
        ('FileBrowser.CancelOperation', {'operation_id': alice_op_id}),
        ('FileBrowser.DismissOperation', {'operation_id': alice_op_id}),
    ):
        ctx = Mock(namespace=ns, request_payload=payload)
        ctx.is_authorized_user.return_value = False
        ctx.get_username.return_value = None
        with pytest.raises(exceptions.SocaException) as exc:
            api.invoke(ctx)
        assert exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS


def test_idempotency_limits_fairness_and_disabled_account(env):
    files = []
    for i in range(MAX_WAITING_PER_USER + 1):
        p = env.alice_home / f'a_{i:02d}.txt'
        p.write_text(f'a-{i}')
        files.append(p)
    f1 = files[0]
    b1 = env.bob_home / 'b.txt'
    b1.write_text('b')

    # Same request_id returns exact same operation
    r1 = env.service.start_operation('alice', 'delete', 'dup-req', sources=[str(f1)])
    r2 = env.service.start_operation('alice', 'delete', 'dup-req', sources=[str(f1)])
    assert r1['operation']['id'] == r2['operation']['id']

    # Fill remaining waiting slots up to 20 (non-overlapping paths); 21st refused
    for i in range(1, MAX_WAITING_PER_USER):
        env.service.start_operation(
            'alice', 'delete', f'wait-{i}', sources=[str(files[i])]
        )
    with pytest.raises(exceptions.SocaException) as exc:
        env.service.start_operation(
            'alice',
            'delete',
            'wait-overflow',
            sources=[str(files[MAX_WAITING_PER_USER])],
        )
    assert exc.value.error_code == errorcodes.FILE_OPERATION_BUSY

    # Fairness & 2-running-per-person cap: queue 1 for Bob, claim 3 slots
    env.service.start_operation('bob', 'delete', 'bob-1', sources=[str(b1)])
    c1 = env.service._claim_next()
    c2 = env.service._claim_next()
    c3 = env.service._claim_next()
    c4 = env.service._claim_next()
    # Alice gets 1, then Bob gets 1 (fairness!), then Alice gets her 2nd, then nobody else (Alice capped at 2!)
    assert c1['username'] == 'alice'
    assert c2['username'] == 'bob'
    assert c3['username'] == 'alice'
    assert c4 is None

    # Disabled account: queued work is not started while enabled user's work still runs
    env.users['alice'].enabled = False
    env.clock.advance(31)
    claimed_bob = env.service._claim_next()
    assert claimed_bob is not None and claimed_bob['username'] == 'bob'
    assert env.service._claim_next() is None
    assert f1.exists()
    op_a = env.store.get_operation('alice', r1['operation']['id'])
    assert op_a['state'] == 'failed'
    assert 'disabled' in (op_a['payload'].get('message') or '').lower()


def test_archive_list_ordering_and_dismiss(env):
    folder = env.alice_home / 'pack'
    folder.mkdir()
    (folder / 'one.txt').write_text('hello world')
    (folder / 'link.txt').symlink_to('/etc/passwd')

    started = env.service.start_operation(
        'alice', 'archive', 'req-arch', sources=[str(folder)]
    )
    op_id = started['operation']['id']

    # Active operation cannot be dismissed
    with pytest.raises(exceptions.SocaException):
        env.service.dismiss_operation('alice', op_id)

    assert env.service.run_once() is True
    op = env.store.to_public(env.store.get_operation('alice', op_id))
    assert op['state'] == 'done'
    assert op['download_path'] is not None
    assert GENERATED_ARCHIVE_NAME.search(os.path.basename(op['download_path']))
    with ZipFile(op['download_path'], 'r') as zf:
        names = set(zf.namelist())
        assert 'pack/one.txt' in names
        assert 'pack/link.txt' not in names

    # ListOperations shows running first, then finished within 24h
    f2 = env.alice_home / 'still_queued.txt'
    f2.write_text('q')
    q_op = env.service.start_operation('alice', 'delete', 'req-q', sources=[str(f2)])
    listed = env.service.list_operations('alice')['operations']
    assert [o['id'] for o in listed] == [q_op['operation']['id'], op_id]

    # Dismiss finished operation hides it from ListOperations
    env.service.dismiss_operation('alice', op_id)
    listed2 = env.service.list_operations('alice')['operations']
    assert [o['id'] for o in listed2] == [q_op['operation']['id']]


def test_same_fs_move_uses_rename_and_disabled_account_stops_running_work(
    env, monkeypatch
):
    src = env.alice_home / 'fast_move.txt'
    src.write_text('quick')
    dst = env.alice_home / 'moved_to'
    dst.mkdir()

    op_move = env.service.start_operation(
        'alice',
        'move',
        'req-fast-move',
        sources=[str(src)],
        destination=str(dst),
    )
    assert env.service.run_once() is True
    assert not src.exists()
    assert (dst / 'fast_move.txt').read_text() == 'quick'
    assert (
        env.store.get_operation('alice', op_move['operation']['id'])['state'] == 'done'
    )

    # Running work stops promptly when the account is disabled mid-flight
    monkeypatch.setattr(file_operations, 'ACCOUNT_CHECK_SECONDS', 0.05)
    big = env.alice_home / 'disable_mid_run'
    big.mkdir()
    for i in range(40):
        (big / f'item_{i:03d}.txt').write_text('z')
    op_dis = env.service.start_operation(
        'alice', 'delete', 'req-disable-mid', sources=[str(big)]
    )
    op_dis_id = op_dis['operation']['id']

    real_unlink = os.unlink

    def slow_unlink(path, *args, **kwargs):
        time.sleep(0.02)
        return real_unlink(path, *args, **kwargs)

    worker_thread = threading.Thread(target=env.service.run_once)
    os.unlink = slow_unlink
    try:
        worker_thread.start()
        time.sleep(0.1)
        env.users['alice'].enabled = False
        worker_thread.join(timeout=10)
    finally:
        os.unlink = real_unlink

    finished = env.store.to_public(env.store.get_operation('alice', op_dis_id))
    assert finished['state'] == 'failed'
    assert 'disabled' in (finished['message'] or '').lower()
    assert len(list(big.iterdir())) > 0


# --- Durable Source Identity, Resume Safety, Transactions, and Limits ---


def test_source_identity_omits_st_dev_and_checks_ctime_for_files_not_dirs(env):
    f1 = env.alice_home / 'keep_id.txt'
    f1.write_text('hello')
    d1 = env.alice_home / 'dir_id'
    d1.mkdir()
    (d1 / 'child.txt').write_text('child')

    started = env.service.start_operation(
        'alice', 'delete', 'req-id-fields', sources=[str(f1), str(d1)]
    )
    op = env.store.get_operation('alice', started['operation']['id'])
    items = env.store.load_input_items('alice', op['id'], op['payload'])
    for item in items:
        assert 'dev' not in item
        assert 'ino' in item and 'mode_type' in item and 'ctime_ns' in item

    # Directory ctime changes when a child is added, yet delete still accepts the directory
    (d1 / 'extra.txt').write_text('more')
    assert env.service.run_once() is True
    done = env.store.to_public(env.store.get_operation('alice', op['id']))
    assert done['state'] == 'done'
    assert not f1.exists() and not d1.exists()

    # Non-directory ctime change (e.g. chmod on same inode) is rejected before deleting
    f2 = env.alice_home / 'chmod_same_ino.txt'
    f2.write_text('important')
    started2 = env.service.start_operation(
        'alice', 'delete', 'req-ctime-file', sources=[str(f2)]
    )
    op2 = env.store.get_operation('alice', started2['operation']['id'])
    # Real chmod updates ctime_ns while preserving st_ino
    time.sleep(0.01)
    f2.chmod(0o600)

    assert env.service.run_once() is True
    done2 = env.store.to_public(env.store.get_operation('alice', op2['id']))
    assert done2['state'] == 'failed'
    assert f2.exists()


def _patch_cross_fs_exdev(monkeypatch):
    real_rename = os.rename
    real_link = os.link

    def exdev_rename(s, d, *args, **kwargs):
        if kwargs.get('src_dir_fd') != kwargs.get('dst_dir_fd'):
            raise OSError(errno.EXDEV, 'Invalid cross-device link')
        return real_rename(s, d, *args, **kwargs)

    def exdev_link(s, d, *args, **kwargs):
        if kwargs.get('src_dir_fd') != kwargs.get('dst_dir_fd'):
            raise OSError(errno.EXDEV, 'Invalid cross-device link')
        return real_link(s, d, *args, **kwargs)

    # Linux renames through the kernel call, not os.rename
    real_renameat2 = file_operations._try_renameat2_noreplace

    def exdev_renameat2(src_dir_fd, s, dst_dir_fd, d):
        if src_dir_fd != dst_dir_fd:
            raise OSError(errno.EXDEV, 'Invalid cross-device link')
        return real_renameat2(src_dir_fd, s, dst_dir_fd, d)

    monkeypatch.setattr(os, 'rename', exdev_rename)
    monkeypatch.setattr(os, 'link', exdev_link)
    monkeypatch.setattr(file_operations, '_try_renameat2_noreplace', exdev_renameat2)


def test_rename_conflict_resume_does_not_duplicate_and_keeps_existing(env, monkeypatch):
    src = env.alice_home / 'report.txt'
    src.write_text('new-report-content')
    dst = env.scratch
    (dst / 'report.txt').write_text('preexisting-report')

    _patch_cross_fs_exdev(monkeypatch)

    def crash_after_copy(_src_path, _dst_fd, _placed):
        os._exit(9)

    r1 = FileOperationsService(
        env.context,
        env.store,
        replica_id='r1',
        clock=env.clock,
        after_copy_hook=crash_after_copy,
    )
    started = r1.start_operation(
        'alice',
        'move',
        'req-rename-resume',
        sources=[str(src)],
        destination=str(dst),
        on_conflict='rename',
    )
    op_id = started['operation']['id']
    assert r1.run_once() is True
    # Copy landed as report (1).txt and op was requeued (source still present)
    assert (dst / 'report.txt').read_text() == 'preexisting-report'
    assert (dst / 'report (1).txt').read_text() == 'new-report-content'
    assert src.exists()

    r2 = FileOperationsService(env.context, env.store, replica_id='r2', clock=env.clock)
    assert r2.run_once() is True
    done = env.store.to_public(env.store.get_operation('alice', op_id))
    assert done['state'] == 'done'
    assert not src.exists()
    assert (dst / 'report.txt').read_text() == 'preexisting-report'
    assert (dst / 'report (1).txt').read_text() == 'new-report-content'
    assert not (dst / 'report (2).txt').exists()


def test_resumed_move_keeps_original_when_source_changes_or_destination_is_unrelated(
    env, monkeypatch
):
    _patch_cross_fs_exdev(monkeypatch)

    # Case 1: source modified right after copy before unlink -> original is kept
    src = env.alice_home / 'mutating.txt'
    src.write_text('version-one')
    dst = env.scratch

    def mutate_source(src_path, _dst_fd, _placed):
        Path(src_path).write_text('version-two-modified')

    svc_mut = FileOperationsService(
        env.context,
        env.store,
        replica_id='mut-1',
        clock=env.clock,
        after_copy_hook=mutate_source,
    )
    started = svc_mut.start_operation(
        'alice',
        'move',
        'req-mut-src',
        sources=[str(src)],
        destination=str(dst),
    )
    assert svc_mut.run_once() is True
    op = env.store.to_public(
        env.store.get_operation('alice', started['operation']['id'])
    )
    assert op['state'] == 'failed'
    assert src.read_text() == 'version-two-modified'
    assert (dst / 'mutating.txt').read_text() == 'version-one'
    assert 'original was kept' in (op['failures'][0]['message'] or '').lower()

    # Case 2: unrelated preexisting file with same size/mtime but different content on resume
    src2 = env.alice_home / 'same_len.txt'
    src2.write_text('AAAA')
    os.utime(src2, (NOW - 50, NOW - 50))
    dst2 = env.scratch / 'sub_unrelated'
    dst2.mkdir()
    unrelated = dst2 / 'same_len.txt'
    unrelated.write_text('BBBB')
    os.utime(unrelated, (NOW - 50, NOW - 50))

    started2 = env.service.start_operation(
        'alice',
        'move',
        'req-unrelated-dst',
        sources=[str(src2)],
        destination=str(dst2),
        on_conflict='skip',
    )
    op2_id = started2['operation']['id']
    # Force resumed=True (attempts=2) with active_source not placed
    claimed = env.service._claim_next()
    assert claimed is not None
    env.clock.advance(31)
    assert env.service.run_once() is True
    op2 = env.store.to_public(env.store.get_operation('alice', op2_id))
    assert op2['state'] == 'done'
    assert src2.read_text() == 'AAAA'
    assert unrelated.read_text() == 'BBBB'
    assert '1 skipped' in (op2['message'] or '')


def test_empty_trash_all_snapshots_ids_and_preserves_newly_trashed(env):
    old_file = env.alice_home / 'old.txt'
    new_file = env.alice_home / 'new.txt'
    old_file.write_text('old')
    new_file.write_text('new')

    old_res = env.service.trash_files('alice', [str(old_file)])
    old_id = old_res['trashed'][0]['id']

    started = env.service.start_operation('alice', 'empty_trash', 'req-empty-snap')
    # Trash a second file AFTER empty_trash was queued but BEFORE it executes
    new_res = env.service.trash_files('alice', [str(new_file)])
    new_id = new_res['trashed'][0]['id']

    assert env.service.run_once() is True
    done = env.store.to_public(
        env.store.get_operation('alice', started['operation']['id'])
    )
    assert done['state'] == 'done'
    trash_dir = env.alice_home / TRASH_DIR_NAME
    assert not (trash_dir / old_id).exists()
    assert (trash_dir / new_id / 'new.txt').read_text() == 'new'
    assert env.store.get_trash_entry('alice', new_id) is not None


def test_large_selection_chunked_under_400kb_and_cleaned_up(env):
    # Enqueue 20,000 paths and confirm every DynamoDB item stays well below 400 KB
    many_dir = env.alice_home / 'many_20k'
    many_dir.mkdir()
    paths = []
    for i in range(20_000):
        p = many_dir / f'f_{i:05d}.txt'
        os.close(os.open(str(p), os.O_CREAT | os.O_WRONLY, 0o644))
        paths.append(str(p))

    started = env.service.start_operation('alice', 'delete', 'req-20k', sources=paths)
    op_id = started['operation']['id']
    assert env.table.max_item_bytes_seen < MAX_DDB_ITEM_BYTES
    op = env.store.get_operation('alice', op_id)
    chunk_count = op['payload']['input_chunks']
    assert chunk_count > 1

    # Cancel and verify opdata chunks are cleaned up on completion
    env.service.cancel_operation('alice', op_id)
    remaining_chunks = [
        rec for (_s, rec) in env.table.rows if rec.startswith(f'opdata:{op_id}:')
    ]
    assert remaining_chunks == []


def test_attempt_cap_minimal_payload_failure_truncation_and_sweep_batching(env):
    f1 = env.alice_home / 'crasher.txt'
    f1.write_text('boom')

    def always_crash(_p, _d, _n):
        os._exit(9)

    # Crash delete via monkeypatched os.unlink inside forked child
    svc = FileOperationsService(
        env.context,
        env.store,
        replica_id='r-crash',
        clock=env.clock,
        max_attempts=3,
    )
    started = svc.start_operation('alice', 'delete', 'req-crash-cap', sources=[str(f1)])
    op_id = started['operation']['id']

    orig_unlink = os.unlink

    def crash_unlink(*_a, **_kw):
        os._exit(9)

    os.unlink = crash_unlink
    try:
        for _ in range(3):
            assert svc.run_once() is True
    finally:
        os.unlink = orig_unlink

    op = env.store.to_public(env.store.get_operation('alice', op_id))
    assert op['state'] == 'failed'
    assert op['message'] == 'Operation stopped unexpectedly.'
    assert 'access' not in (op['message'] or '').lower()
    assert 'permission' not in (op['message'] or '').lower()
    assert f1.exists()
    # No further claim after reaching max_attempts
    assert svc._claim_next() is None

    # Failure path truncation
    long_path = '/' + ('a' * 900)
    prog = file_operations._WorkerProgress(identity=env.service._identity('alice'))
    prog.add_failure(long_path, 'x' * 500)
    assert len(prog.failures[0]['path']) <= file_operations.MAX_FAILURE_PATH_CHARS
    assert len(prog.failures[0]['message']) <= file_operations.MAX_FAILURE_MSG_CHARS

    # Sweep batching: 1,200 due trash entries queue one bounded batch of SWEEP_BATCH_SIZE under 400 KB
    due_at = env.clock() - 10
    for i in range(1200):
        eid = f'{i:032x}'
        env.store.put_trash_entry(
            'alice',
            {
                'id': eid,
                'name': f't_{i}.txt',
                'original_path': str(env.alice_home / f't_{i}.txt'),
                'kind': 'file',
                'size': 1,
                'trashed_at': due_at - TRASH_RETENTION_SECONDS,
                'empties_at': due_at,
            },
        )
    queued = env.service.sweep_due_trash()
    assert queued == 1
    assert env.table.max_item_bytes_seen < MAX_DDB_ITEM_BYTES
    sweep_ops = [
        o for o in env.store.list_user_operations('alice') if o['kind'] == 'empty_trash'
    ]
    assert len(sweep_ops) == 1
    sweep_ids = env.store.load_input_items(
        'alice', sweep_ops[0]['id'], sweep_ops[0]['payload']
    )
    assert len(sweep_ids) == file_operations.SWEEP_BATCH_SIZE


def test_copy_close_error_fsyncs_no_double_close_and_keeps_source(env, monkeypatch):
    src = env.alice_home / 'quota_file.bin'
    src.write_bytes(b'precious-bytes')
    dst = env.scratch

    real_fsync = os.fsync
    real_close = os.close
    fsync_marker = env.base / 'fsync_called.txt'
    fsync_calls = []
    closed_fds = []

    def tracked_fsync(fd):
        fsync_calls.append(fd)
        fsync_marker.write_text('yes')
        return real_fsync(fd)

    failed_once = {'done': False}

    def close_with_edquot(fd):
        if fsync_calls and fd == fsync_calls[-1] and not failed_once['done']:
            failed_once['done'] = True
            closed_fds.append(fd)
            real_close(fd)
            raise OSError(errno.EDQUOT, 'Disk quota exceeded')
        if fd in closed_fds:
            raise AssertionError(f'Double-closed fd {fd}')
        return real_close(fd)

    _patch_cross_fs_exdev(monkeypatch)
    monkeypatch.setattr(os, 'fsync', tracked_fsync)
    monkeypatch.setattr(os, 'close', close_with_edquot)

    started = env.service.start_operation(
        'alice',
        'move',
        'req-edquot',
        sources=[str(src)],
        destination=str(dst),
    )
    assert env.service.run_once() is True
    op = env.store.to_public(
        env.store.get_operation('alice', started['operation']['id'])
    )
    assert op['state'] == 'failed'
    assert src.read_bytes() == b'precious-bytes'
    assert not (dst / 'quota_file.bin').exists()
    assert fsync_marker.exists()


def test_skip_conflict_reports_skipped_count_in_message(env):
    f1 = env.alice_home / 'dup.txt'
    f2 = env.alice_home / 'fresh.txt'
    f1.write_text('from-src')
    f2.write_text('fresh-src')
    dst = env.alice_home / 'target_skip'
    dst.mkdir()
    (dst / 'dup.txt').write_text('already-here')

    started = env.service.start_operation(
        'alice',
        'copy',
        'req-skip-msg',
        sources=[str(f1), str(f2)],
        destination=str(dst),
        on_conflict='skip',
    )
    assert env.service.run_once() is True
    op = env.store.to_public(
        env.store.get_operation('alice', started['operation']['id'])
    )
    assert op['state'] == 'done'
    assert op['message'] == '1 skipped: already at the destination'
    assert (dst / 'dup.txt').read_text() == 'already-here'
    assert (dst / 'fresh.txt').read_text() == 'fresh-src'


def test_same_replica_reclaim_distinct_owner_token_and_stale_worker_fenced(env):
    f1 = env.alice_home / 'fence.txt'
    f1.write_text('fence')
    started = env.service.start_operation(
        'alice', 'delete', 'req-fence', sources=[str(f1)]
    )
    op_id = started['operation']['id']

    c1 = env.service._claim_next()
    assert c1 is not None
    owner1 = c1['owner']
    env.clock.advance(31)
    c2 = env.service._claim_next()
    assert c2 is not None
    owner2 = c2['owner']
    assert owner1 != owner2
    assert owner1.startswith('replica-1:') and owner2.startswith('replica-1:')

    # Stale owner cannot renew or complete the operation
    assert (
        env.store.renew_lease(
            'alice', op_id, owner1, env.clock(), 30, dict(c1['payload'])
        )
        is None
    )
    assert (
        env.store.complete_operation(
            'alice', op_id, owner1, 'done', env.clock(), dict(c1['payload'])
        )
        is None
    )
    # Active owner still owns it
    current = env.store.get_operation('alice', op_id)
    assert current['state'] == 'running' and current['owner'] == owner2


def test_transient_and_persistent_lease_renewal_errors(env, monkeypatch):
    # 1. Transient errors (2 failures then recovery) allow work to finish
    folder = env.alice_home / 'renew_transient'
    folder.mkdir()
    for i in range(12):
        (folder / f'f_{i}.txt').write_text('x')

    svc = FileOperationsService(
        env.context,
        env.store,
        replica_id='r-trans',
        clock=env.clock,
        lease_seconds=4,
        lease_renew_seconds=0.05,
    )
    started = svc.start_operation(
        'alice', 'delete', 'req-renew-ok', sources=[str(folder)]
    )
    op_id = started['operation']['id']

    real_renew = env.store.renew_lease
    err_count = {'n': 0}

    def flaky_renew(*args, **kwargs):
        if err_count['n'] < 2:
            err_count['n'] += 1
            raise ClientError(
                {'Error': {'Code': 'ProvisionedThroughputExceededException'}},
                'UpdateItem',
            )
        return real_renew(*args, **kwargs)

    monkeypatch.setattr(env.store, 'renew_lease', flaky_renew)
    real_unlink = os.unlink

    def slow_unlink(p, *a, **kw):
        time.sleep(0.02)
        return real_unlink(p, *a, **kw)

    monkeypatch.setattr(os, 'unlink', slow_unlink)
    assert svc.run_once() is True
    done = env.store.to_public(env.store.get_operation('alice', op_id))
    assert done['state'] == 'done'
    assert err_count['n'] == 2

    # 2. Persistent renewal failure stops worker cleanly before lease expiry without marking failed
    folder2 = env.alice_home / 'renew_persist'
    folder2.mkdir()
    for i in range(80):
        (folder2 / f'g_{i}.txt').write_text('y')

    svc2 = FileOperationsService(
        env.context,
        env.store,
        replica_id='r-persist',
        clock=env.clock,
        lease_seconds=1,
        lease_renew_seconds=0.05,
    )
    started2 = svc2.start_operation(
        'alice', 'delete', 'req-renew-persist', sources=[str(folder2)]
    )
    op2_id = started2['operation']['id']

    def always_fail_renew(*_args, **_kwargs):
        raise ClientError({'Error': {'Code': 'InternalServerError'}}, 'UpdateItem')

    monkeypatch.setattr(env.store, 'renew_lease', always_fail_renew)
    assert svc2.run_once() is True
    op2 = env.store.get_operation('alice', op2_id)
    # Must NOT have marked failed — remains running until lease expires for another replica to resume
    assert op2['state'] == 'running'
    assert len(list(folder2.iterdir())) > 0


def test_create_operation_atomic_transaction_cleans_chunks_on_failure(env, monkeypatch):
    f1 = env.alice_home / 'atomic.txt'
    f1.write_text('a')

    def fail_tx(*_args, **_kwargs):
        raise ClientError(
            {
                'Error': {'Code': 'TransactionCanceledException'},
                'CancellationReasons': [
                    {'Code': 'None'},
                    {'Code': 'ConditionalCheckFailed'},
                    {'Code': 'None'},
                ],
            },
            'TransactWriteItems',
        )

    monkeypatch.setattr(env.table, 'transact_write_items', fail_tx)
    with pytest.raises(ClientError):
        env.service.start_operation('alice', 'delete', 'req-tx-fail', sources=[str(f1)])

    # Zero orphan op:, req:, !queue, or opdata: rows left behind
    assert env.table.rows == {}


def test_list_trash_backfills_missing_record_with_full_retention(env):
    f1 = env.alice_home / 'backfill.txt'
    f1.write_text('recover-me')
    res = env.service.trash_files('alice', [str(f1)])
    eid = res['trashed'][0]['id']

    # Delete DynamoDB trash record to simulate interrupted write
    env.store.delete_trash_entry('alice', eid)
    assert env.store.get_trash_entry('alice', eid) is None

    env.clock.advance(2 * DAY)
    listed = env.service.list_trash('alice')['entries']
    assert [i['id'] for i in listed] == [eid]
    rec = env.store.get_trash_entry('alice', eid)
    assert rec is not None
    assert rec['empties_at'] >= env.clock() + TRASH_RETENTION_SECONDS


def test_protected_paths_refused_across_delete_move_copy_archive_and_trash(env):
    ssh_dir = env.alice_home / '.ssh'
    ssh_dir.mkdir(exist_ok=True)
    ssh_key = ssh_dir / 'id_ed25519'
    ssh_key.write_text('private-key')
    home_docs = env.alice_home / 'Documents'
    home_docs.mkdir(exist_ok=True)
    nested_docs = env.alice_home / 'project' / 'Documents'
    nested_docs.mkdir(parents=True, exist_ok=True)
    (nested_docs / 'notes.txt').write_text('cleanable')
    dst = env.alice_home / 'safe_dst'
    dst.mkdir()

    protected = [
        '/',
        str(env.mount),
        str(env.mount / 'home'),
        str(env.alice_home),
        str(ssh_dir),
        str(ssh_key),
        str(home_docs),
    ]
    for idx, p in enumerate(protected):
        for kind in ('delete', 'move', 'copy', 'archive'):
            kwargs = {'sources': [p]}
            if kind in ('move', 'copy'):
                kwargs['destination'] = str(dst)
            with pytest.raises(exceptions.SocaException):
                env.service.start_operation(
                    'alice', kind, f'prot-{kind}-{idx}', **kwargs
                )
        trash_res = env.service.trash_files('alice', [p])
        assert trash_res['trashed'] == []
        assert len(trash_res['refused']) == 1

    # Nested project/Documents is NOT protected and can be cleaned
    nested_op = env.service.start_operation(
        'alice', 'delete', 'req-nested-docs', sources=[str(nested_docs)]
    )
    assert env.service.run_once() is True
    assert (
        env.store.get_operation('alice', nested_op['operation']['id'])['state']
        == 'done'
    )
    assert not nested_docs.exists()


def test_overlapping_operations_serialize_in_strict_order_and_vanished_copy_fails(
    env, monkeypatch
):
    parent = env.alice_home / 'tree'
    child = parent / 'sub'
    child.mkdir(parents=True)
    f_sub = child / 'data.txt'
    f_sub.write_text('hello')
    other = env.alice_home / 'unrelated.txt'
    other.write_text('independent')
    dst = env.alice_home / 'out'
    dst.mkdir()

    # Force second operation to have a lexicographically SMALLER op_id than the first
    real_uuid4 = file_operations.uuid.uuid4
    forced_ids = iter(
        ['zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', '00000000000000000000000000000001']
    )

    def next_uuid():
        try:
            return SimpleNamespace(hex=next(forced_ids))
        except StopIteration:
            return real_uuid4()

    monkeypatch.setattr(file_operations.uuid, 'uuid4', next_uuid)

    op1 = env.service.start_operation(
        'alice', 'copy', 'req-ord-1', sources=[str(parent)], destination=str(dst)
    )['operation']['id']
    env.service.start_operation('alice', 'delete', 'req-ord-2', sources=[str(f_sub)])
    op3 = env.service.start_operation(
        'alice', 'delete', 'req-ord-3', sources=[str(other)]
    )['operation']['id']

    # First claim MUST be op1 (strict submission order even though op2 has smaller UUID)
    c1 = env.service._claim_next()
    assert c1['id'] == op1
    # While op1 is running on `parent`, op2 on descendant `f_sub` MUST NOT run,
    # while non-overlapping op3 CAN run concurrently!
    c2 = env.service._claim_next()
    assert c2['id'] == op3
    assert env.service._claim_next() is None

    # Vanished source before copy runs MUST be reported as a failure, never silently done
    vanish = env.alice_home / 'vanish.txt'
    vanish.write_text('soon-gone')
    v_op = env.service.start_operation(
        'alice', 'copy', 'req-vanish', sources=[str(vanish)], destination=str(dst)
    )['operation']['id']
    vanish.unlink()
    # Complete c1 and c2 so v_op can run (or claim v_op directly on another dst)
    env.store.complete_operation(
        'alice', op1, c1['owner'], 'done', env.clock(), c1['payload']
    )
    env.store.remove_queue_entry(c1['payload']['queue_record'])
    env.store.complete_operation(
        'alice', op3, c2['owner'], 'done', env.clock(), c2['payload']
    )
    env.store.remove_queue_entry(c2['payload']['queue_record'])
    # Run op2 then v_op
    assert env.service.run_once() is True
    assert env.service.run_once() is True
    v_done = env.store.to_public(env.store.get_operation('alice', v_op))
    assert v_done['state'] == 'failed'
    assert v_done['failures_count'] == 1


def test_no_overwrite_move_works_with_default_and_fallback_path(env, monkeypatch):
    # Test both default path and forced fallback path (_LIBC_RENAMEAT2 = None)
    for label, force_fallback in (('default', False), ('fallback', True)):
        if force_fallback:
            monkeypatch.setattr(file_operations, '_LIBC_RENAMEAT2', None)
        d = env.alice_home / f'norep_{label}'
        d.mkdir()
        src = d / 'src.txt'
        existing = d / 'dst.txt'
        src.write_text('new')
        existing.write_text('keep')
        fd = os.open(str(d), os.O_RDONLY)
        try:
            with pytest.raises(FileExistsError):
                file_operations._rename_no_replace(fd, 'src.txt', fd, 'dst.txt')
            assert existing.read_text() == 'keep'
            assert src.read_text() == 'new'

            # Non-colliding move succeeds
            file_operations._rename_no_replace(fd, 'src.txt', fd, 'fresh.txt')
            assert not src.exists()
            assert (d / 'fresh.txt').read_text() == 'new'

            # Symlink non-colliding and colliding
            slink = d / 'link_a'
            os.symlink('fresh.txt', slink)
            with pytest.raises(FileExistsError):
                file_operations._rename_no_replace(fd, 'link_a', fd, 'dst.txt')
            assert os.path.islink(slink)
            file_operations._rename_no_replace(fd, 'link_a', fd, 'link_b')
            assert not os.path.lexists(slink)
            assert os.readlink(d / 'link_b') == 'fresh.txt'
        finally:
            os.close(fd)


def test_concurrent_restore_and_empty_claim_atomically_and_restore_symlinks(env):
    # 1. Symlink trash and restore preserves exact target without following
    link_target = env.alice_home / 'real_target.txt'
    link_target.write_text('target-data')
    slink = env.alice_home / 'rel_link'
    os.symlink('real_target.txt', slink)
    trashed_link = env.service.trash_files('alice', [str(slink)])
    link_id = trashed_link['trashed'][0]['id']
    assert not os.path.lexists(slink)
    restored_link = env.service.restore_trash('alice', [link_id])
    assert len(restored_link['restored']) == 1
    assert os.path.islink(slink)
    assert os.readlink(slink) == 'real_target.txt'
    assert link_target.read_text() == 'target-data'

    # 2. Active claim prevents empty_trash from deleting metadata or payload
    victim = env.alice_home / 'race_item.txt'
    victim.write_text('survive-race')
    res = env.service.trash_files('alice', [str(victim)])
    eid = res['trashed'][0]['id']
    trash_dir = env.alice_home / TRASH_DIR_NAME
    trash_fd = os.open(str(trash_dir), os.O_RDONLY)
    try:
        claim_name = file_operations._claim_trash_entry(trash_fd, eid, 'restore')
        assert claim_name is not None
        # Second claim on same entry loses
        assert file_operations._claim_trash_entry(trash_fd, eid, 'empty') is None

        # Empty trash while restore holds claim must leave .json and claimed payload intact
        env.service.start_operation('alice', 'empty_trash', 'req-race-empty', ids=[eid])
        assert env.service.run_once() is True
        assert (trash_dir / claim_name / 'race_item.txt').read_text() == 'survive-race'
        assert (trash_dir / f'{eid}.json').exists()

        # Unclaim and verify restore succeeds cleanly
        file_operations._unclaim_trash_entry(trash_fd, claim_name, eid)
    finally:
        os.close(trash_fd)

    restored = env.service.restore_trash('alice', [eid])
    assert len(restored['restored']) == 1
    assert victim.read_text() == 'survive-race'


def test_open_parent_dir_propagates_body_exception_cleanly(env):
    target = env.alice_home / 'some_file.txt'
    target.write_text('hi')
    with pytest.raises(ValueError, match='body-boom'):
        with file_operations._open_parent_dir(str(target), env.service._mounts()):
            raise ValueError('body-boom')


def test_per_claim_cancel_isolation_and_heartbeat_watchdog(env):
    # Stale claim pop does not remove active claim's cancel event
    f1 = env.alice_home / 'cancel_iso.txt'
    f1.write_text('x')
    op_id = env.service.start_operation(
        'alice', 'delete', 'req-cancel-iso', sources=[str(f1)]
    )['operation']['id']
    claimed = env.service._claim_next()
    assert claimed is not None
    ev_old = threading.Event()
    ev_new = threading.Event()
    env.service._cancel_events[op_id] = {'r1:old': ev_old, 'r1:new': ev_new}
    env.service._cancel_events[op_id].pop('r1:old', None)
    assert 'r1:new' in env.service._cancel_events[op_id]
    env.service.cancel_operation('alice', op_id)
    assert ev_new.is_set() and not ev_old.is_set()

    # Worker child self-stops when parent stops sending heartbeat pings
    identity = env.service._identity('alice')
    flag_file = env.base / 'hb_stopped.txt'

    def wait_for_cancel():
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if identity.cancel_requested():
                flag_file.write_text('cancelled')
                return 'stopped'
            time.sleep(0.02)
        return 'timed_out'

    # Normal run with heartbeat_timeout succeeds while parent pings
    assert identity.run(lambda: 'ok', timeout=5, heartbeat_timeout=1.0) == 'ok'

    # Stalled parent stops pinging -> child self-cancels before heartbeat_timeout elapses
    stalled = {'once': False}

    def stall_parent_loop():
        if not stalled['once']:
            stalled['once'] = True
            time.sleep(0.5)
        return False

    res = identity.run(
        wait_for_cancel,
        timeout=5,
        is_cancelled=stall_parent_loop,
        poll_interval=0.05,
        heartbeat_timeout=0.25,
    )
    assert res == 'stopped'
    assert flag_file.read_text() == 'cancelled'


def test_trash_fifo_json_transient_account_error_and_repeat_empty(env):
    # 1. FIFO at <id>.json does not hang list_trash or empty_trash
    trash_dir = env.alice_home / TRASH_DIR_NAME
    trash_dir.mkdir(parents=True, exist_ok=True)
    fifo_id = 'a' * 32
    os.mkfifo(trash_dir / f'{fifo_id}.json')
    (trash_dir / fifo_id).mkdir()
    started_t = time.monotonic()
    listed = env.service.list_trash('alice')['entries']
    assert time.monotonic() - started_t < 2.0
    assert listed == []

    # 2. Transient account lookup error keeps queued work queued without consuming attempt
    f1 = env.alice_home / 'transient_acct.txt'
    f1.write_text('keep')
    op_res = env.service.start_operation(
        'alice', 'delete', 'req-acct-err', sources=[str(f1)]
    )
    op_id = op_res['operation']['id']

    orig_get_user = env.context.accounts.get_user
    env.context.accounts.get_user = lambda _u: (_ for _ in ()).throw(
        RuntimeError('directory temporarily unavailable')
    )
    try:
        assert env.service._claim_next() is None
    finally:
        env.context.accounts.get_user = orig_get_user

    op = env.store.get_operation('alice', op_id)
    assert op['state'] == 'queued'
    assert op['attempts'] == 0
    assert env.service.run_once() is True
    assert env.store.get_operation('alice', op_id)['state'] == 'done'

    # 3. Repeated empty_trash on already-removed ID completes cleanly with zero failures
    gone_id = 'b' * 32
    rep = env.service.start_operation(
        'alice', 'empty_trash', 'req-repeat-empty', ids=[gone_id]
    )
    assert env.service.run_once() is True
    rep_done = env.store.to_public(
        env.store.get_operation('alice', rep['operation']['id'])
    )
    assert rep_done['state'] == 'done'
    assert rep_done['failures_count'] == 0


def test_auto_sweep_refuses_clock_disagreement_with_db_or_filesystem(env):
    real_now = int(time.time())
    start_now = real_now - 8 * DAY
    env.clock.now = start_now

    f1 = env.alice_home / 'clock_safe.txt'
    f1.write_text('do-not-sweep-on-skew')
    res = env.service.trash_files('alice', [str(f1)])
    eid = res['trashed'][0]['id']
    trash_dir = env.alice_home / TRASH_DIR_NAME
    os.utime(trash_dir / f'{eid}.json', (start_now, start_now))

    # Case 1: Local clock jumped +10 days ahead while DynamoDB Date header stays at real_now
    env.table.server_clock = lambda: real_now
    env.clock.now = real_now + 10 * DAY
    env.service.start_operation(
        'alice', 'empty_trash', 'req-skew-db', ids=[eid], auto_sweep=True
    )
    assert env.service.run_once() is True
    assert (trash_dir / eid / 'clock_safe.txt').exists()

    # Case 2: Both local and DB clocks claim +10 days ahead, but filesystem probe is real_now
    env.table.server_clock = env.clock
    env.service.start_operation(
        'alice', 'empty_trash', 'req-skew-fs', ids=[eid], auto_sweep=True
    )
    assert env.service.run_once() is True
    assert (trash_dir / eid / 'clock_safe.txt').exists()

    # Case 3: Clocks agree with real_now, but .json mtime is only 1 day old -> kept
    env.clock.now = real_now
    os.utime(trash_dir / f'{eid}.json', (real_now - DAY, real_now - DAY))
    env.service.start_operation(
        'alice', 'empty_trash', 'req-fresh-mtime', ids=[eid], auto_sweep=True
    )
    assert env.service.run_once() is True
    assert (trash_dir / eid / 'clock_safe.txt').exists()


def test_non_utf8_filename_safe_in_archive_list_and_trash(env):
    # Surrogate-escaped bytes represent non-UTF-8 POSIX filenames
    weird_name = 'bad_\udcff_name.txt'
    weird_path = os.path.join(str(env.alice_home), weird_name)
    try:
        with open(weird_path, 'wb') as handle:
            handle.write(b'binary-name-data')
    except OSError:
        pytest.skip('Host filesystem rejects non-UTF-8 filenames')

    started = env.service.start_operation(
        'alice', 'archive', 'req-non-utf8', sources=[weird_path]
    )
    assert env.service.run_once() is True
    listed = env.service.list_operations('alice')
    json.dumps(listed, ensure_ascii=False).encode('utf-8')
    op = env.store.to_public(
        env.store.get_operation('alice', started['operation']['id'])
    )
    assert op['state'] == 'done'
    assert op['download_path'] is not None

    trashed = env.service.trash_files('alice', [weird_path])
    json.dumps(trashed, ensure_ascii=False).encode('utf-8')
    listed_trash = env.service.list_trash('alice')
    json.dumps(listed_trash, ensure_ascii=False).encode('utf-8')
    assert len(listed_trash['entries']) == 1

    restored = env.service.restore_trash('alice', [listed_trash['entries'][0]['id']])
    assert not restored['refused']
    with open(weird_path, 'rb') as handle:
        assert handle.read() == b'binary-name-data'


def test_trash_keeps_an_item_whose_rename_worked_but_answered_with_an_error(
    env, monkeypatch
):
    target = env.alice_home / 'moved_anyway.txt'
    target.write_text('keep me')
    real_rename = os.rename

    def rename_then_error(src, dst, *args, **kwargs):
        real_rename(src, dst, *args, **kwargs)
        if src == 'moved_anyway.txt':
            raise FileNotFoundError(errno.ENOENT, 'No such file or directory')

    monkeypatch.setattr(os, 'rename', rename_then_error)
    result = env.service.trash_files('alice', [str(target)])
    monkeypatch.setattr(os, 'rename', real_rename)
    assert [entry['name'] for entry in result['trashed']] == ['moved_anyway.txt']
    assert not result['refused']
    env.service.restore_trash('alice', [result['trashed'][0]['id']])
    assert target.read_text() == 'keep me'


def test_source_check_sees_a_write_that_cached_attributes_hide(tmp_path, monkeypatch):
    source = tmp_path / 'log.txt'
    source.write_text('first')
    dir_fd = os.open(tmp_path, os.O_RDONLY)
    src_fd = os.open('log.txt', os.O_RDONLY, dir_fd=dir_fd)
    initial = os.fstat(src_fd)
    with open(source, 'a') as handle:
        handle.write(' second')
    real_open, real_fstat, real_lstat = os.open, os.fstat, os.lstat
    fresh = []

    def opening(path, *args, **kwargs):
        if path == 'log.txt':
            fresh.append(True)
        return real_open(path, *args, **kwargs)

    # As over NFS: the old attributes are answered until the file is opened again
    monkeypatch.setattr(os, 'open', opening)
    monkeypatch.setattr(os, 'fstat', lambda fd: real_fstat(fd) if fresh else initial)
    monkeypatch.setattr(
        os, 'lstat', lambda *a, **k: real_lstat(*a, **k) if fresh else initial
    )
    try:
        assert not file_operations._source_unchanged(src_fd, dir_fd, 'log.txt', initial)
    finally:
        monkeypatch.undo()
        os.close(src_fd)
        os.close(dir_fd)


def test_resumed_move_onto_the_same_file_by_another_path_keeps_it(tmp_path):
    source = tmp_path / 'only.txt'
    source.write_text('only copy')
    dir_fd = os.open(tmp_path, os.O_RDONLY)
    try:
        identity = SimpleNamespace(
            report_progress=lambda *_args, **_kwargs: True,
            cancel_requested=lambda: False,
        )
        progress = file_operations._WorkerProgress(identity=identity)
        file_operations._copy_regular_file_fd(
            dir_fd,
            'only.txt',
            str(source),
            os.fstat(dir_fd).st_dev,
            dir_fd,
            'only.txt',
            op_id='0' * 32,
            on_conflict='skip',
            resumed=True,
            progress=progress,
            delete_source=True,
        )
    finally:
        os.close(dir_fd)
    assert source.read_text() == 'only copy'


def test_resumed_copy_of_one_file_removes_its_leftover_part(env):
    source = env.alice_home / 'big.dat'
    source.write_text('all of it')
    destination = env.alice_home / 'out'
    destination.mkdir()
    started = env.service.start_operation(
        'alice',
        'copy',
        'req-leftover',
        sources=[str(source)],
        destination=str(destination),
    )
    op_id = started['operation']['id']
    (destination / f'.idea-copy-{op_id[:8]}-aaaa.tmp').write_text('half')
    claimed = env.service._claim_next()
    claimed['attempts'] = 2
    env.service._execute_operation(claimed)
    assert sorted(item.name for item in destination.iterdir()) == ['big.dat']


def test_every_step_works_through_the_real_aws_library(env, dynamodb):
    resource = boto3.resource(
        'dynamodb',
        region_name='us-east-1',
        aws_access_key_id='testing',
        aws_secret_access_key='testing',
    )
    table = resource.create_table(
        TableName=env.store.get_table_name(),
        AttributeDefinitions=[
            {'AttributeName': key, 'AttributeType': 'S'}
            for key in ('subject', 'record')
        ],
        KeySchema=[
            {'AttributeName': 'subject', 'KeyType': 'HASH'},
            {'AttributeName': 'record', 'KeyType': 'RANGE'},
        ],
        BillingMode='PAY_PER_REQUEST',
    )
    env.store.table = table
    service = env.service
    for name in ('a', 'b', 'c', 'd', 'e'):
        (env.alice_home / f'{name}.txt').write_text(name)

    def path(name):
        return str(env.alice_home / f'{name}.txt')

    def run(kind, request_id, **kwargs):
        started = service.start_operation('alice', kind, request_id, **kwargs)
        assert service.run_once() is True
        op = env.store.get_operation('alice', started['operation']['id'])
        assert op['state'] == 'done', op['payload']
        return started['operation']['id']

    # Trash, with its record in the table, then restore
    trashed = service.trash_files('alice', [path('a'), path('b')])['trashed']
    assert len(env.store.list_trash_records('alice')) == 2
    service.restore_trash('alice', [trashed[0]['id']])
    assert (env.alice_home / 'a.txt').exists()
    assert len(env.store.list_trash_records('alice')) == 1
    run('empty_trash', 'req-aws-empty')
    assert env.store.list_trash_records('alice') == {}

    run('delete', 'req-aws-delete', sources=[path('c')])
    assert not (env.alice_home / 'c.txt').exists()
    done_id = run(
        'copy', 'req-aws-copy', sources=[path('d')], destination=str(env.scratch)
    )
    run('move', 'req-aws-move', sources=[path('e')], destination=str(env.scratch))
    assert sorted(p.name for p in env.scratch.iterdir()) == ['d.txt', 'e.txt']
    run('archive', 'req-aws-archive', sources=[path('d')])

    # The same request again is the same operation
    again = service.start_operation(
        'alice',
        'copy',
        'req-aws-copy',
        sources=[path('d')],
        destination=str(env.scratch),
    )
    assert again['operation']['id'] == done_id

    queued = service.start_operation(
        'alice', 'delete', 'req-aws-cancel', sources=[path('d')]
    )['operation']['id']
    service.cancel_operation('alice', queued)
    assert (env.alice_home / 'd.txt').exists()
    service.dismiss_operation('alice', queued)
    assert queued not in [
        op['id'] for op in service.list_operations('alice')['operations']
    ]

    # The 7-day sweep, whose rows are read back from the table
    service.trash_files('alice', [path('d')])
    assert len(list(env.store.iter_due_trash(env.clock() + 8 * DAY))) == 1


def test_utf8_sanitization_of_operation_and_trash_replies(env):
    surrogate_str = '/data/home/alice/bad_\udcff_file.txt'
    sanitized = file_operations._safe_utf8(surrogate_str)
    sanitized.encode('utf-8')
    assert '\udcff' not in sanitized

    fake_op = {
        'id': '0' * 32,
        'username': 'alice',
        'kind': 'delete',
        'state': 'partial',
        'created_at': NOW,
        'updated_at': NOW,
        'finished_at': NOW,
        'payload': {
            'title': 'Delete bad_\udcff_file.txt',
            'items_done': 0,
            'items_total': 1,
            'bytes_done': 0,
            'bytes_total': 0,
            'failures_count': 1,
            'failures': [{'path': surrogate_str, 'message': 'err_\udcfe'}],
            'message': 'msg_\udcfd',
            'download_path': None,
        },
    }
    pub = env.store.to_public(fake_op)
    json.dumps(pub, ensure_ascii=False).encode('utf-8')


def test_a_copy_does_not_carry_set_user_id(env):
    tool = env.shared / 'tools' / 'run'
    tool.parent.mkdir()
    tool.write_text('#!/bin/sh\n')
    os.chmod(tool, 0o6755)
    os.chmod(tool.parent, 0o3775)
    folder_mode = stat.S_IMODE(os.lstat(tool.parent).st_mode)
    if os.geteuid() == 0:
        os.chown(tool.parent, 65534, 65534)
    env.service.start_operation(
        'alice',
        'copy',
        'req-setuid',
        sources=[str(tool.parent)],
        destination=str(env.alice_home),
    )
    assert env.service.run_once() is True
    copied = env.alice_home / 'tools'
    assert stat.S_IMODE(os.lstat(copied / 'run').st_mode) == 0o755
    assert stat.S_IMODE(os.lstat(copied).st_mode) == folder_mode


def test_a_disabled_accounts_trash_does_not_hold_up_everyone_elses(env, monkeypatch):
    monkeypatch.setattr(file_operations, 'SWEEP_BATCH_SIZE', 2)
    due = env.clock() - DAY

    def put(username, number, at):
        env.store.put_trash_entry(
            username,
            {
                'id': f'{number:032x}',
                'name': 'x',
                'original_path': '/x',
                'kind': 'file',
                'size': 1,
                'trashed_at': at - TRASH_RETENTION_SECONDS,
                'empties_at': at,
            },
        )

    for i in range(20):  # more than one sweep reads, and the oldest
        put('bob', i, due - 100 + i)
    for i in range(3):
        put('alice', 100 + i, due)
    env.context.accounts.get_user('bob').enabled = False

    assert env.service.sweep_due_trash() == 1
    [op] = env.store.list_user_operations('alice')
    assert len(env.store.load_input_items('alice', op['id'], op['payload'])) == 2
    assert env.store.list_user_operations('bob') == []
    # the disabled account's entries stay recorded for when it is enabled again
    assert len(env.store.list_trash_records('bob')) == 20


def test_a_request_names_at_most_the_allowed_number_of_items(env, monkeypatch):
    monkeypatch.setattr(file_operations, 'MAX_REQUEST_ITEMS', 2)
    three = [str(env.alice_home / str(n)) for n in range(3)]
    ids = [f'{n:032x}' for n in range(3)]
    for call in (
        lambda: env.service.trash_files('alice', three),
        lambda: env.service.restore_trash('alice', ids),
        lambda: env.service.start_operation('alice', 'empty_trash', 'r1', ids=ids),
        lambda: env.service.start_operation('alice', 'delete', 'r2', sources=three),
    ):
        with pytest.raises(exceptions.SocaException) as refused:
            call()
        assert 'up to 2 items' in refused.value.message
