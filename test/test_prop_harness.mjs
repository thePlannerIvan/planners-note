import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALPHABETS,
  assertProperty,
  assertPropertyAsync,
  checkProperty,
  checkPropertyAsync,
  createRng,
  gen,
  resolveRuns,
  resolveSeed,
  runStateMachine,
  runStateMachineAsync,
} from './lib/prop.mjs';

test('createRng is strictly deterministic for numeric and string seeds and respects bounds', () => {
  const a = createRng(123456);
  const b = createRng(123456);
  const c = createRng(123457);

  const seqA = Array.from({ length: 40 }, () => a.nextUint32());
  const seqB = Array.from({ length: 40 }, () => b.nextUint32());
  const seqC = Array.from({ length: 40 }, () => c.nextUint32());

  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);

  const strA = createRng('planners-note-seed');
  const strB = createRng('planners-note-seed');
  assert.equal(strA.seed, strB.seed);
  assert.deepEqual(
    Array.from({ length: 20 }, () => strA.int(-10, 10)),
    Array.from({ length: 20 }, () => strB.int(-10, 10)),
  );

  const rng = createRng(42);
  for (let i = 0; i < 200; i += 1) {
    const v = rng.int(-5, 7);
    assert.ok(Number.isInteger(v) && v >= -5 && v <= 7, `Out of bounds int: ${v}`);
    const f = rng.nextFloat();
    assert.ok(f >= 0 && f < 1, `Out of bounds float: ${f}`);
  }

  assert.equal(rng.int(9, 9), 9);

  // Forked child streams are deterministic for the same parent seed
  const p1 = createRng(777);
  const p2 = createRng(777);
  assert.deepEqual(
    Array.from({ length: 10 }, () => p1.fork().nextUint32()),
    Array.from({ length: 10 }, () => p2.fork().nextUint32()),
  );
});

test('resolveSeed and resolveRuns honor PROP_SEED / PROP_RUNS env overrides and ignoreEnv', () => {
  const prevSeed = process.env.PROP_SEED;
  const prevRuns = process.env.PROP_RUNS;
  try {
    delete process.env.PROP_SEED;
    delete process.env.PROP_RUNS;

    const d1 = resolveSeed({ name: 'prop-a' });
    const d2 = resolveSeed({ name: 'prop-a' });
    const d3 = resolveSeed({ name: 'prop-b' });
    assert.equal(d1, d2);
    assert.notEqual(d1, d3);
    assert.equal(resolveRuns({ runs: 25 }), 25);

    process.env.PROP_SEED = '987654321';
    process.env.PROP_RUNS = '133';
    assert.equal(resolveSeed({ name: 'prop-a', seed: 11 }), 987654321);
    assert.equal(resolveRuns({ runs: 25 }), 133);

    // ignoreEnv bypasses environment overrides
    assert.equal(resolveSeed({ seed: 11, ignoreEnv: true }), 11);
    assert.equal(resolveRuns({ runs: 25, ignoreEnv: true }), 25);

    // PROP_SEED=random produces a valid uint32 seed
    process.env.PROP_SEED = 'random';
    const randSeed = resolveSeed({ name: 'prop-a' });
    assert.ok(Number.isInteger(randSeed) && randSeed >= 0 && randSeed <= 0xffffffff);
  } finally {
    if (prevSeed === undefined) delete process.env.PROP_SEED;
    else process.env.PROP_SEED = prevSeed;
    if (prevRuns === undefined) delete process.env.PROP_RUNS;
    else process.env.PROP_RUNS = prevRuns;
  }
});

