import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { computePhoneticSimilarity, extractCorrectionCandidates, extractCorrectionsFromObservation, getBeforeAndAfterText, isSingleCharPrefixAccident, isUiPlaceholderNoise, recordCorrectionSighting, resetCorrectionSightings, scheduleCorrectionWatch, shouldAutoPromoteCorrection, sliceEditedSpanByBounds } from '../src/main/pipeline/correctionWatcher.ts';

describe('extractCorrectionCandidates', () => {
  it('detects a single-word case or spelling correction', () => {
    const res = extractCorrectionCandidates(
      'I use antigravity for coding every day',
      'I use Antigravity for coding every day'
    );
    assert.deepEqual(res, [{ phrase: 'antigravity', replacement: 'Antigravity' }]);
  });

  it('detects a two-word phrase correction like soto app -> Soto App', () => {
    const res = extractCorrectionCandidates(
      'Please open soto app right now',
      'Please open Soto App right now'
    );
    assert.deepEqual(res, [{ phrase: 'soto app', replacement: 'Soto App' }]);
  });

  it('detects up to three consecutive changed words', () => {
    const res = extractCorrectionCandidates(
      'Run the open ai cli today',
      'Run the OpenAI CLI agent today'
    );
    assert.deepEqual(res, [{ phrase: 'open ai cli', replacement: 'OpenAI CLI agent' }]);
  });

  it('handles 2-to-1 and 1-to-2 word splits/merges', () => {
    assert.deepEqual(
      extractCorrectionCandidates('Deploy to kuber netes cluster', 'Deploy to Kubernetes cluster'),
      [{ phrase: 'kuber netes', replacement: 'Kubernetes' }]
    );
    assert.deepEqual(
      extractCorrectionCandidates('Open sotoapp settings', 'Open Soto App settings'),
      [{ phrase: 'sotoapp', replacement: 'Soto App' }]
    );
  });

  it('handles short 1-3 word pastes edited in place', () => {
    assert.deepEqual(extractCorrectionCandidates('soto app', 'Soto App'), [
      { phrase: 'soto app', replacement: 'Soto App' },
    ]);
    assert.deepEqual(extractCorrectionCandidates('kuber netes', 'Kubernetes'), [
      { phrase: 'kuber netes', replacement: 'Kubernetes' },
    ]);
    assert.deepEqual(extractCorrectionCandidates('Twitter.', 'X'), [
      { phrase: 'Twitter', replacement: 'X' },
    ]);
  });

  it('locates pastedText embedded inside a larger document', () => {
    const pasted = 'We should migrate the sqlite database to wal mode soon';
    const edited = [
      'Hey team, quick update on the project.',
      '',
      'We should migrate the SQLite database to WAL mode soon.',
      '',
      'Let me know what you think!',
    ].join('\n');

    const res = extractCorrectionCandidates(pasted, edited);
    assert.deepEqual(res, [
      { phrase: 'sqlite', replacement: 'SQLite' },
      { phrase: 'wal', replacement: 'WAL' },
    ]);
  });

  it('ignores pure punctuation-only edits', () => {
    assert.deepEqual(
      extractCorrectionCandidates(
        'hello world how are you',
        'hello, world! how are you?'
      ),
      []
    );
  });

  it('ignores identical, empty, or whitespace-only inputs', () => {
    assert.deepEqual(extractCorrectionCandidates('', 'hello'), []);
    assert.deepEqual(extractCorrectionCandidates('hello', ''), []);
    assert.deepEqual(extractCorrectionCandidates('hello world', 'hello world'), []);
    assert.deepEqual(extractCorrectionCandidates('   ', '   '), []);
  });

  it('ignores pure insertions and pure deletions', () => {
    assert.deepEqual(
      extractCorrectionCandidates('I use this tool daily', 'I really use this tool daily'),
      []
    );
    assert.deepEqual(
      extractCorrectionCandidates('I really use this tool daily', 'I use this tool daily'),
      []
    );
  });

  it('ignores huge changes (> 3 consecutive words) and full rewrites', () => {
    assert.deepEqual(
      extractCorrectionCandidates(
        'The quick brown fox jumps over the lazy dog',
        'The slow red cat leaps past the lazy dog'
      ),
      []
    );
    assert.deepEqual(
      extractCorrectionCandidates(
        'Please send the quarterly report to finance',
        'Completely unrelated message about dinner plans tonight'
      ),
      []
    );
  });
  it('rejects UI placeholder noise and single-char prefix accidents', () => {
    assert.equal(isUiPlaceholderNoise('Message input'), true);
    assert.equal(isUiPlaceholderNoise('Type a message...'), true);
    assert.equal(isUiPlaceholderNoise('Ask anything'), true);
    assert.equal(isSingleCharPrefixAccident('For', 'tFor'), true);
    assert.equal(isSingleCharPrefixAccident('white', 'Wite'), false);

    assert.deepEqual(extractCorrectionCandidates('Hello world', 'Message input'), []);
    assert.deepEqual(extractCorrectionCandidates('Hello world', 'Type a message'), []);
    assert.deepEqual(extractCorrectionCandidates('Hello world', 'Ask anything'), []);
    assert.deepEqual(
      extractCorrectionCandidates('For the next release', 'tFor the next release'),
      []
    );
  });

  it('auto-promotes corrections when seen >= 2 times OR high phonetic similarity >= 0.65', () => {
    resetCorrectionSightings();
    // High phonetic similarity -> auto-promote on first sighting
    assert.ok(computePhoneticSimilarity('Mantheja', 'Maniteja') >= 0.65);
    assert.equal(shouldAutoPromoteCorrection('Mantheja', 'Maniteja', 1), true);

    // Low phonetic similarity -> wait until seen >= 2 times
    assert.ok(computePhoneticSimilarity('Twitter', 'X') < 0.65);
    const seen1 = recordCorrectionSighting('Twitter', 'X');
    assert.equal(shouldAutoPromoteCorrection('Twitter', 'X', seen1), false);
    const seen2 = recordCorrectionSighting('Twitter', 'X');
    assert.equal(shouldAutoPromoteCorrection('Twitter', 'X', seen2), true);
  });

  it('rejects stopword edits, contractions, common-word phrasing swaps, and sentence-start common caps', () => {
    // Stopword swaps
    assert.deepEqual(extractCorrectionCandidates('The build is green today', 'The build was green today'), []);
    // Contractions
    assert.deepEqual(extractCorrectionCandidates('I cannot do it right now', "I can't do it right now"), []);
    // Everyday phrasing swaps (unrelated meaning, not speech mishearing)
    assert.deepEqual(extractCorrectionCandidates('This is a big change today', 'This is a large change today'), []);
    // Trivial sentence-start capitalization of common English word
    assert.deepEqual(extractCorrectionCandidates('please check the logs now', 'Please check the logs now'), []);
    // URL / numbers
    assert.deepEqual(extractCorrectionCandidates('Visit foo today', 'Visit https://foo.dev today'), []);
    assert.deepEqual(extractCorrectionCandidates('We shipped 120 items', 'We shipped 240 items'), []);
  });

  it('uses Wispr-Flow-style beforeText/afterText bounds to isolate edits accurately inside larger textboxes', () => {
    const pasted = 'check how vespa flow works';
    const initial = 'Previous note about flow works.\n\ncheck how vespa flow works\n\nFooter note.';
    const final = 'Previous note about flow works.\n\ncheck how Wispr Flow works\n\nFooter note.';

    const bounds = getBeforeAndAfterText(pasted, initial);
    assert.ok(bounds);
    assert.equal(bounds.beforeText, 'Previous note about flow works.');
    assert.equal(bounds.afterText, 'Footer note.');

    const span = sliceEditedSpanByBounds(final, bounds);
    assert.equal(span, 'check how Wispr Flow works');

    const extracted = extractCorrectionsFromObservation({
      pastedText: pasted,
      initialText: initial,
      finalText: final,
    });
    assert.equal(extracted.correctedText, 'check how Wispr Flow works');
    assert.deepEqual(extracted.candidates, [{ phrase: 'vespa flow', replacement: 'Wispr Flow' }]);
    assert.equal(shouldAutoPromoteCorrection('vespa flow', 'Wispr Flow', 1), true);
  });

  it('rejects glued paste/DOM boundary artifacts and word-doubling while capturing real fixes like homearching -> omarchi', () => {
    assert.deepEqual(extractCorrectionCandidates('you can try this', 'anything.you can try this'), []);
    assert.deepEqual(extractCorrectionCandidates('carbon copy this', 'carbon.have copy this'), []);
    assert.deepEqual(extractCorrectionCandidates('Hey there friend', 'pressHey there friend'), []);
    assert.deepEqual(extractCorrectionCandidates('Hey there friend', 'YouTubeHey there friend'), []);
    assert.deepEqual(extractCorrectionCandidates('Compared to before', 'evenCompared to before'), []);

    const real = extractCorrectionsFromObservation({
      pastedText: "okay, let's say somebody from github just downloaded this. would they also download the model, the lab, etc. if they are on homearching?",
      initialText: "okay, let's say somebody from github just downloaded this. would they also download the model, the lab, etc. if they are on homearching?",
      finalText: "okayokay, let's say somebody from github just downloaded this. would they also download the model, the lab, etc. if they are on omarchi",
    });
    assert.deepEqual(real.candidates, [{ phrase: 'homearching', replacement: 'omarchi' }]);
  });
});

