import { expect } from 'chai';
// Lädt die core-lib für den Checker
import './node-host.js';
import { parseCode } from '../parser/parser.js';
import { checkTypes } from '../checker/checker.js';
import { getFileCheckResult } from '../checker/check-result.js';
import { syntaxTreeToJs } from './emitter.js';
import * as runtime from '../runtime/runtime.js';

/**
 * Differenzprüfung des Branch-Dispatch (getBranchDispatch): Für ein branching über einem typisierten
 * Argument wählt der Emitter den branch per billigem Test statt mit _branch und dem vollen Typcheck.
 * Das ist nur richtig, wenn für jeden Wert des Argumenttyps derselbe branch herauskommt. Der Test
 * emittiert denselben Code zweimal, mit Typinformation (Dispatch) und ohne (_branch), und vergleicht
 * die Ergebnisse für alle Werte eines Werteraums, die den Argumenttyp erfüllen.
 */

/**
 * Die Import-Zeilen am Anfang, der Code bekommt die Runtime-Exporte als Parameter
 */
const importLinesRegex = /^(import \{[^}]*\} from '[^']*';\n)*/;

type Emitted = { T: runtime.RuntimeType; f: (...args: unknown[]) => unknown; };

function runModule(js: string): Emitted {
	const body = js.replace(importLinesRegex, '').replaceAll(/^export const /gm, 'const ')
		+ '\nreturn { T: T, f: f };';
	const runtimeNames = Object.keys(runtime);
	return new Function(...runtimeNames, body)(...runtimeNames.map(name => (runtime as { [name: string]: unknown; })[name]));
}

//#region Werteraum

const textLiteralRegex = /§([^§]*)§/g;
const fieldNameRegex = /(\w+):/g;
/** Die Parameter von f, keine Feldnamen */
const parameterNames = ['x', 'n'];

/**
 * Zahlen, Texte und sonstige Laufzeitarten, Texte zusätzlich die Literale aus dem Code
 */
function getScalarValues(code: string): unknown[] {
	const texts = new Set(['', 'a', 'b', 'z']);
	for (const match of code.matchAll(textLiteralRegex)) {
		texts.add(match[1]!);
	}
	return [
		undefined, true, false,
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, -1, 0.5, -1.5,
		9007199254740991, 2n ** 53n, -(2n ** 53n), 2n ** 64n,
		...texts,
		new Error('e'), new Date(0), /a/, () => 1,
	];
}

/**
 * Skalare, Listen daraus und Records mit den Feldnamen aus dem Code, je mit einem und zwei Feldern
 */
function getValues(code: string): unknown[] {
	const scalars = getScalarValues(code);
	const definedScalars = scalars.filter(value => value !== undefined);
	const fieldNames = [...new Set([...code.matchAll(fieldNameRegex)].map(match => match[1]!))]
		.filter(name => !parameterNames.includes(name));
	const fieldValues = [undefined, 1, 0, -1, 1.5, 'a', ...definedScalars.filter(value => typeof value === 'string')];
	const records: unknown[] = [];
	fieldNames.forEach((name, index) => {
		fieldValues.forEach(value => {
			records.push({ [name]: value });
		});
		fieldNames.slice(index + 1).forEach(otherName => {
			fieldValues.forEach(value => {
				fieldValues.forEach(otherValue => {
					records.push({ [name]: value, [otherName]: otherValue });
				});
			});
		});
	});
	// Ein Feld mit Empty fehlt zur Laufzeit
	const cleanRecords = records
		.map(record => Object.fromEntries(Object.entries(record as object).filter(([, value]) => value !== undefined)))
		// Ein leeres Dictionary ist Empty
		.filter(record => Object.keys(record).length);
	return [
		...scalars,
		...definedScalars.map(value => [value]),
		[1, 'a'], [1, 2], [undefined],
		...cleanRecords,
	];
}

//#endregion Werteraum

function describeResult(result: unknown): unknown {
	return result instanceof Error
		? 'no branch matched'
		: result;
}

function valueToText(value: unknown): string {
	return String(JSON.stringify(value, (_key, inner) => typeof inner === 'bigint' ? `${inner}n` : inner) ?? value);
}

