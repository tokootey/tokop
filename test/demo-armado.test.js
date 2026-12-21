'use strict';

/* La demo de una sola página trae adentro los archivos que arma scripts/build-demo.js.
   Si el código pide un archivo que no quedó adentro, la demo no deja entrar. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');

test('demo armada: todo archivo que el código pide con require está incluido', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'floty-demo-')), 'demo.html');
  execFileSync(process.execPath, [path.join(root, 'scripts/build-demo.js'), out], { stdio: 'pipe' });
  const html = fs.readFileSync(out, 'utf8');
  fs.rmSync(path.dirname(out), { recursive: true });

  const incluidos = new Set([...html.matchAll(/^"([^"\n]+\.js)": function \(module, exports, require, __filename, __dirname\) \{$/gm)].map((m) => m[1]));
  assert.ok(incluidos.has('src/app.js'), 'no se encontraron los módulos dentro de la demo');

  const faltan = [];
  for (const archivo of incluidos) {
    // En la demo, src/routes/files.js es en realidad scripts/demo/files-demo.js.
    const code = fs.readFileSync(path.join(root, archivo === 'src/routes/files.js' ? 'scripts/demo/files-demo.js' : archivo), 'utf8');
    for (const [, pedido] of code.matchAll(/\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const p = path.posix.join(path.posix.dirname(archivo), pedido);
      if (!incluidos.has(p) && !incluidos.has(`${p}.js`)) faltan.push(`${archivo} pide ${pedido}`);
    }
  }
  assert.deepEqual(faltan, [], 'agregá estos archivos en scripts/build-demo.js');
});
