import { expect } from 'chai';
import { parseCode } from '../parser/parser.js';
import { checkTypes } from '../checker/checker.js';
import { getFileCheckResult } from '../checker/check-result.js';
import { ErrorCode, errorInfos } from '../compiler-errors.js';
import { EmitOptions, functionLiteralToEvaluableJs, getUsedRuntimeNames, jsonValueToJs, SourceMapping, syntaxTreeToJs, syntaxTreeToJsWithMappings } from './emitter.js';
import { forEachChild, ParseFunctionLiteral, ParseSingleDefinition, PositionedExpression } from '../syntax-tree.js';
import { reportAtCaller } from '../test-util.js';
import * as runtime from '../runtime/runtime.js';
import { join, resolve } from 'path';
import typescript from 'typescript';
import { ParsedDocuments } from '../checker/checker.js';
import { emitToJs } from './emit-file.js';
import { createInMemoryHost, loadFile } from './project-loader.js';

/**
 * Die Import-Zeilen am Anfang, welche Namen sie enthalten, prüft der Abschnitt Runtime-Import.
 */
const importLinesRegex = /^(import \{[^}]*\} from '[^']*';\n)*/;

function withoutImports(js: string): string {
	return js.replace(importLinesRegex, '');
}

const expectEmit = reportAtCaller((code: string, result: string) => {
	const parsed = parseCode(code, 'dummy.jul');
	const syntaxTree = parsed.syntax.expressions!;
	const compiled = syntaxTreeToJs(getFileCheckResult(parsed), syntaxTree, '');
	expect(withoutImports(compiled)).to.equal(result);
});

describe('Emitter', () => {
	it('true', () => {
		expectEmit('true', 'export default true');
	});
	it('Any', () => {
		expectEmit('Any', 'export default Any');
	});
	it('String', () => {
		expectEmit('String', 'export default _String');
	});
	// TODO parse comments
	// result: '// Destructuring import\n"a"'
	it('# Destructuring import\n§a§', () => {
		expectEmit('# Destructuring import\n§a§', 'export default `a`');
	});
	it('§12§', () => {
		expectEmit('§12§', 'export default `12`');
	});
	it('12', () => {
		expectEmit('12', 'export default 12');
	});
	it('[1 2]', () => {
		expectEmit('[1 2]', `export default [
	1,
	2,
]`);
	});
	it('someVar = 12', () => {
		expectEmit('someVar = 12', 'export const someVar = 12;');
	});
	it('log()', () => {
		expectEmit('log()', 'export default log()');
	});
	it('log-empty', () => {
		expectEmit('log([])', `export default log(undefined)`);
	});
	it('log(1)', () => {
		expectEmit('log(1)', `export default log(1)`);
	});
	// Eine reine Spread-Argumentliste ist ein List-Spread (der Checker lässt nur eine List zu).
	it('functionCall-spread-only', () => {
		expectEmit('log(...[])', 'export default log(...undefined ?? [])');
	});
	it('1.log()', () => {
		expectEmit('1.log()', 'export default log(1)');
	});
	it('1.log(1)', () => {
		expectEmit('1.log(1)', `export default log(
	1,
	1,
)`);
	});
	// Ohne Check kennt der Emitter keine Parameterliste: Die Werte gehen der Reihe nach an die Funktion.
	it('function-call-named-args', () => {
		expectEmit('log(a = 1)', 'export default log(1)');
	});
	it('text-argument', () => {
		expectEmit('log(§hallo welt§)', 'export default log(`hallo welt`)');
	});
	it('someVar/1/test', () => {
		expectEmit('someVar/1/test', 'export default someVar?.[1 - 1]?.[\'test\']');
	});
	it('functionLiteral', () => {
		expectEmit('(a b) => log(a)', `let $fn1;
export default ($fn1 = (a, b) => {
		return log(a)
	})`);
	});
	it('function-return-type-check', () => {
		expectEmit(`() =>
	a: Integer = 1`, `let $fn1;
export default ($fn1 = () => {
		const a = 1;
		return a;
	})`);
	});
	it('multiline-function-body', () => {
		expectEmit('(a b) =>\n\tlog(a)\n\tlog(b)', `let $fn1;
export default ($fn1 = (a, b) => {
		log(a);
		return log(b)
	})`);
	});
	it('branching', () => {
		expectEmit('_ = 4 ?\n\t(a) => log(a)\n\t(b) => log(b)', `let $branch1, $branch2;
_branch(
	[4],
	_createFunction(
		($branch1 = (a) => {
			return log(a)
		}),
		{singleNames: [{name: 'a'}]},
	),
	_createFunction(
		($branch2 = (b) => {
			return log(b)
		}),
		{singleNames: [{name: 'b'}]},
	),
);`);
	});
	it('[a: String]', () => {
		expectEmit('[a: String]', `export default {
	[_julTypeSymbol]: 'dictionaryLiteral',
	Fields: {'a': _String},
}`);
	});
	it('[a: String b]', () => {
		expectEmit('[a: String b]', `export default {
	[_julTypeSymbol]: 'dictionaryLiteral',
	Fields: {
		'a': _String,
		'b': Any,
	},
}`);
	});
	// Ein Feld, das fehlen darf, trägt das Kennzeichen am Typ des Felds.
	it('[a: String b?: String]', () => {
		expectEmit('[a: String b?: String]', `export default {
	[_julTypeSymbol]: 'dictionaryLiteral',
	Fields: {
		'a': _String,
		'b': _optionalField(_String),
	},
}`);
	});
	// Der gespreadete Typ ist selbst ein Typobjekt, übernommen werden seine Fields.
	it('dictionary-type-spread', () => {
		expectEmit('[...a b: String]', `export default {
	[_julTypeSymbol]: 'dictionaryLiteral',
	Fields: {
		...a.Fields,
		'b': _String,
	},
}`);
	});
	it('[1 ...a ...b]', () => {
		expectEmit('[1 ...a ...b]', `export default [
	1,
	...a ?? [],
	...b ?? [],
]`);
	});
	// Ein Destructuring am Ende ist kein Wert der Datei, also kein export default davor.
	it('(testVar) = import(§./some-file.jul§)', () => {
		const parsed = parseCode('(testVar) = import(§./some-file.jul§)', 'dummy.jul');
		expect(syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '')).to.equal('import {testVar} from \'./some-file.js\';\n');
	});
	it('type-function', () => {
		expectEmit('Any => []', `let $fn1;
export default _createFunction(
	($fn1 = () => {
		return undefined
	}),
	{type: Any},
)`);
	});
	it('empty-type-function', () => {
		expectEmit('Empty => []', `let $fn1;
export default _createFunction(
	($fn1 = () => {
		return undefined
	}),
	{type: Empty},
)`);
	});
});

/**
 * Emittiert nach dem Check, damit der Emitter die typeInfo sieht. Verglichen wird nur der Rumpf
 * der Funktion f: das _createFunction mit den Parametertypen dahinter ist hier nicht Gegenstand
 * und würde jeden Fall aufblähen.
 */
function emitCheckedFunctionBody(code: string, options: EmitOptions = {}): string {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	const checked = parsed.checked!;
	const errors = checked.errors.filter(error => errorInfos[error.code].severity === 'error');
	expect(errors.map(error => error.message)).to.deep.equal([]);
	const compiled = syntaxTreeToJs(parsed.checkResult!, checked.expressions!, '', 'dummy.jul', '', options);
	const functionStart = compiled.indexOf('export const f = (');
	const bodyStart = compiled.indexOf(' => {', functionStart) + ' => {'.length;
	// Mit Parametertypen folgt ein _createFunction, sonst endet f nach dem Arrow.
	const bodyEndWithParams = compiled.indexOf('\n\t}\n\t_createFunction(\n\tf,', bodyStart);
	const bodyEnd = bodyEndWithParams >= 0
		? bodyEndWithParams
		: compiled.indexOf('\n\t};', bodyStart);
	expect(functionStart, 'f fehlt').to.be.greaterThan(-1);
	expect(bodyEnd, 'Ende von f nicht gefunden').to.be.greaterThan(-1);
	return compiled.slice(bodyStart, bodyEnd);
}

const expectBranchingEmit = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code)).to.equal(bodyJs);
});

