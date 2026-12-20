import { CheckResult, getCalledParameterNames, getTypeInfo } from '../checker/check-result.js';
import {
	Name,
	ParseBranching,
	ParseDictionaryLiteral,
	ParseExpression,
	ParseFunctionCall,
	ParseFunctionLiteral,
	ParseListValue,
	ParseParameterFields,
	ParseTextLiteral,
	ParseValueExpression,
	ParseReference,
	PositionedExpression,
	SimpleExpression,
	builtinInteger,
	CompileTimeType,
	discardName,
	forEachChild,
} from '../syntax-tree.js';
import { Positioned } from '../compiler-errors.js';
import * as runtime from '../runtime/runtime.js';
import type { JsonValue } from '../runtime/runtime.js';
import * as testRuntime from '../runtime/test-runtime.js';
import { Extension, NonEmptyArray, changeExtension, escapeReservedJsVariableName, isDefined, isTestFilePath, last } from '../util.js';
import { extname, isAbsolute } from '../path-util.js';
import { getPathExpression, getPathFromImport as getImportedPath, isImportFunction, isImportFunctionCall, isNamedFunction } from '../parser/parser.js';
import { getAssertCallArguments, getCheckedEscapableName, getJunction, getTestCallArguments, julHasDefaultExport } from '../parser/parser-utils.js';
import { BranchDispatch, BranchTest, getAssumeTest, getBranchDispatch, JsKind, LiteralValue } from '../checker/branch-dispatch.js';
import { hasArgumentSubstitution, isFunctionType, isParametersType, isSubtypeOf, resolveAlias, resolvePlaceholders, typeToString, readValueAsType } from '../checker/type-algebra.js';
import { classifyCopySource, copyingBuiltinNames } from './copy-sites.js';

const runtimeKeys = Object.keys(runtime);
const testRuntimeKeys = Object.keys(testRuntime);
/**
 * Nur beim Emittieren einer ganzen Datei nach dem Check: dann liegt die typeInfo vollständig am
 * Baum. functionLiteralToEvaluableJs läuft dagegen mitten im Checklauf (constant folding) und
 * emittiert weiter ohne Typen.
 */
let useTypeInfo = false;
/**
 * Quellpfad der gerade emittierten Datei, für die Stelle eines test-Aufrufs.
 */
let sourceFilePath = '';
/**
 * Der äußerste Aufruf in der Bedingung eines assert, der gerade emittiert wird. Er läuft über
 * _assertCall, damit ein Bruch seine ausgewerteten Argumente nennen kann.
 */
let instrumentedAssertCall: ParseExpression | undefined;
/**
 * Nur beim Emittieren einer ganzen Datei: dann schreibt der Emitter an jeden Statement-Anfang einen
 * Marker mit der Quellposition, aus dem extractSourceMappings die Source Map gewinnt.
 * functionLiteralToEvaluableJs emittiert ohne Marker.
 */
let emitSourcePositions = false;
/**
 * Siehe EmitOptions.checkAssertions.
 */
let checkAssertions = false;
/**
 * Siehe EmitOptions.hasDefaultExport.
 */
let hasDefaultExport: EmitOptions['hasDefaultExport'];
/**
 * Siehe EmitOptions.bundle.
 */
let bundle: BundleEmitOptions | undefined;
/**
 * Siehe EmitOptions.coverage. Wie emitSourcePositions nur beim Emittieren einer ganzen Datei,
 * functionLiteralToEvaluableJs (constant folding) zählt nie.
 */
let emitCoverage = false;
/**
 * Die Knoten-Ids der Funktionsliterale, die beim laufenden Emit einen Zähler bekommen haben.
 */
let coverageIds: number[] = [];
/**
 * Zähler für die Labels der Blöcke, in denen eine Listenschleife oder ein branching eine Definition berechnet
 * (inlinedListDefinitionToJs, branchingDefinitionToJs). Je Datei ab 0, damit die Ausgabe nicht von anderen Dateien abhängt.
 */
let blockLabelCount = 0;
/**
 * Zähler für die Hilfsvariablen `_tN` vorgezogener Werte (siehe HoistContext). Je Datei ab 0.
 */
let temporaryCount = 0;
/**
 * Der Sammelpunkt der laufenden Anweisung, siehe HoistContext. undefined, wo nichts vorgezogen werden darf:
 * außerhalb einer Anweisung, die etwas vorzieht, und in bedingt ausgewerteten Teilen.
 */
let hoistContext: HoistContext | undefined;
/**
 * Vergebene Namen anonymer Funktionen je Präfix `<Definition>$<Art>`, siehe reserveFunctionName.
 * undefined außerhalb von syntaxTreeToJsWithMappings, also beim constant folding
 * (functionLiteralToEvaluableJs), dann bleiben anonyme Funktionen ohne Namen.
 */
let anonymousFunctionCounts: Map<string, number> | undefined;
/**
 * Je erzeugter JS-Funktion, deren Rumpf gerade emittiert wird, die Namen, die darin zugewiesen werden
 * (innerste zuletzt). Sie werden am Anfang dieser Funktion deklariert, siehe withFunctionNameScope.
 */
const functionNameScopes: string[][] = [];
/**
 * Messinstrument, siehe countCopyJs.
 */
const countCopies = typeof process !== 'undefined'
	&& process.env['JUL_COUNT_COPIES'] === '1';
//#region source map

/**
 * Die Steuerzeichen kommen in gültigem JS nur in String- und Template-Literalen vor, und deren
 * Inhalt escapen escapeStringForBacktickJs/escapeStringForSingleQuoteJs. Ein Markerzeichen im
 * erzeugten JS stammt also immer von sourcePositionMarkerJs.
 */
const markerStart = '\u0001';
const markerEnd = '\u0002';

/**
 * Zuordnung einer Stelle im erzeugten JS zu einer Stelle im Quelltext, alles 0-basiert.
 */
export interface SourceMapping {
	generatedLine: number;
	generatedColumn: number;
	sourceLine: number;
	sourceColumn: number;
}

function sourcePositionMarkerJs(expression: Positioned): string {
	return emitSourcePositions
		? `${markerStart}${expression.startRowIndex}:${expression.startColumnIndex}${markerEnd}`
		: '';
}

/**
 * Entfernt die Marker und liefert dafür je Marker die Position, an der er im bereinigten JS stand.
 */
function extractSourceMappings(markedJs: string): { js: string; mappings: SourceMapping[]; } {
	const mappings: SourceMapping[] = [];
	const chunks: string[] = [];
	let jsLength = 0;
	let generatedLine = 0;
	let lineStartIndex = 0;
	let index = 0;
	while (true) {
		const startIndex = markedJs.indexOf(markerStart, index);
		const chunk = markedJs.slice(index, startIndex < 0 ? undefined : startIndex);
		let newlineIndex = chunk.indexOf('\n');
		while (newlineIndex >= 0) {
			generatedLine++;
			lineStartIndex = jsLength + newlineIndex + 1;
			newlineIndex = chunk.indexOf('\n', newlineIndex + 1);
		}
		chunks.push(chunk);
		jsLength += chunk.length;
		if (startIndex < 0) {
			break;
		}
		const endIndex = markedJs.indexOf(markerEnd, startIndex);
		const [sourceLine, sourceColumn] = markedJs.slice(startIndex + 1, endIndex).split(':').map(Number);
		mappings.push({
			generatedLine: generatedLine,
			generatedColumn: jsLength - lineStartIndex,
			sourceLine: sourceLine!,
			sourceColumn: sourceColumn!,
		});
		index = endIndex + 1;
	}
	return { js: chunks.join(''), mappings: mappings };
}

//#endregion source map

//#region runtime import

/**
 * Ein Bezeichner im erzeugten JS, außer hinter einem einzelnen Punkt (Feldzugriff `a.map`,
 * `a?.map`). Hinter `...` steht dagegen eine Referenz.
 */
const identifierRegex = /(?<![\w$])(?<!(?:^|[^.])\.)[A-Za-z_$][\w$]*/g;

/**
 * Die Namen aus `keys`, die im erzeugten JS als Bezeichner vorkommen, in der Reihenfolge von `keys`.
 * Der Scan über den fertigen Text statt einer Sammlung beim Emittieren sieht auch die Hilfsaufrufe
 * (_branch, _callFunction, ...), die der Emitter an vielen Stellen als festen Text schreibt. Er
 * schätzt nach oben ab: Ein Builtin-Name in einem Textliteral wird mit importiert, das ist harmlos.
 * Überdeckung eines Builtins durch einen lokalen Namen gibt es nicht (JUL3203).
 */
export function getUsedRuntimeNames(js: string, keys: string[]): string[] {
	const identifiers = new Set(js.match(identifierRegex));
	return keys.filter(key => identifiers.has(key));
}

export function getRuntimeImportJs(runtimeImportPath: string, names: string[]): string {
	if (!names.length) {
		return '';
	}
	return getImportJs(`{ ${names.join(', ')} }`, runtimeImportPath);
}

/**
 * Nur *.test.jul-Dateien importieren die Test-Runtime.
 */
export function getTestRuntimeImportJs(testRuntimeImportPath: string, names: string[]): string {
	if (!names.length) {
		return '';
	}
	return getImportJs(`{ ${names.join(', ')} }`, testRuntimeImportPath);
}

//#endregion runtime import

export function syntaxTreeToJs(
	checkResult: CheckResult,
	expressions: ParseExpression[],
	runtimeImportPath: string,
	/**
	 * Wie er in Meldungen erscheinen soll. Nur für test-Aufrufe gebraucht.
	 */
	filePath: string = '',
	/**
	 * Nur für *.test.jul-Dateien gebraucht.
	 */
	testRuntimeImportPath: string = '',
	options: EmitOptions = {},
): string {
	return syntaxTreeToJsWithMappings(checkResult, expressions, runtimeImportPath, filePath, testRuntimeImportPath, options).js;
}

export interface EmitOptions {
	/**
	 * assume und assert prüfen zur Laufzeit: assume seine Behauptung, soweit der statische Typ sie
	 * offen lässt (assumeCallToJs), assert seine Bedingung (assertCallToJs). Immer unter jul test,
	 * im normalen Build nach der jul-config. Ohne ist assume die Identität, und assert fällt samt
	 * Argumenten weg.
	 */
	checkAssertions?: boolean;
	/**
	 * Ob die importierte Datei einen default-Export hat (ParsedFile.hasDefaultExport), zum Pfad
	 * relativ zur emittierten Datei, wie er im import steht. undefined, wenn die Datei nicht geladen
	 * wurde, der Import bindet dann undefined. Ohne diese Option gilt jede Datei als geladen.
	 */
	hasDefaultExport?: (importedPath: string) => boolean | undefined;
	/**
	 * Für jul test --coverage: Jedes Funktionsliteral zählt seine Aufrufe in
	 * `_coverageCounts[<Knoten-Id>]`, das Array legt die Test-Runtime unter dem Pfad der Datei an
	 * (_coverageCounters). Die Ids der gezählten Literale liefert syntaxTreeToJsWithMappings.
	 */
	coverage?: boolean;
	/**
	 * Für das Bundle statt eines ES-Moduls (Bundler): Das Modul steht im Bundle in einem eigenen
	 * Block, seine Namen bleiben darin lokal und brauchen keine Umbenennung. Nach außen geht nur
	 * moduleJs, als var, die aus dem Block hinausreicht: der Wert einer Datei mit Wert, sonst ein
	 * Objekt aller Definitionen. Statt import stehen Bindungen an die Module, die im Bundle davor
	 * stehen, am Anfang des Blocks, wie ES-Module ihre Importe vor dem übrigen Code auswerten. Ohne
	 * Import der Runtime: Sie steht im Bundle außerhalb der Blöcke. Nicht für Tests und Coverage.
	 */
	bundle?: BundleEmitOptions;
}

export interface BundleEmitOptions {
	/**
	 * Die Bindung, unter der das Modul seinen Wert ablegt. Muss mit $$ beginnen, so heißt kein Name,
	 * den der Emitter erzeugt: Ein JUL-Name beginnt mit einem Buchstaben, ein Hilfsname mit _, eine
	 * anonyme Funktion auf oberster Ebene mit $ und einem Buchstaben (reserveFunctionName). Damit
	 * verdeckt kein Name im Block die Bindungen anderer Module.
	 */
	moduleJs: string;
	/**
	 * Zum Pfad wie im import: wie das Modul im Bundle erreichbar ist. Ein JUL-Modul über seine
	 * Bindung (das Objekt seiner Definitionen bzw. sein Wert), ein fremdes Modul über seine Exporte
	 * (foreign, der default-Export ist dann ein Feld). undefined, wenn die Datei nicht geladen wurde.
	 */
	getImportedModule: (importedPath: string) => { js: string; foreign: boolean; } | undefined;
}

/**
 * Das JS einer untypisierten .json-Datei, ohne Umweg über einen Syntaxbaum. Dieselben Werte wie
 * der Baum aus jsonValueToParsedExpressions: Integer als bigint, Brüche und Dictionaries als
 * Objekte, null und leere Kollektionen als undefined.
 */
export function jsonValueToJs(value: JsonValue, bundleModuleJs?: string): string {
	const valueJs = jsonValueToJsExpression(value);
	return bundleModuleJs
		? `var ${bundleModuleJs} = ${valueJs};`
		: `export default ${valueJs}`;
}

function jsonValueToJsExpression(value: JsonValue | null): string {
	switch (typeof value) {
		case 'bigint':
			return integerToJs(value);
		case 'number':
			// _parseJson liefert ganze Zahlen im sicheren Bereich als number (kanonisch), nie einen Float
			return '' + value;
		case 'boolean':
			return '' + value;
		case 'string':
			// Ein JSON-String-Literal ist auch ein gültiges JS-Literal.
			return JSON.stringify(value);
		case 'object': {
			if (value === null) {
				return 'undefined';
			}
			if (Array.isArray(value)) {
				return `[${value.map(jsonValueToJsExpression).join(',')}]`;
			}
			const fieldsJs = Object.entries(value).map(([key, fieldValue]) => {
				return `${JSON.stringify(key)}:${jsonValueToJsExpression(fieldValue)}`;
			});
			return `{${fieldsJs.join(',')}}`;
		}
		case 'undefined':
			return 'undefined';
		default:
			throw new Error(`Unexpected jsonValue type: ${typeof value}`);
	}
}

/**
 * Wie syntaxTreeToJs, dazu je Statement (Top-Level-Ausdruck, Ausdruck in einem Funktionsrumpf) die
 * Zuordnung seines Anfangs zur Quellposition, für die Source Map, und die importierten
 * Runtime-Namen, aus denen der Compiler die verkleinerte Runtime erzeugt (shakeRuntime).
 */
export function syntaxTreeToJsWithMappings(
	checkResult: CheckResult,
	expressions: ParseExpression[],
	runtimeImportPath: string,
	filePath: string = '',
	testRuntimeImportPath: string = '',
	options: EmitOptions = {},
): { js: string; mappings: SourceMapping[]; runtimeNames: string[]; testRuntimeNames: string[]; coverageIds: number[]; } {
	const isValueFile = julHasDefaultExport(expressions);
	useTypeInfo = true;
	emitSourcePositions = true;
	sourceFilePath = filePath;
	checkAssertions = !!options.checkAssertions;
	hasDefaultExport = options.hasDefaultExport;
	if (options.bundle
		&& !options.bundle.moduleJs.startsWith('$$')) {
		throw new Error(`Bundle binding must start with $$: ${options.bundle.moduleJs}`);
	}
	bundle = options.bundle;
	emitCoverage = !!options.coverage;
	coverageIds = [];
	blockLabelCount = 0;
	temporaryCount = 0;
	hoistContext = undefined;
	anonymousFunctionCounts = new Map();
	try {
		const lastExpression = expressions.at(-1);
		const { js: statementsJs, declarationJs } = withFunctionNameScope(() => orderStatements(expressions).flatMap(expression => {
			const isDefaultExport = expression === lastExpression
				&& isValueFile;
			if (!isDefaultExport
				&& isRemovedAssert(expression)) {
				return [];
			}
			const expressionJs = expressionToJs(checkResult, expression, 0, true);
			const markerJs = sourcePositionMarkerJs(expression);
			// default export = last expression
			if (isDefaultExport) {
				return [bundle
					? `${markerJs}var ${bundle.moduleJs} = ${terminateStatementJs(expressionJs)}`
					: `${markerJs}export default ${expressionJs}`];
			}
			const isLast = expression === lastExpression
				&& !bundle;
			return [markerJs + (isLast ? expressionJs : terminateStatementJs(expressionJs))];
		}).join('\n'));
		const bundleExportJs = bundle && !isValueFile
			? bundleDefinitionsExportJs(bundle.moduleJs, expressions)
			: '';
		const bodyJs = [declarationJs, statementsJs, bundleExportJs]
			.filter(js => js !== '')
			.join('\n');
		// Auch ohne Literale: Dass das Array angelegt wurde, zeigt, dass die Datei geladen wurde.
		const coverageJs = emitCoverage
			? `const _coverageCounts = _coverageCounters(${stringToJs(filePath)}, ${coverageIds.reduce((max, id) => Math.max(max, id), -1) + 1});\n`
			: '';
		const moduleJs = coverageJs + bodyJs;
		// Die Marker stehen erst nach dem Import im Text, extractSourceMappings zählt die Zeilen des
		// Imports also mit.
		const runtimeNames = getUsedRuntimeNames(moduleJs, runtimeKeys);
		const runtimeImportJs = bundle
			? ''
			: getRuntimeImportJs(runtimeImportPath, runtimeNames);
		const testRuntimeNames = isTestFilePath(filePath) || emitCoverage
			? getUsedRuntimeNames(moduleJs, testRuntimeKeys)
			: [];
		const testRuntimeImportJs = bundle
			? ''
			: getTestRuntimeImportJs(testRuntimeImportPath, testRuntimeNames);
		return {
			...extractSourceMappings(runtimeImportJs + testRuntimeImportJs + moduleJs),
			runtimeNames: runtimeNames,
			testRuntimeNames: testRuntimeNames,
			coverageIds: coverageIds,
		};
	}
	finally {
		useTypeInfo = false;
		emitSourcePositions = false;
		sourceFilePath = '';
		checkAssertions = false;
		hasDefaultExport = undefined;
		bundle = undefined;
		emitCoverage = false;
		coverageIds = [];
		anonymousFunctionCounts = undefined;
	}
}

/**
 * Im Bundle-Modus die Importe zuerst, sonst unverändert. Die Importe binden nur Werte von Modulen,
 * die vorher stehen, das Vorziehen ändert also nichts an ihren Werten, nur dass ein fremdes Modul
 * wie bei ES-Modulen vor dem übrigen Code der Datei läuft.
 */
function orderStatements(expressions: ParseExpression[]): ParseExpression[] {
	if (!bundle) {
		return expressions;
	}
	return [
		...expressions.filter(isImportStatement),
		...expressions.filter(expression => !isImportStatement(expression)),
	];
}

