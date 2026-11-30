// Übersetzung zwischen CompileTimeType und dem JS-Wert, mit dem constant folding rechnet, sowie
// der Auswerter, der Nutzerfunktionen tatsächlich ausführt: Literal + Umgebung zu JS emittieren
// (emitter.ts), mit new Function instanziieren, aufrufen. Der Auswerter liegt hier
// und nicht in einer eigenen Datei, weil typeToConstantValue im Fall 'function' den Auswerter
// braucht und der Auswerter umgekehrt typeToConstantValue/constantValueToType - eine Trennung
// erzeugte einen Zyklus. Bewusst ohne Abhängigkeit von checker.ts (siehe buildEnvironment): die
// Zusage "ohne laufenden Checker testbar" gilt weiter für die reine Typübersetzung, nicht mehr für
// die Ausführung - die braucht zwangsläufig einen bereits geprüften Baum.
import * as runtime from '../runtime/runtime.js';
import { resultContext } from './checker-stats.js';
import { CheckResult, getAliasSymbolType, getTypeInfo } from './check-result.js';
import { _julTypeSymbol } from '../runtime/runtime.js';
import { functionLiteralToEvaluableJs } from '../compiler/emitter.js';
import { escapeReservedJsVariableName } from '../util.js';
import { analyzeRegex } from './regex-analysis.js';
import {
	builtinEmpty,
	builtinError,
	createRegexType,
	CompileTimeDictionary,
	toRequiredFields,
	CompileTimeFunctionType,
	CompileTimeType,
	createBooleanLiteral,
	createCompileTimeDictionaryLiteralType,
	createCompileTimeTupleType,
	createFloatLiteral,
	createIntegerLiteral,
	createTextLiteral,
	forEachChild,
	ParseFunctionLiteral,
	ParseReference,
	PositionedExpression,
} from '../syntax-tree.js';

/** Alle Runtime-Exporte, namentlich gebunden. Der Modul-Import im Emitter bindet dagegen nur die benutzten. */
const runtimeKeys = Object.keys(runtime);

/**
 * Typ → JS-Wert, für die Argumente eines Aufrufs. `undefined` heißt "nicht faltbar" - deshalb
 * ist der Rückgabetyp `{ value }` und nicht `unknown`: `undefined` selbst ist ein gültiger Wert
 * (Empty) und darf damit nicht verwechselt werden. Rekursiv über Skalare und Kollektionen aus
 * Literaltypen; alles andere (Integer, Or, ...) ist nicht konstant.
 */
export function typeToConstantValue(type: CompileTimeType): { value: unknown; } | undefined {
	switch (type.julType) {
		case 'integerLiteral':
			// Wie zur Laufzeit kanonisch: number im sicheren Bereich (docs/integer-darstellung.md)
			return { value: runtime._toCanonicalInteger(type.value) };
		case 'floatLiteral':
		case 'textLiteral':
		case 'booleanLiteral':
			return { value: type.value };
		case 'empty':
			return { value: undefined };
		case 'tuple': {
			const values: unknown[] = [];
			for (const elementType of type.ElementTypes) {
				const elementValue = typeToConstantValue(elementType);
				if (!elementValue) {
					return undefined;
				}
				values.push(elementValue.value);
			}
			return { value: values };
		}
		case 'dictionaryLiteral': {
			const fields: { [key: string]: unknown; } = {};
			for (const [fieldName, fieldType] of Object.entries(type.FieldTypes)) {
				const fieldValue = typeToConstantValue(fieldType);
				if (!fieldValue) {
					return undefined;
				}
				fields[fieldName] = fieldValue.value;
			}
			return { value: fields };
		}
		case 'typeOf': {
			// Ein Typ als Argument (Integer in aggregate(values Integer ...)) hat den Typ
			// TypeOf(Integer), sein Wert ist das Laufzeitobjekt des Typs. Dasselbe gilt für
			// einen Typalias in der Parameterliste einer Funktion (GameBoard), den der
			// Emitter in den _createFunction-Aufruf schreibt.
			const runtimeType = typeToRuntimeType(type.value);
			return runtimeType === undefined
				? undefined
				: { value: runtimeType };
		}
		case 'function': {
			// Nutzerfunktion (trägt literal, siehe checker.ts case 'functionLiteral'): ein echtes
			// JS-Callable aus dem Auswerter, damit sie z.B. als Callback an eine HOF wie map
			// weitergereicht werden kann.
			// Ein Builtin (aus native, ohne literal) bleibt hier unfaltbar: sein Typ trägt
			// nirgends den Namen, unter dem der Runtime-Export zu finden wäre - der Name steht nur
			// an der jeweiligen Referenz-Schreibstelle (functionExpression.name.name), die diese
			// rein typbasierte Übersetzung nicht sieht. TODO: Auflösung nur erreichbar, wenn der
			// Name mit an den Typ wandert (z.B. wie aliasName, aber zuverlässig auch für Werte).
			if (!type.literal || !type.foldable) {
				return undefined;
			}
			const callable = tryBuildCallable(type);
			return callable && { value: callable };
		}
		default:
			return undefined;
	}
}

