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

import sanic.response


def add_security_headers(request, response) -> None:
    """
    Apply baseline HTTP security headers in one place for every reply.
    Existing route-specific headers (such as file download headers) are preserved.
    """
    if response is None or getattr(response, 'headers', None) is None:
        return

    response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    response.headers.setdefault('Referrer-Policy', 'same-origin')
    response.headers.setdefault('Strict-Transport-Security', 'max-age=31536000')

    if isinstance(response, sanic.response.ResponseStream):
        return

    route = getattr(request, 'route', None)
    route_name = route.name.rpartition('.')[2] if route is not None else ''
    if route_name == 'static-content':
        return

    content_type = (
        getattr(response, 'content_type', None)
        or response.headers.get('content-type')
        or ''
    ).lower()
    if content_type.startswith('application/json'):
        response.headers.setdefault('Cache-Control', 'no-store')
