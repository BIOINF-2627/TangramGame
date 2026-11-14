const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const roots = ['Code', 'tests', 'scripts'];
const extensions = new Set(['.js', '.cjs', '.mjs']);
const files = [];

function collect(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) collect(filename);
        else if (entry.isFile() && extensions.has(path.extname(entry.name))) files.push(filename);
    }
}

for (const directory of roots) collect(path.join(root, directory));

let failed = false;
for (const filename of files) {
    try {
        execFileSync(process.execPath, ['--check', filename], { stdio: 'inherit' });
    } catch {
        failed = true;
    }
}

if (failed) process.exitCode = 1;
else console.log(`JavaScript syntax OK (${files.length} files)`);