/**
 * Der Typ hinter einem Alias ohne Argumente (`GameBoard`), auch mehrfach geschachtelt. Kein
 * resolveAlias aus type-algebra.ts: das importiert diese Datei, ein Rückimport wäre ein Zyklus.
 * Deshalb bleibt ein Alias mit Argumenten und einer, dessen Definition noch geprüft wird,
 * `undefined` und damit ungefaltet. Eine Typfunktion wie `Pair(Integer)` braucht das nicht: sie
 * wird selbst gefaltet und ergibt direkt den Typ.
 */
function dereferencePlainAlias(type: CompileTimeType): CompileTimeType | undefined {
	let current = type;
	for (let depth = 0; current.julType === 'alias'; depth++) {
		if (depth >= maxAliasDepth || current.args) {
			return undefined;
		}
		const symbolType = getAliasSymbolType(current);
		if (!symbolType) {
			return undefined;
		}
		current = symbolType.julType === 'typeOf'
			? symbolType.value
			: symbolType;
	}
	return current;
}

/** Notbremse gegen zyklische Aliase, wie maxAliasDepth in type-algebra.ts. */
const maxAliasDepth = 100;

/**
 * Das Laufzeitobjekt eines Typs, das der emittierte Code für ihn verwenden würde. `undefined`
 * heißt "nicht übersetzbar" (offener Platzhalter, Prädikat, Funktionstyp, ...). Zusammengesetzte
 * Typen entstehen über dieselben Runtime-Exporte wie im emittierten Code (Or, List, ...), damit
 * die Darstellung nicht von der Runtime abweichen kann.
 */
function typeToRuntimeType(rawType: CompileTimeType): unknown | undefined {
	const type = dereferencePlainAlias(rawType);
	if (!type || type.isDeferred) {
		return undefined;
	}
	const builtin = getBuiltinRuntimeType(type);
	if (builtin !== undefined) {
		return builtin;
	}
	const translateAll = (types: CompileTimeType[]): unknown[] | undefined => {
		const translated: unknown[] = [];
		for (const element of types) {
			const runtimeType = typeToRuntimeType(element);
			if (runtimeType === undefined) {
				return undefined;
			}
			translated.push(runtimeType);
		}
		return translated;
	};
	switch (type.julType) {
		case 'integerLiteral':
		case 'floatLiteral':
		case 'textLiteral':
		case 'booleanLiteral':
			return type.value;
		case 'tuple':
			return translateAll(type.ElementTypes);
		case 'or': {
			const choices = translateAll(type.ChoiceTypes);
			return choices && (runtime.Or as (...types: unknown[]) => unknown)(...choices);
		}
		case 'and': {
			const choices = translateAll(type.ChoiceTypes);
			return choices && (runtime.And as (...types: unknown[]) => unknown)(...choices);
		}
		case 'not': {
			const sourceType = typeToRuntimeType(type.SourceType);
			return sourceType === undefined
				? undefined
				: (runtime.Not as (type: unknown) => unknown)(sourceType);
		}
		case 'list': {
			const elementType = typeToRuntimeType(type.ElementType);
			return elementType === undefined
				? undefined
				: (runtime.List as (type: unknown) => unknown)(elementType);
		}
		case 'dictionary': {
			const elementType = typeToRuntimeType(type.ElementType);
			return elementType === undefined
				? undefined
				: (runtime.Dictionary as (type: unknown) => unknown)(elementType);
		}
		default:
			return undefined;
	}
}

