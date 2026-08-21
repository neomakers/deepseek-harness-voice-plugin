import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from '../src/client-core.js';

import {
  applyTranscriptToRange,
  createDictationRange,
  mergeTranscriptPrefix,
  normalizeReadableText,
  renderDictationValue,
  shouldApplyTranscript,
  voiceButtonId,
} from '../src/client-core.js';

test('normalizes readable response text without changing punctuation', () => {
  assert.equal(
    normalizeReadableText(' 第一段。\n\n  第二段！ '),
    '第一段。 第二段！',
  );
});

test('creates a stable safe id for each assistant message key', () => {
  const first = voiceButtonId('turn:1/step:2');
  assert.equal(first, voiceButtonId('turn:1/step:2'));
  assert.notEqual(first, voiceButtonId('turn:1/step:3'));
  assert.match(first, /^dsh-edge-read-[a-z0-9]+$/);
});

test('dictation ranges replace the original selection while preserving its surroundings', () => {
  const range = createDictationRange('before selected after', 7, 15, 'session-1');
  const updated = applyTranscriptToRange(range, 'dictated');

  assert.equal(renderDictationValue(updated), 'before dictated after');
  assert.equal(range.transcript, '');
  assert.equal(range.before, 'before ');
  assert.equal(range.after, ' after');
});

test('later provisional dictation replaces only the former provisional text', () => {
  const initial = createDictationRange('prefix old suffix', 7, 10, 'session-1');
  const first = applyTranscriptToRange(initial, {
    sessionId: 'session-1', text: 'first draft', sequence: 1, mode: 'partial',
  });
  const second = applyTranscriptToRange(first, {
    sessionId: 'session-1', text: 'second draft', sequence: 2, mode: 'partial',
  });

  assert.equal(renderDictationValue(second), 'prefix second draft suffix');
  assert.equal(renderDictationValue(first), 'prefix first draft suffix');
});

test('dictation response gate rejects stale sequences and other sessions', () => {
  const state = applyTranscriptToRange(
    createDictationRange('text', 0, 0, 'session-1'),
    { sessionId: 'session-1', text: 'first', sequence: 4, mode: 'partial' },
  );

  assert.equal(shouldApplyTranscript(state, { sessionId: 'session-1', sequence: 4, mode: 'partial' }), false);
  assert.equal(shouldApplyTranscript(state, { sessionId: 'session-2', sequence: 5, mode: 'partial' }), false);
  assert.equal(shouldApplyTranscript(state, { sessionId: 'session-1', sequence: 5, mode: 'partial' }), true);
});

test('dictation response gate accepts final after partials and blocks later partials', () => {
  const partial = applyTranscriptToRange(
    createDictationRange('', 0, 0, 'session-1'),
    { sessionId: 'session-1', text: 'partial', sequence: 1, mode: 'partial' },
  );
  const finalResponse = { sessionId: 'session-1', text: 'final', sequence: 2, mode: 'final' };
  const finalRange = applyTranscriptToRange(partial, finalResponse);

  assert.equal(shouldApplyTranscript(partial, finalResponse), true);
  assert.equal(finalRange.finalApplied, true);
  assert.equal(shouldApplyTranscript(finalRange, { sessionId: 'session-1', sequence: 3, mode: 'partial' }), false);
});

test('merges English and Chinese transcript overlap without repeating it', () => {
  assert.equal(mergeTranscriptPrefix('hello 世界', '世界你好'), 'hello 世界你好');
});

test('merges a 50-plus CJK-character rolling overlap without duplication', () => {
  const overlap = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光';
  assert.ok(Array.from(overlap).length > 50);
  assert.equal(
    mergeTranscriptPrefix(`开篇${overlap}`, `${overlap}收束`),
    `开篇${overlap}收束`,
  );
});

test('appends a rolling window without overlap using readable ASCII spacing', () => {
  assert.equal(mergeTranscriptPrefix('hello world', 'again'), 'hello world again');
});

test('preserves whitespace after an overlapping punctuation token', () => {
  assert.equal(mergeTranscriptPrefix('Hello,', ', world'), 'Hello, world');
});

