# Job Object — Windows foreground process lifetime

The public operation job_object::run(argv) is a deterministic primitive.
It creates an unnamed, non-inheritable Job with
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, launches one process suspended, assigns
it to the Job before resuming, and waits for the foreground process exit
code. The owner exclusively holds the Job handle; Windows closes it after
normal or abnormal owner termination and kills remaining Job descendants.

The library knows nothing about Host, CLI, Session, plugins or sandbox.
It does not enumerate processes, attach unrelated processes, retry, restart
or grant permissions. Win32 failures use the six-field Error contract.

The executable/job_owner.exe program composes the library for CLI V2.
It owns the Job and starts Bun with unchanged arguments and console streams.
The command exit status is propagated. Ctrl+C is passed to the foreground
child while the owner stays alive until the child exits.

## Run

From the repository root, build the homegrowth_harness_cli target, then:

    cd host\cliV2
    bun run start -- --workspace D:\tools --conversation new

The host/cliV2/package.json start and dev scripts use job_owner.exe.
Direct invocation of Bun with src/main.tsx bypasses this Job owner and
does not guarantee descendant cleanup.

HH_CLI_JOB_BOUND=1 is set only for the owned child environment. Native
resident runtimes do not request CREATE_BREAKAWAY_FROM_JOB in this mode;
outside this mode their prior detached lifecycle is preserved. The outer
Job does not replace nested PSEC sandbox Jobs. Explicitly launched external
services outside the Job do not become owned retroactively.

Regression: ctest --test-dir build -C Debug -R job_object_lifecycle
verifies that a detached grandchild is terminated after both normal owner
exit and abrupt owner termination.