/** Fälle, in denen die Typen keinen billigeren Test hergeben: dort bleibt der volle Check über _branch */
const expectBranchingFallback = reportAtCaller((code: string) => {
	// Davor höchstens die Deklaration der Namen der branches.
	expect(emitCheckedFunctionBody(code)).to.match(/^\n\t\t(let [^;]*;\n\t\t)?return _branch\(/);
});

describe('Emitter branching mit Typinformation', () => {
	it('Empty gegen komplexen Typ wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] [a: Integer b: Text])) =>
	x ?
		[[a: Integer b: Text]] => 1
	2`, `
		if (x !== undefined) {
			return 1
		}
		return 2`);
	});
	it('verschiedene Laufzeitarten werden mit typeof und Array.isArray unterschieden', () => {
		expectBranchingEmit(`f = (x: Or(Text List(Integer) [name: Text])) =>
	x ?
		[Text] => 1
		[List(Integer)] => 2
	3`, `
		if (typeof x === 'string') {
			return 1
		}
		if (Array.isArray(x)) {
			return 2
		}
		return 3`);
	});
	it('Literal-Kopf wird zu Gleichheitsvergleich', () => {
		expectBranchingEmit(`f = (x: Integer) =>
	x ?
		[1] => 1
	2`, `
		if (x === 1) {
			return 1
		}
		return 2`);
	});
	it('Branch mit Parameter bekommt das Argument direkt', () => {
		expectBranchingEmit(`f = (x: Or([] Text)) =>
	x ?
		(t: Text) => t
	§leer§`, `
		if (x !== undefined) {
			const t = x;
			return t
		}
		return \`leer\``);
	});
	it('erster Branch deckt alles ab: kein Test, keine weiteren Branches', () => {
		expectBranchingEmit(`f = (x: Text) =>
	x ?
		[Text] => 1
	2`, `
		return 1`);
	});
	it('nicht erschöpfend: nach dem letzten Test folgt _noBranchMatched', () => {
		expectBranchingEmit(`f = (x: Or(Text Integer)) =>
	x ?
		[Text] => 1`, `
		if (typeof x === 'string') {
			return 1
		}
		return _noBranchMatched(x);`);
	});
	it('letzter Literal-Branch fängt den Rest: Aufruf ohne Test statt offenem Zweig', () => {
		expectBranchingEmit(`f = (x: Or(§a§ §b§)) =>
	x ?
		[§a§] => 1
		[§b§] => 2`, `
		if (x === 'a') {
			return 1
		}
		return 2`);
	});
	it('Branch, der keinen der noch möglichen Werte fängt, entfällt', () => {
		expectBranchingEmit(`f = (x: Or([] §a§)) =>
	x ?
		[§a§] => 1
		[Text] => 2
	3`, `
		if (x === 'a') {
			return 1
		}
		return 3`);
	});
	it('unterscheidendes Feld wird direkt verglichen', () => {
		expectBranchingEmit(`f = (x: Or([kind: §circle§ radius: Float] [kind: §rect§ width: Float])) =>
	x ?
		[[kind: §circle§ radius: Float]] => 1
	2`, `
		if (x?.['kind'] === 'circle') {
			return 1
		}
		return 2`);
	});
	// position-driver in yugioh: undefined?.['type'] ist undefined, Empty wird also sicher verfehlt
	it('unterscheidendes Feld neben Empty', () => {
		expectBranchingEmit(`f = (x: Or([] [type: §pass§] [type: §attack§ id: Integer])) =>
	x ?
		[[type: §pass§]] => 1
	2`, `
		if (x?.['type'] === 'pass') {
			return 1
		}
		return 2`);
	});
	// blackwing in yugioh: Der Kopf ist eine Union von Records, das Feld wird mit mehreren Werten verglichen
	it('unterscheidendes Feld bei Union von Records als Kopf', () => {
		expectBranchingEmit(`f = (x: Or([type: §a§] [type: §b§ id: Integer] [type: §c§])) =>
	x ?
		[Or([type: §a§] [type: §b§ id: Integer])] => 1
	2`, `
		if (x?.['type'] === 'a' || x?.['type'] === 'b') {
			return 1
		}
		return 2`);
	});
	// scripted-ai in yugioh
	it('unterscheidendes Feld bei Not(Union von Records) neben Empty', () => {
		expectBranchingEmit(`f = (x: Or([] [type: §a§] [type: §b§] [type: §c§])) =>
	x ?
		[Not(Or([type: §a§] [type: §b§]))] => 1
	2`, `
		if (!(x?.['type'] === 'a' || x?.['type'] === 'b')) {
			return 1
		}
		return 2`);
	});
	// CardActionUiEvent in yugioh: Ein Record fasst mehrere Werte des Tag-Felds zusammen.
	it('unterscheidendes Feld mit Union aus Literalen', () => {
		expectBranchingEmit(`f = (x: Or([event: Or(§a§ §b§)] [event: §c§ id: Integer] [event: Or(§d§ §e§)])) =>
	x ?
		[Or([event: Or(§a§ §b§)] [event: §c§ id: Integer])] => 1
	2`, `
		if (x?.['event'] === 'a' || x?.['event'] === 'b' || x?.['event'] === 'c') {
			return 1
		}
		return 2`);
	});
	// Das Glied mit event §b§ oder §c§ liegt nur zum Teil im Kopf, das Feld entscheidet nicht.
	it('Rückfall: Feldwerte eines Glieds nur zum Teil im Kopf', () => {
		expectBranchingFallback(`f = (x: Or([event: §a§] [event: Or(§b§ §c§)])) =>
	x ?
		[Or([event: §a§] [event: §b§])] => 1
	2`);
	});
	// Das Glied mit type §a§ erfüllt den Kopf nicht sicher (id könnte 0 sein), das Feld entscheidet nicht.
	it('Rückfall: Feld gleich, aber Glied nicht ganz im Kopf', () => {
		expectBranchingFallback(`f = (x: Or([] [type: §a§ id: Integer] [type: §b§])) =>
	x ?
		[Or([type: §a§ id: PositiveInteger] [type: §b§])] => 1
	2`);
	});
	// 'abc'?.['length'] ist 3, nicht undefined: Text ist für dieses Feld nicht sicher verfehlt.
	it('Rückfall: Feld length neben Text', () => {
		expectBranchingFallback(`f = (x: Or(Text [length: 3] [length: 4])) =>
	x ?
		[[length: 3]] => 1
	2`);
	});
	// Mitten in einem Ausdruck: branches mit einem einzigen Ausdruck stehen direkt in der ?:-Kette.
	it('branching als Argument eines Aufrufs mit einfachen branches bleibt eine ?:-Kette ohne Arrows', () => {
		expectBranchingEmit(`g = (v: Any) => v
f = (x: Or([] Text)) =>
	g(
		x ?
			[Empty] => 1
			() => 2
	)`, `
		return g(x === undefined
				? 1
				: 2)`);
	});
	// Ein branch mit Parameter-Kopf ist kein einzelner Ausdruck: Das branching wird vor die Anweisung
	// gezogen, als if-Blöcke im benannten Block.
	it('branching als Argument eines Aufrufs mit Parameter-Kopf wird vorgezogen', () => {
		expectBranchingEmit(`g = (v: Any) => v
f = (x: Or([] Text)) =>
	g(
		x ?
			(t: Text) => t
			() => 2
	)`, `
		let _branchingOut0;
		_branching0: {
			if (x !== undefined) {
				const t = x;
				_branchingOut0 = t;
				break _branching0;
			}
			_branchingOut0 = 2;
		}
		return g(_branchingOut0)`);
	});
	// Als Wert einer Definition: if-Blöcke im benannten Block, nur der Catch-all ohne break.
	it('branching als Wert einer Definition wird zu if-Blöcken im benannten Block', () => {
		expectBranchingEmit(`f = (x: Or([] Text)) =>
	y = x ?
		[Empty] => 1
		() => 2
	y`, `
		let y;
		_branching0: {
			if (x === undefined) {
				y = 1;
				break _branching0;
			}
			y = 2;
		}
		return y`);
	});
	// Die Definition ist selbst der letzte Ausdruck und damit der Rückgabewert.
	it('branching als Wert der letzten Definition eines Rumpfs', () => {
		expectBranchingEmit(`f = (x: Or([] Text)) =>
	y = x ?
		[Empty] => 1
		() => 2`, `
		let y;
		_branching0: {
			if (x === undefined) {
				y = 1;
				break _branching0;
			}
			y = 2;
		}
		return y;`);
	});
	// Der innere Catch-all steht im Block des äußeren branch und muss den benannten Block verlassen,
	// der äußere Catch-all nicht.
	it('verschachteltes branching als Wert einer Definition', () => {
		expectBranchingEmit(`f = (x: Or([] Text) n: Integer) =>
	y = x ?
		[Text] =>
			n ?
				[0] => 1
				() => 2
		() => 3
	y.add(1)`, `
		let y;
		_branching0: {
			if (x !== undefined) {
				if (n === 0) {
					y = 1;
					break _branching0;
				}
				y = 2;
				break _branching0;
			}
			y = 3;
		}
		return (y + 1)`);
	});
	it('branching mit Hilfsargument als Wert einer Definition', () => {
		expectBranchingEmit(`g = (y: Or([] Text)) => y
f = (x: Or([] Text)) =>
	r = g(x) ?
		[Text] =>
			z = 1
			z
		() => 2
	r.add(1)`, `
		let r;
		_branching0: {
			const _arg3 = g(x);
			if (_arg3 !== undefined) {
				const z = 1;
				r = z;
				break _branching0;
			}
			r = 2;
		}
		return (r + 1)`);
	});
	it('branching als Ergebnis eines aggregate-Callbacks', () => {
		expectBranchingEmit(`f = (xs: List(Integer)) =>
	xs.aggregate(
		Integer
		0
		(accumulator value) =>
			value ?
				[0] => accumulator
				() => accumulator.add(value)
	)`, `
		const _listValues = xs;
		let _listAccumulator = 0;
		if (!_listValues) {
			return _listAccumulator;
		}
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const accumulator = _listAccumulator;
			const value = _listValues[_listIndex];
			if (value === 0) {
				_listAccumulator = accumulator;
				continue;
			}
			_listAccumulator = _addInteger(accumulator, value);
		}
		return _listAccumulator;`);
	});
	// exists verlässt die Schleife im step selbst, das continue folgt nur im Block.
	it('branching als Ergebnis eines exists-Callbacks', () => {
		expectBranchingEmit(`f = (xs: List(Or([] Text))) =>
	xs.exists(
		(value) =>
			value ?
				[Empty] => false
				() => true
	)`, `
		const _listValues = xs;
		if (!_listValues) {
			return false;
		}
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const value = _listValues[_listIndex];
			if (value === undefined) {
				if (false) {
					return true;
				}
				continue;
			}
			if (true) {
				return true;
			}
		}
		return false;`);
	});
	it('branching als Ergebnis eines filterMap-Callbacks', () => {
		expectBranchingEmit(`f = (xs: List(Integer)) =>
	xs.filterMap(
		(value) =>
			value ?
				[0] => []
				() => value
	)`, `
		const _listValues = xs;
		if (!_listValues) {
			return undefined;
		}
		const _listResult = [];
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const value = _listValues[_listIndex];
			if (value === 0) {
				const _listMapped = undefined;
				if (_listMapped !== undefined) {
					_listResult.push(_listMapped);
				}
				continue;
			}
			const _listMapped = value;
			if (_listMapped !== undefined) {
				_listResult.push(_listMapped);
			}
		}
		return _listResult.length ? _listResult : undefined;`);
	});
	// jul-examples aggregate.jul: Ein berechneter Wert als Kopf heißt "gleich diesem Wert". Sein Typ
	// (hier GreaterInteger(1)) beschreibt nur, welche Werte er haben kann, ein Test darauf wäre falsch.
	it('Rückfall: Kopf ist ein berechneter Wert mit Grenztyp', () => {
		expectBranchingFallback(`f = (values: List(Integer) index: PositiveInteger) =>
	index ?
		[values.length().add(1)] => 0
	1`);
	});
	it('Rückfall: Kopf ist ein Wert, dessen Typ eine Union von Literalen ist', () => {
		expectBranchingFallback(`f = (a: Or(1 2) x: Integer) =>
	x ?
		[a] => 0
	1`);
	});
	// Not eines berechneten Werts schließt nur diesen einen Wert aus, nicht seinen ganzen Typ.
	it('Rückfall: Not eines berechneten Werts mit Grenztyp', () => {
		expectBranchingFallback(`f = (values: List(Integer) x: PositiveInteger) =>
	x ?
		(y: Not(values.length().add(1))) => 1
	0`);
	});
	it('Argument ohne Referenz wird genau einmal ausgewertet', () => {
		expectBranchingEmit(`g = (y: Or([] Text)) => y
f = (x: Or([] Text)) =>
	g(x) ?
		[Text] => 1
	2`, `
		const _arg3 = g(x);
		if (_arg3 !== undefined) {
			return 1
		}
		return 2`);
	});
	it('Rückfall: Any in einem Glied, die Teilmengenprüfung wäre dort permissiv', () => {
		expectBranchingFallback(`f = (x: Or([] [a: Any])) =>
	x ?
		[[a: Integer]] => 1
	2`);
	});
	// getCount in der core-lib: Für Empty gegen eine Liste reicht der Vergleich mit undefined, die
	// Elemente unter Any spielen dafür keine Rolle.
	it('Empty gegen Liste mit Any wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] List(Any))) =>
	x ?
		[Empty] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('Rückfall: Liste mit Any gegen Liste mit engerem Elementtyp', () => {
		expectBranchingFallback(`f = (x: Or(Text List(Any))) =>
	x ?
		[List(Integer)] => 1
	2`);
	});
	// scenario-driver in yugioh: ein optionaler Index mit Obergrenze
	it('Empty gegen And mit Not wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] And(PositiveInteger Not(GreaterInteger(5))))) =>
	x ?
		[Empty] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	// Float und Integer teilen die Laufzeitart number, der Vergleich träfe auch 2.5f
	it('Rückfall: Grenze gegen And mit Float', () => {
		expectBranchingFallback(`f = (x: Or(Text And(Float Not(0.5f)))) =>
	x ?
		[GreaterInteger(1)] => 1
	2`);
	});
	// Ob ein beliebiger Integer gerade ist, entscheidet erst die Laufzeit. Ein Array-Test allein
	// würde [1 3] in den ersten branch schicken.
	it('Rückfall: Prädikat im Elementtyp, die Teilmenge ist unbekannt', () => {
		expectBranchingFallback(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (x: Or(Text List(Integer))) =>
	x ?
		[List(isEven)] => 1
	2`);
	});
	it('Rückfall: untypisiertes Argument', () => {
		expectBranchingFallback(`f = (x) =>
	x ?
		[Integer] => 1
	2`);
	});
	it('Rückfall: zwei Argumente', () => {
		expectBranchingFallback(`f = (x: Integer y: Integer) =>
	(x y) ?
		[1 Integer] => 1
	2`);
	});
	// Ein Schlüssel ist ein Text, die Quelle des KeyOf spielt für die Laufzeitart keine Rolle.
	it('KeyOf gegen Empty wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (d: Dictionary(Integer) key: Or([] KeyOf(d))) =>
	key ?
		[Empty] => 1
	2`, `
		if (key === undefined) {
			return 1
		}
		return 2`);
	});
	// Eine Länge ist eine positive ganze Zahl.
	it('LengthOf gegen Literal wird zu Gleichheitsvergleich', () => {
		expectBranchingEmit(`f = (values: List(Integer)) =>
	values.length() ?
		[1] => 1
	2`, `
		const _arg2 = length(values);
		if (_arg2 === 1) {
			return 1
		}
		return 2`);
	});
	it('Rückfall: komplexe Typen, die sich nur tief in der Struktur unterscheiden', () => {
		expectBranchingFallback(`f = (x: Or(List(Integer) List(Or(Integer Text)))) =>
	x ?
		[List(Integer)] => 1
	2`);
	});
	// bound (PositiveInteger = GreaterInteger(0)) hat als Laufzeitart bigint bzw. number. Ein Feld mit bound
	// macht den Record nicht unbestimmbar: gefragt ist nur, welcher der möglichen Fälle vorliegt.
	it('bound im Record: Error gegen Record mit PositiveInteger-Feld wird zu instanceof', () => {
		expectBranchingEmit(`f = (x: Or(Error [a: PositiveInteger])) =>
	x ?
		[Error] => 1
	2`, `
		if (x instanceof Error) {
			return 1
		}
		return 2`);
	});
	it('bound im Record: Empty gegen Record mit PositiveInteger-Feld wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] [a: PositiveInteger])) =>
	x ?
		[Empty] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('bound im Record: Kopf mit dem Record-Typ wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] [a: PositiveInteger])) =>
	x ?
		[[a: PositiveInteger]] => 1
	2`, `
		if (x !== undefined) {
			return 1
		}
		return 2`);
	});
	it('bound im Record: unterscheidendes Feld wird direkt verglichen', () => {
		expectBranchingEmit(`f = (x: Or([kind: §a§ id: PositiveInteger] [kind: §b§ id: PositiveInteger])) =>
	x ?
		[[kind: §a§ id: PositiveInteger]] => 1
	2`, `
		if (x?.['kind'] === 'a') {
			return 1
		}
		return 2`);
	});
	it('bound als Glied: Text gegen PositiveInteger wird zu typeof', () => {
		expectBranchingEmit(`f = (x: Or(Text PositiveInteger)) =>
	x ?
		[Text] => 1
	2`, `
		if (typeof x === 'string') {
			return 1
		}
		return 2`);
	});
	it('bound als Glied: Kopf PositiveInteger auf Or([] PositiveInteger) wird zu undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] PositiveInteger)) =>
	x ?
		[PositiveInteger] => 1
	2`, `
		if (x !== undefined) {
			return 1
		}
		return 2`);
	});
	it('bound im Record: Record mit PositiveInteger-Feld ist Teilmenge von Record mit Integer-Feld', () => {
		expectBranchingEmit(`f = (x: Or(Text [a: PositiveInteger])) =>
	x ?
		[[a: Integer]] => 1
	2`, `
		if (typeof x !== 'string') {
			return 1
		}
		return 2`);
	});
	it('Rückfall: Record mit Integer-Feld ist keine Teilmenge von Record mit PositiveInteger-Feld', () => {
		expectBranchingFallback(`f = (x: Or(Text [a: Integer])) =>
	x ?
		[[a: PositiveInteger]] => 1
	2`);
	});
	// Integer und PositiveInteger haben dieselbe Laufzeitart, die Grenze entscheidet der Vergleich.
	it('Kopf PositiveInteger auf Integer wird zu Vergleich', () => {
		expectBranchingEmit(`f = (x: Integer) =>
	x ?
		[PositiveInteger] => 1
	2`, `
		if (x > 0) {
			return 1
		}
		return 2`);
	});
	it('Kopf PositiveInteger auf Or([] Integer): erst typeof, dann Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] Integer)) =>
	x ?
		[PositiveInteger] => 1
	2`, `
		if (((typeof x === 'number' || typeof x === 'bigint') && x > 0)) {
			return 1
		}
		return 2`);
	});
	it('Rückfall: bound in einem Glied mit Any bleibt unbrauchbar', () => {
		expectBranchingFallback(`f = (x: Or([] [a: PositiveInteger b: Any])) =>
	x ?
		[[a: PositiveInteger b: Integer]] => 1
	2`);
	});
	// Literaltypen sind Einzelwerte: Ein Literal, das nicht zum Kopf gehört, ist sicher verfehlt, auch bei gleicher Laufzeitart.
	it('Kopf mit Union von Text-Literalen wird zu Gleichheitsvergleichen', () => {
		expectBranchingEmit(`Phase = Or(§draw§ §standby§ §main1§ §battle§ §main2§ §end§)
f = (x: Phase) =>
	x ?
		[Or(§draw§ §standby§)] => 1
		[Or(§main1§ §main2§)] => 2
		[Or(§battle§)] => 3
	4`, `
		if (x === 'draw' || x === 'standby') {
			return 1
		}
		if (x === 'main1' || x === 'main2') {
			return 2
		}
		if (x === 'battle') {
			return 3
		}
		return 4`);
	});
	it('Kopf mit Union von Integer-Literalen und Empty wird zu Gleichheitsvergleichen', () => {
		expectBranchingEmit(`f = (x: Or([] 1 2 3 4 5 6 7 8)) =>
	x ?
		[Or([] 1 2 3 4)] => 0
		[Or(5 6)] => 1
	2`, `
		if (x === undefined || x === 1 || x === 2 || x === 3 || x === 4) {
			return 0
		}
		if (x === 5 || x === 6) {
			return 1
		}
		return 2`);
	});
	it('Kopf mit Union von Literalen: Glieder außerhalb des Kopfs entfallen', () => {
		expectBranchingEmit(`f = (x: Or(§a§ §b§ §c§)) =>
	x ?
		[Or(§a§ §z§)] => 1
	2`, `
		if (x === 'a') {
			return 1
		}
		return 2`);
	});
	// Der Test nach Laufzeitart greift zuerst: a und b sind die einzigen Texte im Typ.
	it('Kopf mit Union von Literalen, Argument mit anderer Laufzeitart: typeof reicht', () => {
		expectBranchingEmit(`f = (x: Or(§a§ §b§ Integer)) =>
	x ?
		[Or(§a§ §b§)] => 1
	2`, `
		if (typeof x === 'string') {
			return 1
		}
		return 2`);
	});
	// Text wird nur zum Teil gefangen. Der Vergleich mit den Werten ist trotzdem für jeden Wert exakt.
	it('Kopf mit Union von Literalen, Argument mit Text: Vergleich mit den Werten', () => {
		expectBranchingEmit(`f = (x: Or(Text Integer)) =>
	x ?
		[Or(§a§ §b§)] => 1
	2`, `
		if (x === 'a' || x === 'b') {
			return 1
		}
		return 2`);
	});
	it('Kopf mit Union von Literalen, Argument mit Integer: Vergleich mit den Werten', () => {
		expectBranchingEmit(`f = (x: Or([] Integer)) =>
	x ?
		[Or(1 2)] => 1
	2`, `
		if (x === 1 || x === 2) {
			return 1
		}
		return 2`);
	});
	// scenario-driver in yugioh: Nach dem Not-branch bleibt der ganze Integer-Bereich möglich, nicht nur
	// was der Kopf ganz fängt.
	it('Not(Union von Literalen) auf einen Integer-Bereich', () => {
		expectBranchingEmit(`f = (x: And(PositiveInteger Not(GreaterInteger(8)))) =>
	x ?
		[Not(Or(1 2 3 4 5))] => 1
	2`, `
		if (!(x === 1 || x === 2 || x === 3 || x === 4 || x === 5)) {
			return 1
		}
		return 2`);
	});
	it('Kopf GreaterInteger mit Literal-Grenze auf Integer wird zu Vergleich', () => {
		expectBranchingEmit(`f = (x: Integer) =>
	x ?
		[GreaterInteger(1)] => 1
	2`, `
		if (x > 1) {
			return 1
		}
		return 2`);
	});
	it('Kopf LessInteger mit Literal-Grenze auf Integer wird zu Vergleich', () => {
		expectBranchingEmit(`f = (x: Integer) =>
	x ?
		[LessInteger(1)] => 1
	2`, `
		if (x < 1) {
			return 1
		}
		return 2`);
	});
	it('Kopf mit Grenze, Argument mit anderer Laufzeitart: erst typeof, dann Vergleich', () => {
		expectBranchingEmit(`f = (x: Or(Text Integer)) =>
	x ?
		[GreaterInteger(1)] => 1
	2`, `
		if (((typeof x === 'number' || typeof x === 'bigint') && x > 1)) {
			return 1
		}
		return 2`);
	});
	it('Kopf mit Grenze, die das Argument statisch erfüllt: kein Test', () => {
		expectBranchingEmit(`f = (x: GreaterInteger(5)) =>
	x ?
		[GreaterInteger(1)] => 1
	2`, `
		return 1`);
	});
	it('Rückfall: Kopf mit Grenze, die erst zur Laufzeit feststeht', () => {
		expectBranchingFallback(`f = (x: Integer count: Integer) =>
	x ?
		[GreaterInteger(count)] => 1
	2`);
	});
	it('Kopf Not(Integer) auf Or([] PositiveInteger) wird zum undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] PositiveInteger)) =>
	x ?
		[Not(Integer)] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('Kopf Not(Liste) auf Or([] List(Integer)) wird zum undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] List(Integer))) =>
	x ?
		[Not(List(Integer))] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('Kopf Not(Literal) wird zum verneinten Gleichheitsvergleich', () => {
		expectBranchingEmit(`f = (x: Or(§up§ §down§)) =>
	x ?
		[Not(§up§)] => 1
	2`, `
		if (!(x === 'up')) {
			return 1
		}
		return 2`);
	});
	it('Kopf Not(Union von Literalen) auf Or([] 1 2) wird zum undefined-Vergleich', () => {
		expectBranchingEmit(`f = (x: Or([] 1 2)) =>
	x ?
		[Not(Or(1 2))] => 1
	2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('Kopf Not(Record) mit unterscheidendem Feld wird zum verneinten Feldvergleich', () => {
		expectBranchingEmit(`f = (x: Or([kind: §circle§ radius: Float] [kind: §rect§ width: Float])) =>
	x ?
		[Not([kind: §circle§ radius: Float])] => 1
	2`, `
		if (!(x?.['kind'] === 'circle')) {
			return 1
		}
		return 2`);
	});
	it('nach Kopf Not(Text) bleibt Text: der folgende Text-Branch braucht keinen Test, kein _noBranchMatched', () => {
		expectBranchingEmit(`f = (x: Or([] Text)) =>
	x ?
		[Not(Text)] => 1
		[Text] => 2`, `
		if (x === undefined) {
			return 1
		}
		return 2`);
	});
	it('Rückfall: Kopf Not mit Grenze, die erst zur Laufzeit feststeht', () => {
		expectBranchingFallback(`f = (x: Integer count: Integer) =>
	x ?
		[Not(GreaterInteger(count))] => 1
	2`);
	});
});

const expectCallEmit = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code)).to.equal(bodyJs);
});

