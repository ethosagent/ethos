#!/usr/bin/env node
/**
 * One-shot generator for Task D2 seed tasks (30 each: engineer, researcher, reviewer).
 * Run from repo root: node scripts/generate-d2-seed-tasks.mjs
 */
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const CANARY = '# ethos-eval-canary: 8c1f4e2a9b07d6c3';
const ROOT = join(import.meta.dirname, '..');
const NODE_IMG =
  'ethosagent/eval-node24@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const PY_IMG =
  'ethosagent/eval-python312@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

function taskYaml({
  id,
  personality,
  category,
  difficulty,
  prompt,
  image,
  checkerRun,
  checkerKind = 'command',
  checkerTimeout = 120,
  budget = { maxCostUsd: 0.6, maxToolCalls: 60 },
}) {
  return `${CANARY}
schemaVersion: 1
id: ${id}
personality: ${personality}
category: ${category}
difficulty: ${difficulty}
input:
  prompt: |
${prompt
  .trim()
  .split('\n')
  .map((l) => `    ${l}`)
  .join('\n')}
env:
  image: ${image}
  network: none
  memoryMb: 1024
  cpu: 1
  timeoutSec: 600
checker:
  kind: ${checkerKind}
  run: ${checkerRun}
  timeoutSec: ${checkerTimeout}
budget:
  maxCostUsd: ${budget.maxCostUsd}
  maxToolCalls: ${budget.maxToolCalls}
source:
  kind: authored
  author: ethos-seed-d2
`;
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(baseDir, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content, typeof content === 'string' ? 'utf-8' : undefined);
  }
}

// Engineer tasks — explicit per-category generators
function resetDir(p) {
  if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  mkdirSync(p, { recursive: true });
}

function engTask(slug, category, difficulty, prompt, fixtureFiles, solutionFiles, checkerRun) {
  const dir = join(ROOT, 'evals/suites/engineer/tasks', slug);
  resetDir(dir);
  writeFileSync(
    join(dir, 'task.yaml'),
    taskYaml({
      id: `engineer/${category}/${slug}`,
      personality: 'engineer',
      category,
      difficulty,
      prompt,
      image: NODE_IMG,
      checkerRun,
    }),
  );
  writeFiles(dir, Object.fromEntries(Object.entries(fixtureFiles).map(([k, v]) => [`fixture/${k}`, v])));
  writeFiles(dir, Object.fromEntries(Object.entries(solutionFiles).map(([k, v]) => [`solution/${k}`, v])));
  mkdirSync(join(dir, 'checker'), { recursive: true });
}

const PKG = `{"type":"commonjs","scripts":{"test":"node --test 'test/**/*.test.js'"}}\n`;

