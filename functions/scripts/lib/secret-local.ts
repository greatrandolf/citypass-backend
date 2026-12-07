/** Reads/writes `functions/.secret.local` (dotenv format, git-ignored) used by the emulators for secrets. */
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";

export const SECRET_LOCAL = resolve(__dirname, "../../.secret.local");
export const DEV_PUBLIC_KEY = resolve(__dirname, "../../qr-public-key.dev.pem");
export const SIGNING_SECRET = "QR_SIGNING_PRIVATE_KEY";

function unquote(value: string): string {
  const v = value.trim();
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\n/g, "\n");
  return v;
}

export function readSecretLocal(): Map<string, string> {
  const entries = new Map<string, string>();
  if (!existsSync(SECRET_LOCAL)) return entries;
  for (const line of readFileSync(SECRET_LOCAL, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
    if (match) entries.set(match[1], unquote(match[2]));
  }
  return entries;
}

export function writeSecretLocal(entries: Map<string, string>): void {
  const body = [...entries]
    .map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"')}"`)
    .join("\n");
  writeFileSync(SECRET_LOCAL, `${body}\n`, { mode: 0o600 });
  chmodSync(SECRET_LOCAL, 0o600);
}
