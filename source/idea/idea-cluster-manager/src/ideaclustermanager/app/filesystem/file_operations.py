"""Background file operations and Trash with per-user identity isolation."""

from contextlib import contextmanager
import ctypes
from email.utils import parsedate_to_datetime
import errno
import hashlib
import json
import math
import os
import re
import secrets
import stat
import sys
import threading
import time
import uuid
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from zipfile import ZIP_DEFLATED, ZipFile

import arrow
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from ideadatamodel import errorcodes, exceptions
from ideasdk.filesystem.filesystem_helper import (
    FileSystemHelper,
    GENERATED_ARCHIVE_NAME,
    RESTRICTED_ROOT_FOLDERS,
)
from ideasdk.filesystem.user_identity import (
    IdentityWorkerCancelled,
    IdentityWorkerCrashed,
    UserIdentity,
    os_refusal,
)
from ideasdk.utils import Utils

# System partition keys in the file-operations table
QUEUE_SUBJECT = '!queue'
TRASH_DUE_SUBJECT = '!trash-due'

TRASH_DIR_NAME = '.idea-trash'
TRASH_RETENTION_DAYS = 7
TRASH_RETENTION_SECONDS = TRASH_RETENTION_DAYS * 86400
TRASH_ID_RE = re.compile(r'^[0-9a-f]{32}$')
CLAIM_PREFIX = '.claiming.'
CLAIM_DIR_RE = re.compile(
    r'^\.claiming\.([0-9a-f]{32})\.(restore|empty)\.[0-9a-f]{8,32}$'
)
CLAIM_STALE_SECONDS = 120
MAX_TRASH_JSON_BYTES = 65536
# 2020-01-01T00:00:00Z: an earlier wall clock makes no sense for trash expiration
MIN_VALID_EPOCH = 1_577_836_800
MAX_CLOCK_SKEW_SECONDS = 300

MAX_RUNNING_PER_USER = 2
MAX_WORKERS_PER_REPLICA = 4
MAX_WAITING_PER_USER = 20
MAX_FAILURES = 50
MAX_FAILURE_PATH_CHARS = 512
MAX_FAILURE_MSG_CHARS = 512
MAX_TITLE_CHARS = 256
MAX_OVERLAP_PATHS = 200
MAX_CHUNK_BYTES = 200_000
MAX_ATTEMPTS = 3
SWEEP_BATCH_SIZE = 500
MAX_REQUEST_ITEMS = 25_000
MAX_WALK_DEPTH = 256
# a copied folder keeps its group and sticky bits, which shared folders rely on
COPIED_DIR_MODE = 0o3777
MAX_CONFLICT_ATTEMPTS = 1000

LEASE_SECONDS = 30
LEASE_RENEW_SECONDS = 10
PROGRESS_FLUSH_SECONDS = 2.0
WORKER_POLL_SECONDS = 1.0
ACCOUNT_CHECK_SECONDS = 5.0
SWEEP_INTERVAL_SECONDS = 300
FINISHED_VISIBLE_SECONDS = 24 * 3600
FINISHED_TTL_SECONDS = 7 * 86400
ACTIVE_TTL_SECONDS = 30 * 86400
REQUEST_TTL_SECONDS = 7 * 86400
TRASH_RECORD_TTL_SECONDS = 365 * 86400

OPERATION_KINDS = frozenset({'delete', 'empty_trash', 'move', 'copy', 'archive'})
ACTIVE_STATES = frozenset({'queued', 'running', 'cancelling'})
TERMINAL_STATES = frozenset({'done', 'partial', 'failed', 'cancelled'})
CONFLICT_MODES = frozenset({'skip', 'rename'})

HOME_PROTECTED_NAMES = frozenset(
    {
        'storage-root',
        'Desktop',
        'Downloads',
        'Public',
        'Music',
        'Pictures',
        'Videos',
        'Documents',
    }
)

# Pass through intermediate directories with search permission rather than read.
THROUGH = getattr(os, 'O_PATH', getattr(os, 'O_SEARCH', os.O_RDONLY))
DIR_READ_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
DIR_THROUGH_FLAGS = THROUGH | os.O_DIRECTORY | os.O_NOFOLLOW

# Linux renameat2 RENAME_NOREPLACE flag (via stdlib ctypes, no external dependency)
_RENAME_NOREPLACE = 1
_LIBC_RENAMEAT2 = None
if sys.platform.startswith('linux'):
    try:
        _libc = ctypes.CDLL(None, use_errno=True)
        _fn = getattr(_libc, 'renameat2', None)
        if _fn is not None:
            _fn.argtypes = [
                ctypes.c_int,
                ctypes.c_char_p,
                ctypes.c_int,
                ctypes.c_char_p,
                ctypes.c_uint,
            ]
            _fn.restype = ctypes.c_int
            _LIBC_RENAMEAT2 = _fn
    except OSError:
        _LIBC_RENAMEAT2 = None


class TrashInvalidError(Exception):
    """Raised when the user's trash directory is missing, linked, or not owned by them."""


def _safe_utf8(value: Any) -> str:
    """Return a valid UTF-8 string, replacing surrogate-escaped filesystem bytes."""
    if not isinstance(value, str):
        value = '' if value is None else str(value)
    try:
        value.encode('utf-8')
        return value
    except UnicodeEncodeError:
        return value.encode('utf-8', errors='surrogateescape').decode(
            'utf-8', errors='replace'
        )


def _truncate_path(path: Any, limit: int = MAX_FAILURE_PATH_CHARS) -> str:
    clean = _safe_utf8(path)
    if len(clean) <= limit:
        return clean
    return '...' + clean[-(limit - 3) :]


def _truncate_text(text: Any, limit: int = MAX_FAILURE_MSG_CHARS) -> str:
    clean = _safe_utf8(text)
    if len(clean) <= limit:
        return clean
    return clean[: limit - 3] + '...'


def _is_valid_epoch(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
        and value >= MIN_VALID_EPOCH
    )


def _safe_basename(name: Any) -> bool:
    return (
        isinstance(name, str)
        and bool(name)
        and name not in ('.', '..')
        and '/' not in name
        and '\x00' not in name
    )


def _request_key(request_id: str) -> str:
    digest = hashlib.sha256(_safe_utf8(request_id).encode('utf-8')).hexdigest()
    return f'req:{digest}'


def _plain_error(exc: BaseException) -> str:
    if isinstance(exc, IdentityWorkerCrashed):
        return 'Operation stopped unexpectedly.'
    if isinstance(exc, exceptions.SocaException):
        return exc.message or 'Operation refused.'
    if isinstance(exc, PermissionError):
        return 'Permission denied.'
    if isinstance(exc, FileNotFoundError):
        return 'Item not found.'
    if isinstance(exc, OSError):
        refusal = os_refusal(exc)
        if refusal is not None:
            return refusal.message
        if exc.errno == errno.ELOOP:
            return 'Refused symbolic link.'
        if exc.errno == errno.EXDEV:
            return 'Item is on another file system.'
        if exc.errno == errno.ENOTEMPTY:
            return 'Folder is not empty.'
        if exc.errno == errno.ENOTDIR:
            return 'Not a folder.'
        if exc.errno == errno.EISDIR:
            return 'Item is a folder.'
        if exc.errno == errno.EEXIST:
            return 'Destination already exists.'
        return exc.strerror or 'File system error.'
    return 'Unexpected error.'


def _chunk_size(file_size: int) -> int:
    if file_size < 1024 * 1024:
        return 64 * 1024
    if file_size < 10 * 1024 * 1024:
        return 256 * 1024
    if file_size < 100 * 1024 * 1024:
        return 1024 * 1024
    return 4 * 1024 * 1024


def _configured_mounts(context) -> List[str]:
    mounts = set()
    config = context.config()
    data_mount = config.get_string('shared-storage.data.mount_dir', default='/data')
    if data_mount:
        mounts.add(os.path.normpath(data_mount))
    shared = config.get_config('shared-storage', default={}) or {}
    if isinstance(shared, dict):
        for entry in shared.values():
            if isinstance(entry, dict):
                mount_dir = entry.get('mount_dir')
                if isinstance(mount_dir, str) and mount_dir:
                    mounts.add(os.path.normpath(mount_dir))
    return sorted(mounts, key=len, reverse=True)


def _in_system_folder(path: str, mounts: List[str]) -> bool:
    for mount in mounts:
        if path == mount or path.startswith(mount + '/'):
            return False
    parts = path.split('/')
    return len(parts) > 1 and parts[1] in RESTRICTED_ROOT_FOLDERS


def _ancestors_of(path: str) -> set:
    result = {'/'}
    cur = os.path.normpath(path)
    while cur and cur != '/':
        result.add(cur)
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return result


def _is_protected_path(path: str, home: str, mounts: List[str]) -> bool:
    norm = os.path.normpath(path)
    norm_home = os.path.normpath(home)
    if norm == '/' or _in_system_folder(norm, mounts):
        return True
    protected_exact = _ancestors_of(norm_home)
    for mount in mounts:
        protected_exact.update(_ancestors_of(mount))
    if norm in protected_exact:
        return True
    parts = [p for p in norm.split('/') if p]
    if '.ssh' in parts:
        return True
    name = os.path.basename(norm)
    parent = os.path.dirname(norm)
    if parent == norm_home and name in HOME_PROTECTED_NAMES:
        return True
    if parent == '/' and name in RESTRICTED_ROOT_FOLDERS:
        return True
    return False


def _is_in_trash(path: str, home: str) -> bool:
    trash = os.path.join(os.path.normpath(home), TRASH_DIR_NAME)
    return path == trash or path.startswith(trash + '/')


def _validate_abs_path(raw_path: Any) -> str:
    if not isinstance(raw_path, str) or not raw_path or '\x00' in raw_path:
        raise exceptions.invalid_params('Path must be an absolute path.')
    if not raw_path.startswith('/') or '..' in raw_path.split('/'):
        raise exceptions.unauthorized_access()
    return os.path.normpath('/' + raw_path.lstrip('/'))


def _paths_overlap(path_a: str, path_b: str) -> bool:
    return (
        path_a == path_b
        or path_a.startswith(path_b + '/')
        or path_b.startswith(path_a + '/')
    )


def _collapse_overlap_paths(
    paths: List[str], limit: int = MAX_OVERLAP_PATHS
) -> List[str]:
    """Produce a compact ancestor cover whose overlaps conservatively include every path."""
    cleaned = sorted({os.path.normpath(p) for p in paths if p})
    minimal: List[str] = []
    for p in cleaned:
        if minimal and _paths_overlap(p, minimal[-1]):
            continue
        minimal.append(p)
    while len(minimal) > limit:
        parents: Dict[str, List[str]] = {}
        for p in minimal:
            parent = os.path.dirname(p) or '/'
            parents.setdefault(parent, []).append(p)
        # Collapse the parent group with the most children first
        best_parent = max(parents, key=lambda k: (len(parents[k]), k.count('/')))
        if len(parents[best_parent]) <= 1:
            # All remaining paths have unique parents; lift the deepest one to its parent
            deepest = max(minimal, key=lambda k: k.count('/'))
            best_parent = os.path.dirname(deepest) or '/'
            if best_parent == deepest:
                break
        next_set = {
            best_parent if (p == best_parent or p.startswith(best_parent + '/')) else p
            for p in minimal
        }
        minimal = []
        for p in sorted(next_set):
            if minimal and _paths_overlap(p, minimal[-1]):
                continue
            minimal.append(p)
    return minimal


def _matches_recorded_source(
    info: os.stat_result, src: Dict[str, Any], check_ctime: bool = True
) -> bool:
    """Compare a live stat result against the identity recorded at request time."""
    if int(info.st_ino) != int(src['ino']):
        return False
    mode_type = stat.S_IFMT(info.st_mode)
    if 'mode_type' in src:
        if mode_type != int(src['mode_type']):
            return False
    else:
        if stat.S_ISDIR(info.st_mode) != bool(src.get('is_dir')):
            return False
        if stat.S_ISLNK(info.st_mode) != bool(src.get('is_link')):
            return False
    if check_ctime and not stat.S_ISDIR(info.st_mode) and 'ctime_ns' in src:
        if int(info.st_ctime_ns) != int(src['ctime_ns']):
            return False
    return True


def _open_dir_fd(folder: str, trusted_roots: List[str], readable: bool = True) -> int:
    """
    Open a directory strictly by walking components with O_NOFOLLOW from a trusted
    configured mount point (or '/' if outside mounts). Never follows symlinks below
    the trusted mount root.
    """
    folder = os.path.normpath(folder)
    root = '/'
    trusted = False
    for mount in trusted_roots:
        if folder == mount or folder.startswith(mount + '/'):
            root = mount
            trusted = True
            break
    relative = os.path.relpath(folder, root)
    components = [] if relative == '.' else relative.split(os.sep)
    final_flag = DIR_READ_FLAGS if readable else DIR_THROUGH_FLAGS
    flags = [DIR_THROUGH_FLAGS] * len(components)
    flags.append(final_flag)
    root_flag = flags[0] & ~os.O_NOFOLLOW if trusted else flags[0]
    try:
        fd = os.open(root, root_flag)
    except PermissionError:
        if not readable:
            raise
        fd = os.open(
            root,
            (DIR_THROUGH_FLAGS & ~os.O_NOFOLLOW) if trusted else DIR_THROUGH_FLAGS,
        )
    try:
        for component, mode in zip(components, flags[1:]):
            child = os.open(component, mode, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def open_directory_no_follow(
    folder: str, trusted_roots: List[str], readable: bool = True
):
    fd = _open_dir_fd(folder, trusted_roots, readable=readable)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _open_parent_dir(path: str, trusted_roots: List[str], readable: bool = False):
    parent = os.path.dirname(path) or '/'
    try:
        fd = _open_dir_fd(parent, trusted_roots, readable=True)
    except PermissionError:
        if readable:
            raise
        fd = _open_dir_fd(parent, trusted_roots, readable=False)
    try:
        yield fd
    finally:
        os.close(fd)


def _open_trash_dir(
    home: str, uid: int, trusted_roots: List[str], create: bool = False
) -> Optional[int]:
    """
    Open and verify ~/.idea-trash as a real 0700 directory owned by uid on the same
    file system as home. Never follows a symlink.
    """
    norm_home = os.path.normpath(home)
    with open_directory_no_follow(norm_home, trusted_roots, readable=True) as home_fd:
        home_info = os.fstat(home_fd)
        try:
            trash_fd = os.open(TRASH_DIR_NAME, DIR_READ_FLAGS, dir_fd=home_fd)
        except FileNotFoundError:
            if not create:
                return None
            try:
                os.mkdir(TRASH_DIR_NAME, 0o700, dir_fd=home_fd)
            except FileExistsError:
                pass
            try:
                trash_fd = os.open(TRASH_DIR_NAME, DIR_READ_FLAGS, dir_fd=home_fd)
            except OSError as exc:
                raise TrashInvalidError(
                    'Trash folder is not a valid directory.'
                ) from exc
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise TrashInvalidError(
                    'Trash folder is not a valid directory.'
                ) from exc
            raise
        try:
            trash_info = os.fstat(trash_fd)
            if not stat.S_ISDIR(trash_info.st_mode):
                raise TrashInvalidError('Trash folder is not a directory.')
            if trash_info.st_uid != uid:
                raise TrashInvalidError('Trash folder is not owned by this account.')
            if trash_info.st_dev != home_info.st_dev:
                raise TrashInvalidError('Trash folder is on another file system.')
            if create and stat.S_IMODE(trash_info.st_mode) != 0o700:
                os.fchmod(trash_fd, 0o700)
            return trash_fd
        except BaseException:
            os.close(trash_fd)
            raise


def _read_trash_json_with_stat(
    trash_fd: int, entry_id: str
) -> Tuple[Optional[Dict[str, Any]], Optional[os.stat_result]]:
    if not TRASH_ID_RE.match(entry_id):
        return None, None
    filename = f'{entry_id}.json'
    try:
        fd = os.open(
            filename,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=trash_fd,
        )
    except OSError:
        return None, None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_TRASH_JSON_BYTES:
            return None, None
        with os.fdopen(fd, 'rb') as handle:
            fd = -1
            raw = handle.read(MAX_TRASH_JSON_BYTES + 1)
        if len(raw) > MAX_TRASH_JSON_BYTES:
            return None, None
        data = json.loads(raw.decode('utf-8'))
    except (OSError, ValueError, UnicodeDecodeError):
        return None, None
    finally:
        if fd >= 0:
            os.close(fd)
    if not isinstance(data, dict):
        return None, None
    if data.get('id') != entry_id:
        return None, None
    if not _safe_basename(data.get('name')):
        return None, None
    orig = data.get('original_path')
    if (
        not isinstance(orig, str)
        or not orig.startswith('/')
        or '..' in orig.split('/')
        or '\x00' in orig
    ):
        return None, None
    if not isinstance(data.get('is_dir'), bool):
        return None, None
    trashed_at = data.get('trashed_at')
    empties_at = data.get('empties_at')
    if not isinstance(trashed_at, (int, float)) or isinstance(trashed_at, bool):
        return None, None
    if not isinstance(empties_at, (int, float)) or isinstance(empties_at, bool):
        return None, None
    if not math.isfinite(trashed_at) or not math.isfinite(empties_at):
        return None, None
    return data, info


def _read_trash_json(trash_fd: int, entry_id: str) -> Optional[Dict[str, Any]]:
    data, _ = _read_trash_json_with_stat(trash_fd, entry_id)
    return data


def _write_trash_json(trash_fd: int, entry_id: str, entry: Dict[str, Any]) -> None:
    filename = f'{entry_id}.json'
    encoded = json.dumps(entry, separators=(',', ':'), ensure_ascii=True).encode(
        'utf-8'
    )
    fd = os.open(
        filename,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
        dir_fd=trash_fd,
    )
    try:
        view = memoryview(encoded)
        written = 0
        while written < len(encoded):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    finally:
        close_fd = fd
        fd = -1
        os.close(close_fd)


def _probe_fs_time(dir_fd: int) -> Optional[float]:
    """Create and unlink a 0-byte probe file to read the file system's own clock."""
    probe = f'.idea-clock-{secrets.token_hex(6)}.tmp'
    fd = -1
    try:
        fd = os.open(
            probe,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=dir_fd,
        )
        info = os.fstat(fd)
        return float(info.st_mtime)
    except OSError:
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(probe, dir_fd=dir_fd)
        except OSError:
            pass


def _is_dir_empty_fd(dir_fd: int, name: str) -> bool:
    try:
        sub_fd = os.open(name, DIR_READ_FLAGS, dir_fd=dir_fd)
    except OSError:
        return False
    try:
        with os.scandir(sub_fd) as it:
            return next(it, None) is None
    except OSError:
        return False
    finally:
        os.close(sub_fd)


def _has_active_claim(trash_fd: int, entry_id: str) -> bool:
    prefix = f'{CLAIM_PREFIX}{entry_id}.'
    try:
        with os.scandir(trash_fd) as entries:
            for item in entries:
                if item.name.startswith(prefix):
                    return True
    except OSError:
        pass
    return False


def _claim_trash_entry(trash_fd: int, entry_id: str, purpose: str) -> Optional[str]:
    """Atomically claim a trash entry folder by renaming it to a unique claim name."""
    claim_name = f'{CLAIM_PREFIX}{entry_id}.{purpose}.{secrets.token_hex(8)}'
    try:
        _rename_no_replace(trash_fd, entry_id, trash_fd, claim_name)
    except FileNotFoundError:
        return None
    # Refresh claim folder mtime so stale-claim recovery knows it is actively owned
    try:
        os.utime(claim_name, dir_fd=trash_fd, follow_symlinks=False)
    except (OSError, NotImplementedError):
        pass
    return claim_name


def _unclaim_trash_entry(trash_fd: int, claim_name: str, entry_id: str) -> None:
    try:
        _rename_no_replace(trash_fd, claim_name, trash_fd, entry_id)
    except OSError:
        pass


def _recover_stale_claims(
    trash_fd: int, uid: int, stale_seconds: float = CLAIM_STALE_SECONDS
) -> None:
    """Restore abandoned claim folders left by a crashed restore or empty operation."""
    trash_info = os.fstat(trash_fd)
    fs_now = time.time()
    try:
        with os.scandir(trash_fd) as entries:
            candidates = [e.name for e in entries if e.name.startswith(CLAIM_PREFIX)]
    except OSError:
        return
    for claim_name in candidates:
        match = CLAIM_DIR_RE.match(claim_name)
        if not match:
            continue
        entry_id = match.group(1)
        try:
            info = os.lstat(claim_name, dir_fd=trash_fd)
        except OSError:
            continue
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != uid
            or info.st_dev != trash_info.st_dev
        ):
            continue
        if fs_now - info.st_mtime < stale_seconds:
            continue
        has_json = _entry_exists(trash_fd, f'{entry_id}.json')
        if _is_dir_empty_fd(trash_fd, claim_name):
            try:
                os.rmdir(claim_name, dir_fd=trash_fd)
            except OSError:
                continue
            if has_json and not _entry_exists(trash_fd, entry_id):
                try:
                    os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                except OSError:
                    pass
            continue
        if has_json and not _entry_exists(trash_fd, entry_id):
            _unclaim_trash_entry(trash_fd, claim_name, entry_id)