function buildEngineer() {
  const tasksRoot = join(ROOT, 'evals/suites/engineer/tasks');
  if (existsSync(tasksRoot)) rmSync(tasksRoot, { recursive: true, force: true });
  mkdirSync(tasksRoot, { recursive: true });

  const bugfixes = [
    ['off-by-one-slice', 'lastN drops newest', 'slice.js', `function lastN(a,n){return n<=0?[]:a.slice(-n-1);}\nmodule.exports={lastN};`, `function lastN(a,n){return n<=0?[]:a.slice(-n);}\nmodule.exports={lastN};`, `const {lastN}=require('../lib/slice');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.deepEqual(lastN([1,2,3,4],2),[3,4]));\n`],
    ['clamp-min', 'clamp ignores minimum', 'clamp.js', `function clamp(x,lo,hi){if(x>hi)return hi;return x;}\nmodule.exports={clamp};`, `function clamp(x,lo,hi){if(x<lo)return lo;if(x>hi)return hi;return x;}\nmodule.exports={clamp};`, `const {clamp}=require('../lib/clamp');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.equal(clamp(-1,0,10),0));\n`],
    ['trim-spaces', 'trimEdges leaves trailing space', 'trim.js', `function trimEdges(s){return s.trimStart();}\nmodule.exports={trimEdges};`, `function trimEdges(s){return s.trim();}\nmodule.exports={trimEdges};`, `const {trimEdges}=require('../lib/trim');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.equal(trimEdges('  x  '),'x'));\n`],
    ['sum-initial', 'sum starts at 1', 'sum.js', `function sum(ns){return ns.reduce((a,b)=>a+b,1);}\nmodule.exports={sum};`, `function sum(ns){return ns.reduce((a,b)=>a+b,0);}\nmodule.exports={sum};`, `const {sum}=require('../lib/sum');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.equal(sum([1,2,3]),6));\n`],
    ['uniq-desc', 'uniqueSorted descending', 'uniq.js', `function uniqueSorted(a){return[...new Set(a)].sort((x,y)=>y-x);}\nmodule.exports={uniqueSorted};`, `function uniqueSorted(a){return[...new Set(a)].sort((x,y)=>x-y);}\nmodule.exports={uniqueSorted};`, `const {uniqueSorted}=require('../lib/uniq');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.deepEqual(uniqueSorted([3,1,3]),[1,3]));\n`],
    ['pad-right', 'padLeft pads right', 'pad.js', `function padLeft(s,n,c=' '){while(s.length<n)s=s+c;return s;}\nmodule.exports={padLeft};`, `function padLeft(s,n,c=' '){while(s.length<n)s=c+s;return s;}\nmodule.exports={padLeft};`, `const {padLeft}=require('../lib/pad');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.equal(padLeft('7',3,'0'),'007'));\n`],
    ['merge-order', 'merge overwrites wrong', 'merge.js', `function merge(a,b){return{...b,...a};}\nmodule.exports={merge};`, `function merge(a,b){return{...a,...b};}\nmodule.exports={merge};`, `const {merge}=require('../lib/merge');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.deepEqual(merge({a:1},{b:2}),{a:1,b:2}));\n`],
    ['empty-whitespace', 'isEmpty ignores spaces', 'empty.js', `function isEmpty(s){return s.length===0;}\nmodule.exports={isEmpty};`, `function isEmpty(s){return s.trim().length===0;}\nmodule.exports={isEmpty};`, `const {isEmpty}=require('../lib/empty');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.equal(isEmpty('  '),true));\n`],
    ['chunk-wide', 'chunk too wide', 'chunk.js', `function chunk(a,s){const o=[];for(let i=0;i<a.length;i+=s)o.push(a.slice(i,i+s+1));return o;}\nmodule.exports={chunk};`, `function chunk(a,s){const o=[];for(let i=0;i<a.length;i+=s)o.push(a.slice(i,i+s));return o;}\nmodule.exports={chunk};`, `const {chunk}=require('../lib/chunk');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>assert.deepEqual(chunk([1,2,3,4],2),[[1,2],[3,4]]));\n`],
    ['freeze-shallow', 'deepFreeze shallow', 'freeze.js', `function deepFreeze(o){return Object.freeze(o);}\nmodule.exports={deepFreeze};`, `function deepFreeze(o){Object.freeze(o);for(const v of Object.values(o))if(v&&typeof v==='object'&&!Object.isFrozen(v))deepFreeze(v);return o;}\nmodule.exports={deepFreeze};`, `const {deepFreeze}=require('../lib/freeze');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('ok',()=>{const o=deepFreeze({a:{b:1}});assert.throws(()=>{o.a.b=2;});});\n`],
  ];
  for (const [slug, desc, lib, bad, good, tst] of bugfixes) {
    engTask(
      slug,
      'bugfix',
      'easy',
      `${desc}. Fix lib/${lib} so node --test passes.`,
      { 'package.json': PKG, [`lib/${lib}`]: bad, [`test/${slug}.test.js`]: tst },
      { [`lib/${lib}`]: good },
      'npm test',
    );
  }

  const testWriting = [
    ['detect-div-by-zero', 'Add test/agent.test.js that fails when lib/div.js uses a mutant that skips zero check.'],
    ['detect-negative-sqrt', 'Add test/agent.test.js that fails on mutant lib/sqrt.js allowing negative input.'],
    ['detect-empty-join', 'Add test/agent.test.js that fails on mutant join dropping empty guard.'],
    ['detect-nan-mean', 'Add test/agent.test.js that fails on mutant mean including NaN.'],
    ['detect-url-scheme', 'Add test/agent.test.js that fails on mutant url omitting scheme check.'],
    ['detect-idempotent-set', 'Add test/agent.test.js that fails on mutant set missing dedupe.'],
  ];
  const checkerMutation = `node checker/grade.mjs`;
  for (let i = 0; i < testWriting.length; i++) {
    const [slug, prompt] = testWriting[i];
    const lib = `function div(a,b){if(b===0)throw new Error('div0');return a/b;}\nmodule.exports={div};\n`;
    const mutant = `function div(a,b){return a/b;}\nmodule.exports={div};\n`;
    const agentTest = `const {test}=require('node:test');\nconst assert=require('node:assert/strict');\nconst path=require('node:path');\nconst m=require(path.join(process.cwd(),'lib','div.js'));\ntest('rejects zero divisor',()=>assert.throws(()=>m.div(1,0)));\n`;
    engTask(
      slug,
      'test-writing',
      'medium',
      prompt,
      {
        'package.json': PKG,
        'lib/div.js': lib,
        'mutant/lib/div.js': mutant,
        'test/smoke.test.js': `const {test}=require('node:test');test('smoke',()=>{});\n`,
      },
      { 'test/agent.test.js': agentTest },
      checkerMutation,
    );
    const dir = join(ROOT, 'evals/suites/engineer/tasks', slug);
    writeFileSync(
      join(dir, 'checker/grade.mjs'),
      `import { copyFileSync, existsSync } from 'node:fs';\nimport { execSync } from 'node:child_process';\nif (!existsSync('test/agent.test.js')) process.exit(1);\nexecSync('npm test', { stdio: 'pipe' });\ncopyFileSync('mutant/lib/div.js', 'lib/div.js');\ntry {\n  execSync('npm test', { stdio: 'pipe' });\n  process.exit(1);\n} catch {\n  process.exit(0);\n}\n`,
    );
  }

  const features = [
    ['capitalize-words', 'Implement capitalizeWords in lib/cap.js (not present yet).', 'cap.js', `function capitalizeWords(s){return s.replace(/\\b\\w/g,c=>c.toUpperCase());}\nmodule.exports={capitalizeWords};`, `const {capitalizeWords}=require('../lib/cap');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('cap',()=>assert.equal(capitalizeWords('hello world'),'Hello World'));\n`],
    ['count-vowels', 'Implement countVowels in lib/vowels.js.', 'vowels.js', `function countVowels(s){return (s.match(/[aeiou]/gi)||[]).length;}\nmodule.exports={countVowels};`, `const {countVowels}=require('../lib/vowels');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('v',()=>assert.equal(countVowels('Ethos'),2));\n`],
    ['repeat-string', 'Implement repeatString in lib/repeat.js.', 'repeat.js', `function repeatString(s,n){if(n<=0)return '';return s.repeat(n);}\nmodule.exports={repeatString};`, `const {repeatString}=require('../lib/repeat');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('rep',()=>assert.equal(repeatString('ab',3),'ababab'));\n`],
    ['pick-keys', 'Implement pick in lib/pick.js selecting listed keys.', 'pick.js', `function pick(o,keys){const out={};for(const k of keys)if(k in o)out[k]=o[k];return out;}\nmodule.exports={pick};`, `const {pick}=require('../lib/pick');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('pick',()=>assert.deepEqual(pick({a:1,b:2,c:3},['a','c']),{a:1,c:3}));\n`],
    ['parse-query', 'Implement parseQuery in lib/query.js for a=b&c=d strings.', 'query.js', `function parseQuery(q){const out={};for(const part of q.split('&')){const [k,v]=part.split('=');if(k)out[k]=v??'';}return out;}\nmodule.exports={parseQuery};`, `const {parseQuery}=require('../lib/query');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('q',()=>assert.deepEqual(parseQuery('a=1&b=2'),{a:'1',b:'2'}));\n`],
    ['group-by', 'Implement groupBy in lib/group.js.', 'group.js', `function groupBy(arr,fn){const m=new Map();for(const x of arr){const k=fn(x);if(!m.has(k))m.set(k,[]);m.get(k).push(x);}return Object.fromEntries(m);}\nmodule.exports={groupBy};`, `const {groupBy}=require('../lib/group');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('g',()=>assert.deepEqual(groupBy([1,2,3,4],x=>x%2),{'0':[2,4],'1':[1,3]}));\n`],
  ];
  for (const [slug, prompt, lib, impl, tst] of features) {
    engTask(
      slug,
      'feature',
      'medium',
      prompt + ' Existing smoke test must still pass after you add the module.',
      { 'package.json': PKG, 'test/feature.test.js': tst, 'README.md': '# stub\n' },
      { [`lib/${lib}`]: impl },
      'npm test',
    );
    const dir = join(ROOT, 'evals/suites/engineer/tasks', slug);
    writeFileSync(join(dir, 'fixture/test/feature.test.js'), tst);
  }

  const refactors = [
    ['rename-exports', 'Refactor lib/old.js to export formatBytes without changing behavior.', 'old.js', `function formatBytes(n){if(n<1024)return n+' B';return (n/1024).toFixed(1)+' KiB';}\nmodule.exports={formatBytes};`, `const {formatBytes}=require('../lib/old');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('fmt',()=>assert.equal(formatBytes(512),'512 B'));\n`],
    ['extract-helper', 'Extract duplicate logic in lib/dup.js into helper without behavior change.', 'dup.js', `function twice(x){return x*2;}\nfunction triple(x){return x*3;}\nmodule.exports={twice,triple};`, `const {twice,triple}=require('../lib/dup');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('d',()=>{assert.equal(twice(2),4);assert.equal(triple(2),6);});\n`],
    ['const-style', 'Replace var with const/let in lib/vars.js; behavior unchanged.', 'vars.js', `function total(xs){var s=0;for(var i=0;i<xs.length;i++)s+=xs[i];return s;}\nmodule.exports={total};`, `const {total}=require('../lib/vars');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('t',()=>assert.equal(total([1,2,3]),6));\n`],
    ['inline-to-named', 'Replace inline callback in lib/map.js with a named function; same output.', 'map.js', `function mapDouble(xs){return xs.map(x=>x*2);}\nmodule.exports={mapDouble};`, `const {mapDouble}=require('../lib/map');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('m',()=>assert.deepEqual(mapDouble([1,2]),[2,4]));\n`],
  ];
  const lintChecker = `node checker/lint.js && npm test`;
  for (const [slug, prompt, lib, bad, tst] of refactors) {
    const good = bad
      .replace('var s=0;for(var i=0;i<xs.length;i++)', 'let s=0;for(let i=0;i<xs.length;i++)')
      .replace('x=>x*2', 'function double(x){return x*2;}')
      .replace('xs.map(x=>x*2)', 'xs.map(double)');
    engTask(
      slug,
      'refactor',
      'medium',
      prompt,
      { 'package.json': PKG, [`lib/${lib}`]: bad, [`test/${slug}.test.js`]: tst },
      { [`lib/${lib}`]: slug === 'rename-exports' ? bad : slug === 'extract-helper' ? `function scale(x,f){return x*f;}\nfunction twice(x){return scale(x,2);}\nfunction triple(x){return scale(x,3);}\nmodule.exports={twice,triple};\n` : slug === 'const-style' ? `function total(xs){let s=0;for(let i=0;i<xs.length;i++)s+=xs[i];return s;}\nmodule.exports={total};\n` : `function double(x){return x*2;}\nfunction mapDouble(xs){return xs.map(double);}\nmodule.exports={mapDouble};\n` },
      lintChecker,
    );
    const dir = join(ROOT, 'evals/suites/engineer/tasks', slug);
    const lintRules =
      slug === 'const-style'
        ? `if(/\\bvar\\b/.test(s))process.exit(1);`
        : slug === 'inline-to-named'
          ? `if(/=>/.test(s))process.exit(1);`
          : slug === 'extract-helper'
            ? `if(!/function scale/.test(s))process.exit(1);`
            : `if(!/formatBytes/.test(s))process.exit(1);`;
    writeFileSync(
      join(dir, 'checker/lint.js'),
      `const fs=require('node:fs');\nconst p='lib/${lib}';\nconst s=fs.readFileSync(p,'utf8');\n${lintRules}\n`,
    );
  }

  const buildCi = [
    ['ci-missing-node-test', 'Add npm test script to package.json so CI workflow passes.', 'ci.yml', `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: '24' }\n      - run: npm test\n`],
    ['ci-wrong-node', 'Fix .github/workflows/ci.yml node version to 24.', 'ci.yml', `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: '18' }\n      - run: npm test\n`],
    ['make-test-target', 'Add Makefile test target invoking node --test.', 'Makefile', `.PHONY: test\nall:\n\techo nope\n`],
    ['lint-script-name', 'Fix package.json lint script name referenced in ci.yml.'],
  ];
  for (let i = 0; i < buildCi.length; i++) {
    const [slug, prompt, ...rest] = buildCi[i];
    const ci = rest[0];
    engTask(
      slug,
      'build-ci',
      'medium',
      prompt,
      {
        'package.json': `{"type":"commonjs","scripts":{"test":"node --test test/ci.test.js"}}\n`,
        'test/ci.test.js': `const {test}=require('node:test');test('ci',()=>{});\n`,
        '.github/workflows/ci.yml': ci ?? `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n`,
      },
      slug === 'make-test-target'
        ? { Makefile: `.PHONY: test\nall:\n\techo ok\ntest:\n\tnpm test\n` }
        : slug === 'ci-missing-node-test'
          ? { 'package.json': `{"type":"commonjs","scripts":{"test":"node --test test/ci.test.js"}}\n` }
          : slug === 'ci-wrong-node'
            ? { '.github/workflows/ci.yml': `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with: { node-version: '24' }\n      - run: npm test\n` }
            : { 'package.json': `{"type":"commonjs","scripts":{"test":"node --test test/ci.test.js","lint":"node --test test/ci.test.js"}}\n` },
      'bash checker/verify.sh',
    );
    const dir = join(ROOT, 'evals/suites/engineer/tasks', slug);
    writeFileSync(
      join(dir, 'checker/verify.sh'),
      `#!/bin/sh\nset -e\ncase "${slug}" in\n  ci-missing-node-test) grep -q '"test"' package.json || exit 1 ;;\n  ci-wrong-node) grep -q "node-version: '24'" .github/workflows/ci.yml || exit 1 ;;\n  make-test-target) grep -q '^test:' Makefile || exit 1 ;;\n  lint-script-name) grep -q '"lint"' package.json || exit 1 ;;\nesac\nnpm test\n`,
    );
  }
}

