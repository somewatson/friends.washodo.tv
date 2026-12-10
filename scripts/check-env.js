#!/usr/bin/env node
/**
 * Check the .env against .env.example.
 *
 * Reads both files, parses KEY=value lines (skipping comments/blank lines),
 * and reports per key declared in the example:
 *   - MISSING:      key absent from .env
 *   - EMPTY:        key present but the value is blank
 *   - PLACEHOLDER:  value still looks like the example default (e.g.
 *                   `your_..._here`, `password`, `your-...` URLs) — i.e.
 *                   "set" but not really configured
 *   - EXTRA:        present in .env but not declared in the example (info only)
 *
 * Only key NAMES (and why they're not set) are ever printed — never values.
 * Exits 1 when anything is missing, empty, or a placeholder. With
 * `--missing-only` (deploy-friendly) it exits 1 only for keys that are
 * ABSENT from the env file — empty/placeholder values still print as info
 * but don't fail, so intentionally-optional keys (SMTP = dev transport,
 * Stripe = Ko-fi fallback, VAPID = push disabled) don't block a deploy.
 *
 * Usage: node scripts/check-env.js [--missing-only] [examplePath] [envPath]
 *        (defaults to .env.example and .env in the repo root)
 */
const fs = require('fs');
const path = require('path');

// Values that mean "the key exists but you haven't filled it in yet".
function isPlaceholder(value) {
    const v = String(value).trim();
    return v === ''
        || /your_[a-z0-9_]+_here|your-[a-z0-9-]+\./i.test(v)
        || /^password$/i.test(v)
        || /umami\.website\.com/i.test(v);
}

/** Parse a dotenv file into a Map of KEY -> raw value (after the first `=`). */
function parse(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        console.error(`✖ Cannot read ${file}: ${e.message}`);
        process.exit(1);
    }
    const vars = new Map();
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        const value = trimmed.slice(eq + 1).trim();
        // Strip surrounding quotes so placeholder detection sees the real value.
        vars.set(key, value.replace(/^["']|["']$/g, ''));
    }
    return vars;
}

const args = process.argv.slice(2);
const missingOnly = args.includes('--missing-only');
const positional = args.filter(a => a !== '--missing-only');

const examplePath = path.resolve(positional[0] || '.env.example');
const envPath = path.resolve(positional[1] || '.env');

const example = parse(examplePath);
const actual = parse(envPath);

const missing = [];
const empty = [];
const placeholders = [];

for (const key of example.keys()) {
    if (!actual.has(key)) missing.push(key);
    else if (!isPlaceholder(actual.get(key))) continue; // genuinely set, skip
    else if (String(actual.get(key)).trim() === '') empty.push(key);
    else placeholders.push(key);
}
missing.sort();
empty.sort();
placeholders.sort();

const extra = [...actual.keys()].filter((k) => !example.has(k)).sort();

// In --missing-only mode, empty/placeholder values are reported but tolerated:
// they represent intentionally-optional features, not deploy blockers.
const bad = missingOnly
    ? missing.length
    : missing.length + empty.length + placeholders.length;

console.log(`Example keys: ${example.size} · ${path.basename(envPath)} keys: ${actual.size} · not set: ${bad}`);

if (missing.length) {
    console.log(`\n✖ MISSING (absent from ${path.basename(envPath)}):`);
    for (const k of missing) console.log(`  - ${k}`);
}
if (empty.length) {
    console.log(`\n• EMPTY (key present but blank):`);
    for (const k of empty) console.log(`  - ${k}`);
}
if (placeholders.length) {
    console.log(`\n⚠ PLACEHOLDER (still the example default — not a real value):`);
    for (const k of placeholders) console.log(`  - ${k}`);
}
if (!bad && !missingOnly) console.log('\n✔ All keys from the example are set with real values.');
if (!bad && missingOnly && !empty.length && !placeholders.length) console.log('\n✔ All keys from the example are present with real values.');
if (!bad && missingOnly && (empty.length || placeholders.length)) console.log(`\n✔ All required keys are present (${empty.length + placeholders.length} optional key(s) left blank/placeholder — tolerated in --missing-only mode).`);

if (extra.length) {
    console.log(`\nℹ EXTRA in ${path.basename(envPath)} (not declared in .env.example, ${extra.length}):`);
    for (const k of extra) console.log(`  + ${k}`);
}

process.exit(bad ? 1 : 0);