def _restore_candidate(name: str, is_dir: bool, attempt: int) -> str:
    if attempt == 0:
        return name
    suffix = ' (restored)' if attempt == 1 else f' (restored {attempt})'
    if is_dir:
        return f'{name}{suffix}'
    stem, ext = os.path.splitext(name)
    return f'{stem}{suffix}{ext}'


def _conflict_candidate(name: str, is_dir: bool, attempt: int) -> str:
    if attempt == 0:
        return name
    suffix = f' ({attempt})'
    if is_dir:
        return f'{name}{suffix}'
    stem, ext = os.path.splitext(name)
    return f'{stem}{suffix}{ext}'


def _entry_exists(dir_fd: int, name: str) -> bool:
    try:
        os.lstat(name, dir_fd=dir_fd)
        return True
    except FileNotFoundError:
        return False


def _ensure_directory_no_follow(folder: str, trusted_roots: List[str]) -> None:
    """Create missing directories along folder without following symlinks."""
    folder = os.path.normpath(folder)
    root = '/'
    trusted = False
    for mount in trusted_roots:
        if folder == mount or folder.startswith(mount + '/'):
            root = mount
            trusted = True
            break
    relative = os.path.relpath(folder, root)
    components = [] if relative == '.' else relative.split(os.sep)
    fd = os.open(
        root, (DIR_THROUGH_FLAGS & ~os.O_NOFOLLOW) if trusted else DIR_THROUGH_FLAGS
    )
    try:
        for component in components:
            try:
                child = os.open(component, DIR_THROUGH_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                try:
                    os.mkdir(component, 0o755, dir_fd=fd)
                except FileExistsError:
                    pass
                child = os.open(component, DIR_THROUGH_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
    finally:
        os.close(fd)


def _is_self_or_descendant(
    source_path: str,
    source_dev: int,
    source_ino: int,
    dest_path: str,
    trusted_roots: List[str],
) -> bool:
    norm_src = os.path.normpath(source_path)
    norm_dst = os.path.normpath(dest_path)
    if norm_dst == norm_src or norm_dst.startswith(norm_src + '/'):
        return True
    real_src = os.path.realpath(norm_src)
    real_dst = os.path.realpath(norm_dst)
    if real_dst == real_src or real_dst.startswith(real_src + '/'):
        return True
    # Walk destination ancestors by descriptor to catch mounted or aliased paths
    current = norm_dst
    visited = set()
    while True:
        try:
            with open_directory_no_follow(current, trusted_roots, readable=False) as fd:
                info = os.fstat(fd)
                if (info.st_dev, info.st_ino) == (source_dev, source_ino):
                    return True
                key = (info.st_dev, info.st_ino)
                if key in visited:
                    break
                visited.add(key)
        except OSError:
            break
        parent = os.path.dirname(current)
        if not parent or parent == current:
            break
        current = parent
    return False


def _set_times_fd(fd: int, atime_ns: int, mtime_ns: int) -> None:
    try:
        os.utime(fd, ns=(atime_ns, mtime_ns))
    except (OSError, NotImplementedError):
        pass


def _files_bytes_equal_fd(fd_a: int, fd_b: int) -> bool:
    """Compare full byte contents of two open regular files from offset 0."""
    os.lseek(fd_a, 0, os.SEEK_SET)
    os.lseek(fd_b, 0, os.SEEK_SET)
    chunk = 256 * 1024
    while True:
        a = os.read(fd_a, chunk)
        b = os.read(fd_b, chunk)
        if a != b:
            return False
        if not a:
            return True


def _try_renameat2_noreplace(
    src_dir_fd: int, src_name: str, dst_dir_fd: int, dst_name: str
) -> bool:
    """
    Attempt Linux renameat2(..., RENAME_NOREPLACE).
    Returns True if rename succeeded, raises FileExistsError / EXDEV / other OSError,
    or returns False when renameat2 RENAME_NOREPLACE is unsupported (e.g. NFS or macOS).
    """
    if _LIBC_RENAMEAT2 is None:
        return False
    ctypes.set_errno(0)
    rc = _LIBC_RENAMEAT2(
        src_dir_fd,
        os.fsencode(src_name),
        dst_dir_fd,
        os.fsencode(dst_name),
        _RENAME_NOREPLACE,
    )
    if rc == 0:
        return True
    err = ctypes.get_errno()
    if err in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP, errno.ENOTSUP):
        return False
    raise OSError(err, os.strerror(err))


def _rename_no_replace(
    src_dir_fd: int, src_name: str, dst_dir_fd: int, dst_name: str
) -> None:
    """
    Rename a single entry without overwriting an existing destination.
    Uses renameat2(RENAME_NOREPLACE) when supported, else link(follow_symlinks=False)+unlink
    for non-directories, and pre-checked rename for directories.
    """
    if _try_renameat2_noreplace(src_dir_fd, src_name, dst_dir_fd, dst_name):
        return
    info = os.lstat(src_name, dir_fd=src_dir_fd)
    if stat.S_ISLNK(info.st_mode):
        try:
            os.link(
                src_name,
                dst_name,
                src_dir_fd=src_dir_fd,
                dst_dir_fd=dst_dir_fd,
                follow_symlinks=False,
            )
            os.unlink(src_name, dir_fd=src_dir_fd)
            return
        except FileExistsError:
            raise
        except OSError as exc:
            if exc.errno not in (
                errno.EPERM,
                errno.ENOTSUP,
                errno.EOPNOTSUPP,
                errno.EMLINK,
                errno.EACCES,
            ):
                raise
        target = os.readlink(src_name, dir_fd=src_dir_fd)
        os.symlink(target, dst_name, dir_fd=dst_dir_fd)
        try:
            os.utime(
                dst_name,
                ns=(info.st_atime_ns, info.st_mtime_ns),
                dir_fd=dst_dir_fd,
                follow_symlinks=False,
            )
        except (OSError, NotImplementedError):
            pass
        os.unlink(src_name, dir_fd=src_dir_fd)
        return
    if not stat.S_ISDIR(info.st_mode):
        try:
            os.link(
                src_name,
                dst_name,
                src_dir_fd=src_dir_fd,
                dst_dir_fd=dst_dir_fd,
                follow_symlinks=False,
            )
            os.unlink(src_name, dir_fd=src_dir_fd)
            return
        except FileExistsError:
            raise
        except OSError as exc:
            if exc.errno not in (
                errno.EPERM,
                errno.ENOTSUP,
                errno.EOPNOTSUPP,
                errno.EMLINK,
            ):
                raise
    if _entry_exists(dst_dir_fd, dst_name):
        raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), dst_name)
    os.rename(src_name, dst_name, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)


def _move_no_overwrite(
    src_dir_fd: int,
    src_name: str,
    dst_dir_fd: int,
    dst_name: str,
    on_conflict: str,
    is_dir: bool = False,
    candidate_fn: Callable[[str, bool, int], str] = _conflict_candidate,
) -> Optional[str]:
    """
    Move src_name into dst_dir_fd under dst_name without overwriting any existing entry.
    Returns the placed name, or None if skipped.
    """
    for attempt in range(MAX_CONFLICT_ATTEMPTS):
        candidate = candidate_fn(dst_name, is_dir, attempt)
        try:
            _rename_no_replace(src_dir_fd, src_name, dst_dir_fd, candidate)
            return candidate
        except FileExistsError:
            if on_conflict == 'skip':
                return None
            continue
    raise OSError(errno.EEXIST, 'Could not find an unused destination name.')


def _place_no_overwrite(
    tmp_name: str,
    dst_name: str,
    dst_dir_fd: int,
    on_conflict: str,
    is_dir: bool = False,
) -> Optional[str]:
    """
    Place tmp_name at dst_name without overwriting an existing file.
    Returns the placed name, or None if skipped (unlinking tmp_name).
    """
    placed = _move_no_overwrite(
        dst_dir_fd,
        tmp_name,
        dst_dir_fd,
        dst_name,
        on_conflict=on_conflict,
        is_dir=is_dir,
    )
    if placed is None:
        try:
            os.unlink(tmp_name, dir_fd=dst_dir_fd)
        except OSError:
            pass
    return placed


def _build_title(
    kind: str,
    sources: List[str],
    ids: Optional[List[str]] = None,
    empty_all: bool = False,
) -> str:
    if kind == 'empty_trash':
        if empty_all or not ids:
            return 'Empty trash'
        if len(ids) == 1:
            return 'Delete 1 item from trash'
        return f'Delete {len(ids)} items from trash'
    verb = {
        'delete': 'Delete',
        'move': 'Move',
        'copy': 'Copy',
        'archive': 'Archive',
    }[kind]
    if len(sources) == 1:
        name = _safe_utf8(os.path.basename(sources[0].rstrip('/')) or sources[0])
        return _truncate_text(f'{verb} {name}', MAX_TITLE_CHARS)
    return f'{verb} {len(sources)} items'


class _WorkerProgress:
    """Tracks counts and failures inside the forked identity worker and throttles emits."""

    def __init__(
        self,
        identity: UserIdentity,
        items_done: int = 0,
        bytes_done: int = 0,
        failures: Optional[List[Dict[str, str]]] = None,
        failures_count: int = 0,
        skipped_count: int = 0,
        next_source_index: int = 0,
        active_source: Optional[Dict[str, Any]] = None,
        emit_interval: float = 0.5,
    ):
        self.identity = identity
        self.items_done = items_done
        self.bytes_done = bytes_done
        self.failures = [
            {
                'path': _truncate_path(item.get('path', '')),
                'message': _truncate_text(item.get('message', '')),
            }
            for item in list(failures or [])[:MAX_FAILURES]
            if isinstance(item, dict)
        ]
        self.failures_count = failures_count
        self.skipped_count = skipped_count
        self.next_source_index = next_source_index
        self.active_source = (
            dict(active_source) if isinstance(active_source, dict) else None
        )
        self.emit_interval = emit_interval
        self._last_emit = 0.0
        self.cancelled = False

    def check_cancelled(self) -> bool:
        if self.cancelled or self.identity.cancel_requested():
            self.cancelled = True
            return True
        return False

    def add_failure(self, path: str, message: str) -> None:
        self.failures_count += 1
        if len(self.failures) < MAX_FAILURES:
            self.failures.append(
                {
                    'path': _truncate_path(path),
                    'message': _truncate_text(message),
                }
            )
        self.emit(force=False)

    def add_skipped(self, count: int = 1) -> None:
        self.skipped_count += count
        self.emit(force=False)

    def add_done(self, items: int = 1, nbytes: int = 0) -> None:
        self.items_done += items
        self.bytes_done += nbytes
        self.emit(force=False)

    def snapshot(self, extra: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        data: Dict[str, Any] = {
            'items_done': self.items_done,
            'bytes_done': self.bytes_done,
            'failures': self.failures,
            'failures_count': self.failures_count,
            'skipped_count': self.skipped_count,
            'next_source_index': self.next_source_index,
            'active_source': self.active_source,
            'cancelled': self.cancelled,
        }
        if extra:
            data.update(extra)
        return data

    def emit(
        self,
        force: bool = False,
        extra: Optional[Dict[str, Any]] = None,
        wait_ack: bool = False,
    ) -> bool:
        now = time.monotonic()
        if not force and not wait_ack and now - self._last_emit < self.emit_interval:
            return not self.cancelled
        self._last_emit = now
        payload = self.snapshot(extra)
        if wait_ack:
            payload['flush'] = True
        ok = self.identity.report_progress(payload, wait_ack=wait_ack)
        if ok is False:
            self.cancelled = True
            return False
        return True

    def checkpoint(
        self,
        next_source_index: Optional[int] = None,
        active_source: Any = ...,
        sync: bool = True,
    ) -> bool:
        if next_source_index is not None:
            self.next_source_index = next_source_index
        if active_source is not ...:
            self.active_source = (
                dict(active_source) if isinstance(active_source, dict) else None
            )
        if sync:
            return self.emit(force=True, wait_ack=True)
        return self.emit(force=False)


def _delete_tree_fd(
    root_path: str,
    root_fd: int,
    root_dev: int,
    progress: _WorkerProgress,
    on_heartbeat: Optional[Callable[[], None]] = None,
) -> bool:
    """
    Recursively unlink all entries inside root_fd using dir_fd + O_NOFOLLOW.
    Never follows symlinks and never crosses file systems.
    Returns True if the directory is now empty and clean, False if cancelled or any failure occurred.
    """
    # Each frame: [path, fd, scandir_iter, parent_fd, name_in_parent, has_failures, removed_in_pass]
    stack: List[List[Any]] = [
        [root_path, root_fd, os.scandir(root_fd), None, None, False, 0]
    ]
    root_clean = True
    last_hb = time.monotonic()
    try:
        while stack:
            if progress.check_cancelled():
                return False
            if on_heartbeat is not None and time.monotonic() - last_hb >= 5.0:
                last_hb = time.monotonic()
                on_heartbeat()
            frame = stack[-1]
            cur_path, cur_fd, iterator, parent_fd, name_in_parent, has_fail, removed = (
                frame
            )
            try:
                entry = next(iterator)
            except StopIteration:
                iterator.close()
                if parent_fd is None:
                    stack.pop()
                    root_clean = not has_fail
                    return root_clean
                if not has_fail and not progress.check_cancelled():
                    try:
                        os.rmdir(name_in_parent, dir_fd=parent_fd)
                        os.close(cur_fd)
                        stack.pop()
                        progress.add_done(items=1, nbytes=0)
                        stack[-1][6] += 1
                        continue
                    except OSError as exc:
                        if exc.errno == errno.ENOTEMPTY and removed > 0:
                            frame[2] = os.scandir(cur_fd)
                            frame[6] = 0
                            continue
                        progress.add_failure(cur_path, _plain_error(exc))
                        has_fail = True
                os.close(cur_fd)
                stack.pop()
                if has_fail:
                    stack[-1][5] = True
                continue
            except OSError as exc:
                iterator.close()
                progress.add_failure(cur_path, _plain_error(exc))
                if parent_fd is not None:
                    os.close(cur_fd)
                stack.pop()
                if stack:
                    stack[-1][5] = True
                else:
                    return False
                continue

            child_name = entry.name
            child_path = os.path.join(cur_path, child_name)
            try:
                info = os.lstat(child_name, dir_fd=cur_fd)
            except FileNotFoundError:
                continue
            except OSError as exc:
                progress.add_failure(child_path, _plain_error(exc))
                frame[5] = True
                continue

            if info.st_dev != root_dev:
                progress.add_failure(child_path, 'Item is on another file system.')
                frame[5] = True
                continue

            if stat.S_ISDIR(info.st_mode):
                if len(stack) >= MAX_WALK_DEPTH:
                    progress.add_failure(child_path, 'Folder nesting is too deep.')
                    frame[5] = True
                    continue
                try:
                    child_fd = os.open(child_name, DIR_READ_FLAGS, dir_fd=cur_fd)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    progress.add_failure(child_path, _plain_error(exc))
                    frame[5] = True
                    continue
                try:
                    child_info = os.fstat(child_fd)
                    if child_info.st_dev != root_dev:
                        os.close(child_fd)
                        progress.add_failure(
                            child_path, 'Item is on another file system.'
                        )
                        frame[5] = True
                        continue
                    if child_info.st_ino != info.st_ino:
                        os.close(child_fd)
                        progress.add_failure(
                            child_path, 'Item changed during the operation.'
                        )
                        frame[5] = True
                        continue
                    child_iter = os.scandir(child_fd)
                except OSError as exc:
                    os.close(child_fd)
                    progress.add_failure(child_path, _plain_error(exc))
                    frame[5] = True
                    continue
                stack.append(
                    [child_path, child_fd, child_iter, cur_fd, child_name, False, 0]
                )
            else:
                try:
                    os.unlink(child_name, dir_fd=cur_fd)
                    size = info.st_size if stat.S_ISREG(info.st_mode) else 0
                    progress.add_done(items=1, nbytes=size)
                    frame[6] += 1
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    progress.add_failure(child_path, _plain_error(exc))
                    frame[5] = True
        return root_clean
    finally:
        for frame in reversed(stack):
            try:
                frame[2].close()
            except Exception:
                pass
            if frame[3] is not None:
                try:
                    os.close(frame[1])
                except OSError:
                    pass


def _cleanup_stale_temps(dir_fd: int, prefix: str) -> None:
    try:
        with os.scandir(dir_fd) as entries:
            for entry in entries:
                if entry.name.startswith(prefix) and entry.name.endswith('.tmp'):
                    try:
                        os.unlink(entry.name, dir_fd=dir_fd)
                    except OSError:
                        pass
    except OSError:
        pass


def _source_unchanged(
    src_fd: int, src_dir_fd: int, src_name: str, initial: os.stat_result
) -> bool:
    """
    Verify the open source and directory entry did not change during a move. The file is
    opened again first: over NFS an open asks the server, while attributes of a file that
    is already open can be a minute old and miss a write from another host.
    """
    check_fd = os.open(
        src_name,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
        dir_fd=src_dir_fd,
    )
    os.close(check_fd)
    after = os.fstat(src_fd)
    if (
        after.st_size != initial.st_size
        or after.st_mtime_ns != initial.st_mtime_ns
        or after.st_ctime_ns != initial.st_ctime_ns
    ):
        return False
    cur = os.lstat(src_name, dir_fd=src_dir_fd)
    return (
        cur.st_dev == initial.st_dev
        and cur.st_ino == initial.st_ino
        and cur.st_size == initial.st_size
        and cur.st_mtime_ns == initial.st_mtime_ns
        and cur.st_ctime_ns == initial.st_ctime_ns
    )


def _copy_regular_file_fd(
    src_dir_fd: int,
    src_name: str,
    src_path: str,
    root_dev: int,
    dst_dir_fd: int,
    dst_name: str,
    op_id: str,
    on_conflict: str,
    resumed: bool,
    progress: _WorkerProgress,
    after_copy_hook: Optional[Callable[[str, int, str], None]] = None,
    delete_source: bool = False,
    recorded_placed: bool = False,
    recorded_placed_ino: Optional[int] = None,
    on_placed: Optional[Callable[[str, int], None]] = None,
) -> Tuple[bool, Optional[str], int]:
    """
    Copy one regular file to a temp name in dst_dir_fd, fsync, preserve mode and times,
    and place at dst_name without overwriting. When delete_source=True, verifies the
    source did not change before unlinking it.
    Returns (ok, placed_name, expected_size).
    """
    src_fd = -1
    tmp_fd = -1
    tmp_name = None
    try:
        src_fd = os.open(
            src_name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=src_dir_fd,
        )
        sinfo = os.fstat(src_fd)
        if sinfo.st_dev != root_dev:
            progress.add_failure(src_path, 'Item is on another file system.')
            return False, None, 0
        if not stat.S_ISREG(sinfo.st_mode):
            progress.add_failure(src_path, 'Special files cannot be copied.')
            return False, None, 0

        # On resume of an in-progress source, treat an existing destination as ours ONLY when
        # this operation recorded placing it, or size and mtime_ns match AND (before deleting
        # a source) the bytes match.
        if resumed:
            try:
                existing = os.lstat(dst_name, dir_fd=dst_dir_fd)
            except FileNotFoundError:
                existing = None
            if existing is not None and stat.S_ISREG(existing.st_mode):
                is_recorded = recorded_placed and (
                    recorded_placed_ino is None
                    or existing.st_ino == recorded_placed_ino
                )
                # The same inode may be the source itself, reached by another path
                stat_matches = (
                    existing.st_ino != sinfo.st_ino
                    and existing.st_size == sinfo.st_size
                    and existing.st_mtime_ns == sinfo.st_mtime_ns
                )
                if is_recorded or stat_matches:
                    if delete_source:
                        dst_check_fd = -1
                        try:
                            dst_check_fd = os.open(
                                dst_name,
                                os.O_RDONLY
                                | os.O_NOFOLLOW
                                | os.O_NONBLOCK
                                | os.O_CLOEXEC,
                                dir_fd=dst_dir_fd,
                            )
                            dinfo = os.fstat(dst_check_fd)
                            bytes_match = (
                                stat.S_ISREG(dinfo.st_mode)
                                and dinfo.st_size == sinfo.st_size
                                and _files_bytes_equal_fd(src_fd, dst_check_fd)
                            )
                        finally:
                            if dst_check_fd >= 0:
                                close_fd = dst_check_fd
                                dst_check_fd = -1
                                os.close(close_fd)
                        if bytes_match:
                            if progress.check_cancelled():
                                return False, None, 0
                            if not _source_unchanged(
                                src_fd, src_dir_fd, src_name, sinfo
                            ):
                                progress.add_failure(
                                    src_path,
                                    'Changed while it was being moved; the original was kept.',
                                )
                                return False, None, 0
                            os.unlink(src_name, dir_fd=src_dir_fd)
                            return True, dst_name, sinfo.st_size
                        if is_recorded:
                            # This operation placed the destination, and source changed since
                            progress.add_failure(
                                src_path,
                                'Changed while it was being moved; the original was kept.',
                            )
                            return False, None, 0
                        # Different file of same size/mtime: not ours; seek back and apply on_conflict
                        os.lseek(src_fd, 0, os.SEEK_SET)
                    else:
                        return True, dst_name, sinfo.st_size

        if _entry_exists(dst_dir_fd, dst_name) and on_conflict == 'skip':
            progress.add_skipped(1)
            return True, None, 0

        tmp_name = f'.idea-copy-{op_id[:8]}-{secrets.token_hex(4)}.tmp'
        tmp_fd = os.open(
            tmp_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=dst_dir_fd,
        )
        chunk = _chunk_size(sinfo.st_size)
        copied = 0
        while True:
            if progress.check_cancelled():
                return False, None, 0
            data = os.read(src_fd, chunk)
            if not data:
                break
            view = memoryview(data)
            offset = 0
            while offset < len(data):
                offset += os.write(tmp_fd, view[offset:])
            copied += len(data)
            progress.bytes_done += len(data)
            progress.emit(force=False)

        try:
            # the copy belongs to whoever asked for it: never carry set-user-id across
            os.fchmod(tmp_fd, sinfo.st_mode & 0o777)
        except OSError:
            pass
        _set_times_fd(tmp_fd, sinfo.st_atime_ns, sinfo.st_mtime_ns)
        os.fsync(tmp_fd)
        written_info = os.fstat(tmp_fd)
        close_tmp = tmp_fd
        tmp_fd = -1
        os.close(close_tmp)
        if written_info.st_size != copied:
            progress.add_failure(src_path, 'Copied size did not match source.')
            return False, None, 0

        placed = _place_no_overwrite(
            tmp_name, dst_name, dst_dir_fd, on_conflict=on_conflict, is_dir=False
        )
        tmp_name = None
        if placed is None:
            progress.add_skipped(1)
            return True, None, 0
        if on_placed is not None:
            on_placed(placed, int(written_info.st_ino))
        if after_copy_hook is not None:
            after_copy_hook(src_path, dst_dir_fd, placed)
        if delete_source:
            if progress.check_cancelled():
                return False, None, 0
            if not _source_unchanged(src_fd, src_dir_fd, src_name, sinfo):
                progress.add_failure(
                    src_path,
                    'Changed while it was being moved; the original was kept.',
                )
                return False, None, 0
            ver = os.lstat(placed, dir_fd=dst_dir_fd)
            if not stat.S_ISREG(ver.st_mode) or ver.st_size != copied:
                progress.add_failure(
                    src_path, 'Copied file size could not be verified.'
                )
                return False, None, 0
            os.unlink(src_name, dir_fd=src_dir_fd)
        return True, placed, copied
    except FileNotFoundError:
        progress.add_failure(src_path, 'Item vanished during the operation.')
        return False, None, 0
    except OSError as exc:
        progress.add_failure(src_path, _plain_error(exc))
        return False, None, 0
    finally:
        if src_fd >= 0:
            close_src = src_fd
            src_fd = -1
            try:
                os.close(close_src)
            except OSError:
                pass
        if tmp_fd >= 0:
            close_tmp = tmp_fd
            tmp_fd = -1
            try:
                os.close(close_tmp)
            except OSError:
                pass
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=dst_dir_fd)
            except OSError:
                pass