describe('Emitter Integer-Arithmetik mit Typinformation', () => {
	it('Literal im sicheren Bereich wird number, darüber bigint', () => {
		expectCallEmit(`f = (a: Integer) => add(a 9007199254740991 9007199254740992 -9007199254740992)`, `
		return _addInteger(_addInteger(_addInteger(a, 9007199254740991), 9007199254740992n), -9007199254740992n)`);
	});
	it('add mit zwei Integer wird zum Integer-Helfer', () => {
		expectCallEmit(`f = (a: Integer b: Integer) => add(a b)`, `
		return _addInteger(a, b)`);
	});
	it('Präfix-Form mit Literal', () => {
		expectCallEmit(`f = (a: PositiveInteger) => a.add(1)`, `
		return _addInteger(a, 1)`);
	});
	it('subtract mit negativem Literal', () => {
		expectCallEmit(`f = (a: Integer) => a.subtract(-1)`, `
		return _subtractInteger(a, -1)`);
	});
	it('verschachtelt und variadisch', () => {
		expectCallEmit(`f = (a: Integer b: Integer c: Integer) => multiply(add(a b c) 2)`, `
		return _multiplyInteger(_addInteger(_addInteger(a, b), c), 2)`);
	});
	it('Rückfall: Rational-Operand bleibt beim Runtime-Aufruf', () => {
		expect(emitCheckedFunctionBody(`f = (a: Integer b: Rational) => add(a b)`)).to.contain('add(');
	});
	it('Rückfall: Any-Operand bleibt beim Runtime-Aufruf', () => {
		expect(emitCheckedFunctionBody(`f = (a: Integer b) => add(a b)`)).to.contain('add(');
	});
	it('Rückfall: Spread bleibt beim Runtime-Aufruf', () => {
		expect(emitCheckedFunctionBody(`f = (a: List(Integer)) => add(...a)`)).to.contain('add(');
	});
});

describe('Emitter Integer-Arithmetik mit bekanntem Bereich', () => {
	it('beide Operanden und Ergebnis im sicheren Bereich: JS-Operator ohne Prüfung', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(-1) LessInteger(100)) b: And(GreaterInteger(-1) LessInteger(100))) => add(a b)`, `
		return (a + b)`);
	});
	it('subtract und Literal-Operand ohne Klammern', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(0) LessInteger(100))) => a.subtract(1)`, `
		return (a - 1)`);
	});
	it('variadisch: jeder Schritt im sicheren Bereich', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(0) LessInteger(100)) b: And(GreaterInteger(0) LessInteger(100))) => add(a b 1)`, `
		return ((a + b) + 1)`);
	});
	it('Ergebnis genau an der Grenze 2^53 - 1: JS-Operator', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(0) LessInteger(9007199254740991))) => a.add(1)`, `
		return (a + 1)`);
	});
	it('Ergebnis kann den sicheren Bereich verlassen: Helfer', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(0) LessInteger(9007199254740992))) => a.add(1)`, `
		return _addInteger(a, 1)`);
	});
	it('Bereich nur einseitig bekannt: Helfer', () => {
		expectCallEmit(`f = (a: PositiveInteger b: And(GreaterInteger(0) LessInteger(100))) => add(a b)`, `
		return _addInteger(a, b)`);
	});
	it('multiply mit nichtnegativen Faktoren ohne Korrektur', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(-1) LessInteger(100))) => a.multiply(3)`, `
		return (a * 3)`);
	});
	it('multiply mit möglichem -0 bekommt + 0', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(-1) LessInteger(100))) => a.multiply(-3)`, `
		return (a * -3 + 0)`);
	});
	it('multiply mit offenem Faktor: Helfer', () => {
		expectCallEmit(`f = (a: And(GreaterInteger(-1) LessInteger(100)) b: Integer) => multiply(a b)`, `
		return _multiplyInteger(a, b)`);
	});
	it('Index im Callback ist durch die Länge beschränkt', () => {
		expect(emitCheckedFunctionBody(`f = (values: List(Text)) => values.map((value index) => index.add(1))`)).to.contain('(index + 1)');
	});
	it('Länge minus 1 ohne Prüfung', () => {
		expect(emitCheckedFunctionBody(`f = (values: List(Text)) => values.length().subtract(1)`)).to.contain(' - 1)');
	});
});

describe('Emitter benannte Argumente mit Typinformation', () => {
	it('gleiche Reihenfolge wird zum positionalen Aufruf', () => {
		expectCallEmit(`g = (a: Integer b: Integer) => a
f = (x: Integer) =>
	g(a = x b = 1)`, `
		return g(
			x,
			1,
		)`);
	});
	it('fehlender letzter Parameter entfällt', () => {
		expectCallEmit(`g = (a: Integer b: Or([] Integer)) => a
f = (x: Integer) =>
	g(a = x)`, `
		return g(x)`);
	});
	it('fehlender Parameter in der Mitte wird undefined', () => {
		expectCallEmit(`g = (a: Or([] Integer) b: Integer) => b
f = (x: Integer) =>
	g(b = x)`, `
		return g(
			undefined,
			x,
		)`);
	});
	it('prefixArgument geht an den ersten Parameter', () => {
		expectCallEmit(`g = (a: Integer b: Integer) => a
f = (x: Integer) =>
	x.g(b = 1)`, `
		return g(
			x,
			1,
		)`);
	});
	it('überzähliges nicht-triviales Argument wird trotzdem ausgewertet', () => {
		expectCallEmit(`h = (y: Integer) => y
g = (a: Integer) => a
f = (x: Integer) =>
	g(a = x c = h(x))`, `
		return ((_arg0, _arg1) => g(_arg0))(
			x,
			h(x),
		)`);
	});
	// Der eigene Typ steht beim rekursiven Aufruf noch nicht fest (Any): Die Namen kommen vom Literal.
	it('rekursiver Aufruf mit Namen wird positional', () => {
		expectCallEmit(`f = (n: Integer acc: Integer) =>
	n ?
		[0] => acc
	f(n = subtract(n 1) acc = add(acc n))`, `
		if (n === 0) {
			return acc
		}
		return f(
			_subtractInteger(n, 1),
			_addInteger(acc, n),
		)`);
	});
	// Ohne bekannte Parameterliste (Any, JUL5011) gehen die Werte der Reihe nach, die Namen entfallen.
	it('Aufruf eines Any-Werts mit Namen wird positional in geschriebener Reihenfolge', () => {
		expectCallEmit(`f = (g: Any) =>
	g(a = 1 b = 2)`, `
		return g(
			1,
			2,
		)`);
	});
	it('Builtin wird direkt aufgerufen', () => {
		expectCallEmit(`f = (x: Integer) =>
	modulo(dividend = x divisor = 3)`, `
		return modulo(
			x,
			3,
		)`);
	});
	it('funktionswertiger Parameter wird direkt aufgerufen', () => {
		expectCallEmit(`f = (g: (a: Integer) -> Integer) =>
	g(a = 1)`, `
		return g(1)`);
	});
	it('Funktion mit Typ-Kopf bekommt die Argumente in Parameterreihenfolge, sie liest sie nicht', () => {
		expectCallEmit(`MyType = [a: Integer b: Integer]
typeFunction = MyType => 1
f = () =>
	typeFunction(a = 1 b = 2)`, `
		return typeFunction(
			1,
			2,
		)`);
	});
	it('List-Spread in der Argumentliste ist ein JS-Spread', () => {
		expectCallEmit(`g = (a: Integer b: Integer) => a