function isImportStatement(expression: ParseExpression): boolean {
	return (expression.type === 'definition' || expression.type === 'destructuring')
		&& !!expression.value
		&& isImportFunctionCall(expression.value);
}

/**
 * Die Bindung einer Datei mit Definitionen: ein Objekt aller Definitionen auf oberster Ebene, unter
 * ihrem maskierten Namen wie beim export.
 */
function bundleDefinitionsExportJs(moduleJs: string, expressions: ParseExpression[]): string {
	const namesJs = expressions.flatMap(expression =>
		expression.type === 'definition' && expression.name.name !== discardName
			? [escapeReservedJsVariableName(expression.name.name)]
			: []);
	return namesJs.length
		? `var ${moduleJs} = { ${namesJs.join(', ')} };`
		: `var ${moduleJs} = {};`;
}

/**
 * Der Zähler für jul test --coverage als erste Anweisung im Rumpf eines Funktionsliterals, in jeder
 * Form, die der Emitter für den Rumpf wählt (Arrow, inline Arm, Schleifenrumpf). Er steht als
 * eigene Anweisung im fertigen Rumpf, nachdem Dispatch, Inlining und Tail-Call entschieden sind,
 * und darf keine dieser Entscheidungen ändern. Ohne Coverage leer.
 */
function coverageCounterJs(literal: ParseFunctionLiteral): string {
	const id = literal.id;
	// Ohne Id stammt der Knoten nicht aus dem Parser der Datei.
	if (!emitCoverage
		|| id === undefined) {
		return '';
	}
	coverageIds.push(id);
	return `_coverageCounts[${id}]++;`;
}

/**
 * Für constant folding von Nutzerfunktionen (siehe tryBuildCallable in constant-folding.ts):
 * emittiert ein Funktionsliteral ohne Modul-Header, aufrufbar über new Function(...bindingNames,
 * js). Anders als
 * die normale Emission (case 'functionLiteral') über `let` statt `const` und mit Rückweisung des
 * Ergebnisses von `_createFunction` auf den eigenen Namen: der Sandbox-Aufrufer reicht dafür einen
 * budgetierten `_createFunction`-Wrapper herein, der eine neue Closure zurückgibt statt in-place zu
 * mutieren (Produktionscode braucht das nicht, weil er den Rückgabewert verwirft). Die Rückweisung
 * ist nötig, damit auch eine Selbstreferenz im Rumpf - über dieselbe `let`-Bindung aufgelöst - durch
 * den Wrapper läuft, nicht am Original vorbei.
 */
export function functionLiteralToEvaluableJs(checkResult: CheckResult, literal: ParseFunctionLiteral): string {
	const indent = 1;
	const { functionJs, paramsJs, delimiterJs } = functionLiteralToJsParts(checkResult, literal, indent);
	// Eine Selbstreferenz im Rumpf nennt sich beim ursprünglichen Definitionsnamen (referenceToJs
	// emittiert ihn wörtlich) - die Bindung hier muss also genauso heißen, sonst läuft die
	// Rekursion an dieser Closure vorbei in einen ReferenceError.
	const parent = literal.parent;
	const nameJs = parent?.type === 'definition' && parent.value === literal
		? escapeReservedJsVariableName(parent.name.name)
		: '_foldedFunction';
	return `let ${nameJs} = ${functionJs};${delimiterJs}${nameJs} = _createFunction(${nameJs}, ${paramsJs});${delimiterJs}return ${nameJs};`;
}

/**
 * Im Bundle-Modus ohne export, die Definitionen gehen dort über bundleDefinitionsExportJs hinaus.
 */
function getDefinitionJs(isExport: boolean, nameJs: string, valueJs: string): string {
	return `${isExport && !bundle ? 'export ' : ''}const ${nameJs} = ${valueJs};`;
}

//#region Vorziehen aus Ausdrücken

/**
 * Der Sammelpunkt einer Anweisung: Was in einem Ausdruck Anweisungen braucht (Listenschleife, branching,
 * and/or mit solchen Teilen, das Argument eines branchings), steht davor statt in einer IIFE, sein Wert in
 * einer Hilfsvariable (`let _listOutN; _listN: {…}`, `const _tN = …`). Den Sammelpunkt bekommt nur eine
 * Anweisung, die so etwas enthält (statementNeedsHoisting), alle anderen bleiben, wie sie sind.
 *
 * Reihenfolge: In einer solchen Anweisung kommt jeder Aufruf und jedes branching in eine Hilfsvariable, in der
 * Reihenfolge, in der der Emitter sie erzeugt, und das ist die Auswertungsreihenfolge (expressionToJs). Was
 * davor steht, ist damit schon ausgewertet, wenn ein späterer Teil vorgezogen wird. Referenzen, Literale und
 * Feldzugriffe bleiben stehen: JUL-Werte und -Bindungen ändern sich nicht, sie liefern also zu jeder Zeit
 * dasselbe.
 *
 * Bedingt ausgewertete Teile (die weiteren Operanden von and/or, die Arme einer ?:-Kette, die Meldung eines
 * assert, ein Arrow) bekommen keinen Sammelpunkt: Was sie enthalten, käme sonst unbedingt davor. Enthält ein
 * solcher Teil selbst etwas Vorzuziehendes, wird das Ganze zu Anweisungen (and/or zu if, branching zu
 * if-Blöcken), deren Blöcke je einen eigenen Sammelpunkt haben.
 */
interface HoistContext {
	/** Die Anweisungen vor der laufenden Anweisung, in Auswertungsreihenfolge, eingerückt mit indent */
	readonly statements: string[];
	readonly indent: number;
	/** Die Ausdrücke, deren Wert die Anweisung selbst nimmt: ohne eigene Hilfsvariable */
	readonly roots: ReadonlySet<ParseExpression>;
	/**
	 * Das JS schon emittierter Ausdrücke. Emittiert der Emitter einen Ausdruck zweimal (etwa das Präfix-Argument
	 * bei benannten Argumenten), darf er ihn nicht ein zweites Mal vorziehen.
	 */
	readonly emitted: Map<ParseExpression, string>;
}

function createHoistContext(indent: number, roots: (ParseExpression | undefined)[]): HoistContext {
	return {
		statements: [],
		indent: indent,
		roots: new Set(roots.filter(isDefined)),
		emitted: new Map(),
	};
}

function withHoistContext<T>(context: HoistContext | undefined, emit: () => T): T {
	const previous = hoistContext;
	hoistContext = context;
	try {
		return emit();
	}
	finally {
		hoistContext = previous;
	}
}

/** Schiebt die Anweisung vor die laufende Anweisung, der Sammelpunkt muss bestehen */
function pushHoistedStatement(statementJs: string): void {
	hoistContext!.statements.push(statementJs);
}

/** Eine neue Hilfsvariable mit dem Wert valueJs vor der laufenden Anweisung */
function hoistValueJs(valueJs: string): string {
	const nameJs = `_t${temporaryCount++}`;
	pushHoistedStatement(`const ${nameJs} = ${valueJs};`);
	return nameJs;
}

/** Ein Name oder Literal ohne Auswertung: braucht keine Hilfsvariable */
function isPlainJs(js: string): boolean {
	return /^[\w$]+$/.test(js);
}

function expressionToJs(
	checkResult: CheckResult,
	expression: ParseExpression,
	indent: number,
	topLevel: boolean = false,
): string {
	const context = hoistContext;
	if (!context) {
		return expressionToJsUnhoisted(checkResult, expression, indent, topLevel);
	}
	const emittedJs = context.emitted.get(expression);
	if (emittedJs !== undefined) {
		return emittedJs;
	}
	let js = expressionToJsUnhoisted(checkResult, expression, indent, topLevel);
	if ((expression.type === 'functionCall' || expression.type === 'branching')
		&& !context.roots.has(expression)
		&& !isPlainJs(js)) {
		js = hoistValueJs(js);
	}
	context.emitted.set(expression, js);
	return js;
}

/**
 * Enthält der Ausdruck etwas, das der Emitter mit Sammelpunkt vorzieht? Muss nicht genau sein: Ohne Sammelpunkt
 * zieht der Emitter nichts vor (dann bleiben IIFEs), mit Sammelpunkt ohne Bedarf entstehen nur überflüssige
 * Hilfsvariablen. Funktionsliterale haben eigene Anweisungen und zählen nicht.
 */
function containsHoistable(checkResult: CheckResult, expression: PositionedExpression | ParseListValue | undefined): boolean {
	if (!expression) {
		return false;
	}
	switch (expression.type) {
		case 'functionLiteral':
			return false;
		case 'functionCall': {
			const functionExpression = expression.functionExpression;
			if (functionExpression
				&& (isNamedFunction(functionExpression, 'assert') || isNamedFunction(functionExpression, 'test'))) {
				return false;
			}
			if (getInlinedListCall(expression)) {
				return true;
			}
			break;
		}
		case 'branching': {
			const dispatch = useTypeInfo
				? getBranchDispatch(checkResult, expression)
				: undefined;
			if (!dispatch) {
				break;
			}
			const argument = (expression.args as { values: ParseListValue[]; }).values[0] as ParseValueExpression;
			// Ein Argument ohne Referenz wird vorgezogen statt im umschließenden Arrow gebunden.
			if (argument.type !== 'reference'
				|| containsHoistable(checkResult, argument)) {
				return true;
			}
			if (isSimpleBranching(checkResult, expression, dispatch)) {
				return false;
			}
			return !!getInlinableDispatch(checkResult, expression);
		}
	}
	return !!forEachChild(expression, child =>
		containsHoistable(checkResult, child)
			? true
			: undefined);
}

/**
 * Braucht die Anweisung einen Sammelpunkt? Eine Definition oder ein Ergebnis, das selbst schon als Anweisungen
 * entsteht (Listenschleife, branching), zählt nur mit dem, was davor ausgewertet wird: der Liste und dem
 * Startwert bzw. dem Argument.
 */
function statementNeedsHoisting(checkResult: CheckResult, statement: ParseExpression, isResult: boolean): boolean {
	if (!useTypeInfo) {
		return false;
	}
	const value = statement.type === 'definition' || statement.type === 'destructuring'
		? statement.value
		: statement;
	if (!value) {
		return false;
	}
	const isStatementForm = isResult
		|| (statement.type === 'definition' && statement.name.name !== discardName);
	if (isStatementForm) {
		const listCall = value.type === 'functionCall'
			? getInlinedListCall(value)
			: undefined;
		if (listCall) {
			return listCall.inputs.some(input => containsHoistable(checkResult, input));
		}
		if (value.type === 'branching'
			&& getInlinableDispatch(checkResult, value)) {
			return containsHoistable(checkResult, (value.args as { values: ParseListValue[]; }).values[0]);
		}
	}
	return containsHoistable(checkResult, value);
}

/**
 * Die Ausdrücke, deren Wert eine Anweisung direkt nimmt: keine eigene Hilfsvariable (siehe HoistContext).
 */
function getStatementRoots(statement: ParseExpression): (ParseExpression | undefined)[] {
	const value = statement.type === 'definition' || statement.type === 'destructuring'
		? statement.value
		: statement;
	const roots: (ParseExpression | undefined)[] = [statement, value];
	if (value?.type === 'branching') {
		roots.push((value.args as { values: ParseListValue[]; } | undefined)?.values[0] as ParseValueExpression | undefined);
	}
	if (value?.type === 'functionCall') {
		roots.push(...getInlinedListCall(value)?.inputs ?? []);
	}
	return roots;
}

//#endregion Vorziehen aus Ausdrücken

function expressionToJsUnhoisted(
	checkResult: CheckResult,
	expression: ParseExpression,
	indent: number,
	topLevel: boolean,
): string {
	switch (expression.type) {
		case 'branching': {
			const args = expression.args;
			if (!args) {
				throw new Error('args missing in branching');
			}
			const dispatch = useTypeInfo
				? getBranchDispatch(checkResult, expression)
				: undefined;
			if (dispatch) {
				return branchingExpressionToJs(checkResult, expression, dispatch, indent);
			}
			const innerIndent = indent + 1;
			const jsValues = [
				expressionToJs(checkResult, args, innerIndent),
				...expression.branches.map(branch => expressionToJs(checkResult, branch, innerIndent)),
			];
			return `_branch(${listValuesToJs(jsValues, indent)})`;
		}
		case 'definition': {
			// export topLevel definitions
			const value = expression.value;
			const nameJs = escapeReservedJsVariableName(expression.name.name);
			if (!value) {
				return getDefinitionJs(topLevel, nameJs, 'undefined');
			}
			if (isImportFunctionCall(value)) {
				if (bundle) {
					return getDefinitionJs(topLevel, nameJs, bundledImportValueJs(checkResult, value, bundle));
				}
				const importPath = getResolvedImportPath(value);
				if (!importPath) {
					return getDefinitionJs(topLevel, nameJs, 'undefined');
				}
				const aliasJs = `_${nameJs}`;
				// value import: der default-Export, sonst das Modul mit allen Definitionen
				const importedJs = isValueImport(value)
					? aliasJs
					: `* as ${aliasJs}`;
				// Aus TypeScript: das Modul (oder der default-Export) mit Integer im Typ an der Grenze umwandeln, wie beim
				// Destructuring. Ein Modul-Objekt wird dabei wie ein Record kopiert.
				const typeInfo = useTypeInfo && isTsImport(value)
					? getTypeInfo(checkResult, value)
					: undefined;
				const spec = typeInfo && getTsConversionSpec(typeInfo.type, new Set());
				const valueJs = spec
					? `_fromTs(${aliasJs}, ${JSON.stringify(spec)})`
					: aliasJs;
				return `${getImportJs(importedJs, importPath)}
${getDefinitionJs(topLevel, nameJs, valueJs)}`;
			}
			const valueJs = expressionToJs(checkResult, value, indent);
			// _ bindet nichts: nur auswerten. Als letzter Ausdruck eines Rumpfs ist es ein Fehler,
			// der Emitter sieht es dort nie.
			if (expression.name.name === discardName) {
				return `${valueJs};`;
			}
			return getDefinitionJs(topLevel, nameJs, valueJs);
		}
		case 'destructuring': {
			// _ überspringt eine Position. index bleibt die Position im geschriebenen Ziel.
			const fields = expression.fields.fields
				.map((field, index) => ({ ...field, index: index }))
				.filter(field => field.name.name !== discardName);
			const value = expression.value;
			if (!value) {
				throw new Error('value missing in destructuring');
			}
			if (isImportFunctionCall(value)) {
				if (bundle) {
					return bundledImportFieldsJs(checkResult, value, fields, bundle, indent);
				}
				const importPath = getResolvedImportPath(value);
				if (!importPath) {
					return fields
						.map(field => getDefinitionJs(topLevel, escapeReservedJsVariableName(field.name.name), 'undefined'))
						.join(getRowDelimiterJs(indent));
				}
				// Aus TypeScript: Werte mit Integer im Typ an der Grenze umwandeln (TS bekommt bigint, Jul kanonische Integer)
				const moduleType = useTypeInfo && isTsImport(value)
					? getTypeInfo(checkResult, value)?.type
					: undefined;
				const wrapped: string[] = [];
				const importJs = getImportJs(`{${fields.map(field => {
					const name = field.name.name;
					const nameJs = escapeReservedJsVariableName(name);
					const source = field.source?.name;
					const sourceJs = escapeReservedJsVariableName(source ?? name);
					const spec = moduleType && getTsConversionSpec(getModuleFieldType(moduleType, source ?? name), new Set());
					if (spec) {
						wrapped.push(`const ${nameJs} = _fromTs(_ts_${nameJs}, ${JSON.stringify(spec)});\n`);
						return `${sourceJs} as _ts_${nameJs}`;
					}
					return source
						? `${sourceJs} as ${nameJs}`
						: nameJs;
				}).join(', ')}}`, importPath);
				return importJs + wrapped.join('');
			}
			// TODO spread
			const delimiterJs = getRowDelimiterJs(indent);
			const declarations = fields.map(field => {
				const name = getCheckedEscapableName(field.name);
				return `let ${name && escapeReservedJsVariableName(name)};`;
			}).join(delimiterJs);
			const assignments = fields.map(singleName => {
				const { name, source, index } = singleName;
				const nameString = name.name;
				const sourceString = source?.name ?? nameString;
				const nameJs = escapeReservedJsVariableName(nameString);
				const sourceJs = escapeReservedJsVariableName(sourceString);
				const valueJs = `_isArray ? _temp[${index}] : _temp.${sourceJs}`;
				return `${nameJs} = ${valueJs};`;
			}).join(delimiterJs);
			return `${declarations}${delimiterJs}{${delimiterJs}const _temp = ${expressionToJs(checkResult, value, indent)};${delimiterJs}const _isArray = Array.isArray(_temp);${delimiterJs}${assignments}${delimiterJs}}`;
		}
		case 'dictionary': {
			const newIndent = indent + 1;
			// TODO mit Object.create(null), damit leerer prototype? Oder Persistent Data Structure?
			return dictionaryToJs(expression.fields.map(field => {
				const valueJs = field.value
					? expressionToJs(checkResult, field.value, newIndent)
					: 'undefined';
				if (field.type === 'singleDictionaryField') {
					return singleDictionaryFieldToJs(field.name, valueJs);
				}
				else {
					return spreadDictionaryFieldToJs(countCopyJs(valueJs, field.value, expression, 'dictSpread'));
				}
			}), indent);
		}
		case 'dictionaryType': {
			const newIndent = indent + 1;
			const fieldsIndent = newIndent + 1;
			const fieldsJs = dictionaryToJs(expression.fields.map(field => {
				if (field.type === 'singleDictionaryTypeField') {
					const typeGuardJs = field.typeGuard
						? expressionToJs(checkResult, field.typeGuard, fieldsIndent)
						: 'Any';
					// Ein Feld, das fehlen darf (b?: X), trägt das Kennzeichen am Typ des Felds.
					return singleDictionaryFieldToJs(field.name, field.optional ? `_optionalField(${typeGuardJs})` : typeGuardJs);
				}
				else {
					// Der gespreadete Wert ist selbst ein Typobjekt, übernommen werden seine Fields.
					return spreadDictionaryFieldToJs(`${expressionToJs(checkResult, field.value, fieldsIndent)}.Fields`);
				}
			}), newIndent);
			return dictionaryToJs([
				singleDictionaryFieldToJsInternal('[_julTypeSymbol]', '\'dictionaryLiteral\''),
				singleDictionaryFieldToJsInternal('Fields', fieldsJs),
			], indent);
		}
		case 'empty':
			return 'undefined';
		case 'float':
			return '' + expression.value;
		case 'fraction':
			return `{numerator:${integerToJs(expression.numerator)},denominator:${integerToJs(expression.denominator)}}`;
		case 'functionCall': {
			// Der Checker hat den Aufruf einer Typfunktion im eigenen Rumpf als Anwendung markiert. Sofort
			// ausgewertet riefe jeder Aufruf von Tree den nächsten auf. Entschieden wird am geprüften
			// Baum, nicht an useTypeInfo: das schaltet Optimierungen, hier geht es um Korrektheit.
			const selfAppliedName = getSelfAppliedTypeFunctionName(checkResult, expression);
			return selfAppliedName === undefined
				? functionCallToJs(checkResult, expression, indent)
				: `_lazyType(${stringToJs(selfAppliedName)}, ${expressionArrowJs('', () => functionCallToJs(checkResult, expression, indent), indent)})`;
		}
		case 'functionLiteral': {
			const parent = expression.parent;
			const isNamed = parent?.type === 'definition'
				&& expression === parent.value;
			const tail = useTypeInfo && isNamed
				? analyzeTailCalls(checkResult, expression, parent.name.name)
				: undefined;
			// Vor dem Rumpf reserviert, damit die Namen in Quellreihenfolge zählen.
			const reservedName = isNamed
				? undefined
				: reserveFunctionName(expression, getFunctionLiteralKind(expression));
			const { functionJs, paramsJs, delimiterJs } = functionLiteralToJsParts(checkResult, expression, indent, tail);
			if (isNamed) {
				if (!needsRuntimeParams(expression)) {
					// Nichts liest die Parameterliste: ein nacktes Arrow, ohne _createFunction.
					return functionJs;
				}
				const nameJs = escapeReservedJsVariableName(parent.name.name);
				return `${functionJs}${delimiterJs}${callCreateFunctionJs(nameJs, paramsJs, indent)}`;
			}
			const anonymousJs = assignFunctionNameJs(reservedName, functionJs);
			if (!needsRuntimeParams(expression)) {
				return isAccessSource(expression) && !reservedName
					? `(${anonymousJs})`
					: anonymousJs;
			}
			return callCreateFunctionJs(anonymousJs, paramsJs, indent);
		}
		case 'functionTypeLiteral':
			return `_Function`;
		case 'integer':
			return integerToJs(expression.value);
		case 'list': {
			const jsValues = parseListValuesToJs(checkResult, expression.values, indent, expression);
			return listToJs(jsValues, indent);
		}
		case 'nestedReference': {
			const nestedKey = expression.nestedKey;
			if (!nestedKey) {
				return 'undefined';
			}
			switch (nestedKey.type) {
				case 'index':
					return `${expressionToJs(checkResult, expression.source, indent)}?.[${nestedKey.name} - 1]`;
				case 'name':
				case 'text':
					const field = getCheckedEscapableName(nestedKey);
					if (!field) {
						throw new Error(`Invalid field.`);
					}
					return `${expressionToJs(checkResult, expression.source, indent)}?.[${stringToJs(field)}]`;
				default: {
					const assertNever: never = nestedKey;
					throw new Error(`Unexpected nestedKey.type ${(assertNever as ParseExpression).type}`);
				}
			}
		}
		case 'object': {
			return `_combineObject(${expression.values.map(value => {
				return expressionToJs(checkResult, value.value, indent);
			}).join(`,${getRowDelimiterJs(indent)}`)})`;
		}
		case 'reference':
			return referenceToJs(expression);
		case 'text':
			return textLiteralToJs(checkResult, expression, indent);
		case 'binding':
		case 'data':
		case 'field':
		// Nur im Rückgabetyp erlaubt, und der wird nicht emittiert.
		case 'typeBranching': {
			throw new Error(`Unexpected expression.type: ${expression.type}`);
		}
		default: {
			const assertNever: never = expression;
			throw new Error(`Unexpected expression.type: ${(assertNever as ParseExpression).type}`);
		}
	}
}

