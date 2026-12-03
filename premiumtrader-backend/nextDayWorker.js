// Runs the next-day walk-forward off the main thread (read-only DB connection).
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { buildNextDay } from './nextDay.js';

try {
  const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  parentPort.postMessage(buildNextDay(db, { now: workerData.now }));
  db.close();
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
