import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { db } from '../common/database.ts';

try {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('./migrations/', import.meta.url)) });
  console.log('Database migrations applied.');
} catch {
  // Do not log query parameters or database credentials in deployment logs.
  console.error('Database migration failed. Check migration state and database connectivity.');
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
