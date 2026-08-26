/**
 * Build step for gateway-embedded deployment (MetaMCP).
 *
 * Copies src/ + package.json into a durable, nextjs-writable target
 * (default: $HOME/.config/mcp-assistant — the metamcp/config NFS subpath, which
 * the prewarm's user can write; /opt/metamcp-bin is root-owned so it's not
 * writable by the prewarm). Installs production deps there, so a MetaMCP STDIO
 * server row can point at `<dest>/src/index.js` with MCP_TRANSPORT=stdio.
 * Idempotent; safe to re-run.
 */
import { cpSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dest = process.env.MCP_BIN_DIR || join(process.env.HOME || '/home/nextjs', '.config', 'mcp-assistant');

mkdirSync(dest, { recursive: true });
// Refresh the copy so edits always land.
rmSync(join(dest, 'src'), { recursive: true, force: true });
rmSync(join(dest, 'package.json'), { force: true });
cpSync(join(root, 'src'), join(dest, 'src'), { recursive: true });
cpSync(join(root, 'package.json'), join(dest, 'package.json'));

if (!existsSync(join(dest, 'node_modules'))) {
  execSync('npm install --omit=dev --no-audit --no-fund', { cwd: dest, stdio: 'inherit' });
}
// Drop a launcher at ~/.local/bin/mcp-assistant so the prewarm's `-x` check
// passes and MetaMCP's STDIO row can point at a stable path.
const binDir = process.env.HOME ? join(process.env.HOME, '.local', 'bin') : '/home/nextjs/.local/bin';
mkdirSync(binDir, { recursive: true });
const launcher = join(binDir, 'mcp-assistant');
writeFileSync(
  launcher,
  `#!/bin/sh\nexec node ${join(dest, 'src', 'index.js')} "$@"\n`,
);
execSync(`chmod +x "${launcher}"`);
console.log(`mcp-assistant built at ${dest} (launcher: ${launcher})`);
