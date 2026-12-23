import { describe, expect, it } from 'vitest';
import { redact } from '../dist/src/redact.js';
import { expectRedacted, expectUntouched } from './setup/redaction.js';

describe('a token beside its id', () => {
  it.each([
    '{"token_id":"tok_1","token":"hunter2x"}',
    '{"token":"hunter2x34ef","token_id":"9"}',
    'token_id=17 token=hunter2x4e5f6071829',
    'token_id: 17\ntoken: hunter2x4e5f6071829304152',
  ])('is redacted in %s', expectRedacted);

  it.each(['{"token_id": 17, "token": "482913"}', '{"token_id": 17, "token": 482913}'])(
    'is redacted as a number in %s',
    line => {
      expect(redact(line).text).not.toContain('482913');
    },
  );
});

describe('a token beside what a language model reports', () => {
  it.each([
    // Too long to be a piece of text.
    '{"logprob":-0.1,"token":"hunter2x4e5f6071829304152"}',
    'logprob=-0.1 token=hunter2x4e5f6071829304152',
    `{"token":"hunter2x","text":"${'word '.repeat(60)}","logprob":-0.1}`,
    // Not on the same line, or not in the same object.
    'logprobs off\ntoken=hunter2x',
    '{"logprob":-0.1}{"token":"hunter2x"}',
    '{"logprob":-0.1},\n{"token":"hunter2x"}',
  ])('is redacted in %s', expectRedacted);

  it('is redacted as a number that is too long for one', () => {
    expect(redact('{"logprob":-0.1,"token": 482913775}').text).not.toContain('482913775');
  });

  it.each([
    '{"token":"Hello","logprob":-0.31}',
    '{\n  "logprob": -0.31,\n  "token": 7785\n}',
    'token: 50256 logprob: -0.2',
  ])('is left in %s', expectUntouched);
});

describe('a token beside a type', () => {
  it.each([
    'registration',
    'identity',
    'integration',
    'internal',
    'registry',
    'command',
    'wordpress',
    'constraint',
  ])('is redacted when a lexer has no type "%s"', type => {
    expectRedacted(`{"type":"${type}","token":"Hunter-x"}`);
  });

  it.each([
    'Punctuator',
    'punctuation',
    'Identifier',
    'JSXIdentifier',
    'StringLiteral',
    'numeric',
    'RegularExpression',
    'whitespace',
    'keyword.control',
    'commaToken',
  ])('is left when a lexer has the type "%s"', type => {
    expectUntouched(`{"type":"${type}","token":"NULL"}`);
  });
});

describe('a token in code', () => {
  it.each([
    'const token = token1;',
    '{ token: token2 }',
    'token = match2',
    'const token = buf2;',
    'token: Uint8Array',
    'token: ERC20',
    'Token: 1234 / 4096',
    'bos token: 50256',
    'Token: 0xA0b8...eB48',
    'token: 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  ])('is left in %s', expectUntouched);

  it.each([
    'token: hunter2',
    'token = hunter2',
    'token=token1hunter2',
    'const token = "hunter2";',
    'X-Token: hunter2',
  ])('is redacted in %s', expectRedacted);

  it('is redacted without spaces, where it can be a value', () => {
    expect(redact('token=match2').text).not.toContain('match2');
  });
});
