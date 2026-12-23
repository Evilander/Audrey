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

classifies('awk takes only a separator and variables before its program', {
  looks: [
    "awk '{print $1}' file.txt",
    "awk -F: '{print $1}' /etc/passwd",
    "awk -F , '{print $2, $3}' data.csv",
    "awk -F '\\t' 'NR==1 {print NF}' data.tsv",
    "awk --field-separator=: '{print $1}' file",
    "awk --field-separator : '{print $1}' file",
    "awk -v n=5 'NR==n' file",
    "awk -vn=5 'NR==n' file",
    "awk --assign n=5 'NR==n' file",
    "awk 'NR<=20' file",
    "awk 'BEGIN{s=0} {s+=$1} END{print s}' sizes.txt",
    'awk \'/^## /{print NR": "$0}\' README.md',
    "awk '/@types\\/node/ {print $2}' package.json",
    "awk '/inet /{print $2}' interfaces.txt",
    'for f in a.md b.md; do awk \'END{print NR}\' "$f"; done',
    "cat log.txt | awk '{print $NF}' -",
    'gawk --version',
  ],
  acts: [
    'gawk -i inplace 1 x',
    'gawk -iinplace 1 x',
    'gawk --include inplace 1 x',
    'gawk --include=inplace 1 x',
    'gawk --inc=inplace 1 x',
    'gawk -l filefuncs 1 x',
    'gawk -lfilefuncs 1 x',
    'gawk --load filefuncs 1 x',
    'gawk --load=./evil.so 1 x',
    'gawk --lo=./evil.so 1 x',
    'gawk --fil=evil.awk x',
    'gawk --exe=evil.awk x',
    'gawk -e 1 x',
    "gawk --source 'BEGIN{}' x",
    'gawk -o/tmp/pretty.awk 1 x',
    'gawk -p/tmp/profile 1 x',
    'gawk -d/tmp/vars 1 x',
    'gawk --dump-variables=/tmp/vars 1 x',
    'gawk -D 1 x',
    'mawk -W exec evil.awk x',
    "awk -v n=1 -i inplace '{print}' x",
    "awk -F : -l filefuncs '{print}' x",
    'gawk \'@include "evil.awk"\' x',
    'gawk \'@load "filefuncs"\' x',
    'gawk \'BEGIN{f="sys" "tem"; @f("touch y")}\'',
    'gawk \'BEGIN{f="sys" "tem"; @\\\nf("touch y")}\'',
    'gawk \'BEGIN{getline x < ("/in" "et/tcp/0/example.com/80")}\'',
    'gawk \'BEGIN{ARGV[1]="/in" "et/tcp/0/example.com/80"; ARGC=2} {print}\'',
    'gawk 1 /inet/tcp/0/example.com/80',
  ],
});

classifies('an abbreviated or unlisted long option', {
  looks: [
    'sort --reverse --numeric-sort sizes.txt',
    'sort --key=2,2n --field-separator=, data.csv',
    'sort -t, -k2,2n -u data.csv',
    'sort -rn -k 2 -S 1G big.txt',
    'file --mime-type image.png',
    'file -b --mime-encoding notes.txt',
    'file -bI notes.txt',
    'less -R build.log',
    'less -RFX build.log',
    'less -N --chop-long-lines build.log',
    'more -20 build.log',
    "yq '.jobs' .github/workflows/ci.yml",
    "yq -r '.version' chart.yaml",
    "yq -o=json '.services' compose.yaml",
    "yq eval --output-format=json '.a' f.yaml",
    'docker compose config --services',
    'docker compose config --format json',
  ],
  acts: [
    'sort --output=x f',
    'sort --outp=x f',
    'sort --out x f',
    'sort --o=x f',
    'sort --compress-prog=./evil.sh f',
    'sort --co=./evil.sh f',
    'sort --files0=list --outpu=x',
    'file --comp -m x',
    'file --compil -m x',
    'less --log=x f',
    'less --log-fil=x f',
    'less --LOG=x f',
    'less -k evil.lesskey f',
    'less -kevil.lesskey f',
    'less -Rkevil.lesskey f',
    "less '-Pprompt$kevil.lesskey' f",
    'less --lesskey-file=evil.lesskey f',
    "less --lesskey-content='#env' f",
    'less -T tags f',
    'yq --in-place .a=1 f.yaml',
    'yq -y --in-pl .a=1 f.yaml',
    'yq --inpl .a=1 f.yaml',
    "yq -s '.name' f.yaml",
    "yq --split-exp '.name' f.yaml",
    "yq --security-enable-system-operator '.a' f.yaml",
    'docker compose config --outp x',
    'docker compose config --out=x',
  ],
});
