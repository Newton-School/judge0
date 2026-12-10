# judge0 — Newton School fork

Rails 5.2 API for sandboxed code execution. Forked from `judge0/judge0`
(upstream v1.13). Layered on top of `newtonschool/judge0-newton-compiler`
(see `Newton-School/compilers`) which provides every compiler/interpreter
plus the `isolate` sandbox.

## Stack

| Component | Version | Why |
|---|---|---|
| App runtime Ruby | **2.7.8** | Stays on Rails 5.2; OpenSSL 1.1.1w is built inline because bookworm only ships OpenSSL 3 and Ruby 2.7's bundled openssl extension can't build against 3 |
| Rails | 5.2.4.3 | Frozen — major upgrade out of scope of current modernisation |
| Postgres | 13 (dev) | Production uses managed Postgres |
| Redis | 6.0 + 6.2.6 sidecar | sidecar = secondary cache (separate db) |
| Resque + Resque-scheduler | 2.0 / 4.4 | submission queue |
| Compiler base | `newtonschool/judge0-newton-compiler:5a5d9de32486…` (label 0.43) | what we layer on; compilers CI tags by commit SHA, not semver |
| Sandbox | `isolate` v2.0 in **cgroup v2 mode** (`docker-entrypoint.sh` sets up the hierarchy at startup) | from compilers image |

The Rails app's Ruby (`/usr/local/ruby-2.7.8`, installed in
`NewtonDockerfile`) is **decoupled** from the Ruby that student
submissions use (`/usr/local/ruby-3.3.6`, language id 72, comes from the
compilers image). Don't conflate them.

## Repo layout you will care about

```
.
├── Dockerfile                       # upstream layout, frozen
├── NewtonDockerfile                 # Newton's production image — USE THIS
├── docker-compose.dev.yml           # dev-only stack; prod deploys the single image
├── docker-entrypoint.sh             # `cron && exec "$@"` — keeps cron alive
├── judge0.conf                      # all sandbox knobs (memory, time, processes, file size)
├── scripts/
│   ├── server                       # `rails db:create db:migrate db:seed && rails s`
│   ├── workers                      # `rake resque:scheduler && rake resque:workers`
│   ├── load-config                  # sources judge0.conf, sets RAILS env
│   └── dev/{shell,bundle,clean,...} # dev helpers
├── bin/
│   ├── newton-smoke-test            # end-to-end smoke, every active language id (54 checks on amd64)
│   ├── newton-postman.json          # Postman mirror of newton-smoke-test (same sections + case names)
│   ├── newton-bounds-test           # HELLO / TLE / OOM enforcement probes, sync + async
│   ├── lint-active-rb               # active.rb + archived.rb lint (also runs at image build)
│   └── agricius                     # release tarball generator (rare use)
├── db/
│   ├── languages/active.rb          # canonical language id → command map
│   ├── languages/archived.rb        # historical/dropped languages
│   ├── languages/helpers/           # sandbox-side helpers → /usr/local/bin (3001 newton-mars-run, 3010, 3012)
│   ├── seeds.rb                     # loads active.rb + archived.rb into DB
│   └── migrate/                     # rails migrations (don't add new ones lightly)
├── app/jobs/isolate_job.rb          # the sandbox runner — most complex Ruby in the repo
├── app/controllers/submissions_controller.rb
├── cron/{clear_cache,telemetry}     # baked-in cron entries; expect /api/tmp/environment from scripts/load-config
└── config/                          # standard Rails 5 config layout
```

## Languages: how a submission flows

1. `POST /submissions` → `submissions_controller.rb` validates + persists.
2. Resque enqueues `IsolateJob` with the submission token.
3. `IsolateJob#perform`:
   - Calls `isolate -b <id> --init` to create `/var/local/lib/isolate/<id>/box`.
   - Writes the source from `submission.source_code` to `box/<source_file>`.
   - Runs the language's `compile_cmd` (if any) inside isolate via `--run`.
   - Runs the `run_cmd` inside isolate.
   - Captures stdout/stderr/metadata.
   - `isolate --cleanup` afterwards.
4. The submission row's `status_id` is updated; the API returns it.

`db/languages/active.rb` is the **single source of truth** for which
language ids exist and what they invoke. Editing it requires a
`rails db:seed` to take effect (which `scripts/server` runs on startup).

## Per-language tuning conventions

- **C / Fortran compile commands** carry lenient flags so GCC-9-era
  student code still compiles on GCC 14 (which promoted four warnings to
  errors). Don't strip these:
  ```
  -Wno-error=implicit-function-declaration
  -Wno-error=implicit-int
  -Wno-error=int-conversion
  -Wno-error=incompatible-pointer-types
  ```
  And `-fallow-argument-mismatch` for Fortran (gfortran 10+ broke
  argument-mismatch tolerance).
- **JVM-based languages** (Java, MARS) pass `-XX:ActiveProcessorCount=2`
  (or set `JAVA_OPTS` for launcher scripts). Without this the JVM sees
  host nproc and spawns threadpools that hit `RLIMIT_NPROC` inside the
  sandbox → `pthread_create EAGAIN`.
- **Kotlin compile (id 78)** carries explicit JVM heap caps via `-J`
  flags on `kotlinc`:
  ```
  -J-Xmx384m -J-XX:MaxMetaspaceSize=80m -J-XX:ReservedCodeCacheSize=32m -J-XX:+UseSerialGC
  ```
  Reason: `IsolateJob#compile` hardcodes the compile cgroup's
  `--cg-mem` to `Config::MAX_MEMORY_LIMIT` (NOT the per-submission
  `memory_limit`), so the compile step is fixed at 500 MB on staging.
  Default G1GC + uncapped metaspace pushes total JVM footprint past
  500 MB even on hello-world and the cgroup OOM-killer SIGKILLs the
  java subprocess. UseSerialGC is not optional — it's the difference
  between a ~480 MB and a ~600 MB resident footprint.
