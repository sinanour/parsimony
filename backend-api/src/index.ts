import { loadConfig } from './config';
import { loadDotEnv } from './dotenv';
import { createApp } from './app';
import { backupDatabase, newestBackupAge, uploadBackup } from './services/backup';

let config: ReturnType<typeof loadConfig>;
try {
  loadDotEnv();
  config = loadConfig();
} catch (e) {
  console.error(`Configuration error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
const app = await createApp(config).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

/** Copies a new backup off this machine when BACKUP_S3_* is configured. Failures are logged, never fatal. */
function offsite(file: string): void {
  if (!config.backupS3) return;
  uploadBackup(config.backupS3, file).then(
    (key) => console.log(`Uploaded backup to ${config.backupS3!.bucket}/${key}`),
    (e) => console.error(`Off-site backup failed: ${e instanceof Error ? e.message : e}`),
  );
}

if (app.backupFile) {
  console.log(`Backed up database to ${app.backupFile}`);
  offsite(app.backupFile);
}

if (config.backupInterval > 0) {
  // Checked at least hourly; a machine that sleeps catches up on its next start (see createApp).
  const timer = setInterval(() => {
    if (newestBackupAge(config.backupDir) < config.backupInterval) return;
    try {
      const file = backupDatabase(app.db, config.backupDir, config.backupKeep);
      console.log(`Backed up database to ${file}`);
      offsite(file);
    } catch (e) {
      console.error(`Scheduled backup failed: ${e instanceof Error ? e.message : e}`);
    }
  }, Math.min(config.backupInterval, 3600) * 1000);
  timer.unref();
}
if (app.migrationsApplied.length) console.log(`Applied migrations: ${app.migrationsApplied.join(', ')}`);

if (app.setupCode) {
  const line = '─'.repeat(64);
  console.log(
    `\n${line}\n  No users exist yet. Open Parsimony in a browser and create the first\n` +
      `  administrator with this one-time setup code:\n\n      ${app.setupCode}\n\n` +
      `  (Or set ADMIN_EMAIL and ADMIN_PASSWORD and restart.)\n${line}\n`,
  );
}

if (!app.auth.passwordResetEnabled && config.smtp && !config.publicUrl) {
  console.warn('SMTP is configured but PUBLIC_URL is not; password reset by email stays disabled.');
}

/** Resolves once the server accepts connections (bin.ts then opens the browser). */
export const listening = new Promise<void>((resolve) =>
  app.server.listen(config.port, config.host, () => {
    console.log(`Parsimony API listening on http://${config.host}:${config.port} (database: ${config.dbPath})`);
    resolve();
  }),
);
export const setupCode = app.setupCode;

/** Stops accepting requests, closes open connections and the database (on the server's 'close'), then exits. */
export function shutdown(): void {
  app.server.close(() => process.exit(0));
  app.server.closeAllConnections();
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, shutdown);
