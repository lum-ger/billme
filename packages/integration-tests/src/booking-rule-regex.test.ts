import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingRuleMatches, ruleRegexError, type BookingRule } from '@billme/finance-intelligence';

/** Booking rules run in the process that also serves the window: a pattern that backtracks for minutes freezes the app. */
const matchTime = (pattern: string, text: string): number => {
  const rule = { flowType: 'any', conditions: [{ field: 'purpose', operator: 'regex', value: pattern }] } as unknown as BookingRule;
  const start = performance.now();
  bookingRuleMatches(rule, { counterparty: '', purpose: text, flowType: 'expense' } as never);
  return performance.now() - start;
};

test('patterns with exponential or cubic backtracking are refused and never run', () => {
  const text = `${'a'.repeat(499)}!`;
  for (const pattern of ['(a+)+$', '((a+))+$', '(a|aa)+$', '(a|a)*$', '((a|b)c?)*$', '(a?){40}a{40}$', '([ab]*)*$', '(\\)|a+)+$', '.*.*.*b', '[a-z]*[a-z]*[a-z]*b', '^.*.*.*.*b']) {
    assert.ok(ruleRegexError(pattern), `${pattern} was accepted`);
    assert.ok(matchTime(pattern, text) < 1000, `${pattern} ran`);
  }
});

test('patterns people write for bank lines stay allowed', () => {
  for (const pattern of ['rechnung.*\\d+', 'RE-?\\d+', '^miete\\s+\\d{2}/\\d{4}$', '(amazon|amzn)', '(amazon|amzn).*mktp', '\\bAWS\\b', '(\\d{4}){2}', '[(+*]', 'telekom.*kd\\.?-?nr.*\\d+', '\\(a+\\)+', '(?:hetzner|ionos)?\\s*server']) {
    assert.equal(ruleRegexError(pattern), undefined, pattern);
    assert.ok(matchTime(pattern, 'Rechnung 4711 '.repeat(40)) < 200, `${pattern} is slow`);
  }
});

test('a pattern that is no regular expression still says why', () => {
  assert.ok(ruleRegexError('(abc'));
  assert.ok(ruleRegexError('a'.repeat(201)));
});