- **GCC id 50 (C) / 54 (C++)** are the only C/C++ toolchain entries in
  active.rb (both point to `/usr/local/gcc-9.5.0/...`). Ids 3003/3004
  (GCC 14) live in `archived.rb`. See `compilers/CLAUDE.md` for why the
  image ships only 9.5.
- **Verilog id 3005 (Icarus 13.0)** uses an unusual two-file submission
  model: `source_code` is the student's DUT, `stdin` is the
  instructor-supplied testbench. `compile_cmd` parse-checks the DUT
  alone with `iverilog -tnull` (so DUT syntax errors go to the Compile
  Error bucket); `run_cmd` does `cat > tb.v && iverilog ... && vvp ...`
  and forwards vvp's stdout verbatim — no filtering. Problem authors
  must capture `expected_output` by running their testbench and
  including everything vvp prints, including the
  `tb.v:N: $finish called at T (1s)` epilogue (or use `$finish(0);` in
  the testbench to suppress that line at source). Full design rationale
  in `docs/superpowers/specs/2026-05-02-iverilog-integration-design.md`.
- **C# .NET 7 / .NET 8 (ids 3007/3008).** dotnet on Linux uses a W^X
  double-mapped JIT code allocator that calls `memfd_create` +
  `ftruncate` to reserve a code cache sized from host RAM. On EC2 prod
  that reservation exceeds isolate's `RLIMIT_FSIZE` and kills dotnet
  with SIGXFSZ during runtime init — before any user-visible output.
  Fix: `DOTNET_EnableWriteXorExecute=0` lives in the compiler image's
  Tier 12 ENV (compiler 0.33+); the per-language `env:` array on each
  .NET record (see "Per-language env propagation" below) declares it
  alongside `DOTNET_NOLOGO` and `DOTNET_CLI_TELEMETRY_OPTOUT`, and
  `IsolateJob` re-exposes those names to the sandbox via `-E NAME` on
  both compile and run. Without that propagation isolate strips them.
  Diagnostic fingerprint when broken: compile exits 153 (=128+25=
  SIGXFSZ) with empty stdout/stderr. Mono (3006) uses a different
  runtime and ships no `env:` array.