/**
 * f = (x: T) => x ? mit den branches, eingerückt: ein branch (mit =>) unter dem ?, der Rest daneben
 */
function getBranchingCode(type: string, branches: string): string {
	return `T = ${type}
f = (x: T) =>
	x ?
${branches.split('\n').map(line => line.includes(' => ') ? `\t\t${line}` : `\t${line}`).join('\n')}`;
}

/**
 * Dieselben branches mit Selbstaufruf in Tail-Position, damit der Emitter f als Schleife mit if-Kette
 * ausgibt (tailExpressionToJs) statt als ?:-Kette: Jeder Wert v wird zu n ? [0] => f(x 1), darunter v.
 * f(value 0) läuft damit genau ein zweites Mal durch die if-Kette über x und liefert dann v.
 */
function getTailCode(type: string, branches: string): string {
	const tailCall = (indent: string): string => `${indent}n ?\n${indent}\t[0] => f(x 1)\n`;
	return `T = ${type}
f = (x: T n: Integer) =>
	x ?
${branches.split('\n').map(line => {
		const arrowIndex = line.indexOf(' => ');
		return arrowIndex < 0
			? `${tailCall('\t')}\t${line}`
			: `\t\t${line.slice(0, arrowIndex)} =>\n${tailCall('\t\t\t')}\t\t\t${line.slice(arrowIndex + 4)}`;
	}).join('\n')}`;
}

/**
 * Die branches mit Einrückung `indent`, eine Restzeile als Catch-all () => …
 */
function getCatchAllBranches(branches: string, indent: string): string {
	return branches.split('\n').map(line => line.includes(' => ') ? `${indent}${line}` : `${indent}() => ${line}`).join('\n');
}

/**
 * Das branching als Argument eines Aufrufs statt in Return-Position, damit der Emitter die ?:-Kette mit
 * den branches als Arrow ausgibt (branchDispatchToJs).
 */
function getExpressionCode(type: string, branches: string): string {
	return `T = ${type}
g = (v: Any) => v
f = (x: T) =>
	g(
		x ?
${getCatchAllBranches(branches, '\t\t\t')}
	)`;
}

/**
 * Das branching als Wert einer Definition: if-Blöcke in einem benannten Block (branchingDefinitionToJs).
 */
function getDefinitionCode(type: string, branches: string): string {
	return `T = ${type}
f = (x: T) =>
	result = x ?
${getCatchAllBranches(branches, '\t\t')}
	result`;
}

/**
 * Das branching als Ergebnis des Callbacks einer inline erzeugten Listenschleife: if-Blöcke mit step und
 * continue (inlinedListStatementsToJs).
 */
function getCallbackCode(type: string, branches: string): string {
	return `T = ${type}
f = (x: T) =>
	[1].aggregate(
		Any
		[]
		(accumulator value) =>
			x ?
${getCatchAllBranches(branches, '\t\t\t\t')}
	)`;
}

/**
 * Wie der Emitter das branching ausgibt: statement in Return-Position als if-Blöcke (branchingStatementsToJs),
 * tail als Schleife mit if-Blöcken, expression als ?:-Kette ohne Arrows oder vorgezogen als if-Blöcke,
 * definition und callback als if-Blöcke mit Ausgang statt return.
 */
type EmitForm = 'statement' | 'tail' | 'expression' | 'definition' | 'callback';

/**
 * Die Werte des Werteraums, die den Argumenttyp erfüllen und für die Dispatch und _branch
 * verschiedene Ergebnisse liefern. Vorher die Prüfung, dass überhaupt ein Dispatch in der erwarteten
 * Form emittiert wird und der Werteraum den Typ trifft.
 */
