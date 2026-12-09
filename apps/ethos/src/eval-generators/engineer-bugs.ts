#!/usr/bin/env tsx
// Deterministic bank expansion; default seed 20261202.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_IMG, PY_IMG, parseGeneratorArgs, taskYaml, writeFile } from './lib';

const FAMILIES = [
  'off-by-one',
  'timezone',
  'unicode',
  'null-path',
  'async-race',
  'empty-input',
  'wrong-comparison',
  'swapped-args',
  'stale-cache',
  'bad-encoding',
  'bounds',
  'sign-error',
] as const;

const LANGS = ['js', 'py', 'sh'] as const;
const PARAMS = [0, 1, 2, 3, 4] as const;

const PKG = `{"type":"commonjs","scripts":{"test":"node --test test/task.test.js"}}\n`;
const CHECKER_RUN = 'sh checker/run.sh';

type Lang = (typeof LANGS)[number];
type Family = (typeof FAMILIES)[number];

interface TaskBody {
  prompt: string;
  image: string;
  /** fixture/: what the agent sees, visible hint tests included. */
  files: Record<string, string>;
  solution: Record<string, string>;
  /** js only: run the hidden test once per TZ value. */
  timezones?: readonly string[];
}

/**
 * Hidden grader for js/py tasks (plan D6). The checker container mounts the
 * workspace read-only at /workspace (the workdir) and this dir at /checker, so
 * the script copies the workspace to a temp dir, swaps the visible test/ for
 * the pristine copy shipped in checker/test/, and runs that.
 */
function copyRunScript(testCommands: string[]): string {
  return [
    '#!/bin/sh',
    '# Hidden grader: pristine tests from checker/test/ run against a writable copy',
    '# of the read-only workspace, so edits to the visible test/ never count.',
    'set -e',
    'C=$(cd "$(dirname "$0")" && pwd)',
    'T=$(mktemp -d)',
    `trap 'rm -rf "$T"' EXIT`,
    'cp -R ./. "$T"',
    'chmod -R u+w "$T"',
    'rm -rf "$T/test"',
    'cp -R "$C/test" "$T/test"',
    'chmod -R u+w "$T/test"',
    'cd "$T"',
    ...testCommands,
    '',
  ].join('\n');
}

/**
 * The py grader (final review M6). `-I` keeps the workspace (the cwd) off the
 * front of `sys.path`, so a planted `unittest.py` cannot shadow the stdlib;
 * the cwd is appended, after the stdlib, only so the tests import `lib/`.
 * (`-I -m unittest` alone drops the cwd, and the tests' `from lib…` fails.)
 */
const PY_TEST_COMMAND = [
  '# -I: a module planted in the workspace never shadows the stdlib (unittest included).',
  `python3 -I -c "import sys, unittest; sys.path.append('.'); unittest.main(module=None, argv=['unittest', 'discover', '-s', 'test', '-p', 'test_*.py'])"`,
];

function hiddenChecker(lang: Lang, body: TaskBody): Record<string, string> {
  const visibleTests = Object.entries(body.files).filter(([rel]) => rel.startsWith('test/'));
  if (lang === 'sh') {
    const check = body.files['test/check.sh'];
    if (check === undefined) throw new Error('sh task needs test/check.sh');
    return { 'run.sh': check };
  }
  const out: Record<string, string> = {};
  for (const [rel, content] of visibleTests) out[rel] = content;
  if (lang === 'py') {
    out['run.sh'] = copyRunScript(PY_TEST_COMMAND);
    return out;
  }
  const tzs = body.timezones ?? [];
  out['run.sh'] = copyRunScript(
    tzs.length === 0
      ? ['node --test test/task.test.js']
      : tzs.map((tz) => `TZ=${tz} node --test test/task.test.js`),
  );
  return out;
}

function promptFor(lang: Lang, body: TaskBody): string {
  return lang === 'sh'
    ? `${body.prompt} sh test/check.sh shows the expected behaviour.`
    : body.prompt;
}

function nOf(p: number, family: Family): number {
  const base = FAMILIES.indexOf(family) * 5 + p + 2;
  return base;
}