- **Per-language env propagation (`env:` on active.rb).** Languages
  with runtime-specific environment needs (e.g. .NET's
  `DOTNET_EnableWriteXorExecute`) declare an `env:` array of bare env
  var NAMES on their `active.rb` record. `IsolateJob#language_env_flags`
  expands those into `-E NAME` flags, splicing them into both compile
  and run isolate commands. Values are sourced from the compiler
  image's Dockerfile ENV — `active.rb` only declares which names to
  propagate (the NAME-only form, not `NAME=value`). Validation
  (`EnvValidator`) runs at seed time and via `bin/lint-active-rb`:
  must be an Array of String, each entry a POSIX-style env var name
  (`[A-Za-z_][A-Za-z0-9_]*` — mixed case allowed because .NET names
  aren't all-uppercase). Languages with no env requirements simply
  omit the key.
- **Submission assets (Phase 3, new in 0.67).** Languages may declare
  an `assets:` array in `active.rb` (Verilog 3005 declares `wave.vcd`
  with regex `\.vcd$`). After `run_cmd` exits, `IsolateJob` calls
  `AssetCapture` to glob the box for matching files and persist them
  as `submission_assets` rows (base64 in a `text` column, capped per
  declaration / `MAX_MAX_ASSET_SIZE`). Two-level decision: per-call
  opt-out via `skip_assets: true` in the POST body, plus implicit
  per-language opt-in (no `assets:` array → no capture work).
  Validation runs at seed time (fails container boot on bad regex)
  and via `bin/lint-active-rb` (CI gate). API: extended submission
  GET returns asset metadata when `fields=...,assets`; bytes via
  `GET /submissions/:token/assets/:logical_name`. To fetch multiple files in
  one request, use `GET /submissions/:token/assets?file=one.txt,two.txt`;
  the response is `{ "data": { "one.txt": "<base64>", ... } }` and omits
  unavailable files. The single-file URL remains supported. Full design in
  `docs/superpowers/specs/2026-05-05-submission-assets-design.md`.
- **MIPS Mars 4.5 id 3001.** A caller that includes `me` in
  `command_line_arguments` opts into `mars-state.txt` and `mars-text.txt`
  submission assets. `newton-mars-run` captures the register and memory
  dump and adds bounded windows for Data, External Data, Heap, Stack, Kernel
  Data, and MMIO. A Java dump format built in `NewtonDockerfile` reads MARS's
  `ProgramStatement` values and writes `mars-text.txt` as tab-separated
  Address, Code, full Basic, source line number, and Source fields. MARS's
  `SegmentWindow` format truncates Basic at 22 characters and must not be used
  for this asset. The Stack window covers the 2 KB below
  MARS's initial `$sp`, keeping hexadecimal dumps within the local 20 KB asset
  cap. It keeps MARS errors on stderr. With `me`, it also supplies
  `ae1 se1`, so assembly and runtime errors return Runtime Error (NZEC)
  instead of Accepted (3001 has no compile step). The asset uses these
  tab-separated lines:
  - Integer register: `$N ($name)<TAB><value>` (for example `$8 ($t0)`).
  - FP register: `$fN<TAB><value>`; even-numbered FP registers also have
    a second, double-precision value.
  - Memory row: `Mem[0x…]` followed by a tab, one to four tab-separated
    word values, and a trailing tab. The first row starts at the requested
    start address, not a 16-byte boundary; each later row starts 16 bytes
    after the previous one. The final row may contain fewer than four words.
  - Text row: `<address><TAB><code><TAB><full basic><TAB><source line><TAB><source>`.
    Source line and source are empty for generated instructions with no source.
    Tabs in Basic and Source become spaces so each row has exactly five fields.

  No asset is returned without `me` or after an assembly error. The wrapper
  omits MARS's empty-text-segment dump notice from assembly-error stderr.
  The lane declares a 40,960-byte `max_size` for each asset; `MAX_MAX_ASSET_SIZE`
  can lower the effective cap. Production also caps assets at 40,960 bytes.
  A large assembled listing can exceed that cap and make `mars-text.txt`
  unavailable while `mars-state.txt` remains available. The tab-separated
  listing is smaller than the old padded dump; callers should still handle
  a missing text asset. Existing padded text assets must be rerun to get full
  Basic instructions. Callers that do not need the snapshot (for
  example hidden test cases) should send no `command_line_arguments` and set
  `skip_assets: true`. With `me`, MARS does not append its usual final
  blank line to stdout. The helper restores MARS's step-limit notice to
  stdout when one is emitted.
- **C + Lex/Yacc id 3010 (compiler-design lab).** `source_code` is a
  *bundle*: every file starts with a marker line
  `/* ==== FILE: name.ext ==== */` (`.l .y .c .h`, at most one `.l` and
  one `.y`; no marker = the whole buffer is one lex spec, compiled as
  `main.l`). `stdin` is the input fed to `./a.out`. `compile_cmd` is just
  `/usr/local/bin/newton-cdlab-build %s`: it splits the bundle **inside
  the sandbox** with the generic `newton-bundle-split`, then runs
  `bison -y -d` → `flex` → GCC 9.5 with id 50's lenient flags (+
  `compiler_options`, `-ly`/`-lfl`/`-lm`). Both 3010 helpers live in
  `db/languages/helpers/` alongside `newton-mars-run`;
  `NewtonDockerfile` installs the helpers to `/usr/local/bin` (isolate
  mounts `/usr`, not `/api`) and runs `newton-cdlab-selftest`, which needs
  compilers Tier 15 (label 0.39+) —
  the build fails on an older base by design. `compile_output` is a
  stage log: `==> bison -y -d yFile3.y` etc. appears only for a stage
  that printed something or failed, and diagnostics carry bare file names
  (`yFile3.y:42`) matching the marker names. Contract rules:
  - The build drops exactly **one** leading empty line, so a bundle may
    start with one newline; marker-less flex errors then say `main.l:N`
    for line N of the text after it. Other blank lines before the first
    marker are ignored; any other text there is a Compilation Error
    ("text before the first file marker"), so once any marker is present
    every file must start with one.
  - A line that *looks* like a marker (`/*`, some `=`, `FILE` in any case,
    `:`; also with a no-break space or fullwidth `=`/`:`) but is not exact
    is a hard error, never content — so a banner comment like
    `/*===== File: scanner.l =====*/` fails the build; the message says
    to reword it.
  - bison `%skeleton` is refused (bison runs the named file through m4,
    which could run shell commands at compile time).
  - Capture `expected_output` by running the reference solution through
    3010 (the lab handout's sample output is not reproducible as written).

  Keep `%` out of `compile_cmd` apart from the single `%s` —
  `bin/lint-active-rb` checks it (it runs at image build; CI has no PR
  job, so run it locally before merging).

- **CircuitRun ESP32-S3 DevKitC-1 id 3011.** Same stdin payload and asset
  names as 3009 plus `network.json` (the simulated Wi-Fi and BLE traffic),
  each asset with a 1 MiB `max_size` (production's
  `MAX_MAX_ASSET_SIZE` of 40960 bytes caps it). `compile_cmd` builds
  the firmware (`build/firmware.bin`, a 4 MiB flash image) under judge0's
  `MAX_*` limits with no stdin, and `run_cmd` boots it in the CircuitRun
  dist's patched QEMU (`qemu-system-xtensa`) and grades it. A sketch error
  is a Compilation Error with gcc's `main.ino:<line>:` text. Needs a
  compilers image whose Tier 13 pins the Uno + ESP32-S3 dist (label 0.40+);
  the simulated radio and `network.json` need its radio dist (label 0.41+),
  as an older runner refuses a request that enables `network.json`. A
  sketch that uses a radio feature the simulator doesn't model (a Soft-AP,
  ESP-NOW, a BLE scan) makes the runner exit 1: a Runtime Error whose
  stderr and `result.json` give the reason.
  The compile needs `MAX_MAX_FILE_SIZE` of at least 8192 KB (blink fails
  at 4096 KB). Under `MAX_MEMORY_LIMIT` (512000 KB on the public prod
  stack) blink, a `<bits/stdc++.h>` sketch with a few containers and a
  `std::regex` sketch compile; one combining `<bits/stdc++.h>`,
  `std::regex`, `std::wregex` and about ten containers goes over and fails
  as a Compilation Error (`Killed signal terminated program cc1plus`).
  Measured on arm64.