/**
 * listLiteral nur für ein List-Literal, nicht für Argumentlisten: Nur dort kopiert ein Spread.
 */
function parseListValuesToJs(checkResult: CheckResult, values: NonEmptyArray<ParseListValue>, indent: number, listLiteral?: ParseExpression): string[] {
	const innerIndent = indent + 1;
	const jsValues = values.map(value => {
		const valueJs = value.type === 'spread'
			? `...${listLiteral
				? countCopyJs(expressionToJs(checkResult, value.value, innerIndent), value.value, listLiteral, 'listSpread')
				: expressionToJs(checkResult, value.value, innerIndent)} ?? []`
			: expressionToJs(checkResult, value, innerIndent);
		return valueJs;
	});
	return jsValues;
}

function listValuesToJs(jsValues: string[], indent: number): string {
	if (!jsValues.length) {
		return '';
	}
	if (jsValues.length === 1) {
		return jsValues[0]!;
	}
	const delimiterJs = getRowDelimiterJs(indent);
	const innerIndent = indent + 1;
	const innerDelimiter = getRowDelimiterJs(innerIndent);
	return `${innerDelimiter}${jsValues.join(',' + innerDelimiter)},${delimiterJs}`;
}

function listToJs(valuesJs: string[], indent: number) {
	return `[${listValuesToJs(valuesJs, indent)}]`;
}

//#region import

function isValueImport(importExpression: ParseFunctionCall): boolean {
	const { path } = getImportedPath(importExpression, '');
	if (!hasDefaultExport || !path) {
		throw new Error('hasDefaultExport missing for import ' + path);
	}
	return !!hasDefaultExport(path);
}

/**
 * Der Pfad der importierten JS-Datei. undefined, wenn der Import nichts liefert: ohne Pfad, mit
 * unbekannter Endung oder für eine Datei, die nicht geladen wurde.
 */
function getResolvedImportPath(importExpression: ParseFunctionCall): string | undefined {
	const jsPath = getPathFromImport(importExpression);
	if (!jsPath || !hasDefaultExport) {
		return jsPath;
	}
	const { path } = getImportedPath(importExpression, '');
	return path && hasDefaultExport(path) !== undefined
		? jsPath
		: undefined;
}

/**
 * Im Bundle-Modus der Wert eines Imports, der an einen Namen gebunden wird: das Modul selbst,
 * bei einem Wertimport aus fremdem Code dessen default-Export. Aus TypeScript mit Umwandlung der
 * Integer wie beim ES-Modul.
 */
function bundledImportValueJs(checkResult: CheckResult, importExpression: ParseFunctionCall, bundleOptions: BundleEmitOptions): string {
	const module = getBundledModule(importExpression, bundleOptions);
	if (!module) {
		return 'undefined';
	}
	const moduleJs = module.foreign && isValueImport(importExpression)
		? `${module.js}.default`
		: module.js;
	const typeInfo = useTypeInfo && isTsImport(importExpression)
		? getTypeInfo(checkResult, importExpression)
		: undefined;
	const spec = typeInfo && getTsConversionSpec(typeInfo.type, new Set());
	return spec
		? `_fromTs(${moduleJs}, ${JSON.stringify(spec)})`
		: moduleJs;
}

/**
 * Im Bundle-Modus ein Destructuring-Import: je Feld eine Konstante aus dem Modul.
 */
function bundledImportFieldsJs(
	checkResult: CheckResult,
	importExpression: ParseFunctionCall,
	fields: { name: { name: string; }; source?: { name: string; }; }[],
	bundleOptions: BundleEmitOptions,
	indent: number,
): string {
	const module = getBundledModule(importExpression, bundleOptions);
	const moduleType = module && useTypeInfo && isTsImport(importExpression)
		? getTypeInfo(checkResult, importExpression)?.type
		: undefined;
	return fields.map(field => {
		const name = field.name.name;
		const nameJs = escapeReservedJsVariableName(name);
		if (!module) {
			return getDefinitionJs(false, nameJs, 'undefined');
		}
		const sourceName = field.source?.name ?? name;
		const fieldJs = `${module.js}.${escapeReservedJsVariableName(sourceName)}`;
		const spec = moduleType && getTsConversionSpec(getModuleFieldType(moduleType, sourceName), new Set());
		return getDefinitionJs(false, nameJs, spec
			? `_fromTs(${fieldJs}, ${JSON.stringify(spec)})`
			: fieldJs);
	}).join(getRowDelimiterJs(indent));
}

function getBundledModule(importExpression: ParseFunctionCall, bundleOptions: BundleEmitOptions): { js: string; foreign: boolean; } | undefined {
	const { path } = getImportedPath(importExpression, '');
	return path === undefined
		? undefined
		: bundleOptions.getImportedModule(path);
}

function getImportJs(importedJs: string, path: string): string {
	const isJson = path.endsWith(Extension.json);
	const pathWithFileScheme = (isAbsolute(path) ? 'file://' : '') + path;
	return `import ${importedJs} from ${stringToJs(pathWithFileScheme)}${isJson ? ' with { type: \'json\' }' : ''};\n`;
}

/** import(§…/datei.ts§) */
function isTsImport(importExpression: ParseFunctionCall): boolean {
	const args = importExpression.arguments;
	const pathExpression = args && getPathExpression(args);
	return !!pathExpression
		&& pathExpression.type === 'text'
		&& pathExpression.values.length === 1
		&& pathExpression.values[0]!.type === 'textToken'
		&& extname(pathExpression.values[0].value) === Extension.ts;
}

/** Der Typ eines Exports im Typ eines importierten Moduls (ein Record der Exporte) */
function getModuleFieldType(moduleType: CompileTimeType, name: string): CompileTimeType | undefined {
	const resolved = resolveAlias(resolvePlaceholders(moduleType));
	return resolved.julType === 'dictionaryLiteral'
		? resolved.FieldTypes[name]
		: undefined;
}

/**
 * Wie ein Wert dieses Typs an der Grenze zu TypeScript umgewandelt wird (runtime.ts, TsConversionSpec).
 * undefined: keine Umwandlung nötig, der Wert enthält keinen Integer.
 */
function getTsConversionSpec(rawType: CompileTimeType | undefined, visited: Set<CompileTimeType>): runtime.TsConversionSpec | undefined {
	if (!rawType
		|| visited.has(rawType)) {
		return undefined;
	}
	visited.add(rawType);
	try {
		// TS-Typ CanonicalInteger: Die TS-Funktion verarbeitet kanonische Integer selbst (core-lib.jul)
		if (rawType.julType === 'alias'
			&& rawType.name === 'CanonicalInteger') {
			return undefined;
		}
		const type = resolveAlias(rawType);
		switch (type.julType) {
			case 'integer':
			case 'integerLiteral':
				return 'i';
			case 'bound':
				return type.Family === 'integer'
					? 'i'
					: undefined;
			case 'list': {
				const elementSpec = getTsConversionSpec(type.ElementType, visited);
				return elementSpec && ['l', elementSpec];
			}
			case 'dictionary': {
				const elementSpec = getTsConversionSpec(type.ElementType, visited);
				return elementSpec && ['m', elementSpec];
			}
			case 'tuple': {
				const elementSpecs = type.ElementTypes.map(elementType => getTsConversionSpec(elementType, visited) ?? null);
				return elementSpecs.some(spec => spec)
					? ['t', elementSpecs]
					: undefined;
			}
			case 'dictionaryLiteral': {
				const fieldSpecs: { [field: string]: runtime.TsConversionSpec; } = {};
				let hasSpec = false;
				for (const [field, fieldType] of Object.entries(type.FieldTypes)) {
					const fieldSpec = getTsConversionSpec(fieldType, visited);
					if (fieldSpec) {
						fieldSpecs[field] = fieldSpec;
						hasSpec = true;
					}
				}
				return hasSpec
					? ['d', fieldSpecs]
					: undefined;
			}
			case 'or':
			case 'and': {
				const choiceSpecs = type.ChoiceTypes
					.map(choiceType => getTsConversionSpec(choiceType, visited))
					.filter(isDefined);
				if (!choiceSpecs.length) {
					return undefined;
				}
				return choiceSpecs.length === 1
					? choiceSpecs[0]
					: ['u', choiceSpecs];
			}
			default: {
				if (!isFunctionType(type)) {
					return undefined;
				}
				const paramsType = resolveAlias(type.ParamsType);
				const paramSpecs = isParametersType(paramsType)
					? paramsType.singleNames.map(parameter => getTsConversionSpec(parameter.type, visited) ?? null)
					: [];
				const restSpec = isParametersType(paramsType) && paramsType.rest
					? getTsConversionSpec(paramsType.rest.type, visited) ?? null
					: null;
				// Rest-Parameter sind eine Liste: je Argument gilt der Elementtyp
				const restElementSpec = restSpec && typeof restSpec !== 'string' && restSpec[0] === 'l'
					? restSpec[1]
					: restSpec;
				const returnSpec = getTsConversionSpec(type.ReturnType, visited) ?? null;
				return paramSpecs.some(spec => spec) || restElementSpec || returnSpec
					? ['f', paramSpecs, restElementSpec, returnSpec]
					: undefined;
			}
		}
	}
	finally {
		visited.delete(rawType);
	}
}

/**
 * undefined ohne festen Pfad und bei unbekannter Endung, der Checker meldet beides.
 */
function getPathFromImport(importExpression: ParseFunctionCall): string | undefined {
	const args = importExpression.arguments;
	if (!args) {
		return undefined;
	}
	const pathExpression = getPathExpression(args);
	if (pathExpression
		&& pathExpression.type === 'text'
		&& pathExpression.values.length === 1
		&& pathExpression.values[0]!.type === 'textToken') {
		const importedPath = pathExpression.values[0].value;
		const extension = extname(importedPath);
		switch (extension) {
			case Extension.json:
			case Extension.jul:
			case Extension.ts:
				return changeExtension(importedPath, Extension.js);
			case Extension.yaml:
				return importedPath + Extension.json;
			case Extension.js:
				return importedPath;
			default:
				return undefined;
		}
	}
	return undefined;
}

//#endregion import

//#region Ausgänge

/**
 * Wohin eine als Anweisungen emittierte Folge (Rumpf, Branch-Arm, Listenschleife) ihr Ergebnis gibt. Jeder Weg
 * der Folge endet mit dem Ausgang (exitToJs). Ein Konstrukt reicht den Ausgang an seine inneren Wege weiter,
 * deshalb lassen sich Rumpf, branching und Listenschleife beliebig ineinander schachteln.
 * - return: Rückgabewert einer Funktion (auch einer IIFE).
 * - assign: Wert einer Definition oder Hilfsvariable, `x = r; break label;` aus dem benannten Block.
 * - step: Ergebnis des Callbacks einer Listenschleife, `step(r); continue;` zum nächsten Element. Das continue
 *   hat kein Label: Zwischen ihm und seiner Schleife liegt nie eine weitere Schleife, weil eine Listenschleife
 *   selbst nie einen step-Ausgang bekommt (inlinedListToExitJs).
 * `final`: Der Ausgang steht am Ende der Folge, die er verlässt (Block der Definition, Rumpf der Schleife),
 * danach läuft ohnehin nichts mehr, der Sprung entfällt. In einem if-Block oder vor weiteren Anweisungen nie
 * (nonFinalExit).
 * Der Selbstaufruf in Tail-Position ist kein Ausgang: Er liefert kein Ergebnis, sondern beginnt den nächsten
 * Durchlauf (tailExpressionToJs).
 */
type Exit =
	| { readonly kind: 'return'; }
	| { readonly kind: 'assign'; readonly nameJs: string; readonly labelJs: string; readonly final: boolean; }
	| {
		readonly kind: 'step';
		readonly loop: InlinedListFunction;
		/** Der Ausgang der Schleife selbst, für einen step, der sie vorzeitig verlässt (exists, all, findFirst) */
		readonly loopExit: ListExit;
		readonly final: boolean;
	};

/** Ein Ausgang, über den eine Listenschleife ihr Ergebnis direkt abgeben kann, siehe inlinedListToExitJs */
type ListExit = Exclude<Exit, { kind: 'step'; }>;

const returnExit: ListExit = { kind: 'return' };

function nonFinalExit<T extends Exit>(exit: T): T {
	return exit.kind === 'return'
		? exit
		: { ...exit, final: false };
}

/** Die Anweisungen, die resultJs über den Ausgang abgeben, ab der Einrückung indent */
function exitToJs(exit: Exit, resultJs: string, indent: number): string {
	switch (exit.kind) {
		case 'return':
			return `return ${resultJs};`;
		case 'assign': {
			const assignmentJs = `${exit.nameJs} = ${resultJs};`;
			return exit.final
				? assignmentJs
				: `${assignmentJs}${getRowDelimiterJs(indent)}break ${exit.labelJs};`;
		}
		case 'step': {
			const stepJs = exit.loop.step(resultJs, indent, exit.loopExit);
			return exit.final
				? stepJs
				: `${stepJs}${getRowDelimiterJs(indent)}continue;`;
		}
	}
}

//#endregion Ausgänge

/**
 * `counterJs` steht als erste Anweisung im Rumpf, siehe coverageCounterJs.
 * Das Ergebnis, der letzte Ausdruck, geht an `exit`. `tail` nur mit returnExit.
 */
function functionBodyToJs(checkResult: CheckResult, expressions: ParseExpression[], indent: number, tail?: TailContext, counterJs = '', exit: Exit = returnExit): string {
	const delimiter = getRowDelimiterJs(indent);
	const counterStatements = counterJs ? [counterJs] : [];
	const js = delimiter + counterStatements.concat(expressions.flatMap((expression, index) => {
		const isLast = index === expressions.length - 1;
		// Als letzte Zeile bleibt es stehen und liefert undefined (Empty) als Rückgabewert.
		if (!isLast
			&& isRemovedAssert(expression)) {
			return [];
		}
		// Jede Anweisung hat ihren eigenen Sammelpunkt oder keinen, auch keinen von außen (siehe HoistContext).
		const context = statementNeedsHoisting(checkResult, expression, isLast)
			? createHoistContext(indent, getStatementRoots(expression))
			: undefined;
		const statementJs = withHoistContext(context, () => isLast
			? resultStatementToJs(checkResult, expression, indent, tail, exit)
			: bodyStatementToJs(checkResult, expression, indent));
		return sourcePositionMarkerJs(expression)
			+ [...context?.statements ?? [], statementJs].join(delimiter);
	})).join(delimiter);
	return js;
}

/**
 * Die letzte Anweisung eines Rumpfs: Ihr Ergebnis geht an exit.
 */
function resultStatementToJs(checkResult: CheckResult, expression: ParseExpression, indent: number, tail: TailContext | undefined, exit: Exit): string {
	const delimiter = getRowDelimiterJs(indent);
	if (tail
		&& (expression.type === 'functionCall' || expression.type === 'branching')
		&& (tail.calls.has(expression as ParseFunctionCall) || tail.branchings.has(expression as ParseBranching))) {
		return tailExpressionToJs(checkResult, expression, indent, tail);
	}
	if (expression.type === 'branching') {
		const dispatch = getInlinableDispatch(checkResult, expression);
		if (dispatch) {
			return branchingStatementsToJs(checkResult, expression, dispatch, indent, tail, exit);
		}
	}
	// Listenschleife als Anweisungen statt IIFE, siehe inlinedListCallToJs
	if (expression.type === 'functionCall') {
		const listJs = inlinedListToExitJs(checkResult, expression, indent, exit);
		if (listJs !== undefined) {
			return listJs;
		}
	}
	if (expression.type === 'definition') {
		return `${bodyStatementToJs(checkResult, expression, indent)}${delimiter}${exitToJs(exit, escapeReservedJsVariableName(expression.name.name), indent)}`;
	}
	const expressionJs = expressionToJs(checkResult, expression, indent);
	// Der Rückgabewert eines Ausdrucks steht wie bisher ohne Semikolon.
	return exit.kind === 'return'
		? `return ${expressionJs}`
		: exitToJs(exit, expressionJs, indent);
}

