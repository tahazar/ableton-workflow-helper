# Tasks: live-lifecycle

One task per session. Each task is small enough to review in one sitting
and names the criteria it moves toward passing. The acceptance tests in
`packages/cli/test/live/` and `packages/core/test/` are written first and
locked.

- [x] 1. `gatewayPort(env)` in `@awh/core` (AC-31), and the extension's
      one-line change to use it once U11 confirmed the extension sees
      `AWH_PORT` in `process.env`
- [x] 2. Typed `pingGateway(port)` in `packages/cli/src/gateway-client.ts`,
      used by `awh ping` (rule 9)
- [x] 3. `live/state.ts`: state directory, run record read and atomic
      write, the lock with takeover (AC-1, AC-6, AC-32, AC-34)
- [x] 4. `live/procs.ts`: identity, Live scan, port holder with the TCP
      fallback, probe timeouts (AC-12, AC-14)
- [x] 5. `live/host.ts` and `live/live-app.ts`: start and stop by process
      group, host acceptance, launch, quit, force (AC-2, AC-3, AC-22,
      AC-25)
- [x] 6. `live/supervisor.ts`: the state machine and socket server
      (AC-2 to AC-6, AC-15, AC-23, AC-36, AC-37)
- [x] 7. `awh live up` (AC-7 to AC-17, AC-28, AC-29, AC-30, AC-35)
- [x] 8. `awh live status` (AC-18 to AC-21)
- [x] 9. `awh live down` (AC-22 to AC-27, AC-38)
- [ ] 10. Typical Flows entry in the `awh` skill, and the Mac checks still
      open: U7, U10 (Definition of done). U11 and U7 answered and the
      skill entry written 2026-12-02; U10 still open (`ssh localhost`
      fails on the host key before reaching the quit)