- **Solidity id 3012.** `source_code` is the student's `Solution.sol`.
  `stdin` is the test case: a Foundry test file that imports
  `../src/Solution.sol`. `compile_cmd` (`newton-solidity-build`) makes a
  Foundry project in the sandbox and runs `forge build`; `run_cmd`
  (`newton-solidity-test`) runs `forge test`. stdout has one line per
  test, sorted by name: `PASS <name>`, `SKIP <name>` or
  `FAIL <name>: <reason>`, with one line for each `invariant_` function.
  When more than one test contract has tests, each name starts with its
  contract's name and a dot. A reason is one line, cut to 300 characters
  with `...` after it when it was longer, and a failure forge gives no
  reason for has no `: <reason>`. forge reports some failures for a
  whole contract: a `setUp` that fails or skips, or a constructor that
  skips, prints one `setUp()` line in place of that contract's tests, a
  constructor that fails prints one `constructor()` line, an invariant
  campaign forge cannot set up (no contract to call) prints one line,
  for the first invariant, and forge 1.10.1 runs no other test of a
  contract that has a `testFail*` function. forge also runs
  `statefulFuzz*` functions as invariants and `table*` functions as
  tests. An empty test file (or one of only spaces) prints
  `No tests to run. …` and one without test functions
  `No tests found. …`. `console.log` lines go to stderr, with colour
  codes removed and other control characters turned into spaces; forge
  leaves out an empty `console.log("")`. forge's warnings about a test
  contract, such as a `setup()` function that should be `setUp()`, go to
  stderr too, as `Warning in <contract>: …` lines. The four
  `newton-solidity-*` files live in `db/languages/helpers/`;
  `NewtonDockerfile` runs `newton-solidity-selftest`, which needs
  compilers Tier 16 (label 0.42+). Contract rules:
  - A failing test exits 0, so its status comes from comparing
    stdout with `expected_output` (Wrong Answer); with no
    `expected_output`, a run that exits 0 is Accepted whatever its lines
    say. Exit 1 (Runtime Error) means the test file did not compile with
    the contract or the run stopped before it produced results; exit 137
    means the memory limit stopped it (newton-api's Submit reports exit
    137 as Memory Limit Exceeded). stderr gives the reason in both cases.
  - All stderr is cut to 500 lines of 400 characters, so it stays under
    `max_file_size`. When the test file does not compile, the compiler's
    warnings are left out, so the cut cannot remove the error.
  - A hidden test case's stdout and stderr quote the test: assertion
    values, the test file's source lines when it does not compile with
    the contract, and anything the contract reverts with or logs. A caller
    must not show either one to the student for a hidden test case.
  - isolate deletes symbolic links from the box when a step ends, so
    `run_cmd` makes the `lib` link to `/usr/local/share/solidity-lib`
    again. Don't replace the link with a copy: that writes about 3 MB
    (420 files) of library sources into the box on every run.
  - Both steps pin themselves to one CPU with `taskset`. forge starts
    about four threads per CPU it may use, and isolate lets it use every
    CPU of the node. On more than one CPU forge can also run two solc at
    once: the smoke test's staking contract, whose test file deploys an
    OpenZeppelin ERC20Permit token, went over 256000 KB on two CPUs and
    takes about 183 MB on one. On one CPU a run holds 8 processes and
    threads, so `max_processes_and_or_threads` must be at least 8 (7
    stops the run), and fuzz inputs, which depend on the number of CPUs,
    are the same on every node. The worker pod's `cpu: "1"` limit does
    not replace the pin: it is a time quota, and forge in an isolate box
    counts the node's CPUs. Under a one-CPU quota without the pin, on a
    10-CPU host, a run had 45 to 47 threads and the staking case took
    about 338 MB.
  - A test file that imports forge-std's `Vm.sol`, directly or through
    another forge-std file such as `Base.sol`, `StdAssertions.sol`,
    `StdCheats.sol`, `StdUtils.sol` or `Test.sol` (14 of the other 22
    files at the top of forge-std's `src/` bring it in), makes forge
    write `out/Vm.sol/Vm.json` (750,443 or 750,444 bytes), so
    `max_file_size` must be at least 733 KB; 732 stops the run. The
    compiled test contract is written under the same limit and holds the
    creation code of every contract the test file deploys: 783 KB
    (801,370 bytes) for a Governor test file of 27 tests, and 1,469 KB,
    over the 1024 KB newton-api sends, for 100 tests of 20 calls each
    written out.
  - A test file compiles in the run step, under the submission's
    `memory_limit`. Whole-box peaks: `TestBase` from
    `forge-std/Base.sol` and `StdAssertions` from
    `forge-std/StdAssertions.sol` 38 MB; adding `StdCheats` or
    `console.sol` 89 to 93 MB; `forge-std/Test.sol` about 170 MB, killed
    at 128000 KB (stderr then names the smaller imports); `Test.sol`
    with OpenZeppelin's ERC1155, ERC20Permit, ERC721 or ERC721Enumerable
    in the contract 177 to 182 MB; with a Governor, 213 MB for 3 tests
    and 242 MB for 32. newton-api sets `memory_limit` per question, from
    256000 KB (250 MB) to 512000 KB. A Governor test file of 37 tests on
    `forge-std/Test.sol` took 247 MB with one correct contract and ran
    out of memory with a correct contract that imports more OpenZeppelin
    extensions; at 320000 KB that run passed, using 249 to 250 MB. Raise
    a question's `memory_limit` when its reference run comes within
    about 45 MB of the limit: under one 100-test file on
    `forge-std/Test.sol`, a correct token that inherits five
    OpenZeppelin extensions took 250 MB, the whole limit, where a
    hand-written one took 209 MB.
  - forge repeats the test contract's deployment, and what `setUp`
    deploys, in every test's result, so memory grows with the size of
    the test contract times the number of tests. With newton-api's
    limits (2 s of CPU, 256000 KB), a one-function counter contract and
    a test file on `TestBase` and `StdAssertions`: 50 tests of 20 calls
    written out took 153 to 158 MB; 175 one-call tests with the same
    body and an `assertEq` message 218 to 220 MB, and 200 ran out of
    memory; with a different value in each test 150 took 199 to 201 MB
    and 175 ran out of memory. The same test files on
    `forge-std/Test.sol` take more: 50 tests of 20 calls written out 216
    MB, and 150 one-call tests with a different value in each 228 MB.
    Each `assertEq` written in the test file also costs the compiler
    about 0.2 MB (0.03 MB or less when the tests call one helper
    function that does the `assertEq`): on `forge-std/Test.sol` a test
    file with 300 `assertEq` lines took 230 to 242 MB and one with 400
    ran out of memory. In the run step forge compiles the test file
    twice: with `--match-path` it first compiles for the list of
    functions only, which costs 0.3 to 0.4 s of CPU on a
    `forge-std/Test.sol` test file. CPU on an idle host: Governor test
    files of 32 to 37 tests on `forge-std/Test.sol` took 1.1 to 1.3 s;
    the invariant bullet has the numbers for Foundry's default invariant
    settings. With other boxes running on the host a run takes more CPU
    time: a 37-test Governor file that took 1.10 s alone took up to 1.40
    s with four boxes running at once and up to 1.44 s with seven. A
    question with many tests needs several test cases.
  - All numbers here are from arm64 (an Apple M4 Pro), two runs each.
    Production nodes are amd64, where CPU time has not been measured.
  - Each test may use 100,000,000 gas (`gas_limit`; an inline
    `forge-config` comment cannot raise it). A contract that loops
    forever on storage writes ends as a FAIL line; one that loops
    forever on external calls or on events fills the memory limit first
    (exit 137). A test the gas limit stops prints
    `FAIL <name>: EvmError: Revert`, the same line as a revert without a
    reason, when the gas runs out inside a call the test makes, and
    `FAIL <name>: EvmError: OutOfGas` when it runs out in the test
    function itself. A test function that makes many calls can end with
    either line, depending on where the last of the gas goes: 2000 ERC20
    `transfer` calls to new addresses in one test function end with one
    or the other, and 1000 pass.
  - The build drops one leading empty line (newton-api sends one), so
    solc's line numbers match the editor's, and a byte order mark at the
    start of `Solution.sol`; the run step drops one at the start of the
    test file. Compiler warnings about the bundled libraries' own files
    are hidden (`ignored_warnings_from`).
  - Only the test contract may call cheatcodes (`vm`), and only forge
    may call the test contract's `setUp` and test functions: a cheatcode
    call from any other contract, or another contract's call to one of
    those functions, turns the whole run into one FAIL line. forge keeps
    the call traces of only one run of a fuzz test, of only one row of a
    table test and of only part of an invariant campaign (20 to 154 of
    the 800 calls of 16 runs of depth 50 in the passing campaigns
    measured, and 4 when most calls reverted), so the check sees only
    those calls; put the cases a grade depends on in unit tests. Of
    forge-std's assertions, `assertTrue`, `assertFalse` and the
    comparisons of `uint256`, `int256`, `address`, `bool` and `bytes32`
    values call a cheatcode only when they fail, so a helper contract
    may use them; one that fails in a unit test's helper turns the run
    into that FAIL line. The assertions on strings, `bytes` and arrays,
    and the approximate and decimal ones, call a cheatcode every time:
    in a helper contract they turn a passing run into that FAIL line. A
    helper contract in the test file may still deploy the student's
    contract with `new` (`dynamic_test_linking = false`). A Foundry
    script the student writes (`vm.startBroadcast`) gets that line when
    a test calls it, so a deploy question asks for a plain contract that
    deploys.
  - An invariant test's handler is not the test contract, so it can't
    call cheatcodes either; the same forge-std assertions as in a helper
    contract are fine in a handler, and one that fails there fails the
    campaign with its message. For calls from several users, send the
    handler's calls through small forwarding contracts
    (`function send(address target, bytes calldata data) external` that
    does `target.call(data)`), or skip the handler: target the student's
    contract and list the callers with `targetSender` in `setUp`.
    Invariant tests run 16 runs of depth 50 (`[invariant]` in
    `newton-solidity-foundry.toml`, raised per test with an inline
    `forge-config` comment) with the fuzz seed. Foundry's default of 256
    runs of depth 500 takes about 1.4 s of CPU for a one-function
    contract, about 1.8 s when its test file imports
    `forge-std/Test.sol`, and more than the 2 s newton-api allows for an
    ERC4626 vault, which takes 0.8 to 0.9 s at 16 runs of depth 50. When
    a handler call fails (an assertion in the handler, or a revert under
    `fail_on_revert`), every `invariant_` line is a FAIL: with its own
    reason if that invariant failed too, otherwise with the handler's.
    An `afterInvariant` failure shows on one `invariant_` line.
  - A test must reach the student's code through calls to a deployed
    contract. Code from `Solution.sol` that the test contract runs
    itself (a library function, internal or external, a free function, a
    user-defined operator, a modifier, a contract the test inherits)
    passes the cheatcode check as the test contract, and can end the
    test as a pass before its assertions run. Reach such code through a
    small contract in the test file whose function returns the result,
    and compare that result with `assertEq` on plain types in the test
    contract: a wrapper that checks inside itself, or a comparison made
    with the student's operator, passes wrong code.
  - Take only the contract under test from `Solution.sol`. Declare the
    events, custom errors, constants and interfaces the question
    specifies in the test file (or import them from OpenZeppelin or
    forge-std), and call the student's contract through such an
    interface. `emit Token.Transfer(...)` before `vm.expectEmit`,
    `Token.SomeError.selector`, a constant imported from `Solution.sol`
    or a call through the student's own contract type compares the
    student's contract with its own declarations: a wrong event, error,
    constant or function signature passes.
  - `vm.expectRevert(data)` passes whichever contract reverts with those
    bytes. When the error must come from another contract (a token's
    `ERC20InsufficientBalance` passing up through a vault), name that
    contract: `vm.expectRevert(data, address(token))`.
  - Assert in the test function, not in `receive()`, `fallback()` or a
    callback the student's contract calls. A failing assertion there
    reverts into the contract, and a contract that ignores a low-level
    call's result or catches the revert hides it: the test passes. Let
    those functions record what they saw, `msg.sender` included, in
    state variables, and assert on them in the test function. Assert
    that `msg.sender` was the contract that should call back, or check
    the resulting state on a contract the test deployed (such as
    `nft.ownerOf`): the student's contract can call a public callback
    itself, with any arguments.
  - Keep the test contract's own helper functions and state variables
    `internal`. The student's contract can call any public function of
    the test contract through `msg.sender` (forge always deploys it at
    `0x7FA9385bE102ac3EAc297483Dd6233D62b3e1496`), and a cheatcode run
    there counts as the test contract's.
  - A hidden test keeps each expected value in an `internal` state
    variable set by its initializer or by the constructor, for example
    `uint256[3] internal expected = [uint256(586268941), 517691607, 858955650];`,
    and its test functions compare with that variable. The student's
    contract can read the test contract's deployed code and run a copy
    of it, which gives it every value a test function holds or computes:
    a literal, a `constant`, an `immutable`, a literal `setUp` assigns,
    and the result of a reference function a test calls. An initializer
    and the constructor run at deployment and are not in the deployed
    code (a reference written as an internal function of the test
    contract and called only from the constructor is not either), and
    one contract cannot read another's storage. A contract the test file
    deploys, even one only the constructor uses, stays deployed at an
    address the student's contract can compute and call, so write a
    reference as an internal function of the test contract, and keep
    expected values out of the public state of helper and handler
    contracts. Measured on one question: such a copy got PASS on all 3
    tests against expected values computed in the test, in `constant`s
    and in `immutable`s, and FAIL on all 3 against values set by an
    initializer or by the constructor. Nothing in the run step detects
    the copy.
  - Don't let a grade depend on a fuzz, invariant or table test: write
    the cases a grade depends on as unit tests. Fuzz tests use a fixed
    seed (`seed` in `newton-solidity-foundry.toml`), so one submission
    always gets the same inputs, but the inputs can change with any edit
    to `Solution.sol`, even a comment: the compiler's hash of the source
    file is in the bytes forge takes values from. A wrong contract
    passes when the inputs miss its bug, and can fail after an unrelated
    edit. Foundry also skips a fuzz input whose call returns its assume
    marker, which the student's contract can revert with, and forge
    discards an invariant campaign's handler or target call that reverts
    with the marker, even under `fail_on_revert`. forge reads a table
    test's rows, and a fuzz parameter's fixtures, through public
    `fixture<Name>` getters of the test contract, which the student's
    contract can call: a fixture never holds an expected value.
  - Cheatcodes that open a network connection, such as
    `vm.createSelectFork`, fail (`--no-network`). `vm.ffi` stays off: an
    inline `forge-config` comment does not turn it on, on the contract or
    on a function. File cheatcodes such as `vm.readFile` are off
    (`fs_permissions = []`) unless an inline `forge-config` comment in the
    test file turns them on; `vm.getCode` is not one of them and works.
  - Don't call `vm.pauseTracing`: forge's JSON output then fails
    (`key must be a string`) and every run is a Runtime Error.
  - A test runs in forge's own EVM, not on a chain. The sender of a call
    pays no gas fee (`vm.txGasPrice` only sets what the contract reads),
    the 24 KB contract size limit is not applied, and `block.timestamp`
    and `block.number` start at 1.

## Build commands

```bash
# arm64 (Mac dev, once the pinned compiler base has an arm64 image)
docker buildx build --platform linux/arm64 \
  -f NewtonDockerfile -t newtonschool/newton-judge0:0.76 --load .

# amd64 (EC2 / prod)
docker buildx build --platform linux/amd64 \
  -f NewtonDockerfile -t newtonschool/newton-judge0:0.76 --load .
```

A full build takes ~15-20 min (most of it is OpenSSL 1.1 + Ruby 2.7.8
from source; the rest is bundle install).
The pinned 0.43 compiler base has only an amd64 image. For MIPS-only
local validation on arm64, an arm64 Tier 15 base can be substituted in a
temporary Dockerfile that also leaves out `newton-solidity-selftest` (it
needs Tier 16); the available 0.39 base lacks 3011's ESP32-S3 support.

## Dev workflow

Build the image first (see Build commands above; re-run when `Gemfile`,
`NewtonDockerfile`, or `db/languages/helpers/` changes). Then bring up the stack —
`docker-compose.dev.yml` includes nginx and resque-web images that are
old and may not start on current Docker Desktop, so skip those:

```bash
# Essentials only (skip nginx + resque-web + pgbouncer)
docker compose -f docker-compose.dev.yml up -d judge0 db redis redis-sidecar

# Start workers in the judge0 container (separate exec session)
docker compose -f docker-compose.dev.yml exec -d --privileged judge0 \
  bash -c 'source /api/scripts/load-config; cd /api && rake resque:workers QUEUE=*'

# Hit the API
curl http://localhost:2358/languages | jq

# Tear down (drops volumes)
docker compose -f docker-compose.dev.yml down -v
```

The host repo bind-mounts at `/api` inside the container, so editing
Ruby/Rails code is live (no rebuild needed for code-only changes; only
binaries — Ruby version, gems via `bundle install`, etc. — need a rebuild).

## End-to-end smoke test

```bash
JUDGE0_URL=http://localhost:2358 ./bin/newton-smoke-test
```

Submits a hello-world or equivalent behavioral smoke for every active language
id, including MIPS state capture and error paths, 3011's Wi-Fi and BLE
cases and unsupported Soft-AP case, and 3012's test file, contract
error and OpenZeppelin case. Expected: **54 PASS / 0 FAIL / 0 SKIP**
on amd64; **52 PASS / 0 FAIL / 2 SKIP** on arm64 (NASM and FreeBASIC are
amd64-only upstream). Verilog waveforms, CircuitRun result artifacts, and
MIPS state and text add asset checks; the Bash lane contributes three
(hello-world, `man`, `whatis`).

Two companions move with the smoke test when a language is added:
`bin/newton-postman.json` mirrors its cases as importable Postman requests
(folders follow the smoke sections, same case names), and
`bin/newton-bounds-test` probes HELLO / TLE (`cpu_time_limit=1`) / OOM
(64 MB cap, 200 MB alloc) per language in sync and async mode — 73 probes
per mode with 3011's radio probes (27 HELLO + 26 TLE + 18 OOM + the 64 MB
low-memory floors of CircuitRun 3009 and Solidity 3012).