function getDispatchDifferences(type: string, branches: string, form: EmitForm = 'statement'): string[] {
	const code = {
		statement: getBranchingCode,
		tail: getTailCode,
		expression: getExpressionCode,
		definition: getDefinitionCode,
		callback: getCallbackCode,
	}[form](type, branches);
	const parsed = parseCode(code, 'dummy.jul');
	const referenceJs = syntaxTreeToJs(getFileCheckResult(parsed), parsed.syntax.expressions!, '');
	checkTypes(parsed, {});
	expect(parsed.checked?.errors, 'Typfehler').to.deep.equal([]);
	const dispatchJs = syntaxTreeToJs(parsed.checkResult!, parsed.checked!.expressions!, '');
	expect(dispatchJs, 'kein Dispatch emittiert').not.to.contain('_branch(');
	switch (form) {
		case 'statement':
		case 'definition':
		case 'callback':
			// Die branches stehen inline, kein Arrow wird an Ort und Stelle aufgerufen.
			expect(dispatchJs, 'branch als IIFE emittiert').not.to.contain('})()');
			break;
		case 'tail':
			expect(dispatchJs, 'keine Schleife emittiert').to.contain('continue;');
			break;
		case 'expression':
			expect(dispatchJs, 'branch als IIFE emittiert').not.to.contain('})()');
			break;
	}
	const dispatch = runModule(dispatchJs);
	const reference = runModule(referenceJs);
	const values = getValues(code).filter(value => runtime._isOfType(value, dispatch.T));
	expect(values, 'kein Wert des Werteraums erfüllt den Argumenttyp').not.to.be.empty;
	return values.flatMap(value => {
		const dispatchResult = describeResult(dispatch.f(value, 0));
		const referenceResult = describeResult(reference.f(value, 0));
		return runtime.deepEqual(dispatchResult, referenceResult)
			? []
			: [`${valueToText(value)}: Dispatch ${valueToText(dispatchResult)}, _branch ${valueToText(referenceResult)}`];
	});
}

/**
 * Je Fall Argumenttyp und branches (eine Zeile je branch, ohne Einrückung, der letzte darf ein
 * Wert ohne Kopf sein)
 */
