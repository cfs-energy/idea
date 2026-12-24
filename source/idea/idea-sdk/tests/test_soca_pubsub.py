from ideasdk.pubsub.soca_pubsub import SocaPubSub


def test_topics_are_shared_by_name_and_filter_by_sender():
    heard = []

    def everyone(sender, **kwargs):
        heard.append(('everyone', sender, kwargs))

    def only_monitor(sender, **kwargs):
        heard.append(('monitor', sender, kwargs))

    publisher = SocaPubSub('test-topic-shared')
    subscriber = SocaPubSub('test-topic-shared')
    subscriber.subscribe(everyone)
    subscriber.subscribe(everyone)  # a repeat does not deliver twice
    subscriber.subscribe(only_monitor, sender='instance-monitor')
    SocaPubSub('test-topic-other').publish('instance-monitor', message=0)

    publisher.publish('instance-monitor', message=1)
    publisher.publish('someone-else', message=2)
    assert heard == [
        ('everyone', 'instance-monitor', {'message': 1}),
        ('monitor', 'instance-monitor', {'message': 1}),
        ('everyone', 'someone-else', {'message': 2}),
    ]

    heard.clear()
    subscriber.unsubscribe(
        only_monitor, sender='someone-else'
    )  # not connected so: no-op
    subscriber.unsubscribe(everyone)
    publisher.publish('instance-monitor', message=3)
    assert heard == [('monitor', 'instance-monitor', {'message': 3})]
    subscriber.unsubscribe(only_monitor)
    publisher.publish('instance-monitor', message=4)
    assert heard == [('monitor', 'instance-monitor', {'message': 3})]


def test_a_dropped_subscriber_is_collected_and_no_longer_called():
    import gc
    import weakref

    heard = []

    class Subscriber:
        def on_message(self, sender, **kwargs):
            heard.append(kwargs['message'])

    topic = SocaPubSub('test-topic-weak')
    subscriber = Subscriber()
    topic.subscribe(subscriber.on_message)
    topic.publish('anyone', message=1)
    alive = weakref.ref(subscriber)
    del subscriber
    gc.collect()
    # the topic held only a weak reference to the bound method
    assert alive() is None
    topic.publish('anyone', message=2)
    assert heard == [1]


def test_the_service_registry_does_not_keep_itself_alive():
    import gc
    import weakref
    from unittest.mock import Mock

    from ideasdk.service.soca_service_registry import SocaServiceRegistry

    registry = SocaServiceRegistry(Mock())
    alive = weakref.ref(registry)
    del registry
    gc.collect()
    assert alive() is None
