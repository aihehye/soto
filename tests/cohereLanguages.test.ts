import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error Node's native test runner requires the .ts extension.
import { COHERE_LANGUAGES, getCohereLanguageCode } from '../src/shared/defaults.ts';

test('Cohere language names and saved codes resolve to the server language codes', () => {
  assert.deepEqual(COHERE_LANGUAGES.map(({ code }) => code).sort(), [
    'ar', 'auto', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh',
  ]);
  for (const { code, name } of COHERE_LANGUAGES) {
    assert.equal(getCohereLanguageCode(name), code);
    assert.equal(getCohereLanguageCode(code), code);
  }
  assert.equal(getCohereLanguageCode(' English '), 'en');
  assert.equal(getCohereLanguageCode('Auto'), 'auto');
  assert.equal(getCohereLanguageCode('Hindi'), 'auto');
});
