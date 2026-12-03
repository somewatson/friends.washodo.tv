#!/usr/bin/env node
/**
 * Check that the keys in .env cover the keys declared in .env.example.
 *
 * Reads both files, parses KEY=value lines (skipping comments/blank lines),
 * compares the key SETS, and reports:
 *   - MISSING: present in the example but absent from .env (exit code 1)
 *   - EXTRA:   present in .env but not declared in the example (informational)
 *
 * Only key NAMES are ever printed — never values.
 *
 * Usage: node scripts/check-env.js [examplePath] [envPath]
 *        (defaults to .env.example and .env in the repo root)
 */
const fs = require('fs');
const path = require('path');

function parseKeys(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        console.error(`✖ Cannot read ${file}: ${e.message}`);
        process.exit(1);
    }
    const keys = new Set();
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        keys.add(trimmed.slice(0, eq).trim());
    }
    return keys;
}

const examplePath = path.resolve(process.argv[2] || '.env.example');
const envPath = path.resolve(process.argv[3] || '.env');

const example = parseKeys(examplePath);
const actual = parseKeys(envPath);

const missing = [...example].filter((k) => !actual.has(k)).sort();
const extra = [...actual].filter((k) => !example.has(k)).sort();

console.log(`Example keys: ${example.size} · ${path.basename(envPath)} keys: ${actual.size}`);

if (missing.length) {
    console.log(`\n✖ MISSING in ${path.basename(envPath)} (${missing.length}):`);
    for (const k of missing) console.log(`  - ${k}`);
} else {
    console.log('\n✔ No missing keys.');
}

if (extra.length) {
    console.log(`\nℹ EXTRA in ${path.basename(envPath)} (not declared in .env.example, ${extra.length}):`);
    for (const k of extra) console.log(`  + ${k}`);
}

process.exit(missing.length ? 1 : 0);
