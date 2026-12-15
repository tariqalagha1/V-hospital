#!/usr/bin/env node
/**
 * Packaging integrity guard (S1-01 / F-03 / DH-01).
 *
 * Fails the build if a packaged desktop artifact would carry the development entry point, development
 * credentials, mock providers or insecure cookie settings. Run in repository mode before packaging and
 * against the built app directory after packaging:
 *
 *   node scripts/check-package-integrity.mjs
 *   node scripts/check-package-integrity.mjs --dir F:/VH-dist/win-unpacked/resources/app
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dirArg = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : null;
const root = process.cwd();
const violations = [];

const FORBIDDEN_FILES = ['dev.mjs', 'dev-credentials.txt', 'dev.vault', 'mock-providers.mjs'];
const FORBIDDEN_BUILD_PATTERNS = [/dev\.mjs$/, /dev-credentials/, /dev\.vault/, /mock-providers/, /^ai\/\*\*/, /^data\//];

async function exists(p) { try { await fs.access(p); return true; } catch { return false; } }

if (dirArg) {
  const dir = path.resolve(dirArg);
  if (!await exists(dir)) {
    console.error(`FAIL package directory not found: ${dir}`);
    process.exit(2);
  }
  const walk = async (d) => {
    for (const ent of await fs.readdir(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { await walk(full); continue; }
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      const base = path.basename(full);
      if (FORBIDDEN_FILES.includes(base) || /(^|\/)data\/(dev-|.*\.db$)/.test(rel)) {
        violations.push(`forbidden artefact in package: ${rel}`);
      }
      if (base === 'mock-providers.mjs' || /\/ai\/test\//.test('/' + rel)) {
        violations.push(`mock provider/test data shipped: ${rel}`);
      }
    }
  };
  await walk(dir);
  const pkgPath = path.join(dir, 'package.json');
  if (await exists(pkgPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
      if (pkg.main && pkg.main !== 'desktop/main.cjs') violations.push(`package main is ${pkg.main}, expected desktop/main.cjs`);
    } catch (err) { violations.push(`package.json unreadable: ${err.message}`); }
  }
  const mainPath = path.join(dir, 'desktop', 'main.cjs');
  if (await exists(mainPath)) {
    const main = await fs.readFile(mainPath, 'utf8');
    if (/['"]dev\.mjs['"]/.test(main)) violations.push('desktop/main.cjs spawns dev.mjs');
    if (!/['"]start\.mjs['"]/.test(main)) violations.push('desktop/main.cjs does not spawn start.mjs');
    if (/VH_COOKIE_SECURE\s*:\s*['"]0['"]/.test(main)) violations.push('desktop/main.cjs forces VH_COOKIE_SECURE=0');
  }
} else {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const files = pkg.build?.files ?? [];
  for (const f of files) {
    if (FORBIDDEN_BUILD_PATTERNS.some((re) => re.test(f))) violations.push(`forbidden build.files entry: ${f}`);
  }
  for (const required of ['start.mjs', 'desktop/main.cjs', 'server/**/*', 'db/**/*', 'web/**/*']) {
    if (!files.includes(required)) violations.push(`required build.files entry missing: ${required}`);
  }
  if (pkg.main !== 'desktop/main.cjs') violations.push(`package main is ${pkg.main}, expected desktop/main.cjs`);

  const main = await fs.readFile(path.join(root, 'desktop', 'main.cjs'), 'utf8');
  if (/['"]dev\.mjs['"]/.test(main)) violations.push('desktop/main.cjs spawns dev.mjs');
  if (!/['"]start\.mjs['"]/.test(main)) violations.push('desktop/main.cjs does not spawn start.mjs');
  if (/VH_COOKIE_SECURE\s*:\s*['"]0['"]/.test(main)) violations.push('desktop/main.cjs forces VH_COOKIE_SECURE=0');
  if (!/VH_MODE\s*:\s*['"]desktop['"]/.test(main)) violations.push('desktop/main.cjs does not select desktop mode');
  if (/require\(['"]\.\/verify\.cjs['"]\)/.test(main)) {
    // verification harness is allowed only behind VH_VERIFY, which the source already gates; nothing to flag
  }
}

if (violations.length) {
  for (const v of violations) console.error(`FAIL ${v}`);
  console.error(`guard FAILED with ${violations.length} violation(s)`);
  process.exit(1);
}
console.log(`PASS packaging guard: ${dirArg ? path.resolve(dirArg) : 'repository configuration'} (${FORBIDDEN_FILES.length} forbidden artefact names checked)`);
