import { existsSync } from "node:fs";
/** .env is read from the current directory (Node built-in). Does nothing if it is missing. */
export function loadDotenv(path = ".env") {
  if (existsSync(path)) process.loadEnvFile(path);
}
