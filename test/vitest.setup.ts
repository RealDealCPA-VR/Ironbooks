import os from 'node:os';
import path from 'node:path';

// Isolate Vitest workers from the workspace's live `.bookkeeper-data/` directory.
// `preOpBackupDir(dataDir)` writes to `<dirname(resolveDataDir(dataDir))>/pre-op-backups`, so
// nesting one level under a per-process temp folder guarantees tests never pollute the workspace's
// `.bookkeeper-data/pre-op-backups/`. Tests that explicitly set or clear `BKA_DATA_DIR` keep full
// control over it.
if (!process.env.BKA_DATA_DIR) {
  process.env.BKA_DATA_DIR = path.join(os.tmpdir(), 'ironbooks-vitest-data', `p-${process.pid}`, 'default');
}
