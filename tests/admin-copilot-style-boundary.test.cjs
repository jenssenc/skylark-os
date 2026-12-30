const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const postcss = require('postcss');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
// 退役宿主沿删除前的固定 Git 对象核验原归档与兼容出口。
const legacySourceCommit = '322c9d43cce484296da025404b11e298525029cd';
const read = file => file.startsWith('apps/admin/')
  ? execFileSync('git', ['show', `${legacySourceCommit}:${file}`], { cwd: process.env.AI_ADMIN_HISTORY_ROOT || root, encoding: 'utf8' })
  : fs.readFileSync(path.join(root, file), 'utf8');
function load(file, name) {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(declaration, `missing adapter: ${name}`);
  const source = ts.transpileModule(declaration.getText(ast), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(source, { exports, require, URL, __filename: path.join(root, file) });
  return exports;
}

function checkWorkspaceBoundary() {
  const platform = 'packages/platform-admin/src';
  const assistant = 'packages/rental-core/admin/assistant';
  const base = postcss.parse(read(platform + '/base.css'));
  base.walkRules(rule => assert.doesNotMatch(rule.selector, /[.](?:asp-|copilot-|operator-|ai-operator-)/u,
    'workspace surfaces cannot depend on a particular assistant or its archive'));
  const padding = base.nodes.flatMap(node => node.type === 'atrule' ? node.nodes ?? [] : [node])
    .filter(node => node.type === 'rule' && node.selector === '.app-content')
    .map(node => node.nodes.find(decl => decl.prop === 'padding')?.value);
  assert.deepEqual(padding, [
    'var(--rental-layout-page-top-gap) var(--space-6) var(--space-6)',
    'var(--rental-layout-page-top-gap) var(--space-4) var(--space-4)',
  ], 'ordinary content keeps one top gap at both widths');
  for (const file of ['ai-operator/ai-operator.css', 'ai-operator/archive-adapter.css', 'copilot/copilot.css']) {
    postcss.parse(read(assistant + '/' + file)).walkRules(rule => {
      assert.doesNotMatch(rule.selector, /[.](?:app-(?:workspace|content)|content-canvas|workspace-|rental-|arc-|asp-page-column)|\[data-(?:slot|collapsible|sidebar)\b/u, file);
    });
  }
  for (const file of ['-shell.tsx', '/ai-operator/AiOperatorPage.tsx', '/ai-operator/AiOperatorNavigation.tsx',
    '/ai-operator/AgentWorkbenchChat.tsx', '/ai-operator/NativeOperatorWorkspace.tsx', '/ai-operator/capabilities.ts',
    '/copilot/CopilotProvider.tsx', '/copilot/CopilotLayout.tsx']) {
    assert.doesNotMatch(read(assistant + file), /platform-admin\/source\/|@animate-ui\/|@\/registry\/|asp-page-column|workspace-copilot-entry|rental-sidebar-/u, file);
  }
}

function checkMenuCapture() {
  const file = 'packages/platform-admin/src/components/workspace/WorkspaceContextMenu.tsx';
  const { outputText } = ts.transpileModule(read(file), {
    fileName: file, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require });
  const { ContextMenu } = require('@animate-ui/react/primitives/base-ui/context-menu');
  const record = {}, column = require('react').createElement('main');
  for (const inert of [false, true]) {
    const menu = exports.WorkspaceContextMenu({ children: column, inert, open: true, onOpenChange: () => {},
      label: 'Record', items: [], captureTarget: node => { assert.ok(!inert); return node === record; } });
    const [trigger, portal] = menu.props.children;
    assert.equal(trigger.type, ContextMenu.Trigger);
    assert.equal(portal.type, ContextMenu.Portal);
    assert.equal(trigger.props.children, column, 'keep one live header and body');
    assert.equal(trigger.props.render.props.inert, inert);
    assert.equal(menu.props.open, !inert);
    for (const capture of [trigger.props.onContextMenuCapture, trigger.props.onTouchStartCapture]) {
      for (const target of [record, null]) {
        let stopped = false;
        capture({ target, stopPropagation() { stopped = true; }, preventDefault: () => assert.fail('native menu cancelled') });
        assert.equal(stopped, inert || target !== record, 'only eligible records reach the menu');
      }
    }
  }
}

(async () => {
  checkWorkspaceBoundary();
  checkMenuCapture();
  const file = 'packages/rental-core/admin/assistant/copilot/archive/ai-side-panel/side-panel.css';
  // The archive manifest records LF source bytes; Windows checkouts may use CRLF.
  const source = read(file).replaceAll('\r\n', '\n');
  const manifest = JSON.parse(read('packages/rental-core/admin/assistant/copilot/archive/source-manifest.json'));
  assert.equal(crypto.createHash('sha256').update(source).digest('hex'),
    manifest.find(entry => entry.path === 'ai-side-panel/side-panel.css').sha256);
  const { copilotArchiveStyles } = load('packages/platform-admin/config/copilotArchiveStyles.ts', 'copilotArchiveStyles');
  const { motionPreferenceStyles } = load('packages/platform-admin/config/motionPreferenceAdapter.ts', 'motionPreferenceStyles');
  const result = await postcss([motionPreferenceStyles(), copilotArchiveStyles()])
    .process(source, { from: path.join(root, file) });
  const boundary = ':not(:where([data-admin-content], [data-admin-content] *))';
  let guarded = 0;
  result.root.walkRules(rule => {
    if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) {
      assert.ok(!rule.selector.includes(boundary), 'keyframe offsets stay unchanged');
      return;
    }
    for (const selector of rule.selectors) {
      assert.ok(selector.includes(boundary), `unprotected selector: ${selector}`);
      assert.ok(!/::[\w-]+:not/.test(selector), 'exclude on the originating element, not its pseudo-element');
      guarded++;
    }
  });
  assert.ok(guarded > 100);
  assert.ok(result.css.includes(`.ai-side-panel button${boundary}`));
  assert.ok(result.css.includes(`${boundary}::before`));
  assert.ok(result.css.includes(':where(html[data-reduced-motion="true"])'));
  const declarations = tree => {
    const values = [];
    tree.walkDecls(decl => values.push([decl.prop, decl.value, decl.important]));
    return values;
  };
  assert.deepEqual(declarations(result.root), declarations(postcss.parse(source)),
    'all original declarations, geometry, motion and important flags are retained');
  const legacyFile = 'apps/admin/src/features/copilot/archive/ai-side-panel/side-panel.css';
  const legacySource = read(legacyFile).replaceAll('\r\n', '\n');
  assert.equal(legacySource, source, 'the selected Core keeps the exact original archive content');
  const legacy = await postcss([motionPreferenceStyles(), copilotArchiveStyles()])
    .process(legacySource, { from: path.join(root, legacyFile) });
  assert.equal(legacy.css, result.css, 'old and selected hosts preserve the same guarded selectors');
  const duplicate = await postcss([motionPreferenceStyles(), copilotArchiveStyles(), copilotArchiveStyles()])
    .process(source, { from: path.join(root, file) });
  assert.equal(duplicate.css, result.css, 'the legacy explicit plugin does not apply the boundary twice');
  const unrelated = await postcss([copilotArchiveStyles()])
    .process(source, { from: path.join(root, 'unrelated/side-panel.css') });
  assert.equal(unrelated.css, source, 'the adapter only changes the imported Copilot archive');
  assert.match(read('packages/platform-admin/config/vite.ts'), /postcss: \[motionPreferenceStyles\(\), nativeSidebarStyles\(\), copilotArchiveStyles\(\)\]/);
  assert.match(read('apps/admin/config/copilotArchiveStyles.ts'), /export \{ copilotArchiveStyles \} from "\.\.\/\.\.\/\.\.\/packages\/platform-admin\/config\/copilotArchiveStyles"/);
  for (const host of ['apps/admin', 'apps/rental-admin', 'apps/example-multi-core-admin']) {
    assert.match(read(`${host}/vite.config.ts`), /postcss: \{ plugins: (?:platform\.postcss|\[\.\.\.platform\.postcss, copilotArchiveStyles\(\)\])/);
  }
  assert.match(read('packages/platform-admin/src/components/BusinessShell.tsx'), /className=\{`app-content[^\n]+data-admin-content/);
  assert.match(read('apps/admin/src/components/AppShell.tsx'), /wrapContent=\{column => <CopilotLayout[^>]*>\{column\}<\/CopilotLayout>\}/);
  assert.match(read('packages/rental-core/admin/assistant-shell.tsx'), /wrapContent: column => <CopilotLayout[^>]*>\{column\}<\/CopilotLayout>/);
  console.log(`admin-copilot-style-boundary: ${guarded} selectors isolated; source hash and declarations unchanged (offline CSS contract only)`);
})().catch(error => { console.error(error); process.exitCode = 1; });