describe('scheduleCorrectionWatch', () => {
  it('emits candidates once text settles across two consecutive polls and stops watching', async () => {
    let pollCount = 0;
    const emitted: Array<{ phrase: string; replacement: string; appName: string }> = [];

    scheduleCorrectionWatch(
      {
        pastedText: 'I use soto app daily',
        targetAppName: 'code.exe',
        pollDelaysMs: [15, 35, 55, 80],
        readFocusedText: async () => {
          pollCount++;
          if (pollCount === 1) {
            return { ok: true, text: 'I use soto app daily', processName: 'code.exe' };
          }
          return { ok: true, text: 'I use Soto App daily', processName: 'code.exe' };
        },
      },
      (c) => emitted.push(c)
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(pollCount, 3);
    assert.deepEqual(emitted, [
      { phrase: 'soto app', replacement: 'Soto App', appName: 'code.exe' },
    ]);
  });

  it('ignores mid-typing edits until text settles across two consecutive polls', async () => {
    let pollCount = 0;
    const emitted: Array<{ phrase: string; replacement: string; appName: string }> = [];
    const snapshots = [
      'I use soto app daily',
      'I use Sot daily',
      'I use Soto App daily',
      'I use Soto App daily',
    ];

    scheduleCorrectionWatch(
      {
        pastedText: 'I use soto app daily',
        targetAppName: 'code.exe',
        pollDelaysMs: [10, 30, 50, 70, 95],
        readFocusedText: async () => {
          const text = snapshots[Math.min(pollCount, snapshots.length - 1)];
          pollCount++;
          return { ok: true, text, processName: 'code.exe' };
        },
      },
      (c) => emitted.push(c)
    );

    await new Promise((r) => setTimeout(r, 130));
    assert.equal(pollCount, 4);
    assert.deepEqual(emitted, [
      { phrase: 'soto app', replacement: 'Soto App', appName: 'code.exe' },
    ]);
  });

  it('cancels prior active watch when a new dictation is pasted', async () => {
    let firstPolls = 0;
    let secondPolls = 0;

    scheduleCorrectionWatch(
      {
        pastedText: 'first dictation text here',
        targetAppName: 'notepad.exe',
        pollDelaysMs: [30, 60],
        readFocusedText: async () => {
          firstPolls++;
          return { ok: true, text: 'first dictation text here', processName: 'notepad.exe' };
        },
      },
      () => {}
    );

    const cancelSecond = scheduleCorrectionWatch(
      {
        pastedText: 'second dictation text here',
        targetAppName: 'notepad.exe',
        pollDelaysMs: [20],
        readFocusedText: async () => {
          secondPolls++;
          return { ok: true, text: 'second dictation text here', processName: 'notepad.exe' };
        },
      },
      () => {}
    );

    await new Promise((r) => setTimeout(r, 90));
    cancelSecond();
    assert.equal(firstPolls, 0);
    assert.equal(secondPolls, 1);
  });

  it('stops immediately on password field', async () => {
    let passwordPolls = 0;
    scheduleCorrectionWatch(
      {
        pastedText: 'secret text here',
        targetAppName: 'chrome.exe',
        pollDelaysMs: [10, 30, 60],
        readFocusedText: async () => {
          passwordPolls++;
          return { ok: false, reason: 'password', processName: 'chrome.exe' };
        },
      },
      () => {}
    );

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(passwordPolls, 1);
  });

  it('stops immediately on foreground app change', async () => {
    let appChangePolls = 0;
    scheduleCorrectionWatch(
      {
        pastedText: 'other text here',
        targetAppName: 'chrome.exe',
        pollDelaysMs: [15, 35, 65],
        readFocusedText: async () => {
          appChangePolls++;
          return { ok: true, text: 'other text here', processName: 'slack.exe' };
        },
      },
      () => {}
    );

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(appChangePolls, 1);
  });
});