/**
 * Das Laufzeitobjekt der einfachen eingebauten Typen. Es sind dieselben Singletons, die auch
 * der emittierte Code verwendet, nicht gleich aussehende neue Objekte.
 */
function getBuiltinRuntimeType(type: CompileTimeType): unknown | undefined {
	switch (type.julType) {
		case 'any':
			return runtime.Any;
		case 'empty':
			return runtime.Empty;
		case 'boolean':
			return runtime._Boolean;
		case 'integer':
			return runtime.Integer;
		case 'float':
			return runtime.Float;
		case 'text':
			return runtime._Text;
		default:
			return undefined;
	}
}

/**
 * Ein längeres Array bleibt ungefaltet, es gilt der deklarierte Rückgabetyp. Anders als ein
 * Literal im Quelltext ist ein gefaltetes Ergebnis nicht durch die Länge des Codes begrenzt
 * (range(1 1000000)), und jeder weitere Vergleich liefe über alle Positionen des Tuples.
 */
export const maxFoldedTupleLength = 1_000;

/**
 * JS-Wert → Typ, für das Ergebnis eines gefalteten Aufrufs. Umgekehrt zu typeToConstantValue,
 * plus zwei Fälle, die dort nicht vorkommen: ein zurückgegebener (nicht geworfener) Error ist
 * ein normaler JUL-Wert, und `undefined` wird zu Empty - beides liefert die Runtime bereits
 * heute für ungefaltete Aufrufe. NaN/Infinity/-Infinity bleiben ungefaltet: ein Literaltyp dafür
 * wäre darstellbar, aber bedeutungslos.
 *
 * Integer sind zur Laufzeit kanonisch number im sicheren Bereich (docs/integer-darstellung.md), eine
 * ganzzahlige number kann also Integer oder Float sein. mayContainFloat (aus dem Rückgabetyp, typeMayContainFloat):
 * Kann das Ergebnis Floats enthalten, bleibt eine ganzzahlige number ungefaltet, sonst wird sie zum Integer-Literal.
 *
 * maxTupleLength: Ein längeres Array liefert undefined. Ein importierter JSON-Wert hebt die Grenze
 * auf: Wie ein Literal im Quelltext ist er durch die Dateigröße begrenzt.
 */
export function constantValueToType(
	value: unknown,
	mayContainFloat: boolean = false,
	maxTupleLength: number = maxFoldedTupleLength,
): CompileTimeType | undefined {
	if (value === undefined) {
		return builtinEmpty;
	}
	if (value instanceof Error) {
		return builtinError;
	}
	if (value instanceof RegExp) {
		return createRegexType(analyzeRegex([value.source]).groups);
	}
	switch (typeof value) {
		case 'bigint':
			return createIntegerLiteral(value);
		case 'number':
			if (!Number.isFinite(value)) {
				return undefined;
			}
			if (Number.isInteger(value)) {
				return mayContainFloat
					? undefined
					: createIntegerLiteral(BigInt(value));
			}
			return createFloatLiteral(value);
		case 'string':
			return createTextLiteral(value);
		case 'boolean':
			return createBooleanLiteral(value);
	}
	if (Array.isArray(value)) {
		if (value.length > maxTupleLength) {
			return undefined;
		}
		const elementTypes: CompileTimeType[] = [];
		for (const element of value) {
			const elementType = constantValueToType(element, mayContainFloat, maxTupleLength);
			if (!elementType) {
				return undefined;
			}
			elementTypes.push(elementType);
		}
		return createCompileTimeTupleType(elementTypes);
	}
	if (typeof value === 'object' && value !== null) {
		if (_julTypeSymbol in value) {
			// RuntimeType-Objekt (Ergebnis eines Typkonstruktors wie Greater/Not/Or/And/TypeOf),
			// kein JUL-Datenwert - dafür hat diese Übersetzung keine Entsprechung. Die Type
			// constructor Sonderbehandlung in getReturnTypeFromFunctionCall bleibt zuständig.
			return undefined;
		}
		const fields: CompileTimeDictionary = {};
		for (const [fieldName, fieldValue] of Object.entries(value)) {
			const fieldType = constantValueToType(fieldValue, mayContainFloat, maxTupleLength);
			if (!fieldType) {
				return undefined;
			}
			fields[fieldName] = fieldType;
		}
		return createCompileTimeDictionaryLiteralType(toRequiredFields(fields), true);
	}
	return undefined;
}