test('checkProperty is deterministic and shrinks int, array, string, and record to minimal counterexamples', () => {
  // 1. Int binary shrinking toward origin
  const intRes = checkProperty(
    gen.int(0, 10000),
    (x) => x < 42,
    { seed: 101, runs: 80, ignoreEnv: true },
  );
  assert.equal(intRes.ok, false);
  assert.equal(intRes.counterexample, 42);
  assert.ok(intRes.shrinkSteps > 0);

  // Negative range shrinks toward max (closest to 0)
  const negRes = checkProperty(
    gen.int(-500, -5),
    (x) => x > -20,
    { seed: 202, runs: 80, ignoreEnv: true },
  );
  assert.equal(negRes.ok, false);
  assert.equal(negRes.counterexample, -20);

  // 2. Array shrinking reduces both length and element values
  const arrSingleRes = checkProperty(
    gen.array(gen.int(0, 100), { minLength: 0, maxLength: 30 }),
    (arr) => !arr.some((x) => x >= 10),
    { seed: 303, runs: 80, ignoreEnv: true },
  );
  assert.equal(arrSingleRes.ok, false);
  assert.deepEqual(arrSingleRes.counterexample, [10]);

  const arrSumRes = checkProperty(
    gen.array(gen.int(0, 10), { minLength: 0, maxLength: 25 }),
    (arr) => arr.reduce((sum, x) => sum + x, 0) <= 15,
    { seed: 404, runs: 100, ignoreEnv: true },
  );
  assert.equal(arrSumRes.ok, false);
  assert.equal(arrSumRes.counterexample.reduce((s, x) => s + x, 0), 16);
  assert.ok(arrSumRes.counterexample.every((x) => x > 0));
  assert.ok(arrSumRes.counterexample.length < arrSumRes.originalCounterexample.length);

  const arrPairRes = checkProperty(
    gen.array(gen.int(0, 50), { minLength: 0, maxLength: 25 }),
    (arr) => arr.filter((x) => x >= 8).length < 2,
    { seed: 405, runs: 100, ignoreEnv: true },
  );
  assert.equal(arrPairRes.ok, false);
  assert.deepEqual(arrPairRes.counterexample, [8, 8]);

  // 3. String shrinking reduces length and character complexity
  const strRes = checkProperty(
    gen.string({ minLength: 0, maxLength: 30, alphabet: 'abcdefz' }),
    (s) => !s.includes('z'),
    { seed: 505, runs: 120, ignoreEnv: true },
  );
  assert.equal(strRes.ok, false);
  assert.equal(strRes.counterexample, 'z');

  const strMinLenRes = checkProperty(
    gen.string({ minLength: 2, maxLength: 20, alphabet: 'abc' }),
    (s) => !s.includes('c'),
    { seed: 606, runs: 100, ignoreEnv: true },
  );
  assert.equal(strMinLenRes.ok, false);
  assert.equal(strMinLenRes.counterexample.length, 2);
  assert.ok(strMinLenRes.counterexample === 'ac' || strMinLenRes.counterexample === 'ca');

  // 4. Record shrinking minimizes each field independently
  const recRes = checkProperty(
    gen.record({
      a: gen.int(0, 50),
      b: gen.string({ minLength: 0, maxLength: 15, alphabet: 'abc' }),
    }),
    ({ a, b }) => !(a >= 5 && b.length >= 2),
    { seed: 707, runs: 120, ignoreEnv: true },
  );
  assert.equal(recRes.ok, false);
  assert.deepEqual(recRes.counterexample, { a: 5, b: 'aa' });
});

test('flatMap, filter, oneOf, tuple, subarray, uniqueArray, and nullable preserve invariants while shrinking', () => {
  const seenDuringFlatMap = [];
  const fmGen = gen.int(1, 20).flatMap((n) => gen
    .array(gen.int(0, 20), { minLength: n, maxLength: n })
    .map((arr) => ({ n, arr })));

  const fmRes = checkProperty(
    fmGen,
    (val) => {
      seenDuringFlatMap.push(val);
      assert.equal(val.arr.length, val.n);
      return !(val.n >= 3 && val.arr.some((x) => x >= 5));
    },
    { seed: 808, runs: 120, ignoreEnv: true },
  );
  assert.equal(fmRes.ok, false);
  assert.equal(fmRes.counterexample.n, 3);
  assert.equal(fmRes.counterexample.arr.length, 3);
  assert.equal(fmRes.counterexample.arr.reduce((s, x) => s + x, 0), 5);
  assert.ok(seenDuringFlatMap.every((v) => v.arr.length === v.n));

  // Filter invariant holds for all generated & shrunk candidates
  const seenEven = [];
  const evenRes = checkProperty(
    gen.int(0, 100).filter((x) => x % 2 === 0),
    (x) => {
      seenEven.push(x);
      return x < 10;
    },
    { seed: 909, runs: 100, ignoreEnv: true },
  );
  assert.equal(evenRes.ok, false);
  assert.equal(evenRes.counterexample, 10);
  assert.ok(seenEven.every((x) => x % 2 === 0));

  // Combinators smoke: tuple, oneOf, frequency, subarray, uniqueArray, nullable, ALPHABETS
  assertProperty(
    gen.record({
      t: gen.tuple(gen.bool(), gen.constantFrom('x', 'y', 'z')),
      o: gen.oneOf(gen.constant('a'), gen.int(1, 5)),
      f: gen.frequency([3, gen.constant('hi')], [1, gen.constant('lo')]),
      sub: gen.subarray([1, 2, 3, 4, 5]),
      uniq: gen.uniqueArray(gen.int(1, 20), { minLength: 0, maxLength: 6 }),
      maybe: gen.nullable(gen.word({ alphabet: ALPHABETS.word })),
    }),
    ({ t, o, f, sub, uniq, maybe }) => {
      assert.equal(typeof t[0], 'boolean');
      assert.ok(['x', 'y', 'z'].includes(t[1]));
      assert.ok(o === 'a' || (Number.isInteger(o) && o >= 1 && o <= 5));
      assert.ok(f === 'hi' || f === 'lo');
      for (let i = 1; i < sub.length; i += 1) assert.ok(sub[i - 1] < sub[i]);
      assert.equal(new Set(uniq).size, uniq.length);
      assert.ok(maybe === null || (typeof maybe === 'string' && maybe.length >= 1));
    },
    { seed: 1010, runs: 40, ignoreEnv: true },
  );
});