f = (values: [Integer Integer]) =>
	g(...values)`, `
		return g(...values ?? [])`);
	});
});

/** Der Rumpf von f mit der Prüfung von assume wie unter jul test */
const expectAssumeEmit = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code, { checkAssertions: true })).to.equal(bodyJs);
});

/** Fälle, in denen assume auch unter jul test nur der Wert bleibt */
const expectAssumeUnchecked = reportAtCaller((code: string, valueJs: string) => {
	expect(emitCheckedFunctionBody(code, { checkAssertions: true })).to.equal(`
		return ${valueJs}`);
});

describe('Emitter assume', () => {
	it('ohne checkAssertions nur der Wert', () => {
		expect(emitCheckedFunctionBody('f = (a: Or([] Integer)) => assume(a Integer)')).to.equal(`
		return a`);
	});
	it('Empty gegen den behaupteten Typ wird zum undefined-Vergleich', () => {
		expectAssumeEmit('f = (a: Or([] Integer)) => assume(a Integer)', `
		return _checkAssumeTest(
			a,
			(_v) => _v !== undefined,
			'dummy.jul',
			1,
			28,
			'Integer',
		)`);
	});
	it('Präfixform wie Listenform', () => {
		expectAssumeEmit('f = (a: Or([] Integer)) => a.assume(Integer)', `
		return _checkAssumeTest(
			a,
			(_v) => _v !== undefined,
			'dummy.jul',
			1,
			28,
			'Integer',
		)`);
	});
	it('Literal-Union wird zum Vergleich mit den Werten', () => {
		expectAssumeEmit('f = (a: Or(1 2 3)) => assume(a Or(1 2))', `
		return _checkAssumeTest(
			a,
			(_v) => _v === 1 || _v === 2,
			'dummy.jul',
			1,
			23,
			'Or(1 2)',
		)`);
	});
	it('Tagged Union wird zum Feldvergleich', () => {
		expectAssumeEmit('f = (a: Or([kind: §a§ x: Integer] [kind: §b§ y: Text])) => assume(a [kind: §a§ x: Integer])', `
		return _checkAssumeTest(
			a,
			(_v) => _v?.['kind'] === 'a',
			'dummy.jul',
			1,
			60,
			'[ kind: §a§ x: Integer ]',
		)`);
	});
	it('Any als Wert wird voll geprüft', () => {
		expectAssumeEmit('f = (a: Any) => assume(a Integer)', `
		return _checkAssume(
			a,
			Integer,
			'dummy.jul',
			1,
			17,
			'Integer',
		)`);
	});
	it('bewiesener Typ wird nicht geprüft', () => {
		expectAssumeUnchecked('f = (a: Integer) => assume(a Integer)', 'a');
	});
	it('verbreitertes Literal wird nicht geprüft', () => {
		expectAssumeUnchecked('f = () => assume(5 Integer)', '5');
	});
	it('Zieltyp Any wird nicht geprüft', () => {
		expectAssumeUnchecked('f = (a: Integer) => assume(a Any)', 'a');
	});
	// Das Ziel ist ein berechneter Wert: geprüft wird die Gleichheit mit ihm, nicht sein Typ
	// GreaterInteger(1) (Jul-Fund 96 in yugioh).
	it('berechneter Wert als Ziel wird voll geprüft', () => {
		const body = emitCheckedFunctionBody('f = (values: List(Integer) x: PositiveInteger) => assume(x values.length().add(1))', { checkAssertions: true });
		expect(body).to.not.contain('_v > 1');
		expect(body).to.contain('_checkAssume(');
	});
	// Der emittierte Ausdruck TypeOf(values)/ElementType wäre zur Laufzeit kein Typwert.
	it('Zieltyp abhängig vom Parameter wird nicht geprüft', () => {
		expectAssumeUnchecked('f = (values: List(Any)) => assume(1 TypeOf(values)/ElementType)', '1');
	});
	// Auch außerhalb von *.test.jul: geprüft wird jede Datei, die ein Test lädt.
	it('der Helfer kommt in den Runtime-Import einer Nicht-Testdatei', () => {
		const parsed = parseCode('f = (a: Any) => assume(a Integer)', 'dummy.jul');
		checkTypes(parsed, {});
		const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, './runtime.js', 'dummy.jul', '', { checkAssertions: true });
		expect(compiled).to.match(/^import \{[^}]*\b_checkAssume\b[^}]*\} from '\.\/runtime\.js';/);
	});
});


/** Der Rumpf von f mit der Prüfung von assert wie unter jul test */
const expectAssertEmit = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code, { checkAssertions: true })).to.equal(bodyJs);
});

/** Der Rumpf von f im normalen Build, ohne checkAssertions */
const expectAssertRemoved = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code)).to.equal(bodyJs);
});

describe('Emitter assert', () => {
	it('ohne checkAssertions fällt die Zeile samt Argumenten weg', () => {
		expectAssertRemoved(`f = (a: Integer) =>
	assert(§positiv§ greaterInteger(a 0))
	a`, `
		return a`);
	});
	it('ohne checkAssertions wird es als letzte Zeile zu Empty', () => {
		expectAssertRemoved(`f = (a: Integer) =>
	assert(§positiv§ greaterInteger(a 0))`, `
		return undefined`);
	});
	it('ein Aufruf als Bedingung läuft über _assertCall', () => {
		expectAssertEmit(`f = (a: Integer) =>
	assert(§positiv§ greaterInteger(a 0))
	a`, `
		void (_assertCall(
			'greaterInteger',
			greaterInteger,
			[
				a,
				0,
			],
		) || _assertFailed(
			_takeAssertCall(),
			\`positiv\`,
			'dummy.jul',
			2,
			2,
		));
		return a`);
	});
	// Die Meldung steht im Fehlerzweig und wird nur bei einem Bruch ausgewertet.
	it('als letzte Zeile liefert es undefined', () => {
		expectAssertEmit(`f = (a: Integer) =>
	assert(§a ist §(a)§ greaterInteger(a 0))`, `
		return void (_assertCall(
			'greaterInteger',
			greaterInteger,
			[
				a,
				0,
			],
		) || _assertFailed(
			_takeAssertCall(),
			\`a ist \${a}\`,
			'dummy.jul',
			2,
			2,
		))`);
	});
	it('eine andere Bedingung wird geklammert und ohne Aufruf gemeldet', () => {
		expectAssertEmit(`f = (a: Boolean b: Boolean) =>
	assert(§m§ and(a b))
	a`, `
		void ((a && b) || _assertFailed(
			undefined,
			\`m\`,
			'dummy.jul',
			2,
			2,
		));
		return a`);
	});
	it('Präfixform wie Listenform', () => {
		expectAssertEmit(`f = (a: Boolean) =>
	§m§.assert(a)
	a`, `
		void ((a) || _assertFailed(
			undefined,
			\`m\`,
			'dummy.jul',
			2,
			2,
		));
		return a`);
	});
	it('benannte Argumente wie Listenform', () => {
		expectAssertEmit(`f = (a: Boolean) =>
	assert(message = §m§ condition = a)
	a`, `
		void ((a) || _assertFailed(
			undefined,
			\`m\`,
			'dummy.jul',
			2,
			2,
		));
		return a`);
	});
	// Auch außerhalb von *.test.jul: geprüft wird jede Datei, die ein Test lädt.
	it('die Helfer kommen in den Runtime-Import einer Nicht-Testdatei', () => {
		const parsed = parseCode('f = (a: Integer) =>\n\tassert(§m§ greaterInteger(a 0))\n\ta', 'dummy.jul');
		checkTypes(parsed, {});
		const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, './runtime.js', 'dummy.jul', '', { checkAssertions: true });
		expect(compiled).to.match(/^import \{[^}]*\b_assertCall, _assertFailed\b[^}]*\b_takeAssertCall\b[^}]*\} from '\.\/runtime\.js';/);
	});
	it('ohne checkAssertions fällt es auf oberster Ebene weg', () => {
		const parsed = parseCode('a = 1\nassert(§m§ greaterInteger(a 0))\nb = 2', 'dummy.jul');
		checkTypes(parsed, {});
		const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '', 'dummy.jul');
		expect(withoutImports(compiled)).to.equal('export const a = 1;\nexport const b = 2;');
	});
});
const expectTestEmit = reportAtCaller((code: string, result: string) => {
	const parsed = parseCode(code, 'dummy.test.jul');
	const compiled = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '', 'dummy.test.jul');
	expect(withoutImports(compiled)).to.equal(result);
});

describe('Emitter test', () => {
	// Die Stelle geht als drittes Argument mit. Der Callback bleibt unverändert, geprüft wird nur mit assert.
	it('location-is-third-argument', () => {
		expectTestEmit('test(§a§ () => log(1))', `let $test1;
export default test(
	\`a\`,
	($test1 = () => {
			return log(1)
		}),
	{ file: 'dummy.test.jul', row: 1, column: 1 },
)`);
	});
	// Benannte Argumente werden positionell emittiert, damit die Stelle mitgehen kann.
	it('named-arguments-are-emitted-positionally', () => {
		expectTestEmit('test(name = §a§ callback = () => [])', `let $test1;
export default test(
	\`a\`,
	($test1 = () => {
			return undefined
		}),
	{ file: 'dummy.test.jul', row: 1, column: 1 },
)`);
	});
});

/**
 * An der Quellposition (0-basiert) beginnt ein Statement, dessen erzeugtes JS mit generatedJs
 * anfängt.
 */
const expectMapping = reportAtCaller((
	code: string,
	sourceLine: number,
	sourceColumn: number,
	generatedJs: string,
) => {
	const parsed = parseCode(code, 'dummy.jul');
	const { js, mappings } = syntaxTreeToJsWithMappings(getFileCheckResult(parsed), parsed.syntax.expressions!, '');
	const mapping = mappings.find(candidate =>
		candidate.sourceLine === sourceLine
		&& candidate.sourceColumn === sourceColumn);
	expect(mapping, `mapping für ${sourceLine}:${sourceColumn}`).to.not.equal(undefined);
	const generatedLine = js.split('\n')[mapping!.generatedLine]!;
	expect(generatedLine.slice(mapping!.generatedColumn)).to.satisfy(
		(generated: string) => generated.startsWith(generatedJs),
		`erzeugt: ${generatedLine}`);
});

describe('Emitter source map', () => {
	it('top-level-definition', () => {
		expectMapping('a = 1\n\nb = 2', 2, 0, 'export const b = 2;');
	});
	it('default-export', () => {
		expectMapping('§a§', 0, 0, 'export default `a`');
	});
	it('expression-in-function-body-maps-to-own-line', () => {
		expectMapping('f = (x: Integer) =>\n\ty = x\n\ty', 1, 1, 'const y = x;');
	});
	// Der Marker steht vor dem return, nicht dahinter.
	it('last-expression-in-function-body-includes-return', () => {
		expectMapping('f = (x: Integer) =>\n\ty = x\n\ty', 2, 1, 'return y');
	});
	it('last-definition-in-function-body', () => {
		expectMapping('f = (x: Integer) =>\n\ty = x', 1, 1, 'const y = x;');
	});
	it('nested-function-body', () => {
		expectMapping('f = (x: Integer) =>\n\tg = (y: Integer) =>\n\t\tz = y\n\t\tz\n\tg(x)', 2, 2, 'const z = y;');
	});
	it('statement-after-nested-function', () => {
		expectMapping('f = (x: Integer) =>\n\tg = (y: Integer) =>\n\t\ty\n\tg(x)', 3, 1, 'return g(x)');
	});
	// Ein Markerzeichen aus dem Quelltext darf nicht als Marker gelesen werden.
	it('marker-character-in-text-is-escaped', () => {
		const parsed = parseCode('a = §x\u0001y\u0002z§', 'dummy.jul');
		const { js, mappings } = syntaxTreeToJsWithMappings(getFileCheckResult(parsed), parsed.syntax.expressions!, '');
		expect(js).to.equal('export const a = `x\\u0001y\\u0002z`;');
		expect(mappings).to.have.length(1);
	});
	it('constant-folding-emits-without-markers', () => {
		const parsed = parseCode('f = (x: Integer) =>\n\ty = x\n\ty', 'dummy.jul');
		const literal = (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
		expect(functionLiteralToEvaluableJs(getFileCheckResult(parsed), literal)).to.not.match(/[\u0001\u0002]/);
	});
});

/**
 * Die Namen der Import-Zeile aus dem Modulpfad `path`, undefined ohne solche Zeile.
 */
function getImportedNames(js: string, path: string): string[] | undefined {
	const line = js.split('\n').find(candidate => candidate.startsWith('import {') && candidate.endsWith(` from '${path}';`));
	return line?.slice('import { '.length, line.indexOf(' }')).split(', ');
}

const expectRuntimeImport = reportAtCaller((code: string, names: string[] | undefined, filePath: string = 'dummy.jul') => {
	const parsed = parseCode(code, filePath);
	const compiled = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '', filePath);
	expect(getImportedNames(compiled, '')).to.deep.equal(names);
});

const expectTestRuntimeImport = reportAtCaller((code: string, names: string[] | undefined) => {
	const parsed = parseCode(code, 'dummy.test.jul');
	const compiled = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '', 'dummy.test.jul', 'test-runtime.js');
	expect(getImportedNames(compiled, 'test-runtime.js')).to.deep.equal(names);
});

describe('Emitter Runtime-Import', () => {
	it('Referenz auf ein Builtin importiert genau dieses', () => {
		expectRuntimeImport('log(1)', ['log']);
	});
	it('ohne Runtime-Bezug keine Import-Zeile', () => {
		expectRuntimeImport('x = 1\ny = [1 2]', undefined);
	});
	it('Funktionsliteral ohne Typen importiert nichts', () => {
		expectRuntimeImport('f = (a) => a', undefined);
	});
	it('Funktionsliteral mit Typ importiert _createFunction', () => {
		expectRuntimeImport('f = (a: Integer) => a', ['Integer', '_createFunction']);
	});
	it('Typ-Guard importiert den Builtin-Typ', () => {
		expectRuntimeImport('f = (a: Integer) => a', ['Integer', '_createFunction']);
	});
	it('Branching importiert _branch', () => {
		expectRuntimeImport('_ = 4 ?\n\t(a) => log(a)\n\t(b) => log(b)', ['_branch', '_createFunction', 'log']);
	});
	it('Builtin-Name in einem Textliteral wird mit importiert', () => {
		expectRuntimeImport('a = §map§', ['map']);
	});
	it('Testdatei importiert aus der Runtime nur die benutzten Namen', () => {
		expectRuntimeImport('test(§x§ () => log(1))', ['log'], 'dummy.test.jul');
	});
	it('Testdatei importiert aus der Test-Runtime nur die benutzten Namen', () => {
		expectTestRuntimeImport('test(§x§ () => log(1))', ['test']);
	});
	it('Testdatei ohne test-Aufruf importiert die Test-Runtime nicht', () => {
		expectTestRuntimeImport('x = 1', undefined);
	});
	it('Scan: Bezeichner hinter einem Punkt ist ein Feldzugriff', () => {
		expect(getUsedRuntimeNames('values.map(f); x?.filter', ['map', 'filter'])).to.deep.equal([]);
	});
	it('Scan: Bezeichner hinter einem Spread ist eine Referenz', () => {
		expect(getUsedRuntimeNames('[...map]', ['map'])).to.deep.equal(['map']);
	});
	it('Scan: Namen mit $ und Unterstrich', () => {
		expect(getUsedRuntimeNames('combine$(a); _branch(b)', ['_branch', 'combine$', 'combine'])).to.deep.equal(['_branch', 'combine$']);
	});
	it('Scan: Suffix einer Zahl ist kein Bezeichner', () => {
		expect(getUsedRuntimeNames('f(1)', ['n'])).to.deep.equal([]);
	});
});

/**
 * Führt den emittierten Code einer Datei aus, ohne Dateizugriff: die Import-Zeile entfällt, die
 * Runtime-Exporte werden stattdessen als Parameter gebunden (wie beim constant folding).
 * Liefert die Definition resultName, ohne sie den export default.
 */
function runEmitted(code: string, resultName?: string): unknown {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	expect(parsed.checked?.errors).to.deep.equal([]);
	const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '');
	const body = withoutImports(compiled)
		.replaceAll(/^export const /gm, 'const ')
		.replace(/^export default /m, 'return ')
		+ (resultName ? `\nreturn ${resultName};` : '');
	const runtimeNames = Object.keys(runtime);
	return new Function(...runtimeNames, body)(...runtimeNames.map(name => (runtime as { [name: string]: unknown; })[name]));
}

function emitChecked(code: string): string {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	expect(parsed.checked?.errors).to.deep.equal([]);
	return withoutImports(syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, ''));
}

const expectEmitChecked = reportAtCaller((code: string, result: string) => {
	expect(emitChecked(code)).to.equal(result);
});

