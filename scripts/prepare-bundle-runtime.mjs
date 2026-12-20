// Schreibt nach dem Build runtime.bundle.js und test-runtime.bundle.js neben runtime.js: ohne export
// und import (removeModuleSyntax), ohne sourceMappingURL. So bekommt der Bundler die Runtime
// fertig für den gemeinsamen Scope und braucht dafür kein TypeScript, das der Playground nur bei
// .ts-Dateien lädt. Zeilen und Spalten bleiben gleich, die .map von runtime.js gilt weiter.
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import { removeModuleSyntax } from '../out/runtime/runtime-shaking.js';
import { setTypeScript } from '../out/typescript-module.js';

setTypeScript(ts);
const runtimeFolder = join(import.meta.dirname, '..', 'out', 'runtime');
['runtime', 'test-runtime'].forEach(name => {
	const js = readFileSync(join(runtimeFolder, `${name}.js`), 'utf8');
	const prepared = removeModuleSyntax(js).replace(/\/\/# sourceMappingURL=.*\s*$/, '');
	writeFileSync(join(runtimeFolder, `${name}.bundle.js`), prepared);
});
