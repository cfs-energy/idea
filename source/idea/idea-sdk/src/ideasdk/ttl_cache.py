"""In-memory key/value caches with a size limit and a time to live."""

import time
import typing as t
from collections import OrderedDict
from threading import RLock


class Cache:
    """
    A thread-safe cache that drops entries after `ttl` seconds and keeps at most `maxsize`.

    When full, expired entries go first, then the entry set longest ago. A `maxsize` of 0 or
    less means no limit, a `ttl` of 0 or None means entries never expire.
    """

    def __init__(self, *, maxsize: int = 256, ttl: t.Optional[float] = 0):
        self._lock = RLock()
        self._entries: OrderedDict = OrderedDict()
        self._expires: t.Dict[t.Hashable, float] = {}
        self.maxsize = 256
        self.ttl: t.Optional[float] = 0
        self.configure(maxsize=maxsize, ttl=ttl)

    def configure(
        self, *, maxsize: t.Optional[int] = None, ttl: t.Optional[float] = None
    ) -> None:
        if maxsize is not None:
            if not isinstance(maxsize, int) or maxsize < 0:
                raise ValueError('maxsize must be an integer of 0 or more')
            self.maxsize = maxsize
        if ttl is not None:
            if not isinstance(ttl, (int, float)) or ttl < 0:
                raise ValueError('ttl must be a number of 0 or more')
            self.ttl = ttl

    def _expired(self, key: t.Hashable, now: float) -> bool:
        expires = self._expires.get(key)
        return expires is not None and expires <= now

    def _delete(self, key: t.Hashable) -> int:
        self._expires.pop(key, None)
        return 1 if self._entries.pop(key, _MISSING) is not _MISSING else 0

    def _get(self, key: t.Hashable) -> t.Any:
        if key not in self._entries:
            return _MISSING
        if self._expired(key, time.time()):
            self._delete(key)
            return _MISSING
        return self._entries[key]

    def _set(self, key: t.Hashable, value: t.Any, ttl: t.Optional[float]) -> None:
        if ttl is None:
            ttl = self.ttl
        if key in self._entries:
            # a key set again moves to the end, so it is evicted last
            self._delete(key)
        else:
            self._evict()
        self._entries[key] = value
        if ttl and ttl > 0:
            self._expires[key] = time.time() + ttl

    def _evict(self) -> None:
        now = time.time()
        for key in [key for key, expires in self._expires.items() if expires <= now]:
            self._delete(key)
        while 0 < self.maxsize <= len(self._entries):
            self._delete(next(iter(self._entries)))

    def get(self, key: t.Hashable, default: t.Any = None) -> t.Any:
        with self._lock:
            value = self._get(key)
            return default if value is _MISSING else value

    def set(self, key: t.Hashable, value: t.Any, ttl: t.Optional[float] = None) -> None:
        with self._lock:
            self._set(key, value, ttl)

    def set_many(self, items: t.Mapping, ttl: t.Optional[float] = None) -> None:
        with self._lock:
            for key, value in items.items():
                self._set(key, value, ttl)

    def get_many(self, keys: t.Iterable[t.Hashable]) -> dict:
        with self._lock:
            found = {key: self._get(key) for key in keys}
            return {key: value for key, value in found.items() if value is not _MISSING}

    def delete(self, key: t.Hashable) -> int:
        with self._lock:
            return self._delete(key)

    def delete_many(self, keys: t.Iterable[t.Hashable]) -> int:
        with self._lock:
            return sum(self._delete(key) for key in list(keys))

    def keys(self) -> t.List[t.Hashable]:
        with self._lock:
            return list(self._entries.keys())

    def values(self) -> t.List[t.Any]:
        with self._lock:
            return list(self._entries.values())

    def size(self) -> int:
        """the number of entries held, expired ones not yet dropped included"""
        return len(self._entries)

    def __len__(self) -> int:
        return len(self._entries)

    def __contains__(self, key: t.Hashable) -> bool:
        with self._lock:
            return self._get(key) is not _MISSING


class LRUCache(Cache):
    """A Cache where a read also moves the entry to the end, so the least recently used goes first."""

    def get(self, key: t.Hashable, default: t.Any = None) -> t.Any:
        with self._lock:
            value = self._get(key)
            if value is _MISSING:
                return default
            self._entries.move_to_end(key)
            return value


_MISSING = object()