def _copy_symlink_fd(
    src_dir_fd: int,
    src_name: str,
    src_path: str,
    dst_dir_fd: int,
    dst_name: str,
    on_conflict: str,
    resumed: bool,
    progress: _WorkerProgress,
    delete_source: bool = False,
    recorded_placed: bool = False,
    recorded_placed_ino: Optional[int] = None,
    inside_placed_dir: bool = False,
    on_placed: Optional[Callable[[str, int], None]] = None,
) -> Tuple[bool, Optional[str], Optional[str]]:
    """Copy a symlink as a symlink without following it."""
    try:
        sinfo = os.lstat(src_name, dir_fd=src_dir_fd)
        target = os.readlink(src_name, dir_fd=src_dir_fd)
    except FileNotFoundError:
        progress.add_failure(src_path, 'Item vanished during the operation.')
        return False, None, None
    except OSError as exc:
        progress.add_failure(src_path, _plain_error(exc))
        return False, None, None

    if resumed:
        try:
            existing = os.lstat(dst_name, dir_fd=dst_dir_fd)
        except OSError:
            existing = None
        if existing is not None and stat.S_ISLNK(existing.st_mode):
            is_recorded = recorded_placed and (
                recorded_placed_ino is None or existing.st_ino == recorded_placed_ino
            )
            try:
                dst_target = os.readlink(dst_name, dir_fd=dst_dir_fd)
            except OSError:
                dst_target = None
            same_target = dst_target == target
            same_mtime = existing.st_mtime_ns == sinfo.st_mtime_ns
            if is_recorded or (same_target and (inside_placed_dir or same_mtime)):
                if delete_source:
                    if not same_target:
                        progress.add_failure(
                            src_path,
                            'Changed while it was being moved; the original was kept.',
                        )
                        return False, None, None
                    if progress.check_cancelled():
                        return False, None, None
                    cur = os.lstat(src_name, dir_fd=src_dir_fd)
                    if (
                        cur.st_ino != sinfo.st_ino
                        or cur.st_ctime_ns != sinfo.st_ctime_ns
                    ):
                        progress.add_failure(
                            src_path,
                            'Changed while it was being moved; the original was kept.',
                        )
                        return False, None, None
                    os.unlink(src_name, dir_fd=src_dir_fd)
                return True, dst_name, target

    for attempt in range(MAX_CONFLICT_ATTEMPTS):
        candidate = _conflict_candidate(dst_name, False, attempt)
        try:
            os.symlink(target, candidate, dir_fd=dst_dir_fd)
            try:
                os.utime(
                    candidate,
                    ns=(sinfo.st_atime_ns, sinfo.st_mtime_ns),
                    dir_fd=dst_dir_fd,
                    follow_symlinks=False,
                )
            except (OSError, NotImplementedError):
                pass
            placed_info = os.lstat(candidate, dir_fd=dst_dir_fd)
            if on_placed is not None:
                on_placed(candidate, int(placed_info.st_ino))
            if delete_source:
                if progress.check_cancelled():
                    return False, None, None
                if os.readlink(candidate, dir_fd=dst_dir_fd) != target:
                    progress.add_failure(src_path, 'Copied link could not be verified.')
                    return False, None, None
                cur = os.lstat(src_name, dir_fd=src_dir_fd)
                if cur.st_ino != sinfo.st_ino or cur.st_ctime_ns != sinfo.st_ctime_ns:
                    progress.add_failure(
                        src_path,
                        'Changed while it was being moved; the original was kept.',
                    )
                    return False, None, None
                os.unlink(src_name, dir_fd=src_dir_fd)
            return True, candidate, target
        except FileExistsError:
            if on_conflict == 'skip':
                progress.add_skipped(1)
                return True, None, None
            continue
        except FileNotFoundError:
            progress.add_failure(src_path, 'Item vanished during the operation.')
            return False, None, None
        except OSError as exc:
            progress.add_failure(src_path, _plain_error(exc))
            return False, None, None
    progress.add_failure(src_path, 'Could not find an unused destination name.')
    return False, None, None


def _open_or_create_dst_dir(
    parent_fd: int,
    name: str,
    mode: int,
    resumed: bool,
    on_conflict: str,
    allow_existing: bool = False,
    expected_ino: Optional[int] = None,
) -> Tuple[Optional[int], Optional[str], int]:
    """Open or create a destination directory safely with O_NOFOLLOW."""
    if resumed and allow_existing:
        try:
            fd = os.open(name, DIR_READ_FLAGS, dir_fd=parent_fd)
            dinfo = os.fstat(fd)
            if expected_ino is None or dinfo.st_ino == expected_ino:
                return fd, name, int(dinfo.st_ino)
            os.close(fd)
        except OSError:
            pass
    for attempt in range(MAX_CONFLICT_ATTEMPTS):
        candidate = _conflict_candidate(name, True, attempt)
        try:
            os.mkdir(candidate, ((mode & COPIED_DIR_MODE) | 0o700), dir_fd=parent_fd)
            fd = os.open(candidate, DIR_READ_FLAGS, dir_fd=parent_fd)
            return fd, candidate, int(os.fstat(fd).st_ino)
        except FileExistsError:
            if on_conflict == 'skip':
                return None, None, 0
            continue
    raise OSError(errno.EEXIST, 'Could not find an unused destination name.')


def _copy_or_move_tree_fd(
    src_root_path: str,
    src_root_fd: int,
    src_root_dev: int,
    dst_root_fd: int,
    src_root_info: os.stat_result,
    op_id: str,
    on_conflict: str,
    delete_source: bool,
    resumed: bool,
    progress: _WorkerProgress,
    after_copy_hook: Optional[Callable[[str, int, str], None]] = None,
) -> bool:
    """
    Copy a directory tree by descriptor with O_NOFOLLOW.
    When delete_source=True (cross-filesystem move), each file is fsynced, verified
    against concurrent source modification, and unlinked one by one; each directory
    is removed only after all its entries succeed with none skipped.
    """
    tmp_prefix = f'.idea-copy-{op_id[:8]}-'
    if resumed:
        _cleanup_stale_temps(dst_root_fd, tmp_prefix)

    # Frame: [src_path, src_fd, scandir_iter, dst_fd, src_info, src_parent_fd, name_in_parent, has_failures, removed_in_pass]
    stack: List[List[Any]] = [
        [
            src_root_path,
            src_root_fd,
            os.scandir(src_root_fd),
            dst_root_fd,
            src_root_info,
            None,
            None,
            False,
            0,
        ]
    ]
    root_clean = True
    try:
        while stack:
            if progress.check_cancelled():
                return False
            frame = stack[-1]
            (
                cur_path,
                cur_src_fd,
                iterator,
                cur_dst_fd,
                cur_info,
                src_parent_fd,
                name_in_parent,
                has_fail,
                removed,
            ) = frame
            try:
                entry = next(iterator)
            except StopIteration:
                iterator.close()
                try:
                    os.fchmod(cur_dst_fd, cur_info.st_mode & COPIED_DIR_MODE)
                except OSError:
                    pass
                _set_times_fd(cur_dst_fd, cur_info.st_atime_ns, cur_info.st_mtime_ns)

                if src_parent_fd is None:
                    stack.pop()
                    root_clean = not has_fail
                    return root_clean

                if delete_source and not has_fail and not progress.check_cancelled():
                    try:
                        os.rmdir(name_in_parent, dir_fd=src_parent_fd)
                        stack[-2][8] += 1
                    except OSError as exc:
                        if exc.errno == errno.ENOTEMPTY and removed > 0:
                            frame[2] = os.scandir(cur_src_fd)
                            frame[8] = 0
                            continue
                        progress.add_failure(cur_path, _plain_error(exc))
                        has_fail = True
                os.close(cur_src_fd)
                os.close(cur_dst_fd)
                stack.pop()
                if has_fail:
                    stack[-1][7] = True
                continue
            except OSError as exc:
                iterator.close()
                progress.add_failure(cur_path, _plain_error(exc))
                if src_parent_fd is not None:
                    os.close(cur_src_fd)
                    os.close(cur_dst_fd)
                stack.pop()
                if stack:
                    stack[-1][7] = True
                else:
                    return False
                continue

            child_name = entry.name
            child_path = os.path.join(cur_path, child_name)
            try:
                info = os.lstat(child_name, dir_fd=cur_src_fd)
            except FileNotFoundError:
                progress.add_failure(child_path, 'Item vanished during the operation.')
                frame[7] = True
                continue
            except OSError as exc:
                progress.add_failure(child_path, _plain_error(exc))
                frame[7] = True
                continue

            if info.st_dev != src_root_dev:
                progress.add_failure(child_path, 'Item is on another file system.')
                frame[7] = True
                continue

            if stat.S_ISDIR(info.st_mode):
                if len(stack) >= MAX_WALK_DEPTH:
                    progress.add_failure(child_path, 'Folder nesting is too deep.')
                    frame[7] = True
                    continue
                try:
                    child_src_fd = os.open(
                        child_name, DIR_READ_FLAGS, dir_fd=cur_src_fd
                    )
                except FileNotFoundError:
                    progress.add_failure(
                        child_path, 'Item vanished during the operation.'
                    )
                    frame[7] = True
                    continue
                except OSError as exc:
                    progress.add_failure(child_path, _plain_error(exc))
                    frame[7] = True
                    continue
                try:
                    cinfo = os.fstat(child_src_fd)
                    if cinfo.st_dev != src_root_dev or cinfo.st_ino != info.st_ino:
                        os.close(child_src_fd)
                        progress.add_failure(
                            child_path, 'Item changed during the operation.'
                        )
                        frame[7] = True
                        continue
                    child_dst_fd, _placed_dir, _dir_ino = _open_or_create_dst_dir(
                        cur_dst_fd,
                        child_name,
                        cinfo.st_mode,
                        resumed=resumed,
                        on_conflict=on_conflict,
                        allow_existing=resumed,
                    )
                    if child_dst_fd is None:
                        os.close(child_src_fd)
                        progress.add_skipped(1)
                        if delete_source:
                            frame[7] = True
                        continue
                    if resumed:
                        _cleanup_stale_temps(child_dst_fd, tmp_prefix)
                    child_iter = os.scandir(child_src_fd)
                except OSError as exc:
                    os.close(child_src_fd)
                    progress.add_failure(child_path, _plain_error(exc))
                    frame[7] = True
                    continue
                stack.append(
                    [
                        child_path,
                        child_src_fd,
                        child_iter,
                        child_dst_fd,
                        cinfo,
                        cur_src_fd,
                        child_name,
                        False,
                        0,
                    ]
                )
            elif stat.S_ISLNK(info.st_mode):
                ok, placed, _target = _copy_symlink_fd(
                    cur_src_fd,
                    child_name,
                    child_path,
                    cur_dst_fd,
                    child_name,
                    on_conflict=on_conflict,
                    resumed=resumed,
                    progress=progress,
                    delete_source=delete_source,
                    inside_placed_dir=resumed,
                )
                if not ok:
                    frame[7] = True
                    continue
                if placed is None:
                    if delete_source:
                        frame[7] = True
                    continue
                if delete_source:
                    frame[8] += 1
                progress.add_done(items=1, nbytes=0)
            elif stat.S_ISREG(info.st_mode):
                ok, placed, _expected_size = _copy_regular_file_fd(
                    cur_src_fd,
                    child_name,
                    child_path,
                    src_root_dev,
                    cur_dst_fd,
                    child_name,
                    op_id=op_id,
                    on_conflict=on_conflict,
                    resumed=resumed,
                    progress=progress,
                    after_copy_hook=after_copy_hook,
                    delete_source=delete_source,
                )
                if not ok:
                    frame[7] = True
                    continue
                if placed is None:
                    if delete_source:
                        frame[7] = True
                    continue
                if delete_source:
                    frame[8] += 1
                progress.items_done += 1
                progress.emit(force=False)
            else:
                progress.add_failure(child_path, 'Special files cannot be copied.')
                frame[7] = True
        return root_clean
    finally:
        for frame in reversed(stack):
            try:
                frame[2].close()
            except Exception:
                pass
            if frame[5] is not None:
                try:
                    os.close(frame[1])
                except OSError:
                    pass
                try:
                    os.close(frame[3])
                except OSError:
                    pass


