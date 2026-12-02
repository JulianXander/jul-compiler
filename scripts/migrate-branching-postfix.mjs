// Migriert Branchings vom vorangestellten auf das nachgestellte Fragezeichen:
//   ?(x)            ->   x ?
//   ?(a b)          ->   (a b) ?
//   ?()             ->   () ?
//   ?(...xs)        ->   (...xs) ?
//   ?(a = 1)        ->   (a = 1) ?
//   :?(TypeOf(x))   ->   TypeOf(x) :?
// Die Branches bleiben unverändert. Ein einzelnes Argument, das in der Klammer erst in einer neuen
// Zeile beginnt, behält die Klammer.
//
// .jul-Dateien AST-basiert: mit dem ALTEN Parser (--compiler) die Knoten branching und typeBranching
// einsammeln und nur Token und Argumentklammer tauschen. Dateien mit Parserfehlern werden mit Warnung
// übersprungen, damit ist das Skript auch gegen einen zweiten Lauf geschützt.
//
// Andere Dateien (--text, für JUL-Code in TS-Teststrings und Markdown) textbasiert: jedes `?(` bzw.
// `:?(`, vor dem kein Bezeichner steht, die passende Klammer suchen (mit §-Texten und Interpolation)
// und tauschen, wenn dahinter die Zeile endet (echtes Zeilenende, `\n` im String oder Stringende).
// Alles andere wird gemeldet und bleibt stehen. Das Ergebnis ist von Hand durchzusehen.
//
// Gemeldet und nicht migriert wird ein Argument, das als mehrzeilige Aufrufkette endet: Hinter einer
// solchen Kette ist ` ?` verboten, sie gehört erst in eine Variable.
//
// Aufruf:
//   node scripts/migrate-branching-postfix.mjs --compiler <out-mit-altem-parser> [--write] <ziel...>
//   node scripts/migrate-branching-postfix.mjs --text [--write] <datei...>
// Ohne --write wird nur gezählt und gemeldet.

import { pathToFileURL } from 'url';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';

//#region Argumente
const argv = process.argv.slice(2);
const write = argv.includes('--write');
const textMode = argv.includes('--text');
const compilerIndex = argv.indexOf('--compiler');
if (!textMode && compilerIndex < 0) {
	console.error('Fehlt: --compiler <out-mit-altem-parser> oder --text');
	process.exit(1);
}
const targets = argv.filter((arg, index) =>
	!arg.startsWith('--')
	&& (compilerIndex < 0 || index !== compilerIndex + 1));
if (!targets.length) {
	console.error('Keine Ziele angegeben.');
	process.exit(1);
}
//#endregion Argumente

//#region Text
function isRowEnd(text, index) {
	const character = text[index];
	return character === undefined
		|| character === '\n'
		|| character === '\r'
		|| (textMode && (text.startsWith('\\n', index) || character === '\'' || character === '"' || character === '`'));
}

function isWhitespace(text, index) {
	const character = text[index];
	if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
		return 1;
	}
	if (textMode && (text.startsWith('\\n', index) || text.startsWith('\\t', index))) {
		return 2;
	}
	return 0;
}

/**
 * Index der schließenden Klammer zur öffnenden bei openIndex und die Zahl der Elemente auf oberster
 * Ebene. §-Texte werden übersprungen, `§(` darin öffnet eine Interpolation bis zur passenden `)`.
 */
function scanArguments(text, openIndex) {
	/** 'code' | 'text' | 'interpolation' | Klammer */
	const stack = ['('];
	let topLevelItems = 0;
	let inItem = false;
	for (let index = openIndex + 1; index < text.length; index++) {
		const character = text[index];
		const top = stack[stack.length - 1];
		if (top === 'text') {
			if (text.startsWith('§(', index)) {
				stack.push('interpolation');
				index++;
			}
			else if (text.startsWith('§§', index)) {
				index++;
			}
			else if (character === '§') {
				stack.pop();
			}
			continue;
		}
		if (stack.length === 1) {
			const whitespaceLength = isWhitespace(text, index);
			if (whitespaceLength) {
				inItem = false;
				index += whitespaceLength - 1;
				continue;
			}
			if (character !== ')' && !inItem) {
				inItem = true;
				topLevelItems++;
			}
		}
		if (character === '§') {
			stack.push('text');
		}
		else if (character === '(' || character === '[') {
			stack.push(character);
		}
		else if (character === ')' || character === ']') {
			stack.pop();
			if (!stack.length) {
				return { closeIndex: index, topLevelItems };
			}
		}
	}
	return undefined;
}

function lastRowStartsWithChainLink(inner) {
	const rows = inner.split(textMode ? /\n|\\n/ : '\n');
	if (rows.length < 2) {
		return false;
	}
	const last = rows[rows.length - 1].replace(/^(\t|\\t| )+/, '');
	return last.startsWith('.') && !last.startsWith('..');
}

/**
 * Ersetzung für ein Branching, dessen Token bei tokenIndex steht. single: genau ein Argument ohne
 * Spread und ohne Namen.
 */
function rewrite(text, tokenIndex, token, closeIndex, single) {
	const openIndex = tokenIndex + token.length;
	const inner = text.slice(openIndex + 1, closeIndex);
	if (lastRowStartsWithChainLink(inner)) {
		return { error: 'mehrzeilige Aufrufkette vor dem Fragezeichen' };
	}
	if (!isRowEnd(text, closeIndex + 1)) {
		return { error: 'hinter der Argumentklammer endet die Zeile nicht' };
	}
	const keepBrackets = !single || isWhitespace(text, openIndex + 1) > 0;
	const replacement = keepBrackets
		? `(${inner}) ${token}`
		: `${inner} ${token}`;
	return { start: tokenIndex, end: closeIndex + 1, replacement };
}

