import { describe, expect, it } from 'vitest';
import { profileShellCommand } from '../dist/src/shell-command.js';

const isReadOnly = command => profileShellCommand(command).readOnly;

function classifies(title, { looks, acts }) {
  describe(title, () => {
    it.each(looks)('looks: %j', command => {
      expect(isReadOnly(command)).toBe(true);
    });
    it.each(acts)('acts: %j', command => {
      expect(isReadOnly(command)).toBe(false);
    });
  });
}

classifies('a parenthesis that opens no subshell', {
  looks: [
    '(cd src && ls)',
    'ls && (cd src; ls) | head',
    'if (ls src); then ls; fi',
    '! (ls src)',
    'for d in a b; do (cd "$d" && git status --short); done',
    '(cd src\n # the sources\n ls)',
    "grep -n 'foo(bar)' src/a.ts",
    'rg "useState\\(" src',
    'find . \\( -name a -o -name b \\) -print',
    "awk '(NR==1){print}' f",
    'ls # (everything)',
  ],
  acts: [
    '[[ a =~ ^(#|b) ]] || rm -rf sub',
    '[[ a =~ (#b) ]] || touch marker',
    '[[ a =~ x(#b) ]] || touch marker',
    '[[ a =~ ( #b) ]] || touch marker',
    '[[ a = (#b) ]] || touch marker',
    "case '#b' in (#b) touch marker;; esac",
    "case '#b' in a) ls;; (#b) touch marker;; esac",
    "case '#b' in\n(#b) touch marker;;\nesac",
    "time case '#b' in a) ls;; (#b) touch marker;; esac",
    'ls *(#x) ; touch marker',
    'ls (#i)f ; touch marker',
    'ls ( #x) ; touch marker',
    'cat f(|#x) ; touch marker',
    "ls *(echo ';rm -rf sub;' c)",
    "ls f(expr ';mkdir made;' x)",
    "ls sub/*(echo ';mkdir made;' c)",
    "ls >&1 (echo ';mkdir made;' c)",
    "ls if (echo ';mkdir made;' c)",
    "ls =(echo ';mkdir made;' c)",
    `cat (${' '.repeat(300)}) { find ./sub "$1"; }; cat -delete`,
    `cat(${' '.repeat(300)}) { git diff "$1"; }; cat --output=out`,
    `(${' '.repeat(300)}) { find ./sub "$1"; } -delete`,
  ],
});

classifies('the word list of a loop in parentheses', {
  looks: ['for o in a b; do ls "$o"; done', 'for o; do ls "$o"; done', 'for o\ndo ls "$o"\ndone'],
  acts: [
    'for o (cat -delete) find ./sub "$o"',
    'for o (cat --output=out) git diff "$o"',
    'for o (cat -oout) sort "$o" f',
    'for o (cat -delete) { find ./sub "$o" }',
    'for o (cat -delete); do find ./sub "$o"; done',
    'select o (cat -delete) find . "$o"',
  ],
});

classifies('a command straight after a condition', {
  looks: [
    'if [[ -n "$x" ]]; then ls; fi',
    'if [[ -d src ]]\nthen ls src\nfi',
    '[[ -f a.md ]] && cat a.md',
    '[ -f a.md ] && cat a.md || ls',
    '[[ -f a.md ]]; ls',
    '! [[ -f a.md ]]',
  ],
  acts: [
    'if [[ -n x ]] rm -rf sub',
    'if [[ -d sub ]] mv sub gone',
    'while [[ ! -f marker ]] touch marker',
    'until [[ -f marker ]] touch marker',
    'if ! [[ -z x ]] touch marker',
    'if [[ -n x ]] && [[ -n y ]] touch marker',
    'for i in 1; do if [[ -n x ]] touch marker; done',
    "if [[ -n ']]' ]] touch marker",
    '[[\nls ]] touch marker',
    'if [ -n x ] touch marker',
    '[ -n x',
    '[[ -n x',
  ],
});

classifies('text that does not end where it seems to', {
  looks: [
    'ls {src,tests}/*.ts',
    'cat {a,b}.md',
    "git stash show 'stash@{0}'",
    "echo '{'",
    'echo a{b',
  ],
  acts: ['echo "a', "echo 'a", "echo $'a", "cat < 'a", 'cat < "a', 'ls | where {Remove-Item x}'],
});
