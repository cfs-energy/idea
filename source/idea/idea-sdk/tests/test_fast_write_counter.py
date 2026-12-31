from threading import Thread

from ideasdk.metrics import FastWriteCounter


def test_get_returns_the_change_since_the_last_read_across_threads():
    counter = FastWriteCounter('requests')
    assert counter.get() is None

    def work():
        for _ in range(10_000):
            counter.increment()

    threads = [Thread(target=work) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert counter.get() == 80_000
    assert counter.get() is None
    counter.increment(5)
    assert counter.get() == 5
