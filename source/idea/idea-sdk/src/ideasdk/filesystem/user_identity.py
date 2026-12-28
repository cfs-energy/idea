import errno
import multiprocessing
import os
import signal
import sys
import threading
import time
from typing import Optional

from ideadatamodel import errorcodes, exceptions


class IdentityWorkerCancelled(Exception):
    """Raised when a running identity worker is stopped by its cancel check."""


class IdentityWorkerCrashed(Exception):
    """Raised when a forked identity worker terminates without returning a result."""


# What a person can do about a refusal from the file system, by its cause
_OS_REFUSALS = {
    errno.ENOSPC: (
        errorcodes.FILE_SYSTEM_FULL,
        'There is no space left on this file system. Free some space or use another location.',
    ),
    errno.EDQUOT: (
        errorcodes.FILE_QUOTA_EXCEEDED,
        'Your storage quota on this file system is used up. '
        'Delete files you no longer need, or ask your administrator for more space.',
    ),
    errno.EFBIG: (
        errorcodes.FILE_TOO_LARGE,
        'The file is larger than this file system allows.',
    ),
    errno.ENAMETOOLONG: (
        errorcodes.FILE_NAME_TOO_LONG,
        'A file or folder name is too long for this file system. Use a shorter name.',
    ),
    errno.EROFS: (
        errorcodes.FILE_SYSTEM_READ_ONLY,
        'This location is read-only. Choose a folder you can write to.',
    ),
}


def os_refusal(exc: BaseException) -> Optional[exceptions.SocaException]:
    """
    The product error for an operating-system refusal a person can act on, or None for
    anything else, which stays a server error. A refused permission is an access refusal.
    """
    if isinstance(exc, PermissionError):
        return exceptions.unauthorized_access()
    if isinstance(exc, OSError) and exc.errno in _OS_REFUSALS:
        return exceptions.SocaException(*_OS_REFUSALS[exc.errno])
    return None


