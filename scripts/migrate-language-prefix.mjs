// Migriert die Sprachkennung eines mehrzeiligen Texts vor das §: aus `§js` am Zeilenende wird `js§`.
//
// Hintergrund: Die Kennung stand hinter dem öffnenden § und nur im mehrzeiligen Text. Jetzt steht sie
// davor, einzeilig und mehrzeilig (`regex§^a§`). Die alte Form ist danach ein Text ohne schließendes §.
//
// .jul-Dateien stellt das Skript AST-basiert um: Es parst jede Datei mit dem gebauten Parser aus ../out,
// der noch die alte Form kennt, und ersetzt an jedem Text-Literal mit Sprachkennung `§kennung` durch
// `kennung§`. Ein Text, in dem `§js` nur vorkommt, bleibt unberührt. Deshalb läuft das Skript vor dem
// Bau des neuen Parsers.
//
// In .ts, .md und .mdx steht JUL-Code in Strings und Codeblöcken, dort ersetzt das Skript die
// Zeichenfolge `§kennung` vor einem Zeilenende (auch `\n` im String) für die bekannten Kennungen.
//
// Aufruf (mit dem alten Stand in ../out):
//   node scripts/migrate-language-prefix.mjs [--write] <ziel...>
//
// <ziel> sind Dateien oder Verzeichnisse (rekursiv nach *.jul, *.ts, *.md, *.mdx durchsucht, ohne
// node_modules und out). Ohne --write bleiben die Quellen unberührt, ausgegeben wird nur, was sich
// ändern würde. Das Skript ist idempotent.

import { pathToFileURL } from 'url';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { extname, join, resolve } from 'path';

const out = resolve(import.meta.dirname, '../out');
const { parseCode } = await import(pathToFileURL(join(out, 'parser/parser.js')).href);
const { forEachChild } = await import(pathToFileURL(join(out, 'syntax-tree.js')).href);

const extensions = ['.jul', '.ts', '.md', '.mdx'];
const textPattern = /(?<!§)§(html|js|regex|sql)(?=\\n|\r?$)/gm;

const args = process.argv.slice(2);
const write = args.includes('--write');
const targets = args.filter(arg => arg !== '--write');
if (!targets.length) {
	console.error('Aufruf: node scripts/migrate-language-prefix.mjs [--write] <ziel...>');
	process.exit(1);
}

function collectFiles(path) {
	if (statSync(path).isFile()) {
		return extensions.includes(extname(path)) ? [path] : [];
	}
	return readdirSync(path)
		.filter(name => name !== 'node_modules' && name !== 'out' && name !== '.git')
		.flatMap(name => collectFiles(join(path, name)));
}

function collectTexts(expression, texts) {
	if (expression.type === 'text' && expression.language) {
		texts.push(expression);
	}
	forEachChild(expression, child => {
		collectTexts(child, texts);
	});
}

function migrateJul(file, code) {
	const texts = [];
	const parsed = parseCode(code, file);
	parsed.syntax.expressions?.forEach(expression => {
		collectTexts(expression, texts);
	});
	if (!texts.length) {
		return undefined;
	}
	const rows = code.split('\n');
	// Von hinten, damit frühere Spalten derselben Zeile gültig bleiben.
	texts
		.sort((first, second) => second.startRowIndex - first.startRowIndex || second.startColumnIndex - first.startColumnIndex)
		.forEach(text => {
			const rowIndex = text.startRowIndex;
			const row = rows[rowIndex];
			const start = text.startColumnIndex;
			const oldText = `§${text.language}`;
			const end = start + oldText.length;
			if (row.slice(start, end) !== oldText) {
				throw new Error(`${file}:${rowIndex + 1}:${start + 1}: erwartet ${oldText}`);
			}
			rows[rowIndex] = row.slice(0, start) + `${text.language}§` + row.slice(end);
			console.log(`${file}:${rowIndex + 1}: ${rows[rowIndex].trim()}`);
		});
	return { code: rows.join('\n'), count: texts.length };
}

function migrateText(file, code) {
	let count = 0;
	const migrated = code.replace(textPattern, (_match, language) => {
		count++;
		return `${language}§`;
	});
	if (!count) {
		return undefined;
	}
	console.log(`${file}: ${count}`);
	return { code: migrated, count: count };
}

let changedCount = 0;
for (const file of targets.flatMap(collectFiles)) {
	const code = readFileSync(file, 'utf8');
	const result = file.endsWith('.jul')
		? migrateJul(file, code)
		: migrateText(file, code);
	if (!result) {
		continue;
	}
	changedCount += result.count;
	if (write) {
		writeFileSync(file, result.code);
	}
}
console.log(`${changedCount} Texte${write ? ' umgestellt' : ' würden umgestellt, mit --write schreiben'}.`);
