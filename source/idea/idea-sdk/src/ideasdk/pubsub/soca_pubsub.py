#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.

from ideasdk.protocols import SocaPubSubProtocol, SubscriptionListener

import weakref
from threading import Lock
from typing import Callable, Dict, List, Optional, Tuple

# topic -> (weak reference to a listener, sender) pairs, shared by every SocaPubSub on the
# topic as blinker's named signals were. a None sender hears every sender. listeners are
# held weakly, as blinker held them: a subscriber that is collected drops out without
# unsubscribing. a bound method is held through weakref.WeakMethod, so it lives as long
# as its object.
_topics: Dict[
    str, List[Tuple[Callable[[], Optional[SubscriptionListener]], Optional[str]]]
] = {}
_lock = Lock()


def _ref(listener: SubscriptionListener):
    if hasattr(listener, '__self__') and hasattr(listener, '__func__'):
        return weakref.WeakMethod(listener)
    return weakref.ref(listener)


class SocaPubSub(SocaPubSubProtocol):
    def __init__(self, topic: str, logger=None):
        self._topic = topic
        self._logger = logger
        with _lock:
            self._listeners = _topics.setdefault(topic, [])

    def _prune(self):
        # under _lock
        self._listeners[:] = [
            entry for entry in self._listeners if entry[0]() is not None
        ]

    def publish(self, sender: str, **kwargs):
        with _lock:
            self._prune()
            listeners = [(ref(), wanted) for ref, wanted in self._listeners]
        for listener, wanted in listeners:
            if listener is not None and (wanted is None or wanted == sender):
                listener(sender, **kwargs)

    def subscribe(self, listener: SubscriptionListener, sender: Optional[str] = None):
        if self._logger:
            self._logger.debug(
                f'subscribe - topic: {self._topic}, listener: {listener}'
            )
        with _lock:
            self._prune()
            if not any(
                ref() == listener and wanted == sender
                for ref, wanted in self._listeners
            ):
                self._listeners.append((_ref(listener), sender))

    def unsubscribe(self, listener: SubscriptionListener, sender: Optional[str] = None):
        if self._logger:
            self._logger.debug(
                f'unsubscribe - topic: {self._topic}, listener: {listener}'
            )
        with _lock:
            # no sender removes the listener everywhere on the topic, as blinker did
            self._listeners[:] = [
                (ref, wanted)
                for ref, wanted in self._listeners
                if ref() is not None
                and not (ref() == listener and (sender is None or wanted == sender))
            ]