function applyEdits(text, edits) {
	edits.sort((a, b) => b.start - a.start);
	let result = text;
	for (const edit of edits) {
		result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
	}
	return result;
}

function rowOf(text, index) {
	return text.slice(0, index).split('\n').length;
}
//#endregion Text

//#region AST
const skipKeys = new Set(['parent', 'typeInfo']);

function collectBranchings(root) {
	const branchings = [];
	const seen = new WeakSet();
	(function walk(node) {
		if (!node || typeof node !== 'object' || seen.has(node)) {
			return;
		}
		seen.add(node);
		if (Array.isArray(node)) {
			node.forEach(walk);
			return;
		}
		if (node.type === 'branching' || node.type === 'typeBranching') {
			branchings.push(node);
		}
		for (const key of Object.keys(node)) {
			if (!skipKeys.has(key)) {
				walk(node[key]);
			}
		}
	})(root);
	return branchings;
}

function rowOffsets(text) {
	const offsets = [0];
	for (let index = 0; index < text.length; index++) {
		if (text[index] === '\n') {
			offsets.push(index + 1);
		}
	}
	return offsets;
}

function migrateJulFile(parseCode, filePath, code) {
	const parsed = parseCode(code, filePath);
	if (parsed.syntax.errors.length) {
		return { skipped: true };
	}
	const offsets = rowOffsets(code);
	const edits = [];
	const problems = [];
	for (const branching of collectBranchings(parsed.syntax.expressions)) {
		const token = branching.type === 'branching' ? '?' : ':?';
		const tokenIndex = offsets[branching.startRowIndex] + branching.startColumnIndex;
		const args = branching.args;
		if (code.slice(tokenIndex, tokenIndex + token.length + 1) !== `${token}(` || !args) {
			problems.push(`${filePath}:${branching.startRowIndex + 1} erwartet '${token}('`);
			continue;
		}
		const closeIndex = offsets[args.endRowIndex] + args.endColumnIndex - 1;
		if (code[closeIndex] !== ')') {
			problems.push(`${filePath}:${args.endRowIndex + 1} erwartet ')' am Ende der Argumente`);
			continue;
		}
		const single = args.type === 'list'
			&& args.values.length === 1
			&& args.values[0].type !== 'spread';
		const edit = rewrite(code, tokenIndex, token, closeIndex, single);
		if (edit.error) {
			problems.push(`${filePath}:${branching.startRowIndex + 1} ${edit.error}`);
			continue;
		}
		edits.push(edit);
	}
	return { migrated: applyEdits(code, edits), count: edits.length, problems };
}
//#endregion AST

function migrateTextFile(filePath, code) {
	const edits = [];
	const problems = [];
	const tokenRegex = /:?\?\(/g;
	let match;
	while ((match = tokenRegex.exec(code))) {
		const tokenIndex = match.index;
		const token = match[0].slice(0, -1);
		const before = code[tokenIndex - 1];
		const isEscape = code[tokenIndex - 2] === '\\' && (before === 'n' || before === 't');
		if (before !== undefined && /[\w$?)\]]/.test(before) && !isEscape) {
			continue;
		}
		const scanned = scanArguments(code, tokenIndex + token.length);
		if (!scanned) {
			problems.push(`${filePath}:${rowOf(code, tokenIndex)} keine schließende Klammer`);
			continue;
		}
		const inner = code.slice(tokenIndex + token.length + 1, scanned.closeIndex);
		const single = scanned.topLevelItems === 1
			&& !inner.trimStart().startsWith('...');
		const edit = rewrite(code, tokenIndex, token, scanned.closeIndex, single);
		if (edit.error) {
			problems.push(`${filePath}:${rowOf(code, tokenIndex)} ${edit.error}`);
			continue;
		}
		edits.push(edit);
		tokenRegex.lastIndex = scanned.closeIndex + 1;
	}
	return { migrated: applyEdits(code, edits), count: edits.length, problems };
}

function collectFiles(target, acc = []) {
	if (!statSync(target).isDirectory()) {
		acc.push(resolve(target));
		return acc;
	}
	for (const entry of readdirSync(target)) {
		if (entry === 'node_modules' || entry === 'out' || entry === '.git' || entry === 'build') {
			continue;
		}
		const path = join(target, entry);
		if (statSync(path).isDirectory() || textMode || entry.endsWith('.jul')) {
			collectFiles(path, acc);
		}
	}
	return acc;
}

const parseCode = textMode
	? undefined
	: (await import(pathToFileURL(join(resolve(argv[compilerIndex + 1]), 'parser/parser.js')).href)).parseCode;

let total = 0;
let skipped = 0;
const allProblems = [];
for (const filePath of targets.flatMap(target => collectFiles(target))) {
	const code = readFileSync(filePath, 'utf8');
	const result = textMode
		? migrateTextFile(filePath, code)
		: migrateJulFile(parseCode, filePath, code);
	if (result.skipped) {
		skipped++;
		console.warn(`  WARN Parserfehler, übersprungen: ${filePath}`);
		continue;
	}
	allProblems.push(...result.problems);
	if (!result.count) {
		continue;
	}
	total += result.count;
	console.log(String(result.count).padStart(5), filePath);
	if (write) {
		writeFileSync(filePath, result.migrated, 'utf8');
	}
}
for (const problem of allProblems) {
	console.warn(`  NICHT MIGRIERT ${problem}`);
}
console.log(`\n${total} Branchings | ${skipped} Dateien übersprungen | ${allProblems.length} gemeldet | ${write ? 'GESCHRIEBEN' : 'DRY-RUN'}`);