class FileOperationsStore:
    """DynamoDB store for background file operations and Trash records."""

    def __init__(self, context):
        self.context = context
        self.table = None
        self._seq_lock = threading.Lock()
        self._seq = 0
        self._last_server_time: Optional[int] = None

    def get_table_name(self) -> str:
        return f'{self.context.cluster_name()}.cluster-manager.file-operations'

    def initialize(self) -> None:
        name = self.get_table_name()
        if not self.context.aws_util().dynamodb_check_table_exists(name, True):
            self.context.aws_util().dynamodb_create_table(
                create_table_request={
                    'TableName': name,
                    'AttributeDefinitions': [
                        {'AttributeName': key, 'AttributeType': 'S'}
                        for key in ('subject', 'record')
                    ],
                    'KeySchema': [
                        {'AttributeName': 'subject', 'KeyType': 'HASH'},
                        {'AttributeName': 'record', 'KeyType': 'RANGE'},
                    ],
                    'BillingMode': 'PAY_PER_REQUEST',
                },
                wait=True,
                ttl=True,
                ttl_attribute_name='expires_at',
            )
        self.table = self.context.aws().dynamodb_table().Table(name)

    def _transact(self, items: List[Dict[str, Any]]) -> None:
        # The table's own client takes plain values, and converts them as it sends them
        self._record_server_time(
            self.table.meta.client.transact_write_items(TransactItems=items)
        )

    def _record_server_time(self, response: Any) -> None:
        if not isinstance(response, dict):
            return
        headers = (response.get('ResponseMetadata') or {}).get('HTTPHeaders') or {}
        if not isinstance(headers, dict):
            return
        raw_date = headers.get('date') or headers.get('Date')
        if not isinstance(raw_date, str):
            return
        try:
            dt = parsedate_to_datetime(raw_date)
            ts = int(dt.timestamp())
            if ts >= MIN_VALID_EPOCH:
                self._last_server_time = ts
        except (TypeError, ValueError, OverflowError):
            pass

    def server_time(self) -> Optional[int]:
        return self._last_server_time

    def _next_order_key(self, ts_float: float) -> str:
        with self._seq_lock:
            self._seq += 1
            seq = self._seq
        return f'{int(ts_float * 1_000_000):019d}:{seq:09d}'

    @staticmethod
    def _encode_payload(payload: Dict[str, Any]) -> str:
        return json.dumps(payload, separators=(',', ':'), ensure_ascii=True)

    @staticmethod
    def _sanitize_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
        clean = dict(payload)
        clean['title'] = _truncate_text(clean.get('title', ''), MAX_TITLE_CHARS)
        clean['first_source'] = _truncate_path(clean.get('first_source', ''), 4096)
        if clean.get('destination') is not None:
            clean['destination'] = _truncate_path(clean['destination'], 4096)
        if clean.get('message') is not None:
            clean['message'] = _truncate_text(clean['message'], MAX_FAILURE_MSG_CHARS)
        if clean.get('download_path') is not None:
            clean['download_path'] = _safe_utf8(clean['download_path'])
        raw_failures = list(clean.get('failures') or [])[:MAX_FAILURES]
        clean['failures'] = [
            {
                'path': _truncate_path(item.get('path', '')),
                'message': _truncate_text(item.get('message', '')),
            }
            for item in raw_failures
            if isinstance(item, dict)
        ]
        # Never keep inline source/id lists on the main op item when chunked
        if clean.get('input_chunks'):
            clean.pop('sources', None)
            clean.pop('ids', None)
        return clean

    @classmethod
    def _minimal_failed_payload(
        cls, payload: Dict[str, Any], message: str
    ) -> Dict[str, Any]:
        """Build a minimal payload guaranteed to stay well under DynamoDB's 400 KB limit."""
        return cls._sanitize_payload(
            {
                'request_id': payload.get('request_id', ''),
                'title': payload.get('title', 'File operation'),
                'destination': payload.get('destination'),
                'on_conflict': payload.get('on_conflict'),
                'sources_count': int(payload.get('sources_count', 0)),
                'first_source': payload.get('first_source', ''),
                'items_done': int(payload.get('items_done', 0)),
                'items_total': payload.get('items_total'),
                'bytes_done': int(payload.get('bytes_done', 0)),
                'bytes_total': payload.get('bytes_total'),
                'failures': list(payload.get('failures') or [])[:MAX_FAILURES],
                'failures_count': int(payload.get('failures_count', 0)),
                'skipped_count': int(payload.get('skipped_count', 0)),
                'message': message,
                'download_path': payload.get('download_path'),
                'auto_sweep': bool(payload.get('auto_sweep', False)),
                'empty_all': bool(payload.get('empty_all', False)),
                'queue_record': payload.get('queue_record'),
                'input_chunks': int(payload.get('input_chunks', 0)),
                'next_source_index': int(payload.get('next_source_index', 0)),
                'active_source': None,
                'overlap_paths': [],
            }
        )

    @staticmethod
    def _decode_op(item: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not item:
            return None
        payload = json.loads(item['payload']) if 'payload' in item else {}
        return {
            'id': item['op_id'],
            'username': item['username'],
            'kind': item['kind'],
            'state': item['state'],
            'owner': item.get('owner', ''),
            'lease_until': int(item.get('lease_until', 0)),
            'attempts': int(item.get('attempts', 0)),
            'dismissed': bool(item.get('dismissed', False)),
            'created_at': int(item['created_at']),
            'updated_at': int(item['updated_at']),
            'finished_at': int(item['finished_at'])
            if item.get('finished_at') is not None
            else None,
            'order_key': item.get('order_key')
            or f'{int(item["created_at"]) * 1_000_000:019d}:000000000',
            'payload': payload,
        }

    @staticmethod
    def to_public(op: Dict[str, Any]) -> Dict[str, Any]:
        payload = op['payload']
        failures = [
            {
                'path': _truncate_path(item.get('path', '')),
                'message': _truncate_text(item.get('message', '')),
            }
            for item in list(payload.get('failures') or [])[:MAX_FAILURES]
            if isinstance(item, dict)
        ]
        dest = payload.get('destination')
        msg = payload.get('message')
        dl = payload.get('download_path')
        return {
            'id': op['id'],
            'kind': op['kind'],
            'state': op['state'],
            'title': _safe_utf8(payload['title']),
            'sources_count': int(payload.get('sources_count', 0)),
            'first_source': _safe_utf8(payload.get('first_source', '')),
            'destination': _safe_utf8(dest) if dest is not None else None,
            'items_done': int(payload.get('items_done', 0)),
            'items_total': payload.get('items_total'),
            'bytes_done': int(payload.get('bytes_done', 0)),
            'bytes_total': payload.get('bytes_total'),
            'failures': failures,
            'failures_count': int(payload.get('failures_count', 0)),
            'created_at': op['created_at'],
            'updated_at': op['updated_at'],
            'finished_at': op['finished_at'],
            'message': _safe_utf8(msg) if msg is not None else None,
            'download_path': _safe_utf8(dl) if dl is not None else None,
        }

    def _query(
        self,
        subject: str,
        prefix: str,
        last: Optional[str] = None,
        limit: Optional[int] = None,
    ):
        cond = (
            Key('record').begins_with(prefix)
            if last is None
            else Key('record').between(prefix, last)
        )
        request: Dict[str, Any] = {
            'KeyConditionExpression': Key('subject').eq(subject) & cond,
            'ConsistentRead': True,
        }
        yielded = 0
        while True:
            if limit is not None:
                remaining = limit - yielded
                if remaining <= 0:
                    break
                request['Limit'] = remaining
            page = self.table.query(**request)
            self._record_server_time(page)
            for item in page.get('Items', []):
                yield item
                yielded += 1
                if limit is not None and yielded >= limit:
                    return
            if not page.get('LastEvaluatedKey'):
                break
            request['ExclusiveStartKey'] = page['LastEvaluatedKey']

    def _write_input_chunks(
        self, username: str, op_id: str, items: List[Any], expires_at: int
    ) -> int:
        if not items:
            return 0
        chunks: List[str] = []
        current: List[Any] = []
        current_bytes = 2  # "[]"
        for entry in items:
            encoded_entry = json.dumps(entry, separators=(',', ':'), ensure_ascii=True)
            entry_bytes = len(encoded_entry.encode('utf-8')) + (1 if current else 0)
            if current and current_bytes + entry_bytes > MAX_CHUNK_BYTES:
                chunks.append(
                    json.dumps(current, separators=(',', ':'), ensure_ascii=True)
                )
                current = [entry]
                current_bytes = 2 + len(encoded_entry.encode('utf-8'))
            else:
                current.append(entry)
                current_bytes += entry_bytes
        if current:
            chunks.append(json.dumps(current, separators=(',', ':'), ensure_ascii=True))
        for idx, blob in enumerate(chunks):
            resp = self.table.put_item(
                Item={
                    'subject': username,
                    'record': f'opdata:{op_id}:{idx:06d}',
                    'op_id': op_id,
                    'chunk_index': idx,
                    'payload': blob,
                    'expires_at': expires_at,
                }
            )
            self._record_server_time(resp)
        return len(chunks)

    def _delete_input_chunks(self, username: str, op_id: str, count: int) -> None:
        for idx in range(count):
            try:
                self.table.delete_item(
                    Key={'subject': username, 'record': f'opdata:{op_id}:{idx:06d}'}
                )
            except Exception:
                pass

    def load_input_items(
        self, username: str, op_id: str, fallback: Optional[List[Any]] = None
    ) -> List[Any]:
        rows = list(self._query(username, f'opdata:{op_id}:'))
        if not rows:
            return list(fallback or [])
        result: List[Any] = []
        for row in rows:
            decoded = json.loads(row['payload'])
            if isinstance(decoded, list):
                result.extend(decoded)
        return result

    def get_by_request_id(
        self, username: str, request_id: str
    ) -> Optional[Dict[str, Any]]:
        resp = self.table.get_item(
            Key={'subject': username, 'record': _request_key(request_id)},
            ConsistentRead=True,
        )
        self._record_server_time(resp)
        row = resp.get('Item')
        if not row:
            return None
        return self.get_operation(username, row['op_id'])

    def get_operation(self, username: str, op_id: str) -> Optional[Dict[str, Any]]:
        resp = self.table.get_item(
            Key={'subject': username, 'record': f'op:{op_id}'},
            ConsistentRead=True,
        )
        self._record_server_time(resp)
        return self._decode_op(resp.get('Item'))

    def create_operation(
        self,
        username: str,
        request_id: str,
        kind: str,
        payload: Dict[str, Any],
        now: Optional[float] = None,
        input_items: Optional[List[Any]] = None,
    ) -> Tuple[Dict[str, Any], bool]:
        """
        Create a queued operation idempotently by request_id.
        Input lists are written to immutable chunk items first, then the operation,
        idempotency, and queue rows are committed in a single DynamoDB transaction.
        Returns (operation, created).
        """
        ts_float = time.time() if now is None else float(now)
        ts = int(ts_float)
        op_id = uuid.uuid4().hex
        order_key = self._next_order_key(ts_float)
        queue_record = f'q:{order_key}:{op_id}'
        expires_at = ts + ACTIVE_TTL_SECONDS

        chunk_count = self._write_input_chunks(
            username, op_id, list(input_items or []), expires_at
        )
        stored_payload = self._sanitize_payload(
            dict(
                payload,
                queue_record=queue_record,
                input_chunks=chunk_count,
                next_source_index=int(payload.get('next_source_index', 0)),
                active_source=payload.get('active_source'),
                skipped_count=int(payload.get('skipped_count', 0)),
            )
        )
        op_item = {
            'subject': username,
            'record': f'op:{op_id}',
            'op_id': op_id,
            'username': username,
            'kind': kind,
            'state': 'queued',
            'owner': '',
            'lease_until': 0,
            'attempts': 0,
            'dismissed': False,
            'created_at': ts,
            'updated_at': ts,
            'order_key': order_key,
            'payload': self._encode_payload(stored_payload),
            'expires_at': expires_at,
        }
        req_item = {
            'subject': username,
            'record': _request_key(request_id),
            'op_id': op_id,
            'created_at': ts,
            'expires_at': ts + REQUEST_TTL_SECONDS,
        }
        queue_item = {
            'subject': QUEUE_SUBJECT,
            'record': queue_record,
            'username': username,
            'op_id': op_id,
            'order_key': order_key,
            'created_at': ts,
            'expires_at': expires_at,
        }
        table_name = getattr(self.table, 'name', None) or self.get_table_name()
        transact_items = [
            {
                'Put': {
                    'TableName': table_name,
                    'Item': op_item,
                    'ConditionExpression': 'attribute_not_exists(#r)',
                    'ExpressionAttributeNames': {'#r': 'record'},
                }
            },
            {
                'Put': {
                    'TableName': table_name,
                    'Item': req_item,
                    'ConditionExpression': 'attribute_not_exists(#r)',
                    'ExpressionAttributeNames': {'#r': 'record'},
                }
            },
            {
                'Put': {
                    'TableName': table_name,
                    'Item': queue_item,
                    'ConditionExpression': 'attribute_not_exists(#r)',
                    'ExpressionAttributeNames': {'#r': 'record'},
                }
            },
        ]
        try:
            self._transact(transact_items)
        except ClientError as exc:
            self._delete_input_chunks(username, op_id, chunk_count)
            if exc.response['Error']['Code'] == 'TransactionCanceledException':
                existing = self.get_by_request_id(username, request_id)
                if existing is not None:
                    return existing, False
            raise
        except BaseException:
            self._delete_input_chunks(username, op_id, chunk_count)
            raise

        return self._decode_op(op_item), True

    def list_user_operations(self, username: str) -> List[Dict[str, Any]]:
        return [self._decode_op(row) for row in self._query(username, 'op:')]

    def count_waiting(self, username: str) -> int:
        return sum(
            1 for op in self.list_user_operations(username) if op['state'] == 'queued'
        )

    def list_queue(self) -> List[Dict[str, Any]]:
        return list(self._query(QUEUE_SUBJECT, 'q:'))

    def remove_queue_entry(self, queue_record: Optional[str]) -> None:
        if not queue_record:
            return
        resp = self.table.delete_item(
            Key={'subject': QUEUE_SUBJECT, 'record': queue_record}
        )
        self._record_server_time(resp)

    def claim_operation(
        self,
        username: str,
        op_id: str,
        owner: str,
        now: int,
        lease_seconds: int,
        max_attempts: int = MAX_ATTEMPTS,
    ) -> Optional[Dict[str, Any]]:
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #state = :running, #owner = :owner, #lease = :lease, '
                    '#updated = :now, #attempts = if_not_exists(#attempts, :zero) + :one'
                ),
                ConditionExpression=(
                    '(#state = :queued OR (#state = :running AND #lease < :now)) '
                    'AND #attempts < :max_attempts'
                ),
                ExpressionAttributeNames={
                    '#state': 'state',
                    '#owner': 'owner',
                    '#lease': 'lease_until',
                    '#updated': 'updated_at',
                    '#attempts': 'attempts',
                },
                ExpressionAttributeValues={
                    ':running': 'running',
                    ':queued': 'queued',
                    ':owner': owner,
                    ':lease': int(now) + int(lease_seconds),
                    ':now': int(now),
                    ':zero': 0,
                    ':one': 1,
                    ':max_attempts': int(max_attempts),
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def fail_exhausted_operation(
        self,
        username: str,
        op_id: str,
        now: int,
        payload: Dict[str, Any],
        max_attempts: int = MAX_ATTEMPTS,
    ) -> Optional[Dict[str, Any]]:
        minimal = self._minimal_failed_payload(
            payload, 'Operation stopped unexpectedly after repeated attempts.'
        )
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #state = :failed, #updated = :now, #finished = :now, '
                    '#payload = :payload, #expires = :expires'
                ),
                ConditionExpression=(
                    '(#state = :queued OR (#state = :running AND #lease < :now)) '
                    'AND #attempts >= :max_attempts'
                ),
                ExpressionAttributeNames={
                    '#state': 'state',
                    '#lease': 'lease_until',
                    '#updated': 'updated_at',
                    '#finished': 'finished_at',
                    '#payload': 'payload',
                    '#expires': 'expires_at',
                    '#attempts': 'attempts',
                },
                ExpressionAttributeValues={
                    ':failed': 'failed',
                    ':queued': 'queued',
                    ':running': 'running',
                    ':now': int(now),
                    ':payload': self._encode_payload(minimal),
                    ':expires': int(now) + FINISHED_TTL_SECONDS,
                    ':max_attempts': int(max_attempts),
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def requeue_operation(
        self,
        username: str,
        op_id: str,
        owner: str,
        now: int,
        payload: Dict[str, Any],
        decrement_attempt: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Release a claimed operation back to queued for retry."""
        clean = self._sanitize_payload(payload)
        update_expr = (
            'SET #state = :queued, #owner = :empty, #lease = :zero, '
            '#updated = :now, #payload = :payload'
        )
        names = {
            '#state': 'state',
            '#owner': 'owner',
            '#lease': 'lease_until',
            '#updated': 'updated_at',
            '#payload': 'payload',
        }
        values: Dict[str, Any] = {
            ':queued': 'queued',
            ':running': 'running',
            ':owner': owner,
            ':empty': '',
            ':zero': 0,
            ':now': int(now),
            ':payload': self._encode_payload(clean),
        }
        if decrement_attempt:
            update_expr += ', #attempts = if_not_exists(#attempts, :one) - :one'
            names['#attempts'] = 'attempts'
            values[':one'] = 1
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=update_expr,
                ConditionExpression='#owner = :owner AND #state = :running',
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values,
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def finish_expired_cancelling(
        self, username: str, op_id: str, now: int
    ) -> Optional[Dict[str, Any]]:
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #state = :cancelled, #updated = :now, '
                    '#finished = :now, #expires = :expires'
                ),
                ConditionExpression='#state = :cancelling AND #lease < :now',
                ExpressionAttributeNames={
                    '#state': 'state',
                    '#lease': 'lease_until',
                    '#updated': 'updated_at',
                    '#finished': 'finished_at',
                    '#expires': 'expires_at',
                },
                ExpressionAttributeValues={
                    ':cancelled': 'cancelled',
                    ':cancelling': 'cancelling',
                    ':now': int(now),
                    ':expires': int(now) + FINISHED_TTL_SECONDS,
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def fail_disabled_queued(
        self, username: str, op_id: str, now: int, payload: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        updated_payload = self._minimal_failed_payload(payload, 'Account is disabled.')
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #state = :failed, #updated = :now, #finished = :now, '
                    '#payload = :payload, #expires = :expires'
                ),
                ConditionExpression=(
                    '#state = :queued OR (#state = :running AND #lease < :now)'
                ),
                ExpressionAttributeNames={
                    '#state': 'state',
                    '#lease': 'lease_until',
                    '#updated': 'updated_at',
                    '#finished': 'finished_at',
                    '#payload': 'payload',
                    '#expires': 'expires_at',
                },
                ExpressionAttributeValues={
                    ':failed': 'failed',
                    ':queued': 'queued',
                    ':running': 'running',
                    ':now': int(now),
                    ':payload': self._encode_payload(updated_payload),
                    ':expires': int(now) + FINISHED_TTL_SECONDS,
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def renew_lease(
        self,
        username: str,
        op_id: str,
        owner: str,
        now: int,
        lease_seconds: int,
        payload: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        clean = self._sanitize_payload(payload)
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #lease = :lease, #updated = :now, #payload = :payload'
                ),
                ConditionExpression=(
                    '#owner = :owner AND (#state = :running OR #state = :cancelling)'
                ),
                ExpressionAttributeNames={
                    '#owner': 'owner',
                    '#state': 'state',
                    '#lease': 'lease_until',
                    '#updated': 'updated_at',
                    '#payload': 'payload',
                },
                ExpressionAttributeValues={
                    ':owner': owner,
                    ':running': 'running',
                    ':cancelling': 'cancelling',
                    ':lease': int(now) + int(lease_seconds),
                    ':now': int(now),
                    ':payload': self._encode_payload(clean),
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def complete_operation(
        self,
        username: str,
        op_id: str,
        owner: str,
        final_state: str,
        now: int,
        payload: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        clean = (
            self._minimal_failed_payload(
                payload, payload.get('message') or 'Operation failed.'
            )
            if final_state == 'failed'
            else self._sanitize_payload(payload)
        )
        try:
            response = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression=(
                    'SET #state = :final, #updated = :now, #finished = :now, '
                    '#payload = :payload, #expires = :expires'
                ),
                ConditionExpression=(
                    '#owner = :owner AND (#state = :running OR #state = :cancelling)'
                ),
                ExpressionAttributeNames={
                    '#owner': 'owner',
                    '#state': 'state',
                    '#updated': 'updated_at',
                    '#finished': 'finished_at',
                    '#payload': 'payload',
                    '#expires': 'expires_at',
                },
                ExpressionAttributeValues={
                    ':owner': owner,
                    ':running': 'running',
                    ':cancelling': 'cancelling',
                    ':final': final_state,
                    ':now': int(now),
                    ':payload': self._encode_payload(clean),
                    ':expires': int(now) + FINISHED_TTL_SECONDS,
                },
                ReturnValues='ALL_NEW',
            )
            self._record_server_time(response)
            return self._decode_op(response.get('Attributes'))
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise

    def cancel_operation(
        self, username: str, op_id: str, now: int
    ) -> Optional[Dict[str, Any]]:
        current = self.get_operation(username, op_id)
        if current is None:
            return None
        if current['state'] == 'queued':
            try:
                response = self.table.update_item(
                    Key={'subject': username, 'record': f'op:{op_id}'},
                    UpdateExpression=(
                        'SET #state = :cancelled, #updated = :now, '
                        '#finished = :now, #expires = :expires'
                    ),
                    ConditionExpression='#state = :queued',
                    ExpressionAttributeNames={
                        '#state': 'state',
                        '#updated': 'updated_at',
                        '#finished': 'finished_at',
                        '#expires': 'expires_at',
                    },
                    ExpressionAttributeValues={
                        ':cancelled': 'cancelled',
                        ':queued': 'queued',
                        ':now': int(now),
                        ':expires': int(now) + FINISHED_TTL_SECONDS,
                    },
                    ReturnValues='ALL_NEW',
                )
                self._record_server_time(response)
                updated = self._decode_op(response.get('Attributes'))
                self.remove_queue_entry(updated['payload'].get('queue_record'))
                chunk_count = int(updated['payload'].get('input_chunks') or 0)
                if chunk_count > 0:
                    self._delete_input_chunks(username, op_id, chunk_count)
                return updated
            except ClientError as exc:
                if exc.response['Error']['Code'] != 'ConditionalCheckFailedException':
                    raise
                current = self.get_operation(username, op_id)
                if current is None:
                    return None
        if current['state'] == 'running':
            try:
                response = self.table.update_item(
                    Key={'subject': username, 'record': f'op:{op_id}'},
                    UpdateExpression='SET #state = :cancelling, #updated = :now',
                    ConditionExpression='#state = :running',
                    ExpressionAttributeNames={
                        '#state': 'state',
                        '#updated': 'updated_at',
                    },
                    ExpressionAttributeValues={
                        ':cancelling': 'cancelling',
                        ':running': 'running',
                        ':now': int(now),
                    },
                    ReturnValues='ALL_NEW',
                )
                self._record_server_time(response)
                return self._decode_op(response.get('Attributes'))
            except ClientError as exc:
                if exc.response['Error']['Code'] != 'ConditionalCheckFailedException':
                    raise
                return self.get_operation(username, op_id)
        return current

    def dismiss_operation(self, username: str, op_id: str) -> None:
        current = self.get_operation(username, op_id)
        if current is None:
            raise exceptions.invalid_params('Operation not found.')
        if current['state'] not in TERMINAL_STATES:
            raise exceptions.invalid_params(
                'Only finished operations can be dismissed.'
            )
        try:
            resp = self.table.update_item(
                Key={'subject': username, 'record': f'op:{op_id}'},
                UpdateExpression='SET #dismissed = :true',
                ConditionExpression=(
                    '#state = :done OR #state = :partial '
                    'OR #state = :failed OR #state = :cancelled'
                ),
                ExpressionAttributeNames={
                    '#dismissed': 'dismissed',
                    '#state': 'state',
                },
                ExpressionAttributeValues={
                    ':true': True,
                    ':done': 'done',
                    ':partial': 'partial',
                    ':failed': 'failed',
                    ':cancelled': 'cancelled',
                },
            )
            self._record_server_time(resp)
        except ClientError as exc:
            if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
                raise exceptions.invalid_params(
                    'Only finished operations can be dismissed.'
                )
            raise

    # --- Trash records ---

    @staticmethod
    def _due_key(empties_at: int, username: str, entry_id: str) -> str:
        return f'{int(empties_at):013d}:{username}:{entry_id}'

    def put_trash_entry(self, username: str, entry: Dict[str, Any]) -> None:
        entry_id = entry['id']
        trashed_at = int(entry['trashed_at'])
        empties_at = int(entry['empties_at'])
        ttl = trashed_at + TRASH_RECORD_TTL_SECONDS
        due_record = self._due_key(empties_at, username, entry_id)
        record_payload = dict(
            entry,
            name=_safe_utf8(entry['name']),
            original_path=_safe_utf8(entry['original_path']),
            due_record=due_record,
        )
        trash_item = {
            'subject': username,
            'record': f'trash:{entry_id}',
            'entry_id': entry_id,
            'username': username,
            'trashed_at': trashed_at,
            'empties_at': empties_at,
            'payload': self._encode_payload(record_payload),
            'expires_at': ttl,
        }
        due_item = {
            'subject': TRASH_DUE_SUBJECT,
            'record': due_record,
            'username': username,
            'entry_id': entry_id,
            'empties_at': empties_at,
            'expires_at': ttl,
        }
        table_name = getattr(self.table, 'name', None) or self.get_table_name()
        self._transact(
            [
                {'Put': {'TableName': table_name, 'Item': trash_item}},
                {'Put': {'TableName': table_name, 'Item': due_item}},
            ]
        )

    def get_trash_entry(self, username: str, entry_id: str) -> Optional[Dict[str, Any]]:
        resp = self.table.get_item(
            Key={'subject': username, 'record': f'trash:{entry_id}'},
            ConsistentRead=True,
        )
        self._record_server_time(resp)
        item = resp.get('Item')
        if not item:
            return None
        return json.loads(item['payload'])

    def list_trash_records(self, username: str) -> Dict[str, Dict[str, Any]]:
        result = {}
        for row in self._query(username, 'trash:'):
            data = json.loads(row['payload'])
            result[data['id']] = data
        return result

    def delete_trash_entry(self, username: str, entry_id: str) -> None:
        existing = self.get_trash_entry(username, entry_id)
        resp = self.table.delete_item(
            Key={'subject': username, 'record': f'trash:{entry_id}'}
        )
        self._record_server_time(resp)
        if existing and existing.get('due_record'):
            resp2 = self.table.delete_item(
                Key={'subject': TRASH_DUE_SUBJECT, 'record': existing['due_record']}
            )
            self._record_server_time(resp2)

    def iter_due_trash(self, now: int) -> Iterator[Dict[str, Any]]:
        cutoff = f'{int(now):013d}:~'
        return self._query(TRASH_DUE_SUBJECT, '0', last=cutoff)


def _check_request_list(name: str, value: Any) -> None:
    if not isinstance(value, list) or not value:
        raise exceptions.invalid_params(f'{name} must be a non-empty list.')
    if len(value) > MAX_REQUEST_ITEMS:
        raise exceptions.invalid_params(
            f'Choose up to {MAX_REQUEST_ITEMS:,} items at a time, or the folder that holds them.'
        )


class FileOperationsService:
    """Manages synchronous Trash APIs and distributed background file operations."""

    def __init__(
        self,
        context,
        store: FileOperationsStore,
        replica_id: Optional[str] = None,
        max_workers: int = MAX_WORKERS_PER_REPLICA,
        lease_seconds: int = LEASE_SECONDS,
        lease_renew_seconds: float = LEASE_RENEW_SECONDS,
        worker_poll_seconds: float = WORKER_POLL_SECONDS,
        sweep_interval_seconds: float = SWEEP_INTERVAL_SECONDS,
        clock: Callable[[], float] = time.time,
        after_copy_hook: Optional[Callable[[str, int, str], None]] = None,
        max_attempts: int = MAX_ATTEMPTS,
        claim_stale_seconds: float = CLAIM_STALE_SECONDS,
    ):
        self.context = context
        self.store = store
        self.logger = context.logger('file-operations')
        self.replica_id = replica_id or uuid.uuid4().hex
        self.max_workers = max_workers
        self.lease_seconds = lease_seconds
        self.lease_renew_seconds = lease_renew_seconds
        self.worker_poll_seconds = worker_poll_seconds
        self.sweep_interval_seconds = sweep_interval_seconds
        self._clock = clock
        self._after_copy_hook = after_copy_hook
        self.max_attempts = max(1, int(max_attempts))
        self.claim_stale_seconds = claim_stale_seconds

        self._stop = threading.Event()
        self._wake = threading.Event()
        self._lock = threading.Lock()
        self._threads: List[threading.Thread] = []
        self._sweep_thread: Optional[threading.Thread] = None
        self._cancel_events: Dict[str, Dict[str, threading.Event]] = {}
        self._last_served_user: Optional[str] = None

    def _now(self) -> int:
        return int(self._clock())

    def _user_home(self, username: str) -> str:
        return os.path.normpath(
            FileSystemHelper(self.context, username).get_user_home()
        )

    def _mounts(self) -> List[str]:
        return _configured_mounts(self.context)

    def _account_status(self, username: str) -> str:
        """Return 'enabled', 'disabled', or 'error' (transient lookup failure)."""
        try:
            user = self.context.accounts.get_user(username)
        except exceptions.SocaException as exc:
            if exc.error_code == errorcodes.AUTH_USER_NOT_FOUND:
                return 'disabled'
            self.logger.warning(
                f'Account lookup failed transiently: {type(exc).__name__}'
            )
            return 'error'
        except Exception as exc:
            self.logger.warning(
                f'Account lookup failed transiently: {type(exc).__name__}'
            )
            return 'error'
        if user is None or user.enabled is False:
            return 'disabled'
        return 'enabled'

    def _identity(self, username: str) -> UserIdentity:
        return UserIdentity(self.context.accounts, username)

    def start(self) -> None:
        self._stop.clear()
        self._threads = []
        for idx in range(self.max_workers):
            thread = threading.Thread(
                target=self._worker_loop,
                name=f'file-ops-worker-{idx}',
                daemon=True,
            )
            thread.start()
            self._threads.append(thread)
        self._sweep_thread = threading.Thread(
            target=self._sweep_loop,
            name='file-ops-trash-sweep',
            daemon=True,
        )
        self._sweep_thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        with self._lock:
            for claim_map in self._cancel_events.values():
                for event in claim_map.values():
                    event.set()
        for thread in self._threads:
            thread.join(timeout=10)
        if self._sweep_thread is not None:
            self._sweep_thread.join(timeout=5)
        self._threads = []
        self._sweep_thread = None

    # --- Synchronous Trash APIs ---

    def trash_files(self, username: str, paths: Any) -> Dict[str, Any]:
        _check_request_list('paths', paths)
        identity = self._identity(username)
        home = self._user_home(username)
        mounts = self._mounts()
        now = self._now()

        def run():
            trashed = []
            refused = []
            try:
                trash_fd = _open_trash_dir(home, identity.uid, mounts, create=True)
            except TrashInvalidError as exc:
                for raw in paths:
                    refused.append(
                        {
                            'path': _safe_utf8(raw),
                            'reason': 'failed',
                            'message': str(exc),
                        }
                    )
                return trashed, refused
            try:
                for raw in paths:
                    if not isinstance(raw, str) or not raw or '\x00' in raw:
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'permission',
                                'message': 'Path must be an absolute path.',
                            }
                        )
                        continue
                    if not raw.startswith('/') or '..' in raw.split('/'):
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'permission',
                                'message': 'Path is not allowed.',
                            }
                        )
                        continue
                    norm = os.path.normpath('/' + raw.lstrip('/'))
                    if _is_in_trash(norm, home):
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'protected',
                                'message': 'Items in trash cannot be moved to trash.',
                            }
                        )
                        continue
                    if _is_protected_path(norm, home, mounts):
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'protected',
                                'message': 'This item is protected and cannot be moved to trash.',
                            }
                        )
                        continue
                    name = os.path.basename(norm)
                    if not _safe_basename(name):
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'protected',
                                'message': 'This item cannot be moved to trash.',
                            }
                        )
                        continue
                    try:
                        with _open_parent_dir(
                            norm, mounts, readable=False
                        ) as parent_fd:
                            info = os.lstat(name, dir_fd=parent_fd)
                            is_dir = stat.S_ISDIR(info.st_mode)
                            is_reg = stat.S_ISREG(info.st_mode)
                            entry_id = uuid.uuid4().hex
                            empties_at = now + TRASH_RETENTION_SECONDS
                            entry = {
                                'id': entry_id,
                                'name': _safe_utf8(name),
                                'original_path': _safe_utf8(norm),
                                'is_dir': is_dir,
                                'trashed_at': now,
                                'empties_at': empties_at,
                                'bytes': None
                                if is_dir
                                else (info.st_size if is_reg else 0),
                                'files': None if is_dir else 1,
                            }
                            os.mkdir(entry_id, 0o700, dir_fd=trash_fd)
                            entry_fd = os.open(
                                entry_id, DIR_READ_FLAGS, dir_fd=trash_fd
                            )
                            try:
                                # On disk the name stays exact, so it can always be restored
                                _write_trash_json(
                                    trash_fd,
                                    entry_id,
                                    dict(entry, name=name, original_path=norm),
                                )
                                try:
                                    os.rename(
                                        name,
                                        name,
                                        src_dir_fd=parent_fd,
                                        dst_dir_fd=entry_fd,
                                    )
                                except OSError:
                                    # A resent NFS request can answer with an error after
                                    # the item has moved: keep its record if it is here
                                    if not _entry_exists(entry_fd, name):
                                        raise
                            except OSError as exc:
                                try:
                                    os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                                except OSError:
                                    pass
                                try:
                                    os.rmdir(entry_id, dir_fd=trash_fd)
                                except OSError:
                                    pass
                                if exc.errno == errno.EXDEV:
                                    refused.append(
                                        {
                                            'path': _safe_utf8(raw),
                                            'reason': 'other_file_system',
                                            'message': 'This item is on another file system and cannot be moved to trash.',
                                        }
                                    )
                                elif isinstance(exc, PermissionError) or exc.errno in (
                                    errno.EACCES,
                                    errno.EPERM,
                                    errno.EROFS,
                                ):
                                    refused.append(
                                        {
                                            'path': _safe_utf8(raw),
                                            'reason': 'permission',
                                            'message': _plain_error(exc),
                                        }
                                    )
                                elif (
                                    isinstance(exc, FileNotFoundError)
                                    or exc.errno == errno.ENOENT
                                ):
                                    refused.append(
                                        {
                                            'path': _safe_utf8(raw),
                                            'reason': 'not_found',
                                            'message': 'Item not found.',
                                        }
                                    )
                                else:
                                    refused.append(
                                        {
                                            'path': _safe_utf8(raw),
                                            'reason': 'failed',
                                            'message': _plain_error(exc),
                                        }
                                    )
                                continue
                            finally:
                                os.close(entry_fd)
                            trashed.append(entry)
                    except FileNotFoundError:
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'not_found',
                                'message': 'Item not found.',
                            }
                        )
                    except PermissionError:
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': 'permission',
                                'message': 'Permission denied.',
                            }
                        )
                    except OSError as exc:
                        reason = (
                            'permission'
                            if exc.errno
                            in (
                                errno.ELOOP,
                                errno.ENOTDIR,
                                errno.EACCES,
                                errno.EPERM,
                                errno.EROFS,
                            )
                            else 'failed'
                        )
                        refused.append(
                            {
                                'path': _safe_utf8(raw),
                                'reason': reason,
                                'message': _plain_error(exc),
                            }
                        )
                return trashed, refused
            finally:
                os.close(trash_fd)

        trashed, refused = identity.run(run, timeout=60)
        for entry in trashed:
            try:
                self.store.put_trash_entry(username, entry)
            except Exception as exc:
                self.logger.warning(
                    f'Could not write trash record immediately: {type(exc).__name__}'
                )
        return {'trashed': trashed, 'refused': refused}

    def list_trash(self, username: str) -> Dict[str, Any]:
        identity = self._identity(username)
        home = self._user_home(username)
        mounts = self._mounts()
        stale_seconds = self.claim_stale_seconds

        def run():
            try:
                trash_fd = _open_trash_dir(home, identity.uid, mounts, create=False)
            except TrashInvalidError:
                return None
            if trash_fd is None:
                return []
            entries = []
            try:
                _recover_stale_claims(trash_fd, identity.uid, stale_seconds)
                with os.scandir(trash_fd) as items:
                    for item in items:
                        if not item.name.endswith('.json'):
                            continue
                        entry_id = item.name[:-5]
                        data = _read_trash_json(trash_fd, entry_id)
                        if data is None:
                            continue
                        try:
                            entry_fd = os.open(
                                entry_id, DIR_READ_FLAGS, dir_fd=trash_fd
                            )
                        except OSError:
                            continue
                        try:
                            os.lstat(data['name'], dir_fd=entry_fd)
                        except OSError:
                            continue
                        finally:
                            os.close(entry_fd)
                        entries.append(
                            {
                                'id': data['id'],
                                'name': _safe_utf8(data['name']),
                                'original_path': _safe_utf8(data['original_path']),
                                'is_dir': bool(data['is_dir']),
                                'trashed_at': int(data['trashed_at']),
                                'empties_at': int(data['empties_at']),
                                'bytes': data.get('bytes'),
                                'files': data.get('files'),
                            }
                        )
            finally:
                os.close(trash_fd)
            entries.sort(key=lambda row: (-row['trashed_at'], row['id']))
            return entries

        entries = identity.run(run, timeout=60)
        if entries is None:
            self.logger.warning('Trash folder is invalid for account during ListTrash')
            entries = []
        elif entries:
            # Backfill missing database records from valid on-disk metadata (7 days from now)
            now = self._now()
            try:
                existing_records = self.store.list_trash_records(username)
            except Exception:
                existing_records = None
            if existing_records is not None:
                missing = [e for e in entries if e['id'] not in existing_records]
                # one write each: the rest are recorded the next time Trash is opened
                for entry in missing[:SWEEP_BATCH_SIZE]:
                    t_at = entry['trashed_at']
                    e_at = entry['empties_at']
                    if (
                        _is_valid_epoch(t_at)
                        and _is_valid_epoch(e_at)
                        and t_at <= now
                        and e_at >= t_at
                    ):
                        recovered = dict(
                            entry, empties_at=max(e_at, now + TRASH_RETENTION_SECONDS)
                        )
                        try:
                            self.store.put_trash_entry(username, recovered)
                            entry['empties_at'] = recovered['empties_at']
                        except Exception as exc:
                            self.logger.warning(
                                f'Could not backfill trash record: {type(exc).__name__}'
                            )
        return {'entries': entries, 'retention_days': TRASH_RETENTION_DAYS}

    def restore_trash(self, username: str, ids: Any) -> Dict[str, Any]:
        _check_request_list('ids', ids)
        identity = self._identity(username)
        home = self._user_home(username)
        mounts = self._mounts()
        stale_seconds = self.claim_stale_seconds

        def run():
            restored = []
            refused = []
            try:
                trash_fd = _open_trash_dir(home, identity.uid, mounts, create=False)
            except TrashInvalidError as exc:
                for entry_id in ids:
                    refused.append(
                        {
                            'id': _safe_utf8(entry_id),
                            'reason': 'failed',
                            'message': str(exc),
                        }
                    )
                return restored, refused
            if trash_fd is None:
                for entry_id in ids:
                    refused.append(
                        {
                            'id': _safe_utf8(entry_id),
                            'reason': 'not_found',
                            'message': 'Trash entry not found.',
                        }
                    )
                return restored, refused
            try:
                _recover_stale_claims(trash_fd, identity.uid, stale_seconds)
                for entry_id in ids:
                    if not isinstance(entry_id, str) or not TRASH_ID_RE.match(entry_id):
                        refused.append(
                            {
                                'id': _safe_utf8(entry_id),
                                'reason': 'not_found',
                                'message': 'Trash entry not found.',
                            }
                        )
                        continue
                    data = _read_trash_json(trash_fd, entry_id)
                    if data is None:
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': 'not_found',
                                'message': 'Trash entry not found.',
                            }
                        )
                        continue
                    name = data['name']
                    orig_path = os.path.normpath(
                        '/' + data['original_path'].lstrip('/')
                    )
                    if _is_in_trash(orig_path, home) or _is_protected_path(
                        orig_path, home, mounts
                    ):
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': 'protected',
                                'message': 'Destination path is not allowed.',
                            }
                        )
                        continue
                    orig_parent = os.path.dirname(orig_path) or '/'
                    claim_name = _claim_trash_entry(trash_fd, entry_id, 'restore')
                    if claim_name is None:
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': 'not_found',
                                'message': 'Trash entry not found.',
                            }
                        )
                        continue
                    entry_fd = -1
                    moved = False
                    restored_path = None
                    try:
                        entry_fd = os.open(claim_name, DIR_READ_FLAGS, dir_fd=trash_fd)
                        item_info = os.lstat(name, dir_fd=entry_fd)
                        is_dir = stat.S_ISDIR(item_info.st_mode)
                        _ensure_directory_no_follow(orig_parent, mounts)
                        with open_directory_no_follow(
                            orig_parent, mounts, readable=False
                        ) as dst_fd:
                            placed = _move_no_overwrite(
                                entry_fd,
                                name,
                                dst_fd,
                                name,
                                on_conflict='rename',
                                is_dir=is_dir,
                                candidate_fn=_restore_candidate,
                            )
                            if placed is None:
                                refused.append(
                                    {
                                        'id': entry_id,
                                        'reason': 'failed',
                                        'message': 'Could not find an unused name at the destination.',
                                    }
                                )
                                continue
                            restored_path = os.path.join(orig_parent, placed)
                            moved = True
                    except PermissionError:
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': 'permission',
                                'message': 'Permission denied.',
                            }
                        )
                        continue
                    except FileNotFoundError:
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': 'not_found',
                                'message': 'Trash entry not found.',
                            }
                        )
                        continue
                    except OSError as exc:
                        reason = (
                            'other_file_system'
                            if exc.errno == errno.EXDEV
                            else 'permission'
                            if exc.errno
                            in (errno.EACCES, errno.EPERM, errno.EROFS, errno.ELOOP)
                            else 'failed'
                        )
                        refused.append(
                            {
                                'id': entry_id,
                                'reason': reason,
                                'message': _plain_error(exc),
                            }
                        )
                        continue
                    finally:
                        if entry_fd >= 0:
                            os.close(entry_fd)
                        if not moved:
                            _unclaim_trash_entry(trash_fd, claim_name, entry_id)
                    try:
                        os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                    except OSError:
                        pass
                    try:
                        os.rmdir(claim_name, dir_fd=trash_fd)
                    except OSError:
                        pass
                    restored.append({'id': entry_id, 'path': _safe_utf8(restored_path)})
                return restored, refused
            finally:
                os.close(trash_fd)

        restored, refused = identity.run(run, timeout=60)
        for item in restored:
            self.store.delete_trash_entry(username, item['id'])
        return {'restored': restored, 'refused': refused}

    # --- Background Operations APIs ---

    def start_operation(
        self,
        username: str,
        kind: Any,
        request_id: Any,
        sources: Any = None,
        ids: Any = None,
        destination: Any = None,
        on_conflict: Any = None,
        auto_sweep: bool = False,
    ) -> Dict[str, Any]:
        if not isinstance(request_id, str) or not request_id.strip():
            raise exceptions.invalid_params('request_id is required.')
        if kind not in OPERATION_KINDS:
            raise exceptions.invalid_params('Invalid operation kind.')

        identity = self._identity(username)

        # Idempotent check first so retries never hit the waiting cap
        existing = self.store.get_by_request_id(username, request_id)
        if existing is not None:
            return {'operation': self.store.to_public(existing)}

        if (
            not auto_sweep
            and self.store.count_waiting(username) >= MAX_WAITING_PER_USER
        ):
            raise exceptions.SocaException(
                error_code=errorcodes.FILE_OPERATION_BUSY,
                message=(
                    f'You already have {MAX_WAITING_PER_USER} operations waiting. '
                    'Wait for some to finish or cancel one before starting another.'
                ),
            )

        home = self._user_home(username)
        mounts = self._mounts()
        trash_root = os.path.join(home, TRASH_DIR_NAME)

        if kind == 'empty_trash':
            empty_all = ids is None
            if ids is not None:
                _check_request_list('ids', ids)
                seen_ids = set()
                clean_ids = []
                for item in ids:
                    if not isinstance(item, str) or not TRASH_ID_RE.match(item):
                        raise exceptions.invalid_params('Invalid trash entry id.')
                    if item not in seen_ids:
                        seen_ids.add(item)
                        clean_ids.append(item)
            else:
                # Fix the set at request time so anything trashed later while queued survives
                stale_seconds = self.claim_stale_seconds

                def snapshot_ids():
                    try:
                        trash_fd = _open_trash_dir(
                            home, identity.uid, mounts, create=False
                        )
                    except TrashInvalidError:
                        return []
                    if trash_fd is None:
                        return []
                    found = []
                    try:
                        _recover_stale_claims(trash_fd, identity.uid, stale_seconds)
                        with os.scandir(trash_fd) as items:
                            for entry in items:
                                if entry.name.endswith('.json'):
                                    cid = entry.name[:-5]
                                    if TRASH_ID_RE.match(cid):
                                        found.append(cid)
                    finally:
                        os.close(trash_fd)
                    return sorted(set(found))

                clean_ids = identity.run(snapshot_ids, timeout=60)

            input_items: List[Any] = clean_ids
            payload = {
                'request_id': request_id,
                'title': _build_title(
                    'empty_trash', [], clean_ids, empty_all=empty_all
                ),
                'destination': None,
                'on_conflict': None,
                'sources_count': len(clean_ids),
                'first_source': clean_ids[0] if clean_ids else '',
                'items_done': 0,
                'items_total': None,
                'bytes_done': 0,
                'bytes_total': None,
                'failures': [],
                'failures_count': 0,
                'skipped_count': 0,
                'message': None,
                'download_path': None,
                'auto_sweep': auto_sweep,
                'empty_all': empty_all,
                'overlap_paths': [trash_root],
            }
        else:
            _check_request_list('sources', sources)
            norm_sources = []
            seen_sources = set()
            for raw in sources:
                norm = _validate_abs_path(raw)
                if _is_in_trash(norm, home):
                    raise exceptions.unauthorized_access()
                if _is_protected_path(norm, home, mounts):
                    raise exceptions.unauthorized_access()
                if norm not in seen_sources:
                    seen_sources.add(norm)
                    norm_sources.append(norm)

            norm_dest = None
            conflict = None
            if kind in ('move', 'copy'):
                norm_dest = _validate_abs_path(destination)
                if (
                    _is_in_trash(norm_dest, home)
                    or _in_system_folder(norm_dest, mounts)
                    or norm_dest == '/'
                    or '.ssh' in [p for p in norm_dest.split('/') if p]
                ):
                    raise exceptions.unauthorized_access()
                conflict = 'skip' if on_conflict is None else on_conflict
                if conflict not in CONFLICT_MODES:
                    raise exceptions.invalid_params(
                        'on_conflict must be "skip" or "rename".'
                    )

            # Inspect sources and destination as the user, grouped by parent directory
            # so large selections open each parent folder only once. Do not persist st_dev.
            def inspect():
                by_parent: Dict[str, List[Tuple[int, str, str]]] = {}
                for idx, src in enumerate(norm_sources):
                    name = os.path.basename(src)
                    if not _safe_basename(name):
                        raise exceptions.unauthorized_access()
                    parent = os.path.dirname(src) or '/'
                    by_parent.setdefault(parent, []).append((idx, src, name))

                recorded: List[Optional[Dict[str, Any]]] = [None] * len(norm_sources)
                dir_devs: Dict[int, int] = {}
                for parent, entries in by_parent.items():
                    sample_src = entries[0][1]
                    try:
                        with _open_parent_dir(
                            sample_src, mounts, readable=False
                        ) as pfd:
                            for idx, src, name in entries:
                                try:
                                    info = os.lstat(name, dir_fd=pfd)
                                except FileNotFoundError:
                                    raise exceptions.file_not_found(src)
                                is_dir = stat.S_ISDIR(info.st_mode)
                                if is_dir:
                                    dir_devs[idx] = int(info.st_dev)
                                recorded[idx] = {
                                    'path': src,
                                    'ino': int(info.st_ino),
                                    'mode_type': int(stat.S_IFMT(info.st_mode)),
                                    'ctime_ns': int(info.st_ctime_ns),
                                    'is_dir': is_dir,
                                    'is_link': stat.S_ISLNK(info.st_mode),
                                    'size': int(info.st_size)
                                    if stat.S_ISREG(info.st_mode)
                                    else 0,
                                }
                    except FileNotFoundError:
                        raise exceptions.file_not_found(sample_src)

                if norm_dest is not None:
                    try:
                        with open_directory_no_follow(
                            norm_dest, mounts, readable=False
                        ) as dfd:
                            dinfo = os.fstat(dfd)
                            if not stat.S_ISDIR(dinfo.st_mode):
                                raise exceptions.invalid_params(
                                    'Destination must be a folder.'
                                )
                    except FileNotFoundError:
                        raise exceptions.file_not_found(norm_dest)
                    except OSError as exc:
                        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                            raise exceptions.invalid_params(
                                'Destination must be a folder.'
                            )
                        raise
                    if not os.access(norm_dest, os.W_OK | os.X_OK):
                        raise exceptions.unauthorized_access()
                    for idx, item in enumerate(recorded):
                        if item is not None and item['is_dir']:
                            if _is_self_or_descendant(
                                item['path'],
                                dir_devs[idx],
                                item['ino'],
                                norm_dest,
                                mounts,
                            ):
                                raise exceptions.invalid_params(
                                    'Cannot move or copy a folder into itself or a subfolder.'
                                )
                return recorded

            recorded_sources = identity.run(inspect, timeout=120)
            all_files = all(not item['is_dir'] for item in recorded_sources)
            overlap_inputs = list(norm_sources)
            if norm_dest is not None:
                overlap_inputs.append(norm_dest)
            input_items = recorded_sources
            payload = {
                'request_id': request_id,
                'title': _build_title(kind, norm_sources),
                'destination': norm_dest,
                'on_conflict': conflict,
                'sources_count': len(recorded_sources),
                'first_source': norm_sources[0],
                'items_done': 0,
                'items_total': len(recorded_sources) if all_files else None,
                'bytes_done': 0,
                'bytes_total': sum(item['size'] for item in recorded_sources)
                if all_files
                else None,
                'failures': [],
                'failures_count': 0,
                'skipped_count': 0,
                'message': None,
                'download_path': None,
                'auto_sweep': False,
                'empty_all': False,
                'overlap_paths': _collapse_overlap_paths(overlap_inputs),
            }

        op, created = self.store.create_operation(
            username=username,
            request_id=request_id,
            kind=kind,
            payload=payload,
            now=self._clock(),
            input_items=input_items,
        )
        if created:
            self._wake.set()
        return {'operation': self.store.to_public(op)}

    def list_operations(self, username: str) -> Dict[str, Any]:
        # Verify caller is enabled and valid
        self._identity(username)
        now = self._now()
        cutoff = now - FINISHED_VISIBLE_SECONDS
        active = []
        finished = []
        for op in self.store.list_user_operations(username):
            if op['dismissed']:
                continue
            if op['state'] in ACTIVE_STATES:
                active.append(op)
            elif op['finished_at'] is not None and op['finished_at'] >= cutoff:
                finished.append(op)
        active.sort(key=lambda item: (item['order_key'],), reverse=True)
        finished.sort(
            key=lambda item: (-(item['finished_at'] or item['updated_at']), item['id'])
        )
        return {'operations': [self.store.to_public(op) for op in active + finished]}

    def cancel_operation(self, username: str, operation_id: Any) -> Dict[str, Any]:
        self._identity(username)
        if not isinstance(operation_id, str) or not operation_id:
            raise exceptions.invalid_params('operation_id is required.')
        updated = self.store.cancel_operation(username, operation_id, self._now())
        if updated is None:
            raise exceptions.invalid_params('Operation not found.')
        with self._lock:
            claim_map = self._cancel_events.get(operation_id)
            if claim_map is not None:
                for event in claim_map.values():
                    event.set()
        return {'operation': self.store.to_public(updated)}

    def dismiss_operation(self, username: str, operation_id: Any) -> Dict[str, Any]:
        self._identity(username)
        if not isinstance(operation_id, str) or not operation_id:
            raise exceptions.invalid_params('operation_id is required.')
        self.store.dismiss_operation(username, operation_id)
        return {}

    # --- Scheduling & Worker Loop ---

    def _op_overlap_paths(self, op: Dict[str, Any]) -> List[str]:
        payload = op['payload']
        existing = payload.get('overlap_paths')
        if isinstance(existing, list) and existing:
            return existing
        if op['kind'] == 'empty_trash':
            try:
                return [os.path.join(self._user_home(op['username']), TRASH_DIR_NAME)]
            except Exception:
                return [TRASH_DIR_NAME]
        paths = [
            src['path']
            for src in (payload.get('sources') or [])
            if isinstance(src, dict) and src.get('path')
        ]
        if payload.get('destination'):
            paths.append(payload['destination'])
        return _collapse_overlap_paths(paths)

    @staticmethod
    def _ops_overlap(paths_a: List[str], paths_b: List[str]) -> bool:
        for pa in paths_a:
            for pb in paths_b:
                if _paths_overlap(pa, pb):
                    return True
        return False

    def _claim_next(self) -> Optional[Dict[str, Any]]:
        now = self._now()
        queue_rows = self.store.list_queue()
        if not queue_rows:
            return None

        running_counts: Dict[str, int] = {}
        running_paths_by_user: Dict[str, List[List[str]]] = {}
        claimable_by_user: Dict[str, List[Dict[str, Any]]] = {}
        account_cache: Dict[str, str] = {}

        for row in queue_rows:
            username = row['username']
            op_id = row['op_id']
            op = self.store.get_operation(username, op_id)
            if op is None or op['state'] in TERMINAL_STATES:
                self.store.remove_queue_entry(row['record'])
                continue
            if op['state'] == 'cancelling':
                if op['lease_until'] < now:
                    done = self.store.finish_expired_cancelling(username, op_id, now)
                    if done is not None:
                        self.store.remove_queue_entry(row['record'])
                else:
                    running_counts[username] = running_counts.get(username, 0) + 1
                    running_paths_by_user.setdefault(username, []).append(
                        self._op_overlap_paths(op)
                    )
                continue
            if op['state'] == 'running' and op['lease_until'] >= now:
                running_counts[username] = running_counts.get(username, 0) + 1
                running_paths_by_user.setdefault(username, []).append(
                    self._op_overlap_paths(op)
                )
                continue
            # Queued, or running with expired lease: enforce attempt cap first
            if op['attempts'] >= self.max_attempts:
                failed = self.store.fail_exhausted_operation(
                    username, op_id, now, op['payload'], self.max_attempts
                )
                if failed is not None:
                    self.store.remove_queue_entry(row['record'])
                continue
            status = account_cache.get(username)
            if status is None:
                status = self._account_status(username)
                account_cache[username] = status
            if status == 'disabled':
                failed = self.store.fail_disabled_queued(
                    username, op_id, now, op['payload']
                )
                if failed is not None:
                    self.store.remove_queue_entry(row['record'])
                continue
            if status == 'error':
                # Transient account lookup error: keep work queued and retry later
                continue
            claimable_by_user.setdefault(username, []).append(op)

        if not claimable_by_user:
            return None

        # Enforce strict request order and serialize overlapping operations per person
        unblocked_by_user: Dict[str, List[Dict[str, Any]]] = {}
        for user, ops in claimable_by_user.items():
            if running_counts.get(user, 0) >= MAX_RUNNING_PER_USER:
                continue
            ops.sort(key=lambda item: (item['order_key'],))
            active_sets = list(running_paths_by_user.get(user, []))
            earlier_sets: List[List[str]] = []
            ready: List[Dict[str, Any]] = []
            for candidate in ops:
                cand_paths = self._op_overlap_paths(candidate)
                blocked = any(
                    self._ops_overlap(cand_paths, other) for other in active_sets
                ) or any(self._ops_overlap(cand_paths, other) for other in earlier_sets)
                earlier_sets.append(cand_paths)
                if not blocked:
                    ready.append(candidate)
            if ready:
                unblocked_by_user[user] = ready

        eligible_users = list(unblocked_by_user.keys())
        if not eligible_users:
            return None

        with self._lock:
            last_user = self._last_served_user

        eligible_users.sort(
            key=lambda user: (
                running_counts.get(user, 0),
                1 if user == last_user and len(eligible_users) > 1 else 0,
                unblocked_by_user[user][0]['order_key'],
                user,
            )
        )

        for user in eligible_users:
            for candidate in unblocked_by_user[user]:
                claim_owner = f'{self.replica_id}:{secrets.token_hex(8)}'
                claimed = self.store.claim_operation(
                    user,
                    candidate['id'],
                    claim_owner,
                    now,
                    self.lease_seconds,
                    self.max_attempts,
                )
                if claimed is not None:
                    with self._lock:
                        self._last_served_user = user
                    return claimed
        return None

    def run_once(self) -> bool:
        """Claim and execute at most one operation. Returns True if one ran."""
        claimed = self._claim_next()
        if claimed is None:
            return False
        self._execute_operation(claimed)
        return True

    def _worker_loop(self) -> None:
        while not self._stop.is_set():
            try:
                did_work = self.run_once()
                if did_work:
                    continue
            except Exception:
                self.logger.exception('File operation worker step failed')
            self._wake.wait(self.worker_poll_seconds)
            self._wake.clear()

    # --- Leader 7-Day Trash Sweep ---

    def sweep_due_trash(self) -> int:
        """Leader-only: queue batched empty_trash operations for due 7-day trash entries."""
        if hasattr(self.context, 'is_leader') and not self.context.is_leader():
            return 0
        now = self._now()
        if now < MIN_VALID_EPOCH:
            self.logger.warning('System clock is invalid; skipping trash sweep.')
            return 0

        lock = (
            self.context.distributed_lock()
            if hasattr(self.context, 'distributed_lock')
            else None
        )
        lock_key = 'file-operations-trash-sweep'
        if lock is not None:
            lock.acquire(key=lock_key)
        try:
            if hasattr(self.context, 'is_leader') and not self.context.is_leader():
                return 0
            # Rows of accounts that cannot be swept now stay, oldest first: read past them,
            # or enough of them would keep everyone else's Trash from ever emptying
            by_user: Dict[str, Dict[str, int]] = {}
            sweepable: Dict[str, bool] = {}
            taken = 0
            for row in self.store.iter_due_trash(now):
                username = row.get('username')
                entry_id = row.get('entry_id')
                empties_at = row.get('empties_at')
                if (
                    not username
                    or not isinstance(entry_id, str)
                    or not TRASH_ID_RE.match(entry_id)
                    or not _is_valid_epoch(empties_at)
                ):
                    continue
                if username not in sweepable:
                    sweepable[username] = self._can_sweep(username)
                ids = by_user.setdefault(username, {})
                if not sweepable[username] or len(ids) >= SWEEP_BATCH_SIZE:
                    continue
                ids[entry_id] = int(empties_at)
                taken += 1
                if taken >= SWEEP_BATCH_SIZE * 4:
                    break
            db_now = self.store.server_time()
            if db_now is not None and abs(now - db_now) > MAX_CLOCK_SKEW_SECONDS:
                self.logger.warning(
                    'System clock disagrees with database time; skipping trash sweep.'
                )
                return 0
            effective_now = min(now, db_now) if db_now is not None else now

            queued = 0
            for username, ids in by_user.items():
                batch_ids = sorted(i for i, due in ids.items() if due <= effective_now)
                if not batch_ids:
                    continue
                day_bucket = effective_now // 86400
                digest = hashlib.sha256(
                    ','.join(batch_ids).encode('utf-8')
                ).hexdigest()[:12]
                request_id = f'auto-sweep:{username}:{day_bucket}:{digest}'
                try:
                    self.start_operation(
                        username=username,
                        kind='empty_trash',
                        request_id=request_id,
                        ids=batch_ids,
                        auto_sweep=True,
                    )
                    queued += 1
                except Exception as exc:
                    self.logger.warning(
                        f'Could not queue trash sweep operation: {type(exc).__name__}'
                    )
            return queued
        finally:
            if lock is not None:
                lock.release(key=lock_key)

    def _can_sweep(self, username: str) -> bool:
        if self._account_status(username) != 'enabled':
            return False
        # Avoid piling up duplicate auto-sweep operations for the same user
        return not any(
            op['kind'] == 'empty_trash'
            and op['state'] in ACTIVE_STATES
            and op['payload'].get('auto_sweep')
            for op in self.store.list_user_operations(username)
        )

    def _sweep_loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.sweep_due_trash()
            except Exception:
                self.logger.exception('Trash sweep check failed')
            self._stop.wait(self.sweep_interval_seconds)

    # --- Operation Execution ---

    def _execute_operation(self, op: Dict[str, Any]) -> None:
        username = op['username']
        op_id = op['id']
        claim_owner = op['owner']
        kind = op['kind']
        resumed = op['attempts'] > 1
        payload = dict(op['payload'])
        cancel_event = threading.Event()
        with self._lock:
            self._cancel_events.setdefault(op_id, {})[claim_owner] = cancel_event

        start_mono = time.monotonic()
        lease_margin = min(2.0, self.lease_seconds * 0.15)
        state_box = {
            'cancelled': False,
            'disabled': False,
            'lease_lost': False,
            'last_renew': start_mono,
            'last_flush': start_mono,
            'next_renew_retry': 0.0,
            'lease_expires_mono': start_mono + self.lease_seconds,
            'last_account_check': start_mono,
        }

        def flush_payload(force: bool = False) -> bool:
            mono = time.monotonic()
            if (
                not force
                and mono - state_box['last_flush'] < PROGRESS_FLUSH_SECONDS
                and mono - state_box['last_renew'] < self.lease_renew_seconds
            ):
                return True
            if (
                state_box['next_renew_retry'] > mono
                and mono < state_box['lease_expires_mono'] - lease_margin
            ):
                return True
            try:
                updated = self.store.renew_lease(
                    username,
                    op_id,
                    claim_owner,
                    self._now(),
                    self.lease_seconds,
                    payload,
                )
            except Exception as exc:
                self.logger.warning(
                    f'Lease renewal failed transiently: {type(exc).__name__}'
                )
                now_mono = time.monotonic()
                if now_mono >= state_box['lease_expires_mono'] - lease_margin:
                    state_box['lease_lost'] = True
                    return False
                state_box['next_renew_retry'] = now_mono + min(
                    1.0, max(0.05, self.lease_renew_seconds / 2.0)
                )
                return True
            after_mono = time.monotonic()
            state_box['last_renew'] = after_mono
            state_box['last_flush'] = after_mono
            state_box['next_renew_retry'] = 0.0
            if updated is None:
                state_box['lease_lost'] = True
                return False
            state_box['lease_expires_mono'] = after_mono + self.lease_seconds
            if updated['state'] == 'cancelling':
                state_box['cancelled'] = True
            return True

        def on_progress(data: Dict[str, Any]) -> None:
            payload['items_done'] = int(data.get('items_done', payload['items_done']))
            payload['bytes_done'] = int(data.get('bytes_done', payload['bytes_done']))
            payload['failures'] = list(data.get('failures', payload['failures']))[
                :MAX_FAILURES
            ]
            payload['failures_count'] = int(
                data.get('failures_count', payload['failures_count'])
            )
            if 'skipped_count' in data:
                payload['skipped_count'] = int(data['skipped_count'])
            if 'next_source_index' in data:
                payload['next_source_index'] = int(data['next_source_index'])
            if 'active_source' in data:
                payload['active_source'] = data['active_source']
            if 'download_path' in data:
                payload['download_path'] = data['download_path']
            flush_payload(force=bool(data.get('flush')))

        def is_cancelled() -> bool:
            if self._stop.is_set():
                return True
            if (
                cancel_event.is_set()
                or state_box['cancelled']
                or state_box['lease_lost']
            ):
                return True
            mono = time.monotonic()
            if mono >= state_box['lease_expires_mono'] - lease_margin:
                if not flush_payload(force=True):
                    return True
            if mono - state_box['last_account_check'] >= ACCOUNT_CHECK_SECONDS:
                state_box['last_account_check'] = mono
                status = self._account_status(username)
                if status == 'disabled':
                    state_box['disabled'] = True
                    return True
            if mono - state_box['last_renew'] >= self.lease_renew_seconds:
                if not flush_payload(force=True):
                    return True
                if state_box['cancelled']:
                    return True
            return False

        try:
            acct_status = self._account_status(username)
            if acct_status == 'error':
                self.store.requeue_operation(
                    username,
                    op_id,
                    claim_owner,
                    self._now(),
                    payload,
                    decrement_attempt=True,
                )
                return
            if acct_status == 'disabled':
                state_box['disabled'] = True
                payload['message'] = 'Account is disabled.'
                self.store.complete_operation(
                    username, op_id, claim_owner, 'failed', self._now(), payload
                )
                self.store.remove_queue_entry(payload.get('queue_record'))
                return
            try:
                identity = self._identity(username)
            except exceptions.SocaException as exc:
                if exc.error_code == errorcodes.UNAUTHORIZED_ACCESS:
                    state_box['disabled'] = True
                    payload['message'] = 'Account is disabled.'
                    self.store.complete_operation(
                        username, op_id, claim_owner, 'failed', self._now(), payload
                    )
                    self.store.remove_queue_entry(payload.get('queue_record'))
                    return
                self.store.requeue_operation(
                    username,
                    op_id,
                    claim_owner,
                    self._now(),
                    payload,
                    decrement_attempt=True,
                )
                return

            home = self._user_home(username)
            mounts = self._mounts()

            fallback_inputs = (
                payload.get('ids') if kind == 'empty_trash' else payload.get('sources')
            )
            input_items = self.store.load_input_items(
                username, op_id, fallback=fallback_inputs
            )
            if not flush_payload(force=False):
                return

            # Pre-fetch trash records for empty_trash so the worker can cross-check record + json
            trash_records = None
            if kind == 'empty_trash':
                trash_records = self.store.list_trash_records(username)
                if not flush_payload(force=False):
                    return

            db_now = self.store.server_time()
            heartbeat_timeout = max(
                0.5, min(self.lease_seconds * 0.75, self.lease_seconds - 1.0)
            )

            result = identity.run(
                self._run_worker,
                identity,
                op_id,
                kind,
                payload,
                input_items,
                home,
                mounts,
                resumed,
                self._now(),
                db_now,
                trash_records,
                self._after_copy_hook,
                self.claim_stale_seconds,
                timeout=None,
                on_progress=on_progress,
                is_cancelled=is_cancelled,
                poll_interval=0.2,
                heartbeat_timeout=heartbeat_timeout,
            )

            # Update final state from worker result
            payload['items_done'] = int(result['items_done'])
            payload['bytes_done'] = int(result['bytes_done'])
            payload['failures'] = list(result['failures'])[:MAX_FAILURES]
            payload['failures_count'] = int(result['failures_count'])
            payload['skipped_count'] = int(
                result.get('skipped_count', payload.get('skipped_count', 0))
            )
            payload['next_source_index'] = int(
                result.get('next_source_index', payload.get('next_source_index', 0))
            )
            payload['active_source'] = result.get('active_source')
            if result.get('download_path') is not None:
                payload['download_path'] = result['download_path']

            # Renew lease while cleaning up trash database records
            for removed_id in result.get('removed_trash_ids') or []:
                if not flush_payload(force=False):
                    return
                self.store.delete_trash_entry(username, removed_id)
            for warning in result.get('warnings') or []:
                self.logger.warning(warning)

            if (
                self._stop.is_set()
                and not state_box['cancelled']
                and not state_box['disabled']
            ):
                self.store.renew_lease(
                    username, op_id, claim_owner, self._now(), 0, payload
                )
                return

            if state_box['lease_lost']:
                return

            skipped = int(payload.get('skipped_count', 0))
            skip_note = (
                f'{skipped} skipped: already at the destination'
                if skipped > 0
                else None
            )

            if state_box['disabled']:
                final_state = 'failed'
                payload['message'] = 'Account is disabled.'
            elif state_box['cancelled'] or result.get('cancelled'):
                final_state = 'cancelled'
                payload['message'] = 'Operation was cancelled.'
            elif payload['failures_count'] == 0:
                final_state = 'done'
                payload['message'] = result.get('message') or skip_note
            elif (
                payload['items_done'] > 0 or payload.get('download_path') or skipped > 0
            ):
                final_state = 'partial'
                count = payload['failures_count']
                base_msg = (
                    f'{count} item{"s" if count != 1 else ""} could not be processed.'
                )
                payload['message'] = (
                    f'{base_msg} {skip_note}' if skip_note else base_msg
                )
            else:
                final_state = 'failed'
                payload['message'] = (
                    payload['failures'][0]['message']
                    if payload['failures']
                    else 'Operation failed.'
                )

            completed = self.store.complete_operation(
                username, op_id, claim_owner, final_state, self._now(), payload
            )
            if completed is not None:
                self.store.remove_queue_entry(payload.get('queue_record'))

        except IdentityWorkerCancelled:
            if (
                self._stop.is_set()
                and not state_box['cancelled']
                and not state_box['disabled']
            ):
                return
            if state_box['lease_lost']:
                return
            if state_box['disabled']:
                final_state = 'failed'
                payload['message'] = 'Account is disabled.'
            else:
                final_state = 'cancelled'
                payload['message'] = 'Operation was cancelled.'
            completed = self.store.complete_operation(
                username, op_id, claim_owner, final_state, self._now(), payload
            )
            if completed is not None:
                self.store.remove_queue_entry(payload.get('queue_record'))
        except IdentityWorkerCrashed:
            self.logger.warning(
                f'File operation worker stopped unexpectedly on attempt {op["attempts"]}'
            )
            if state_box['lease_lost'] or self._stop.is_set():
                return
            if op['attempts'] < self.max_attempts:
                self.store.requeue_operation(
                    username,
                    op_id,
                    claim_owner,
                    self._now(),
                    payload,
                    decrement_attempt=False,
                )
                self._wake.set()
            else:
                payload['message'] = 'Operation stopped unexpectedly.'
                completed = self.store.complete_operation(
                    username, op_id, claim_owner, 'failed', self._now(), payload
                )
                if completed is not None:
                    self.store.remove_queue_entry(payload.get('queue_record'))
        except Exception as exc:
            self.logger.exception('File operation execution failed')
            if not state_box['lease_lost'] and not self._stop.is_set():
                payload['message'] = _plain_error(exc)
                completed = self.store.complete_operation(
                    username, op_id, claim_owner, 'failed', self._now(), payload
                )
                if completed is not None:
                    self.store.remove_queue_entry(payload.get('queue_record'))
        finally:
            with self._lock:
                claim_map = self._cancel_events.get(op_id)
                if claim_map is not None:
                    claim_map.pop(claim_owner, None)
                    if not claim_map:
                        self._cancel_events.pop(op_id, None)

    @staticmethod
    def _run_worker(
        identity: UserIdentity,
        op_id: str,
        kind: str,
        payload: Dict[str, Any],
        input_items: List[Any],
        home: str,
        mounts: List[str],
        resumed: bool,
        now: int,
        db_now: Optional[int],
        trash_records: Optional[Dict[str, Dict[str, Any]]],
        after_copy_hook: Optional[Callable[[str, int, str], None]],
        claim_stale_seconds: float,
    ) -> Dict[str, Any]:
        progress = _WorkerProgress(
            identity=identity,
            items_done=int(payload.get('items_done', 0)),
            bytes_done=int(payload.get('bytes_done', 0)),
            failures=payload.get('failures') or [],
            failures_count=int(payload.get('failures_count', 0)),
            skipped_count=int(payload.get('skipped_count', 0)),
            next_source_index=int(payload.get('next_source_index', 0)),
            active_source=payload.get('active_source'),
        )
        if kind == 'delete':
            return FileOperationsService._worker_delete(
                input_items, home, mounts, resumed, progress
            )
        if kind == 'empty_trash':
            return FileOperationsService._worker_empty_trash(
                identity,
                input_items,
                bool(payload.get('auto_sweep')),
                home,
                mounts,
                now,
                db_now,
                trash_records or {},
                progress,
                claim_stale_seconds,
            )
        if kind == 'copy':
            return FileOperationsService._worker_copy_or_move(
                op_id,
                input_items,
                payload['destination'],
                payload['on_conflict'] or 'skip',
                home,
                mounts,
                delete_source=False,
                resumed=resumed,
                progress=progress,
                after_copy_hook=after_copy_hook,
            )
        if kind == 'move':
            return FileOperationsService._worker_copy_or_move(
                op_id,
                input_items,
                payload['destination'],
                payload['on_conflict'] or 'skip',
                home,
                mounts,
                delete_source=True,
                resumed=resumed,
                progress=progress,
                after_copy_hook=after_copy_hook,
            )
        if kind == 'archive':
            return FileOperationsService._worker_archive(
                op_id,
                input_items,
                home,
                mounts,
                progress,
            )
        raise exceptions.invalid_params('Unknown operation kind.')

    @staticmethod
    def _worker_delete(
        sources: List[Dict[str, Any]],
        home: str,
        mounts: List[str],
        resumed: bool,
        progress: _WorkerProgress,
    ) -> Dict[str, Any]:
        sync_checkpoints = len(sources) <= 500
        start_idx = max(0, int(progress.next_source_index))
        for idx in range(start_idx, len(sources)):
            if progress.check_cancelled():
                break
            src = sources[idx]
            path = src['path']
            active = progress.active_source
            source_resumed = (
                resumed and isinstance(active, dict) and active.get('index') == idx
            )
            if not source_resumed:
                if not progress.checkpoint(
                    active_source={'index': idx}, sync=sync_checkpoints
                ):
                    break
            if _is_in_trash(path, home) or _is_protected_path(path, home, mounts):
                progress.add_failure(path, 'Item is protected.')
                progress.checkpoint(
                    next_source_index=idx + 1,
                    active_source=None,
                    sync=sync_checkpoints,
                )
                continue
            name = os.path.basename(path)
            try:
                with _open_parent_dir(path, mounts, readable=False) as parent_fd:
                    try:
                        info = os.lstat(name, dir_fd=parent_fd)
                    except FileNotFoundError:
                        if source_resumed or (resumed and not sync_checkpoints):
                            # Already deleted by the interrupted attempt on this source
                            progress.checkpoint(
                                next_source_index=idx + 1,
                                active_source=None,
                                sync=sync_checkpoints,
                            )
                            continue
                        progress.add_failure(path, 'Item not found.')
                        progress.checkpoint(
                            next_source_index=idx + 1,
                            active_source=None,
                            sync=sync_checkpoints,
                        )
                        continue
                    if not _matches_recorded_source(info, src, check_ctime=True):
                        progress.add_failure(
                            path, 'Item changed before the operation started.'
                        )
                        progress.checkpoint(
                            next_source_index=idx + 1,
                            active_source=None,
                            sync=sync_checkpoints,
                        )
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        try:
                            root_fd = os.open(name, DIR_READ_FLAGS, dir_fd=parent_fd)
                        except OSError as exc:
                            progress.add_failure(path, _plain_error(exc))
                            progress.checkpoint(
                                next_source_index=idx + 1,
                                active_source=None,
                                sync=sync_checkpoints,
                            )
                            continue
                        try:
                            rinfo = os.fstat(root_fd)
                            if not _matches_recorded_source(
                                rinfo, src, check_ctime=False
                            ):
                                progress.add_failure(
                                    path, 'Item changed before the operation started.'
                                )
                                progress.checkpoint(
                                    next_source_index=idx + 1,
                                    active_source=None,
                                    sync=sync_checkpoints,
                                )
                                continue
                            clean = _delete_tree_fd(
                                path, root_fd, rinfo.st_dev, progress
                            )
                        finally:
                            os.close(root_fd)
                        if clean and not progress.check_cancelled():
                            try:
                                os.rmdir(name, dir_fd=parent_fd)
                                progress.add_done(items=1, nbytes=0)
                            except OSError as exc:
                                progress.add_failure(path, _plain_error(exc))
                    else:
                        os.unlink(name, dir_fd=parent_fd)
                        size = info.st_size if stat.S_ISREG(info.st_mode) else 0
                        progress.add_done(items=1, nbytes=size)
            except OSError as exc:
                progress.add_failure(path, _plain_error(exc))
            if not progress.check_cancelled():
                progress.checkpoint(
                    next_source_index=idx + 1,
                    active_source=None,
                    sync=sync_checkpoints,
                )
        progress.emit(force=True)
        return progress.snapshot()

    @staticmethod
    def _worker_empty_trash(
        identity: UserIdentity,
        ids: Optional[List[str]],
        auto_sweep: bool,
        home: str,
        mounts: List[str],
        now: int,
        db_now: Optional[int],
        trash_records: Dict[str, Dict[str, Any]],
        progress: _WorkerProgress,
        claim_stale_seconds: float,
    ) -> Dict[str, Any]:
        warnings = []
        removed_ids = []
        if auto_sweep and now < MIN_VALID_EPOCH:
            warnings.append('Trash sweep skipped: system clock is invalid.')
            return progress.snapshot(
                {'removed_trash_ids': removed_ids, 'warnings': warnings}
            )
        if (
            auto_sweep
            and db_now is not None
            and abs(now - db_now) > MAX_CLOCK_SKEW_SECONDS
        ):
            warnings.append(
                'Trash sweep skipped: system clock disagrees with database time.'
            )
            return progress.snapshot(
                {'removed_trash_ids': removed_ids, 'warnings': warnings}
            )
        effective_now = min(now, db_now) if (auto_sweep and db_now is not None) else now
        try:
            trash_fd = _open_trash_dir(home, identity.uid, mounts, create=False)
        except TrashInvalidError as exc:
            warnings.append(f'Trash directory verification failed: {exc}')
            if not auto_sweep:
                progress.add_failure(os.path.join(home, TRASH_DIR_NAME), str(exc))
            return progress.snapshot(
                {'removed_trash_ids': removed_ids, 'warnings': warnings}
            )
        if trash_fd is None:
            if ids:
                removed_ids.extend(
                    i for i in ids if isinstance(i, str) and TRASH_ID_RE.match(i)
                )
            return progress.snapshot(
                {'removed_trash_ids': removed_ids, 'warnings': warnings}
            )

        try:
            _recover_stale_claims(trash_fd, identity.uid, claim_stale_seconds)
            trash_dev = os.fstat(trash_fd).st_dev
            fs_now = None
            if auto_sweep:
                fs_now = _probe_fs_time(trash_fd)
                if fs_now is not None and abs(now - fs_now) > MAX_CLOCK_SKEW_SECONDS:
                    warnings.append(
                        'Trash sweep skipped: system clock disagrees with file system time.'
                    )
                    return progress.snapshot(
                        {'removed_trash_ids': removed_ids, 'warnings': warnings}
                    )
                if fs_now is None and db_now is None:
                    warnings.append(
                        'Trash sweep skipped: could not verify clock against an independent source.'
                    )
                    return progress.snapshot(
                        {'removed_trash_ids': removed_ids, 'warnings': warnings}
                    )

            candidate_ids = list(ids or [])
            for entry_id in candidate_ids:
                if progress.check_cancelled():
                    break
                if not isinstance(entry_id, str) or not TRASH_ID_RE.match(entry_id):
                    warnings.append('Skipped invalid trash entry id.')
                    continue
                json_data, json_info = _read_trash_json_with_stat(trash_fd, entry_id)
                record = trash_records.get(entry_id)

                if json_data is None:
                    if _has_active_claim(trash_fd, entry_id):
                        continue
                    if not _entry_exists(trash_fd, entry_id):
                        # Already removed by an earlier empty or restore
                        removed_ids.append(entry_id)
                        continue
                    warnings.append('Left trash entry with missing or unreadable json.')
                    if not auto_sweep:
                        progress.add_failure(
                            entry_id, 'Trash entry metadata is invalid.'
                        )
                    continue

                if auto_sweep:
                    if not isinstance(record, dict):
                        warnings.append('Left trash entry without a matching record.')
                        continue
                    if (
                        record.get('id') != entry_id
                        or record.get('name') != _safe_utf8(json_data['name'])
                        or record.get('original_path')
                        != _safe_utf8(json_data['original_path'])
                    ):
                        warnings.append(
                            'Left trash entry with mismatched record and json.'
                        )
                        continue
                    rec_trashed = record.get('trashed_at')
                    rec_empties = record.get('empties_at')
                    js_trashed = json_data.get('trashed_at')
                    js_empties = json_data.get('empties_at')
                    if not (
                        _is_valid_epoch(rec_trashed)
                        and _is_valid_epoch(rec_empties)
                        and _is_valid_epoch(js_trashed)
                        and _is_valid_epoch(js_empties)
                    ):
                        warnings.append('Left trash entry with invalid timestamps.')
                        continue
                    if rec_trashed > effective_now or js_trashed > effective_now:
                        warnings.append('Left trash entry with a future date.')
                        continue
                    if rec_empties < rec_trashed or js_empties < js_trashed:
                        warnings.append(
                            'Left trash entry with inconsistent retention dates.'
                        )
                        continue
                    effective_trashed = max(rec_trashed, js_trashed)
                    effective_empties = max(
                        rec_empties,
                        js_empties,
                        effective_trashed + TRASH_RETENTION_SECONDS,
                    )
                    if effective_now < effective_empties:
                        warnings.append('Left trash entry not yet due for emptying.')
                        continue
                    if (
                        fs_now is not None
                        and json_info is not None
                        and (fs_now - float(json_info.st_mtime))
                        < (TRASH_RETENTION_SECONDS - 1)
                    ):
                        warnings.append(
                            'Left trash entry whose file system age is under retention.'
                        )
                        continue
                elif record is not None:
                    if record.get('id') != entry_id or record.get('name') != _safe_utf8(
                        json_data['name']
                    ):
                        warnings.append(
                            'Left trash entry with mismatched record and json.'
                        )
                        progress.add_failure(
                            json_data['original_path'],
                            'Trash entry metadata is invalid.',
                        )
                        continue

                # Atomically claim the entry folder so restore and empty can never both act on it
                claim_name = _claim_trash_entry(trash_fd, entry_id, 'empty')
                if claim_name is None:
                    if _has_active_claim(trash_fd, entry_id):
                        # Another operation (such as restore) won the claim; leave metadata alone
                        continue
                    try:
                        os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                    except OSError:
                        pass
                    removed_ids.append(entry_id)
                    continue

                try:
                    entry_fd = os.open(claim_name, DIR_READ_FLAGS, dir_fd=trash_fd)
                except OSError as exc:
                    _unclaim_trash_entry(trash_fd, claim_name, entry_id)
                    warnings.append('Left unreadable trash entry directory.')
                    if not auto_sweep:
                        progress.add_failure(
                            json_data['original_path'], _plain_error(exc)
                        )
                    continue

                def _touch_claim() -> None:
                    try:
                        os.utime(claim_name, dir_fd=trash_fd, follow_symlinks=False)
                    except (OSError, NotImplementedError):
                        pass

                clean = False
                wrong_fs = False
                try:
                    einfo = os.fstat(entry_fd)
                    if einfo.st_dev != trash_dev:
                        warnings.append('Left trash entry on another file system.')
                        wrong_fs = True
                    else:
                        entry_display = json_data['original_path']
                        clean = _delete_tree_fd(
                            entry_display,
                            entry_fd,
                            trash_dev,
                            progress,
                            on_heartbeat=_touch_claim,
                        )
                finally:
                    os.close(entry_fd)

                if wrong_fs:
                    _unclaim_trash_entry(trash_fd, claim_name, entry_id)
                    continue

                if clean and not progress.check_cancelled():
                    try:
                        os.rmdir(claim_name, dir_fd=trash_fd)
                        try:
                            os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                        except FileNotFoundError:
                            pass
                        removed_ids.append(entry_id)
                    except OSError as exc:
                        _unclaim_trash_entry(trash_fd, claim_name, entry_id)
                        progress.add_failure(
                            json_data['original_path'], _plain_error(exc)
                        )
                else:
                    if _is_dir_empty_fd(trash_fd, claim_name):
                        try:
                            os.rmdir(claim_name, dir_fd=trash_fd)
                            try:
                                os.unlink(f'{entry_id}.json', dir_fd=trash_fd)
                            except FileNotFoundError:
                                pass
                            removed_ids.append(entry_id)
                        except OSError:
                            _unclaim_trash_entry(trash_fd, claim_name, entry_id)
                    else:
                        _unclaim_trash_entry(trash_fd, claim_name, entry_id)
        finally:
            os.close(trash_fd)

        progress.emit(force=True)
        return progress.snapshot(
            {'removed_trash_ids': removed_ids, 'warnings': warnings}
        )

    @staticmethod
    def _worker_copy_or_move(
        op_id: str,
        sources: List[Dict[str, Any]],
        destination: str,
        on_conflict: str,
        home: str,
        mounts: List[str],
        delete_source: bool,
        resumed: bool,
        progress: _WorkerProgress,
        after_copy_hook: Optional[Callable[[str, int, str], None]],
    ) -> Dict[str, Any]:
        if (
            _is_in_trash(destination, home)
            or _in_system_folder(destination, mounts)
            or destination == '/'
            or '.ssh' in [p for p in destination.split('/') if p]
        ):
            progress.add_failure(destination, 'Destination is not allowed.')
            return progress.snapshot()

        sync_checkpoints = len(sources) <= 500
        start_idx = max(0, int(progress.next_source_index))

        try:
            with open_directory_no_follow(
                destination, mounts, readable=False
            ) as dst_fd:
                dst_info = os.fstat(dst_fd)
                if resumed:
                    try:
                        with open_directory_no_follow(
                            destination, mounts
                        ) as listing_fd:
                            _cleanup_stale_temps(listing_fd, f'.idea-copy-{op_id[:8]}-')
                    except OSError:
                        pass
                for idx in range(start_idx, len(sources)):
                    if progress.check_cancelled():
                        break
                    src = sources[idx]
                    path = src['path']
                    src_name = os.path.basename(path)

                    active = progress.active_source
                    source_resumed = (
                        resumed
                        and isinstance(active, dict)
                        and active.get('index') == idx
                    )
                    recorded_placed = bool(source_resumed and active.get('placed'))
                    recorded_placed_ino = (
                        active.get('placed_ino') if source_resumed else None
                    )
                    target_name = (
                        active.get('target_name')
                        if (source_resumed and active.get('target_name'))
                        else src_name
                    )

                    if _is_in_trash(path, home) or _is_protected_path(
                        path, home, mounts
                    ):
                        progress.add_failure(path, 'Item is protected.')
                        progress.checkpoint(
                            next_source_index=idx + 1,
                            active_source=None,
                            sync=sync_checkpoints,
                        )
                        continue

                    if not source_resumed:
                        if not progress.checkpoint(
                            active_source={
                                'index': idx,
                                'target_name': target_name,
                                'placed': False,
                                'placed_ino': None,
                            },
                            sync=sync_checkpoints,
                        ):
                            break

                    def _mark_placed(placed_name: str, placed_ino: int) -> None:
                        progress.checkpoint(
                            active_source={
                                'index': idx,
                                'target_name': placed_name,
                                'placed': True,
                                'placed_ino': placed_ino,
                            },
                            sync=True,
                        )

                    try:
                        with _open_parent_dir(
                            path, mounts, readable=False
                        ) as src_parent_fd:
                            try:
                                info = os.lstat(src_name, dir_fd=src_parent_fd)
                            except FileNotFoundError:
                                if source_resumed and delete_source and recorded_placed:
                                    # Move already placed destination and unlinked source before crash
                                    progress.checkpoint(
                                        next_source_index=idx + 1,
                                        active_source=None,
                                        sync=sync_checkpoints,
                                    )
                                    continue
                                progress.add_failure(path, 'Item not found.')
                                progress.checkpoint(
                                    next_source_index=idx + 1,
                                    active_source=None,
                                    sync=sync_checkpoints,
                                )
                                continue
                            if not _matches_recorded_source(
                                info,
                                src,
                                check_ctime=not (source_resumed and recorded_placed),
                            ):
                                progress.add_failure(
                                    path, 'Item changed before the operation started.'
                                )
                                progress.checkpoint(
                                    next_source_index=idx + 1,
                                    active_source=None,
                                    sync=sync_checkpoints,
                                )
                                continue
                            if stat.S_ISDIR(info.st_mode) and _is_self_or_descendant(
                                path, info.st_dev, info.st_ino, destination, mounts
                            ):
                                progress.add_failure(
                                    path,
                                    'Cannot move or copy a folder into itself or a subfolder.',
                                )
                                progress.checkpoint(
                                    next_source_index=idx + 1,
                                    active_source=None,
                                    sync=sync_checkpoints,
                                )
                                continue

                            # Moving onto the exact same directory and name is a no-op
                            sp_info = os.fstat(src_parent_fd)
                            if (
                                delete_source
                                and (sp_info.st_dev, sp_info.st_ino)
                                == (dst_info.st_dev, dst_info.st_ino)
                                and src_name == target_name
                            ):
                                progress.checkpoint(
                                    next_source_index=idx + 1,
                                    active_source=None,
                                    sync=sync_checkpoints,
                                )
                                continue

                            # Same-file-system move without overwriting
                            if (
                                delete_source
                                and info.st_dev == dst_info.st_dev
                                and not source_resumed
                            ):
                                try:
                                    placed_same = _move_no_overwrite(
                                        src_parent_fd,
                                        src_name,
                                        dst_fd,
                                        target_name,
                                        on_conflict=on_conflict,
                                        is_dir=stat.S_ISDIR(info.st_mode),
                                    )
                                    if placed_same is None:
                                        progress.add_skipped(1)
                                    else:
                                        size = (
                                            info.st_size
                                            if stat.S_ISREG(info.st_mode)
                                            else 0
                                        )
                                        progress.add_done(items=1, nbytes=size)
                                    progress.checkpoint(
                                        next_source_index=idx + 1,
                                        active_source=None,
                                        sync=sync_checkpoints,
                                    )
                                    continue
                                except OSError as exc:
                                    if exc.errno != errno.EXDEV:
                                        progress.add_failure(path, _plain_error(exc))
                                        progress.checkpoint(
                                            next_source_index=idx + 1,
                                            active_source=None,
                                            sync=sync_checkpoints,
                                        )
                                        continue
                                    # EXDEV: fall through to copy, verify, and delete

                            if stat.S_ISDIR(info.st_mode):
                                try:
                                    src_dir_fd = os.open(
                                        src_name, DIR_READ_FLAGS, dir_fd=src_parent_fd
                                    )
                                except FileNotFoundError:
                                    progress.add_failure(
                                        path, 'Item vanished during the operation.'
                                    )
                                    progress.checkpoint(
                                        next_source_index=idx + 1,
                                        active_source=None,
                                        sync=sync_checkpoints,
                                    )
                                    continue
                                except OSError as exc:
                                    progress.add_failure(path, _plain_error(exc))
                                    progress.checkpoint(
                                        next_source_index=idx + 1,
                                        active_source=None,
                                        sync=sync_checkpoints,
                                    )
                                    continue
                                dst_dir_fd = -1
                                clean = False
                                try:
                                    sinfo = os.fstat(src_dir_fd)
                                    if not _matches_recorded_source(
                                        sinfo, src, check_ctime=False
                                    ):
                                        progress.add_failure(
                                            path,
                                            'Item changed before the operation started.',
                                        )
                                        continue
                                    dst_dir_fd, placed_dir, dir_ino = (
                                        _open_or_create_dst_dir(
                                            dst_fd,
                                            target_name,
                                            sinfo.st_mode,
                                            resumed=source_resumed,
                                            on_conflict=on_conflict,
                                            allow_existing=recorded_placed,
                                            expected_ino=recorded_placed_ino,
                                        )
                                    )
                                    if dst_dir_fd is None:
                                        progress.add_skipped(1)
                                        continue
                                    if not recorded_placed or placed_dir != target_name:
                                        _mark_placed(placed_dir, dir_ino)
                                    clean = _copy_or_move_tree_fd(
                                        src_root_path=path,
                                        src_root_fd=src_dir_fd,
                                        src_root_dev=sinfo.st_dev,
                                        dst_root_fd=dst_dir_fd,
                                        src_root_info=sinfo,
                                        op_id=op_id,
                                        on_conflict=on_conflict,
                                        delete_source=delete_source,
                                        resumed=source_resumed and recorded_placed,
                                        progress=progress,
                                        after_copy_hook=after_copy_hook,
                                    )
                                finally:
                                    os.close(src_dir_fd)
                                    if dst_dir_fd is not None and dst_dir_fd >= 0:
                                        os.close(dst_dir_fd)
                                if (
                                    delete_source
                                    and clean
                                    and not progress.check_cancelled()
                                ):
                                    try:
                                        os.rmdir(src_name, dir_fd=src_parent_fd)
                                    except OSError as exc:
                                        progress.add_failure(path, _plain_error(exc))
                            elif stat.S_ISLNK(info.st_mode):
                                ok, placed, _target = _copy_symlink_fd(
                                    src_parent_fd,
                                    src_name,
                                    path,
                                    dst_fd,
                                    target_name,
                                    on_conflict=on_conflict,
                                    resumed=source_resumed,
                                    progress=progress,
                                    delete_source=delete_source,
                                    recorded_placed=recorded_placed,
                                    recorded_placed_ino=recorded_placed_ino,
                                    on_placed=_mark_placed,
                                )
                                if ok and placed is not None:
                                    progress.add_done(items=1, nbytes=0)
                            elif stat.S_ISREG(info.st_mode):
                                ok, placed, _expected_size = _copy_regular_file_fd(
                                    src_parent_fd,
                                    src_name,
                                    path,
                                    info.st_dev,
                                    dst_fd,
                                    target_name,
                                    op_id=op_id,
                                    on_conflict=on_conflict,
                                    resumed=source_resumed,
                                    progress=progress,
                                    after_copy_hook=after_copy_hook,
                                    delete_source=delete_source,
                                    recorded_placed=recorded_placed,
                                    recorded_placed_ino=recorded_placed_ino,
                                    on_placed=_mark_placed,
                                )
                                if ok and placed is not None:
                                    progress.items_done += 1
                                    progress.emit(force=False)
                            else:
                                progress.add_failure(
                                    path, 'Special files cannot be copied.'
                                )
                    except OSError as exc:
                        progress.add_failure(path, _plain_error(exc))
                    if not progress.check_cancelled():
                        progress.checkpoint(
                            next_source_index=idx + 1,
                            active_source=None,
                            sync=sync_checkpoints,
                        )
        except OSError as exc:
            progress.add_failure(destination, _plain_error(exc))
        progress.emit(force=True)
        return progress.snapshot()

    @staticmethod
    def _archive_member_name(*parts: str) -> str:
        return '/'.join(_safe_utf8(part).replace('\\', '_') for part in parts if part)

    @staticmethod
    def _unique_archive_name(base_name: str, used: set) -> str:
        name = base_name
        counter = 1
        while name in used:
            stem, ext = os.path.splitext(base_name)
            name = f'{stem}_{counter}{ext}'
            counter += 1
        used.add(name)
        return name

    @staticmethod
    def _worker_archive(
        op_id: str,
        sources: List[Dict[str, Any]],
        home: str,
        mounts: List[str],
        progress: _WorkerProgress,
    ) -> Dict[str, Any]:
        downloads_dir = os.path.join(home, 'idea_downloads')
        with open_directory_no_follow(home, mounts, readable=True) as home_fd:
            try:
                dl_fd = os.open('idea_downloads', DIR_READ_FLAGS, dir_fd=home_fd)
            except FileNotFoundError:
                os.mkdir('idea_downloads', 0o700, dir_fd=home_fd)
                dl_fd = os.open('idea_downloads', DIR_READ_FLAGS, dir_fd=home_fd)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise exceptions.invalid_params(
                        f'a symbolic link already exists at: {downloads_dir}'
                    )
                raise
            try:
                os.fchmod(dl_fd, 0o700)
                # Clean up any partial temp archive left by a killed earlier attempt
                tmp_prefix = f'.idea-archive-{op_id[:8]}-'
                _cleanup_stale_temps(dl_fd, tmp_prefix)

                timestamp = arrow.now().format('YYYY-MM-DD_HH-mm-ss')
                if len(sources) == 1:
                    single = sources[0]['path'].rstrip('/')
                    base = (
                        os.path.basename(single)
                        if sources[0]['is_dir']
                        else os.path.splitext(os.path.basename(single))[0]
                    )
                else:
                    first = sources[0]['path'].rstrip('/')
                    base = os.path.basename(os.path.dirname(first))
                safe = Utils.to_secure_filename(_safe_utf8(base)) if base else ''
                if safe:
                    zip_base = f'{safe}_{timestamp}'
                elif len(sources) <= 99:
                    zip_base = f'idea_{len(sources)}items_{timestamp}'
                else:
                    zip_base = f'idea_download_{timestamp}'
                zip_name = f'{zip_base}_{secrets.token_hex(6)}.zip'
                tmp_name = f'{tmp_prefix}{secrets.token_hex(4)}.tmp'

                archive_fd = os.open(
                    tmp_name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=dl_fd,
                )
                archive_info = os.fstat(archive_fd)
                archive_identity = (archive_info.st_dev, archive_info.st_ino)
                used_names = set()
                aborted = False

                try:
                    with (
                        os.fdopen(archive_fd, 'wb') as archive_file,
                        ZipFile(
                            archive_file,
                            'w',
                            compression=ZIP_DEFLATED,
                            compresslevel=1,
                            allowZip64=True,
                        ) as zf,
                    ):
                        archive_fd = -1
                        for src in sources:
                            if progress.check_cancelled():
                                aborted = True
                                break
                            path = src['path']
                            if _is_in_trash(path, home) or _is_protected_path(
                                path, home, mounts
                            ):
                                progress.add_failure(path, 'Item is protected.')
                                continue
                            name = os.path.basename(path)
                            try:
                                with _open_parent_dir(
                                    path, mounts, readable=False
                                ) as pfd:
                                    info = os.lstat(name, dir_fd=pfd)
                                    if not _matches_recorded_source(
                                        info, src, check_ctime=True
                                    ):
                                        progress.add_failure(
                                            path,
                                            'Item changed before the operation started.',
                                        )
                                        continue
                                    if stat.S_ISDIR(info.st_mode):
                                        aborted = FileOperationsService._archive_dir_fd(
                                            zf,
                                            path,
                                            pfd,
                                            name,
                                            info.st_dev,
                                            downloads_dir,
                                            archive_identity,
                                            used_names,
                                            progress,
                                        )
                                        if aborted:
                                            break
                                    elif stat.S_ISREG(info.st_mode):
                                        aborted = FileOperationsService._archive_file_fd(
                                            zf,
                                            pfd,
                                            name,
                                            path,
                                            info.st_dev,
                                            FileOperationsService._unique_archive_name(
                                                FileOperationsService._archive_member_name(
                                                    name
                                                ),
                                                used_names,
                                            ),
                                            archive_identity,
                                            progress,
                                        )
                                        if aborted:
                                            break
                                    else:
                                        progress.add_failure(
                                            path,
                                            'Only regular files and folders can be archived.',
                                        )
                            except OSError as exc:
                                progress.add_failure(path, _plain_error(exc))
                except BaseException:
                    if archive_fd >= 0:
                        os.close(archive_fd)
                    try:
                        os.unlink(tmp_name, dir_fd=dl_fd)
                    except OSError:
                        pass
                    raise

                if aborted or progress.check_cancelled():
                    try:
                        os.unlink(tmp_name, dir_fd=dl_fd)
                    except OSError:
                        pass
                    progress.emit(force=True)
                    return progress.snapshot({'download_path': None})

                os.rename(tmp_name, zip_name, src_dir_fd=dl_fd, dst_dir_fd=dl_fd)
                download_path = os.path.join(downloads_dir, zip_name)
                progress.emit(force=True, extra={'download_path': download_path})
                return progress.snapshot({'download_path': download_path})
            finally:
                os.close(dl_fd)

    @staticmethod
    def _archive_file_fd(
        zf: ZipFile,
        parent_fd: int,
        name: str,
        path: str,
        root_dev: int,
        member_name: str,
        archive_identity: Tuple[int, int],
        progress: _WorkerProgress,
    ) -> bool:
        """Add one regular file to zf by dir_fd + O_NOFOLLOW. Returns True if cancelled."""
        try:
            fd = os.open(
                name,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=parent_fd,
            )
        except OSError as exc:
            progress.add_failure(path, _plain_error(exc))
            return False
        try:
            info = os.fstat(fd)
            if info.st_dev != root_dev:
                progress.add_failure(path, 'Item is on another file system.')
                return False
            if (info.st_dev, info.st_ino) == archive_identity:
                return False
            if not stat.S_ISREG(info.st_mode):
                progress.add_failure(path, 'Special files cannot be archived.')
                return False
            chunk = _chunk_size(info.st_size)
            force_zip64 = info.st_size >= 2 * 1024 * 1024 * 1024
            with zf.open(member_name, 'w', force_zip64=force_zip64) as entry:
                while True:
                    if progress.check_cancelled():
                        return True
                    try:
                        data = os.read(fd, chunk)
                    except OSError as exc:
                        progress.add_failure(path, _plain_error(exc))
                        return False
                    if not data:
                        break
                    entry.write(data)
                    progress.bytes_done += len(data)
                    progress.emit(force=False)
            progress.items_done += 1
            progress.emit(force=False)
            return False
        finally:
            os.close(fd)

    @staticmethod
    def _archive_dir_fd(
        zf: ZipFile,
        start_path: str,
        parent_fd: int,
        name: str,
        root_dev: int,
        downloads_dir: str,
        archive_identity: Tuple[int, int],
        used_names: set,
        progress: _WorkerProgress,
    ) -> bool:
        """Walk directory by dir_fd + O_NOFOLLOW into zf. Returns True if cancelled."""
        dir_label = FileOperationsService._archive_member_name(name) or 'directory'
        base_label = dir_label
        counter = 1
        while dir_label in used_names:
            dir_label = f'{base_label}_{counter}'
            counter += 1
        used_names.add(dir_label)

        try:
            root_fd = os.open(name, DIR_READ_FLAGS, dir_fd=parent_fd)
        except OSError as exc:
            progress.add_failure(start_path, _plain_error(exc))
            return False

        stack = [(start_path, dir_label, root_fd, os.scandir(root_fd))]
        try:
            while stack:
                if progress.check_cancelled():
                    return True
                cur_path, cur_archive, cur_fd, iterator = stack[-1]
                if cur_archive + '/' not in used_names:
                    zf.writestr(cur_archive + '/', '')
                    used_names.add(cur_archive + '/')
                try:
                    entry = next(iterator)
                except StopIteration:
                    iterator.close()
                    os.close(cur_fd)
                    stack.pop()
                    continue
                except OSError as exc:
                    iterator.close()
                    os.close(cur_fd)
                    stack.pop()
                    progress.add_failure(cur_path, _plain_error(exc))
                    continue

                child_name = entry.name
                child_path = os.path.join(cur_path, child_name)
                # Skip previously generated archives inside ~/idea_downloads unless it was requested directly
                if (
                    cur_path == downloads_dir
                    and start_path != downloads_dir
                    and GENERATED_ARCHIVE_NAME.search(child_name)
                ):
                    continue
                try:
                    info = os.lstat(child_name, dir_fd=cur_fd)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    progress.add_failure(child_path, _plain_error(exc))
                    continue
                if info.st_dev != root_dev:
                    progress.add_failure(child_path, 'Item is on another file system.')
                    continue
                if stat.S_ISDIR(info.st_mode):
                    if len(stack) >= MAX_WALK_DEPTH:
                        progress.add_failure(child_path, 'Folder nesting is too deep.')
                        continue
                    try:
                        child_fd = os.open(child_name, DIR_READ_FLAGS, dir_fd=cur_fd)
                        cinfo = os.fstat(child_fd)
                        if cinfo.st_dev != root_dev or cinfo.st_ino != info.st_ino:
                            os.close(child_fd)
                            progress.add_failure(
                                child_path, 'Item changed during the operation.'
                            )
                            continue
                        child_iter = os.scandir(child_fd)
                    except OSError as exc:
                        progress.add_failure(child_path, _plain_error(exc))
                        continue
                    child_archive = FileOperationsService._archive_member_name(
                        cur_archive, child_name
                    )
                    stack.append((child_path, child_archive, child_fd, child_iter))
                elif stat.S_ISREG(info.st_mode):
                    member = FileOperationsService._unique_archive_name(
                        FileOperationsService._archive_member_name(
                            cur_archive, child_name
                        ),
                        used_names,
                    )
                    if FileOperationsService._archive_file_fd(
                        zf,
                        cur_fd,
                        child_name,
                        child_path,
                        root_dev,
                        member,
                        archive_identity,
                        progress,
                    ):
                        return True
                # Symlinks and special files inside a directory are skipped without following
            return False
        finally:
            for _, _, fd, iterator in reversed(stack):
                try:
                    iterator.close()
                except Exception:
                    pass
                try:
                    os.close(fd)
                except OSError:
                    pass
