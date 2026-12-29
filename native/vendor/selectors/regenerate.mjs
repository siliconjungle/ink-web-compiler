// Regenerate from a local Cargo registry download. No network access is needed.
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
if (!process.argv[2]) throw new Error('Pass the path of selectors-0.44.0.crate');
const archive = readFileSync(process.argv[2]);
const hash = 'd6845295259c08120cd6e56c8f4e1ac45b121c9ea348ab7d437dda0cd9917a4a';
if (createHash('sha256').update(archive).digest('hex') !== hash) throw new Error('Unexpected crate checksum');
const tar = (...args) => execFileSync('tar', args, {input: archive, encoding: 'utf8'});
const marker = '    /// Creates a Selector from a vec of Components, specified in parse order. Used in tests.';
const addition = `    /// Build an already validated, non-relative selector in CSS source order.
    /// Ink's CSS compiler supplies components, including explicit combinators.
    /// The ordinary selector builder computes specificity and internal flags.
    pub fn from_components(components: Vec<Component<Impl>>) -> Self {
        let mut builder = SelectorBuilder::default();
        for component in components {
            if let Some(combinator) = component.as_combinator() {
                builder.push_combinator(combinator);
            } else {
                builder.push_simple_selector(component);
            }
        }
        Selector(builder.build(ParseRelative::No))
    }

`;
for (const name of tar('-tzf', '-').trim().split('\n')) {
  const rel = name.replace(/^selectors-0\.44\.0\//, '');
  if (!/\.rs$|^Cargo\.toml$|\.md$/.test(rel)) continue;
  let src = tar('-xzOf', '-', name);
  if (rel === 'parser.rs') {
    if (src.split(marker).length !== 2) throw new Error('Selector constructor marker changed');
    src = src.replace(marker, addition + marker);
  }
  const path = join(root, rel);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, src);
}
