import pytest

from ideasdk import ttl_cache
from ideasdk.ttl_cache import Cache, LRUCache


@pytest.fixture
def clock(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(ttl_cache.time, 'time', lambda: now[0])
    return now


def test_an_entry_expires_after_its_ttl(clock):
    cache = Cache(maxsize=10, ttl=5)
    cache.set('a', 1)
    cache.set('b', 2, ttl=20)
    clock[0] += 5
    assert cache.get('a') is None
    assert 'a' not in cache
    assert cache.get('b') == 2
    assert cache.get('a', 'missing') == 'missing'


def test_no_ttl_never_expires(clock):
    cache = Cache(maxsize=10)
    cache.set('a', 1)
    clock[0] += 10**9
    assert cache.get('a') == 1


def test_a_full_cache_drops_expired_entries_before_the_oldest(clock):
    cache = Cache(maxsize=3, ttl=0)
    cache.set('old', 1)
    cache.set('short', 2, ttl=1)
    cache.set('new', 3)
    clock[0] += 1
    cache.set('next', 4)
    assert cache.keys() == ['old', 'new', 'next']
    cache.set('last', 5)
    assert cache.keys() == ['new', 'next', 'last']


def test_setting_a_key_again_moves_it_to_the_end():
    cache = Cache(maxsize=2)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('a', 3)
    cache.set('c', 4)
    assert cache.keys() == ['a', 'c']
    assert cache.get('a') == 3


def test_a_read_moves_the_entry_only_in_the_lru_cache():
    fifo, lru = Cache(maxsize=2), LRUCache(maxsize=2)
    for cache in (fifo, lru):
        cache.set('a', 1)
        cache.set('b', 2)
        cache.get('a')
        cache.set('c', 3)
    assert fifo.keys() == ['b', 'c']
    assert lru.keys() == ['a', 'c']


def test_maxsize_zero_is_unbounded():
    cache = Cache(maxsize=0)
    cache.set_many({i: i for i in range(1000)})
    assert cache.size() == 1000


def test_many_and_delete():
    cache = Cache()
    cache.set_many({'a': 1, 'b': 2, 'c': 3})
    assert cache.get_many(['a', 'c', 'x']) == {'a': 1, 'c': 3}
    assert cache.delete('a') == 1
    assert cache.delete('a') == 0
    assert cache.delete_many(['b', 'x']) == 1
    assert cache.values() == [3]


def test_configure_changes_the_limits(clock):
    cache = LRUCache(maxsize=1, ttl=0)
    cache.configure(maxsize=2, ttl=5)
    cache.set('a', 1)
    cache.set('b', 2)
    assert cache.size() == 2
    clock[0] += 5
    assert cache.get('b') is None
    with pytest.raises(ValueError):
        cache.configure(maxsize=-1)
