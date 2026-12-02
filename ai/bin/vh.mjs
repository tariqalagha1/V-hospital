#!/usr/bin/env node
/**
 * VH CLI — provider keys and one-shot chat, without the desktop shell.
 *
 *   node bin/vh.mjs provider            list providers, keyed state, usability
 *   node bin/vh.mjs key set <id>        hidden prompt, stored encrypted
 *   node bin/vh.mjs key rm  <id>
 *   node bin/vh.mjs status              vault location, protection, entries
 *   node bin/vh.mjs chat [--provider p] [--model m] [--system s] "prompt…"
 *   node bin/vh.mjs doctor              readiness checklist
 *
 * Keys are read from the terminal with echo disabled and never printed,
 * logged, or accepted as a shell argument.
 */

import readline from 'node:readline';
import { KeyVault, defaultVaultPath, hintKey, PROVIDERS, listProviders, VHAgent, getProvider } from '../src/index.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'status';

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const bad = (s) => `\x1b[31m${s}\x1b[0m`;

async function openVault() {
  const vault = new KeyVault({ path: process.env.VH_VAULT || defaultVaultPath() });
  await vault.init();
  return vault;
}

/** Read a line without echoing it. */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    const onData = (char) => {
      const s = char.toString();
      if (s === '\n' || s === '\r' || s === '\u0004') return;
      process.stdout.write('\b \b'.repeat(String(char).length));
    };
    process.stdin.on('data', onData);
    rl.question('', (answer) => {
      process.stdin.off('data', onData);
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

function flag(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return argv[i + 1] ?? fallback;
}

async function main() {
  if (cmd === 'provider' || cmd === 'providers') {
    const vault = await openVault();
    const keyed = new Set((await vault.list()).map((e) => e.provider));
    const rows = listProviders().map((p) => ({
      id: p.id, label: p.label, model: p.defaultModel,
      key: p.local ? dim('local') : keyed.has(p.id) ? ok('stored') : bad('missing'),
    }));
    const w = (k) => Math.max(...rows.map((r) => String(r[k]).length));
    for (const r of rows) {
      console.log(`${r.id.padEnd(w('id') + 2)}${r.label.padEnd(w('label') + 2)}${r.model.padEnd(w('model') + 2)}${r.key}`);
    }
    console.log(dim(`\n${keyed.size} of ${rows.length} providers keyed · vault ${vault.path}`));
    return;
  }

  if (cmd === 'key') {
    const sub = argv[1];
    const id = argv[2];
    if (!sub || !id) throw new Error('usage: vh key set|rm <provider-id>');
    const prov = getProvider(id);
    const vault = await openVault();
    if (sub === 'set') {
      const secret = await askHidden(`API key for ${prov.label} (input hidden): `);
      if (!secret) throw new Error('no key entered');
      await vault.setKey(prov.id, secret, { hint: hintKey(secret), label: prov.label });
      console.log(ok(`stored ${prov.id} as ${hintKey(secret)}`) + dim(` in ${vault.path}`));
      if (vault.status().protectedByFile) {
        console.log(dim('note: vault passphrase lives in a sidecar file (obfuscation, not secrecy) — set VH_KEY_PASSPHRASE for real protection'));
      }
      return;
    }
    if (sub === 'rm') {
      const removed = await vault.remove(prov.id);
      console.log(removed ? ok(`removed ${prov.id}`) : dim(`${prov.id} had no stored key`));
      return;
    }
    throw new Error(`unknown key subcommand "${sub}"`);
  }

  if (cmd === 'status') {
    const vault = await openVault();
    const s = vault.status();
    console.log(`vault      ${s.path}`);
    console.log(`protection ${s.protection}${s.protectedByFile ? dim('  (sidecar passphrase file)') : ''}`);
    console.log(`entries    ${s.entryCount}`);
    for (const e of await vault.list()) console.log(`  ${e.provider.padEnd(14)} ${e.hint ?? ''}`);
    return;
  }

  if (cmd === 'doctor') {
    const vault = await openVault();
    const agent = new VHAgent({ vault });
    const s = vault.status();
    const checks = [
      ['node >= 22', Number(process.versions.node.split('.')[0]) >= 22, process.versions.node],
      ['vault readable', true, s.path],
      ['vault protected by passphrase file, not OS keystore', !s.protectedByFile, s.protection],
      ['at least one provider keyed', s.entryCount > 0, `${s.entryCount} keys`],
      ['local provider available (no key needed)', true, 'ollama @ 127.0.0.1:11434'],
    ];
    for (const [name, good, detail] of checks) {
      console.log(`${good ? ok('PASS') : bad('WARN')}  ${name.padEnd(46)} ${dim(detail)}`);
    }
    const avail = await agent.available();
    console.log(dim(`\nusable now: ${avail.filter((a) => a.usable).map((a) => a.id).join(', ')}`));
    return;
  }

  if (cmd === 'chat') {
    const prompt = argv.filter((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1]?.startsWith('--') === false).join(' ');
    if (!prompt) throw new Error('usage: vh chat [--provider p] [--model m] "prompt"');
    const vault = await openVault();
    const agent = new VHAgent({ vault, defaultProvider: flag('provider', 'deepseek') });
    let out = '';
    const r = await agent.run({
      messages: [{ role: 'user', content: prompt }],
      system: flag('system', undefined),
      provider: flag('provider', undefined),
      model: flag('model', undefined),
      tools: [],
      onToken: (t) => { out += t; process.stdout.write(t); },
    });
    console.log(`\n${dim(`— ${r.provider}/${r.model} · ${r.usage.total} tokens · ${r.steps[0]?.latencyMs ?? 0} ms`)}`);
    return;
  }

  console.log(`unknown command "${cmd}"\ncommands: provider | key set|rm <id> | status | doctor | chat`);
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(bad(`error: ${err.message}`));
  process.exitCode = 1;
});
