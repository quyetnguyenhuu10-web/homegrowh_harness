# EventPort implementation boundaries

The public entrypoint remains `event_port::port(Register/Read/Emit/Close)` from
`include/event_port`. Event identity, sequence, timestamp, reference filtering,
blocking delivery, close/drain semantics and the six-field Error/Result contract
are unchanged.

## Public orchestration

- `src/port.public.cpp` owns operation validation, registration handoff, event
  construction, registry snapshots, filter selection, delivery and causal errors.
- `src/registration.public.cpp` owns the Registration move/destruction lifecycle
  and records cleanup failures. Explicit Close preserves a pending event; releasing
  a Registration discards its slot and wakes readers/producers.
- `src/event.public.cpp` implements the public Reference/Event value constructors.
- `src/port.public.h` adapts owned registration storage to a borrowed `MailboxView`;
  it has no workflow and is included only by public implementations.

```text
port(Register) -> validation -> registry.add -> Registration ownership
port(Emit)     -> validation -> sequence/clock -> Event construction
               -> registry.snapshot -> filter.matches -> mailbox.deliver
port(Read)     -> mailbox.read -> typed EventPtr
port(Close)    -> mailbox.close (preserve pending)
Registration release -> mailbox.close (discard pending)
```

## Independent leaves and shared schema

Each leaf `.cpp` includes its own `.h` and, when needed, the common error schema.
There are no leaf-to-leaf includes or calls, public API calls from a leaf, shared
workflow helpers or callbacks between leaves.

| Pair | Responsibility |
| --- | --- |
| `validation/validate` | Validate event fields and reference views, preserving independent causes |
| `registry/registry` | Own the process-wide weak subscriber inventory; add and snapshot records |
| `filter/matches` | Match package plus every requested reference against explicit event references |
| `mailbox/mailbox` | Read/deliver/close one slot using the same mutex and condition variables |
| `metadata/sequence` | Allocate the process-wide sequence once per accepted event |
| `metadata/clock` | Observe the event timestamp |

`error/schema.h` is the single definition of public Error/Result types and JSON
serialization. The umbrella includes these contract types, without exposing any
leaf. `error/error.h` adds common exception capture and causal wrapping; it does
not include the umbrella or a leaf.

Registration owns its storage, immutable routing filters and pending slot. Registry
holds weak references; an active snapshot/read/close retains a strong reference.
Mailbox borrows standard synchronization fields through `MailboxView` and retains
the opaque immutable payload through `shared_ptr<const void>`. Only the public
layer inserts Event payloads and restores `EventPtr` on Read. Fanout preserves the
same Event address and never copies its content. Leaves do not know each other's
types or the public Event representation.

## Verification

Run `event_port_test` and `event_port_error_schema_test` through CTest after building
the owner targets, then `python lib/event_port/tests/check_leaf_isolation.py` from
the repository root. The latter checks include boundaries, including indirect
dependencies through public/shared headers, and tests rejection with isolated
negative fixtures. Behavioral tests cover backpressure, filter conjunction and
wildcards, shared event identity, close/drain, destruction/move cleanup, moved-from
handles, rejected-event non-delivery, exact validation causes and native errors.
