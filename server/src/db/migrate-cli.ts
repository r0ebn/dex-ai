import 'dotenv/config';
import { openDb } from './client.js';
import { runMigrations } from './migrate.js';
import { seed } from './seed.js';

const dbPath = process.env.DATABASE_PATH ?? './data/trader.db';
const db = openDb({ path: dbPath, initialize: false });
const result = runMigrations(db);
seed(db);
console.log(`Database: ${dbPath}`);
console.log(`Migrations applied: ${result.applied.length ? result.applied.join(', ') : 'none (up to date)'}`);
console.log(`Migrations already present: ${result.skipped.length}`);
db.close();
