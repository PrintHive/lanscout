---
name: verify-registry
description: Model-check lanscout's device registry against its event promises. Use when a change touches src/registry.ts or the Observation and Device types in src/domain.ts, or when a watch reports wrong, missing, merged, or duplicate devices.
---

# Verify the registry

`test/registry.model.test.ts` runs the real `Registry` through every sequence of up to 6 steps drawn from a fixed set of observations, clock advances, and expiry ticks. After every step it checks six promises a `lanscout --watch` consumer relies on:

1. **Events alone are enough.** A consumer that applies each event the way `runWatch` in `src/cli.ts` does holds exactly the devices `registry.devices()` holds, field for field except `lastSeenMs`. Harm when broken: a watch shows a device at an address it left, or misses one.
2. **One device per address.** After each single event, no two devices the consumer holds share an address. Harm: two printers listed at one IP, because the device that took an address was reported before the one that lost it.
3. **Two printers never merge.** A record that reported a printer never reports one of another kind, or one with another serial. Harm: one printer vanishes into another's record, or a record shows one printer under another's id.
4. **A heard printer is listed.** Right after a printer is heard at an address, a present device with its serial lists that address. Harm: a printer on the network is missing from the scan.
5. **`DeviceSeen` keeps its throttle.** No `DeviceSeen` arrives within `sightingEveryMs` of the device's previous event.
6. **Only `DeviceAdded` introduces a device.** A `DeviceAdded` names a device the consumer does not hold. Every other event names one it does hold, by its id or one of its `formerIds`. Harm: a watch announces a device it already lists, or reports a printer gone twice.

A step that throws also fails the check.

## When to run it

Run it when a change touches any file under Coverage. It is part of `pnpm test`, so CI runs it on every pull request.

```sh
pnpm vitest run test/registry.model.test.ts                          # depth 6: 1.1 million sequences
REGISTRY_MODEL_DEPTH=7 pnpm vitest run test/registry.model.test.ts   # depth 7: 11 million, before a registry PR
node scripts/registry-model-mutants.mjs                              # proves the check still catches each past bug
```

## Read a failure

The failure message is the shortest counterexample: numbered steps in plain words, then the broken promise. Replay it by hand as a unit test in `test/registry.test.ts` before you change any code.

- **A real bug:** the steps are something a network can do, such as two printers trading a DHCP lease or the ARP cache listing an address after its device left. Fix `src/registry.ts`. Do not weaken the invariant or drop the step.
- **A modeling error:** the steps are impossible on a real network, for example a sighting with a timestamp that goes backward. Fix the step set in `STEPS` and say why in the PR.
- **An intended behavior change:** update the invariant and this file in the same PR, and say which promise changed in the README.

If a mutant in `scripts/registry-model-mutants.mjs` reports `STALE`, the code it re-breaks has moved. Update its `find` text to the current code that implements the same fix. If one reports `MISSED`, the check lost the power to catch that past bug; fix the check, not the mutant.

## Scope

Verified: every order of the 10 steps in `STEPS`, up to 6 steps in CI and 7 when run by hand, against the real code. The steps cover two printers that trade one address, a printer that moves address, an OctoPrint host with no serial at a printer's address, a cached ARP entry, an open port, an mDNS host, an addressless Tailscale peer, a 35 s clock advance, and an expiry tick with `staleAfterMs` 60 s and `sightingEveryMs` 30 s.

With 10 steps, depth 6 takes about 29 s on a laptop. With 9 steps it took about 15 s in CI and depth 7 about 6 min on a laptop; expect depth 7 to take roughly twice that now (not measured).

Not verified: sequences longer than the bound, observations outside the step set (SSDP, more than two printers or addresses, two MACs), liveness checks from `registry.due`, the sources themselves, and the `Stream` wiring in `fold`.

## Coverage

| Promise | Code it covers |
| --- | --- |
| 1, 2, 6 | `Registry.add`, `Registry.expire`, `#report`, `#reclaimAddresses`, `#unlink` in `src/registry.ts` |
| 3, 4 | `#reclaimAddresses`, `#serialsLinkedBy`, `#printerKindsLinkedBy`, `absorb`, `mergePrinter` in `src/registry.ts` |
| 5 | `#report`, which every event passes through, in `src/registry.ts` |

Past bugs the mutants put back: `4b0981e`, `cfa5c8c`, #4, #5, `4435b5a`, the stale-ARP printer merge this check found, the second `DeviceGone` that `cfa5c8c`'s test guarded, and the two halves of the serial-less printer merge this check found (#14): the address a printer of another kind did not take, and the guard against linking two printer kinds. One more mutant removes a rule rather than restoring a bug: since watch mode (`10f6c3c`), a device merged with one still live is not announced as new.

Last confirmed in sync with the code at the merge of #14 (the serial-less printer fix). At `8aad4c5`, before it, promise 3 failed: a printer with no serial (OctoPrint always, Klipper when Moonraker reports none) has only an `ip:` key, so one that took another printer's address joined that printer's record. Move this forward only after you confirm the steps and invariants still describe the code at the new commit.