function jsOffByOne(p: number): TaskBody {
  const n = nOf(p, 'off-by-one');
  const off = n + 1;
  const good = n;
  const bad = `function take(arr,k){return k<=0?[]:arr.slice(0,k-${off - good});}\nmodule.exports={take};\n`;
  const fix = `function take(arr,k){return k<=0?[]:arr.slice(0,k);}\nmodule.exports={take};\n`;
  const tst = `const {take}=require('../lib/take');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('take',()=>assert.deepEqual(take([1,2,3,4,5],3),[1,2,3]));\n`;
  return {
    prompt: `take drops one too many elements (off-by-one ${n}). Fix lib/take.js so npm test passes.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/take.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/take.js': fix },
  };
}

function pyOffByOne(p: number): TaskBody {
  const n = nOf(p, 'off-by-one');
  const drop = 1 + (p % 3);
  const bad = `def take(arr, k):\n    if k <= 0:\n        return []\n    return arr[: max(0, k - ${drop})]\n`;
  const fix = `def take(arr, k):\n    if k <= 0:\n        return []\n    return arr[:k]\n`;
  const tst = `import unittest\nfrom lib.take import take\nclass T(unittest.TestCase):\n    def test_take(self):\n        self.assertEqual(take([1,2,3,4], 3), [1,2,3])\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `take is off-by-one (case ${n}). Fix lib/take.py so python3 -m unittest passes.`,
    image: PY_IMG,
    files: { 'lib/take.py': bad, 'test/test_take.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/take.py': fix },
  };
}

function shOffByOne(p: number): TaskBody {
  const extra = 1 + (p % 2);
  const bad = `#!/bin/sh\ntake_n(){\n  echo "$1" | cut -d' ' -f1-$((3+${extra}))\n}\n`;
  const fix = `#!/bin/sh\ntake_n(){\n  echo "$1" | cut -d' ' -f1-3\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/take.sh\nout=$(take_n "1 2 3 4")\n[ "$out" = "1 2 3" ] || exit 1\n`;
  return {
    prompt: `take_n returns too many fields (off-by-one ${p}). Fix lib/take.sh.`,
    image: NODE_IMG,
    files: { 'lib/take.sh': bad, 'test/check.sh': run },
    solution: { 'lib/take.sh': fix },
  };
}

function jsTimezone(p: number): TaskBody {
  const h = 5 + (p % 6);
  const bad = `function toUtcHour(iso){const d=new Date(iso);return d.getUTCHours()+1;}\nmodule.exports={toUtcHour};\n`;
  const fix = `function toUtcHour(iso){const d=new Date(iso);return d.getUTCHours();}\nmodule.exports={toUtcHour};\n`;
  const tst = `const {toUtcHour}=require('../lib/tz');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('utc',()=>assert.equal(toUtcHour('2020-06-01T${String(h).padStart(2, '0')}:00:00Z'),${h}));\n`;
  return {
    prompt: `toUtcHour applies a wrong +1 hour offset instead of true UTC (variant ${p}). Fix lib/tz.js; it must hold under any TZ (e.g. UTC and Asia/Kolkata).`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/tz.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/tz.js': fix },
    timezones: ['UTC', 'Asia/Kolkata'],
  };
}