const cases: Array<[name: string, type: string, branches: string]> = [
	['Empty gegen Record', 'Or([] [a: Integer b: Text])', '[[a: Integer b: Text]] => 1\n2'],
	['Laufzeitarten', 'Or(Text List(Integer) [name: Text])', '[Text] => 1\n[List(Integer)] => 2\n3'],
	['Literal', 'Integer', '[1] => 1\n2'],
	['Parameter-Kopf', 'Or([] Text)', '(t: Text) => t\n§leer§'],
	['erster branch deckt alles ab', 'Text', '[Text] => 1'],
	['nicht erschöpfend', 'Or(Text Integer)', '[Text] => 1'],
	['letzter Literal-branch fängt den Rest', 'Or(§a§ §b§)', '[§a§] => 1\n[§b§] => 2'],
	['branch ohne mögliche Werte entfällt', 'Or([] §a§)', '[§a§] => 1\n[Text] => 2\n3'],
	['unterscheidendes Feld', 'Or([kind: §circle§ radius: Float] [kind: §rect§ width: Float])', '[[kind: §circle§ radius: Float]] => 1\n2'],
	['Error gegen Record mit Grenze', 'Or(Error [a: PositiveInteger])', '[Error] => 1\n2'],
	['Empty gegen Record mit Grenze', 'Or([] [a: PositiveInteger])', '[Empty] => 1\n2'],
	['Kopf Record mit Grenze', 'Or([] [a: PositiveInteger])', '[[a: PositiveInteger]] => 1\n2'],
	['unterscheidendes Feld neben Grenze', 'Or([kind: §a§ id: PositiveInteger] [kind: §b§ id: PositiveInteger])', '[[kind: §a§ id: PositiveInteger]] => 1\n2'],
	['Text gegen PositiveInteger', 'Or(Text PositiveInteger)', '[Text] => 1\n2'],
	['Kopf PositiveInteger auf Or([] PositiveInteger)', 'Or([] PositiveInteger)', '[PositiveInteger] => 1\n2'],
	['Record mit engerem Feld ist Teilmenge', 'Or(Text [a: PositiveInteger])', '[[a: Integer]] => 1\n2'],
	['Kopf PositiveInteger auf Integer', 'Integer', '[PositiveInteger] => 1\n2'],
	['Kopf PositiveInteger auf Or([] Integer)', 'Or([] Integer)', '[PositiveInteger] => 1\n2'],
	['Union von Text-Literalen', 'Or(§draw§ §standby§ §main1§ §battle§ §main2§ §end§)', '[Or(§draw§ §standby§)] => 1\n[Or(§main1§ §main2§)] => 2\n[Or(§battle§)] => 3\n4'],
	['Union von Integer-Literalen mit Empty', 'Or([] 1 2 3 4 5 6 7 8)', '[Or([] 1 2 3 4)] => 0\n[Or(5 6)] => 1\n2'],
	['Union von Literalen, Glieder außerhalb des Kopfs', 'Or(§a§ §b§ §c§)', '[Or(§a§ §z§)] => 1\n2'],
	['Union von Literalen gegen andere Laufzeitart', 'Or(§a§ §b§ Integer)', '[Or(§a§ §b§)] => 1\n2'],
	['GreaterInteger', 'Integer', '[GreaterInteger(1)] => 1\n2'],
	['LessInteger', 'Integer', '[LessInteger(1)] => 1\n2'],
	['Grenze gegen andere Laufzeitart', 'Or(Text Integer)', '[GreaterInteger(1)] => 1\n2'],
	['Grenze statisch erfüllt', 'GreaterInteger(5)', '[GreaterInteger(1)] => 1'],
	['Not(Integer) auf Or([] PositiveInteger)', 'Or([] PositiveInteger)', '[Not(Integer)] => 1\n2'],
	['Not(Liste)', 'Or([] List(Integer))', '[Not(List(Integer))] => 1\n2'],
	['Not(Literal)', 'Or(§up§ §down§)', '[Not(§up§)] => 1\n2'],
	['Not(Union von Literalen)', 'Or([] 1 2)', '[Not(Or(1 2))] => 1\n2'],
	['Not(Record) mit unterscheidendem Feld', 'Or([kind: §circle§ radius: Float] [kind: §rect§ width: Float])', '[Not([kind: §circle§ radius: Float])] => 1\n2'],
	['nach Not(Text) bleibt Text', 'Or([] Text)', '[Not(Text)] => 1\n[Text] => 2'],
	['Float gegen Text', 'Or(Text Float)', '[Float] => 1\n2'],
	['Boolean gegen Empty', 'Or([] Boolean)', '[Boolean] => 1\n2'],
	['Boolean-Literal', 'Boolean', '[true] => 1\n2'],
	['Liste gegen Record', 'Or(List(Text) [a: Text])', '[List(Text)] => 1\n2'],
	['Dictionary gegen Text', 'Or(Text Dictionary(Integer))', '[Text] => 1\n2'],
	['Error gegen Text', 'Or(Error Text)', '[Error] => 1\n2'],
	['Date gegen Empty', 'Or([] Date)', '[Empty] => 1\n2'],
	['Empty gegen Liste mit Any', 'Or([] List(Any))', '[Empty] => 1\n2'],
	['Liste mit Any gegen Text', 'Or(Text List(Any))', '[Text] => 1\n2'],
	['Record mit Any gegen Empty', 'Or([] [a: Any])', '[Empty] => 1\n2'],
	['Empty gegen And mit Not', 'Or([] And(PositiveInteger Not(GreaterInteger(5))))', '[Empty] => 1\n2'],
	['Kopf PositiveInteger auf And mit Not', 'Or([] And(Integer Not(0)))', '[PositiveInteger] => 1\n2'],
	['And mit Not liegt ganz im Kopf', 'Or([] And(PositiveInteger Not(GreaterInteger(3))))', '[PositiveInteger] => 1\n2'],
	['Grenze auf And mit Not', 'Or(Text And(Integer Not(GreaterInteger(5))))', '[GreaterInteger(2)] => 1\n2'],
	['Text gegen And mit Not', 'Or(Text And(Integer Not(0)))', '[Text] => 1\n2'],
	['Literal auf And mit Not', 'And(Integer Not(0))', '[1] => 1\n2'],
	['Union von Literalen gegen Text', 'Or(Text Integer)', '[Or(§a§ §b§)] => 1\n2'],
	['Union von Literalen gegen Integer', 'Or([] Integer)', '[Or(1 2)] => 1\n2'],
	['Union von Text-Literalen gegen Text mit Empty', 'Or([] Text)', '[Or(§replay§ §simulate§)] => 1\n2'],
	['Not(Union von Literalen) gegen Integer-Bereich', 'And(PositiveInteger Not(GreaterInteger(8)))', '[Not(Or(1 2 3 4 5))] => 1\n2'],
	// Nach dem Not-branch bleibt Text möglich (§a§ und §b§): Der folgende branch muss noch testen.
	['Not(Union von Literalen) mit folgendem branch', 'Or(Text Integer)', '[Not(Or(§a§ §b§))] => 1\n[§a§] => 2\n3'],
	['Boolean gegen Union seiner Literale', 'Or([] Boolean)', '[Or(true false)] => 1\n2'],
	['Union von Literalen gegen Text, danach Text', 'Or([] Text)', '[Or(§a§ §b§)] => 1\n[Text] => 2\n3'],
	['unterscheidendes Feld neben Empty', 'Or([] [type: §pass§] [type: §attack§ id: Integer])', '[[type: §pass§]] => 1\n2'],
	['Union von Records als Kopf', 'Or([type: §a§] [type: §b§ id: Integer] [type: §c§])', '[Or([type: §a§] [type: §b§ id: Integer])] => 1\n2'],
	['Not(Union von Records) neben Empty, danach Record', 'Or([] [type: §a§] [type: §b§] [type: §c§])', '[Not(Or([type: §a§] [type: §b§]))] => 1\n[[type: §a§]] => 2\n3'],
	['Union von Records als Kopf neben Empty und Text', 'Or([] Text [type: §a§] [type: §b§])', '[Or([type: §a§])] => 1\n[Text] => 2\n3'],
	['Feld mit Union aus Literalen', 'Or([] [event: Or(§a§ §b§)] [event: §c§ id: Integer] [event: Or(§d§ §e§)])', '[Or([event: Or(§a§ §b§)] [event: §c§ id: Integer])] => 1\n[[event: Or(§d§ §e§)]] => 2\n3'],
	['Not(Record mit Union aus Literalen im Feld)', 'Or([event: Or(§a§ §b§)] [event: §c§ id: Integer])', '[Not([event: Or(§a§ §b§)])] => 1\n2'],];