/**
 * `argsJs`/`paramsJs`/`functionJs` für ein Funktionsliteral, gemeinsam für die normale Emission
 * (case 'functionLiteral') und functionLiteralToEvaluableJs. `indent` ist der Indent, auf dem
 * `params` selbst eingebettet wird (Argumentposition von `_createFunction`); der Function-Body liegt
 * davon zwei Ebenen tiefer (Body innerhalb der Arrow-Function innerhalb der `_createFunction`-Argumente).
 * `delimiterJs` (Zeilenende auf Höhe der schließenden `}`) wird zurückgegeben, weil der Aufrufer es
 * i. d. R. auch für den umgebenden Code braucht.
 */
function functionLiteralToJsParts(
	checkResult: CheckResult,
	literal: ParseFunctionLiteral,
	indent: number,
	tail?: TailContext,
): { functionJs: string; paramsJs: string; delimiterJs: string; } {
	// Eine eigene Funktion: Nichts daraus darf vor die Anweisung, in der sie steht (siehe HoistContext).
	return withHoistContext(undefined, () => functionLiteralToJsPartsWithoutHoisting(checkResult, literal, indent, tail));
}

function functionLiteralToJsPartsWithoutHoisting(
	checkResult: CheckResult,
	literal: ParseFunctionLiteral,
	indent: number,
	tail: TailContext | undefined,
): { functionJs: string; paramsJs: string; delimiterJs: string; } {
	const { params, body } = literal;
	let argsJs: string;
	let paramsJs: string;
	if (params.type === 'parameters') {
		argsJs = params.singleFields.map((field, index) => parameterNameToJs(field.name.name, index)).join(', ');
		const rest = params.rest;
		if (rest) {
			argsJs += (argsJs ? ', ' : '') + '...' + parameterNameToJs(rest.name.name, params.singleFields.length);
		}
		paramsJs = parametersToJs(checkResult, params, indent);
	}
	else {
		argsJs = '';
		// Ein Listenliteral, dem der Checker einen Tupeltyp gegeben hat, ist eine Parameterliste ohne
		// Namen (siehe createUnnamedParametersType): Positionen unter head. Jeder andere Kopf ist ein
		// Typ und beschreibt die ganze Argumentkollektion. Ohne Typinfo (ungeprüfter Baum) bleibt es
		// ein Typ-Kopf.
		const isPositionalHead = params.type === 'list'
			&& getTypeInfo(checkResult, params)?.type.julType === 'tuple';
		const headFieldJs = singleDictionaryFieldToJsInternal(isPositionalHead ? 'head' : 'type', expressionToJs(checkResult, params, indent));
		paramsJs = dictionaryToJs([headFieldJs], indent);
	}
	const delimiterJs = getRowDelimiterJs(indent + 1);
	const counterJs = coverageCounterJs(literal);
	// Bei der Schleife vor dem while: gezählt wird der Aufruf, nicht jeder Durchlauf.
	const { js: bodyJs, declarationJs } = withFunctionNameScope(() => tail
		? `${counterJs ? getRowDelimiterJs(indent + 2) + counterJs : ''}${getRowDelimiterJs(indent + 2)}while (true) {${functionBodyToJs(checkResult, body, indent + 3, tail)}${getRowDelimiterJs(indent + 2)}}`
		: functionBodyToJs(checkResult, body, indent + 2, undefined, counterJs));
	const declarationLineJs = declarationJs
		? getRowDelimiterJs(indent + 2) + declarationJs
		: '';
	const functionJs = `(${argsJs}) => {${declarationLineJs}${bodyJs}${delimiterJs}}`;
	return { functionJs, paramsJs, delimiterJs };
}

/**
 * `_` bindet nichts, steht in JS aber trotzdem als Parameter. Mehrere gleichnamige Parameter sind
 * dort ein Syntaxfehler, deshalb nach Position benannt. Ein JUL-Name beginnt nie mit `_`.
 */
function parameterNameToJs(name: string, index: number): string {
	return name === discardName
		? `_${index}`
		: escapeReservedJsVariableName(name);
}

/**
 * Liest die Laufzeit die Parameterliste dieses Funktionsliterals? Nur tryAssignArgs tut es, für
 * ein Prädikat in Typposition und für die Branches von _branch. Es prüft Typen aus der Liste:
 * einen Typ-Kopf und Parametertypen. Ohne sie bindet es nur der Reihe nach, wie ein direkter
 * Aufruf. Benannte Aufrufe ordnet der Emitter selbst zu (JUL2501).
 */
function needsRuntimeParams(literal: ParseFunctionLiteral): boolean {
	if (literal.parent?.type === 'branching') {
		return true;
	}
	const params = literal.params;
	if (params.type !== 'parameters') {
		return true;
	}
	return params.singleFields.some(field => field.typeGuard)
		|| !!params.rest?.typeGuard;
}

/**
 * Ein Arrow als Quelle eines Zugriffs braucht Klammern. Als aufgerufener Ausdruck steht nie ein
 * Funktionsliteral, die Grammatik lässt es nicht zu.
 */
function isAccessSource(literal: ParseFunctionLiteral): boolean {
	const parent = literal.parent;
	return parent?.type === 'nestedReference' && parent.source === literal;
}

//#region Namen anonymer Funktionen

/**
 * Ein reservierter Name und die erzeugte JS-Funktion, in der die Zuweisung steht und die ihn deshalb
 * deklariert (der Scope zum Zeitpunkt des Reservierens, nicht der des Rumpfs).
 */
interface ReservedFunctionName {
	readonly nameJs: string;
	readonly prefix: string;
	readonly count: number;
	readonly scope: string[];
}

/**
 * Name einer Funktion, die im JUL-Code keinen hat (Callback, branch, Listenschleife oder
 * Argumentauswertung als IIFE), damit CPU-Profile, Stacktraces und Heap-Snapshots sie zuordnen. V8
 * leitet für ein Arrow als Argument, als aufgerufene IIFE oder als Rückgabewert keinen Namen ab.
 * Form `<Definition>$<Art><n>`, etwa `updatePendingTriggers$filter2`:
 * - Definition: die innerste, deren Wert eine Funktion ist, sonst die äußerste (Konstante auf
 *   oberster Ebene), ohne Definition leer.
 * - Art: der Name der aufgerufenen Funktion, `branch`, `branching` (Auswertung des Arguments einer
 *   ?-Kette) oder `fn`.
 * - n zählt je Definition und Art ab 1 in Quellreihenfolge, eindeutig innerhalb der Datei.
 *
 * Ein JUL-Name enthält `$` höchstens am Ende, der Name sieht also nie wie ein geschriebener aus.
 * undefined beim constant folding (siehe anonymousFunctionCounts) und außerhalb einer erzeugten Funktion.
 */
function reserveFunctionName(expression: PositionedExpression, kind: string): ReservedFunctionName | undefined {
	const scope = last(functionNameScopes);
	if (!anonymousFunctionCounts
		|| !scope) {
		return undefined;
	}
	const prefix = `${getEnclosingDefinitionNameJs(expression) ?? ''}$${kind}`;
	const count = (anonymousFunctionCounts.get(prefix) ?? 0) + 1;
	anonymousFunctionCounts.set(prefix, count);
	return { nameJs: prefix + count, prefix: prefix, count: count, scope: scope };
}

/**
 * Gibt einen reservierten Namen zurück, wenn die Funktion doch nicht entsteht, damit der Zähler keine
 * Lücke bekommt. Nur, solange danach kein Name mit demselben Präfix vergeben wurde.
 */
function releaseFunctionName(reserved: ReservedFunctionName | undefined): void {
	if (reserved
		&& anonymousFunctionCounts?.get(reserved.prefix) === reserved.count) {
		anonymousFunctionCounts.set(reserved.prefix, reserved.count - 1);
	}
}

/**
 * Die Zuweisung `(name = () => {…})` im Ausdruck: V8 übernimmt den Namen der Variable als Namen der
 * Funktion, die Closure bleibt ein Arrow (ein `function`-Ausdruck wäre 8 Bytes größer und kostete in
 * der yugioh-Suche 2,7 %, docs/entscheidungen.md). Die Variable deklariert die Funktion, in der die
 * Zuweisung ausgeführt wird, keine Closure liest sie: Sie bleibt ein Register und hält nichts am Leben.
 */
function assignFunctionNameJs(reserved: ReservedFunctionName | undefined, functionJs: string): string {
	if (!reserved) {
		return functionJs;
	}
	reserved.scope.push(reserved.nameJs);
	return `(${reserved.nameJs} = ${functionJs})`;
}

/**
 * Emittiert den Rumpf einer erzeugten JS-Funktion. declarationJs deklariert die Namen, die darin
 * zugewiesen werden (`let a, b;`), leer ohne. Jede Funktion, die der Emitter erzeugt und in der
 * JUL-Code läuft, braucht einen eigenen Scope: Läge die Deklaration eine Funktion weiter außen, würde
 * die Variable von der inneren Closure eingefangen und landete im Kontext statt im Register.
 */
function withFunctionNameScope(emit: () => string): { js: string; declarationJs: string; } {
	const scope: string[] = [];
	functionNameScopes.push(scope);
	let js: string;
	try {
		js = emit();
	}
	finally {
		functionNameScopes.pop();
	}
	return {
		js: js,
		declarationJs: scope.length
			? `let ${scope.join(', ')};`
			: '',
	};
}

/**
 * Ein Arrow mit Ausdrucksrumpf, in dem JUL-Code läuft (Auswertung eines Arguments, _lazyType).
 * Mit Namen darin wird der Rumpf zum Block, der sie deklariert.
 */
function expressionArrowJs(argsJs: string, emitBody: () => string, indent: number): string {
	// Der Rumpf läuft im Arrow, also später oder bedingt: kein Sammelpunkt (siehe HoistContext).
	const { js, declarationJs } = withFunctionNameScope(() => withHoistContext(undefined, emitBody));
	return declarationJs
		? `(${argsJs}) => {${getRowDelimiterJs(indent + 1)}${declarationJs}${getRowDelimiterJs(indent + 1)}return ${js};${getRowDelimiterJs(indent)}}`
		: `(${argsJs}) => ${js}`;
}

function getEnclosingDefinitionNameJs(expression: PositionedExpression): string | undefined {
	let outermostName: string | undefined;
	for (let current = expression.parent; current; current = current.parent) {
		// `_` bindet nichts, taugt also auch nicht als Name
		if (current.type !== 'definition'
			|| current.name.name === discardName) {
			continue;
		}
		if (current.value?.type === 'functionLiteral') {
			return escapeReservedJsVariableName(current.name.name);
		}
		outermostName = current.name.name;
	}
	return outermostName === undefined
		? undefined
		: escapeReservedJsVariableName(outermostName);
}

/**
 * Art eines Funktionsliterals für reserveFunctionName: als Argument (auch benannt) der Name der
 * aufgerufenen Funktion, als branch `branch`, sonst `fn`.
 */
function getFunctionLiteralKind(literal: ParseFunctionLiteral): string {
	let current = literal.parent;
	while (current?.type === 'list'
		|| current?.type === 'dictionary'
		|| current?.type === 'singleDictionaryField') {
		current = current.parent;
	}
	switch (current?.type) {
		case 'branching':
		case 'typeBranching':
			return 'branch';
		case 'functionCall': {
			const functionExpression = current.functionExpression;
			return functionExpression?.type === 'reference'
				? functionExpression.name.name
				: 'fn';
		}
		default:
			return 'fn';
	}
}

//#endregion Namen anonymer Funktionen

//#region Tail-Call-Optimierung

/**
 * Selbstaufrufe in Tail-Position, die als Schleife emittiert werden. JS führt keine Tail Calls
 * aus, jeder Schritt der Rekursion verbrauchte sonst einen Stack-Frame.
 */
interface TailContext {
	paramNamesJs: string[];
	/** Die Selbstaufrufe in Tail-Position: werden zu Parameterzuweisung und continue */
	calls: Set<ParseFunctionCall>;
	/** Die branchings auf dem Weg zu einem Selbstaufruf: werden zu if/else-Ketten, ihre branches inline */
	branchings: Set<ParseBranching>;
}

/**
 * undefined, wenn die Funktion nicht als Schleife emittiert wird: kein Selbstaufruf in Tail-Position,
 * oder die Umformung wäre nicht gleichwertig. Das Letzte gilt, sobald irgendwo im Rumpf ein weiteres
 * Funktionsliteral steht (außer den inline emittierten branches): Eine Closure sähe sonst die
 * Parameter der Folgeiterationen. Ebenso, wenn ein inline emittierter branch einen Namen bindet, der
 * einen Parameter verdeckte: Die Zuweisung für den nächsten Durchlauf träfe den falschen.
 */
function analyzeTailCalls(checkResult: CheckResult, literal: ParseFunctionLiteral, name: string): TailContext | undefined {
	const params = literal.params;
	if (params.type !== 'parameters'
		|| params.rest
		|| !params.singleFields.length) {
		return undefined;
	}
	const parameterNames = params.singleFields.map(field => field.name.name);
	const calls = new Set<ParseFunctionCall>();
	const branchings = new Set<ParseBranching>();
	const inlinedBranches = new Set<ParseFunctionLiteral>();
	const visitTail = (expression: ParseExpression | undefined): boolean => {
		if (expression?.type === 'functionCall') {
			if (!isTailSelfCall(checkResult, expression, name, parameterNames.length)) {
				return false;
			}
			calls.add(expression);
			return true;
		}
		if (expression?.type !== 'branching') {
			return false;
		}
		const dispatch = getBranchDispatch(checkResult, expression);
		if (!dispatch) {
			return false;
		}
		const emittedBranches: ParseValueExpression[] = [];
		dispatch.tests.forEach((test, index) => {
			if (test.kind !== 'never') {
				emittedBranches.push(expression.branches[index]!);
			}
		});
		const inlinableBranches = emittedBranches.filter(isInlinableBranch);
		if (inlinableBranches.length !== emittedBranches.length) {
			return false;
		}
		let containsTailCall = false;
		for (const branch of inlinableBranches) {
			if (visitTail(branch.body[branch.body.length - 1])) {
				containsTailCall = true;
			}
		}
		if (containsTailCall) {
			branchings.add(expression);
			inlinableBranches.forEach(branch => inlinedBranches.add(branch));
		}
		return containsTailCall;
	};
	if (!visitTail(literal.body[literal.body.length - 1])) {
		return undefined;
	}
	const hasForeignClosure = (expression: PositionedExpression): true | undefined =>
		forEachChild(expression, child =>
			child.type === 'functionLiteral' && !inlinedBranches.has(child)
				? true
				: hasForeignClosure(child));
	if (literal.body.some(expression => hasForeignClosure(expression))) {
		return undefined;
	}
	// Die Selbstreferenz im Rumpf hat keinen Typ (die Funktion ist noch in Arbeit), sie wird deshalb
	// über den Namen erkannt: kein Parameter, keine Definition im Rumpf und in den inline emittierten
	// branches darf ihn verdecken.
	const shadowing = [literal, ...inlinedBranches].some(scope =>
		Object.keys(scope.symbols).some(symbol => symbol === name));
	if (shadowing) {
		return undefined;
	}
	for (const branch of inlinedBranches) {
		if (Object.keys(branch.symbols).some(symbol => parameterNames.includes(symbol))) {
			return undefined;
		}
	}
	return {
		paramNamesJs: parameterNames.map(parameterNameToJs),
		calls: calls,
		branchings: branchings,
	};
}

function isInlinableBranch(branch: ParseValueExpression): branch is ParseFunctionLiteral {
	return branch.type === 'functionLiteral'
		&& (branch.params.type !== 'parameters'
			|| (!branch.params.rest && branch.params.singleFields.length <= 1));
}

/**
 * Ein Aufruf der Funktion `name` selbst, mit genau so vielen positionalen Argumenten wie Parametern.
 * Dass die Referenz die Definition meint und keinen verdeckenden Namen, prüft analyzeTailCalls.
 */
function isTailSelfCall(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	name: string,
	parameterCount: number,
): boolean {
	const functionExpression = call.functionExpression;
	const args = call.arguments;
	if (functionExpression?.type !== 'reference'
		|| functionExpression.name.name !== name
		|| call.prefixArgument
		|| args?.type !== 'list'
		|| args.values.length !== parameterCount
		|| args.values.some(value => value.type === 'spread')
		|| getSelfAppliedTypeFunctionName(checkResult, call) !== undefined) {
		return false;
	}
	return true;
}

/** Die Anweisungen für eine Expression in Tail-Position, die in tail.calls oder tail.branchings steht */
function tailExpressionToJs(checkResult: CheckResult, expression: ParseExpression, indent: number, tail: TailContext): string {
	if (expression.type === 'functionCall') {
		const values = (expression.arguments as { values: ParseValueExpression[]; }).values
			.map(value => expressionToJs(checkResult, value, indent + 1));
		// Das führende ; schützt vor einer Fortsetzung der vorigen Zeile (kein Semikolon nach Aufrufen)
		const assignmentJs = values.length === 1
			? `${tail.paramNamesJs[0]} = ${values[0]};`
			: `;[${tail.paramNamesJs.join(', ')}] = [${values.join(', ')}];`;
		return `${assignmentJs}${getRowDelimiterJs(indent)}continue;`;
	}
	const branching = expression as ParseBranching;
	return branchingStatementsToJs(checkResult, branching, getBranchDispatch(checkResult, branching)!, indent, tail);
}

//#endregion Tail-Call-Optimierung

//#region branching als Anweisungen

/**
 * Der Dispatch eines branchings, dessen emittierte branches sich alle inline als Block ausgeben lassen,
 * sonst undefined.
 */
function getInlinableDispatch(checkResult: CheckResult, branching: ParseBranching): BranchDispatch | undefined {
	// Beim constant folding fehlt die Typinfo noch, wie in expressionToJs case 'branching'
	const dispatch = useTypeInfo
		? getBranchDispatch(checkResult, branching)
		: undefined;
	if (!dispatch) {
		return undefined;
	}
	const inlinable = dispatch.tests.every((test, index) =>
		test.kind === 'never'
		|| isInlinableBranch(branching.branches[index]!));
	return inlinable
		? dispatch
		: undefined;
}