test('assertProperty prints reproducible PROP_SEED + minimal counterexample and replays identically via env', () => {
  const propGen = gen.record({
    items: gen.array(gen.int(0, 100), { minLength: 0, maxLength: 15 }),
    tag: gen.string({ minLength: 1, maxLength: 10, alphabet: 'abcd' }),
  });
  const failingPred = ({ items }) => {
    assert.ok(!items.some((n) => n >= 12), 'found element >= 12');
  };

  const prevSeed = process.env.PROP_SEED;
  try {
    process.env.PROP_SEED = 'random';
    const first = checkProperty(propGen, failingPred, { runs: 100, name: 'replay-demo' });
    assert.equal(first.ok, false);
    assert.deepEqual(first.counterexample, { items: [12], tag: 'a' });

    // Replay using the exact printed seed via PROP_SEED env
    process.env.PROP_SEED = String(first.seed);
    const replayed = checkProperty(propGen, failingPred, { runs: 100, name: 'replay-demo' });
    assert.equal(replayed.ok, false);
    assert.equal(replayed.seed, first.seed);
    assert.deepEqual(replayed.originalCounterexample, first.originalCounterexample);
    assert.deepEqual(replayed.counterexample, first.counterexample);

    // assertProperty error message includes PROP_SEED=<seed> and minimal counterexample
    assert.throws(
      () => assertProperty(propGen, failingPred, { runs: 100, name: 'replay-demo' }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes(`PROP_SEED=${first.seed}`), `Missing PROP_SEED in: ${err.message}`);
        assert.ok(err.message.includes('replay-demo'));
        assert.ok(err.message.includes('12'));
        assert.ok(err.message.includes('found element >= 12'));
        return true;
      },
    );
  } finally {
    if (prevSeed === undefined) delete process.env.PROP_SEED;
    else process.env.PROP_SEED = prevSeed;
  }

  // Sync assertProperty rejects async predicates clearly
  assert.throws(
    () => assertProperty(gen.int(0, 5), async () => true, { seed: 1, runs: 5, ignoreEnv: true }),
    /assertPropertyAsync|checkPropertyAsync/,
  );
});

test('checkPropertyAsync and assertPropertyAsync support async predicates and minimal async shrinking', async () => {
  const passRes = await assertPropertyAsync(
    gen.int(0, 50),
    async (x) => {
      await Promise.resolve();
      assert.ok(x >= 0 && x <= 50);
    },
    { seed: 1111, runs: 30, ignoreEnv: true },
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.runs, 30);

  const failRes = await checkPropertyAsync(
    gen.array(gen.int(0, 40), { minLength: 0, maxLength: 20 }),
    async (arr) => {
      await Promise.resolve();
      if (arr.some((x) => x >= 7)) throw new Error('async threshold exceeded');
    },
    { seed: 1212, runs: 60, ignoreEnv: true, name: 'async-shrink' },
  );
  assert.equal(failRes.ok, false);
  assert.deepEqual(failRes.counterexample, [7]);

  await assert.rejects(
    () => assertPropertyAsync(
      gen.int(0, 50),
      async (x) => x < 9,
      { seed: 1313, runs: 60, ignoreEnv: true, name: 'async-reject' },
    ),
    (err) => {
      assert.ok(err.message.includes('PROP_SEED=1313'));
      assert.ok(err.message.includes('async-reject'));
      assert.equal(err.counterexample, 9);
      return true;
    },
  );
});