class UserIdentity:
    def __init__(self, accounts, username, allow_disabled: bool = False):
        """
        :param allow_disabled: admit a disabled account. Only for read-only work the
            server does about the account and never on its behalf, that runs nothing of
            the account's own (measuring its home for costs); everything a person asks
            for, or that runs as them, keeps the refusal.
        """
        user = accounts.get_user(username)
        # a disabled account keeps no file access for the rest of its token's hour; only an
        # explicit False, as records from before the field have none
        if (
            user is None
            or (user.enabled is False and not allow_disabled)
            or not self._valid_id(user.uid)
            or not self._valid_id(user.gid)
        ):
            raise exceptions.unauthorized_access()
        self.uid = user.uid
        self.gid = user.gid
        gids = {self.gid}
        for name in user.additional_groups or []:
            try:
                group = accounts.get_group(name)
            except exceptions.SocaException:
                group = None
            # A stale membership or a disabled group only removes access; it must not
            # refuse the request.
            if (
                group is not None
                and group.enabled is not False
                and self._valid_id(group.gid)
            ):
                gids.add(group.gid)
        self.gids = sorted(gids)
        self._worker_pid = None
        self._progress_sender = None
        self._cancel_receiver = None
        self._ack_event = None
        self._last_heartbeat = 0.0
        self._heartbeat_timeout = None
        self._cancelled = False

    @staticmethod
    def _valid_id(value):
        return isinstance(value, int) and not isinstance(value, bool) and value > 0

    def in_worker(self) -> bool:
        return self._worker_pid == os.getpid()

    def report_progress(self, payload, wait_ack: bool = False) -> bool:
        if self._progress_sender is None:
            return not self.cancel_requested()
        if self.cancel_requested():
            return False
        if wait_ack and self._ack_event is not None:
            self._ack_event.clear()
            try:
                self._progress_sender.send(('progress_ack', payload))
            except (BrokenPipeError, EOFError, OSError):
                self._cancelled = True
                return False
            while not self._ack_event.wait(0.05):
                if self.cancel_requested():
                    return False
            return not self._cancelled
        try:
            self._progress_sender.send(('progress', payload))
        except (BrokenPipeError, EOFError, OSError):
            self._cancelled = True
            return False
        return not self._cancelled

    def cancel_requested(self) -> bool:
        if self._cancelled:
            return True
        if (
            self._heartbeat_timeout is not None
            and (time.monotonic() - self._last_heartbeat) >= self._heartbeat_timeout
        ):
            self._cancelled = True
            return True
        return False

    def run(
        self,
        operation,
        *args,
        timeout=300,
        on_progress=None,
        is_cancelled=None,
        poll_interval=0.5,
        cancel_grace=5.0,
        heartbeat_timeout=None,
        **kwargs,
    ):
        if self.in_worker():
            return operation(*args, **kwargs)

        def worker():
            # so being stopped runs this operation's cleanup instead of whatever the server set
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
            receiver.close()
            if control_sender is not None:
                control_sender.close()
            watcher_done = threading.Event()
            watcher = None
            try:
                # Only the child changes credentials, so concurrent requests retain isolation.
                # An unprivileged caller may use its existing identity without setgroups.
                if os.geteuid() == 0:
                    os.setgroups(self.gids)
                    os.setresgid(self.gid, self.gid, self.gid)
                    os.setresuid(self.uid, self.uid, self.uid)
                elif (
                    os.getuid() != self.uid
                    or os.geteuid() != self.uid
                    or os.getgid() != self.gid
                    or os.getegid() != self.gid
                    or set(os.getgroups()) | {self.gid} != set(self.gids)
                ):
                    raise PermissionError('Cannot assume account identity')
                self._worker_pid = os.getpid()
                self._progress_sender = sender if on_progress is not None else None
                self._cancel_receiver = control_receiver
                self._ack_event = (
                    threading.Event() if control_receiver is not None else None
                )
                self._last_heartbeat = time.monotonic()
                self._heartbeat_timeout = heartbeat_timeout
                self._cancelled = False

                if control_receiver is not None:

                    def _watch_control():
                        grace = (
                            min(0.5, max(0.05, heartbeat_timeout * 0.2))
                            if heartbeat_timeout is not None
                            else 0.0
                        )
                        while not watcher_done.is_set():
                            try:
                                ready = control_receiver.poll(0.05)
                            except (OSError, ValueError):
                                self._cancelled = True
                                self._ack_event.set()
                                break
                            if ready:
                                try:
                                    msg = control_receiver.recv()
                                except (EOFError, OSError):
                                    self._cancelled = True
                                    self._ack_event.set()
                                    if (
                                        heartbeat_timeout is not None
                                        and not watcher_done.wait(grace)
                                    ):
                                        os._exit(1)
                                    break
                                if msg == 'ping':
                                    self._last_heartbeat = time.monotonic()
                                elif msg == 'ack':
                                    self._last_heartbeat = time.monotonic()
                                    self._ack_event.set()
                                elif msg == 'cancel':
                                    self._cancelled = True
                                    self._ack_event.set()
                                    break
                            if (
                                heartbeat_timeout is not None
                                and (time.monotonic() - self._last_heartbeat)
                                >= heartbeat_timeout
                            ):
                                self._cancelled = True
                                self._ack_event.set()
                                if not watcher_done.wait(grace):
                                    os._exit(1)
                                break

                    watcher = threading.Thread(target=_watch_control, daemon=True)
                    watcher.start()

                result_val = operation(*args, **kwargs)
                try:
                    sender.send(('result', result_val))
                except (BrokenPipeError, OSError):
                    pass
            except PermissionError:
                try:
                    sender.send(('permission', None))
                except (BrokenPipeError, OSError):
                    pass
            except exceptions.SocaException as exc:
                try:
                    sender.send(('application', (exc.error_code, exc.message)))
                except (BrokenPipeError, OSError):
                    pass
            except Exception as exc:
                refusal = os_refusal(exc)
                try:
                    if refusal is not None:
                        sender.send(
                            ('application', (refusal.error_code, refusal.message))
                        )
                    else:
                        sender.send(('error', exc))
                except (BrokenPipeError, OSError):
                    pass
            finally:
                watcher_done.set()
                if watcher is not None:
                    watcher.join(timeout=1.0)
                self._progress_sender = None
                self._cancel_receiver = None
                self._ack_event = None
                self._heartbeat_timeout = None
                sender.close()
                if control_receiver is not None:
                    control_receiver.close()

        context = multiprocessing.get_context('fork')
        receiver, sender = context.Pipe(duplex=False)
        control_receiver = None
        control_sender = None
        if (
            is_cancelled is not None
            or on_progress is not None
            or heartbeat_timeout is not None
        ):
            control_receiver, control_sender = context.Pipe(duplex=False)
        process = context.Process(target=worker)
        try:
            process.start()
            sender.close()
            if control_receiver is not None:
                control_receiver.close()
            deadline = None if timeout is None else time.monotonic() + timeout
            cancel_sent_at = None
            streamed = (
                on_progress is not None
                or is_cancelled is not None
                or heartbeat_timeout is not None
                or timeout is None
            )

            def _send_control(msg: str) -> None:
                if control_sender is not None:
                    try:
                        control_sender.send(msg)
                    except OSError:
                        pass

            def _trigger_cancel() -> None:
                nonlocal cancel_sent_at
                if cancel_sent_at is None:
                    cancel_sent_at = time.monotonic()
                    _send_control('cancel')

            while True:
                now = time.monotonic()
                if streamed:
                    wait = poll_interval
                elif deadline is not None:
                    wait = max(0.0, deadline - now)
                else:
                    wait = poll_interval
                if heartbeat_timeout is not None:
                    wait = min(wait, max(0.02, heartbeat_timeout / 4.0))
                if deadline is not None:
                    wait = min(wait, max(0.0, deadline - now))
                if cancel_sent_at is not None:
                    wait = min(wait, max(0.0, cancel_sent_at + cancel_grace - now))
                if receiver.poll(wait):
                    while receiver.poll(0):
                        try:
                            kind, result = receiver.recv()
                        except EOFError:
                            if cancel_sent_at is not None:
                                raise IdentityWorkerCancelled()
                            raise IdentityWorkerCrashed(
                                'Operation stopped unexpectedly.'
                            )
                        if kind in ('progress', 'progress_ack'):
                            if on_progress is not None:
                                on_progress(result)
                            if kind == 'progress_ack':
                                if cancel_sent_at is not None or (
                                    is_cancelled is not None and is_cancelled()
                                ):
                                    _trigger_cancel()
                                else:
                                    _send_control('ack')
                            continue
                        if kind == 'permission':
                            raise exceptions.unauthorized_access()
                        if kind == 'application':
                            raise exceptions.SocaException(*result)
                        if kind == 'error':
                            raise result
                        return result
                if cancel_sent_at is None:
                    if is_cancelled is not None and is_cancelled():
                        _trigger_cancel()
                    elif heartbeat_timeout is not None:
                        _send_control('ping')
                now = time.monotonic()
                if cancel_sent_at is not None and now >= cancel_sent_at + cancel_grace:
                    raise IdentityWorkerCancelled()
                if deadline is not None and now >= deadline:
                    # slow is not forbidden: the person must not be told they lack access
                    raise exceptions.SocaException(
                        error_code=errorcodes.FILE_OPERATION_TIMED_OUT,
                        message='This took too long and was stopped.',
                    )
        finally:
            receiver.close()
            sender.close()
            if control_receiver is not None:
                control_receiver.close()
            if control_sender is not None:
                control_sender.close()
            if process.pid is not None:
                process.join(timeout=1)
                if process.is_alive():
                    process.terminate()
                    process.join(timeout=5)
                if process.is_alive():
                    process.kill()
                    # a child in uninterruptible file-system I/O ends when the I/O returns:
                    # the worker thread is not held waiting for that
                    process.join(timeout=5)
                if not process.is_alive():
                    process.close()
