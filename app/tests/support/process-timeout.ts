// Shared wall-clock limit for a test-spawned process or a test-level child (execFileSync / spawnSync / execFile / browser launch).
//
// 3 minutes, not 30 seconds: on the shared GitLab runner a child that normally takes a few seconds can take far longer under
// contention (pipeline 271 died with `spawnSync node ETIMEDOUT` in mark-pdf-ready.test.mjs; pipeline 272, same code, passed).
// A genuinely hung child is still killed, and the `full-test` job keeps its own 2 h limit.
//
// Not for: network timeouts, polling/wait deadlines, UI waits, or any timeout that is itself the behaviour under test.
export const PROCESS_TIMEOUT_MS = 180_000;
