/** Purpose: Verify internal visibility and disclosure rendering without a browser.
 * Context: Native Node SSR with TypeScript hooks.
 * Usage: node --test tests/cross-domain-dispatch.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { filterSelectablePartners } from '../src/features/partners/partnerVisibility.ts';
let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}
test('internal partners never appear in selectors',()=>{
  const normal={partnerId:'visible',internalOnly:false};
  assert.deepEqual(filterSelectablePartners([normal,{partnerId:'memory-curator',internalOnly:true}]),[normal]);
});
test('system dispatch is collapsed initially and expands to plain text',async()=>{
  ensureTsxHooks();
  const {initUiI18n}=await import('../src/i18n/index.ts');initUiI18n();
  const {CrossDomainDispatchCard}=await import('../src/features/chat/CrossDomainDispatchCard.tsx');
  const content='<cross_domain_dispatch from_partner="alice" from_conversation="origin" depth="1/2">private body</cross_domain_dispatch>';
  const render=(initialOpen=false)=>renderToStaticMarkup(createElement(CrossDomainDispatchCard,{content,initialOpen}));
  assert.match(render(),/aria-expanded="false"/);assert.match(render(),/alice/);
  assert.match(render(),/mbot-dispatch-card__trigger/);
  assert.doesNotMatch(render(),/cross_domain_dispatch|private body|mbot-msg-system-pill/);
  assert.match(render(true),/private body/);assert.match(render(true),/origin/);
  assert.match(render(true),/mbot-dispatch-card--open/);
  assert.doesNotMatch(render(true),/cross_domain_dispatch/);
  const noMetaHtml=renderToStaticMarkup(createElement(CrossDomainDispatchCard,{content:'<cross_domain_dispatch>bare</cross_domain_dispatch>',initialOpen:true}));
  assert.match(noMetaHtml,/bare/);assert.doesNotMatch(noMetaHtml,/mbot-dispatch-card__meta/);
});
