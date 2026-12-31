// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { readdir, readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

const root = 'deps/azurite/tests/';
const paths = (await readdir(root, { recursive: true }))
  .filter((p) => /\.test\.[jt]s$/.test(p))
  .sort();
const inventory = [];
for (const path of paths) {
  const tree = ts.createSourceFile(
    path,
    await readFile(root + path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const declarations: { line: number; title: string; exclusion?: string }[] =
    [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      /^(?:(it|test)(\.(skip|only))?|\(.*\? it\.skip : it\))$/.test(
        node.expression.getText(tree)
      )
    ) {
      const title = node.arguments[0]?.getText(tree) ?? '';
      const upgrade =
        (path.startsWith('upgrade/') &&
          !path.startsWith('upgrade/vsixLifecycle/suite/')) ||
        (path === 'blob/upgradeRegression.test.ts' &&
          /should upgrade without data loss|legacy contentMD5|persisted null contentMD5/.test(
            title
          )) ||
        (path === 'table/apis/table.entity.query.test.ts' &&
          title.includes('both old and new guids')) ||
        (path === 'table/apis/table.validation.rest.test.ts' &&
          title.includes('legacy out-of-range Edm.Int64'));
      declarations.push({
        line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        title,
        exclusion: upgrade ? 'Azurite upgrade' : undefined,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  inventory.push({ path: 'tests/' + path, declarations });
}
// Generated cases and parameter combinations must be counted by the runner at execution.
await writeFile(
  'build/official-inventory.json',
  JSON.stringify(inventory, null, 2)
);
const declarations = inventory.flatMap((s) => s.declarations);
console.log(
  'Official files:',
  paths.length,
  'static test declarations:',
  declarations.length,
  'upgrade exclusions:',
  declarations.filter((x) => x.exclusion).length
);
