'use strict';

/**
 * Startup guard without a window.
 *
 * Catches the class of crash where main/index.js calls a function that a
 * required module never exported. The 1.5.0 build shipped with
 * tools13.registerIpc missing from module.exports, so the app stopped on
 * startup and no test noticed.
 *
 *   node scripts/startup-check.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const INDEX = path.join(ROOT, 'src/main/index.js');
const PRELOAD = path.join(ROOT, 'src/main/preload.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const src = fs.readFileSync(INDEX, 'utf8');

// Every local module index.js requires, plus every property it reads from it.
{
  const missing = [];
  const checked = [];
  const plain = /const\s+(\w+)\s*=\s*require\(['"](\.[^'"]+)['"]\)/g;
  let m;
  while ((m = plain.exec(src))) {
    const [, name, spec] = m;
    let file = path.join(ROOT, 'src/main', spec);
    if (!fs.existsSync(file)) file += '.js';
    if (!fs.existsSync(file)) {
      missing.push(`${name}: module file not found`);
      continue;
    }
    const mod = require(file);
    const refs = new Set([...src.matchAll(new RegExp(`\\b${name}\\.(\\w+)`, 'g'))].map((x) => x[1]));
    for (const ref of refs) {
      if (!(ref in mod) || mod[ref] === undefined) missing.push(`${name}.${ref}`);
    }
    checked.push(name);
  }
  const destructured = /const\s*\{([^}]+)\}\s*=\s*require\(['"](\.[^'"]+)['"]\)/g;
  while ((m = destructured.exec(src))) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().split(':')[0].trim())
      .filter(Boolean);
    let file = path.join(ROOT, 'src/main', m[2]);
    if (!fs.existsSync(file)) file += '.js';
    if (!fs.existsSync(file)) continue;
    const mod = require(file);
    for (const name of names) {
      if (!(name in mod) || mod[name] === undefined) missing.push(`${name} from ${m[2]}`);
    }
  }
  check(
    'every function main/index.js reads from a local module exists at require time',
    missing.length === 0,
    missing.length ? missing.join(', ') : `${checked.length} modules checked`
  );
}

// The 1.5.0 startup crash: tools13.registerIpc must be a function.
{
  const tools13 = require(path.join(ROOT, 'src/main/tools13.js'));
  check('tools13.registerIpc is exported as a function', typeof tools13.registerIpc === 'function');
  const refs = [...new Set([...src.matchAll(/\btools13\.(\w+)/g)].map((x) => x[1]))];
  const absent = refs.filter((r) => typeof tools13[r] !== 'function');
  check(
    'every tools13 function called by main/index.js is exported',
    absent.length === 0,
    absent.length ? absent.join(', ') : refs.join(', ')
  );

  // Run registerIpc with stand-in helpers and compare the channels with preload.
  const registered = new Set();
  const handle = (channel) => registered.add(channel);
  tools13.registerIpc({
    handle,
    long: (fn) => fn,
    quick: (fn) => fn,
    host: {},
    getSettings: () => ({}),
  });
  // main/index.js registers a few tool channels itself, before calling tools13.
  for (const x of src.matchAll(/handle\('(t13:[\w-]+)'/g)) registered.add(x[1]);
  const preload = fs.readFileSync(PRELOAD, 'utf8');
  const wanted = [...new Set([...preload.matchAll(/ipcRenderer\.invoke\('(t13:[\w-]+)'/g)].map((x) => x[1]))];
  const notHandled = wanted.filter((c) => !registered.has(c));
  check(
    'registerIpc registers every tool channel preload calls',
    wanted.length > 0 && notHandled.length === 0,
    notHandled.length ? notHandled.join(', ') : `${wanted.length} channels`
  );
}

// The same guard for the 1.5.2 tools: tools15.registerIpc and every t15 channel.
{
  const tools15 = require(path.join(ROOT, 'src/main/tools15.js'));
  check('tools15.registerIpc is exported as a function', typeof tools15.registerIpc === 'function');
  const refs = [...new Set([...src.matchAll(/\btools15\.(\w+)/g)].map((x) => x[1]))];
  const absent = refs.filter((r) => typeof tools15[r] !== 'function');
  check(
    'every tools15 function called by main/index.js is exported',
    absent.length === 0,
    absent.length ? absent.join(', ') : refs.join(', ')
  );

  const registered15 = new Set();
  tools15.registerIpc({
    handle: (channel) => registered15.add(channel),
    long: (fn) => fn,
    quick: (fn) => fn,
    host: {},
    getSettings: () => ({}),
    setSettings: async () => ({}),
  });
  const preload = fs.readFileSync(PRELOAD, 'utf8');
  const wanted15 = [...new Set([...preload.matchAll(/ipcRenderer\.invoke\('(t15:[\w-]+)'/g)].map((x) => x[1]))];
  const notHandled15 = wanted15.filter((c) => !registered15.has(c));
  check(
    'tools15.registerIpc registers every new tool channel preload calls',
    wanted15.length >= 10 && notHandled15.length === 0,
    notHandled15.length ? notHandled15.join(', ') : `${wanted15.length} channels`
  );
  tools15.shutdownWatch();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} startup checks passed.`);
process.exit(failed.length ? 1 : 0);