/**
 * Ein branching mit Dispatch als Folge von if-Blöcken, die branches inline statt als Arrow, der an
 * Ort und Stelle aufgerufen wird: keine Closure je Aufruf, und ein Profil ordnet die Zeit der
 * umgebenden Funktion zu. Jeder Arm endet mit dem Ausgang `exit` (siehe Exit) oder, auf dem Weg zu
 * einem Selbstaufruf in Tail-Position, mit continue (siehe analyzeTailCalls).
 * Weil jeder Block die Anweisungsfolge verlässt, steht der Catch-all ohne else und ohne eigenen Block
 * dahinter. Seine Definitionen teilen sich damit den Scope mit denen davor, das ist sicher, weil JUL
 * keinen Namen verdecken lässt (JUL3203). Ein JUL-Name beginnt mit einem Buchstaben, er verdeckt also
 * auch keinen Hilfsnamen des Emitters (`_argN`, `_listResult` …).
 * Das Hilfsargument trägt die Zeile des branchings im Namen: Mehrere branchings hintereinander auf
 * derselben Ebene deklarierten sonst dasselbe _arg.
 */
function branchingStatementsToJs(
	checkResult: CheckResult,
	branching: ParseBranching,
	dispatch: BranchDispatch,
	indent: number,
	tail: TailContext | undefined,
	exit: Exit = returnExit,
): string {
	const argument = (branching.args as { values: ParseListValue[]; }).values[0] as ParseValueExpression;
	const isReference = argument.type === 'reference';
	const argumentJs = isReference
		? referenceToJs(argument)
		: `_arg${branching.startRowIndex + 1}`;
	const delimiterJs = getRowDelimiterJs(indent);
	const statementsJs: string[] = isReference
		? []
		: [`const ${argumentJs} = ${expressionToJs(checkResult, argument, indent)};`];
	for (const [index, test] of dispatch.tests.entries()) {
		if (test.kind === 'never') {
			continue;
		}
		const branch = branching.branches[index] as ParseFunctionLiteral;
		const parameterName = branch.params.type === 'parameters'
			&& branch.params.singleFields.length === 1
			&& branch.params.singleFields[0]!.name.name !== discardName
			? escapeReservedJsVariableName(branch.params.singleFields[0]!.name.name)
			: undefined;
		// Heißt der Parameter wie das Argument (x ? (x: Text) => …), hat er schon den Wert, und
		// const x = x schlüge fehl.
		const bindsArgument = !!parameterName && parameterName !== argumentJs;
		if (test.kind === 'always') {
			// functionBodyToJs beginnt mit einem Zeilenumbruch, auf dieser Ebene steht er schon davor.
			const bodyJs = functionBodyToJs(checkResult, branch.body, indent, tail, coverageCounterJs(branch), exit).slice(delimiterJs.length);
			if (bindsArgument) {
				statementsJs.push(`const ${parameterName} = ${argumentJs};`);
			}
			statementsJs.push(bodyJs);
			return statementsJs.join(delimiterJs);
		}
		const bindingJs = bindsArgument
			? `${getRowDelimiterJs(indent + 1)}const ${parameterName} = ${argumentJs};`
			: '';
		// Ein Block muss die Anweisungsfolge verlassen, auch wenn diese selbst am Ende steht.
		statementsJs.push(`if (${branchTestToJs(test, argumentJs)}) {${bindingJs}${functionBodyToJs(checkResult, branch.body, indent + 1, tail, coverageCounterJs(branch), nonFinalExit(exit))}${delimiterJs}}`);
	}
	statementsJs.push(exitToJs(exit, `_noBranchMatched(${argumentJs})`, indent));
	return statementsJs.join(delimiterJs);
}

//#endregion branching als Anweisungen

//#region branching mit Typinformation

/**
 * Ein Arm, der ohne Arrow direkt in der ?:-Kette stehen kann: ein einzelner Ausdruck (keine Definition), der
 * nichts vorzuziehen hat und nichts bindet, außer dem Argument unter dessen eigenem Namen. Mit Coverage nicht:
 * Der Zähler ist eine Anweisung.
 */
function getExpressionArm(checkResult: CheckResult, branch: ParseValueExpression, argument: ParseValueExpression): ParseExpression | undefined {
	if (emitCoverage
		|| branch.type !== 'functionLiteral'
		|| branch.body.length !== 1) {
		return undefined;
	}
	const params = branch.params;
	if (params.type === 'parameters') {
		const field = params.singleFields[0];
		if (params.rest
			|| params.singleFields.length > 1
			|| (field
				&& field.name.name !== discardName
				&& !(argument.type === 'reference' && field.name.name === argument.name.name))) {
			return undefined;
		}
	}
	const expression = branch.body[0]!;
	return expression.type === 'definition'
		|| expression.type === 'destructuring'
		|| containsHoistable(checkResult, expression)
		? undefined
		: expression;
}

/** Stehen alle emittierten Arme direkt in der ?:-Kette (getExpressionArm)? */
function isSimpleBranching(checkResult: CheckResult, branching: ParseBranching, dispatch: BranchDispatch): boolean {
	const argument = (branching.args as { values: ParseListValue[]; }).values[0] as ParseValueExpression;
	return dispatch.tests.every((test, index) =>
		test.kind === 'never'
		|| !!getExpressionArm(checkResult, branching.branches[index]!, argument));
}

/**
 * Ein branching mitten in einem Ausdruck. Mit Sammelpunkt (siehe HoistContext) als if-Blöcke davor, außer alle Arme
 * stehen direkt in der ?:-Kette. Sonst die ?:-Kette aus branchDispatchToJs.
 */
function branchingExpressionToJs(checkResult: CheckResult, branching: ParseBranching, dispatch: BranchDispatch, indent: number): string {
	const context = hoistContext;
	if (context
		&& !isSimpleBranching(checkResult, branching, dispatch)) {
		const inlinableDispatch = getInlinableDispatch(checkResult, branching);
		if (inlinableDispatch) {
			const labelNumber = blockLabelCount++;
			const nameJs = `_branchingOut${labelNumber}`;
			// Erst emittieren, dann ablegen: Was das Argument vorzieht, steht davor.
			const assignmentJs = branchingAssignmentJs(checkResult, branching, inlinableDispatch, nameJs, `_branching${labelNumber}`, context.indent);
			pushHoistedStatement(assignmentJs);
			return nameJs;
		}
	}
	return branchDispatchToJs(checkResult, branching, dispatch, indent);
}

/**
 * Eine ?:-Kette statt _branch: je branch der Test aus getBranchDispatch, der branch selbst direkt als Ausdruck
 * (getExpressionArm) oder als Arrow an Ort und Stelle aufgerufen, ohne _createFunction. Ein nicht-Referenz-Argument
 * wird genau einmal ausgewertet: mit Sammelpunkt in eine Hilfsvariable davor, sonst über ein umschließendes Arrow.
 */
function branchDispatchToJs(checkResult: CheckResult, branching: ParseBranching, dispatch: BranchDispatch, indent: number): string {
	// getBranchDispatch liefert nur für x ? mit genau einem Argument ohne Spread ein Ergebnis
	const argument = (branching.args as { values: ParseListValue[]; }).values[0] as ParseValueExpression;
	const isReference = argument.type === 'reference';
	// Argument und Name vor den branches, damit die Namen anonymer Funktionen in Quellreihenfolge zählen.
	// Das Argument wird außerhalb des umschließenden Arrows ausgewertet, also in dessen Scope.
	const argumentValueJs = isReference
		? undefined
		: expressionToJs(checkResult, argument, indent);
	const hoistedArgumentJs = argumentValueJs !== undefined && hoistContext
		? isPlainJs(argumentValueJs)
			? argumentValueJs
			: hoistValueJs(argumentValueJs)
		: undefined;
	const argumentJs = isReference
		? referenceToJs(argument)
		: hoistedArgumentJs ?? '_arg';
	const inArrow = !isReference && hoistedArgumentJs === undefined;
	const chainIndent = inArrow
		? indent + 1
		: indent;
	const reservedName = inArrow
		? reserveFunctionName(branching, 'branching')
		: undefined;
	const delimiterJs = getRowDelimiterJs(chainIndent + 1);
	const emitChain = (): string => {
		let chainJs = '';
		dispatch.tests.forEach((test, index) => {
			if (test.kind === 'never') {
				return;
			}
			const callJs = branchCallToJs(checkResult, branching.branches[index]!, argument, argumentJs, chainIndent);
			if (test.kind === 'always') {
				chainJs += callJs;
				return;
			}
			chainJs += `${branchTestToJs(test, argumentJs)}${delimiterJs}? ${callJs}${delimiterJs}: `;
		});
		if (!dispatch.exhaustive) {
			chainJs += `_noBranchMatched(${argumentJs})`;
		}
		return chainJs;
	};
	if (!inArrow) {
		return emitChain();
	}
	const arrowJs = expressionArrowJs(argumentJs, emitChain, chainIndent);
	return `${reservedName ? assignFunctionNameJs(reservedName, arrowJs) : `(${arrowJs})`}(${argumentValueJs})`;
}

function branchCallToJs(checkResult: CheckResult, branch: ParseValueExpression, argument: ParseValueExpression, argumentJs: string, indent: number): string {
	if (branch.type !== 'functionLiteral') {
		throw new Error('branch is not a functionLiteral');
	}
	// Bedingt ausgewertet: kein Sammelpunkt (siehe HoistContext)
	const expressionArm = getExpressionArm(checkResult, branch, argument);
	if (expressionArm) {
		const expressionJs = withHoistContext(undefined, () => expressionToJs(checkResult, expressionArm, indent + 1));
		return isPlainJs(expressionJs)
			? expressionJs
			: `(${expressionJs})`;
	}
	const reservedName = reserveFunctionName(branch, 'branch');
	const { functionJs } = functionLiteralToJsParts(checkResult, branch, indent);
	const namedJs = assignFunctionNameJs(reservedName, functionJs);
	// Ein Typ-Kopf und () binden nichts, nur ein einzelner Parameter bekommt das Argument.
	const bindsArgument = branch.params.type === 'parameters'
		&& branch.params.singleFields.length === 1;
	return `${reservedName ? namedJs : `(${functionJs})`}(${bindsArgument ? argumentJs : ''})`;
}

function branchTestToJs(test: BranchTest, argumentJs: string): string {
	switch (test.kind) {
		case 'always':
			return 'true';
		case 'never':
			return 'false';
		case 'jsKind':
			return test.kinds
				.map(kind => jsKindTestToJs(kind, argumentJs, test.negated))
				.join(test.negated ? ' && ' : ' || ');
		case 'literal':
			return `${argumentJs} === ${literalValueToJs(test.value)}`;
		case 'literals':
			return test.values
				.map(value => `${argumentJs} === ${literalValueToJs(value)}`)
				.join(' || ');
		case 'field':
			return test.values
				.map(value => `${argumentJs}?.[${stringToJs(test.name)}] === ${literalValueToJs(value)}`)
				.join(' || ');
		case 'bound': {
			const compareJs = `${argumentJs} ${test.relation === 'greater' ? '>' : '<'} ${literalValueToJs(test.value)}`;
			return test.guarded
				? `(${test.jsKinds.length === 1 ? `typeof ${argumentJs} === '${test.jsKinds[0]}'` : `(${test.jsKinds.map(kind => `typeof ${argumentJs} === '${kind}'`).join(' || ')})`} && ${compareJs})`
				: compareJs;
		}
		case 'not':
			return `!(${branchTestToJs(test.test, argumentJs)})`;
		default: {
			const assertNever: never = test;
			throw new Error(`Unexpected BranchTest ${(assertNever as BranchTest).kind}`);
		}
	}
}

const jsKindClasses = {
	date: 'Date',
	blob: 'Blob',
	error: 'Error',
	regex: 'RegExp',
};

function jsKindTestToJs(kind: JsKind, argumentJs: string, negated: boolean): string {
	switch (kind) {
		case 'undefined':
			return `${argumentJs} ${negated ? '!==' : '==='} undefined`;
		case 'boolean':
		case 'bigint':
		case 'number':
		case 'string':
		case 'function':
			return `typeof ${argumentJs} ${negated ? '!==' : '==='} '${kind}'`;
		case 'array':
			return `${negated ? '!' : ''}Array.isArray(${argumentJs})`;
		case 'date':
		case 'blob':
		case 'error':
		case 'regex': {
			const instanceTestJs = `${argumentJs} instanceof ${jsKindClasses[kind]}`;
			return negated
				? `!(${instanceTestJs})`
				: instanceTestJs;
		}
		case 'object':
			// getBranchDispatch testet die Seite mit object nie direkt
			throw new Error('no exact test for object');
		default: {
			const assertNever: never = kind;
			throw new Error(`Unexpected JsKind ${assertNever}`);
		}
	}
}

function literalValueToJs(value: LiteralValue | undefined): string {
	switch (typeof value) {
		case 'bigint':
			return integerToJs(value);
		case 'string':
			return stringToJs(value);
		case 'undefined':
			return 'undefined';
		default:
			return String(value);
	}
}

//#endregion branching mit Typinformation

//#region benannte Argumente mit Typinformation

/**
 * Schreibt benannte Argumente als positionalen Aufruf: Die Namen stehen in Parameterreihenfolge
 * (der Checker prüft es, JUL2501), ein ausgelassener Parameter in der Mitte wird undefined, am Ende
 * entfällt er. Gilt für jede Funktion, deren Parameternamen der Checker kennt (JUL-Literal,
 * Builtin, Funktionswert, importierte Funktion mit Signatur).
 * Ein Argument ohne Parameter (eine verworfene Warnung) wird trotzdem ausgewertet: Steht ein
 * nicht-triviales davon im Aufruf, gehen alle Argumente in geschriebener Reihenfolge an ein Arrow,
 * das sie weiterreicht.
 */
function namedArgumentsToDirectCallJs(
	checkResult: CheckResult,
	parameterNames: string[] | undefined,
	functionJs: string,
	prefixArgument: SimpleExpression | undefined,
	args: ParseDictionaryLiteral,
	indent: number,
): string | undefined {
	if (!parameterNames) {
		return undefined;
	}
	// Das prefixArgument steht vorn und belegt den ersten Parameter. Ein benanntes Argument für
	// denselben Parameter ignoriert assignArgs, es fällt also weg.
	const written: { value: ParseValueExpression; parameterIndex: number; }[] = [];
	if (prefixArgument) {
		written.push({ value: prefixArgument, parameterIndex: 0 });
	}
	for (const field of args.fields) {
		if (field.type !== 'singleDictionaryField'
			|| !field.value) {
			return undefined;
		}
		const name = getCheckedEscapableName(field.name);
		if (name === undefined) {
			return undefined;
		}
		const parameterIndex = parameterNames.indexOf(name);
		written.push({
			value: field.value,
			parameterIndex: prefixArgument && !parameterIndex
				? -1
				: parameterIndex,
		});
	}
	const innerIndent = indent + 1;
	// Die Namen stehen in Parameterreihenfolge (der Checker prüft es), die Auswertung folgt also von
	// selbst der geschriebenen Reihenfolge. Nur ein Argument ohne Parameter muss trotzdem ausgewertet
	// werden und käme sonst ans Ende.
	const needsTemporaries = written.some(argument =>
		argument.parameterIndex < 0
		&& !isTrivialArgument(argument.value));
	const slotsJs: (string | undefined)[] = parameterNames.map(() => undefined);
	written.forEach((argument, index) => {
		if (argument.parameterIndex >= 0) {
			slotsJs[argument.parameterIndex] = needsTemporaries
				? `_arg${index}`
				: expressionToJs(checkResult, argument.value, innerIndent);
		}
	});
	// Fehlende Parameter am Ende brauchen kein undefined, JS füllt sie selbst auf.
	while (slotsJs.length
		&& slotsJs[slotsJs.length - 1] === undefined) {
		slotsJs.pop();
	}
	const argumentsJs = slotsJs.map(slotJs => slotJs ?? 'undefined');
	if (!needsTemporaries) {
		return `${functionJs}(${listValuesToJs(argumentsJs, indent)})`;
	}
	const temporariesJs = written.map((_, index) => `_arg${index}`).join(', ');
	const writtenJs = written.map(argument => expressionToJs(checkResult, argument.value, innerIndent));
	return `((${temporariesJs}) => ${functionJs}(${argumentsJs.join(', ')}))(${listValuesToJs(writtenJs, indent)})`;
}

/** Ohne Seiteneffekt, darf also in anderer Reihenfolge ausgewertet werden */
function isTrivialArgument(value: ParseValueExpression): boolean {
	switch (value.type) {
		case 'reference':
		case 'integer':
		case 'float':
		case 'fraction':
		case 'empty':
			return true;
		case 'text':
			return value.values.every(part => part.type === 'textToken');
		default:
			return false;
	}
}

//#endregion benannte Argumente mit Typinformation

/**
 * Das Präfix-Argument (`x` in `x.f(…)`) als JS, `undefined` ohne. Bei kopierenden Builtins mit Kopienzählung
 * (JUL_COUNT_COPIES).
 */
function prefixArgumentToJs(checkResult: CheckResult, expression: ParseFunctionCall, indent: number): string {
	const functionExpression = expression.functionExpression;
	const prefixArgument = expression.prefixArgument;
	if (!prefixArgument) {
		return 'undefined';
	}
	const copyingBuiltinName = functionExpression?.type === 'reference'
		&& copyingBuiltinNames.has(functionExpression.name.name)
		? functionExpression.name.name
		: undefined;
	return copyingBuiltinName
		? countCopyJs(expressionToJs(checkResult, prefixArgument, indent), prefixArgument, expression, copyingBuiltinName)
		: expressionToJs(checkResult, prefixArgument, indent);
}

