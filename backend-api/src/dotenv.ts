import fs from 'node:fs';
import path from 'node:path';
import { baseDir } from './config';

/** Loads baseDir/.env (if any) into process.env without overriding variables already set. */
export function loadDotEnv(file = path.join(baseDir, '.env')): void {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