//#region Auswerter

/**
 * Notbremse gegen nicht terminierende Rekursion: Purity sagt "rein", nicht "terminiert". Ein
 * erschöpftes Budget erzeugt keine Diagnose, nur "nicht gefaltet" (siehe tryBuildCallable/catch).
 * Global pro Check-Lauf (resetFoldBudget), nicht pro Aufrufstelle - sonst bleiben viele kleine
 * faltbare Aufrufe einzeln unauffällig und summieren sich trotzdem.
 * War ursprünglich 10x so groß, das maß sich als zu teuer: ein genuin nicht terminierender Aufruf
 * (siehe Test 'recursive-function-return-type-is-not-checked') brauchte damit über 600ms statt
 * der angepeilten ~1ms - new Function/JSON.stringify pro Schritt sind teurer als reiner JS-Aufruf.
 * Solange der Auswerter selbst nicht schneller ist, bleibt das Budget klein genug, um den Language
 * Server nicht spürbar zu blockieren.
 */
export const initialFoldBudget = 1_000;
let foldBudgetRemaining = initialFoldBudget;

export function resetFoldBudget(): void {
	foldBudgetRemaining = initialFoldBudget;
}

class FoldBudgetExhaustedError extends Error { }

/**
 * Wie runtime._createFunction, aber statt in-place zu mutieren gibt sie eine neue Closure zurück,
 * die pro Aufruf das Budget dekrementiert und bei Erschöpfung wirft. Eine Selbstreferenz im Rumpf
 * läuft über dieselbe `let`-Bindung (siehe emitter.ts functionLiteralToEvaluableJs) durch genau
 * diesen Wrapper, ein direkter Aufruf ebenso wie einer über runtime._callFunction - **beide
 * Aufrufwege laufen über denselben Wrapper**, ein Zähler in _callFunction allein bliebe bei einem
 * direkt aufgerufenen `f(n) => f(n.subtract(1))` stumm.
 * Zusätzlich pro Closure memoisiert (Schlüssel: kanonisch serialisierte Argumente) - ohne das wäre
 * schon eine naive, nicht endrekursive Fibonacci-Funktion exponentiell und verbrennte das Budget an
 * einem einzigen äußeren Aufruf. Der Cache lebt nur innerhalb dieser einen Closure (frisch pro
 * tryBuildCallable-Aufruf) und hilft deshalb nur gegen Rekursion innerhalb eines Aufrufs, nicht
 * gegen denselben (Funktion, Argumente) an mehreren Aufrufstellen im selben Check-Lauf - dafür
 * bräuchte es zusätzlich einen Cache auf CompileTimeFunctionType-Ebene, der über tryBuildCallable
 * hinweg lebt (TODO, noch nicht gebaut).
 */
function createBudgetedCreateFunction(): (fn: Function, params: unknown) => Function {
	return (fn: Function, params: unknown) => {
		const cache = new Map<string, unknown>();
		const wrapped = (...args: unknown[]): unknown => {
			const key = canonicalArgsKey(args);
			if (cache.has(key)) {
				return cache.get(key);
			}
			if (foldBudgetRemaining <= 0) {
				resultContext.dependence++;
				throw new FoldBudgetExhaustedError();
			}
			foldBudgetRemaining--;
			const result = fn(...args);
			cache.set(key, result);
			return result;
		};
		return runtime._createFunction(wrapped, params as Parameters<typeof runtime._createFunction>[1]);
	};
}

