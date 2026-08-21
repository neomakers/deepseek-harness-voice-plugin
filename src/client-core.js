export function normalizeReadableText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function immutableRange(range) {
  return Object.freeze(range);
}

export function createDictationRange(value, selectionStart, selectionEnd, sessionId) {
  const source = String(value ?? '');
  const start = Math.max(0, Math.min(source.length, Number(selectionStart) || 0));
  const end = Math.max(start, Math.min(source.length, Number(selectionEnd) || 0));
  return immutableRange({
    sessionId,
    before: source.slice(0, start),
    after: source.slice(end),
    initialSelection: source.slice(start, end),
    transcript: '',
    appliedSequence: 0,
    finalApplied: false,
  });
}

export function renderDictationValue(range, transcript = range.transcript) {
  return `${range.before}${String(transcript ?? '')}${range.after}`;
}

export function applyTranscriptToRange(range, transcript) {
  const response = transcript && typeof transcript === 'object' ? transcript : null;
  if (response && !shouldApplyTranscript(range, response)) return range;
  const nextTranscript = response ? response.text : transcript;
  return immutableRange({
    ...range,
    transcript: String(nextTranscript ?? ''),
    appliedSequence: response
      ? response.sequence
      : range.appliedSequence,
    finalApplied: range.finalApplied || response?.mode === 'final',
  });
}

function matchingOffsets(value, needle) {
  if (!needle) return [];
  const matches = [];
  let offset = 0;
  while (offset <= value.length - needle.length) {
    const index = value.indexOf(needle, offset);
    if (index < 0) break;
    matches.push(index);
    offset = index + 1;
  }
  return matches;
}

function boundaryScore(range, value, start, end) {
  const beforeAnchor = range.before.slice(-Math.min(8, range.before.length));
  const afterAnchor = range.after.slice(0, Math.min(8, range.after.length));
  const leftBoundaryPreserved = beforeAnchor
    ? value.slice(0, start).endsWith(beforeAnchor)
    : start === 0;
  const rightBoundaryPreserved = afterAnchor
    ? value.slice(end).startsWith(afterAnchor)
    : end === value.length;
  return Number(leftBoundaryPreserved) + Number(rightBoundaryPreserved);
}

function initialRangeBoundary(range, value) {
  const initialSelection = String(range.initialSelection ?? '');
  let candidates;
  if (initialSelection) {
    candidates = matchingOffsets(value, initialSelection).map((start) => ({
      start,
      end: start + initialSelection.length,
    }));
  } else {
    const points = new Set();
    const beforeAnchor = range.before.slice(-Math.min(8, range.before.length));
    const afterAnchor = range.after.slice(0, Math.min(8, range.after.length));
    if (beforeAnchor) {
      matchingOffsets(value, beforeAnchor).forEach((start) => {
        points.add(start + beforeAnchor.length);
      });
    } else {
      points.add(0);
    }
    if (afterAnchor) {
      matchingOffsets(value, afterAnchor).forEach((start) => points.add(start));
    } else {
      points.add(value.length);
    }
    candidates = Array.from(points, (point) => ({ start: point, end: point }));
  }

  const scored = candidates
    .map((candidate) => ({
      ...candidate,
      score: boundaryScore(range, value, candidate.start, candidate.end),
    }))
    .filter((candidate) => candidate.score > 0);
  const maxScore = Math.max(0, ...scored.map((candidate) => candidate.score));
  const best = scored.filter((candidate) => candidate.score === maxScore);
  return best.length === 1 ? best[0] : null;
}

export function reconcileDictationRange(range, currentValue) {
  if (!range || typeof range !== 'object') return null;
  const value = String(currentValue ?? '');
  if (value === renderDictationValue(range)) return range;
  if (!range.transcript) {
    const boundary = initialRangeBoundary(range, value);
    if (!boundary) return null;
    return immutableRange({
      ...range,
      before: value.slice(0, boundary.start),
      after: value.slice(boundary.end),
    });
  }

  const matches = matchingOffsets(value, range.transcript);
  if (matches.length !== 1) return null;

  const transcriptStart = matches[0];
  const nextBefore = value.slice(0, transcriptStart);
  const nextAfter = value.slice(transcriptStart + range.transcript.length);
  const beforeAnchorLength = Math.min(8, range.before.length);
  const afterAnchorLength = Math.min(8, range.after.length);
  const leftBoundaryPreserved = beforeAnchorLength
    ? nextBefore.endsWith(range.before.slice(-beforeAnchorLength))
    : nextBefore.length === 0;
  const rightBoundaryPreserved = afterAnchorLength
    ? nextAfter.startsWith(range.after.slice(0, afterAnchorLength))
    : nextAfter.length === 0;
  if (!leftBoundaryPreserved && !rightBoundaryPreserved) return null;

  return immutableRange({
    ...range,
    before: nextBefore,
    after: nextAfter,
  });
}

export function shouldApplyTranscript(state, response) {
  if (!response || response.sessionId !== state.sessionId) return false;
  if (!Number.isSafeInteger(response.sequence) || response.sequence <= state.appliedSequence) return false;
  return !(state.finalApplied && response.mode !== 'final');
}

const DICTATION_TOKEN_PATTERN = /[A-Za-z0-9]+|[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[^\s]/g;
const ASCII_WORD_PATTERN = /^[A-Za-z0-9]+$/;

function dictationTokens(text) {
  return Array.from(String(text ?? '').matchAll(DICTATION_TOKEN_PATTERN), (match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function mergeTranscriptPrefix(prefix, windowText) {
  const prefixValue = String(prefix ?? '');
  const windowValue = String(windowText ?? '');
  const prefixTokens = dictationTokens(prefix);
  const windowTokens = dictationTokens(windowText);
  const maxOverlap = Math.min(512, prefixTokens.length, windowTokens.length);
  let overlap = 0;

  for (let length = maxOverlap; length > 0; length -= 1) {
    if (prefixTokens.slice(-length).every((token, index) => token.text === windowTokens[index].text)) {
      overlap = length;
      break;
    }
  }

  if (overlap === windowTokens.length) return prefixValue;
  if (prefixTokens.length === 0) return windowValue;

  const tail = overlap
    ? windowValue.slice(windowTokens[overlap - 1].end)
    : windowValue;
  const previous = prefixTokens.at(-1).text;
  const next = windowTokens[overlap].text;
  const needsSpace = ASCII_WORD_PATTERN.test(previous)
    && ASCII_WORD_PATTERN.test(next)
    && !/\s$/.test(prefixValue)
    && !/^\s/.test(tail);
  return `${prefixValue}${needsSpace ? ' ' : ''}${tail}`;
}

export function voiceButtonId(messageKey) {
  const input = String(messageKey ?? '');
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `dsh-edge-read-${hash.toString(36)}`;
}