test('gen.commandSequence and runStateMachine / runStateMachineAsync shrink failing traces and always run teardown', async () => {
  const cmdGen = gen.commandSequence({
    noop: gen.constant({}),
    add: gen.record({ text: gen.word({ minLength: 1, maxLength: 6, alphabet: 'ab' }) }),
    submit: gen.constant({}),
    claim: gen.constant({}),
    del: gen.constant({}),
  }, { minLength: 1, maxLength: 24 });

  // Sync state machine with deliberate bug: deleting after claim corrupts state
  let teardownCount = 0;
  let setupCount = 0;
  const syncRes = checkProperty(
    cmdGen,
    (commands) => runStateMachine(commands, {
      setup() {
        setupCount += 1;
        return { model: { state: 'empty' }, sut: { state: 'empty' } };
      },
      precondition(cmd, { model }) {
        if (cmd.type === 'submit') return model.state === 'draft';
        if (cmd.type === 'claim') return model.state === 'submitted';
        if (cmd.type === 'del') return model.state !== 'empty';
        return true;
      },
      apply(cmd, { model, sut }) {
        if (cmd.type === 'noop') return;
        if (cmd.type === 'add' && model.state === 'empty') {
          model.state = 'draft';
          sut.state = 'draft';
        } else if (cmd.type === 'submit') {
          model.state = 'submitted';
          sut.state = 'submitted';
        } else if (cmd.type === 'claim') {
          model.state = 'claimed';
          sut.state = 'claimed';
        } else if (cmd.type === 'del') {
          if (model.state === 'claimed') {
            // Deliberate SUT bug: deletes claimed item instead of rejecting
            sut.state = 'empty';
          } else {
            model.state = 'empty';
            sut.state = 'empty';
          }
        }
      },
      invariant({ model, sut }) {
        assert.equal(sut.state, model.state, 'SUT diverged from reference model');
      },
      teardown() {
        teardownCount += 1;
      },
    }),
    { seed: 1414, runs: 150, ignoreEnv: true, name: 'sync-sm-bug' },
  );

  assert.equal(syncRes.ok, false);
  assert.equal(teardownCount, setupCount, 'teardown must run for every setup, even on failure');
  assert.deepEqual(
    syncRes.counterexample.map((c) => c.type),
    ['add', 'submit', 'claim', 'del'],
  );
  assert.equal(syncRes.counterexample[0].text, 'a');

  // Async state machine with fixed SUT passes 100% and runs teardown every run
  let asyncTeardowns = 0;
  const asyncPass = await assertPropertyAsync(
    cmdGen,
    (commands) => runStateMachineAsync(commands, {
      async setup() {
        await Promise.resolve();
        return { model: { count: 0 }, sut: { count: 0 } };
      },
      async apply(cmd, { model, sut }) {
        await Promise.resolve();
        if (cmd.type === 'add') {
          model.count += 1;
          sut.count += 1;
        } else if (cmd.type === 'del' && model.count > 0) {
          model.count -= 1;
          sut.count -= 1;
        }
      },
      async invariant({ model, sut }) {
        assert.equal(sut.count, model.count);
        assert.ok(sut.count >= 0);
      },
      async teardown() {
        asyncTeardowns += 1;
      },
    }),
    { seed: 1515, runs: 30, ignoreEnv: true, name: 'async-sm-pass' },
  );
  assert.equal(asyncPass.ok, true);
  assert.equal(asyncTeardowns, 30);
});

test('Markdown generators produce all block types and shrink multi-block docs down to minimal failing block', () => {
  const seenTypes = new Set();
  assertProperty(
    gen.mdDocBlocks({ minBlocks: 1, maxBlocks: 8, frontmatter: true, richInline: true, allowEmptyHeading: true }),
    (doc) => {
      assert.equal(typeof doc.raw, 'string');
      assert.ok(doc.blocks.length >= 1 && doc.blocks.length <= 8);
      if (doc.frontmatter) seenTypes.add('frontmatter');
      for (const blk of doc.blocks) {
        if (/^#{1,6}(?: |$)/.test(blk)) seenTypes.add('heading');
        else if (/^(?:`{3,}|~{3,})/.test(blk)) seenTypes.add('code');
        else if (/^>/.test(blk)) seenTypes.add('blockquote');
        else if (/^\|/.test(blk)) seenTypes.add('table');
        else if (/^(?:---|\*\*\*|___)$/.test(blk)) seenTypes.add('hr');
        else if (/^(?:[-*] |\d+\. )/.test(blk)) seenTypes.add('list');
        else seenTypes.add('paragraph');
      }
    },
    { seed: 1616, runs: 80, ignoreEnv: true },
  );

  for (const expected of ['frontmatter', 'heading', 'code', 'blockquote', 'table', 'hr', 'list', 'paragraph']) {
    assert.ok(seenTypes.has(expected), `Expected Markdown generator to cover block type "${expected}"`);
  }

  // Shrinking a multi-block Markdown document failing on presence of a table yields a 1-block table doc
  const shrinkDocRes = checkProperty(
    gen.mdDocBlocks({ minBlocks: 1, maxBlocks: 10 }),
    (doc) => !doc.blocks.some((b) => b.startsWith('|')),
    { seed: 1717, runs: 80, ignoreEnv: true, name: 'md-doc-shrink' },
  );
  assert.equal(shrinkDocRes.ok, false);
  assert.equal(shrinkDocRes.counterexample.blocks.length, 1);
  assert.ok(shrinkDocRes.counterexample.blocks[0].startsWith('|'));
  assert.ok(shrinkDocRes.counterexample.raw.length <= shrinkDocRes.originalCounterexample.raw.length);
});
