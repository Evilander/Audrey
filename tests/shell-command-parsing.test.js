import { describe, expect, it } from 'vitest';
import { profileShellCommand, shellCommandSegments } from '../dist/src/shell-command.js';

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

classifies('where a quote, a comment or a heredoc ends', {
  looks: [
    "grep $'\\t' data.tsv",
    "cut -d $'\\t' -f 2 data.tsv",
    'ls # list \\ everything',
    'ls -la \\\n  src \\\n  tests',
    'grep -n foo \\\n  src/a.ts | \\\n  head -5',
    "cat <<'EOF'\na \\\nb $(rm x)\nEOF",
    'cat <<EOF\nHello $USER, \\\n${HOME}\nEOF',
    "cat <<-'EOF'\n\tindented\n\tEOF\nls",
    'echo "it\'s ${name}"',
    'echo "${x:-none}" "${f%.ts}" "${s:0:7}" "${#a[@]}"',
    'echo $$ $? $!',
  ],
  acts: [
    "echo $'\\'' ; rm x #'",
    "echo a$'\\'' ; rm x #'",
    "echo a$'\\' ; rm x #'",
    'echo ${x:-a;rm y}',
    'echo \\\\\nrm x',
    "echo $$'\\' ; rm x #'",
    'echo "${x#\'"\'}" ; rm y ; echo "\'"',
    'echo ${x- # } ; rm y',
    'ls # foo \\\nrm x',
    '# \\\nrm x',
    'ls # \\\necho "$\\\n(rm x)"',
    "cat <<'EOF'\nfoo\\\nEOF\nrm x\nEOF",
    'cat <<"EOF"\nfoo\\\nEOF\nrm x\nEOF',
    "cat <<'EOF'\nEOF\r\ncat <<'X'\nEOF\nrm x\nX",
    "cat <<'E'OF\nEOF\nrm x\nEOF",
    'cat <<E\\OF\nEOF\nrm x\nE\\OF',
    'ls \\\r\nrm x',
    'echo $\\\n(rm x)',
    'echo "$\\\n(rm x)"',
    'cat <<EOF\n$\\\n(rm x)\nEOF',
  ],
});

classifies('expansions that run or assign', {
  looks: [
    'cat "${dir}/file.txt"',
    'ls "${1:-.}"',
    'grep foo ${files:-README.md}',
    'wc -l < "$f"',
    'cat < input.txt',
    'cat <<< "$x"',
  ],
  acts: [
    ': ${PATH:=/tmp/evil}; grep x f',
    ': "${PAGER=./evil.sh}"; git log',
    'cat <<EOF\n${PAGER:=./evil.sh}\nEOF',
    'echo "${x@P}"',
    'echo "${(e)x}"',
    'echo ${!x}',
    'echo $[a[0]]',
    'echo "$[PATH=5]"',
    'echo $~x',
    'cat < /dev/tcp/example.com/80',
    ': < /dev/udp/example.com/53',
    'cat < "$a/tcp/example.com/80"',
    'cat < "$a$b"',
    'cat 0</dev/tcp/example.com/80',
  ],
});

classifies('an option the text does not show', {
  looks: [
    'sort "$f"',
    'sort -k2 "$dir/$f"',
    'git -C "$repo" log --oneline -5',
    'git log --since="$day" -- "$f"',
    'git show "$sha:src/a.ts"',
    'rg "$pattern" src',
    'rg foo\\.bar src',
    'find "$dir" -name \\*.ts',
    'find . \\( -name a -o -name b \\) -print',
    'sed -n 1,5p "$f"',
    'awk -v n="$n" \'NR==n\' "$f"',
    'awk "{print \\$1}" f',
  ],
  acts: [
    'sort \\-o out f',
    'sort -\\o out f',
    'rg \\--pre=./evil.sh foo',
    'find . -del\\ete',
    'find . -ex\\ec rm {} +',
    'date \\0101',
    'gh api https:\\//example.com/x',
    'sort "${x:--oout}" f',
    'sort "$none-oout" f',
    'sort "${none}-oout" f',
    'rg "$none--pre=./evil.sh" foo',
    'sort "$a${b:--oout}" f',
    'sort "$@"',
    'sort "${args[@]}"',
    'tree "-$x"',
    'git log "--$x=/tmp/x"',
    'less "$none+!id" f',
    'awk "$program" f',
    'awk "$x{print}" f',
    'sed "$script" f',
    'sed -n "/$x/p" f',
    'for p in \'w out\'; do sed "$p" f; done',
    'for p in \'BEGIN{system("rm x")}\'; do awk "$p"; done',
    'for x in \\-oout; do sort "$x" f; done',
  ],
});

classifies('a space that is not one to the shell', {
  looks: [
    'ls missing 2>&1',
    'ls missing 2>& 1 | head',
    'ls missing 2>&1; ls',
    '(ls missing 2>&1)',
    'ls >/dev/null 2>&1\nls',
    'ls\r\ncat f\r\n# done\r\n',
    'grep "\u00a0" f',
  ],
  acts: [
    'echo hi >&\u00a01',
    'echo hi >&1\u00a0foo',
    'echo hi >&\u20281',
    'echo hi >&1\ffoo',
    'echo hi >&\u000b1',
    'printf x >&1\u3000y',
    'echo hi >/dev/null\u00a0x',
    'echo hi >&1\rls',
    'echo hi >&1\r\nls',
    'echo hi >/dev/null\r\nls',
    'echo a\r#b; touch marker',
    'echo a\u00a0#b; touch marker',
    'ls\rrm x',
  ],
});

describe('segments of a command split over lines', () => {
  const verbs = command => shellCommandSegments(command).map(({ words }) => words[0]?.text);

  it('keeps the line after a comment that ends in a backslash', () => {
    expect(verbs('ls # foo \\\nrm x')).toEqual(['ls', 'rm']);
  });

  it("does not read past an escaped quote in $'...'", () => {
    expect(verbs("echo $'\\'' ; rm x #'")).toEqual(['echo', 'rm']);
  });

  it('ends a quoted heredoc at its delimiter after a line ending in a backslash', () => {
    expect(verbs("cat <<'EOF'\nfoo\\\nEOF\nrm x")).toEqual(['cat', 'rm']);
  });

  it('reads on after a "#" that follows a no-break space', () => {
    expect(verbs('echo a\u00a0#$(rm x)')).toEqual(['rm', 'echo']);
  });

  it('still joins a continued command', () => {
    expect(shellCommandSegments('git push \\\n  --force').map(({ words }) => words.length)).toEqual(
      [3],
    );
  });
});