**Plain-text API mode cannot return non-ASCII output.** judge0 stores
stdout/stderr/compile_output base64-encoded and decodes them as binary,
so without `base64_encoded=true` any byte above 0x7F fails the response
("cannot be converted to UTF-8", HTTP 201 with only `token` + `error`).
The compiler image runs with `LC_ALL=en_US.UTF-8`, so gcc/bison
diagnostics quote with `‘…’` and every compile error trips this. Always
send `base64_encoded=true`; smoke checks that read compile errors
(`t_ce`, and the Postman grammar-error request) do.

Rspec tests in `spec/` are mostly upstream — Newton has not added
comprehensive specs. Don't rely on `bundle exec rspec` for end-to-end
validation; use `bin/newton-smoke-test`.

## judge0.conf knobs

`judge0.conf` is the dev/local config only — `.dockerignore` keeps it out
of the image. Production runs two separate stacks configured from k8s
secrets: `judge0-config` (judge0-api/-worker, private, cluster-internal)
and `judge0-public-config` (judge0-public-api/-worker, public,
`https://judge0-public.newtonschool.co`), each
with its own Postgres that re-seeds `languages` on boot. A new language
must reach both stacks, and smoke tests should hit both endpoints.

Newton overrides on top of upstream defaults. Comments inline
in `judge0.conf` explain each. Summary:

| Setting | Default | Newton | Why |
|---|---|---|---|
| `ENABLE_PER_PROCESS_AND_THREAD_TIME_LIMIT` | false | `${OVERRIDE_PER_PROCESS_TIME:-true}` → flipped to `false` by `docker-entrypoint.sh` when cgroup-v2 setup succeeds, so `IsolateJob` adds `--cg` and isolate uses `cpu.stat` / `memory.max` (RSS) instead of `RLIMIT_CPU` / `RLIMIT_AS` |
| `ENABLE_PER_PROCESS_AND_THREAD_MEMORY_LIMIT` | false | same — flipped at runtime, gives RSS-based memory limits required for DSA per-question caps to be meaningful for JVM/Node/Python ML |
| `MEMORY_LIMIT` | 128 MB | **8 GiB** | JVM 21 + Node 22 + numpy each pre-reserve >1 GiB |
| `MAX_MEMORY_LIMIT` | 512 MB | **16 GiB** | per-submission memory_limit cap |
| `MAX_PROCESSES_AND_OR_THREADS` | 60 | **2048** | JVM/Node thread pools |
| `MAX_MAX_PROCESSES_AND_OR_THREADS` | 120 | **4096** | compile-time max |
| `MAX_FILE_SIZE` | 1 MB | **1 GiB** | Go 1.23 binaries + Java class+jar bundles can exceed 1 MB |
| `MAX_MAX_FILE_SIZE` | 4 MB | **2 GiB** | per-submission max |
| `MAX_MAX_ASSET_SIZE` | – (new in 0.67) | **20480** (20 KB) | Phase 3 asset cap; clamps any per-language `max_size` |