function functionCallToJs(checkResult: CheckResult, expression: ParseFunctionCall, indent: number): string {
	const functionExpression = expression.functionExpression;
	if (!functionExpression) {
		return 'undefined';
	}
	if (isImportFunction(functionExpression)) {
		// TODO dynamic import/parser error?
		throw new Error('import at unexpected location.');
		// const path = getPathFromImport(expression);
		// const outPath = path.endsWith(Extension.yaml)
		// 	? path + Extension.json
		// 	: path;
		// return `require("${outPath}")`;
	}
	// Vor dem Präfix-Argument: not(equal(…)) emittiert die Operanden von equal selbst. Der äußerste
	// Aufruf in assert bleibt ein Aufruf, seine Instrumentierung zeigt die Argumente im Fehlerfall.
	const equalOrNotJs = expression === instrumentedAssertCall
		? undefined
		: equalOrNotCallToJs(checkResult, expression, indent);
	if (equalOrNotJs !== undefined) {
		return equalOrNotJs;
	}
	const args = expression.arguments;
	const prefixArgument = expression.prefixArgument;
	// assert und test emittieren ihre Argumente selbst. Vor dem Präfix-Argument: Mit Sammelpunkt wäre es sonst
	// vorgezogen und ausgewertet, ohne dass sie es nehmen.
	if (isNamedFunction(functionExpression, 'assert')) {
		return assertCallToJs(checkResult, expression, indent);
	}
	if (isNamedFunction(functionExpression, 'test')) {
		return testCallToJs(checkResult, expression, functionExpression, indent);
	}
	const prefixNamesStart = last(functionNameScopes)?.length ?? 0;
	const prefixArgJs = prefixArgumentToJs(checkResult, expression, indent);
	if (isNamedFunction(functionExpression, 'assume')) {
		switch (args?.type) {
			case 'list': {
				if (prefixArgument) {
					return assumeCallToJs(checkResult, expression, prefixArgument, prefixArgJs, args.values[0], indent);
				}
				const firstValue = args.values[0];
				// Mit Spread prüft der Checker die Argumente nicht, assume hat dann keinen Wert.
				return firstValue.type === 'spread'
					? 'undefined'
					: assumeCallToJs(checkResult, expression, firstValue, expressionToJs(checkResult, firstValue, indent), args.values[1], indent);
			}
			default:
				return 'undefined';
		}
	}
	const shortCircuitJs = shortCircuitCallToJs(checkResult, expression, prefixArgJs, indent);
	if (shortCircuitJs !== undefined) {
		return shortCircuitJs;
	}
	const integerArithmeticJs = integerArithmeticCallToJs(checkResult, expression, prefixArgJs, indent);
	if (integerArithmeticJs !== undefined) {
		return integerArithmeticJs;
	}
	const functionJs = expressionToJs(checkResult, functionExpression, indent);
	const assertCallName = expression === instrumentedAssertCall
		&& functionExpression.type === 'reference'
		? functionExpression.name.name
		: undefined;
	if (assertCallName !== undefined
		&& (args?.type === 'list' || args?.type === 'empty' || !args)) {
		return assertCallToInstrumentedJs(checkResult, assertCallName, functionJs, expression, indent);
	}
	// Mit Sammelpunkt steht die Schleife davor, ihr Ergebnis in einer Hilfsvariable (siehe HoistContext).
	const context = hoistContext;
	if (context) {
		const nameJs = `_listOut${blockLabelCount}`;
		const assignmentJs = inlinedListAssignmentJs(checkResult, expression, nameJs, context.indent, () => prefixArgJs);
		if (assignmentJs !== undefined) {
			pushHoistedStatement(assignmentJs);
			return nameJs;
		}
	}
	const inlinedListJs = inlinedListCallToJs(checkResult, expression, prefixArgJs, prefixNamesStart, indent);
	if (inlinedListJs !== undefined) {
		return inlinedListJs;
	}
	switch (args?.type) {
		case 'list': {
			const jsValues = parseListValuesToJs(checkResult, args.values, indent);
			const firstValue = args.values[0];
			if (prefixArgument) {
				jsValues.unshift(prefixArgJs);
			}
			else if (functionExpression.type === 'reference'
				&& copyingBuiltinNames.has(functionExpression.name.name)
				&& firstValue.type !== 'spread') {
				const copyingBuiltinName = functionExpression.name.name;
				jsValues[0] = countCopyJs(jsValues[0]!, firstValue, expression, copyingBuiltinName);
			}
			const valuesJs = listValuesToJs(jsValues, indent);
			return `${functionJs}(${valuesJs})`;
		}
		case 'object': {
			// Nur Spreads: eine List, wie f(1 ...values) (der Checker lässt nichts anderes zu).
			const jsValues = parseListValuesToJs(checkResult, args.values, indent);
			if (prefixArgument) {
				jsValues.unshift(prefixArgJs);
			}
			return `${functionJs}(${listValuesToJs(jsValues, indent)})`;
		}
		case 'dictionary': {
			const directCallJs = namedArgumentsToDirectCallJs(checkResult, getCalledParameterNames(checkResult, expression), functionJs, prefixArgument, args, indent);
			if (directCallJs) {
				return directCallJs;
			}
			// Ohne bekannte Parameterliste (Typ Any, JUL5011) gehen die Werte der Reihe nach an die Funktion,
			// die Namen entfallen.
			// Ein Spread unter benannten Argumenten ist ein Fehler (JUL2502), er bleibt undefined.
			const jsArguments = args.fields.map(field =>
				field.type === 'singleDictionaryField' && field.value
					? expressionToJs(checkResult, field.value, indent + 1)
					: 'undefined');
			if (prefixArgument) {
				jsArguments.unshift(prefixArgJs);
			}
			return `${functionJs}(${listValuesToJs(jsArguments, indent)})`;
		}
		case undefined:
		case 'empty': {
			if (prefixArgument) {
				return `${functionJs}(${prefixArgJs})`;
			}
			return `${functionJs}()`;
		}
		default:
			throw new Error('unexpected arguments.type for functionCall: ' + args?.type);
	}
}

/**
 * Der Name der Typfunktion, wenn der Checker diesen Aufruf als ihre Anwendung auf sich selbst
 * markiert hat (Typ TypeOf(alias mit args)).
 */
function getSelfAppliedTypeFunctionName(checkResult: CheckResult, expression: ParseFunctionCall): string | undefined {
	const type = getTypeInfo(checkResult, expression)?.type;
	return type?.julType === 'typeOf'
		&& type.value.julType === 'alias'
		&& type.value.args
		? type.value.name
		: undefined;
}

//#region short circuit

/**
 * Ein Aufruf von and/or mit direkt aufgeführten Argumenten wird zu && bzw. ||, damit nach dem ersten
 * false bzw. true die übrigen Argumente nicht mehr ausgewertet werden. Bei Spread und bei benannten
 * Argumenten (und wenn die Funktion als Wert weitergereicht wird) bleibt es beim Funktionsaufruf, der
 * alle Argumente auswertet.
 */
function shortCircuitCallToJs(checkResult: CheckResult, expression: ParseFunctionCall, prefixArgJs: string, indent: number): string | undefined {
	const junction = getJunction(expression);
	if (!junction) {
		return undefined;
	}
	const [first, ...rest] = junction.operands;
	if (!first) {
		return undefined;
	}
	const firstJs = first === expression.prefixArgument
		? prefixArgJs
		: expressionToJs(checkResult, first, indent);
	const context = hoistContext;
	if (context
		&& rest.some(operand => containsHoistable(checkResult, operand))) {
		return junctionStatementsToJs(checkResult, firstJs, rest, junction.jsOperator, context);
	}
	// Die weiteren Operanden werden nur bedingt ausgewertet: kein Sammelpunkt (siehe HoistContext).
	const restJs = withHoistContext(undefined, () => rest.map(operand => operandToJs(operand, expressionToJs(checkResult, operand, indent))));
	return [operandToJs(first, firstJs), ...restJs].join(` ${junction.jsOperator} `);
}

/**
 * and/or als Anweisungen vor der laufenden Anweisung, wenn ein weiterer Operand etwas vorzuziehen hat:
 * ```js
 * let _t0 = a;
 * if (_t0) {        // or: if (!_t0)
 * 	…vorgezogen aus b
 * 	_t0 = b;
 * }
 * ```
 * Gleichbedeutend mit `a && b`, jeder Block hat einen eigenen Sammelpunkt. Liefert den Namen der Hilfsvariable.
 */
function junctionStatementsToJs(
	checkResult: CheckResult,
	firstJs: string,
	rest: ParseValueExpression[],
	jsOperator: '&&' | '||',
	context: HoistContext,
): string {
	const nameJs = `_t${temporaryCount++}`;
	pushHoistedStatement(`let ${nameJs} = ${firstJs};`);
	const blockIndent = context.indent + 1;
	const blockDelimiterJs = getRowDelimiterJs(blockIndent);
	for (const operand of rest) {
		const blockContext = createHoistContext(blockIndent, [operand]);
		const operandJs = withHoistContext(blockContext, () => expressionToJs(checkResult, operand, blockIndent));
		const statementsJs = [...blockContext.statements, `${nameJs} = ${operandJs};`];
		const conditionJs = jsOperator === '&&'
			? nameJs
			: `!${nameJs}`;
		pushHoistedStatement(`if (${conditionJs}) {${blockDelimiterJs}${statementsJs.join(blockDelimiterJs)}${getRowDelimiterJs(context.indent)}}`);
	}
	return nameJs;
}

/**
 * Klammert den Operanden, wenn er kein primärer Ausdruck ist (zum Beispiel ein Aufruf von and/or,
 * equal oder not, der zum JS-Operator wird, oder eine Verzweigung). Referenzen, Zugriffe, Zahl- und
 * Textliterale und normale Aufrufe brauchen keine Klammern.
 */
function operandToJs(operand: ParseExpression, operandJs: string): string {
	switch (operand.type) {
		case 'reference':
		case 'nestedReference':
		case 'integer':
		case 'float':
		case 'text':
			return operandJs;
		case 'functionCall':
			return getJunction(operand)
				|| getBuiltinOperands(operand, 'equal', 2)
				|| getBuiltinOperands(operand, 'not', 1)
				? `(${operandJs})`
				: operandJs;
		default:
			return `(${operandJs})`;
	}
}

//#endregion short circuit

//#region equal/not

/**
 * equal vergleicht in der Runtime mit ===, not verneint mit !. Ein direkter Aufruf wird deshalb zum
 * JS-Operator und not(equal(…)) zu !==: Das spart je Vergleich zwei Funktionsaufrufe und hält das
 * erzeugte JS kurz. Ein weggelassenes Argument ist Empty, also undefined. Bei Spread, benannten und
 * überzähligen Argumenten bleibt es beim Aufruf. Builtins lassen sich nicht überdecken (JUL3203), der
 * Name genügt.
 */
function equalOrNotCallToJs(checkResult: CheckResult, expression: ParseFunctionCall, indent: number): string | undefined {
	const equalOperands = getBuiltinOperands(expression, 'equal', 2);
	if (equalOperands) {
		return equalityToJs(checkResult, equalOperands, '===', indent);
	}
	const notOperands = getBuiltinOperands(expression, 'not', 1);
	if (!notOperands) {
		return undefined;
	}
	const operand = notOperands[0];
	if (!operand) {
		return '!undefined';
	}
	if (operand.type === 'functionCall') {
		const negatedOperands = getBuiltinOperands(operand, 'equal', 2);
		if (negatedOperands) {
			return equalityToJs(checkResult, negatedOperands, '!==', indent);
		}
	}
	return `!${operandToJs(operand, expressionToJs(checkResult, operand, indent))}`;
}

function equalityToJs(checkResult: CheckResult, operands: ParseValueExpression[], jsOperator: '===' | '!==', indent: number): string {
	const [first, second] = operands;
	const firstJs = first
		? operandToJs(first, expressionToJs(checkResult, first, indent))
		: 'undefined';
	const secondJs = second
		? operandToJs(second, expressionToJs(checkResult, second, indent))
		: 'undefined';
	return `${firstJs} ${jsOperator} ${secondJs}`;
}

/**
 * Das Präfix-Argument und die Argumente eines direkten Aufrufs des Builtins name, in
 * Auswertungsreihenfolge. undefined bei einem anderen Aufruf, bei Spread, benannten Argumenten und
 * mehr als maxOperands Operanden.
 */
function getBuiltinOperands(call: ParseFunctionCall, name: string, maxOperands: number): ParseValueExpression[] | undefined {
	const functionExpression = call.functionExpression;
	if (!functionExpression
		|| !isNamedFunction(functionExpression, name)) {
		return undefined;
	}
	const args = call.arguments;
	let values: ParseValueExpression[];
	switch (args?.type) {
		case 'list':
			if (args.values.some(value => value.type === 'spread')) {
				return undefined;
			}
			values = args.values as ParseValueExpression[];
			break;
		case undefined:
		case 'empty':
			values = [];
			break;
		default:
			return undefined;
	}
	const operands = call.prefixArgument
		? [call.prefixArgument, ...values]
		: values;
	return operands.length <= maxOperands
		? operands
		: undefined;
}

//#endregion equal/not

//#region Integer-Arithmetik

/**
 * Ein Integer-Literal in kanonischer Darstellung: number im sicheren Bereich, sonst bigint
 * (docs/integer-darstellung.md).
 */
function integerToJs(value: bigint): string {
	return value <= maxSafeBigInt && value >= -maxSafeBigInt
		? `${value}`
		: `${value}n`;
}

const maxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);

const integerArithmeticOperators: { readonly [functionName: string]: { helperJs: string; minOperands: number; maxOperands: number; } | undefined; } = {
	add: { helperJs: '_addInteger', minOperands: 1, maxOperands: Infinity },
	multiply: { helperJs: '_multiplyInteger', minOperands: 1, maxOperands: Infinity },
	subtract: { helperJs: '_subtractInteger', minOperands: 2, maxOperands: 2 },
};

/**
 * add, subtract und multiply sind in der Runtime generisch über Rational (Integer oder Fraction), add und multiply
 * variadisch. Sind alle Operanden laut Typ Integer, genügt der Integer-Helfer der Runtime (_addInteger usw.): Er
 * rechnet im sicheren Bereich mit number und weicht nur bei Überlauf auf bigint aus
 * (docs/integer-darstellung.md). Variadische Aufrufe werden linksassoziativ verschachtelt.
 * Nur mit Typinformation, bei Spread und benannten Argumenten bleibt es beim Aufruf. Builtins lassen sich nicht
 * überdecken (JUL3203), der Name genügt.
 */
function integerArithmeticCallToJs(checkResult: CheckResult, expression: ParseFunctionCall, prefixArgJs: string, indent: number): string | undefined {
	if (!useTypeInfo) {
		return undefined;
	}
	const functionExpression = expression.functionExpression;
	const args = expression.arguments;
	if (functionExpression?.type !== 'reference') {
		return undefined;
	}
	const operator = integerArithmeticOperators[functionExpression.name.name];
	if (!operator) {
		return undefined;
	}
	let values: ParseValueExpression[];
	switch (args?.type) {
		case 'list':
			if (args.values.some(value => value.type === 'spread')) {
				return undefined;
			}
			values = args.values as ParseValueExpression[];
			break;
		case undefined:
		case 'empty':
			values = [];
			break;
		default:
			return undefined;
	}
	const operands = expression.prefixArgument
		? [expression.prefixArgument, ...values]
		: values;
	if (operands.length < operator.minOperands
		|| operands.length > operator.maxOperands
		|| !operands.every(operand => isIntegerTyped(checkResult, operand))) {
		return undefined;
	}
	const emitted = operands.map((operand): EmittedIntegerOperand => {
		const js = operand === expression.prefixArgument
			? prefixArgJs
			: expressionToJs(checkResult, operand, indent);
		return {
			js: js,
			isPrimary: operand.type === 'reference'
				|| operand.type === 'nestedReference'
				|| /^-?\d+n?$/.test(js),
			bounds: getExpressionIntegerBounds(checkResult, operand),
		};
	});
	return emitted.reduce((accumulator, operand) => integerOperationToJs(operator, accumulator, operand)).js;
}

interface EmittedIntegerOperand {
	js: string;
	/** Braucht als Operand von + - * keine Klammern. */
	isPrimary: boolean;
	bounds: IntegerBounds;
}

/**
 * Eine Rechnung mit zwei Operanden. Liegen beide Operanden und das Ergebnis laut Bereich sicher im sicheren Bereich,
 * sind beide number und das Ergebnis ist es auch: dann der JS-Operator ohne Prüfung, sonst der Helfer.
 */
function integerOperationToJs(
	operator: { helperJs: string; },
	left: EmittedIntegerOperand,
	right: EmittedIntegerOperand,
): EmittedIntegerOperand {
	const bounds = getIntegerOperationBounds(operator.helperJs, left.bounds, right.bounds);
	if (!isSafeIntegerBounds(left.bounds)
		|| !isSafeIntegerBounds(right.bounds)
		|| !isSafeIntegerBounds(bounds)) {
		return {
			js: `${operator.helperJs}(${left.js}, ${right.js})`,
			isPrimary: true,
			bounds: bounds,
		};
	}
	const leftJs = left.isPrimary ? left.js : `(${left.js})`;
	const rightJs = right.isPrimary ? right.js : `(${right.js})`;
	switch (operator.helperJs) {
		case '_addInteger':
			return { js: `(${leftJs} + ${rightJs})`, isPrimary: true, bounds: bounds };
		case '_subtractInteger':
			return { js: `(${leftJs} - ${rightJs})`, isPrimary: true, bounds: bounds };
		case '_multiplyInteger':
			// 0 * -5 ergibt in JS -0, die Invariante kennt nur 0. + 0 macht daraus 0.
			return {
				js: mayProduceNegativeZero(left.bounds, right.bounds)
					? `(${leftJs} * ${rightJs} + 0)`
					: `(${leftJs} * ${rightJs})`,
				isPrimary: true,
				bounds: bounds,
			};
		default:
			throw new Error('unexpected integer helper: ' + operator.helperJs);
	}
}

/**
 * Die Grenzen eines Integer-Ausdrucks laut Typ, beide inklusive, undefined = offen oder nicht ablesbar
 * (docs/integer-darstellung.md).
 */
interface IntegerBounds {
	min?: bigint;
	max?: bigint;
}

function getExpressionIntegerBounds(checkResult: CheckResult, expression: ParseExpression): IntegerBounds {
	const typeInfo = getTypeInfo(checkResult, expression);
	return typeInfo
		? getIntegerBounds(resolvePlaceholders(typeInfo.type), new Set())
		: {};
}

/** JS-Arrays und -Strings haben höchstens 2^32 - 1 Elemente. */
const maxJsLength = 4294967295n;

/**
 * Wie getIntegerMinimum/getIntegerMaximum der Typ-Algebra, aber mit Grenzen, deren Wert selbst ein Typ mit Bereich
 * ist (Not(GreaterInteger(length(values))) im Index von map), und mit der Obergrenze einer Länge im JS-Target. Die
 * gehört nicht in die Typ-Algebra: Sie hängt vom Target ab und stünde sonst in jedem angezeigten Typ.
 * Betrachtet nur die ganzen Zahlen des Typs: Der Aufrufer weiß schon, dass der Ausdruck ein Integer ist.
 */
function getIntegerBounds(rawType: CompileTimeType, visiting: Set<CompileTimeType>): IntegerBounds {
	if (visiting.has(rawType)) {
		return {};
	}
	visiting.add(rawType);
	const bounds = getIntegerBoundsUnguarded(resolveAlias(rawType), visiting);
	visiting.delete(rawType);
	return bounds;
}

