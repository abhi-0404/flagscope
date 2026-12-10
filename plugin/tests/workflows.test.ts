import fs from 'node:fs';
import path from 'node:path';

// The CI workflows live at the repo root (.github/) while the plugin is in plugin/. `defaults.run.working-directory: plugin`
// moves every `run` step into plugin/, but `uses` inputs stay repo root relative. These checks resolve the paths the way
// GitHub Actions does and require them to exist on disk.
const repoRoot = path.resolve(__dirname, '../..');
const workflows = path.join(repoRoot, '.github/workflows');
const read = (name: string) => fs.readFileSync(path.join(workflows, name), 'utf8');

/** `defaults.run.working-directory` at the top level of a workflow (no YAML dependency), or '.' when there is none. */
function workflowDefaultDir(text: string): string {
  const m = /^defaults:\r?\n {2}run:\r?\n {4}working-directory: *(\S+)/m.exec(text);
  return m ? m[1] : '.';
}

/** The lines of the step that starts with `- name: <name>`, up to the next step or the end of the steps list. */
function stepBlock(text: string, name: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) {
    throw new Error(`no step ${name}`);
  }
  const indent = lines[start].indexOf('-');
  const body = [lines[start]];
  for (const l of lines.slice(start + 1)) {
    const ind = l.length - l.trimStart().length;
    if (l.trim() !== '' && ind <= indent) {
      break;
    }
    body.push(l);
  }
  return body.join('\n');
}

describe('CI workflows at the repo root', () => {
  it('is-compatible: the module path found by the run step exists and is repo root relative for the action', () => {
    const text = read('is-compatible.yml');
    const step = stepBlock(text, 'Find module.ts or module.tsx');
    const stepDir = /^\s+working-directory: *(\S+)/m.exec(step)?.[1] ?? workflowDefaultDir(text);
    const searched = /find (\S+) -type f/.exec(step)![1];
    // the run step searches from its own working directory: that folder must exist or `find` fails the step
    const fromRoot = path.posix.join(stepDir, searched);
    expect(fs.existsSync(path.join(repoRoot, fromRoot, 'module.ts'))).toBe(true);
    // the action receives the printed path as is and resolves it from the repo root, so it has to start at the root
    expect(path.posix.normalize(searched)).toBe(path.posix.normalize(fromRoot));
    expect(text).toMatch(/module: \$\{\{ steps\.find-module-ts\.outputs\.modulets \}\}/);
  });

  it('points pnpm and the Node cache at files that exist (uses inputs are repo root relative)', () => {
    for (const name of ['ci.yml', 'is-compatible.yml']) {
      const text = read(name);
      const inputs = [...text.matchAll(/^\s+(?:package_json_file|cache-dependency-path): *(\S+)/gm)].map((m) => m[1]);
      expect(inputs.length).toBeGreaterThan(0);
      for (const p of inputs) {
        expect(fs.existsSync(path.join(repoRoot, p))).toBe(true);
      }
    }
  });

  it('runs the gatekeeper tests from the repo root', () => {
    const text = read('ci.yml');
    const job = /\n {2}gatekeeper:\n([\s\S]*?)\n {2}\S/.exec(text)![1];
    expect(job).toMatch(/defaults:\s+run:\s+working-directory: \.\s/);
    const file = /run: node --test (\S+)/.exec(job)![1];
    expect(fs.existsSync(path.join(repoRoot, file))).toBe(true);
  });
});