## Common pitfalls

1. **Compose env vars are overridden by `judge0.conf`.** `scripts/load-config`
   does `set -o allexport; source $CONFIG_FILE` which clobbers anything you
   pass via `docker-compose environment:`. Edit `judge0.conf` for sandbox
   tuning, not compose env.
2. **isolate `--cg` mode normally requires `isolate-cg-keeper` (systemd
   service) to populate `/run/isolate/cgroup`** — not available in
   non-systemd containers. `docker-entrypoint.sh` substitutes for it: at
   startup it lays out `/sys/fs/cgroup/{api.scope,isolate.slice}`, enables
   `subtree_control`, and writes `/run/isolate/cgroup` pointing at
   `isolate.slice`. The "no internal process constraint" is sidestepped
   by moving Rails/Resque into `api.scope` first. If that setup fails
   (cgroup v1 host, non-privileged container), the entrypoint falls back
   silently to rlimit mode.
3. **isolate command in `app/jobs/isolate_job.rb` doesn't expose `-O`
   (open files).** R and Go submissions hit RLIMIT_NOFILE. Adding it
   would mean editing IsolateJob and adding a `MAX_OPEN_FILES` knob to
   `judge0.conf` — a future PR.
4. **`gem 'rails', '~> 5.0'` is intentional.** Bumping to Rails 6/7
   forces a Ruby 3+ migration; we deliberately decoupled student-facing
   Ruby (3.3.6 in compilers image) from app-runtime Ruby (2.7.8) so the
   Rails upgrade can be its own project.