function pyTimezone(p: number): TaskBody {
  const h = 8 + p;
  const bad = `from datetime import datetime\ndef utc_hour(iso):\n    dt = datetime.fromisoformat(iso.replace('Z','+00:00'))\n    return dt.hour + 1\n`;
  const fix = `from datetime import datetime, timezone\ndef utc_hour(iso):\n    dt = datetime.fromisoformat(iso.replace('Z','+00:00'))\n    if dt.tzinfo is None:\n        dt = dt.replace(tzinfo=timezone.utc)\n    return dt.astimezone(timezone.utc).hour\n`;
  const tst = `import unittest\nfrom lib.tz import utc_hour\nclass T(unittest.TestCase):\n    def test_h(self):\n        self.assertEqual(utc_hour('2020-01-01T${String(h).padStart(2, '0')}:00:00Z'), ${h})\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `utc_hour ignores UTC normalization (variant ${p}). Fix lib/tz.py.`,
    image: PY_IMG,
    files: { 'lib/tz.py': bad, 'test/test_tz.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/tz.py': fix },
  };
}

function shTimezone(p: number): TaskBody {
  const h = 9 + p;
  const hourBody = `  iso="$1"\n  hh=\${iso#*T}\n  hh=\${hh%%:*}\n  case "$hh" in\n    0*) hh=\${hh#0};;\n  esac\n  [ -z "$hh" ] && hh=0\n`;
  const bad = `#!/bin/sh\nutc_hour_from_iso(){\n${hourBody}  echo $((hh + 1))\n}\n`;
  const fix = `#!/bin/sh\nutc_hour_from_iso(){\n${hourBody}  echo $((hh))\n}\n`;
  const run = `#!/bin/sh\nset -e\nTZ=UTC . lib/tz.sh\n[ "$(utc_hour_from_iso 2020-06-01T${String(h).padStart(2, '0')}:00:00Z)" = "${h}" ] || exit 1\nTZ=Asia/Kolkata . lib/tz.sh\n[ "$(utc_hour_from_iso 2020-06-01T${String(h).padStart(2, '0')}:00:00Z)" = "${h}" ] || exit 1\n`;
  return {
    prompt: `utc_hour_from_iso adds one to the parsed hour (variant ${p}). Fix lib/tz.sh.`,
    image: NODE_IMG,
    files: { 'lib/tz.sh': bad, 'test/check.sh': run },
    solution: { 'lib/tz.sh': fix },
  };
}

function jsUnicode(p: number): TaskBody {
  const bad = `function charLen(s){return s.length;}\nmodule.exports={charLen};\n`;
  const fix = `function charLen(s){return [...s].length;}\nmodule.exports={charLen};\n`;
  const runes = 1 + (p % 3);
  const emoji = '🙂'.repeat(runes);
  const tst = `const {charLen}=require('../lib/len');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('len',()=>assert.equal(charLen('${emoji}'),${runes}));\n`;
  return {
    prompt: `charLen counts UTF-16 units not graphemes (variant ${p}). Fix lib/len.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/len.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/len.js': fix },
  };
}

function pyUnicode(p: number): TaskBody {
  const bad = `def norm_key(s):\n    return s.upper()\n`;
  const fix = `import unicodedata\ndef norm_key(s):\n    return unicodedata.normalize('NFKC', s).casefold()\n`;
  const tst = `import unittest\nfrom lib.norm import norm_key\nclass T(unittest.TestCase):\n    def test_n(self):\n        self.assertEqual(norm_key('Straße'), 'strasse')\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `norm_key mishandles unicode case (${p}). Fix lib/norm.py using proper normalization.`,
    image: PY_IMG,
    files: { 'lib/norm.py': bad, 'test/test_norm.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/norm.py': fix },
  };
}

function shUnicode(p: number): TaskBody {
  const bad = `#!/bin/sh\ncount_chars(){\n  echo -n "$1" | wc -c | tr -d ' '\n}\n`;
  const fix = `#!/bin/sh\ncount_chars(){\n  printf '%s' "$1" | wc -m | tr -d ' '\n}\n`;
  const run = `#!/bin/sh\nset -e\nexport LC_ALL=C.UTF-8\n. lib/len.sh\n[ "$(count_chars '🙂')" = "1" ] || exit 1\n`;
  return {
    prompt: `count_chars uses bytes not characters (variant ${p}). Fix lib/len.sh.`,
    image: NODE_IMG,
    files: { 'lib/len.sh': bad, 'test/check.sh': run },
    solution: { 'lib/len.sh': fix },
  };
}

function jsNullPath(p: number): TaskBody {
  const bad = `function base(p){return p.split('/').pop();}\nmodule.exports={base};\n`;
  const fix = `function base(p){if(p==null)return '';return String(p).split('/').pop()??'';}\nmodule.exports={base};\n`;
  const tst = `const {base}=require('../lib/path');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('null',()=>assert.equal(base(null),''));\n`;
  return {
    prompt: `base throws on null path (variant ${p}). Fix lib/path.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/path.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/path.js': fix },
  };
}

function pyNullPath(p: number): TaskBody {
  const bad = `def join_parent(parent, child):\n    return parent + '/' + child\n`;
  const fix = `def join_parent(parent, child):\n    if parent is None or child is None:\n        return ''\n    return f"{parent}/{child}"\n`;
  const tst = `import unittest\nfrom lib.path import join_parent\nclass T(unittest.TestCase):\n    def test_null(self):\n        self.assertEqual(join_parent(None, 'x'), '')\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `join_parent does not handle None (variant ${p}). Fix lib/path.py.`,
    image: PY_IMG,
    files: { 'lib/path.py': bad, 'test/test_path.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/path.py': fix },
  };
}

function shNullPath(p: number): TaskBody {
  const bad = `#!/bin/sh\njoin_rel(){\n  echo "${'$'}1${'$'}2"\n}\n`;
  const fix = `#!/bin/sh\njoin_rel(){\n  base="${'$'}1"\n  leaf="${'$'}2"\n  [ -z "${'$'}base" ] && base="." \n  echo "${'$'}base/${'$'}leaf"\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/path.sh\n[ "$(join_rel tmp file)" = "tmp/file" ] || exit 1\n`;
  return {
    prompt: `join_rel drops the slash between path segments (variant ${p}). Fix lib/path.sh.`,
    image: NODE_IMG,
    files: { 'lib/path.sh': bad, 'test/check.sh': run },
    solution: { 'lib/path.sh': fix },
  };
}

function jsAsyncRace(p: number): TaskBody {
  const bad = `let hits=0;\nfunction bump(){hits+=1;return hits;}\nfunction read(){return hits;}\nmodule.exports={bump,read};\n`;
  const fix = `let hits=0;\nfunction bump(){hits+=1;return hits;}\nfunction read(){return hits;}\nfunction reset(){hits=0;}\nmodule.exports={bump,read,reset};\n`;
  const tst = `const m=require('../lib/hits');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('reset',()=>{m.bump();m.bump();m.reset();assert.equal(m.read(),0);});\n`;
  return {
    prompt: `shared hits counter cannot reset (async-race ${p}). Fix lib/hits.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/hits.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/hits.js': fix },
  };
}

function pyAsyncRace(p: number): TaskBody {
  const mult = 2 + p;
  const bad = `cache = {}\n_stamp = 0\ndef bump():\n    global _stamp\n    _stamp += 1\n\ndef get(k):\n    if k not in cache:\n        cache[k] = k * ${mult} + _stamp\n    return cache[k]\n`;
  const fix = `cache = {}\n_stamp = 0\ndef bump():\n    global _stamp\n    _stamp += 1\n    cache.clear()\ndef get(k):\n    if k not in cache:\n        cache[k] = k * ${mult} + _stamp\n    return cache[k]\n`;
  const tst = `import unittest\nfrom lib.cache import get, bump\nclass T(unittest.TestCase):\n    def test_inval(self):\n        self.assertEqual(get(3), ${3 * mult})\n        bump()\n        self.assertEqual(get(3), ${3 * mult + 1})\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `stale cache never invalidates (variant ${p}). Fix lib/cache.py.`,
    image: PY_IMG,
    files: { 'lib/cache.py': bad, 'test/test_cache.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/cache.py': fix },
  };
}

function shAsyncRace(p: number): TaskBody {
  const bad = `#!/bin/sh\nHITS=0\nhit(){ HITS=$((HITS+1)); echo $HITS; }\n`;
  const fix = `#!/bin/sh\nHITS=0\nhit(){ HITS=$((HITS+1)); echo $HITS; }\nreset(){ HITS=0; }\n`;
  const run = `#!/bin/sh\nset -e\n. lib/cache.sh\n[ "$(hit)" = "1" ] || exit 1\nreset\n[ "$(hit)" = "1" ] || exit 1\n`;
  return {
    prompt: `cache counter cannot reset (variant ${p}). Add reset to lib/cache.sh.`,
    image: NODE_IMG,
    files: { 'lib/cache.sh': bad, 'test/check.sh': run },
    solution: { 'lib/cache.sh': fix },
  };
}

function jsEmptyInput(p: number): TaskBody {
  const bad = `function avg(xs){return xs.reduce((a,b)=>a+b,0)/xs.length;}\nmodule.exports={avg};\n`;
  const fix = `function avg(xs){if(!xs.length)return 0;return xs.reduce((a,b)=>a+b,0)/xs.length;}\nmodule.exports={avg};\n`;
  const tst = `const {avg}=require('../lib/avg');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('empty',()=>assert.equal(avg([]),0));\n`;
  return {
    prompt: `avg divides by zero on empty input (variant ${p}). Fix lib/avg.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/avg.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/avg.js': fix },
  };
}

function pyEmptyInput(p: number): TaskBody {
  const bad = `def first(xs):\n    return xs[0]\n`;
  const fix = `def first(xs):\n    if not xs:\n        return None\n    return xs[0]\n`;
  const tst = `import unittest\nfrom lib.first import first\nclass T(unittest.TestCase):\n    def test_empty(self):\n        self.assertIsNone(first([]))\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `first crashes on empty list (variant ${p}). Fix lib/first.py.`,
    image: PY_IMG,
    files: { 'lib/first.py': bad, 'test/test_first.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/first.py': fix },
  };
}

function shEmptyInput(p: number): TaskBody {
  const bad = `#!/bin/sh\nword_count(){\n  echo "$1" | wc -w | awk '{print $1+1}'\n}\n`;
  const fix = `#!/bin/sh\nword_count(){\n  [ -z "$1" ] && { echo 0; return; }\n  echo "$1" | wc -w | tr -d ' '\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/word.sh\n[ "$(word_count 'a b c')" = "3" ] || exit 1\n[ "$(word_count '')" = "0" ] || exit 1\n`;
  return {
    prompt: `word_count is wrong on empty and non-empty input (variant ${p}). Fix lib/word.sh.`,
    image: NODE_IMG,
    files: { 'lib/word.sh': bad, 'test/check.sh': run },
    solution: { 'lib/word.sh': fix },
  };
}

function jsWrongComparison(p: number): TaskBody {
  const thr = 10 + p;
  const bad = `function ok(x){return x>${thr};}\nmodule.exports={ok};\n`;
  const fix = `function ok(x){return x>=${thr};}\nmodule.exports={ok};\n`;
  const tst = `const {ok}=require('../lib/cmp');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('eq',()=>assert.equal(ok(${thr}),true));\n`;
  return {
    prompt: `ok uses strict > instead of >= (threshold ${thr}). Fix lib/cmp.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/cmp.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/cmp.js': fix },
  };
}

function pyWrongComparison(p: number): TaskBody {
  const thr = 5 + p;
  const bad = `def in_range(x, lo, hi):\n    return lo < x < hi\n`;
  const fix = `def in_range(x, lo, hi):\n    return lo <= x <= hi\n`;
  const tst = `import unittest\nfrom lib.cmp import in_range\nclass T(unittest.TestCase):\n    def test_edge(self):\n        self.assertTrue(in_range(${thr}, ${thr}, ${thr + 5}))\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `in_range excludes endpoints (variant ${p}). Fix lib/cmp.py.`,
    image: PY_IMG,
    files: { 'lib/cmp.py': bad, 'test/test_cmp.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/cmp.py': fix },
  };
}

function shWrongComparison(p: number): TaskBody {
  const thr = 3 + p;
  const bad = `#!/bin/sh\ngte(){\n  [ "$1" -gt "$2" ]\n}\n`;
  const fix = `#!/bin/sh\ngte(){\n  [ "$1" -ge "$2" ]\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/cmp.sh\ngte ${thr} ${thr} || exit 1\n`;
  return {
    prompt: `gte uses -gt instead of -ge (variant ${p}). Fix lib/cmp.sh.`,
    image: NODE_IMG,
    files: { 'lib/cmp.sh': bad, 'test/check.sh': run },
    solution: { 'lib/cmp.sh': fix },
  };
}

function jsSwappedArgs(p: number): TaskBody {
  const bad = `function sub(a,b){return b-a;}\nmodule.exports={sub};\n`;
  const fix = `function sub(a,b){return a-b;}\nmodule.exports={sub};\n`;
  const a = 7 + p;
  const b = 3 + p;
  const tst = `const {sub}=require('../lib/arith');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('sub',()=>assert.equal(sub(${a},${b}),${a - b}));\n`;
  return {
    prompt: `sub has swapped arguments (variant ${p}). Fix lib/arith.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/arith.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/arith.js': fix },
  };
}

function pySwappedArgs(p: number): TaskBody {
  const bad = `def clamp(x, lo, hi):\n    return min(lo, max(hi, x))\n`;
  const fix = `def clamp(x, lo, hi):\n    return min(hi, max(lo, x))\n`;
  const tst = `import unittest\nfrom lib.clamp import clamp\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertEqual(clamp(5, 0, 10), 5)\n        self.assertEqual(clamp(-1, 0, 10), 0)\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `clamp swaps min/max (variant ${p}). Fix lib/clamp.py.`,
    image: PY_IMG,
    files: { 'lib/clamp.py': bad, 'test/test_clamp.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/clamp.py': fix },
  };
}

function shSwappedArgs(p: number): TaskBody {
  const bad = `#!/bin/sh\ndiv(){\n  echo $(( $2 / $1 ))\n}\n`;
  const fix = `#!/bin/sh\ndiv(){\n  echo $(( $1 / $2 ))\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/arith.sh\n[ "$(div 8 2)" = "4" ] || exit 1\n`;
  return {
    prompt: `div swaps dividend/divisor (variant ${p}). Fix lib/arith.sh.`,
    image: NODE_IMG,
    files: { 'lib/arith.sh': bad, 'test/check.sh': run },
    solution: { 'lib/arith.sh': fix },
  };
}

function jsStaleCache(p: number): TaskBody {
  const bad = `const cache=new Map();\nfunction load(k,v){if(!cache.has(k))cache.set(k,v);return cache.get(k);}\nfunction bust(){}\nmodule.exports={load,bust};\n`;
  const fix = `const cache=new Map();\nfunction load(k,v){if(!cache.has(k))cache.set(k,v);return cache.get(k);}\nfunction bust(){cache.clear();}\nmodule.exports={load,bust};\n`;
  const tst = `const {load,bust}=require('../lib/store');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('bust',()=>{assert.equal(load('k',${p}),${p});bust();assert.equal(load('k',${p + 1}),${p + 1});});\n`;
  return {
    prompt: `bust is a no-op; stale cache persists (variant ${p}). Fix lib/store.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/store.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/store.js': fix },
  };
}

function pyStaleCache(p: number): TaskBody {
  const bad = `_v = ${p}\ndef value():\n    return _v\ndef refresh(n):\n    pass\n`;
  const fix = `_v = ${p}\ndef value():\n    return _v\ndef refresh(n):\n    global _v\n    _v = n\n`;
  const tst = `import unittest\nfrom lib.store import value, refresh\nclass T(unittest.TestCase):\n    def test_refresh(self):\n        refresh(${p + 2})\n        self.assertEqual(value(), ${p + 2})\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `refresh does not update cached value (variant ${p}). Fix lib/store.py.`,
    image: PY_IMG,
    files: { 'lib/store.py': bad, 'test/test_store.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/store.py': fix },
  };
}

function shStaleCache(p: number): TaskBody {
  const start = 5 + p;
  const bad = `#!/bin/sh\nVAL=${start}\nget(){ echo $VAL; }\nclear(){ :; }\n`;
  const fix = `#!/bin/sh\nVAL=${start}\nget(){ echo $VAL; }\nclear(){ VAL=0; }\n`;
  const run = `#!/bin/sh\nset -e\n. lib/store.sh\nclear\n[ "$(get)" = "0" ] || exit 1\n`;
  return {
    prompt: `clear does not reset VAL (variant ${p}). Fix lib/store.sh.`,
    image: NODE_IMG,
    files: { 'lib/store.sh': bad, 'test/check.sh': run },
    solution: { 'lib/store.sh': fix },
  };
}

function jsBadEncoding(p: number): TaskBody {
  const bad = `function readLatin(buf){return buf.toString('latin1');}\nmodule.exports={readLatin};\n`;
  const fix = `function readLatin(buf){return buf.toString('utf8');}\nmodule.exports={readLatin};\n`;
  const lit = p % 2 === 0 ? 'café' : 'naïve';
  const tst = `const {readLatin}=require('../lib/enc');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('enc',()=>assert.equal(readLatin(Buffer.from('${lit}','utf8')),'${lit}'));\n`;
  return {
    prompt: `readLatin decodes UTF-8 bytes as latin1 (variant ${p}). Fix lib/enc.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/enc.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/enc.js': fix },
  };
}

function pyBadEncoding(p: number): TaskBody {
  const bad = `def decode(b):\n    return b.decode('ascii')\n`;
  const fix = `def decode(b):\n    return b.decode('utf-8')\n`;
  const lit = `café-${p}`;
  const tst = `import unittest\nfrom lib.enc import decode\nclass T(unittest.TestCase):\n    def test_d(self):\n        self.assertEqual(decode('${lit}'.encode('utf-8')), '${lit}')\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `decode uses ascii not utf-8 (variant ${p}). Fix lib/enc.py.`,
    image: PY_IMG,
    files: { 'lib/enc.py': bad, 'test/test_enc.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/enc.py': fix },
  };
}

function shBadEncoding(p: number): TaskBody {
  const bad = `#!/bin/sh\nstrip_bom(){\n  sed 's/^..//'\n}\n`;
  const fix = `#!/bin/sh\nstrip_bom(){\n  sed '1s/\\xEF\\xBB\\xBF//'\n}\n`;
  // Octal, not `\xEF`: POSIX printf has no hex escapes, and dash (Debian/Ubuntu `sh`) prints them literally.
  const run = `#!/bin/sh\nset -e\n. lib/enc.sh\nprintf '\\357\\273\\277ok' | strip_bom | grep -qx ok\n`;
  return {
    prompt: `strip_bom removes wrong prefix (variant ${p}). Fix lib/enc.sh.`,
    image: NODE_IMG,
    files: { 'lib/enc.sh': bad, 'test/check.sh': run },
    solution: { 'lib/enc.sh': fix },
  };
}

function jsBounds(p: number): TaskBody {
  const bad = `function at(xs,i){return xs[i+1];}\nmodule.exports={at};\n`;
  const fix = `function at(xs,i){return xs[i];}\nmodule.exports={at};\n`;
  const arr = [9, 8, 7];
  const idx = p % 3;
  const expect = arr[idx] ?? 0;
  const tst = `const {at}=require('../lib/bounds');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('at',()=>assert.equal(at([9,8,7],${idx}),${expect}));\n`;
  return {
    prompt: `at indexes one past i (variant ${p}). Fix lib/bounds.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/bounds.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/bounds.js': fix },
  };
}

function pyBounds(p: number): TaskBody {
  const bad = `def last(xs):\n    return xs[len(xs)]\n`;
  const fix = `def last(xs):\n    return xs[-1]\n`;
  const tst = `import unittest\nfrom lib.bounds import last\nclass T(unittest.TestCase):\n    def test_last(self):\n        self.assertEqual(last([1,2,${p}]), ${p})\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `last indexes out of range (variant ${p}). Fix lib/bounds.py.`,
    image: PY_IMG,
    files: { 'lib/bounds.py': bad, 'test/test_bounds.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/bounds.py': fix },
  };
}

function shBounds(p: number): TaskBody {
  const bad = `#!/bin/sh\nnth(){\n  echo "$1" | cut -d' ' -f$(( $2 + 1 ))\n}\n`;
  const fix = `#!/bin/sh\nnth(){\n  echo "$1" | cut -d' ' -f$2\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/bounds.sh\n[ "$(nth 'a b c' 2)" = "b" ] || exit 1\n`;
  return {
    prompt: `nth field index is off-by-one (variant ${p}). Fix lib/bounds.sh.`,
    image: NODE_IMG,
    files: { 'lib/bounds.sh': bad, 'test/check.sh': run },
    solution: { 'lib/bounds.sh': fix },
  };
}

function jsSignError(p: number): TaskBody {
  const bad = `function neg(x){return x;}\nmodule.exports={neg};\n`;
  const fix = `function neg(x){return -x;}\nmodule.exports={neg};\n`;
  const v = 3 + p;
  const tst = `const {neg}=require('../lib/sign');\nconst {test}=require('node:test');\nconst assert=require('node:assert/strict');\ntest('neg',()=>assert.equal(neg(${v}),${-v}));\n`;
  return {
    prompt: `neg is identity (sign error variant ${p}). Fix lib/sign.js.`,
    image: NODE_IMG,
    files: { 'package.json': PKG, 'lib/sign.js': bad, 'test/task.test.js': tst },
    solution: { 'lib/sign.js': fix },
  };
}

function pySignError(p: number): TaskBody {
  const bad = `def abs_val(x):\n    return x\n`;
  const fix = `def abs_val(x):\n    return -x if x < 0 else x\n`;
  const v = -(4 + p);
  const tst = `import unittest\nfrom lib.sign import abs_val\nclass T(unittest.TestCase):\n    def test_abs(self):\n        self.assertEqual(abs_val(${v}), ${-v})\nif __name__ == '__main__':\n    unittest.main()\n`;
  return {
    prompt: `abs_val ignores sign (variant ${p}). Fix lib/sign.py.`,
    image: PY_IMG,
    files: { 'lib/sign.py': bad, 'test/test_sign.py': tst, 'lib/__init__.py': '' },
    solution: { 'lib/sign.py': fix },
  };
}

function shSignError(p: number): TaskBody {
  const bad = `#!/bin/sh\nneg(){\n  echo "$1"\n}\n`;
  const fix = `#!/bin/sh\nneg(){\n  echo $(( - $1 ))\n}\n`;
  const run = `#!/bin/sh\nset -e\n. lib/sign.sh\n[ "$(neg 5)" = "-5" ] || exit 1\n`;
  return {
    prompt: `neg does not negate (variant ${p}). Fix lib/sign.sh.`,
    image: NODE_IMG,
    files: { 'lib/sign.sh': bad, 'test/check.sh': run },
    solution: { 'lib/sign.sh': fix },
  };
}

const BUILDERS: Record<Family, Record<Lang, (p: number) => TaskBody>> = {
  'off-by-one': { js: jsOffByOne, py: pyOffByOne, sh: shOffByOne },
  timezone: { js: jsTimezone, py: pyTimezone, sh: shTimezone },
  unicode: { js: jsUnicode, py: pyUnicode, sh: shUnicode },
  'null-path': { js: jsNullPath, py: pyNullPath, sh: shNullPath },
  'async-race': { js: jsAsyncRace, py: pyAsyncRace, sh: shAsyncRace },
  'empty-input': { js: jsEmptyInput, py: pyEmptyInput, sh: shEmptyInput },
  'wrong-comparison': { js: jsWrongComparison, py: pyWrongComparison, sh: shWrongComparison },
  'swapped-args': { js: jsSwappedArgs, py: pySwappedArgs, sh: shSwappedArgs },
  'stale-cache': { js: jsStaleCache, py: pyStaleCache, sh: shStaleCache },
  'bad-encoding': { js: jsBadEncoding, py: pyBadEncoding, sh: shBadEncoding },
  bounds: { js: jsBounds, py: pyBounds, sh: shBounds },
  'sign-error': { js: jsSignError, py: pySignError, sh: shSignError },
};

export function engineerTaskSpecs(): Array<{
  slug: string;
  family: Family;
  lang: Lang;
  param: number;
}> {
  const out: Array<{ slug: string; family: Family; lang: Lang; param: number }> = [];
  for (const family of FAMILIES) {
    for (const lang of LANGS) {
      for (const param of PARAMS) {
        const slug = `gen-${family}-${lang}-${param}`;
        out.push({ slug, family, lang, param });
      }
    }
  }
  return out;
}

export function generateEngineerBugs(outRoot: string, _seed: string): number {
  let n = 0;
  for (const spec of engineerTaskSpecs()) {
    const dir = join(outRoot, spec.slug);
    rmSync(join(dir, 'fixture'), { recursive: true, force: true });
    rmSync(join(dir, 'solution'), { recursive: true, force: true });
    rmSync(join(dir, 'checker'), { recursive: true, force: true });
    const body = BUILDERS[spec.family][spec.lang](spec.param);
    const diff = spec.param % 3 === 0 ? 'easy' : spec.param % 2 === 0 ? 'medium' : 'hard';
    writeFile(
      dir,
      'task.yaml',
      taskYaml({
        id: `engineer/bugfix/${spec.slug}`,
        personality: 'engineer',
        category: 'bugfix',
        difficulty: diff,
        prompt: promptFor(spec.lang, body),
        image: body.image,
        checkerRun: CHECKER_RUN,
      }),
    );
    for (const [rel, content] of Object.entries(body.files)) {
      writeFile(dir, `fixture/${rel}`, content);
    }
    for (const [rel, content] of Object.entries(body.solution)) {
      writeFile(dir, `solution/${rel}`, content);
    }
    for (const [rel, content] of Object.entries(hiddenChecker(spec.lang, body))) {
      writeFile(dir, `checker/${rel}`, content);
    }
    n += 1;
  }
  return n;
}

function main(): void {
  const { seed, out } = parseGeneratorArgs(process.argv.slice(2));
  const root =
    out ||
    join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'suites', 'engineer', 'tasks');
  const written = generateEngineerBugs(root, seed);
  process.stdout.write(`engineer-bugs: wrote ${written} tasks (seed=${seed}) -> ${root}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