function getIntegerBoundsUnguarded(type: CompileTimeType, visiting: Set<CompileTimeType>): IntegerBounds {
	switch (type.julType) {
		case 'integerLiteral':
			return { min: type.value, max: type.value };
		case 'bound': {
			if (type.Family !== 'integer') {
				return {};
			}
			// x > V ≥ m heißt x ≥ m + 1, x < V ≤ n heißt x ≤ n - 1.
			const valueBounds = getIntegerBounds(type.Value, visiting);
			return type.Relation === 'greater'
				? { min: addBound(valueBounds.min, 1n) }
				: { max: addBound(valueBounds.max, -1n) };
		}
		case 'not': {
			const source = resolveAlias(type.SourceType);
			if (source.julType !== 'bound'
				|| source.Family !== 'integer') {
				return {};
			}
			const valueBounds = getIntegerBounds(source.Value, visiting);
			return source.Relation === 'greater'
				? { max: valueBounds.max }
				: { min: valueBounds.min };
		}
		case 'lengthOf':
			return { min: type.Offset, max: maxJsLength + type.Offset };
		case 'and': {
			const result: IntegerBounds = {};
			for (const choiceType of type.ChoiceTypes) {
				const choiceBounds = getIntegerBounds(choiceType, visiting);
				if (choiceBounds.min !== undefined
					&& (result.min === undefined || choiceBounds.min > result.min)) {
					result.min = choiceBounds.min;
				}
				if (choiceBounds.max !== undefined
					&& (result.max === undefined || choiceBounds.max < result.max)) {
					result.max = choiceBounds.max;
				}
			}
			return result;
		}
		case 'or': {
			let min: bigint | undefined;
			let max: bigint | undefined;
			let first = true;
			for (const choiceType of type.ChoiceTypes) {
				const choiceBounds = getIntegerBounds(choiceType, visiting);
				if (first) {
					min = choiceBounds.min;
					max = choiceBounds.max;
					first = false;
					continue;
				}
				min = min === undefined || choiceBounds.min === undefined
					? undefined
					: choiceBounds.min < min ? choiceBounds.min : min;
				max = max === undefined || choiceBounds.max === undefined
					? undefined
					: choiceBounds.max > max ? choiceBounds.max : max;
			}
			return { min: min, max: max };
		}
		default:
			return {};
	}
}

function addBound(bound: bigint | undefined, offset: bigint): bigint | undefined {
	return bound === undefined
		? undefined
		: bound + offset;
}

function getIntegerOperationBounds(helperJs: string, left: IntegerBounds, right: IntegerBounds): IntegerBounds {
	switch (helperJs) {
		case '_addInteger':
			return {
				min: left.min !== undefined && right.min !== undefined ? left.min + right.min : undefined,
				max: left.max !== undefined && right.max !== undefined ? left.max + right.max : undefined,
			};
		case '_subtractInteger':
			return {
				min: left.min !== undefined && right.max !== undefined ? left.min - right.max : undefined,
				max: left.max !== undefined && right.min !== undefined ? left.max - right.min : undefined,
			};
		case '_multiplyInteger': {
			if (left.min === undefined
				|| left.max === undefined
				|| right.min === undefined
				|| right.max === undefined) {
				return {};
			}
			const products = [
				left.min * right.min,
				left.min * right.max,
				left.max * right.min,
				left.max * right.max,
			];
			return {
				min: products.reduce((first, second) => second < first ? second : first),
				max: products.reduce((first, second) => second > first ? second : first),
			};
		}
		default:
			return {};
	}
}

function isSafeIntegerBounds(bounds: IntegerBounds): boolean {
	return bounds.min !== undefined
		&& bounds.max !== undefined
		&& bounds.min >= -maxSafeBigInt
		&& bounds.max <= maxSafeBigInt;
}

/** Ein Produkt ist -0, wenn ein Faktor 0 und der andere negativ ist. Nur mit bekannten Grenzen aufrufen. */
function mayProduceNegativeZero(left: IntegerBounds, right: IntegerBounds): boolean {
	const containsZero = (bounds: IntegerBounds) => bounds.min! <= 0n && bounds.max! >= 0n;
	return (containsZero(left) && right.min! < 0n)
		|| (containsZero(right) && left.min! < 0n);
}

/** Laut Typ sicher ein Integer. Any und unbekannte Typen zählen nicht: Die Teilmengenprüfung ist für Any permissiv. */
function isIntegerTyped(checkResult: CheckResult, expression: ParseExpression): boolean {
	const typeInfo = getTypeInfo(checkResult, expression);
	if (!typeInfo) {
		return false;
	}
	const type = resolvePlaceholders(typeInfo.type);
	return !containsAnyType(type, new Set())
		&& isSubtypeOf(type, builtinInteger) === true;
}

function containsAnyType(rawType: CompileTimeType, visited: Set<CompileTimeType>): boolean {
	if (visited.has(rawType)) {
		return false;
	}
	visited.add(rawType);
	const type = resolveAlias(rawType);
	switch (type.julType) {
		case 'any':
		case 'invalid':
			return true;
		case 'or':
		case 'and':
			return type.ChoiceTypes.some(choiceType => containsAnyType(choiceType, visited));
		default:
			return false;
	}
}

//#endregion Integer-Arithmetik

//#region inlined list functions

/** Was ein Parameter des Callbacks bekommt */
type InlinedListParameter = 'accumulator' | 'value' | 'index';

/**
 * Wie eine Listenfunktion als Schleife aussieht: `init` steht vor der Schleife, `step` bekommt das Ergebnis des
 * Callbacks und `finish` steht danach. Ist die Liste empty, liefert die Funktion `emptyResult`, wie die
 * Runtime-Implementierung. `step` und `finish` geben ihr Ergebnis über den Ausgang der Schleife ab (exitToJs),
 * `step` nur, um die Schleife vorzeitig zu verlassen (exists, all, findFirst). `indent` ist die Einrückung der
 * ersten Zeile.
 */
interface InlinedListFunction {
	/** Die Parameter des Callbacks der Reihe nach, ein Literal darf weniger nehmen */
	readonly parameters: readonly InlinedListParameter[];
	/** Argumente zwischen der Liste und dem Callback (bei aggregate: der Typ und der Startwert) */
	readonly extraArgumentCount: number;
	/** Welches der Zusatzargumente der Startwert des Akkumulators ist */
	readonly initialValueArgument?: number;
	readonly emptyResult: string;
	readonly init: string[];
	readonly step: (resultJs: string, indent: number, loopExit: ListExit) => string;
	readonly finish: (exit: ListExit, indent: number) => string;
}

/** `if (bedingung) { Ausgang mit resultJs }` */
function ifExitJs(conditionJs: string, loopExit: ListExit, resultJs: string, indent: number): string {
	return `if (${conditionJs}) {${getRowDelimiterJs(indent + 1)}${exitToJs(loopExit, resultJs, indent + 1)}${getRowDelimiterJs(indent)}}`;
}

const listResultJs = '_listResult.length ? _listResult : undefined';

const inlinedListFunctions: { readonly [functionName: string]: InlinedListFunction | undefined; } = {
	exists: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'false',
		init: [],
		step: (resultJs, indent, loopExit) => ifExitJs(resultJs, loopExit, 'true', indent),
		finish: (exit, indent) => exitToJs(exit, 'false', indent),
	},
	all: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'true',
		init: [],
		step: (resultJs, indent, loopExit) => ifExitJs(`!(${resultJs})`, loopExit, 'false', indent),
		finish: (exit, indent) => exitToJs(exit, 'true', indent),
	},
	findFirst: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'undefined',
		init: [],
		step: (resultJs, indent, loopExit) => ifExitJs(resultJs, loopExit, '_listValues[_listIndex]', indent),
		finish: (exit, indent) => exitToJs(exit, 'undefined', indent),
	},
	filter: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'undefined',
		init: ['const _listResult = [];'],
		step: (resultJs, indent) => `if (${resultJs}) {${getRowDelimiterJs(indent + 1)}_listResult.push(_listValues[_listIndex]);${getRowDelimiterJs(indent)}}`,
		finish: (exit, indent) => exitToJs(exit, listResultJs, indent),
	},
	map: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'undefined',
		init: ['const _listResult = [];'],
		step: resultJs => `_listResult.push(${resultJs});`,
		finish: (exit, indent) => exitToJs(exit, listResultJs, indent),
	},
	filterMap: {
		parameters: ['value', 'index'],
		extraArgumentCount: 0,
		emptyResult: 'undefined',
		init: ['const _listResult = [];'],
		step: (resultJs, indent) => {
			const delimiterJs = getRowDelimiterJs(indent);
			return `const _listMapped = ${resultJs};${delimiterJs}if (_listMapped !== undefined) {${getRowDelimiterJs(indent + 1)}_listResult.push(_listMapped);${delimiterJs}}`;
		},
		finish: (exit, indent) => exitToJs(exit, listResultJs, indent),
	},
	aggregate: {
		parameters: ['accumulator', 'value', 'index'],
		extraArgumentCount: 2,
		initialValueArgument: 1,
		emptyResult: '_listAccumulator',
		init: [],
		step: resultJs => `_listAccumulator = ${resultJs};`,
		finish: (exit, indent) => exitToJs(exit, '_listAccumulator', indent),
	},
};

const inlinedListParameterJs: { readonly [parameter in InlinedListParameter]: string; } = {
	accumulator: '_listAccumulator',
	value: '_listValues[_listIndex]',
	index: '(_listIndex + 1)',
};

/**
 * Ein Aufruf einer Listenfunktion mit einem Funktionsliteral als Callback wird zu einer Schleife an
 * der Aufrufstelle: keine Closure je Aufruf, und der Index entsteht nur, wenn das Literal ihn als
 * Parameter nimmt. Der Name allein genügt, weil core-lib-Namen nicht überschrieben werden können.
 * Alles andere (Callback als Wert, Typ-Guards, Rest, Spread, benannte Argumente) bleibt beim
 * Funktionsaufruf.
 * Als Ausdruck steht die Schleife in einer IIFE. Als Ergebnis eines Rumpfs, als Wert einer Definition und als
 * Ergebnis eines Callbacks stehen ihre Anweisungen direkt an Ort und Stelle (inlinedListToExitJs,
 * inlinedListDefinitionToJs): gleichbedeutend, aber ohne Closure und Aufruf je Ausführung (Jul-Finding 100 in
 * yugioh; A/B der yugioh-Suche −6,8 % und −6,0 %, Fixture list-search −50 %).
 * Listenschleifen mitten in einem Ausdruck bleiben IIFEs, siehe docs/wip/js-performance-plan.md, Punkt 1.
 */
function inlinedListCallToJs(checkResult: CheckResult, expression: ParseFunctionCall, prefixArgJs: string, prefixNamesStart: number, indent: number): string | undefined {
	// Name vor dem Rumpf, damit die Namen anonymer Funktionen in Quellreihenfolge zählen.
	const reservedName = expression.functionExpression?.type === 'reference'
		? reserveFunctionName(expression, expression.functionExpression.name.name)
		: undefined;
	let statements: string[] | undefined;
	const { declarationJs } = withFunctionNameScope(() => {
		statements = inlinedListStatementsToJs(checkResult, expression, () => prefixArgJs, indent + 2, returnExit);
		return '';
	});
	if (statements === undefined) {
		releaseFunctionName(reservedName);
		return undefined;
	}
	// Das Präfix-Argument wurde vorab im äußeren Scope emittiert, läuft aber in der IIFE: Seine Namen
	// gehören in deren Deklaration.
	const prefixNames = last(functionNameScopes)?.splice(prefixNamesStart) ?? [];
	const declarations = [
		...prefixNames.length ? [`let ${prefixNames.join(', ')};`] : [],
		...declarationJs ? [declarationJs] : [],
	];
	const delimiterJs = getRowDelimiterJs(indent + 2);
	const iifeJs = assignFunctionNameJs(reservedName, `() => {${delimiterJs}${[...declarations, ...statements].join(delimiterJs)}${getRowDelimiterJs(indent + 1)}}`);
	return `${reservedName ? iifeJs : `(${iifeJs})`}()`;
}

/**
 * Eine Listenschleife, die ihr Ergebnis in die Variable nameJs schreibt:
 * ```js
 * let x;
 * _list0: {
 * 	…Schleife, jeder Ausstieg als `x = ergebnis; break _list0;`
 * }
 * ```
 * Gleichbedeutend mit `const x = (() => {…})()`, aber ohne Closure und Aufruf. Der Block hält `_listValues` und
 * die übrigen Hilfsnamen lokal. undefined, wenn der Aufruf nicht inline erzeugt wird.
 */
function inlinedListAssignmentJs(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	nameJs: string,
	indent: number,
	getPrefixArgJs = (): string => prefixArgumentToJs(checkResult, call, indent),
): string | undefined {
	// Erst prüfen, dann das Label vergeben: Für einen anderen Aufruf soll der Zähler nicht weiterlaufen.
	if (!getInlinedListCall(call)) {
		return undefined;
	}
	// Nummer vorab vergeben: Verschachtelte Definitionen in den Callbacks entstehen beim Erzeugen der Schleife und
	// brauchen ein anderes Label (gleiches Label im eigenen Block ist ein Syntaxfehler). Lücken schaden nicht.
	const labelJs = `_list${blockLabelCount++}`;
	const statements = inlinedListStatementsToJs(
		checkResult,
		call,
		getPrefixArgJs,
		indent + 1,
		{ kind: 'assign', nameJs: nameJs, labelJs: labelJs, final: true },
	);
	if (statements === undefined) {
		return undefined;
	}
	const delimiterJs = getRowDelimiterJs(indent + 1);
	return `let ${nameJs};${getRowDelimiterJs(indent)}${labelJs}: {${delimiterJs}${statements.join(delimiterJs)}${getRowDelimiterJs(indent)}}`;
}

/**
 * Eine Definition `x = liste.f((value) => …)` in einem Rumpf (nicht auf oberster Ebene, die wird exportiert),
 * siehe inlinedListAssignmentJs.
 */
function inlinedListDefinitionToJs(checkResult: CheckResult, expression: ParseExpression, indent: number): string | undefined {
	if (expression.type !== 'definition'
		|| expression.name.name === discardName
		|| expression.value?.type !== 'functionCall') {
		return undefined;
	}
	return inlinedListAssignmentJs(checkResult, expression.value, escapeReservedJsVariableName(expression.name.name), indent);
}

/**
 * Eine Listenschleife als Ergebnis einer Anweisungsfolge, die es an `exit` gibt. Über return oder assign gibt die
 * Schleife es direkt ab. Ein step-Ausgang gehört zu einer umschließenden Schleife: Sein continue ohne Label träfe
 * die innere, und `_listResult` & Co. der inneren verdeckten die der äußeren. Die Schleife schreibt ihr Ergebnis
 * dann in eine Hilfsvariable (inlinedListAssignmentJs), der step folgt nach ihrem Block.
 * undefined, wenn der Aufruf nicht inline erzeugt wird.
 */
function inlinedListToExitJs(checkResult: CheckResult, call: ParseFunctionCall, indent: number, exit: Exit): string | undefined {
	if (call === instrumentedAssertCall) {
		return undefined;
	}
	if (exit.kind !== 'step') {
		return inlinedListStatementsToJs(checkResult, call, () => prefixArgumentToJs(checkResult, call, indent), indent, exit)
			?.join(getRowDelimiterJs(indent));
	}
	const resultNameJs = `_listOut${blockLabelCount}`;
	const assignmentJs = inlinedListAssignmentJs(checkResult, call, resultNameJs, indent);
	return assignmentJs === undefined
		? undefined
		: `${assignmentJs}${getRowDelimiterJs(indent)}${exitToJs(exit, resultNameJs, indent)}`;
}

/**
 * Eine Definition `x = y ? …` in einem Rumpf (nicht auf oberster Ebene, die wird exportiert):
 * ```js
 * let x;
 * _branching0: {
 * 	if (test) {
 * 		…
 * 		x = ergebnis;
 * 		break _branching0;
 * 	}
 * 	…Catch-all
 * 	x = ergebnis;
 * }
 * ```
 * Gleichbedeutend mit der ?:-Kette aus branchDispatchToJs, aber ohne Closure und Aufruf je Arm. Der Block hält
 * das Hilfsargument und die Definitionen des Catch-all lokal. undefined, wenn sich das branching nicht inline
 * emittieren lässt.
 */
function branchingDefinitionToJs(checkResult: CheckResult, expression: ParseExpression, indent: number): string | undefined {
	if (expression.type !== 'definition'
		|| expression.name.name === discardName
		|| expression.value?.type !== 'branching') {
		return undefined;
	}
	const value = expression.value;
	const dispatch = getInlinableDispatch(checkResult, value);
	if (!dispatch) {
		return undefined;
	}
	// Nummer vorab vergeben, wie in inlinedListAssignmentJs
	return branchingAssignmentJs(checkResult, value, dispatch, escapeReservedJsVariableName(expression.name.name), `_branching${blockLabelCount++}`, indent);
}

/**
 * Ein branching, das sein Ergebnis in die Variable nameJs schreibt, als if-Blöcke im benannten Block labelJs
 * (Beispiel bei branchingDefinitionToJs).
 */
function branchingAssignmentJs(
	checkResult: CheckResult,
	branching: ParseBranching,
	dispatch: BranchDispatch,
	nameJs: string,
	labelJs: string,
	indent: number,
): string {
	const statementsJs = branchingStatementsToJs(checkResult, branching, dispatch, indent + 1, undefined, {
		kind: 'assign',
		nameJs: nameJs,
		labelJs: labelJs,
		final: true,
	});
	return `let ${nameJs};${getRowDelimiterJs(indent)}${labelJs}: {${getRowDelimiterJs(indent + 1)}${statementsJs}${getRowDelimiterJs(indent)}}`;
}

/**
 * Eine Definition, deren Wert ohne IIFE als Anweisungen entsteht: Listenschleife oder branching.
 */
function definitionStatementsToJs(checkResult: CheckResult, expression: ParseExpression, indent: number): string | undefined {
	return inlinedListDefinitionToJs(checkResult, expression, indent)
		?? branchingDefinitionToJs(checkResult, expression, indent);
}

/**
 * Eine Anweisung eines Rumpfs, die nicht dessen Rückgabewert ist. Eine Definition mit Listenschleife oder
 * branching ohne IIFE.
 */
function bodyStatementToJs(checkResult: CheckResult, expression: ParseExpression, indent: number): string {
	return definitionStatementsToJs(checkResult, expression, indent)
		?? terminateStatementJs(expressionToJs(checkResult, expression, indent));
}

/**
 * Die Anweisungen der Schleife eines inline erzeugten Listenaufrufs ab der Einrückung indent, jeder Weg endet mit
 * dem Ausgang exit. Der Rumpf des Callbacks ist ein Rumpf wie jeder andere (functionBodyToJs), sein Ergebnis geht
 * an einen step-Ausgang. undefined, wenn der Aufruf nicht inline erzeugt wird. getPrefixArgJs wird erst gerufen,
 * wenn das feststeht.
 */
interface InlinedListCall {
	readonly inlined: InlinedListFunction;
	/** Die Liste: Präfix-Argument oder erstes Argument */
	readonly list: ParseValueExpression;
	readonly initialValue: ParseValueExpression | undefined;
	readonly callback: ParseFunctionLiteral & { params: ParseParameterFields; };
	/** Was vor der Schleife ausgewertet wird: Liste und Startwert */
	readonly inputs: ParseValueExpression[];
}

