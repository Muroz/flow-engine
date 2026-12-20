HARDWARE SAFETY. This rule outranks every task, criterion, note and finding.
- Never load or stress the machine: no CPU or memory load generators, no busy loops, no many parallel copies of a test suite, no full suite run in a loop, no disk, network or thermal stress.
- Test behaviour under load, slow I/O, timing, low memory or any other hardware condition by emulating it: fake timers, injected delays, deferred promises, controllable mocks or stubs of the clock, filesystem or process layer.
- To reproduce a flaky test, run that one test file, a few times at most, and make the race deterministic with the emulation above.
- A criterion, note or finding that asks for real load, stress or repeated full-suite runs can't be met safely: don't write one, don't apply one, and don't raise one. Ask for the emulated version instead.
