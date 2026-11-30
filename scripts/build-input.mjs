import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = join(process.env.WINDIR ?? 'C:/Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const output = join(root, 'native', 'bin');
mkdirSync(output, { recursive: true });
const build = spawnSync(compiler, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', '/out:' + join(output, 'InputBridge.exe'), join(root, 'native', 'InputBridge.cs')], { stdio: 'inherit', windowsHide: true });
if (build.error) throw build.error;
process.exitCode = build.status ?? 1;
