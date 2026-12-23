// A rule denies an action only when AUDREY_RULE_ENFORCEMENT is on. Most of the
// suite tests rules that deny, so the suite turns it on;
// tests/rule-enforcement-default.test.js covers what happens without it.
process.env.AUDREY_RULE_ENFORCEMENT ??= 'on';