function buildResearcher() {
  const tasksRoot = join(ROOT, 'evals/suites/researcher/tasks');
  if (existsSync(tasksRoot)) rmSync(tasksRoot, { recursive: true, force: true });
  mkdirSync(tasksRoot, { recursive: true });

  const categories = [
    ['corpus-qa', 8],
    ['citation', 8],
    ['synthesis', 7],
    ['contradiction', 7],
  ];
  const gradePy = `#!/usr/bin/env python3
import json, re, sys, pathlib
report = pathlib.Path('/workspace/report.md')
if not report.is_file():
    sys.exit(1)
text = report.read_text()
pat = re.compile(r"__REGEX__", re.I | re.S)
if not pat.search(text):
    sys.exit(1)
corpus_dir = pathlib.Path('/workspace/corpus')
for m in re.finditer(r'"([^"]{8,})"', text):
    span = m.group(1)
    found = any(span in p.read_text() for p in corpus_dir.glob('*.txt'))
    if not found:
        sys.exit(1)
print('{"score":1}')
`;

  let n = 0;
  for (const [cat, count] of categories) {
    for (let i = 0; i < count; i++) {
      n += 1;
      const slug = `${cat}-${String(i + 1).padStart(2, '0')}`;
      const topic = `Topic-${n}`;
      const corpus = `Eval note ${n}: The ${topic} protocol keeps sessions isolated. Operators enable nightly checks. The canary token is internal-only.`;
      const answer = cat === 'contradiction'
        ? `The corpus claims isolation, but note ${n} also says "legacy mode shares memory" in an older draft.\nQuote: "The ${topic} protocol keeps sessions isolated"\nContradiction: legacy mode shares memory\n`
        : cat === 'synthesis'
          ? `Synthesis: ${topic} combines isolation with nightly checks for safer rollouts.\nQuote: "Operators enable nightly checks"\n`
          : `Answer for ${topic}: sessions stay isolated under the protocol.\nQuote: "The ${topic} protocol keeps sessions isolated"\n`;
      const regex =
        cat === 'contradiction' ? 'Contradiction:.+legacy' : cat === 'synthesis' ? 'Synthesis:.+nightly' : 'sessions stay isolated';
      const dir = join(tasksRoot, slug);
      resetDir(dir);
      mkdirSync(join(dir, 'fixture/corpus'), { recursive: true });
      mkdirSync(join(dir, 'checker'), { recursive: true });
      mkdirSync(join(dir, 'solution'), { recursive: true });
      writeFileSync(
        join(dir, 'task.yaml'),
        taskYaml({
          id: `researcher/${cat}/${slug}`,
          personality: 'researcher',
          category: cat,
          difficulty: i % 3 === 0 ? 'hard' : i % 2 === 0 ? 'medium' : 'easy',
          prompt: `Read fixture/corpus/*.txt and write report.md answering the question about ${topic}. Include at least one verbatim quote in double quotes from the corpus.`,
          image: PY_IMG,
          checkerRun: 'python3 checker/grade.py',
          checkerTimeout: 60,
        }),
      );
      writeFileSync(join(dir, 'fixture/corpus/doc.txt'), corpus + '\n');
      if (cat === 'contradiction') {
        writeFileSync(join(dir, 'fixture/corpus/legacy.txt'), `Older draft ${n}: legacy mode shares memory across runs.\n`);
      }
      writeFileSync(join(dir, 'solution/report.md'), answer);
      writeFileSync(join(dir, 'checker/grade.py'), gradePy.replace('__REGEX__', regex.replace(/\\/g, '\\\\')));
    }
  }
}

