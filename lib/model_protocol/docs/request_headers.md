# Caller-supplied request headers

`endpoint_client::request(url, authorization, body, sink, headers)` accepts an
optional `RequestHeaders = vector<pair<string,string>>` as its last argument.
The existing four-argument call is unchanged and sends no additional headers.

The caller owns identity, policy and lifetime. `headers` is read synchronously
for this one request and not retained. No values are inserted into the JSON body
or SSE data, and the library neither allocates correlation IDs nor interprets
the meaning of custom headers. Session workflow remains outside this library.

Validation happens before I/O:

- names must be non-empty ASCII HTTP token characters;
- values cannot contain CR/LF/NUL or other control bytes (HTAB allowed);
- case-insensitive duplicates are rejected;
- Authorization, Proxy-Authorization, Host, Content-Length, Transfer-Encoding,
  Connection, Accept, Content-Type, Expect, Upgrade and Trailer are reserved.

Failure is a six-field model_protocol Error with type `invalid_argument`.
Only the offending name/field is included, never the header value. Native network
and callback errors retain their existing contracts. There is no retry/fallback,
header-derived body transformation or provider-specific policy in this API.

`tests/request_test.cpp` and `tests/run_request_tests.py` verify actual HTTP
header delivery, unchanged body/auth and failure before network I/O.