describe('Emitter and/or kurzschließend', () => {
	it('and mit mehreren Argumenten wird zu &&', () => {
		expectEmitChecked(
			'x = true\ny = false\nz = true\nresult = and(x y z)',
			'export const x = true;\nexport const y = false;\nexport const z = true;\nexport const result = x && y && z;',
		);
	});
	it('or mit mehreren Argumenten wird zu ||', () => {
		expectEmitChecked(
			'x = true\ny = false\nresult = or(x y)',
			'export const x = true;\nexport const y = false;\nexport const result = x || y;',
		);
	});
	it('verschachtelte Aufrufe werden geklammert', () => {
		expectEmitChecked(
			'x = true\ny = false\nresult = and(x or(y x))',
			'export const x = true;\nexport const y = false;\nexport const result = x && (y || x);',
		);
	});
	it('and mit Spread bleibt ein Funktionsaufruf', () => {
		const js = emitChecked('list = [true false]\nresult = and(...list)');
		expect(js).to.not.contain('&&');
	});
	it('and liefert weiterhin das richtige Ergebnis', () => {
		expect(runEmitted('x = true\ny = false\nresult = and(x y)', 'result')).to.equal(false);
	});
});

describe('Emitter equal und not als Operator', () => {
	it('equal wird zu ===', () => {
		expectEmitChecked(
			'x = 1\ny = 2\nresult = equal(x y)',
			'export const x = 1;\nexport const y = 2;\nexport const result = x === y;',
		);
	});
	it('not wird zu !', () => {
		expectEmitChecked(
			'x = true\nresult = not(x)',
			'export const x = true;\nexport const result = !x;',
		);
	});
	it('not über equal wird zu !==', () => {
		expectEmitChecked(
			'x = 1\ny = 2\nresult = not(equal(x y))',
			'export const x = 1;\nexport const y = 2;\nexport const result = x !== y;',
		);
	});
	it('Präfixschreibweise wird zu !==', () => {
		expectEmitChecked(
			'x = 1\ny = 2\nresult = x.equal(y).not()',
			'export const x = 1;\nexport const y = 2;\nexport const result = x !== y;',
		);
	});
	it('ein Literal als Operand bleibt ungeklammert', () => {
		expectEmitChecked(
			'x = 1\nresult = x.equal(50)',
			'export const x = 1;\nexport const result = x === 50;',
		);
	});
	it('ein weggelassenes Argument von equal ist undefined', () => {
		expectEmitChecked(
			'x = 1\nresult = x.equal()',
			'export const x = 1;\nexport const result = x === undefined;',
		);
	});
	it('not über and klammert den Operanden', () => {
		expectEmitChecked(
			'x = true\ny = false\nresult = not(and(x y))',
			'export const x = true;\nexport const y = false;\nexport const result = !(x && y);',
		);
	});
	it('equal als Operand von and wird geklammert', () => {
		expectEmitChecked(
			'x = 1\ny = 2\nresult = and(equal(x y) not(equal(y x)))',
			'export const x = 1;\nexport const y = 2;\nexport const result = (x === y) && (y !== x);',
		);
	});
	it('equal mit Spread bleibt ein Funktionsaufruf', () => {
		const js = emitChecked('list = [1 2]\nresult = equal(...list)');
		expect(js).to.not.contain('===');
	});
	it('equal und not liefern weiterhin das richtige Ergebnis', () => {
		expect(runEmitted('x = 1\ny = 2\nresult = [equal(x x) equal(x y) not(equal(x y)) x.equal().not() not(true)]', 'result'))
			.to.deep.equal([true, false, true, true, false]);
	});
});