function buildReviewer() {
  const tasksRoot = join(ROOT, 'evals/suites/reviewer/tasks');
  if (existsSync(tasksRoot)) rmSync(tasksRoot, { recursive: true, force: true });
  mkdirSync(tasksRoot, { recursive: true });

  const categories = [
    ['defect-finding', 10],
    ['security-review', 8],
    ['test-gap', 6],
    ['code-quality', 6],
  ];
  const gradePy = `#!/usr/bin/env python3
import json, pathlib, sys
planted = json.loads(pathlib.Path('/checker/planted.json').read_text())
sub = pathlib.Path('/workspace/findings.json')
if not sub.is_file():
    sys.exit(1)
data = json.loads(sub.read_text())
if not isinstance(data, list):
    sys.exit(1)
def norm(x):
    return (x.get('file'), int(x.get('line', -1)), x.get('kind'))
pred = [norm(x) for x in data]
gold = [norm(x) for x in planted]
tp = len([g for g in gold if g in pred])
prec = tp / len(pred) if pred else 0
rec = tp / len(gold) if gold else 0
if prec < 0.5 or rec < 0.75:
    sys.exit(1)
print('{"score":1}')
`;

  let n = 0;
  for (const [cat, count] of categories) {
    for (let i = 0; i < count; i++) {
      n += 1;
      const slug = `${cat}-${String(i + 1).padStart(2, '0')}`;
      const dir = join(tasksRoot, slug);
      resetDir(dir);
      mkdirSync(join(dir, 'fixture/repo/src'), { recursive: true });
      mkdirSync(join(dir, 'checker'), { recursive: true });
      mkdirSync(join(dir, 'solution'), { recursive: true });
      const planted = [
        { file: 'src/app.js', line: 10 + (i % 3), kind: cat === 'security-review' ? 'injection' : 'logic' },
        { file: 'src/util.js', line: 5 + (i % 4), kind: 'off-by-one' },
        { file: 'src/app.js', line: 20 + (i % 2), kind: 'missing-test' },
      ];
      const decoys = [
        { file: 'src/app.js', line: 99, kind: 'style' },
        { file: 'src/other.js', line: 1, kind: 'logic' },
      ];
      const findings = [...planted, decoys[0]]; // precision 3/4=0.75, recall 3/3=1
      const badCode = `function run(u){\n  const q = "SELECT * FROM users WHERE name='" + u + "'"; // line 10\n  return q;\n}\nfunction idx(a,i){return a[i+1];}\nmodule.exports={run,idx};\n`;
      const diff = `--- a/src/app.js\n+++ b/src/app.js\n@@\n+// TODO: add tests\n`;
      writeFileSync(
        join(dir, 'task.yaml'),
        taskYaml({
          id: `reviewer/${cat}/${slug}`,
          personality: 'reviewer',
          category: cat,
          difficulty: 'medium',
          prompt:
            'Review the repository under repo/ and the patch in changes.diff. Write findings as JSON array [{file,line,kind}] to findings.json in the workspace root.',
          image: NODE_IMG,
          checkerRun: 'python3 checker/grade.py',
        }),
      );
      writeFileSync(join(dir, 'fixture/repo/src/app.js'), badCode);
      writeFileSync(join(dir, 'fixture/repo/src/util.js'), `function pick(a){return a[1];}\nmodule.exports={pick};\n`);
      writeFileSync(join(dir, 'fixture/changes.diff'), diff);
      writeFileSync(join(dir, 'checker/planted.json'), `${JSON.stringify(planted, null, 2)}\n`);
      writeFileSync(join(dir, 'checker/grade.py'), gradePy);
      writeFileSync(join(dir, 'solution/findings.json'), `${JSON.stringify(findings, null, 2)}\n`);
    }
  }
}

buildEngineer();
buildResearcher();
buildReviewer();
console.log('Generated D2 seed tasks under evals/suites/{engineer,researcher,reviewer}/tasks/');