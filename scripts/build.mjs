// Builds the release download: dist/FMDX4NVDA-<version>.zip
//
// The program and the libraries it uses are combined into a few files, so
// people who download the release only need Node.js and FFmpeg. They don't
// need to run npm install.
//
// Run with: npm run build

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const distDir = path.join(root, 'dist');
const outDir = path.join(distDir, 'FMDX4NVDA');
const zipPath = path.join(distDir, `FMDX4NVDA-${pkg.version}.zip`);

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const common = {
    bundle: true,
    platform: 'node',
    target: 'node20',
    metafile: true,
    legalComments: 'none',
    logLevel: 'warning',
    // Optional speed-ups that ws loads only if they are installed.
    external: ['bufferutil', 'utf-8-validate'],
};

const results = [];

// The main program. It is an ES module, so bundled libraries that call
// require() for Node's built-in modules need a require function.
results.push(await build({
    ...common,
    entryPoints: [path.join(root, 'src', 'accessible.js')],
    outfile: path.join(outDir, 'fmdx4nvda.mjs'),
    format: 'esm',
    banner: {
        js: "import { createRequire as __fmdxCreateRequire } from 'node:module';\n" +
            'const require = __fmdxCreateRequire(import.meta.url);',
    },
}));

// The two worker threads are loaded by file name, so they stay separate files
// next to the main program.
for (const name of ['audio-worker.cjs', 'rds-worker.cjs']) {
    results.push(await build({
        ...common,
        entryPoints: [path.join(root, name)],
        outfile: path.join(outDir, name),
        format: 'cjs',
    }));
}

// Documents and the start command.
for (const name of ['README.md', 'COMMANDS.txt', 'LICENSE']) {
    fs.copyFileSync(path.join(root, name), path.join(outDir, name));
}
fs.writeFileSync(path.join(outDir, 'fmdx-a.cmd'),
    '@echo off\r\nnode "%~dp0fmdx4nvda.mjs" %*\r\n');

// The bundled libraries' licences require their notices to go with them.
const packages = new Map();
for (const r of results) {
    for (const input of Object.keys(r.metafile.inputs)) {
        const m = input.replace(/\\/g, '/').match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g);
        if (!m) continue;
        const dir = path.join(root, m.at(-1).replace(/\/$/, ''));
        if (!packages.has(dir)) packages.set(dir, null);
    }
}
const sections = [];
for (const dir of [...packages.keys()].sort()) {
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const licenceFile = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    const text = licenceFile
        ? fs.readFileSync(path.join(dir, licenceFile), 'utf8').trim()
        : licenceFromReadme(dir) || standardLicence(info);
    sections.push(`${info.name} ${info.version}\n${'-'.repeat(60)}\n${text}`);
}
fs.writeFileSync(path.join(outDir, 'THIRD-PARTY-LICENSES.txt'),
    'FMDX4NVDA includes the following libraries. Their licences are below.\r\n\r\n' +
    sections.join('\n\n\n').replace(/\r?\n/g, '\r\n') + '\r\n');

// Some packages put their licence at the end of the README instead of in a file.
function licenceFromReadme(dir) {
    const readme = fs.readdirSync(dir).find((f) => /^readme(\.|$)/i.test(f));
    if (!readme) return null;
    const lines = fs.readFileSync(path.join(dir, readme), 'utf8').split(/\r?\n/);
    const start = lines.findIndex((l, i) =>
        /^#+\s*licen[cs]e\s*$/i.test(l) ||
        (/^licen[cs]e\s*$/i.test(l) && /^[-=]{3,}\s*$/.test(lines[i + 1] || '')));
    if (start < 0) return null;
    const body = [];
    for (const l of lines.slice(start + 1)) {
        if (/^#/.test(l) || /^\[[^\]]+\]:\s/.test(l)) break; // next heading or link list
        body.push(l);
    }
    const text = body.join('\n').replace(/^[-=]{3,}\s*\n/, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    return /permission|licen[cs]e/i.test(text) ? text : null;
}

// Last resort: the standard text of the licence named in package.json.
function standardLicence(info) {
    const author = typeof info.author === 'string' ? info.author : info.author?.name;
    const holder = (author || 'the authors').replace(/\s*<[^>]*>/, '').trim();
    if (info.license === 'ISC') {
        return `ISC License\n\nCopyright (c) ${holder}\n\n` +
            'Permission to use, copy, modify, and/or distribute this software for any\n' +
            'purpose with or without fee is hereby granted, provided that the above\n' +
            'copyright notice and this permission notice appear in all copies.\n\n' +
            'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES\n' +
            'WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF\n' +
            'MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR\n' +
            'ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES\n' +
            'WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN\n' +
            'ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF\n' +
            'OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.';
    }
    console.warn(`Warning: no licence text found for ${info.name}.`);
    return `Licence: ${info.license || 'not stated'}. Copyright ${holder}.`;
}

// Zip it. Compress-Archive comes with Windows.
const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${outDir}' -DestinationPath '${zipPath}' -Force`], { stdio: 'inherit' });
if (ps.status !== 0) {
    console.error('Could not create the zip file.');
    process.exit(1);
}

console.log(`Built ${path.relative(root, zipPath)} with ${packages.size} bundled libraries.`);
