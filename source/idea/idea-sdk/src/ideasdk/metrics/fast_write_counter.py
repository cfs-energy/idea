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

import itertools
from threading import Lock
from typing import Optional


class FastWriteCounter:
    """
    Fast Write Counter
    thread safe - non-blocking write counter

    > these will be called in a high velocity from multiple threads, and we need a good increment strategy
    without a performance hit
    > we cannot use this on a python implementation that not based on C

    > the implementation uses GIL and protects concurrent access to the internal data structure in C,
    so there's no need for us to lock anything.

    see: https://julien.danjou.info/atomic-lock-free-counters-in-python/ for more details
    """

    def __init__(self, name: str):
        self._name = name
        self._prev_count = 0
        # next() on itertools.count is atomic under the GIL; the read takes one step itself,
        # so reads are counted and subtracted (the fastcounter package's FastWriteCounter)
        self._count = itertools.count()
        self._reads = 0
        self._read_lock = Lock()

    @property
    def name(self):
        return self._name

    def increment(self, num_steps=1):
        for _ in range(num_steps):
            next(self._count)

    def get(self) -> Optional[int]:
        """
        get has a read penalty. should not be call get at a high velocity
        :return: returns None if the count has not changed, otherwise returns the counter value.
        """
        with self._read_lock:
            count = next(self._count) - self._reads
            self._reads += 1

        if count == self._prev_count:
            return None

        delta_count = count - self._prev_count
        self._prev_count = count
        return delta_count