function canonicalArgsKey(args: unknown[]): string {
	return JSON.stringify(args, (_key, value) => typeof value === 'bigint' ? `${value}n` : value);
}

/**
 * Freie Referenzen von Rumpf und Parameterliste - ohne Parameter, ohne lokale Definitionen.
 * Derselbe Bautyp wie inferBodyPurity in checker.ts, aber anders als dort steigt der Walker in
 * verschachtelte Funktionsliterale ab (mit deren eigenen symbols auf dem Stack): sie werden beim
 * Emittieren des äußeren Literals als Teil desselben Slice mit ausgeführt, nicht separat aufgelöst.
 */
function collectFreeReferences(literal: ParseFunctionLiteral): ParseReference[] {
	const freeReferences: ParseReference[] = [];
	const scopeStack = [literal.symbols];

	function walk(expression: PositionedExpression): undefined {
		switch (expression.type) {
			case 'reference':
				if (!scopeStack.some(symbols => expression.name.name in symbols)) {
					freeReferences.push(expression);
				}
				return undefined;
			case 'functionLiteral':
				scopeStack.push(expression.symbols);
				walk(expression.params);
				expression.body.forEach(walk);
				scopeStack.pop();
				return undefined;
			default:
				forEachChild(expression, walk);
				return undefined;
		}
	}

	// Die Parameterliste gehört dazu: Ihre Typangaben emittiert der Emitter in den
	// _createFunction-Aufruf, sie werden beim Erzeugen der Funktion ausgewertet. Bei einem Branch
	// steht dort das Prädikat, z.B. [divisibleBy(3)]. Der Rückgabetyp wird nicht emittiert.
	walk(literal.params);
	literal.body.forEach(walk);
	return freeReferences;
}

/**
 * Löst jede freie Referenz des Rumpfs auf, in dieser Reihenfolge: zuerst ein konstanter Wert
 * (typeToConstantValue), dann eine wiederum faltbare Nutzerfunktion (rekursiv über
 * tryBuildCallable), zuletzt ein Runtime-Export unter diesem Namen. Scheitert eine, ist das
 * Ergebnis undefined ("keine Umgebung", also nicht gefaltet). Die Selbstreferenz der gerade
 * gefalteten Funktion ist ausgenommen - sie wird beim Emit an die gerade gebaute Closure gebunden
 * (siehe functionLiteralToEvaluableJs), nicht hier aufgelöst.
 */