describe('Differenzprüfung des Branch-Dispatch gegen _branch, Return-Position (if-Blöcke)', () => {
	for (const [name, type, branches] of cases) {
		it(name, () => {
			expect(getDispatchDifferences(type, branches)).to.deep.equal([]);
		});
	}
});

describe('Differenzprüfung des Branch-Dispatch gegen _branch, Argument eines Aufrufs (?:-Kette)', () => {
	for (const [name, type, branches] of cases) {
		it(name, () => {
			expect(getDispatchDifferences(type, branches, 'expression')).to.deep.equal([]);
		});
	}
});

describe('Differenzprüfung des Branch-Dispatch gegen _branch, Wert einer Definition (if-Blöcke im benannten Block)', () => {
	for (const [name, type, branches] of cases) {
		it(name, () => {
			expect(getDispatchDifferences(type, branches, 'definition')).to.deep.equal([]);
		});
	}
});

describe('Differenzprüfung des Branch-Dispatch gegen _branch, Ergebnis eines Listen-Callbacks (if-Blöcke mit continue)', () => {
	for (const [name, type, branches] of cases) {
		it(name, () => {
			expect(getDispatchDifferences(type, branches, 'callback')).to.deep.equal([]);
		});
	}
});

/**
 * Fälle, für die der Emitter keine Schleife ausgibt: Ein branch mit Test never wird nicht emittiert,
 * analyzeTailCalls zählt sein Funktionsliteral aber als fremde Closure und verzichtet auf die Schleife.
 */
const casesWithoutLoop = ['branch ohne mögliche Werte entfällt'];

describe('Differenzprüfung des Branch-Dispatch gegen _branch, Endrekursion (if-Kette)', () => {
	for (const [name, type, branches] of cases.filter(([name]) => !casesWithoutLoop.includes(name))) {
		it(name, () => {
			expect(getDispatchDifferences(type, branches, 'tail')).to.deep.equal([]);
		});
	}
});