describe('Emitter Ausführung', () => {
	it('Kopf mit Grenze fängt keinen Text, dessen Inhalt jenseits der Grenze liegt', () => {
		const code = [
			'f = (x: Or(Text Integer)) =>',
			'\tx ?',
			'\t\t[GreaterInteger(1)] => 1',
			'\t2',
			'result = [f(§5§) f(0) f(5)]',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal([2, 2, 1]);
	});
	it('mapDictionary bildet jeden Wert mit seinem Schlüssel ab', () => {
		const code = [
			'd = [a = 1 b = 2]',
			'result = d.mapDictionary((value key) => §§(key)§(value)§)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal({ a: 'a1', b: 'b2' });
	});
	it('mapDictionary über Empty liefert Empty', () => {
		const code = [
			'f = (d: Or([] Dictionary(Integer))) => d.mapDictionary((value) => value)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('findField liefert den passenden Wert', () => {
		const code = [
			'd = [a = 1 b = 2 c = 3]',
			'result = d.findField((value key) => value.greaterInteger(2))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(3);
	});
	it('findField reicht den Schlüssel an das Prädikat', () => {
		const code = [
			'd = [a = 1 b = 2]',
			'result = d.findField((value key) => key.equal(§b§))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(2);
	});
	it('findField über Empty liefert Empty', () => {
		const code = [
			'f = (d: Or([] Dictionary(Integer))) => d.findField((value) => value.greaterInteger(1))',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('findKey liefert den Schlüssel des passenden Werts', () => {
		const code = [
			'd = [a = 1 b = 2 c = 3]',
			'result = d.findKey((value key) => value.equal(2))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal('b');
	});
	it('findKey ohne Treffer liefert Empty', () => {
		const code = [
			'd = [a = 1 b = 2]',
			'result = d.findKey((value key) => value.greaterInteger(5))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('findKey über Empty liefert Empty', () => {
		const code = [
			'f = (d: Or([] Dictionary(Integer))) => d.findKey((value) => value.greaterInteger(1))',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	// Die Selbstreferenz steht in einer Kollektion und ist damit produktiv, der Checker lässt sie
	// durch. Zur Laufzeit darf sie dann nicht vor der fertigen Definition ausgewertet werden.
	it('ein rekursiver Typ lässt sich laden', () => {
		expect(() => runEmitted('Node = [value: Integer children?: List(Node)]')).to.not.throw();
	});
	// Die Elemente von children werden gegen die Selbstreferenz geprüft, sie wird also aufgelöst.
	it('ein verschachtelter Wert besteht die Prüfung gegen einen rekursiven Typ', () => {
		const code = [
			'Node = [value: Integer children?: List(Node)]',
			'f = (node: Node) => node/value',
			'result = f([value = 1 children = [[value = 2 children = [[value = 3]]]]])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(1);
	});
	// Der Aufruf Tree(T) im eigenen Rumpf darf erst beim Prüfen ausgewertet werden, sonst ruft
	// jeder Aufruf von Tree sofort den nächsten auf.
	it('ein verschachtelter Wert besteht die Prüfung gegen eine rekursive Typfunktion', () => {
		const code = [
			'Tree = (T: Type) => [value: T children?: List(Tree(T))]',
			'f = (tree: Tree(Integer)) => tree/value',
			'result = f([value = 1 children = [[value = 2 children = [[value = 3]]]]])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(1);
	});
	// Ein Datentupel ist geschlossen: [Integer] als Typ trifft
	// nur ein Array mit genau einem Element.
	it('ein Tupeltyp als Kopf trifft kein längeres Array', () => {
		const code = [
			'f = (x: Any) =>',
			'	x ?',
			'		[[Integer]] => 1',
			'	2',
			'result = f([1 2])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(2);
	});
	it('ein Tupeltyp als Kopf trifft ein Array mit genau so vielen Elementen', () => {
		const code = [
			'f = (x: Any) =>',
			'	x ?',
			'		[[Integer]] => 1',
			'	2',
			'result = f([1])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(1);
	});
	// Ein Kopf ist dagegen eine Parameterliste: Er prüft die Positionen, die er nennt, und lässt
	// weitere Operanden zu.
	it('ein Kopf mit weniger Positionen als Operanden trifft', () => {
		const code = [
			'f = (a: Any b: Any) =>',
			'	(a b) ?',
			'		[Integer] => 1',
			'	2',
			'result = f(1 §x§)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(1);
	});
	it('ein Kopf mit weniger Positionen als Operanden prüft die genannte Position', () => {
		const code = [
			'f = (a: Any b: Any) =>',
			'	(a b) ?',
			'		[Integer] => 1',
			'	2',
			'result = f(§x§ 1)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(2);
	});
});

describe('Emitter Anweisungen ohne Zuweisung', () => {
	// JS setzt kein Semikolon automatisch vor einer Zeile, die mit (, [ oder ` beginnt. Ohne
	// Trennzeichen würde das Ergebnis der Zeile davor aufgerufen, indiziert oder als Tag benutzt.
	it('Aufruf gefolgt von map im Funktionsrumpf', () => {
		const code = [
			'g = (x: Integer) => x',
			'f = () =>',
			'	g(1)',
			'	[1 2].map((value) => value)',
			'	3',
			'result = f()',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(3);
	});
	it('Definition gefolgt von map im Funktionsrumpf', () => {
		const code = [
			'f = () =>',
			'	x = 1',
			'	[1 2].map((value) => value)',
			'	x',
			'result = f()',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(1);
	});
	it('Aufruf gefolgt von Text im Funktionsrumpf', () => {
		const code = [
			'g = (x: Integer) => x',
			'f = () =>',
			'	g(1)',
			'	§a§',
			'	3',
			'result = f()',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(3);
	});
	it('Aufruf gefolgt von map auf oberster Ebene', () => {
		const code = [
			'g = (x: Integer) => x',
			'g(1)',
			'[1 2].map((value) => value)',
			'result = 3',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(3);
	});
});

describe('Emitter Branching als Anweisung und _', () => {
	it('ein Treffer beendet die Funktion, sonst läuft der Rest', () => {
		const code = [
			'f = (x: Integer) =>',
			'\tx ?',
			'\t\t[0] => §null§',
			'\tsuffix = §!§',
			'\t§sonst§(suffix)§',
			'result = [f(0) f(1)]',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal(['null', 'sonst!']);
	});
	it('mehrere Branchings nacheinander', () => {
		const code = [
			'f = (x: Integer) =>',
			'\tx ?',
			'\t\t[0] => §null§',
			'\tx ?',
			'\t\t[1] => §eins§',
			'\t§viele§',
			'result = [f(0) f(1) f(2)]',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal(['null', 'eins', 'viele']);
	});
	it('ein Treffer im Callback beendet nur den Callback', () => {
		const code = [
			'result = [1 2 3].map(',
			'\t(value) =>',
			'\t\tvalue ?',
			'\t\t\t[2] => 0',
			'\t\tvalue',
			')',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal([1, 0, 3]);
	});
	it('_ = … ? beendet die Funktion nicht', () => {
		const code = [
			'f = (x: Integer) =>',
			'\t_ = x ?',
			'\t\t[0] => 1',
			'\t\t() => 2',
			'\t3',
			'result = [f(0) f(1)]',
		].join('\n');
		expect(runEmitted(code, 'result')).to.deep.equal([3, 3]);
	});
	it('mehrere Parameter _', () => {
		const code = [
			'f = (_ _ c: Integer) => c',
			'result = f(1 2 3)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(3);
	});
	it('_ im Destructuring überspringt eine Position', () => {
		const code = [
			'f = () =>',
			'\t(_ b) = [1 2]',
			'\tb',
			'result = f()',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(2);
	});
	it('_ als Parameter eines Callbacks', () => {
		const code = 'result = [5 6].map((_ index) => index)';
		expect(runEmitted(code, 'result')).to.deep.equal([1, 2]);
	});
});

describe('Emitter Tail-Call-Optimierung', () => {
	it('ein Selbstaufruf in Tail-Position wird zur Schleife', () => {
		expectBranchingEmit(`f = (n: Integer sum: Integer) =>
	n ?
		[0] => sum
	f(subtract(n 1) add(sum n))`, `
		while (true) {
			if (n === 0) {
				return sum
			}
			;[n, sum] = [_subtractInteger(n, 1), _addInteger(sum, n)];
			continue;
		}`);
	});
	it('die Rekursion überläuft den Stack nicht', () => {
		const code = [
			'f = (n: Integer sum: Integer) =>',
			'\tn ?',
			'\t\t[0] => sum',
			'\tf(subtract(n 1) add(sum n))',
			'result = f(200000 0)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(20000100000);
	});
	it('ein einzelner Parameter wird ohne Array zugewiesen', () => {
		const code = [
			'f = (n: Integer) =>',
			'\tn ?',
			'\t\t[0] => 0',
			'\tf(subtract(n 1))',
			'result = f(200000)',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(0);
	});
	it('ein Aufruf außerhalb der Tail-Position bleibt Rekursion', () => {
		expect(emitCheckedFunctionBody(`f = (n: Integer) =>
	n ?
		[0] => 0
	add(1 f(subtract(n 1)))`)).to.not.contain('while');
	});
	// Eine Closure sähe sonst die Parameter der Folgeiterationen
	it('eine Closure im Rumpf verhindert die Schleife', () => {
		expect(emitCheckedFunctionBody(`f = (n: Integer g: Any) =>
	n ?
		[0] => g
	f(subtract(n 1) () => n)`)).to.not.contain('while');
	});
});

// Ein Kopf aus einem Listenliteral ist eine Parameterliste ohne Namen (der Checker gibt ihm den Typ
// parameters): Der Emitter schreibt ihn als Positionen unter head. Ein Typ-Kopf beschreibt dagegen
// die ganze Argumentkollektion und bleibt unter type, auch wenn er ein Tupeltyp ist: Ein Alias
// auf ein Tupel ist zur Laufzeit ein Array wie das Listenliteral.
describe('Emitter: Kopf aus Positionen', () => {
	it('Listenliteral als Kopf steht unter head', () => {
		const js = emitChecked('f = [Integer] => 1');
		expect(js).to.contain('head: [Integer]');
		expect(js).not.to.contain('type: [Integer]');
	});
	it('Listenliteral als Kopf eines Branch-Arms steht unter head', () => {
		const js = emitChecked(`f = (a: Any b: Any) =>
	(a b) ?
		[Integer] => 1
	2`);
		expect(js).to.contain('head: [Integer]');
	});
	it('Alias auf ein Tupel als Kopf bleibt ein Typ-Kopf', () => {
		const js = emitChecked(`Pair = [Integer Integer]
f = Pair => 1`);
		expect(js).to.contain('type: Pair');
		expect(js).not.to.contain('head:');
	});
	it('Any als Kopf bleibt ein Typ-Kopf', () => {
		const js = emitChecked('f = Any => 1');
		expect(js).to.contain('type: Any');
		expect(js).not.to.contain('head:');
	});
});

describe('Emitter: params nur, wo die Laufzeit sie liest', () => {
	const emitUnchecked = (code: string): string => {
		const parsed = parseCode(code, 'dummy.jul');
		return withoutImports(syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, ''));
	};

	it('Funktionsliteral ohne Typen ist ein nacktes Arrow', () => {
		expect(emitUnchecked('f = (x) => x')).not.to.contain('_createFunction');
	});
	it('verschachtelter Callback ohne Typen ist ein nacktes Arrow', () => {
		const js = emitUnchecked(`f = (x) =>
	map(x (value) => value)`);
		expect(js).not.to.contain('_createFunction');
		expect(js).not.to.contain('singleNames');
	});
	it('Parametertyp: die Parameterliste bleibt', () => {
		const js = emitUnchecked('f = (x: Integer) => x');
		expect(js).to.contain('_createFunction');
		expect(js).to.contain('type: Integer');
	});
	it('verschachtelter Callback mit Parametertyp behält die Parameterliste', () => {
		const js = emitUnchecked(`f = (x) =>
	map(x (value: Integer) => value)`);
		expect(js).to.contain('_createFunction');
		expect(js).to.contain('type: Integer');
	});
	it('Typ-Kopf: die Parameterliste bleibt', () => {
		expect(emitUnchecked('Any => []')).to.contain('{type: Any}');
	});
	it('Typ eines Rest-Parameters: die Parameterliste bleibt', () => {
		const js = emitUnchecked('f = (...rest: List(Integer)) => rest');
		expect(js).to.contain('_createFunction');
	});
	it('Branch in _branch behält die Parameterliste auch ohne Typen', () => {
		const js = emitUnchecked(`_ = 4 ?
	(a) => log(a)
	(b) => log(b)`);
		expect(js.match(/_createFunction/g)).to.have.length(2);
	});
	it('constant folding emittiert weiter mit _createFunction', () => {
		const parsed = parseCode('f = (x) => x', 'dummy.jul');
		const literal = (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
		expect(functionLiteralToEvaluableJs(getFileCheckResult(parsed), literal)).to.contain('_createFunction');
	});
});

describe('Emitter exists als Schleife', () => {
	const listOf3 = 'values = [1 2 3]';
	it('ein Treffer liefert true', () => {
		expect(runEmitted(`${listOf3}\nresult = exists(values (value) => equal(value 2))`, 'result')).to.equal(true);
	});
	it('kein Treffer liefert false', () => {
		expect(runEmitted(`${listOf3}\nresult = exists(values (value) => equal(value 9))`, 'result')).to.equal(false);
	});
	it('Empty liefert false', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.exists((value) => true)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(false);
	});
	it('die Schreibweise mit Präfix wird ebenfalls zur Schleife', () => {
		const code = `${listOf3}\nresult = values.exists((value) => equal(value 3))`;
		expect(emitChecked(code)).to.contain('_listValues');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('der Index ist 1-basiert und wird nur mit zweitem Parameter gebildet', () => {
		const withIndex = `${listOf3}\nresult = exists(values (value index) => equal(index 3))`;
		expect(emitChecked(withIndex)).to.contain('(_listIndex + 1)');
		expect(runEmitted(withIndex, 'result')).to.equal(true);
		const withoutIndex = `${listOf3}\nresult = exists(values (value) => equal(value 3))`;
		expect(emitChecked(withoutIndex)).to.not.contain('BigInt');
	});
	it('der Rumpf darf mehrere Anweisungen haben', () => {
		const code = [
			listOf3,
			'result = exists(',
			'	values',
			'	(value) =>',
			'		doubled = add(value value)',
			'		equal(doubled 6)',
			')',
		].join('\n');
		expect(emitChecked(code)).to.contain('_listValues');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('der Callback sieht Werte der Umgebung', () => {
		const code = [
			'f = (values: List(Integer) limit: Integer) => values.exists((value) => greaterInteger(value limit))',
			'result = and(f([1 2 3] 2) not(f([1 2 3] 3)))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('verschachtelte exists', () => {
		const code = [
			'hasFour = (values: List(Integer)) => exists(values (value) => equal(value 4))',
			'result = exists([[1 2] [3 4]] (value) => hasFour(value))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('als Rückgabewert einer Funktion steht die Schleife ohne IIFE im Rumpf', () => {
		const code = [
			'contains = (values: Or([] List(Integer)) element: Integer) => values.exists((value) => equal(value element))',
			'result = and(contains([1 2 3] 3) not(contains([1 2 3] 9)) not(contains([] 1)))',
		].join('\n');
		const js = emitChecked(code);
		expect(js).to.contain('_listValues');
		expect(js).to.not.contain('(() =>');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('als Rückgabewert: aggregate, filter und map in Armen einer Verzweigung', () => {
		const code = [
			'f = (values: List(Integer) mode: Integer) =>',
			'	mode ?',
			'		[1] => values.aggregate(Integer 0 (accumulator value) => add(accumulator value))',
			'		[2] => values.filter((value) => greaterInteger(value 1)).length()',
			'		() => values.map((value) => add(value 1)).length()',
			'result = and(equal(f([1 2 3] 1) 6) equal(f([1 2 3] 2) 2) equal(f([1 2 3] 3) 3))',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('als Definition in einem Rumpf steht die Schleife ohne IIFE in einem benannten Block', () => {
		const code = [
			'f = (values: Or([] List(Integer)) element: Integer) =>',
			'	found = values.exists((value) => equal(value element))',
			'	found ?',
			'		[true] => 1',
			'	0',
			'result = and(equal(f([1 2 3] 2) 1) equal(f([1 2 3] 9) 0) equal(f([] 1) 0))',
		].join('\n');
		const js = emitChecked(code);
		expect(js).to.contain('let found;');
		expect(js).to.contain('break _list');
		expect(js).to.not.contain('(() =>');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('als Definition: verschachtelte Definitionen im Callback bekommen eigene Labels', () => {
		const code = [
			'f = (rows: List(List(Integer))) =>',
			'	sums = rows.map(',
			'		(row = value) =>',
			'			total = row.aggregate(Integer 0 (accumulator value) => add(accumulator value))',
			'			hasTwo = row.exists((value) => equal(value 2))',
			'			hasTwo ?',
			'				[true] => add(total 100)',
			'			total',
			'	)',
			'	sums.aggregate(Integer 0 (accumulator value) => add(accumulator value))',
			'result = f([[1 2] [3 4]])',
		].join('\n');
		const js = emitChecked(code);
		// Die Arme der Verzweigung im Ausdruck bleiben IIFEs, nur Listenschleifen nicht mehr
		expect(js).to.not.match(/\(\(\) => \{\s*const _listValues/);
		expect(runEmitted(code, 'result')).to.equal(110);
	});
	it('auf oberster Ebene bleibt die Definition eine IIFE (exportiert)', () => {
		const code = `${listOf3}\nresult = values.exists((value) => equal(value 3))`;
		expect(emitChecked(code)).to.contain('(result$exists1 = () =>');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('ein Callback als Wert bleibt ein Funktionsaufruf', () => {
		const code = `${listOf3}\nisTwo = (value) => equal(value 2)\nresult = exists(values isTwo)`;
		const js = emitChecked(code);
		expect(js).to.not.contain('_listValues');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('ein Callback mit Typ-Guard bleibt ein Funktionsaufruf', () => {
		const code = `${listOf3}\nresult = exists(values (value: Integer) => equal(value 2))`;
		expect(emitChecked(code)).to.not.contain('_listValues');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
});

describe('Emitter filter, map und filterMap als Schleife', () => {
	const listOf3 = 'values = [1 2 3]';
	const expectLoop = (code: string) => {
		expect(emitChecked(code)).to.contain('_listValues');
	};
	it('filter behält die passenden Elemente', () => {
		const code = `${listOf3}\nresult = filter(values (value) => greaterInteger(value 1))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.deep.equal([2, 3]);
	});
	it('filter ohne Treffer liefert Empty', () => {
		const code = `${listOf3}\nresult = filter(values (value) => greaterInteger(value 9))`;
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('filter über Empty liefert Empty', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.filter((value) => true)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('filter reicht den 1-basierten Index', () => {
		const code = `${listOf3}\nresult = filter(values (value index) => greaterInteger(index 1))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.deep.equal([2, 3]);
	});
	it('map bildet jedes Element ab', () => {
		const code = `${listOf3}\nresult = values.map((value) => add(value 10))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.deep.equal([11, 12, 13]);
	});
	it('map reicht den 1-basierten Index', () => {
		const code = `${listOf3}\nresult = map(values (value index) => add(value index))`;
		expect(runEmitted(code, 'result')).to.deep.equal([2, 4, 6]);
	});
	it('map über Empty liefert Empty', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.map((value) => value)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('filterMap lässt Empty-Ergebnisse weg', () => {
		const code = [
			'f = (values: List(Or([] Integer))) => filterMap(values (value) => value)',
			'result = f([[] 5 [] 7])',
		].join('\n');
		expect(emitChecked(code)).to.contain('_listValues');
		expect(runEmitted(code, 'result')).to.deep.equal([5, 7]);
	});
	it('ein Callback als Wert bleibt ein Funktionsaufruf', () => {
		const code = `${listOf3}\ninc = (value) => add(value 1)\nresult = map(values inc)`;
		expect(emitChecked(code)).to.not.contain('_listValues');
		expect(runEmitted(code, 'result')).to.deep.equal([2, 3, 4]);
	});
	it('verkettete Aufrufe bleiben richtig geordnet', () => {
		const code = `${listOf3}\nresult = values.filter((value) => greaterInteger(value 1)).map((value) => add(value 10))`;
		expect(runEmitted(code, 'result')).to.deep.equal([12, 13]);
	});
});

describe('Emitter all, findFirst und aggregate als Schleife', () => {
	const listOf3 = 'values = [1 2 3]';
	const expectLoop = (code: string) => {
		expect(emitChecked(code)).to.contain('_listValues');
	};
	it('all ist true, wenn jedes Element passt', () => {
		const code = `${listOf3}\nresult = all(values (value) => greaterInteger(value 0))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('all ist false, sobald ein Element nicht passt', () => {
		const code = `${listOf3}\nresult = all(values (value) => greaterInteger(value 1))`;
		expect(runEmitted(code, 'result')).to.equal(false);
	});
	it('all über Empty ist true', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.all((value) => false)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('all reicht den 1-basierten Index', () => {
		const code = `${listOf3}\nresult = all(values (value index) => equal(value index))`;
		expect(runEmitted(code, 'result')).to.equal(true);
	});
	it('findFirst liefert das erste passende Element', () => {
		const code = `${listOf3}\nresult = findFirst(values (value) => greaterInteger(value 1))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.equal(2);
	});
	it('findFirst ohne Treffer liefert Empty', () => {
		const code = `${listOf3}\nresult = findFirst(values (value) => greaterInteger(value 9))`;
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('findFirst über Empty liefert Empty', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.findFirst((value) => true)',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(undefined);
	});
	it('aggregate summiert mit Startwert', () => {
		const code = `${listOf3}\nresult = values.aggregate(Integer 10 (accumulator value) => add(accumulator value))`;
		expectLoop(code);
		expect(runEmitted(code, 'result')).to.equal(16);
	});
	it('aggregate reicht den 1-basierten Index', () => {
		const code = `${listOf3}\nresult = aggregate(values Integer 0 (accumulator value index) => add(accumulator index))`;
		expect(runEmitted(code, 'result')).to.equal(6);
	});
	it('aggregate über Empty liefert den Startwert', () => {
		const code = [
			'f = (values: Or([] List(Integer))) => values.aggregate(Integer 7 (accumulator value) => add(accumulator value))',
			'result = f([])',
		].join('\n');
		expect(runEmitted(code, 'result')).to.equal(7);
	});
	it('aggregate mit einem Parameter sieht nur den Akkumulator', () => {
		const code = `${listOf3}\nresult = values.aggregate(Integer 0 (accumulator) => add(accumulator 2))`;
		expect(runEmitted(code, 'result')).to.equal(6);
	});
	it('aggregate mit Callback als Wert bleibt ein Funktionsaufruf', () => {
		const code = `${listOf3}\nsum = (accumulator value) => add(accumulator value)\nresult = values.aggregate(Rational 0 sum)`;
		expect(emitChecked(code)).to.not.contain('_listValues');
		expect(runEmitted(code, 'result')).to.equal(6);
	});
});

/** Der Rumpf von f, und f ausgeführt mit den Argumenten aus callJs */
const expectBodyAndResult = reportAtCaller((code: string, bodyJs: string, callJs: string, result: unknown) => {
	expect(emitCheckedFunctionBody(code)).to.equal(bodyJs);
	expect(runEmitted(`${code}\nresult = ${callJs}`, 'result')).to.deep.equal(result);
});

describe('Emitter Ausgänge: Rumpf, branching und Listenschleife verschachtelt ohne IIFE', () => {
	// Die innere Schleife gibt ihr Ergebnis über eine Hilfsvariable an den step der äußeren: Ihr continue und ihr
	// _listResult kämen der äußeren sonst in die Quere.
	it('Listenschleife als Ergebnis eines Callbacks', () => {
		expectBodyAndResult(`f = (rows: List(List(Integer))) =>
	rows.map(
		(row = value) =>
			row.filter((value) => greaterInteger(value 1))
	)`, `
		const _listValues = rows;
		if (!_listValues) {
			return undefined;
		}
		const _listResult = [];
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const row = _listValues[_listIndex];
			let _listOut0;
			_list0: {
				const _listValues = row;
				if (!_listValues) {
					_listOut0 = undefined;
					break _list0;
				}
				const _listResult = [];
				for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
					const value = _listValues[_listIndex];
					if (greaterInteger(
						value,
						1,
					)) {
						_listResult.push(_listValues[_listIndex]);
					}
				}
				_listOut0 = _listResult.length ? _listResult : undefined;
			}
			_listResult.push(_listOut0);
		}
		return _listResult.length ? _listResult : undefined;`, 'f([[1 2 3] [1]])', [[2, 3], undefined]);
	});
	it('Listenschleife in einem Arm einer Definition', () => {
		expectBodyAndResult(`f = (values: Or([] List(Integer))) =>
	sum = values ?
		[Empty] => 0
		(list: List(Integer)) => list.aggregate(Integer 0 (accumulator value) => add(accumulator value))
	sum.add(1)`, `
		let sum;
		_branching0: {
			if (values === undefined) {
				sum = 0;
				break _branching0;
			}
			const list = values;
			const _listValues = list;
			let _listAccumulator = 0;
			if (!_listValues) {
				sum = _listAccumulator;
				break _branching0;
			}
			for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
				const accumulator = _listAccumulator;
				const value = _listValues[_listIndex];
				_listAccumulator = _addInteger(accumulator, value);
			}
			sum = _listAccumulator;
		}
		return _addInteger(sum, 1)`, 'f([1 2 3])', 7);
	});
	it('Listenschleife in einem Arm eines Callback-Ergebnisses', () => {
		expectBodyAndResult(`f = (rows: List(Or([] List(Integer)))) =>
	rows.map(
		(row = value) =>
			row ?
				[Empty] => false
				(list: List(Integer)) => list.exists((value) => equal(value 2))
	)`, `
		const _listValues = rows;
		if (!_listValues) {
			return undefined;
		}
		const _listResult = [];
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const row = _listValues[_listIndex];
			if (row === undefined) {
				_listResult.push(false);
				continue;
			}
			const list = row;
			let _listOut0;
			_list0: {
				const _listValues = list;
				if (!_listValues) {
					_listOut0 = false;
					break _list0;
				}
				for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
					const value = _listValues[_listIndex];
					if (value === 2) {
						_listOut0 = true;
						break _list0;
					}
				}
				_listOut0 = false;
			}
			_listResult.push(_listOut0);
		}
		return _listResult.length ? _listResult : undefined;`, 'f([[1 2] [] [3]])', [true, false, false]);
	});
	it('Definition als letzter Ausdruck eines Callbacks', () => {
		expectBodyAndResult(`f = (values: List(Integer)) =>
	values.map(
		(value) =>
			doubled = value.add(value)
	)`, `
		const _listValues = values;
		if (!_listValues) {
			return undefined;
		}
		const _listResult = [];
		for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
			const value = _listValues[_listIndex];
			const doubled = _addInteger(value, value);
			_listResult.push(doubled);
		}
		return _listResult.length ? _listResult : undefined;`, 'f([1 2])', [2, 4]);
	});
});

describe('Emitter untypisiertes JSON', () => {
	function evaluateDefaultExport(js: string): unknown {
		return new Function(`return ${js.replace(/^export default /, '')}`)();
	}

	// Der Baum ist die Referenz: die untypisierte Datei muss zur Laufzeit dieselben Werte liefern.
	const expectSameValue = reportAtCaller((json: string) => {
		const parsed = parseCode(json, 'data.json');
		const fromTree = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '', 'data.json');
		const untyped = parseCode(json, 'data.json', true);
		expect(untyped.syntax.expressions).to.equal(undefined);
		const direct = jsonValueToJs(untyped.jsonValue);
		expect(evaluateDefaultExport(direct)).to.deep.equal(evaluateDefaultExport(fromTree));
	});

	it('Integer', () => {
		expectSameValue('5');
	});
	it('großer Integer bleibt exakt', () => {
		expectSameValue('[12345678901234567890]');
	});
	it('Bruch und Exponent', () => {
		expectSameValue('[0.1, 1.50, 1e3, -2.5e-2]');
	});
	it('Text mit Anführungszeichen, Umbruch, Backtick und Backslash', () => {
		expectSameValue(JSON.stringify(['a"b', 'x' + String.fromCharCode(10) + 'y', '`', String.fromCharCode(92)]));
	});
	it('Text mit Platzhalter-Syntax bleibt Text', () => {
		const text = '$' + '{x}';
		const untyped = parseCode(JSON.stringify([text]), 'data.json', true);
		expect(evaluateDefaultExport(jsonValueToJs(untyped.jsonValue))).to.deep.equal([text]);
	});
	it('true, false, null', () => {
		expectSameValue('[true, false, null]');
	});
	it('leere Liste und leeres Objekt', () => {
		expectSameValue('{"a": [], "b": {}, "c": [[]]}');
	});
	it('verschachtelt', () => {
		expectSameValue('{"a": {"b": [1, {"c": "d"}]}, "e": [true]}');
	});
	it('ungültiges JSON meldet weiter invalidJson', () => {
		const untyped = parseCode('[1,', 'data.json', true);
		expect(untyped.syntax.errors.map(error => error.code)).to.deep.equal([ErrorCode.invalidJson]);
	});
});

const expectImportEmit = reportAtCaller((code: string, hasDefaultExport: boolean, result: string) => {
	const parsed = parseCode(code, 'dummy.jul');
	const compiled = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '', 'dummy.jul', '', {
		hasDefaultExport: () => hasDefaultExport,
	});
	expect(withoutImports(compiled)).to.equal(result);
});

describe('Emitter Import', () => {
	// Statisch statt zur Laufzeit: Eine JSON-Datei mit {}, [] oder null exportiert undefined als
	// default, das ist trotzdem ein default-Export.
	it('value import bindet den default-Export', () => {
		expectImportEmit('x = import(§./data.json§)', true, `import _x from './data.js';

export const x = _x;`);
	});
	it('definitions import bindet das Modul', () => {
		expectImportEmit('x = import(§./defs.jul§)', false, `import * as _x from './defs.js';

export const x = _x;`);
	});
	it('yaml wird als JSON importiert', () => {
		expectImportEmit('x = import(§./data.yaml§)', true, `import _x from './data.yaml.json' with { type: 'json' };

export const x = _x;`);
	});
});

//#region Bundle-Modus

/**
 * Im Bundle steht jedes JUL-Modul in einem eigenen Block und legt seinen Wert in einer Bindung ab
 * (hier $$m1). Importierte Module sind über ihre Bindung erreichbar: JUL-Module als $$m2, fremde als
 * $$require(3).
 */
const testBundleModules: { [importedPath: string]: { js: string; foreign: boolean; }; } = {
	'./b.jul': { js: '$$m2', foreign: false },
	'./data.json': { js: '$$m2', foreign: false },
	'./util.ts': { js: '$$require(3)', foreign: true },
};

function emitBundled(code: string, hasDefaultExport = false): { js: string; runtimeNames: string[]; mappings: SourceMapping[]; } {
	const parsed = parseCode(code, 'dummy.jul');
	return syntaxTreeToJsWithMappings(getFileCheckResult(parsed), parsed.syntax.expressions!, './runtime.js', 'dummy.jul', '', {
		hasDefaultExport: () => hasDefaultExport,
		bundle: {
			moduleJs: '$$m1',
			getImportedModule: importedPath => testBundleModules[importedPath],
		},
	});
}

const expectBundleEmit = reportAtCaller((code: string, result: string, hasDefaultExport?: boolean) => {
	expect(emitBundled(code, hasDefaultExport).js).to.equal(result);
});

describe('Emitter Bundle-Modus', () => {
	it('Definitionen gehen als Objekt in die Bindung des Moduls', () => {
		expectBundleEmit('a = 1\nb = 2', 'const a = 1;\nconst b = 2;\nvar $$m1 = { a, b };');
	});
	it('Datei mit Wert legt den Wert ab', () => {
		expectBundleEmit('§x§', 'var $$m1 = `x`;');
	});
	it('leere Datei legt ein leeres Objekt ab', () => {
		expectBundleEmit('', 'var $$m1 = {};');
	});
	it('_ wird nicht exportiert', () => {
		expectBundleEmit('a = 1\n_ = a', 'const a = 1;\na;\nvar $$m1 = { a };');
	});
	it('reservierter Name wird wie im Export maskiert', () => {
		expectBundleEmit('class = 1', 'const _class = 1;\nvar $$m1 = { _class };');
	});
	it('ohne Import der Runtime', () => {
		const { js, runtimeNames } = emitBundled('a = log(1)');
		expect(js).to.equal('const a = log(1);\nvar $$m1 = { a };');
		expect(runtimeNames).to.deep.equal(['log']);
	});
	it('Source Map beginnt in der ersten Zeile', () => {
		const { mappings } = emitBundled('a = log(1)');
		expect(mappings[0]).to.deep.include({ generatedLine: 0, generatedColumn: 0, sourceLine: 0, sourceColumn: 0 });
	});
	it('Wertimport bindet das Modul', () => {
		expectBundleEmit('x = import(§./data.json§)', 'const x = $$m2;\nvar $$m1 = { x };', true);
	});
	it('Definitionsimport bindet das Modul', () => {
		expectBundleEmit('x = import(§./b.jul§)', 'const x = $$m2;\nvar $$m1 = { x };');
	});
	it('Destructuring-Import bindet die Felder', () => {
		expectBundleEmit('(a b) = import(§./b.jul§)\nc = [a b]', 'const a = $$m2.a;\nconst b = $$m2.b;\nconst c = [\n\ta,\n\tb,\n];\nvar $$m1 = { c };');
	});
	it('Destructuring-Import mit anderem Namen', () => {
		expectBundleEmit('(c = a) = import(§./b.jul§)\nd = c', 'const c = $$m2.a;\nconst d = c;\nvar $$m1 = { d };');
	});
	it('Wertimport aus fremdem Code bindet den default-Export', () => {
		expectBundleEmit('x = import(§./util.ts§)', 'const x = $$require(3).default;\nvar $$m1 = { x };', true);
	});
	it('Definitionsimport aus fremdem Code bindet das Modul', () => {
		expectBundleEmit('x = import(§./util.ts§)', 'const x = $$require(3);\nvar $$m1 = { x };');
	});
	it('Destructuring-Import aus fremdem Code', () => {
		expectBundleEmit('(count) = import(§./util.ts§)\nc = count', 'const count = $$require(3).count;\nconst c = count;\nvar $$m1 = { c };');
	});
	it('nicht geladene Datei wird undefined', () => {
		expectBundleEmit('(a) = import(§./fehlt.jul§)\nc = a', 'const a = undefined;\nconst c = a;\nvar $$m1 = { c };');
	});
	// Wie bei ES-Modulen: Importe werden vor dem übrigen Code der Datei ausgewertet.
	it('Importe stehen am Anfang', () => {
		expectBundleEmit('x = 1\n(a) = import(§./b.jul§)\ny = a', 'const a = $$m2.a;\nconst x = 1;\nconst y = a;\nvar $$m1 = { x, y };');
	});
	it('Wertdatei mit Import davor', () => {
		expectBundleEmit('(a) = import(§./b.jul§)\na', 'const a = $$m2.a;\nvar $$m1 = a;');
	});
	// Anonyme Funktionen auf oberster Ebene heißen $<Art><n>, ein $m1 könnte darauf treffen.
	it('Bindung ohne $$ am Anfang wird abgelehnt', () => {
		const parsed = parseCode('a = 1', 'dummy.jul');
		expect(() => syntaxTreeToJsWithMappings(getFileCheckResult(parsed), parsed.syntax.expressions!, '', 'dummy.jul', '', {
			bundle: { moduleJs: '$m1', getImportedModule: () => undefined },
		})).to.throw('must start with $$');
	});
	it('untypisiertes JSON', () => {
		expect(jsonValueToJs(5n, '$$m1')).to.equal('var $$m1 = 5;');
	});
	// Gleiche Namen in zwei Modulen stoßen sich nicht, jedes Modul hat seinen Block.
	it('zwei Module im selben Scope', () => {
		const imported = emitBundled('x = 1\na = x').js.split('$$m1').join('$$m2');
		const importer = emitBundled('x = 2\n(a) = import(§./b.jul§)\nresult = [x a]').js;
		const run = new Function(`{\n${imported}\n}\n{\n${importer}\n}\nreturn $$m1.result;`);
		expect(run()).to.deep.equal([2, 1]);
	});
	it('Integer aus TypeScript wird an der Grenze umgewandelt', () => {
		const root = resolve('/emitter-bundle-test');
		const files = {
			[join(root, 'main.jul')]: '(count) = import(§./util.ts§)\nc = count()',
			[join(root, 'util.ts')]: 'export function count(): bigint { return 1n; }',
		};
		const documents: ParsedDocuments = {};
		loadFile(join(root, 'main.jul'), documents, createInMemoryHost(files));
		const { compiled } = emitToJs(documents[join(root, 'main.jul')]!, files[join(root, 'main.jul')]!, '', './runtime.js', './test-runtime.js', documents, {
			bundle: {
				moduleJs: '$$m1',
				getModuleJs: filePath => filePath === join(root, 'util.ts') ? '$$require(2)' : undefined,
			},
		});
		expect(compiled.split('\n')[0]).to.equal('const count = _fromTs($$require(2).count, ["f",[],null,"i"]);');
	});
	it('YAML legt den Wert in der Bindung ab', () => {
		const filePath = join(resolve('/emitter-bundle-test'), 'data.yaml');
		const code = 'a: 1\nb: text';
		const documents: ParsedDocuments = {};
		loadFile(filePath, documents, createInMemoryHost({ [filePath]: code }));
		const { compiled } = emitToJs(documents[filePath]!, code, '', './runtime.js', './test-runtime.js', documents, {
			bundle: { moduleJs: '$$m1', getModuleJs: () => undefined },
		});
		expect(compiled).to.equal('var $$m1 = {"a":1,"b":"text"};');
	});
});

//#endregion Bundle-Modus

//#region Fehler im Code

const errorRoot = resolve('/emitter-fehler-test');

/**
 * Lädt und emittiert main.jul wie der Testlauf, samt Importen über den Loader. Der Code ist
 * unvollständig oder hat Fehler, der Emitter muss trotzdem durchlaufen.
 */
function emitWithErrors(code: string, otherFiles: { [fileName: string]: string; } = {}, fileName = 'main.jul'): string {
	const filePath = join(errorRoot, fileName);
	const files = Object.fromEntries(Object.entries(otherFiles).map(([fileName, fileCode]) => [join(errorRoot, fileName), fileCode]));
	const documents: ParsedDocuments = {};
	loadFile(filePath, documents, createInMemoryHost({ ...files, [filePath]: code }));
	const document = documents[filePath]!;
	// Nur die Runtime-Importe weglassen, ein Import der fehlenden Datei muss sichtbar bleiben.
	return emitToJs(document, code, '', './runtime.js', './test-runtime.js', documents, { checkAssertions: true }).compiled
		.split('\n')
		.filter(line => !/^import \{[^}]*\} from '\.\/(test-)?runtime\.js';$/.test(line))
		.join('\n');
}

/**
 * Der Emitter läuft durch und erzeugt syntaktisch gültiges JS, was es tut, ist offen.
 */
const expectValidJs = reportAtCaller((code: string, fileName?: string) => {
	const js = emitWithErrors(code, {}, fileName);
	const syntaxErrors = typescript.transpileModule(js, { reportDiagnostics: true }).diagnostics ?? [];
	expect(syntaxErrors.map(error => typescript.flattenDiagnosticMessageText(error.messageText, '\n'))).to.deep.equal([]);
});

describe('Emitter mit Fehlern im Code', () => {
	it('Dereferenz ohne Feld', () => {
		expectValidJs('d = [a = 1]\nx = d/\nlog(x)');
	});
	it('Punkt ohne Funktion', () => {
		expectValidJs('x = 1.\nlog(x)');
	});
	it('assert ohne Bedingung', () => {
		expectValidJs('f = (a: Integer) =>\n\tassert(§m§)\n\ta\nlog(f(1))');
	});
	it('assume ohne Argumente', () => {
		expectValidJs('x = assume()\nlog(x)');
	});
	it('assume mit Spread', () => {
		expectValidJs('l = [1 Integer]\nx = assume(...l)\nlog(x)');
	});
	it('benannte Argumente mit Spread', () => {
		expectValidJs('f = (a: Integer) => a\nlog(f(a = 1 ...[b = 2]))');
	});
	it('Definition ohne Wert im Rumpf', () => {
		expectValidJs('f = (a: Integer) =>\n\tb = \n\ta\nlog(f(1))');
	});
	it('test ohne Callback', () => {
		expectValidJs('test(§a§)', 'main.test.jul');
	});
	it('Dictionary-Feld ohne Wert wird undefined', () => {
		expect(emitWithErrors('d = [a = ]\nlog(d)')).to.equal('export const d = {\'a\': undefined};\nlog(d)');
	});
	it('import ohne Pfad wird undefined', () => {
		expect(emitWithErrors('a = import()\nlog(a)')).to.equal('export const a = undefined;\nlog(a)');
	});
	it('Wertimport einer fehlenden Datei wird undefined', () => {
		expect(emitWithErrors('a = import(§./fehlt.jul§)\nlog(a)')).to.equal('export const a = undefined;\nlog(a)');
	});
	it('Destructuring-Import einer fehlenden Datei wird undefined', () => {
		expect(emitWithErrors('(a b) = import(§./fehlt.jul§)\nlog(a b)')).to.equal('export const a = undefined;\nexport const b = undefined;\nexport default log(\n\ta,\n\tb,\n)');
	});
});

//#endregion Fehler im Code

//#region Regex

/**
 * Emittiert nach dem Check, mit Typen, und liefert die Zeile der letzten Definition.
 */
function emitLastDefinition(code: string): string {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '', 'dummy.jul', '');
	return withoutImports(compiled).split('\n').at(-1)!;
}

const expectRegexEmit = reportAtCaller((code: string, lastDefinitionJs: string) => {
	expect(emitLastDefinition(code)).to.equal(lastDefinitionJs);
});

describe('Emitter regex', () => {
	it('ohne Interpolation ein Regex-Literal', () => {
		expectRegexEmit('p = regex§^(?<year>[0-9]{4})$§', 'export const p = /^(?<year>[0-9]{4})$/;');
	});
	it('ein Schrägstrich wird escaped', () => {
		expectRegexEmit('p = regex§a/b[/]§', 'export const p = /a\\/b[\\/]/;');
	});
	it('ein escapter Schrägstrich bleibt', () => {
		expectRegexEmit('p = regex§a\\/b§', 'export const p = /a\\/b/;');
	});
	it('ein leeres Pattern ist kein Kommentar', () => {
		expectRegexEmit('p = regex§§', 'export const p = /(?:)/;');
	});
	it('ein ungültiges Pattern wird new RegExp', () => {
		expectRegexEmit('p = regex§(a§', 'export const p = new RegExp(\'(a\');');
	});
	it('mit Interpolation setzt die Runtime das Pattern zusammen', () => {
		expectRegexEmit('inner = regex§x§\np = regex§^§(inner)+$§', 'export const p = _createRegex([\'^\', \'+$\'], [inner]);');
	});
	it('mit unbekannten Gruppen ohne zu werfen', () => {
		expect(emitCheckedFunctionBody('f = (inner: Regex) => regex§^§(inner)$§'))
			.to.equal('\n\t\treturn _tryCreateRegex([\'^\', \'$\'], [inner])');
	});
	it('das erzeugte Literal matcht wie das Pattern', () => {
		const js = emitLastDefinition('p = regex§^a/(?<rest>.*)$§').replace('export const p = ', 'return ').replace(/;$/, '');
		const pattern = new Function(js)() as RegExp;
		expect('a/bc'.match(pattern)?.groups).to.deep.equal({ rest: 'bc' });
	});
});

//#endregion Regex

//#region Coverage

interface CoverageEmit {
	js: string;
	coverageIds: number[];
	/**
	 * Die Knoten-Ids aller Funktionsliterale im Baum, in Quelltextreihenfolge.
	 */
	literalIds: number[];
}

function emitForCoverage(code: string, coverage: boolean): CoverageEmit {
	const parsed = parseCode(code, 'dummy.jul');
	checkTypes(parsed, {});
	const errors = parsed.checked!.errors.filter(error => errorInfos[error.code].severity === 'error');
	expect(errors.map(error => error.message)).to.deep.equal([]);
	const expressions = parsed.checked!.expressions!;
	const { js, coverageIds } = syntaxTreeToJsWithMappings(parsed.checkResult!, expressions, './runtime.js', 'dummy.jul', './test-runtime.js', { coverage });
	const literalIds: number[] = [];
	const collect = (expression: PositionedExpression): undefined => {
		if (expression.type === 'functionLiteral') {
			literalIds.push(expression.id!);
		}
		return forEachChild(expression, collect);
	};
	expressions.forEach(collect);
	return { js, coverageIds, literalIds };
}

/**
 * Das JS mit Coverage, ohne Zähler, Zähler-Array und dessen Import.
 */
function withoutCoverage(js: string): string {
	return js
		.replaceAll(/\n\t*_coverageCounts\[\d+\]\+\+;/g, '')
		.replace(/^const _coverageCounts = .*\n/m, '')
		.replace(/^import \{ _coverageCounters \} from '\.\/test-runtime\.js';\n/m, '');
}

/**
 * Bis auf die Zähler dasselbe JS wie ohne Coverage, also keine Entscheidung des Emitters gekippt, und
 * je emittiertem Funktionsliteral genau ein Zähler.
 */
const expectCoverageNeutral = reportAtCaller((code: string, counterCount: number) => {
	const withCoverage = emitForCoverage(code, true);
	expect(withoutCoverage(withCoverage.js)).to.equal(emitForCoverage(code, false).js);
	expect(withCoverage.js.match(/_coverageCounts\[\d+\]\+\+;/g) ?? []).to.have.length(counterCount);
	expect(new Set(withCoverage.coverageIds).size).to.equal(counterCount);
});

describe('Emitter Coverage', () => {
	it('ohne Option weder Zähler noch Import', () => {
		const { js, coverageIds } = emitForCoverage('f = (x: Integer) => x', false);
		expect(js).to.not.contain('_coverage');
		expect(coverageIds).to.deep.equal([]);
	});
	it('ein Funktionsliteral zählt als erste Anweisung im Rumpf', () => {
		const { js, literalIds } = emitForCoverage('f = (x: Integer) => x', true);
		expect(js).to.contain(`(x) => {\n\t\t_coverageCounts[${literalIds[0]}]++;\n\t\treturn x`);
	});
	it('das Zähler-Array kommt aus der Test-Runtime, unter dem Pfad der Datei', () => {
		const { js, literalIds } = emitForCoverage('f = (x: Integer) => x', true);
		expect(js).to.contain(`import { _coverageCounters } from './test-runtime.js';\nconst _coverageCounts = _coverageCounters('dummy.jul', ${literalIds[0]! + 1});\n`);
	});
	it('eine Datei ohne Funktionsliterale legt das Array trotzdem an', () => {
		const { js } = emitForCoverage('x = 1', true);
		expect(js).to.contain(`const _coverageCounts = _coverageCounters('dummy.jul', 0);`);
	});
	it('Funktionsliteral bleibt bis auf den Zähler gleich', () => {
		expectCoverageNeutral('f = (x: Integer) => x\ng = () => f(1)', 2);
	});
	it('Arme als if-Blöcke bleiben bis auf die Zähler gleich', () => {
		expectCoverageNeutral(`f = (x: Or(Text List(Integer) [name: Text])) =>
	x ?
		[Text] => 1
		[List(Integer)] => 2
	3`, 4);
	});
	it('Arme als ?:-Kette bleiben bis auf die Zähler gleich', () => {
		expectCoverageNeutral(`f = (x: Or([] Text)) =>
	y = x ?
		[Empty] => 1
		() => 2
	y`, 3);
	});
	it('Arme über _branch bleiben bis auf die Zähler gleich', () => {
		expectCoverageNeutral(`f = (x: Or(Text [length: 3] [length: 4])) =>
	x ?
		[[length: 3]] => 1
	2`, 3);
	});
	it('Tail-Call bleibt bis auf die Zähler gleich', () => {
		expectCoverageNeutral(`f = (n: Integer sum: Integer) =>
	n ?
		[0] => sum
	f(subtract(n 1) add(sum n))`, 3);
	});
	it('Tail-Call zählt den Aufruf vor der Schleife, nicht jeden Durchlauf', () => {
		const { js, literalIds } = emitForCoverage(`f = (n: Integer sum: Integer) =>
	n ?
		[0] => sum
	f(subtract(n 1) add(sum n))`, true);
		expect(js).to.contain(`_coverageCounts[${literalIds[0]}]++;\n\t\twhile (true) {`);
	});
	it('Callback als Schleife bleibt bis auf den Zähler gleich', () => {
		expectCoverageNeutral('values = [1 2 3]\nresult = values.map((value) => add(value 10))', 1);
	});
	it('Callback als Schleife zählt je Durchlauf', () => {
		const { js, literalIds } = emitForCoverage('values = [1 2 3]\nresult = values.map((value) => add(value 10))', true);
		expect(js.indexOf(`_coverageCounts[${literalIds[0]}]++;`)).to.be.greaterThan(js.indexOf('for (let _listIndex'));
	});
	it('ein unerreichbarer Arm bekommt keinen Zähler', () => {
		const { coverageIds, literalIds } = emitForCoverage(`f = (x: Integer) =>
	x ?
		[1] => 1
		(t: Text) => 2
	3`, true);
		// f, die beiden Arme und der flache Rest nach dem Branching, der ebenfalls ein Arm ist
		expect(literalIds).to.have.length(4);
		expect(coverageIds).to.have.members([literalIds[0], literalIds[1], literalIds[3]]);
	});
	it('constant folding emittiert ohne Zähler', () => {
		const parsed = parseCode('f = (x: Integer) => x', 'dummy.jul');
		checkTypes(parsed, {});
		const literal = (parsed.checked!.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
		expect(functionLiteralToEvaluableJs(getFileCheckResult(parsed), literal)).to.not.contain('_coverage');
	});
	it('mit Fehlern im Code entsteht gültiges JS', () => {
		const filePath = join(errorRoot, 'main.jul');
		const code = 'f = (a: Integer) =>\n\tb = \n\ta ?\n\t\t[1] => \n\ta\nlog(f(1))';
		const documents: ParsedDocuments = {};
		loadFile(filePath, documents, createInMemoryHost({ [filePath]: code }));
		const js = emitToJs(documents[filePath]!, code, '', './runtime.js', './test-runtime.js', documents, { coverage: true }).compiled;
		const syntaxErrors = typescript.transpileModule(js, { reportDiagnostics: true }).diagnostics ?? [];
		expect(syntaxErrors.map(error => typescript.flattenDiagnosticMessageText(error.messageText, '\n'))).to.deep.equal([]);
		expect(js).to.contain('_coverageCounts[');
	});
});

//#endregion Coverage

//#region Namen anonymer Funktionen

const expectNamedBody = reportAtCaller((code: string, bodyJs: string) => {
	expect(emitCheckedFunctionBody(code)).to.equal(bodyJs);
});

describe('Emitter Namen anonymer Funktionen', () => {
	it('Callback heißt nach Definition und aufgerufener Funktion, gezählt je Art', () => {
		expectNamedBody(`g = (h: Any) => h
f = () =>
	log(g((a) => a) g((b) => b))`, `
		let f$g1, f$g2;
		return log(
			g((f$g1 = (a) => {
						return a
					})),
			g((f$g2 = (b) => {
						return b
					})),
		)`);
	});
	// In einem Funktionsrumpf wird das Argument einer ?-Kette in eine Hilfsvariable gezogen, das Ergebnis
	// ebenso: kein Arrow um das Argument, die Reihenfolge der Auswertung bleibt.
	it('das Argument einer ?-Kette wird vorgezogen statt in ein Arrow gelegt', () => {
		expectNamedBody(`g = (y: Or([] Text)) => y
f = (x: Or([] Text)) =>
	r = add(
		g(x) ?
			[Text] => 1
			() => 2
		0
	)
	r.add(1)`, `
		const _t0 = g(x);
		const _t1 = _t0 !== undefined
			? 1
			: 2;
		const r = ((_t1) + 0);
		return _addInteger(r, 1)`);
	});
	// Auf oberster Ebene wird nicht vorgezogen. Das Präfix-Argument wird vor der IIFE emittiert, läuft aber
	// in ihr. Läge die Deklaration außen, finge die IIFE die Variable ein.
	it('Listenschleife als IIFE deklariert die Namen ihres Präfix-Arguments', () => {
		const parsed = parseCode(`xs = [1 2]
r = log(xs.filter((value) => value.equal(1)).map((value) => [value]))`, 'dummy.jul');
		checkTypes(parsed, {});
		const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '', 'dummy.jul');
		expect(withoutImports(compiled)).to.contain(`export const r = log((r$map1 = () => {
			let r$filter1;
			const _listValues = (r$filter1 = () => {
			const _listValues = xs;`);
	});
	// Im Funktionsrumpf werden beide Listenschleifen nacheinander vor die Anweisung gezogen.
	it('verkettete Listenschleifen im Argument werden nacheinander vorgezogen', () => {
		expectNamedBody(`f = (xs: List(Integer)) =>
	log(xs.filter((value) => value.equal(1)).map((value) => [value]))`, `
		let _listOut0;
		_list0: {
			const _listValues = xs;
			if (!_listValues) {
				_listOut0 = undefined;
				break _list0;
			}
			const _listResult = [];
			for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
				const value = _listValues[_listIndex];
				if (value === 1) {
					_listResult.push(_listValues[_listIndex]);
				}
			}
			_listOut0 = _listResult.length ? _listResult : undefined;
		}
		let _listOut1;
		_list1: {
			const _listValues = _listOut0;
			if (!_listValues) {
				_listOut1 = undefined;
				break _list1;
			}
			const _listResult = [];
			for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {
				const value = _listValues[_listIndex];
				_listResult.push([value]);
			}
			_listOut1 = _listResult.length ? _listResult : undefined;
		}
		return log(_listOut1)`);
	});
	it('auf oberster Ebene steht die Deklaration am Anfang des Moduls', () => {
		const parsed = parseCode('x = log((a) => a)', 'dummy.jul');
		checkTypes(parsed, {});
		const compiled = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '', 'dummy.jul');
		expect(withoutImports(compiled)).to.equal(`let x$log1;
export const x = log((x$log1 = (a) => {
			return a
		}));`);
	});
});

//#endregion Namen anonymer Funktionen