test('direct dictation application ignores invalid response objects without changing range state', () => {
  const range = applyTranscriptToRange(
    createDictationRange('', 0, 0, 'session-1'),
    { sessionId: 'session-1', text: 'first', sequence: 2, mode: 'partial' },
  );

  assert.strictEqual(
    applyTranscriptToRange(range, { sessionId: 'session-2', text: 'wrong session', sequence: 3, mode: 'partial' }),
    range,
  );
  assert.strictEqual(
    applyTranscriptToRange(range, { sessionId: 'session-1', text: 'stale', sequence: 2, mode: 'partial' }),
    range,
  );
  assert.strictEqual(
    applyTranscriptToRange(range, { sessionId: 'session-1', text: 'string sequence', sequence: '3', mode: 'partial' }),
    range,
  );

  const finalRange = applyTranscriptToRange(range, {
    sessionId: 'session-1', text: 'final', sequence: 3, mode: 'final',
  });
  assert.strictEqual(
    applyTranscriptToRange(finalRange, { sessionId: 'session-1', text: 'late partial', sequence: 4, mode: 'partial' }),
    finalRange,
  );
});

test('reconciles edits outside the last rendered transcript into immutable surroundings', () => {
  const original = applyTranscriptToRange(
    createDictationRange('Start OLD End', 6, 9, 'session-1'),
    { sessionId: 'session-1', text: 'draft', sequence: 1, mode: 'partial' },
  );
  const reconciled = core.reconcileDictationRange?.(
    original,
    'USER Start draft End tail',
  );

  assert.deepEqual(reconciled && {
    rendered: renderDictationValue(reconciled),
    before: reconciled.before,
    after: reconciled.after,
  }, {
    rendered: 'USER Start draft End tail',
    before: 'USER Start ',
    after: ' End tail',
  });
  assert.equal(original.before, 'Start ');
  assert.notStrictEqual(reconciled, original);
});

test('reconciles an anchored outside edit before the first provisional transcript', () => {
  const original = createDictationRange('Start  End', 6, 6, 'session-1');
  const reconciled = core.reconcileDictationRange?.(
    original,
    'USER Start  End tail',
  );

  assert.deepEqual(reconciled && {
    rendered: renderDictationValue(reconciled),
    before: reconciled.before,
    after: reconciled.after,
  }, {
    rendered: 'USER Start  End tail',
    before: 'USER Start ',
    after: ' End tail',
  });
});

test('reconciles outside edits around an initial selection before its first partial', () => {
  const original = createDictationRange('Start OLD End', 6, 9, 'session-1');
  const reconciled = core.reconcileDictationRange?.(
    original,
    'USER Start OLD End tail',
  );

  assert.deepEqual(reconciled && {
    before: reconciled.before,
    after: reconciled.after,
  }, {
    before: 'USER Start ',
    after: ' End tail',
  });
});

test('uses preserved boundary anchors when both initial surroundings changed', () => {
  const before = 'editable prefix stable ';
  const original = createDictationRange(
    `${before} suffix anchor editable`,
    before.length,
    before.length,
    'session-1',
  );
  const reconciled = core.reconcileDictationRange?.(
    original,
    'changed prefix stable  suffix anchor changed',
  );

  assert.deepEqual(reconciled && {
    before: reconciled.before,
    after: reconciled.after,
  }, {
    before: 'changed prefix stable ',
    after: ' suffix anchor changed',
  });
});

test('rejects reconciliation when the active transcript changed or has ambiguous matches', () => {
  const range = applyTranscriptToRange(
    createDictationRange('prefix OLD suffix', 7, 10, 'session-1'),
    { sessionId: 'session-1', text: 'draft', sequence: 1, mode: 'partial' },
  );

  assert.equal(core.reconcileDictationRange?.(range, 'prefix manual suffix'), null);
  assert.equal(core.reconcileDictationRange?.(range, 'draft prefix draft suffix'), null);

  const transcriptAlsoInPrefix = applyTranscriptToRange(
    createDictationRange('draft in prefix OLD suffix', 16, 19, 'session-2'),
    { sessionId: 'session-2', text: 'draft', sequence: 1, mode: 'partial' },
  );
  assert.equal(
    core.reconcileDictationRange?.(
      transcriptAlsoInPrefix,
      'draft in prefix manual suffix',
    ),
    null,
  );
});

test('treats overlapping transcript occurrences as ambiguous', () => {
  const range = applyTranscriptToRange(
    createDictationRange('prefix OLD suffix', 7, 10, 'session-1'),
    { sessionId: 'session-1', text: '哈哈', sequence: 1, mode: 'partial' },
  );

  assert.equal(
    core.reconcileDictationRange?.(range, 'prefix 哈哈哈 suffix'),
    null,
  );
});