5. **bookworm's `/etc/apt/trusted.gpg.d/*.asc` is occasionally unparsable
   by gpgv** in some Docker Desktop / buildkit environments — `apt-get
   update` fails with "At least one invalid signature was encountered".
   `NewtonDockerfile` has a conditional `[trusted=yes]` fallback that
   activates only when this happens (silent on EC2 builds where apt
   verification works fine). The TLS layer to deb.debian.org still
   authenticates the mirror.
6. **`ennexa/resque-web:latest` ships an obsolete v1 manifest** that
   modern Docker rejects. Don't include it when bringing up the dev
   stack. The Resque jobs themselves run fine without the web UI.
7. **db/languages/active.rb path conventions matter.** Paths must point
   to what the compilers image actually ships. Rebuilding compilers
   without rebuilding judge0 (or vice versa) and forgetting to bump
   the FROM tag in `NewtonDockerfile` means submissions fail with "no
   such file or directory" mid-execution.

## Image is published as

- Docker Hub: `newtonschool/newton-judge0`
- Current tag: **`0.76`** — adds three C# lanes on compiler 0.33:
  3006 Mono 6.12, 3007 .NET 7.0.400, 3008 .NET 8.0.302. Compiler base
  bumped 0.29 → 0.33 (which carries `DOTNET_EnableWriteXorExecute=0`
  for the W^X / RLIMIT_FSIZE workaround), propagated into isolate via
  `-E DOTNET_EnableWriteXorExecute` in `IsolateJob`. Smoke target
  was 28/0/0 at 0.76; it is 54/0/0 on amd64 with lanes 3001, 3010, 3011,
  and 3012 (see "End-to-end smoke test").
- **The compiler base is pinned by commit SHA, not semver.** The compilers
  workflow pushes `judge0-newton-compiler:<git-sha>` and `:latest` only; the
  `0.35`/`0.36` tags on Docker Hub were hand-pushed months ago, and the
  `0.x` numbering lives solely in that repo's
  `org.opencontainers.image.version` label — a semver tag for a new build
  will not exist. `NewtonDockerfile` pins
  `5a5d9de3248619fc998203af2b8eacde1519b990` (Newton-School/compilers#29,
  label 0.43: #28's Tier 16 Solidity for lane 3012, forge and solc without
  cast, anvil and ethers), pushed by the compilers workflow as `:<sha>` and
  `:latest` (digest `sha256:d1b7dff8…`). It sits on #27 (label 0.41:
  CircuitRun ESP32-S3 Wi-Fi and BLE for lane 3011, `86b41a5fd547…`, digest
  `sha256:ed01ff27…`), on #26 (label 0.40: CircuitRun ESP32-S3 for lane
  3011, `c51f91f531a5…`, digest `sha256:526537d7…`), on #23 (label 0.39:
  Tier 15 flex/bison/libfl/liby for lane 3010, built by hand on the build
  box as `:f8f215eac832…` and `:0.39`, digest `sha256:e7ffeab5…`), on #22,
  which caps CircuitRun's arduino-cli at `--jobs 4` / `GOMAXPROCS=4` so
  Arduino builds fit isolate's RLIMIT_NPROC, and #21, which added man-db
  for the Bash lane. CI here
  likewise tags by SHA (CodeBuild pushes ECR `judge0:<git-sha>`, the staging
  workflow Docker Hub `newton-judge0:<git-sha>`, each plus `:latest`), so the
  version numbers elsewhere in this file are a local-build convention rather
  than anything CI produces.
- Production is two stacks (see "judge0.conf knobs"), each pinned to an
  ECR image by git SHA (`405612465938.dkr.ecr.ap-south-1.amazonaws.com/judge0:<sha>`,
  set in kubernetes-cluster-infra `clusters/newton-core/base/code-compiler/deployment.yaml`,
  four lines, and in `clusters/newton-core/prod/code-compiler/deployment.yaml`
  for the four `-surge` copies). A bump changes all eight: every API pod runs
  `db:seed` at start (`scripts/server`), which deletes every language row and
  writes its own image's `active.rb`, so a pod on an older image removes the
  newer languages. `clusters/newton-core/prod/ami-packer/map.json` lists the
  image four more times, for the node image build; pods take the image their
  deployment names.
  As of 2026-12-10 the eight prod lines and `map.json` name
  `judge0:b199ddac…` (judge0#62), and the four lines in
  `clusters/newton-core/staging/code-compiler/deployment.yaml` name
  `newton-judge0:ac321ecb…`, from judge0#63's branch.
  Prod ECR images are built by the AWS CodeBuild project `judge0` (prod
  account, `buildspec.yml`): its webhook builds every push to master and
  pushes `judge0:<sha>` plus `:latest`; a SHA already in ECR is never
  rebuilt; its layer cache is `judge0:buildcache`. CodeBuild is the only
  writer: the old "Trigger Production Build" GitHub workflow was retired
  because it lacked that guard. The ECR repo's
  lifecycle policy keeps the newest 50 tagged images and expires untagged
  entries after 7 days, so a deployed SHA survives about 50 later merges.
  Staging pulls Docker Hub `newtonschool/newton-judge0:<sha>`. Deploys are
  **single-image** (no docker-compose); the deployed image connects to
  managed Postgres + managed Redis from the environment.
- **AL2 → AL2023 NodeClass flip is done.** The karpenter `code-compiler`
  NodeClass moved to `amiFamily: AL2023` ahead of the 0.67 deploy, so
  `docker-entrypoint.sh`'s cgroup-v2 setup is active in prod and the
  RSS-based memory / `cpu.stat`-based time semantics work as designed.
  Future image bumps inherit this — no per-bump prerequisite.
- See `git log` for the 0.53 → 0.67 chronology if you need to bisect a regression.