/**
 * Der Aufruf, wenn er als Schleife emittiert wird (inlinedListStatementsToJs), sonst undefined.
 */
function getInlinedListCall(expression: ParseFunctionCall): InlinedListCall | undefined {
	const functionExpression = expression.functionExpression;
	const args = expression.arguments;
	if (expression === instrumentedAssertCall
		|| functionExpression?.type !== 'reference'
		|| args?.type !== 'list'
		|| args.values.some(value => value.type === 'spread')) {
		return undefined;
	}
	const inlined = inlinedListFunctions[functionExpression.name.name];
	if (inlined === undefined) {
		return undefined;
	}
	const prefixArgument = expression.prefixArgument;
	const values = args.values as ParseValueExpression[];
	if (values.length !== (prefixArgument ? 0 : 1) + inlined.extraArgumentCount + 1) {
		return undefined;
	}
	const callback = values[values.length - 1]!;
	if (callback.type !== 'functionLiteral'
		|| callback.params.type !== 'parameters'
		|| callback.params.rest
		|| callback.params.singleFields.length > inlined.parameters.length
		|| callback.params.singleFields.some(field => field.typeGuard)
		|| !callback.body.length) {
		return undefined;
	}
	const listOffset = prefixArgument ? 0 : 1;
	const list = (prefixArgument ?? values[0]) as ParseValueExpression;
	const initialValue = inlined.initialValueArgument === undefined
		? undefined
		: values[listOffset + inlined.initialValueArgument]!;
	return {
		inlined: inlined,
		list: list,
		initialValue: initialValue,
		callback: callback as InlinedListCall['callback'],
		inputs: initialValue ? [list, initialValue] : [list],
	};
}

function inlinedListStatementsToJs(checkResult: CheckResult, expression: ParseFunctionCall, getPrefixArgJs: () => string, indent: number, exit: ListExit): string[] | undefined {
	const listCall = getInlinedListCall(expression);
	if (!listCall) {
		return undefined;
	}
	const { inlined, callback } = listCall;
	const valuesJs = expression.prefixArgument
		? getPrefixArgJs()
		: expressionToJs(checkResult, listCall.list, indent);
	const delimiterJs = getRowDelimiterJs(indent);
	const bodyIndent = indent + 1;
	const bodyDelimiterJs = getRowDelimiterJs(bodyIndent);
	const bindings = callback.params.singleFields
		.map((field, index) => field.name.name === discardName
			? undefined
			: `const ${escapeReservedJsVariableName(field.name.name)} = ${inlinedListParameterJs[inlined.parameters[index]!]};`)
		.filter(isDefined);
	// Der step im Callback und die Prüfung auf eine leere Liste verlassen die Schleife vorzeitig, nie als letzte
	// Anweisung. finish steht am Ende.
	const loopExit = nonFinalExit(exit);
	const bodyJs = functionBodyToJs(checkResult, callback.body, bodyIndent, undefined, coverageCounterJs(callback), {
		kind: 'step',
		loop: inlined,
		loopExit: loopExit,
		final: true,
	});
	const header = [`const _listValues = ${valuesJs};`];
	if (listCall.initialValue) {
		header.push(`let _listAccumulator = ${expressionToJs(checkResult, listCall.initialValue, indent)};`);
	}
	header.push(`if (!_listValues) {${bodyDelimiterJs}${exitToJs(loopExit, inlined.emptyResult, bodyIndent)}${delimiterJs}}`, ...inlined.init);
	const bindingsJs = bindings.map(binding => bodyDelimiterJs + binding).join('');
	const loop = `for (let _listIndex = 0; _listIndex < _listValues.length; _listIndex++) {${bindingsJs}${bodyJs}${delimiterJs}}`;
	return [...header, loop, inlined.finish(exit, indent)];
}

//#endregion inlined list functions

function referenceToJs(reference: ParseReference): string {
	const name = reference.name.name;
	const nameJs = escapeReservedJsVariableName(name);
	// Die Selbstreferenz eines rekursiven Typs würde ausgewertet, bevor die Konstante fertig ist.
	return isEvaluatedDuringOwnDefinition(reference, name)
		? `_lazyType(${stringToJs(name)}, () => ${nameJs})`
		: nameJs;
}

/**
 * Steht die Referenz im Wert der Definition dieses Namens, ohne Funktionsliteral dazwischen? Ein
 * Funktionsrumpf läuft erst beim Aufruf, bis dahin ist die Definition fertig.
 */
function isEvaluatedDuringOwnDefinition(reference: ParseReference, name: string): boolean {
	let current: PositionedExpression | undefined = reference.parent;
	while (current) {
		switch (current.type) {
			case 'functionLiteral':
				return false;
			case 'definition':
				if (current.name.name === name) {
					return true;
				}
				break;
			default:
				break;
		}
		current = current.parent;
	}
	return false;
}

function parametersToJs(checkResult: CheckResult, parameters: ParseParameterFields, indent: number): string {
	const innerIndent = indent + 1;
	const innerIndent2 = indent + 2;
	const innerIndent3 = indent + 3;
	const parametersFieldsJs: string[] = [];
	if (parameters.singleFields.length) {
		const singleNamesValuesJs = parameters.singleFields.map(field => {
			const fieldsJs: string[] = [singleDictionaryFieldToJsInternal('name', stringToJs(field.name.name))];
			if (field.source) {
				fieldsJs.push(singleDictionaryFieldToJsInternal('source', stringToJs(field.source.name)));
			}
			if (field.typeGuard) {
				fieldsJs.push(singleDictionaryFieldToJsInternal('type', expressionToJs(checkResult, field.typeGuard, innerIndent3)));
			}
			return dictionaryToJs(fieldsJs, innerIndent2);
		});
		const singleNamesJs = listToJs(singleNamesValuesJs, innerIndent);
		parametersFieldsJs.push(singleDictionaryFieldToJsInternal('singleNames', singleNamesJs));
	}
	if (parameters.rest) {
		const restFieldsJs: string[] = [];
		if (parameters.rest.typeGuard) {
			restFieldsJs.push(singleDictionaryFieldToJsInternal('type', expressionToJs(checkResult, parameters.rest.typeGuard, innerIndent2)));
		}
		const restJs = dictionaryToJs(restFieldsJs, innerIndent);
		parametersFieldsJs.push(singleDictionaryFieldToJsInternal('rest', restJs));
	}
	return dictionaryToJs(parametersFieldsJs, indent);
}

/**
 * Ein gültiges Pattern ohne Interpolation wird ein JS-Regex-Literal. Ein ungültiges (vom Checker
 * gemeldet) wird new RegExp, als Literal wäre es ein Syntaxfehler im ganzen Bundle. Mit Interpolation
 * setzt die Runtime das Pattern zusammen, bei unbekannten Gruppen ohne zu werfen.
 */
function regexLiteralToJs(checkResult: CheckResult, regexLiteral: ParseTextLiteral, indent: number): string {
	const strings: string[] = [''];
	const patternsJs: string[] = [];
	regexLiteral.values.forEach(value => {
		if (value.type === 'textToken') {
			strings[strings.length - 1] += value.value;
			return;
		}
		patternsJs.push(expressionToJs(checkResult, value, indent));
		strings.push('');
	});
	if (patternsJs.length) {
		// Ohne Typen (constant folding) der Helfer, der nicht wirft
		const literalType = useTypeInfo
			? getTypeInfo(checkResult, regexLiteral)?.type
			: undefined;
		const helper = literalType?.julType === 'regex'
			? '_createRegex'
			: '_tryCreateRegex';
		return `${helper}([${strings.map(stringToJs).join(', ')}], [${patternsJs.join(', ')}])`;
	}
	const source = strings[0]!;
	try {
		new RegExp(source);
	}
	catch {
		return `new RegExp(${stringToJs(source)})`;
	}
	return source
		? `/${escapeRegexLiteralSlashes(source)}/`
		// Zwei Schrägstriche wären ein Kommentar
		: '/(?:)/';
}

/**
 * Ein / außerhalb eines Escapes beendete das Literal. \/ ist ohne Flag u überall ein Identitäts-Escape,
 * auch in einer Zeichenklasse, und source bleibt gleich.
 */
function escapeRegexLiteralSlashes(source: string): string {
	let escaped = '';
	for (let index = 0; index < source.length; index++) {
		const character = source[index]!;
		if (character === '\\') {
			escaped += character + (source[index + 1] ?? '');
			index++;
			continue;
		}
		escaped += character === '/' ? '\\/' : character;
	}
	return escaped;
}

function textLiteralToJs(checkResult: CheckResult, stringLiteral: ParseTextLiteral, indent: number): string {
	if (stringLiteral.language === 'regex') {
		return regexLiteralToJs(checkResult, stringLiteral, indent);
	}
	const stringValue = stringLiteral.values.map(value => {
		if (value.type === 'textToken') {
			return escapeStringForBacktickJs(value.value);
		}
		return `\${${expressionToJs(checkResult, value, indent)}}`;
	}).join('');
	return `\`${stringValue}\``;
}

function dictionaryToJs(fieldsJs: string[], indent: number): string {
	return `{${listValuesToJs(fieldsJs, indent)}}`;
}

function singleDictionaryFieldToJs(
	name: ParseValueExpression | Name,
	valueJs: string,
): string {
	const checkedName = getCheckedEscapableName(name);
	if (checkedName === undefined) {
		throw new Error('checkedName mising for DictionaryField');
	}
	return singleDictionaryFieldToJsInternal(stringToJs(checkedName), valueJs);
}

function singleDictionaryFieldToJsInternal(
	nameJs: string,
	valueJs: string,
): string {
	return `${nameJs}: ${valueJs}`;
}

function spreadDictionaryFieldToJs(valueJs: string): string {
	return `...${valueJs}`;
}

/**
 * Mit JUL_COUNT_COPIES=1 beim Build läuft die Quelle jeder Kopierstelle durch einen Zähler, den
 * scripts/count-copies.mjs setzt. Messinstrument für docs/backlog/inplace-mutationen.md.
 */
function countCopyJs(valueJs: string, source: ParseExpression, copyExpression: ParseExpression, kind: string): string {
	if (!countCopies
		|| !useTypeInfo) {
		return valueJs;
	}
	const category = classifyCopySource(source, copyExpression);
	const site = `${sourceFilePath}:${copyExpression.startRowIndex + 1}:${kind}:${category}`;
	return `globalThis._julCountCopy(${stringToJs(site)}, ${valueJs})`;
}

function escapeStringForBacktickJs(value: string): string {
	return escapeSourceMapMarkers(value
		.replaceAll('\\', '\\\\')
		.replaceAll('`', '\\`'));
}

function escapeStringForSingleQuoteJs(value: string): string {
	return escapeSourceMapMarkers(value
		.replaceAll('\\', '\\\\')
		.replaceAll('\'', '\\\''));
}

/**
 * Nach dem Escapen der Backslashes, sonst würde der Backslash der Escape-Sequenz verdoppelt.
 */
function escapeSourceMapMarkers(escapedValue: string): string {
	return escapedValue
		.replaceAll(markerStart, '\\u0001')
		.replaceAll(markerEnd, '\\u0002');
}

function stringToJs(value: string): string {
	return `'${escapeStringForSingleQuoteJs(value)}'`;
}

//#region assume

/**
 * assume ist die Identität. Unter jul test (checkAssertions) prüft es seine Behauptung, aber nur so weit,
 * wie der statische Typ des Werts sie offen lässt: Bei Or([] GameCard) und Ziel GameCard reicht
 * value !== undefined (getAssumeTest). Nur wenn der statische Typ nichts hergibt, prüft
 * _checkAssume den ganzen Typ. Ein Zieltyp, der von einem Parameter abhängt, wird nicht geprüft:
 * Sein emittierter Ausdruck ist zur Laufzeit kein verlässlicher Typwert.
 */
function assumeCallToJs(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	valueExpression: ParseValueExpression,
	valueJs: string,
	typeExpression: ParseListValue | undefined,
	indent: number,
): string {
	if (!checkAssertions
		|| !typeExpression
		|| typeExpression.type === 'spread') {
		return valueJs;
	}
	const valueType = getTypeInfo(checkResult, valueExpression)?.type;
	const rawTargetType = getTypeInfo(checkResult, typeExpression)?.type;
	if (!valueType
		|| !rawTargetType) {
		return valueJs;
	}
	const targetType = readValueAsType(rawTargetType);
	if (targetType.julType === 'any'
		|| hasArgumentSubstitution(targetType)) {
		return valueJs;
	}
	const test = getAssumeTest(valueType, targetType);
	if (test?.kind === 'always') {
		return valueJs;
	}
	const siteJs = [
		stringToJs(sourceFilePath),
		String(call.startRowIndex + 1),
		String(call.startColumnIndex + 1),
		// Einzeilig: Der Text steht in einem String-Literal ohne Zeilenumbruch.
		stringToJs(typeToString(targetType, 0, 1).replace(/\s*\n\s*/g, ' ')),
	];
	return test
		? `_checkAssumeTest(${listValuesToJs([valueJs, `(_v) => ${branchTestToJs(test, '_v')}`, ...siteJs], indent)})`
		: `_checkAssume(${listValuesToJs([valueJs, expressionToJs(checkResult, typeExpression, indent + 1), ...siteJs], indent)})`;
}

//#endregion assume

//#region assert

/**
 * Ohne checkAssertions fällt assert samt Argumenten weg: Als eigene Zeile emittiert der Rumpf es
 * gar nicht (isRemovedAssert), an jeder anderen Stelle steht undefined, sein Wert Empty. Mit
 * checkAssertions wird die Meldung nur im Fehlerzweig ausgewertet, und ein Aufruf als Bedingung
 * läuft über _assertCall, damit der Bruch seine ausgewerteten Argumente nennt.
 */
function assertCallToJs(checkResult: CheckResult, call: ParseFunctionCall, indent: number): string {
	if (!checkAssertions) {
		return 'undefined';
	}
	// Die Meldung wird nur im Fehlerfall ausgewertet, und die Instrumentierung erkennt den Aufruf der Bedingung an
	// ihrem JS: kein Sammelpunkt (siehe HoistContext). Asserts laufen nur unter jul test.
	return withHoistContext(undefined, () => assertCallWithoutHoistingToJs(checkResult, call, indent));
}

function assertCallWithoutHoistingToJs(checkResult: CheckResult, call: ParseFunctionCall, indent: number): string {
	const { message, condition } = getAssertCallArguments(call);
	if (!message || !condition) {
		return 'undefined';
	}
	const innerIndent = indent + 1;
	const previousInstrumentedCall = instrumentedAssertCall;
	instrumentedAssertCall = condition;
	let conditionJs: string;
	try {
		conditionJs = expressionToJs(checkResult, condition, indent);
	}
	finally {
		instrumentedAssertCall = previousInstrumentedCall;
	}
	// Nicht jeder Aufruf wird instrumentiert (etwa and, Arithmetik, ein Aufruf mit benannten
	// Argumenten). Wurde er es, beginnt das JS der Bedingung mit dem Helfer.
	const isInstrumented = conditionJs.startsWith('_assertCall(');
	const failedJs = `_assertFailed(${listValuesToJs([
		isInstrumented ? '_takeAssertCall()' : 'undefined',
		expressionToJs(checkResult, message, innerIndent),
		stringToJs(sourceFilePath),
		String(call.startRowIndex + 1),
		String(call.startColumnIndex + 1),
	], indent)})`;
	// Sonst geklammert: Das JS der Bedingung kann ?? oder ?: enthalten, die schwächer binden als ||
	// oder sich ohne Klammern nicht mit || mischen lassen.
	return isInstrumented
		? `void (${conditionJs} || ${failedJs})`
		: `void ((${conditionJs}) || ${failedJs})`;
}

/**
 * Ein assert, das ohne checkAssertions wegfällt. Als Zeile eines Rumpfs wird es dann gar nicht
 * emittiert.
 */
function isRemovedAssert(expression: ParseExpression): boolean {
	return !checkAssertions
		&& expression.type === 'functionCall'
		&& !!expression.functionExpression
		&& isNamedFunction(expression.functionExpression, 'assert');
}

//#endregion assert

//#region test

/**
 * Immer positionell und mit der Stelle des Aufrufs als drittem Argument, auch wenn die Argumente
 * benannt geschrieben sind.
 */
function testCallToJs(checkResult: CheckResult, call: ParseFunctionCall, functionExpression: SimpleExpression, indent: number): string {
	const { name, callback } = getTestCallArguments(call);
	if (!name || !callback) {
		return 'undefined';
	}
	const innerIndent = indent + 1;
	const locationJs = `{ file: ${stringToJs(sourceFilePath)}, row: ${call.startRowIndex + 1}, column: ${call.startColumnIndex + 1} }`;
	const valuesJs = listValuesToJs(
		[expressionToJs(checkResult, name, innerIndent), expressionToJs(checkResult, callback, innerIndent), locationJs],
		indent);
	return `${expressionToJs(checkResult, functionExpression, indent)}(${valuesJs})`;
}

//#endregion test

//#region assert

/**
 * Der äußerste Aufruf in der Bedingung eines assert, mit Listenargumenten. Die Argumente stehen als
 * Array eine Ebene tiefer als bei einem direkten Aufruf.
 */
function assertCallToInstrumentedJs(checkResult: CheckResult, name: string, functionJs: string, call: ParseFunctionCall, indent: number): string {
	const valuesIndent = indent + 1;
	const jsValues = call.arguments?.type === 'list'
		? parseListValuesToJs(checkResult, call.arguments.values, valuesIndent)
		: [];
	if (call.prefixArgument) {
		jsValues.unshift(expressionToJs(checkResult, call.prefixArgument, valuesIndent + 1));
	}
	const argsJs = `[${listValuesToJs(jsValues, valuesIndent)}]`;
	return `_assertCall(${listValuesToJs([stringToJs(name), functionJs, argsJs], indent)})`;
}

//#endregion assert

function callCreateFunctionJs(functionJs: string, paramsJs: string, indent: number): string {
	const argsJs = listValuesToJs([functionJs, paramsJs], indent);
	return `_createFunction(${argsJs})`;
}

/**
 * Schließt eine Anweisung mit `;` ab, auf die noch eine folgt. JS setzt das Semikolon nicht selbst,
 * wenn die nächste Zeile mit `(`, `[` oder `` ` `` beginnt (etwa die Schleife von `map` oder ein
 * Text), sonst würde das Ergebnis dieser Zeile aufgerufen, indiziert oder als Tag benutzt.
 * Nach `;` und nach einem Block (`}`) braucht es keins.
 */
function terminateStatementJs(statementJs: string): string {
	return statementJs.endsWith(';') || statementJs.endsWith('}')
		? statementJs
		: statementJs + ';';
}

function getRowDelimiterJs(indent: number): string {
	return '\n' + '\t'.repeat(indent);
}