function buildEnvironment(
	/** Das Prüfergebnis der Datei von literal, siehe CompileTimeFunctionType.literalResult. */
	checkResult: CheckResult,
	literal: ParseFunctionLiteral,
	boundValues: { [name: string]: unknown; } | undefined,
): { name: string; value: unknown; }[] | undefined {
	const ownName = literal.parent?.type === 'definition' && literal.parent.value === literal
		? literal.parent.name.name
		: undefined;
	const byName = new Map<string, ParseReference>();
	collectFreeReferences(literal).forEach(reference => {
		const name = reference.name.name;
		if (name !== ownName && !byName.has(name)) {
			byName.set(name, reference);
		}
	});
	const environment: { name: string; value: unknown; }[] = [];
	for (const [name, reference] of byName) {
		// true/false sind gewöhnliche core-lib-Referenzen (kein eigener Literal-Knoten im AST),
		// aber referenceToJs emittiert sie als bloßen Bezeichner - der zufällig mit dem gültigen
		// JS-Boolean-Literal übereinstimmt und deshalb ohne jede Bindung auskommt. Anders als
		// Integer/List/etc. sind sie kein runtime.ts-Export (native liefert den JS-Text
		// direkt) und würden hier sonst als Bindungsname landen - ein reserviertes Wort, das
		// new Function nicht als Parameter akzeptiert.
		if (name === 'true' || name === 'false') {
			continue;
		}
		// Ein Runtime-Export unter diesem Namen wird ohnehin über die volle Runtime-Bindung in
		// tryBuildCallable erreichbar sein (wie der normale Modul-Import) - hier reicht die
		// Auskunft, dass er existiert, eine eigene Bindung braucht es nicht. Der Namensgriff ist
		// eindeutig, weil Überdeckung (JUL3203) gegen alle oberen Scopes ist, Builtins
		// eingeschlossen.
		if (runtimeKeys.includes(escapeReservedJsVariableName(name))) {
			continue;
		}
		// Emittierte Referenzen im Rumpf heißen escaped (referenceToJs), die Bindung muss also
		// genauso heißen - sonst bricht schon eine reservierte Wortreferenz wie `true`/`false`
		// (in JUL gewöhnliche core-lib-Referenzen, keine Literalsyntax) new Function mit einem
		// SyntaxError.
		const escapedName = escapeReservedJsVariableName(name);
		// Ein Parameter der umgebenden Funktion, an den der Aufruf, der diesen Funktionstyp
		// geliefert hat, einen konstanten Wert gebunden hat.
		if (boundValues && Object.hasOwn(boundValues, name)) {
			environment.push({ name: escapedName, value: boundValues[name] });
			continue;
		}
		const type = getTypeInfo(checkResult, reference)?.type;
		if (!type) {
			return undefined;
		}
		const constantValue = typeToConstantValue(type);
		if (constantValue) {
			environment.push({ name: escapedName, value: constantValue.value });
			continue;
		}
		if (type.julType === 'function' && type.literal) {
			if (!type.foldable) {
				return undefined;
			}
			const callable = tryBuildCallable(type);
			if (!callable) {
				return undefined;
			}
			environment.push({ name: escapedName, value: callable });
			continue;
		}
		return undefined;
	}
	return environment;
}

/**
 * Instanziiert ein faltbares Funktionsliteral zu einem echten JS-Callable, über new Function -
 * ohne Modul-Header, mit der Runtime als hereingereichten Parametern statt Import (siehe
 * emitter.ts functionLiteralToEvaluableJs). undefined heißt "nicht gefaltet": entweder scheitert
 * die Umgebung (buildEnvironment, eine freie Referenz löst sich nicht auf), oder new Function
 * wirft (z.B. FoldBudgetExhaustedError).
 */
export function tryBuildCallable(functionType: CompileTimeFunctionType): Function | undefined {
	const { literal, literalResult } = functionType;
	// Bei leerem Budget wirft jeder Aufruf des Callables. Es gar nicht erst zu bauen spart new Function
	// und den Fehler samt Stacktrace, die sonst bei jeder weiteren Prüfung erneut anfallen.
	if (!literal || !literalResult || !functionType.foldable || foldBudgetRemaining <= 0) {
		if (foldBudgetRemaining <= 0) {
			resultContext.dependence++;
		}
		return undefined;
	}
	const environment = buildEnvironment(literalResult, literal, functionType.boundArguments?.values);
	if (!environment) {
		return undefined;
	}
	// Volle Runtime immer binden, das Falten liefert keinen Code aus, der klein bleiben müsste.
	// Emittierte Parameter-Typangaben (z.B. `a: Integer`) referenzieren Runtime-Exporte, die selbst keine
	// aufrufbaren Funktionen sind (kein `params`) und deshalb im Sammler oben nicht gebunden werden.
	const bindingNames = [...runtimeKeys, ...environment.map(entry => entry.name)];
	const bindingValues: unknown[] = [...runtimeKeys.map(key => key === '_createFunction' ? createBudgetedCreateFunction() : (runtime as { [key: string]: unknown; })[key]), ...environment.map(entry => entry.value)];
	try {
		const factory = new Function(...bindingNames, functionLiteralToEvaluableJs(literalResult, literal));
		return factory(...bindingValues) as Function;
	}
	catch {
		return undefined;
	}
}

//#endregion Auswerter
