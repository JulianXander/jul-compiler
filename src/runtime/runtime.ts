// Enthält Laufzeit helper sowie core-lib builtins

//#region helper
let processId = 1;

export interface Params {
	/**
	 * Ein Typ-Kopf (`Any => …`, `Pair => …`): beschreibt die ganze Argumentkollektion.
	 */
	type?: RuntimeType;
	/**
	 * Ein Kopf aus Positionen (`[Integer] => …`): eine Parameterliste ohne Namen. Prüft die
	 * Argumente der Reihe nach, lässt weitere zu und bindet nichts.
	 */
	head?: RuntimeType[];
	singleNames?: {
		name: string;
		type?: RuntimeType;
		source?: string;
	}[];
	rest?: {
		type?: RuntimeType;
	};
}

type JulFunction = Function & { params: Params; };

//#region internals

export function _branch(args: Collection | undefined, ...branches: JulFunction[]) {
	for (const branch of branches) {
		const assignedParams = tryAssignArgs(branch.params, undefined, args);
		if (assignedParams) {
			return branch(...assignedParams);
		}
	}
	return _noBranchMatched(args);
}

/**
 * Ergebnis eines branchings, das keinen branch trifft. Eigener Helper, weil der Emitter bei
 * statisch unterscheidbaren branches ohne _branch auskommt und den Fall selbst emittiert.
 */
export function _noBranchMatched(args: unknown) {
	return new Error(`${args} did not match any branch`);
}

/**
 * Schleifen statt filter, concat und Object.assign mit Spread: Die beiden Spreads laufen in V8 über
 * einen langsamen generischen Pfad (bench-runtime list-concat).
 */
export function _combineObject(...parts: (Collection | undefined)[]): Collection | undefined {
	let firstIndex = 0;
	while (firstIndex < parts.length && parts[firstIndex] === undefined) {
		firstIndex++;
	}
	const firstPart = parts[firstIndex];
	if (firstPart === undefined) {
		return;
	}
	if (Array.isArray(firstPart)) {
		const combined: RuntimeType[] = [];
		for (let partIndex = firstIndex; partIndex < parts.length; partIndex++) {
			const part = parts[partIndex] as RuntimeType[] | undefined;
			if (part !== undefined) {
				for (let index = 0; index < part.length; index++) {
					combined.push(part[index]);
				}
			}
		}
		return combined;
	}
	// Der Spread des ersten Teils übernimmt dessen Form und ist schneller als Object.assign in ein leeres Objekt
	const combined = { ...firstPart };
	for (let partIndex = firstIndex + 1; partIndex < parts.length; partIndex++) {
		const part = parts[partIndex];
		if (part !== undefined) {
			Object.assign(combined, part);
		}
	}
	return combined;
}

/**
 * Behält den Typ von fn: Builtins sind als `export const x = _createFunction(...)` definiert und
 * werden in der Runtime selbst mit ihrer eigentlichen Signatur aufgerufen.
 */
export function _createFunction<F extends Function>(fn: F, params: Params): F & JulFunction {
	const julFn = fn as F & JulFunction;
	julFn.params = params;
	return julFn;
}

//#endregion internals

//#region check type

/**
 * Erfüllt value den Typ? Für den Checker, der ein Prädikat für einen konstanten Wert faltet und
 * dabei dieselbe Regel braucht wie die Laufzeit.
 */
export function _isOfType(value: any, type: RuntimeType): boolean {
	switch (typeof type) {
		case 'bigint':
		case 'boolean':
		case 'number':
		case 'string':
		case 'undefined':
			if (value === type) {
				return true;
			}
			break;
		case 'object': {
			if (type === null) {
				if (value === null) {
					return true;
				}
				break;
			}
			if (Array.isArray(type)) {
				return isTupleOfType(value, type);
			}
			if (_julTypeSymbol in type) {
				switch (type[_julTypeSymbol]) {
					case 'any':
						return true;
					case 'empty':
						if (value === undefined) {
							return true;
						}
						break;
					case 'boolean':
						if (typeof value === 'boolean') {
							return true;
						}
						break;
					case 'integer':
						// Kanonisch: number im sicheren Bereich, sonst bigint (docs/integer-darstellung.md)
						if (_isInteger(value)) {
							return true;
						}
						break;
					case 'float':
						// Eine ganzzahlige number erfüllt auch Float: Zur Laufzeit sind 2 und 2.0 nicht zu unterscheiden.
						if (typeof value === 'number') {
							return true;
						}
						break;
					case 'bound':
						if ((type.Family === 'integer' ? _isInteger(value) : typeof value === 'number')
							&& (type.Relation === 'greater' ? value > type.Value : value < type.Value)) {
							return true;
						}
						break;
					case 'text':
						if (typeof value === 'string') {
							return true;
						}
						break;
					case 'date':
						if (value instanceof Date) {
							return true;
						}
						break;
					case 'blob':
						if (value instanceof Blob) {
							return true;
						}
						break;
					case 'error':
						if (value instanceof Error) {
							return true;
						}
						break;
					case 'regex':
						if (value instanceof RegExp) {
							return true;
						}
						break;
					case 'dictionary': {
						if (!isDictionary(value)) {
							return false;
						}
						const elementType = type.ElementType;
						if (elementType === Any) {
							return true;
						}
						for (const key in value) {
							const elementValue = value[key];
							if (!_isOfType(elementValue, elementType)) {
								return false;
							}
						}
						return true;
					}
					case 'dictionaryLiteral':
						return isDictionaryLiteralOfType(value, type.Fields);
					case 'optionalField':
						return _isOfType(value, type.Type);
					case 'list': {
						if (!Array.isArray(value)) {
							return false;
						}
						if (!value.length) {
							return false;
						}
						const elementType = type.ElementType;
						if (elementType === Any) {
							return true;
						}
						for (let index = 0; index < value.length; index++) {
							const elementValue = value[index];
							if (!_isOfType(elementValue, elementType)) {
								return false;
							}
						}
						return true;
					}
					case 'tuple':
						return isTupleOfType(value, type.ElementTypes);
					case 'stream':
						if (value instanceof StreamClass) {
							return true;
						}
						break;
					case 'function':
						if (typeof value === 'function') {
							return true;
						}
						break;
					case 'type': {
						const valueType = typeof value;
						switch (valueType) {
							case 'bigint':
							case 'boolean':
							case 'function':
							case 'number':
							case 'string':
							case 'undefined':
								return true;
							case 'object':
								if (_julTypeSymbol in value) {
									return true;
								}
								break;
							case 'symbol':
								break;
							default: {
								const assertNever: never = valueType;
								throw new Error(`Unexpected type ${assertNever}`);
							}
						}
						break;
					}
					case 'and':
						for (const coiceType of type.ChoiceTypes) {
							if (!_isOfType(value, coiceType)) {
								return false;
							}
						}
						return true;
					case 'or':
						for (const coiceType of type.ChoiceTypes) {
							if (_isOfType(value, coiceType)) {
								return true;
							}
						}
						return false;
					case 'not':
						if (!_isOfType(value, type.SourceType)) {
							return true;
						}
						break;
					case 'typeOf':
						if (isDeepEqual(value, type.value)) {
							return true;
						}
						break;
					case 'keyOf': {
						// Wie bei einem Pflichtfeld zählt der Schlüssel, nicht der Wert darunter.
						const dictionary = type.dictionary;
						if (typeof value === 'string'
							&& isDictionary(dictionary)
							&& Object.hasOwn(dictionary, value)) {
							return true;
						}
						break;
					}
					// Selten, deshalb zuletzt: die Prüfung ist der heißeste Pfad der Runtime.
					case 'lazy':
						return _isOfType(value, type.getType());
					default: {
						const assertNever: never = type;
						throw new Error(`Unexpected BuiltInType ${(assertNever as BuiltInType)[_julTypeSymbol]}`);
					}
				}
				break;
			}
			// Dictionary
			return isDictionaryLiteralOfType(value, type);
		}
		case 'function':
			// Ein Prädikat: erfüllt ist es nur bei genau true, nicht bei jedem truthy Ergebnis wie
			// dem Error eines nicht erschöpfenden branchings. Eine JUL-Funktion bekommt den Wert über
			// ihre Parameterbindung wie in _branch, damit ihre Parametertypen mitzählen und ein
			// Typ-Kopf wie [Integer] => true das Argument überhaupt bekommt. Passt der Wert nicht auf
			// die Parameter, ist das Prädikat nicht erfüllt.
			if ('params' in type) {
				const predicate = type as JulFunction;
				const assignedParams = tryAssignArgs(predicate.params, undefined, [value]);
				if (assignedParams
					&& predicate(...assignedParams) === true) {
					return true;
				}
				break;
			}
			if (type(value) === true) {
				return true;
			}
			break;
		default: {
			const assertNever: never = type;
			throw new Error(`Unexpected type ${typeof assertNever}`);
		}
	}
	return false;
}

/**
 * Ein Tupeltyp ist geschlossen: Passt nur ein Array mit genau so vielen Elementen. Ein Kopf aus
 * Positionen (isHeadOfTypes) lässt dagegen weitere Elemente zu.
 */
function isTupleOfType(value: any, elementTypes: RuntimeType[]): boolean {
	return Array.isArray(value)
		&& value.length === elementTypes.length
		&& isHeadOfTypes(value, elementTypes);
}

/**
 * Passt value auf die Positionen eines Kopfs? Ein Array mit mindestens so vielen Elementen, von
 * denen die ersten den Typen entsprechen. Weitere Elemente bleiben ungeprüft.
 */
function isHeadOfTypes(value: any, elementTypes: RuntimeType[]): boolean {
	if (!Array.isArray(value)) {
		return false;
	}
	if (value.length < elementTypes.length) {
		return false;
	}
	for (let index = 0; index < elementTypes.length; index++) {
		const elementType = elementTypes[index];
		const elementValue = value[index];
		if (!_isOfType(elementValue, elementType)) {
			return false;
		}
	}
	return true;
}

function isDictionaryLiteralOfType(value: any, fieldTypes: RuntimeDictionary): boolean {
	if (!isDictionary(value)) {
		return false;
	}
	for (const key in fieldTypes) {
		let elementType = fieldTypes[key];
		if (isOptionalFieldType(elementType)) {
			// Ein fehlender Schlüssel passt, ein vorhandener muss zum Typ passen (auch mit Empty).
			if (!(key in value)) {
				continue;
			}
			elementType = elementType.Type;
		}
		else if (!(key in value)) {
			// Ein Pflichtfeld steht als Schlüssel da, auch wenn sein Typ Empty zulässt.
			return false;
		}
		const elementValue = value[key];
		if (!_isOfType(elementValue, elementType)) {
			return false;
		}
	}
	// Ein Record-Typ ist geschlossen: ein weiterer Schlüssel passt nicht, auch nicht mit Empty
	// (wie im Checker, `Unexpected field`; deepEqual unterscheidet ihn von einem fehlenden).
	for (const key in value) {
		if (!(key in fieldTypes)) {
			return false;
		}
	}
	return true;
}

function isOptionalFieldType(type: unknown): type is OptionalFieldType {
	return typeof type === 'object'
		&& type !== null
		&& (type as { [_julTypeSymbol]?: string; })[_julTypeSymbol] === 'optionalField';
}

function isRealObject(value: any): value is Collection {
	return typeof value === 'object'
		&& value !== null;
}

// TODO check empty prototype?
function isDictionary(value: any): value is RuntimeDictionary {
	return isRealObject(value)
		&& !(_julTypeSymbol in value)
		&& !(value instanceof Error)
		&& !Array.isArray(value);
}

//#endregion check type

//#region assume und assert

/**
 * Ein verletztes assume oder assert mit der Stelle des Aufrufs (1-basiert). Bei assume der Wert und
 * der behauptete Typ als Text, bei assert die Meldung und, wenn die Bedingung ein Aufruf war, dieser
 * mit seinen ausgewerteten Argumenten.
 */
export type AssertionViolation =
	| {
		kind: 'assume';
		value: unknown;
		file: string;
		row: number;
		column: number;
		typeText: string;
	}
	| {
		kind: 'assert';
		message: string;
		call: AssertCall | undefined;
		file: string;
		row: number;
		column: number;
	};

/**
 * Der Aufruf, der die Bedingung eines assert berechnet hat, samt ausgewerteten Argumenten.
 */
export interface AssertCall {
	name: string;
	args: unknown[];
}

/**
 * Der erste Bruch seit dem letzten _takeAssertionViolation. Fängt JS-Code die Exception ab, geht er
 * so nicht verloren.
 */
let pendingAssertionViolation: AssertionViolation | undefined;
/**
 * Der zuletzt beendete Aufruf aus _assertCall. Erst nach dem Aufruf gesetzt, damit ein assert im
 * Aufgerufenen ihn nicht überschreibt.
 */
let lastAssertCall: AssertCall | undefined;

/**
 * assume unter checkAssertions, wenn die Typen keinen billigeren Test hergeben. Die Stelle geht als
 * einzelne Literale mit, ein Objekt würde bei jedem Aufruf neu angelegt.
 */
export function _checkAssume(value: unknown, type: RuntimeType, file: string, row: number, column: number, typeText: string): unknown {
	if (_isOfType(value, type)) {
		return value;
	}
	return assumeViolated(value, file, row, column, typeText);
}

/**
 * assume unter checkAssertions mit dem Test, den der Emitter aus dem statischen Typ ableitet (etwa
 * value !== undefined statt der vollen Prüfung des behaupteten Typs).
 */
export function _checkAssumeTest(value: unknown, test: (value: unknown) => boolean, file: string, row: number, column: number, typeText: string): unknown {
	if (test(value)) {
		return value;
	}
	return assumeViolated(value, file, row, column, typeText);
}

/**
 * Um den Aufruf gelegt, der die Bedingung eines assert berechnet (siehe Emitter), damit die
 * Meldung eines Bruchs seine ausgewerteten Argumente nennen kann.
 */
export function _assertCall(name: string, fn: Function, args: unknown[]): unknown {
	const result = fn(...args);
	lastAssertCall = { name: name, args: args };
	return result;
}

/**
 * Der Aufruf aus dem letzten _assertCall. Der Emitter übergibt ihn als erstes Argument an
 * _assertFailed, also vor der Meldung, deren Auswertung ihn sonst überschreiben könnte.
 */
export function _takeAssertCall(): AssertCall | undefined {
	const call = lastAssertCall;
	lastAssertCall = undefined;
	return call;
}

/**
 * Ein assert, dessen Bedingung false war. Der Emitter ruft es nur im Fehlerzweig auf, die Meldung
 * wird also nur dann ausgewertet.
 */
export function _assertFailed(call: AssertCall | undefined, message: string, file: string, row: number, column: number): never {
	pendingAssertionViolation ??= { kind: 'assert', message: message, call: call, file: file, row: row, column: column };
	throw new Error(`assert failed: ${message} (${file}:${row}:${column})`);
}

/**
 * Liefert den Bruch seit dem letzten Aufruf und setzt ihn zurück. Für die Test-Runtime.
 */
export function _takeAssertionViolation(): AssertionViolation | undefined {
	const violation = pendingAssertionViolation;
	pendingAssertionViolation = undefined;
	return violation;
}

function assumeViolated(value: unknown, file: string, row: number, column: number, typeText: string): never {
	pendingAssertionViolation ??= { kind: 'assume', value: value, file: file, row: row, column: column, typeText: typeText };
	throw new Error(`assume violated: value is not ${typeText} (${file}:${row}:${column})`);
}

//#endregion assume und assert

/**
 * Mit type check. Liefert die zugewiesenen Werte, oder undefined, wenn die Argumente nicht passen.
 */
function tryAssignArgs(
	params: Params,
	prefixArg: any,
	args: Collection | undefined,
): any[] | undefined {
	const assignedValues: any[] = [];
	const { type: paramsType, head, singleNames, rest } = params;
	const hasPrefixArg = prefixArg !== undefined;
	if (head !== undefined) {
		return isHeadOfTypes(args, head)
			? assignedValues
			: undefined;
	}
	if (paramsType !== undefined) {
		// TODO typecheck prefixArg with paramsType?
		return _isOfType(args, paramsType)
			? assignedValues
			: undefined;
	}
	const isArray = Array.isArray(args);
	let paramIndex = 0;
	let argIndex = 0;
	if (singleNames) {
		for (; paramIndex < singleNames.length; paramIndex++) {
			const param = singleNames[paramIndex]!;
			const { name, type, source } = param;
			const sourceWithFallback = source ?? name;
			let arg;
			if (hasPrefixArg && !paramIndex) {
				arg = prefixArg;
			}
			else {
				arg = isArray
					? args[argIndex]
					: args?.[sourceWithFallback];
				argIndex++;
			}
			if (type && !_isOfType(arg, type)) {
				return undefined;
			}
			assignedValues.push(arg);
		}
	}
	if (rest) {
		const restType = rest.type;
		if (args === undefined) {
			const remainingArgs = hasPrefixArg && !paramIndex
				? [prefixArg]
				: undefined;
			if (restType && !_isOfType(remainingArgs, restType)) {
				return undefined;
			}
			assignedValues.push(...remainingArgs ?? []);
		}
		else if (isArray) {
			const remainingArgs = args.slice(argIndex);
			if (hasPrefixArg && !paramIndex) {
				remainingArgs.unshift(prefixArg);
			}
			if (restType && !_isOfType(remainingArgs, restType)) {
				return undefined;
			}
			assignedValues.push(...remainingArgs);
		}
		else {
			// TODO rest dictionary??
			throw new Error('tryAssignArgs not implemented yet for rest dictionary');
		}
	}
	return assignedValues;
}

// TODO toString

function isDeepEqual(value1: any, value2: any): boolean {
	if (value1 === value2) {
		return true;
	}
	const type1 = typeof value1;
	switch (type1) {
		case 'bigint':
		case 'boolean':
		case 'function':
		case 'number':
		case 'string':
		case 'symbol':
		case 'undefined':
			return false;
		case 'object':
			if (typeof value2 !== 'object') {
				return false;
			}
			if (value1 === null || value2 === null) {
				return false;
			}
			else if (value1 instanceof StreamClass || value2 instanceof StreamClass) {
				return false;
			}
			else if (value1 instanceof RegExp || value2 instanceof RegExp) {
				return value1 instanceof RegExp
					&& value2 instanceof RegExp
					&& value1.source === value2.source
					&& value1.flags === value2.flags;
			}
			else if (Array.isArray(value1) || Array.isArray(value2)) {
				if (!Array.isArray(value1)
					|| !Array.isArray(value2)
					|| value1.length !== value2.length) {
					return false;
				}
				for (let index = 0; index < value1.length; index++) {
					const elementValuesEqual = isDeepEqual(value1[index], value2[index]);
					if (!elementValuesEqual) {
						return false;
					}
				}
				return true;
			}
			else {
				// Dictionary/Function Object
				const keys1 = Object.keys(value1);
				const length = keys1.length;
				if (length !== Object.keys(value2).length) {
					return false;
				}
				for (let index = 0; index < length; index++) {
					const key = keys1[index]!;
					const fieldValue2 = value2[key];
					// Fehlender Schlüssel ergibt ebenfalls undefined, deshalb nur dann gesondert prüfen
					if (fieldValue2 === undefined && !(key in value2)) {
						return false;
					}
					if (!isDeepEqual(value1[key], fieldValue2)) {
						return false;
					}
				}
				return true;
			}
		default: {
			const assertNever: never = type1;
			throw new Error('Unexpected type for deepEqual: ' + assertNever);
		}
	}
}

//#region Types

type Primitive =
	| undefined
	| boolean
	| number
	| bigint
	| string
	;

export interface RuntimeDictionary { [key: string]: RuntimeType; }

type Collection =
	| RuntimeType[]
	| RuntimeDictionary
	;

export type RuntimeType =
	| Primitive
	| Collection
	| BuiltInType
	| CustomType
	;

/**
 * numerator / denominator
 */
interface RuntimeFraction {
	numerator: RuntimeInteger;
	denominator: RuntimeInteger;
}

/**
 * Ein Integer-Wert, kanonisch dargestellt: number im sicheren Bereich (|v| ≤ 2^53 - 1), sonst bigint.
 * Derselbe Wert hat so immer dieselbe Darstellung, === und isDeepEqual bleiben korrekt.
 * Siehe docs/integer-darstellung.md.
 */
export type RuntimeInteger = number | bigint;

type RuntimeRational = RuntimeInteger | RuntimeFraction;

//#region kanonische Integer

const maxSafeInteger = Number.MAX_SAFE_INTEGER;
// Als Literal statt BigInt(Number.MAX_SAFE_INTEGER): Ein Aufruf auf oberster Ebene bliebe beim
// Tree-Shaking stehen.
const maxSafeBigInt = 9007199254740991n;

/** Ist value ein Integer-Wert (ganzzahlige number oder bigint)? */
export function _isInteger(value: unknown): value is RuntimeInteger {
	return typeof value === 'bigint'
		|| (typeof value === 'number' && Number.isInteger(value));
}

/** Stellt die kanonische Darstellung her: bigint im sicheren Bereich wird number. */
export function _toCanonicalInteger(value: RuntimeInteger): RuntimeInteger {
	return typeof value === 'bigint'
		&& value <= maxSafeBigInt
		&& value >= -maxSafeBigInt
		? Number(value)
		: value;
}

/** Für exakte Rechnungen jenseits des sicheren Bereichs und für Brüche */
export function _toBigInt(value: RuntimeInteger): bigint {
	return typeof value === 'bigint'
		? value
		: BigInt(value);
}

/**
 * Die Prüfung nach der Rechnung ist für + - * exakt: Liegt das echte Ergebnis außerhalb des sicheren Bereichs,
 * liegt auch das gerundete außerhalb.
 */
export function _addInteger(first: RuntimeInteger, second: RuntimeInteger): RuntimeInteger {
	if (typeof first === 'number' && typeof second === 'number') {
		const result = first + second;
		if (result <= maxSafeInteger && result >= -maxSafeInteger) {
			return result;
		}
	}
	return _toCanonicalInteger(_toBigInt(first) + _toBigInt(second));
}

export function _subtractInteger(minuend: RuntimeInteger, subtrahend: RuntimeInteger): RuntimeInteger {
	if (typeof minuend === 'number' && typeof subtrahend === 'number') {
		const result = minuend - subtrahend;
		if (result <= maxSafeInteger && result >= -maxSafeInteger) {
			return result;
		}
	}
	return _toCanonicalInteger(_toBigInt(minuend) - _toBigInt(subtrahend));
}

export function _multiplyInteger(first: RuntimeInteger, second: RuntimeInteger): RuntimeInteger {
	if (typeof first === 'number' && typeof second === 'number') {
		const result = first * second;
		if (result <= maxSafeInteger && result >= -maxSafeInteger) {
			// -0 (etwa -1 * 0) wäre !== 0 nicht, aber Object.is und Texte unterscheiden es
			return result === 0 ? 0 : result;
		}
	}
	return _toCanonicalInteger(_toBigInt(first) * _toBigInt(second));
}

/** Ganzzahliger Rest mit dem Vorzeichen des Dividenden, wie % auf bigint */
function moduloInteger(dividend: RuntimeInteger, divisor: RuntimeInteger): RuntimeInteger {
	if (typeof dividend === 'number' && typeof divisor === 'number') {
		const result = dividend % divisor;
		return result === 0 ? 0 : result;
	}
	return _toCanonicalInteger(_toBigInt(dividend) % _toBigInt(divisor));
}

//#endregion kanonische Integer

//#region TypeScript-Grenze

/**
 * Wie ein Wert an der Grenze zu TypeScript umgewandelt wird. Der Compiler erzeugt die Beschreibung aus dem Typ der
 * importierten TS-Funktion (getTsConversionSpec im Emitter). TS-Code mit `bigint` in der Signatur bekommt bigint, Jul
 * bekommt kanonische Integer zurück. null: unverändert.
 * - 'i': Integer
 * - ['l', s]: Liste, ['t', [s...]]: Tupel, ['m', s]: Dictionary
 * - ['d', {feld: s}]: Record (nur Felder mit Umwandlung)
 * - ['f', [s...], rest, rückgabe]: Funktion (Callbacks werden in Gegenrichtung umgewandelt)
 * - ['u', [s...]]: Union, gewählt nach der Form des Werts
 */
export type TsConversionSpec =
	| 'i'
	| readonly ['l', TsConversionSpec]
	| readonly ['t', readonly (TsConversionSpec | null)[]]
	| readonly ['m', TsConversionSpec]
	| readonly ['d', { readonly [field: string]: TsConversionSpec; }]
	| readonly ['f', readonly (TsConversionSpec | null)[], TsConversionSpec | null, TsConversionSpec | null]
	| readonly ['u', readonly TsConversionSpec[]]
	;

function isPlainRecord(value: unknown): value is { [field: string]: unknown; } {
	return typeof value === 'object'
		&& value !== null
		&& !Array.isArray(value)
		&& !(value instanceof Error)
		&& !(value instanceof Date)
		&& !(value instanceof RegExp)
		&& !(_julTypeSymbol in value);
}

function matchesTsSpec(value: unknown, spec: TsConversionSpec): boolean {
	if (spec === 'i') {
		return _isInteger(value);
	}
	switch (spec[0]) {
		case 'l':
		case 't':
			return Array.isArray(value);
		case 'm':
		case 'd':
			return isPlainRecord(value);
		case 'f':
			return typeof value === 'function';
		case 'u':
			return spec[1].some(choice => matchesTsSpec(value, choice));
	}
}

/** toTs: Jul-Wert für TS (Integer werden bigint), sonst TS-Wert für Jul (Integer werden kanonisch) */
function convertAtTsBoundary(value: any, spec: TsConversionSpec | null | undefined, toTs: boolean): any {
	if (!spec) {
		return value;
	}
	if (spec === 'i') {
		if (toTs) {
			return typeof value === 'number' && Number.isInteger(value)
				? BigInt(value)
				: value;
		}
		return typeof value === 'bigint'
			? _toCanonicalInteger(value)
			: value;
	}
	switch (spec[0]) {
		case 'l':
			return Array.isArray(value)
				? value.map(element => convertAtTsBoundary(element, spec[1], toTs))
				: value;
		case 't':
			return Array.isArray(value)
				? value.map((element, index) => convertAtTsBoundary(element, spec[1][index], toTs))
				: value;
		case 'm': {
			if (!isPlainRecord(value)) {
				return value;
			}
			const converted: { [field: string]: unknown; } = {};
			for (const field in value) {
				converted[field] = convertAtTsBoundary(value[field], spec[1], toTs);
			}
			return converted;
		}
		case 'd': {
			if (!isPlainRecord(value)) {
				return value;
			}
			const converted: { [field: string]: unknown; } = { ...value };
			for (const field in spec[1]) {
				if (field in converted) {
					converted[field] = convertAtTsBoundary(converted[field], spec[1][field], toTs);
				}
			}
			return converted;
		}
		case 'f': {
			if (typeof value !== 'function') {
				return value;
			}
			const [, paramSpecs, restSpec, returnSpec] = spec;
			// Eine TS-Funktion für Jul bekommt ihre Argumente für TS umgewandelt und liefert für Jul. Ein Jul-Callback
			// für TS (toTs) umgekehrt.
			return (...args: any[]) => convertAtTsBoundary(
				value(...args.map((arg, index) => convertAtTsBoundary(arg, index < paramSpecs.length ? paramSpecs[index] : restSpec, !toTs))),
				returnSpec,
				toTs);
		}
		case 'u': {
			const choice = spec[1].find(candidate => matchesTsSpec(value, candidate));
			return convertAtTsBoundary(value, choice, toTs);
		}
	}
}

/** Ein aus TypeScript importierter Wert, für Jul umgewandelt (siehe TsConversionSpec) */
export function _fromTs(value: any, spec: TsConversionSpec): any {
	return convertAtTsBoundary(value, spec, false);
}

//#endregion TypeScript-Grenze

type CustomType = (value: any) => boolean;

//#region BuiltInType

export type BuiltInType =
	| AnyType
	| EmptyType
	| BooleanType
	| IntegerType
	| FloatType
	| BoundType
	| TextType
	| DateType
	| BlobType
	| ErrorType
	| RegexType
	| ListType
	| TupleType
	| DictionaryType
	| DictionaryLiteralType
	| OptionalFieldType
	| StreamType
	| FunctionType
	| TypeType
	| IntersectionType
	| UnionType
	| ComplementType
	| TypeOfType
	| KeyOfType
	| LazyType
	;


/**
 * Wird vom emitter benutzt
 */
export const _julTypeSymbol = /*#__PURE__*/ Symbol.for('julType');

interface AnyType {
	readonly [_julTypeSymbol]: 'any';
}

interface EmptyType {
	readonly [_julTypeSymbol]: 'empty';
}

interface BooleanType {
	readonly [_julTypeSymbol]: 'boolean';
}

interface IntegerType {
	readonly [_julTypeSymbol]: 'integer';
}

interface FloatType {
	readonly [_julTypeSymbol]: 'float';
}

interface BoundType {
	readonly [_julTypeSymbol]: 'bound';
	readonly Relation: 'greater' | 'less';
	readonly Family: 'integer' | 'float';
	readonly Value: bigint | number;
}

interface TextType {
	readonly [_julTypeSymbol]: 'text';
}

interface DateType {
	readonly [_julTypeSymbol]: 'date';
}

interface BlobType {
	readonly [_julTypeSymbol]: 'blob';
}

interface ErrorType {
	readonly [_julTypeSymbol]: 'error';
}

interface RegexType {
	readonly [_julTypeSymbol]: 'regex';
}

interface ListType {
	readonly [_julTypeSymbol]: 'list';
	readonly ElementType: RuntimeType;
}

interface TupleType {
	readonly [_julTypeSymbol]: 'tuple';
	readonly ElementTypes: RuntimeType[];
}

interface DictionaryType {
	readonly [_julTypeSymbol]: 'dictionary';
	readonly ElementType: RuntimeType;
}

interface DictionaryLiteralType {
	readonly [_julTypeSymbol]: 'dictionaryLiteral';
	readonly Fields: RuntimeDictionary;
}

/**
 * Der Typ eines Felds, das im Wert fehlen darf (`b?: X`). Kommt nur als Wert in Fields vor.
 */
interface OptionalFieldType {
	readonly [_julTypeSymbol]: 'optionalField';
	readonly Type: RuntimeType;
}

/**
 * Wird vom emitter benutzt
 */
export const _optionalField = (Type: RuntimeType): OptionalFieldType => ({ [_julTypeSymbol]: 'optionalField', Type });

interface StreamType {
	readonly [_julTypeSymbol]: 'stream';
}

const _StreamType: StreamType = { [_julTypeSymbol]: 'stream' };

interface FunctionType {
	readonly [_julTypeSymbol]: 'function';
}

/**
 * Wird vom emitter benutzt
 */
export const _Function: FunctionType = { [_julTypeSymbol]: 'function' };

interface TypeType {
	readonly [_julTypeSymbol]: 'type';
}

interface IntersectionType {
	readonly [_julTypeSymbol]: 'and';
	readonly ChoiceTypes: RuntimeType[];
}

interface UnionType {
	readonly [_julTypeSymbol]: 'or';
	readonly ChoiceTypes: RuntimeType[];
}

interface ComplementType {
	readonly [_julTypeSymbol]: 'not';
	readonly SourceType: RuntimeType;
}


interface TypeOfType {
	readonly [_julTypeSymbol]: 'typeOf';
	readonly value: RuntimeType;
}

/**
 * Die Texte, die in dictionary als Schlüssel vorhanden sind, auch mit leerem Wert (KeyOf).
 */
interface KeyOfType {
	readonly [_julTypeSymbol]: 'keyOf';
	readonly dictionary: unknown;
}

/**
 * Die Selbstreferenz eines rekursiven Typs (`Node = [children: List(Node)]`). Sie wird erst beim
 * Prüfen aufgelöst, beim Bauen der Definition ist die Konstante noch nicht fertig.
 *
 * Wer Laufzeittypen verarbeitet, muss je nach Art unterschiedlich mit diesem Knoten umgehen:
 * - Ein Durchlauf, der der Struktur des Typs folgt (typeToString, Typgleichheit, Serialisierung),
 *   hält hier an und ruft getType nie auf: bei einem rekursiven Typ endete er sonst nicht.
 * - Ein Durchlauf, der einem Wert folgt (_isOfType), darf auflösen: er geht nur so tief wie der
 *   endliche Wert. Das setzt voraus, dass jeder Zyklus durch eine Datenebene läuft, die Wert
 *   verbraucht - der Checker erzwingt das mit JUL5170. `A = Or([] A)` liefe hier endlos.
 * - Wer eine Ebene in einen Typ hineinschaut (ElementAt, LengthOf), löst vorher auf, sonst fällt
 *   der Knoten still in den default-Zweig.
 * Fallunterscheidungen mit never-Prüfung erzwingen einen Fall für lazy, solche mit default-Zweig
 * oder einer Prüfung wie `_julTypeSymbol in type` nicht.
 */
interface LazyType {
	readonly [_julTypeSymbol]: 'lazy';
	readonly name: string;
	readonly getType: () => RuntimeType;
}

/**
 * Wird vom emitter benutzt
 */
export function _lazyType(name: string, getType: () => RuntimeType): LazyType {
	// Einmal gebaut, dann gemerkt: sonst baute bei Tree(T) jede Prüfung auf jeder Ebene den Typ neu.
	let type: RuntimeType | undefined;
	let resolved = false;
	return {
		[_julTypeSymbol]: 'lazy',
		name: name,
		getType: () => {
			if (!resolved) {
				type = getType();
				resolved = true;
			}
			return type;
		},
	};
}

//#endregion BuiltInType

function optionalType(...types: RuntimeType[]): UnionType {
	return Or(undefined, ...types);
}

//#endregion Types

//#region JSON

//#region parse

type ParserResult<T> = {
	parsed: T,
	endIndex: number;
} | Error;

export type JsonValue =
	| undefined
	| boolean
	| RuntimeRational
	| string
	| JsonValue[]
	| { [key: string]: JsonValue; }
	;

export function _parseJson(json: string): JsonValue | Error {
	const result = parseJsonValue(json, 0);
	if (result instanceof Error) {
		return result;
	}
	const endIndex = parseJsonWhiteSpace(json, result.endIndex);
	if (endIndex < json.length) {
		return new Error(`Invalid JSON. Unexpected extra charcter ${json[endIndex]} after parsed value at position ${endIndex}`);
	}
	return result.parsed;
}

function parseJsonValue(json: string, startIndex: number): ParserResult<JsonValue> {
	let index = parseJsonWhiteSpace(json, startIndex);
	const character = json[index];
	switch (character) {
		case 'n':
			return parseJsonToken(json, index, 'null', undefined);
		case 't':
			return parseJsonToken(json, index, 'true', true);
		case 'f':
			return parseJsonToken(json, index, 'false', false);
		case '-':
		case '0':
		case '1':
		case '2':
		case '3':
		case '4':
		case '5':
		case '6':
		case '7':
		case '8':
		case '9': {
			const isNegative = character === '-';
			const numberRegex = /(?<integer>0|[1-9][0-9]*)(\.(?<fraction>[0-9]+))?([eE](?<exponent>[-+]?[0-9]+))?/y;
			numberRegex.lastIndex = isNegative
				? index + 1
				: index;
			const match = numberRegex.exec(json);
			if (!match) {
				return new Error(`Invalid JSON. Failed to parse number at position ${index}`);
			}
			const integerString = (isNegative ? '-' : '') + match.groups!.integer!;
			const fractionString = match.groups!.fraction;
			const numerator = BigInt(integerString + (fractionString ?? ''));
			const exponentString = match.groups!.exponent;
			const fractionExponent = fractionString
				? BigInt('-' + fractionString.length)
				: 0n;
			const exponent = exponentString
				? BigInt(exponentString)
				: 0n;
			const combinedExponent = fractionExponent + exponent;
			const numberValue: RuntimeRational = combinedExponent < 0
				? normalizeRational(numerator, 10n ** (-1n * combinedExponent))
				: _toCanonicalInteger(numerator * 10n ** combinedExponent);
			return {
				parsed: numberValue,
				endIndex: numberRegex.lastIndex,
			};
		}
		case '"':
			return parseJsonString(json, index + 1);
		case '[': {
			index++;
			let array: any[] | undefined = undefined;
			index = parseJsonWhiteSpace(json, index);
			if (json[index] === ']') {
				return {
					parsed: array,
					endIndex: index + 1,
				};
			}
			let isSeparator = false;
			while (index < json.length) {
				if (isSeparator) {
					index = parseJsonWhiteSpace(json, index);
					const arrayCharacter = json[index];
					switch (arrayCharacter) {
						case ',':
							isSeparator = false;
							index++;
							break;
						case ']':
							return {
								parsed: array,
								endIndex: index + 1,
							};
						default:
							return new Error(`Invalid JSON. Unexpected character ${arrayCharacter} at position ${index} while parsing array.`);
					}
				}
				else {
					const elementResult = parseJsonValue(json, index);
					if (elementResult instanceof Error) {
						return elementResult;
					}
					if (!array) {
						array = [];
					}
					array.push(elementResult.parsed);
					isSeparator = true;
					index = elementResult.endIndex;
				}
			}
		}
		case '{': {
			index++;
			let object: { [key: string]: any; } | undefined = undefined;
			index = parseJsonWhiteSpace(json, index);
			if (json[index] === '}') {
				return {
					parsed: object,
					endIndex: index + 1,
				};
			}
			let isSeparator = false;
			while (index < json.length) {
				index = parseJsonWhiteSpace(json, index);
				const objectCharacter = json[index];
				if (isSeparator) {
					switch (objectCharacter) {
						case ',':
							isSeparator = false;
							index++;
							break;
						case '}':
							return {
								parsed: object,
								endIndex: index + 1,
							};
						default:
							return new Error(`Invalid JSON. Unexpected character ${objectCharacter} at position ${index} while parsing object.`);
					}
				}
				else {
					if (objectCharacter !== '"') {
						return new Error(`Invalid JSON. Unexpected character ${objectCharacter} at position ${index} while parsing object key.`);
					}
					const keyResult = parseJsonString(json, index + 1);
					if (keyResult instanceof Error) {
						return keyResult;
					}
					const colonIndex = parseJsonWhiteSpace(json, keyResult.endIndex);
					const colonCharacter = json[colonIndex];
					if (colonCharacter !== ':') {
						return new Error(`Invalid JSON. Unexpected character ${objectCharacter} at position ${index} while parsing colon.`);
					}
					const valueResult = parseJsonValue(json, colonIndex + 1);
					if (valueResult instanceof Error) {
						return valueResult;
					}
					if (!object) {
						object = {};
					}
					const key = keyResult.parsed;
					if (key === '__proto__') {
						// Die Zuweisung würde den Prototyp setzen statt eines Felds
						Object.defineProperty(object, key, {
							value: valueResult.parsed,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					}
					else {
						object[key] = valueResult.parsed;
					}
					isSeparator = true;
					index = valueResult.endIndex;
				}
			}
		}
		default:
			return new Error(`Invalid JSON. Unexpected character ${character} at position ${index}`);
	}
}

function parseJsonWhiteSpace(json: string, startIndex: number): number {
	const whiteSpaceRegex = /[ \n\r\t]*/y;
	whiteSpaceRegex.lastIndex = startIndex;
	whiteSpaceRegex.exec(json);
	return whiteSpaceRegex.lastIndex;
}

function parseJsonToken(json: string, startIndex: number, token: string, value: any): ParserResult<any> {
	const endIndex = startIndex + token.length;
	if (json.substring(startIndex, endIndex) !== token) {
		return new Error(`Inavlid JSON. Failed to parse value ${token} at position ${startIndex}`);
	}
	return {
		parsed: value,
		endIndex: endIndex,
	};
}

/**
 * startIndex fängt hinter dem ersten " an
 */
function parseJsonString(json: string, startIndex: number): ParserResult<string> {
	let stringValue = '';
	// Abschnitte ohne Escape werden am Stück übernommen, das Anhängen je Zeichen war der teuerste
	// Teil des Parsers
	let chunkStartIndex = startIndex;
	for (let index = startIndex; index < json.length; index++) {
		const stringCharacter = json[index];
		switch (stringCharacter) {
			case '"':
				return {
					parsed: stringValue + json.substring(chunkStartIndex, index),
					endIndex: index + 1,
				};
			case '\\':
				stringValue += json.substring(chunkStartIndex, index);
				index++;
				if (index === json.length) {
					return new Error('Invalid JSON. String not terminated.');
				}
				const escapedCharacter = json[index];
				switch (escapedCharacter) {
					case '"':
					case '\\':
					case '/':
						stringValue += escapedCharacter;
						break;
					case 'b':
						stringValue += '\b';
						break;
					case 'f':
						stringValue += '\f';
						break;
					case 'n':
						stringValue += '\n';
						break;
					case 'r':
						stringValue += '\r';
						break;
					case 't':
						stringValue += '\t';
						break;
					case 'u':
						index++;
						const hexEndIndex = index + 4;
						if (hexEndIndex >= json.length) {
							return new Error('Invalid JSON. String not terminated.');
						}
						const hexCharacters = json.substring(index, hexEndIndex);
						if (!/[0-9a-fA-F]{4}/.test(hexCharacters)) {
							return new Error(`Invalid JSON. Invalid hex code at position ${index}.`);
						}
						stringValue += String.fromCharCode(parseInt(hexCharacters, 16));
						index = hexEndIndex - 1;
						break;
					default:
						return new Error(`Invalid JSON. Invalid escape sequence \\${escapedCharacter} at position ${index - 1}.`);
				}
				chunkStartIndex = index + 1;
				break;
			default:
				if (stringCharacter! < ' ') {
					return new Error(`Invalid JSON. Unescaped control character U+${stringCharacter!.charCodeAt(0).toString(16).padStart(4, '0')} at position ${index}.`);
				}
				break;
		}
	}
	return new Error('Invalid JSON. String not terminated.');
}

//#endregion parse

function _toJson(value: RuntimeType): string | Error {
	switch (typeof value) {
		case 'bigint':
		case 'boolean':
		case 'number':
			return value.toString();
		case 'string':
			return JSON.stringify(value);
		case 'function':
		case 'object': {
			if (!value) {
				return 'null';
			}
			if (Array.isArray(value)) {
				return `[${value.map(_toJson).join()}]`;
			}
			if (value instanceof RegExp) {
				return JSON.stringify(value.source);
			}
			return `{${Object.entries(value).map(([key, innerValue]) => {
				return `${_toJson(key)}:${_toJson(innerValue)}`;
			}).join()}}`;
		};
		case 'symbol':
			return new Error('Can not convert symbol to JSON');
		case 'undefined':
			return 'null';
		default: {
			const assertNever: never = value;
			return new Error(`Unexpected type ${typeof assertNever}`);
		}
	}
}

//#endregion JSON

//#endregion helper

//#region builtins
// Dieser Block ist die tatsächliche Laufzeit-Implementierung aller in core-lib.jul deklarierten Builtins.
// core-lib.jul wird nur geparst, um dem Checker Typinformationen (builtInSymbols) zu liefern - sie wird
// nie emittiert, ihr eigener js-Text in native(...)-Aufrufen läuft also nie. Jedes kompilierte
// Modul importiert stattdessen die Exporte dieser Datei, die es benutzt (siehe getUsedRuntimeNames in
// emitter.ts), und Referenzen auf Builtin-Symbole werden vom Emitter als einfache JS-Identifier ausgegeben,
// die hierher auflösen. core-lib.jul's js-Text dient also nur als für Menschen lesbare Referenz und muss
// von Hand synchron zu den Implementierungen hier gehalten werden.
//
// Jede Definition ist ein einzelner Ausdruck ohne Seiteneffekt beim Laden, Aufrufe darin sind mit
// /*#__PURE__*/ markiert. Nur so darf der Compiler weglassen, was ein Programm nicht erreicht
// (shakeRuntime in runtime-shaking.ts). Nach Änderungen: npm run check-runtime-purity. Die Funktion ist benannt (function x statt Arrow),
// sonst fehlte ihr Name im Stacktrace.
//#region Types
export const Any: AnyType = { [_julTypeSymbol]: 'any' };
export const Empty: EmptyType = { [_julTypeSymbol]: 'empty' };
export const Type: TypeType = { [_julTypeSymbol]: 'type' };
export const List = /*#__PURE__*/ _createFunction(
	function List(ElementType: RuntimeType): ListType {
		return {
			[_julTypeSymbol]: 'list',
			ElementType: ElementType,
		};
	},
	{
		singleNames: [
			{
				name: 'ElementType',
				type: Type,
			},
		]
	}
);
export const And = /*#__PURE__*/ _createFunction(
	function And(...ChoiceTypes: RuntimeType[]): IntersectionType {
		// TODO flatten nested IntersectionTypes?
		return {
			[_julTypeSymbol]: 'and',
			ChoiceTypes: ChoiceTypes,
		};
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Type)
		}
	}
);
export const Or = /*#__PURE__*/ _createFunction(
	function Or(...ChoiceTypes: RuntimeType[]): UnionType {
		// TODO flatten nested UnionTypes?
		return {
			[_julTypeSymbol]: 'or',
			ChoiceTypes: ChoiceTypes,
		};
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Type)
		}
	}
);
export const Not = /*#__PURE__*/ _createFunction(
	function Not(T: RuntimeType) {
		return {
			[_julTypeSymbol]: 'not',
			SourceType: T,
		};
	},
	{
		singleNames: [
			{
				name: 'T',
				type: Type,
			},
		]
	}
);
// TODO Without
export const TypeOf = /*#__PURE__*/ _createFunction(
	function TypeOf(value: any): TypeOfType {
		return {
			[_julTypeSymbol]: 'typeOf',
			value: value,
		};
	},
	{
		singleNames: [
			{
				name: 'value',
			},
		]
	}
);
export const KeyOf = /*#__PURE__*/ _createFunction(
	function KeyOf(dictionary: unknown): KeyOfType {
		return {
			[_julTypeSymbol]: 'keyOf',
			dictionary: dictionary,
		};
	},
	{
		singleNames: [
			{
				name: 'dictionary',
			},
		]
	}
);
export const _Boolean: BooleanType = { [_julTypeSymbol]: 'boolean' };
//#region Number
export const Float: FloatType = { [_julTypeSymbol]: 'float' };
export const NonZeroFloat = /*#__PURE__*/ And(Float, /*#__PURE__*/ Not(0));
export const Integer: IntegerType = { [_julTypeSymbol]: 'integer' };
export const CanonicalInteger = Integer;
export const NonZeroInteger = /*#__PURE__*/ And(Integer, /*#__PURE__*/ Not(0));
export const GreaterInteger = /*#__PURE__*/ _createFunction(
	function GreaterInteger(Value: RuntimeInteger): BoundType {
		return {
			[_julTypeSymbol]: 'bound',
			Relation: 'greater',
			Family: 'integer',
			Value: Value,
		};
	},
	{
		singleNames: [
			{
				name: 'value',
				type: Integer,
			},
		]
	}
);
export const LessInteger = /*#__PURE__*/ _createFunction(
	function LessInteger(Value: RuntimeInteger): BoundType {
		return {
			[_julTypeSymbol]: 'bound',
			Relation: 'less',
			Family: 'integer',
			Value: Value,
		};
	},
	{
		singleNames: [
			{
				name: 'value',
				type: Integer,
			},
		]
	}
);
export const GreaterFloat = /*#__PURE__*/ _createFunction(
	function GreaterFloat(Value: number): BoundType {
		return {
			[_julTypeSymbol]: 'bound',
			Relation: 'greater',
			Family: 'float',
			Value: Value,
		};
	},
	{
		singleNames: [
			{
				name: 'value',
				type: Float,
			},
		]
	}
);
export const PositiveInteger = /*#__PURE__*/ GreaterInteger(0);
export const ElementAt = /*#__PURE__*/ _createFunction(
	function ElementAt(Source: any, index: RuntimeInteger): RuntimeType {
		const position = Number(index);
		if (Source !== null
			&& typeof Source === 'object'
			&& _julTypeSymbol in Source) {
			switch (Source[_julTypeSymbol]) {
				case 'tuple':
					return Source.ElementTypes[position - 1] ?? Empty;
				case 'list':
					return Or(Empty, Source.ElementType);
				default:
					break;
			}
		}
		return Any;
	},
	{
		singleNames: [
			{
				name: 'Source',
				type: Type,
			},
			{
				name: 'Index',
				type: Integer,
			},
		]
	}
);
export const LengthOf = /*#__PURE__*/ _createFunction(
	function LengthOf(Source: any): RuntimeType {
		if (Source !== null
			&& typeof Source === 'object'
			&& _julTypeSymbol in Source) {
			switch (Source[_julTypeSymbol]) {
				case 'empty':
					return 0;
				case 'tuple':
					return Source.ElementTypes.length;
				case 'list':
					return PositiveInteger;
				default:
					break;
			}
		}
		return Integer;
	},
	{
		singleNames: [
			{
				name: 'Source',
				type: Type,
			},
		]
	}
);
export const WithElementAt = /*#__PURE__*/ _createFunction(
	function WithElementAt(Source: any, index: RuntimeInteger, Value: RuntimeType): RuntimeType {
		const position = Number(index);
		if (Source !== null
			&& typeof Source === 'object'
			&& _julTypeSymbol in Source) {
			switch (Source[_julTypeSymbol]) {
				case 'tuple': {
					const elementTypes = [...Source.ElementTypes];
					elementTypes[position - 1] = Value;
					return {
						[_julTypeSymbol]: 'tuple',
						ElementTypes: elementTypes,
					};
				}
				case 'list':
					return List(Or(Source.ElementType, Value));
				default:
					break;
			}
		}
		return Any;
	},
	{
		singleNames: [
			{
				name: 'Source',
				type: Type,
			},
			{
				name: 'index',
				type: Integer,
			},
			{
				name: 'Value',
				type: Type,
			},
		]
	}
);
export const IndexRange = /*#__PURE__*/ _createFunction(
	function IndexRange(start: RuntimeInteger, end: RuntimeInteger | undefined): RuntimeType {
		return {
			[_julTypeSymbol]: 'indexRange',
			Start: start,
			End: end,
		} as any;
	},
	{
		singleNames: [
			{
				name: 'start',
				type: Integer,
			},
			{
				name: 'end',
				type: /*#__PURE__*/ Or(Empty, Integer),
			},
		]
	}
);
export const MapElements = /*#__PURE__*/ _createFunction(
	function MapElements(Source: RuntimeType, Callback: RuntimeType): RuntimeType {
		// Wie Concat nur für den Checker: der Rückgabetyp von map.
		throw new Error('MapElements() is only for type-level computation and should never be called at runtime');
	},
	{
		singleNames: [
			{
				name: 'Source',
				type: Type,
			},
			{
				name: 'Callback',
				type: Type,
			},
		]
	}
);
export const Concat = /*#__PURE__*/ _createFunction(
	function Concat(...sources: any[]): RuntimeType {
		// Diese Funktion wird zur Laufzeit nie aufgerufen — Concat ist eine
		// rein semantische Typ-Konstruktorfunktion für den Checker.
		// Sie ist nur hier definiert, um eine gültige native-Definition zu haben.
		throw new Error('Concat() is only for type-level computation and should never be called at runtime');
	},
	{
		rest: { type: Type },
	}
);
export const Add = /*#__PURE__*/ _createFunction(
	function Add(ArgsType: RuntimeType): RuntimeType {
		// Wie Concat nur für den Checker: der Rückgabetyp von add.
		throw new Error('Add() is only for type-level computation and should never be called at runtime');
	},
	{
		singleNames: [
			{
				name: 'ArgsType',
				type: Type,
			},
		]
	}
);
export const Subtract = /*#__PURE__*/ _createFunction(
	function Subtract(MinuendType: RuntimeType, SubtrahendType: RuntimeType): RuntimeType {
		// Wie Add nur für den Checker: der Rückgabetyp von subtract.
		throw new Error('Subtract() is only for type-level computation and should never be called at runtime');
	},
	{
		singleNames: [
			{
				name: 'MinuendType',
				type: Type,
			},
			{
				name: 'SubtrahendType',
				type: Type,
			},
		]
	}
);
export const Is = /*#__PURE__*/ _createFunction(
	function Is(value: unknown, ValueType: RuntimeType): RuntimeType {
		// Wie Add nur für den Checker: die Zusicherung im Rückgabetyp eines Builtins.
		throw new Error('Is() is only for type-level computation and should never be called at runtime');
	},
	{
		singleNames: [
			{
				name: 'value',
			},
			{
				name: 'ValueType',
				type: Type,
			},
		]
	}
);
export const Fraction: DictionaryLiteralType = {
	[_julTypeSymbol]: 'dictionaryLiteral',
	Fields: {
		numerator: Integer,
		denominator: NonZeroInteger
	},
};
export const Rational = /*#__PURE__*/ Or(Integer, Fraction);
export const NonZeroRational = /*#__PURE__*/ And(Rational, /*#__PURE__*/ Not(0));
//#endregion Number
export const _Text: TextType = { [_julTypeSymbol]: 'text' };
export const _Date: DateType = { [_julTypeSymbol]: 'date' };
export const _Blob: BlobType = { [_julTypeSymbol]: 'blob' };
export const _Error: ErrorType = { [_julTypeSymbol]: 'error' };
export const _Regex: RegexType = { [_julTypeSymbol]: 'regex' };
export const Dictionary = /*#__PURE__*/ _createFunction(
	function Dictionary(ElementType: RuntimeType): DictionaryType {
		return {
			[_julTypeSymbol]: 'dictionary',
			ElementType: ElementType,
		};
	},
	{
		singleNames: [
			{
				name: 'ElementType',
				type: Type,
			},
		]
	}
);
//#region JSON
// Wie in core-lib.jul. Ohne diese Exporte wäre JsonValue zur Laufzeit nicht definiert, z.B. in der Prüfung
// von assume(x JsonValue) unter jul test.
export const JsonPrimitive = /*#__PURE__*/ Or(Empty, _Boolean, Rational, _Text);
// Die Selbstreferenz ist lazy, sonst würde JsonValue ausgewertet, bevor die Konstante fertig ist.
export const JsonValue: RuntimeType = /*#__PURE__*/ Or(
	JsonPrimitive,
	/*#__PURE__*/ List(/*#__PURE__*/ _lazyType('JsonValue', () => JsonValue)),
	/*#__PURE__*/ Dictionary(/*#__PURE__*/ _lazyType('JsonValue', () => JsonValue)),
);
//#endregion JSON
export const Stream = /*#__PURE__*/ _createFunction(
	function Stream(ValueType: RuntimeType) {
		return _StreamType;
	},
	{
		singleNames: [
			{
				name: 'ValueType',
				type: Type,
			},
		]
	}
);
/**
 * Ob ein Stream endet, ist zur Laufzeit nicht prüfbar: geprüft wird wie bei Stream nur, ob es ein
 * Stream ist.
 */
export const FiniteStream = /*#__PURE__*/ _createFunction(
	function FiniteStream(ValueType: RuntimeType) {
		return _StreamType;
	},
	{
		singleNames: [
			{
				name: 'ValueType',
				type: Type,
			},
		]
	}
);
//#endregion Types
//#region Functions
//#region Any
export const equal = /*#__PURE__*/ _createFunction(
	function equal(first: any, second: any) {
		return first === second;
	},
	{
		singleNames: [
			{
				name: 'first',
			},
			{
				name: 'second',
			}
		]
	}
);
export const deepEqual = /*#__PURE__*/ _createFunction(
	isDeepEqual,
	{
		singleNames: [
			{
				name: 'first',
			},
			{
				name: 'second',
			}
		]
	}
);
//#endregion Any
//#region Boolean
export const not = /*#__PURE__*/ _createFunction(
	function not(value: boolean): boolean {
		return !value;
	},
	{
		singleNames: [
			{
				name: 'value',
				type: _Boolean
			},
		]
	}
);
export const and = /*#__PURE__*/ _createFunction(
	function and(...args: boolean[]): boolean {
		return !args.includes(false);
	},
	{
		rest: {
			type: /*#__PURE__*/ List(_Boolean)
		}
	}
);
export const or = /*#__PURE__*/ _createFunction(
	function or(...args: boolean[]): boolean {
		return args.includes(true);
	},
	{
		rest: {
			type: /*#__PURE__*/ List(_Boolean)
		}
	}
);
//#endregion Boolean
//#region Number
export const divideFloat = /*#__PURE__*/ _createFunction(
	function divideFloat(dividend: number, divisor: number) {
		return dividend / divisor;
	},
	{
		singleNames: [
			{
				name: 'dividend',
				type: Float,
			},
			{
				name: 'divisor',
				type: NonZeroFloat,
			}
		]
	}
);
export const greaterInteger = /*#__PURE__*/ _createFunction(
	function greaterInteger(first: RuntimeInteger, second: RuntimeInteger) {
		return first > second;
	},
	{
		singleNames: [
			{
				name: 'first',
				type: Integer,
			},
			{
				name: 'second',
				type: Integer,
			}
		]
	}
);
export const greaterFloat = /*#__PURE__*/ _createFunction(
	function greaterFloat(first: number, second: number) {
		return first > second;
	},
	{
		singleNames: [
			{
				name: 'first',
				type: Float,
			},
			{
				name: 'second',
				type: Float,
			}
		]
	}
);
export const maxInteger = /*#__PURE__*/ _createFunction(
	function maxInteger(...args: RuntimeInteger[]): RuntimeInteger {
		let max = args[0]!;
		for (let index = 1; index < args.length; index++) {
			const element = args[index]!;
			if (element > max) {
				max = element;
			}
		}
		return max;
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Integer)
		}
	}
);
export const maxFloat = /*#__PURE__*/ _createFunction(
	function maxFloat(...args: number[]) {
		return Math.max(...args);
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Float)
		}
	}
);
// TODO moduloFloat
export const modulo = /*#__PURE__*/ _createFunction(
	function modulo(dividend: RuntimeInteger, divisor: RuntimeInteger) {
		return moduloInteger(dividend, divisor);
	},
	{
		singleNames: [
			{
				name: 'dividend',
				type: Integer,
			},
			{
				name: 'divisor',
				type: NonZeroInteger,
			}
		]
	}
);
function gcdBigInt(a: bigint, b: bigint): bigint {
	while (b) {
		[a, b] = [b, a % b];
	}
	return a;
}

/**
 * Bringt einen Bruch auf die kleinste Darstellung (Vorzeichen im Zaehler, mit ggT gekuerzt).
 * Nenner 1 wird zum Integer, denn Rational = Or(Integer Fraction) sieht keine eigene
 * Darstellung fuer ganzzahlige Brueche vor.
 */
export function normalizeRational(numerator: bigint, denominator: bigint): RuntimeRational {
	const sign = denominator < 0n ? -1n : 1n;
	const signedNumerator = numerator * sign;
	const signedDenominator = denominator * sign;
	const divisor = gcdBigInt(signedNumerator < 0n ? -signedNumerator : signedNumerator, signedDenominator);
	const reducedNumerator = divisor ? signedNumerator / divisor : signedNumerator;
	const reducedDenominator = divisor ? signedDenominator / divisor : signedDenominator;
	return reducedDenominator === 1n
		? _toCanonicalInteger(reducedNumerator)
		: {
			numerator: _toCanonicalInteger(reducedNumerator),
			denominator: _toCanonicalInteger(reducedDenominator),
		};
}

/**
 * Zähler und Nenner als bigint, für die Rechnung mit Brüchen. Ein Bruch aus einem Literal hat bigint-Felder, einer aus
 * einem Jul-Record oder dem Constant Folding kanonische Integer.
 */
function getRationalParts(value: RuntimeRational): [bigint, bigint] {
	return typeof value === 'object'
		? [_toBigInt(value.numerator), _toBigInt(value.denominator)]
		: [_toBigInt(value), 1n];
}

function multiplyRational(first: RuntimeRational, second: RuntimeRational): RuntimeRational {
	if (typeof first !== 'object' && typeof second !== 'object') {
		return _multiplyInteger(first, second);
	}
	const [firstNumerator, firstDenominator] = getRationalParts(first);
	const [secondNumerator, secondDenominator] = getRationalParts(second);
	return normalizeRational(firstNumerator * secondNumerator, firstDenominator * secondDenominator);
}

function addRational(first: RuntimeRational, second: RuntimeRational): RuntimeRational {
	if (typeof first !== 'object' && typeof second !== 'object') {
		return _addInteger(first, second);
	}
	const [firstNumerator, firstDenominator] = getRationalParts(first);
	const [secondNumerator, secondDenominator] = getRationalParts(second);
	return normalizeRational(
		firstNumerator * secondDenominator + secondNumerator * firstDenominator,
		firstDenominator * secondDenominator);
}

export const multiply = /*#__PURE__*/ _createFunction(
	function multiply(...args: RuntimeRational[]) {
		if (!args.length) {
			return 1;
		}
		let result = args[0]!;
		for (let index = 1; index < args.length; index++) {
			result = multiplyRational(result, args[index]!);
		}
		return result;
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Rational)
		}
	}
);
export const divide = /*#__PURE__*/ _createFunction(
	function divide(dividend: RuntimeRational, divisor: RuntimeRational): RuntimeRational {
		const [dividendNumerator, dividendDenominator] = getRationalParts(dividend);
		const [divisorNumerator, divisorDenominator] = getRationalParts(divisor);
		return normalizeRational(
			dividendNumerator * divisorDenominator,
			dividendDenominator * divisorNumerator);
	},
	{
		singleNames: [
			{
				name: 'dividend',
				type: Rational,
			},
			{
				name: 'divisor',
				type: NonZeroRational,
			}
		]
	}
);
export const multiplyFloat = /*#__PURE__*/ _createFunction(
	function multiplyFloat(...args: number[]): number | Error {
		const result = args.reduce(
			(accumulator, current) => {
				return accumulator * current;
			},
			1);
		if (!Number.isFinite(result)) {
			return new Error('Float overflow.');
		}
		return result;
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Float)
		}
	}
);
export const rationalToFloat = /*#__PURE__*/ _createFunction(
	function rationalToFloat(rational: RuntimeRational): number {
		if (typeof rational !== 'object') {
			return Number(rational);
		}
		else {
			return Number(rational.numerator) / Number(rational.denominator);
		}
	},
	{
		singleNames: [
			{
				name: 'rational',
				type: Rational,
			},
		]
	}
);
export const roundUp = /*#__PURE__*/ _createFunction(
	function roundUp(value: RuntimeRational): RuntimeInteger {
		if (typeof value !== 'object') {
			return value;
		}
		const [numerator, denominator] = getRationalParts(value);
		const quotient = numerator / denominator;
		const hasRemainder = numerator % denominator !== 0n;
		const isPositive = (numerator < 0n) === (denominator < 0n);
		return _toCanonicalInteger(hasRemainder && isPositive
			? quotient + 1n
			: quotient);
	},
	{
		singleNames: [
			{
				name: 'value',
				type: Rational,
			},
		]
	}
);
export type FloatRounding = 'down' | 'up' | 'towardZero' | 'nearest';
/**
 * Setzt einen endlichen Float voraus: BigInt wirft bei NaN und ±Infinity einen RangeError.
 */
export const floatToInteger = /*#__PURE__*/ _createFunction(
	function floatToInteger(value: number, rounding: FloatRounding): RuntimeInteger {
		let rounded: number;
		switch (rounding) {
			case 'down':
				rounded = Math.floor(value);
				break;
			case 'up':
				rounded = Math.ceil(value);
				break;
			case 'towardZero':
				rounded = Math.trunc(value);
				break;
			case 'nearest':
				// Math.round rundet .5 Richtung +Infinity, hier symmetrisch weg von der Null
				rounded = Math.sign(value) * Math.round(Math.abs(value));
				break;
		}
		// -0 wird 0, jenseits des sicheren Bereichs exakt als bigint (BigInt ist exakt zum Float)
		return Number.isSafeInteger(rounded)
			? rounded + 0
			: BigInt(rounded);
	},
	{
		singleNames: [
			{
				name: 'value',
				type: Float,
			},
			{
				name: 'rounding',
				type: /*#__PURE__*/ Or('down', 'up', 'towardZero', 'nearest'),
			},
		]
	}
);
export const subtract =/*#__PURE__*/ _createFunction(
	function subtract(minuend: RuntimeRational, subtrahend: RuntimeRational): RuntimeRational {
		if (typeof minuend !== 'object' && typeof subtrahend !== 'object') {
			return _subtractInteger(minuend, subtrahend);
		}
		const [minuendNumerator, minuendDenominator] = getRationalParts(minuend);
		const [subtrahendNumerator, subtrahendDenominator] = getRationalParts(subtrahend);
		return normalizeRational(
			minuendNumerator * subtrahendDenominator - subtrahendNumerator * minuendDenominator,
			minuendDenominator * subtrahendDenominator);
	},
	{
		singleNames: [
			{
				name: 'minuend',
				type: Rational,
			},
			{
				name: 'subtrahend',
				type: Rational,
			}
		]
	}
);
export const subtractFloat = /*#__PURE__*/ _createFunction(
	function subtractFloat(minuend: number, subtrahend: number): number | Error {
		const result = minuend - subtrahend;
		if (!Number.isFinite(result)) {
			return new Error('Float overflow.');
		}
		return result;
	},
	{
		singleNames: [
			{
				name: 'minuend',
				type: Float,
			},
			{
				name: 'subtrahend',
				type: Float,
			}
		]
	}
);
export const add = /*#__PURE__*/ _createFunction(
	function add(...args: RuntimeRational[]) {
		if (!args.length) {
			return 0;
		}
		let result = args[0]!;
		for (let index = 1; index < args.length; index++) {
			result = addRational(result, args[index]!);
		}
		return result;
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Rational)
		}
	}
);
export const addFloat = /*#__PURE__*/ _createFunction(
	function addFloat(...args: number[]): number | Error {
		const result = args.reduce(
			(accumulator, current) =>
				accumulator + current,
			0);
		if (!Number.isFinite(result)) {
			return new Error('Float overflow.');
		}
		return result;
	},
	{
		rest: {
			type: /*#__PURE__*/ List(Float)
		}
	}
);
//#endregion Number
//#region Text
export const combineTexts = /*#__PURE__*/ _createFunction(
	function combineTexts(texts: string[] | undefined, separator: string | undefined) {
		return texts?.join(separator ?? '') ?? '';
	},
	{
		singleNames: [
			{
				name: 'texts',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(_Text)),
			},
			{
				name: 'separator',
				type: /*#__PURE__*/ optionalType(_Text),
			},
		]
	}
);
// Wie in core-lib.jul, Ergebnis von compareOrdinal und sort-Vergleichen
export const Ordering = /*#__PURE__*/ Or('less', 'equal', 'greater');
export const compareOrdinal = /*#__PURE__*/ _createFunction(
	function compareOrdinal(first: string, second: string) {
		return first < second
			? 'less'
			: first > second
				? 'greater'
				: 'equal';
	},
	{
		singleNames: [
			{
				name: 'first',
				type: _Text,
			},
			{
				name: 'second',
				type: _Text,
			},
		]
	}
);
export const toLowerCase = /*#__PURE__*/ _createFunction(
	function toLowerCase(text: string) {
		return text.toLowerCase();
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
		]
	}
);
export const splitText = /*#__PURE__*/ _createFunction(
	function splitText(text: string, separator: string) {
		return text.split(separator);
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
			{
				name: 'separator',
				type: _Text,
			},
		]
	}
);
export const error = /*#__PURE__*/ _createFunction(
	function error(message: string) {
		return new Error(message);
	},
	{
		singleNames: [
			{
				name: 'message',
				type: _Text,
			},
		]
	}
);
export const parseFloat = /*#__PURE__*/ _createFunction(
	function parseFloat(textNumber: string) {
		// +'' und +'  ' sind in JavaScript 0, leerer Text ist aber keine Zahl
		if (textNumber.trim() === '') {
			return new Error('Invalid number.');
		}
		const result = +textNumber;
		if (Number.isNaN(result)) {
			return new Error('Invalid number.');
		}
		return result;
	},
	{
		singleNames: [
			{
				name: 'textNumber',
				type: _Text,
			},
		]
	}
);
// Ganze Zahl im Dezimalformat: optionales Minus, dann nur Ziffern, ohne Leerzeichen
const integerTextPattern = /^-?[0-9]+$/;
export const parseInteger = /*#__PURE__*/ _createFunction(
	function parseInteger(text: string): RuntimeInteger | Error {
		if (!integerTextPattern.test(text)) {
			return new Error('Invalid integer.');
		}
		// Bis 15 Zeichen sind es höchstens 15 Ziffern, der Wert ist kleiner als 10^15 < 2^53: Number ist exakt (+ 0: -0 wird 0)
		if (text.length <= 15) {
			return Number(text) + 0;
		}
		// Bis 17 Zeichen (2^53 - 1 hat 16 Ziffern, dazu das Minus) kann der Wert noch sicher sein. Bis 2^53 - 1 ist Number
		// exakt, ein größerer Wert rundet auf mindestens 2^53 und ist damit nicht sicher: isSafeInteger trennt die Fälle exakt.
		if (text.length <= 17) {
			const value = Number(text);
			if (Number.isSafeInteger(value)) {
				return value + 0;
			}
			// jenseits des sicheren Bereichs ist bigint die kanonische Darstellung
			return BigInt(text);
		}
		// Länger ist der Wert nur mit führenden Nullen sicher: Number zuerst zu versuchen kostete jeden großen Wert doppelt
		return _toCanonicalInteger(BigInt(text));
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
		]
	}
);
export const parseJson = /*#__PURE__*/ _createFunction(
	_parseJson,
	{
		singleNames: [
			{
				name: 'json',
				type: _Text,
			},
		]
	}
);
export const toJson = /*#__PURE__*/ _createFunction(
	_toJson,
	{
		singleNames: [
			{
				name: 'value',
				// TODO JsonValue
				type: Any,
			},
		]
	}
);
export const parseRegex = /*#__PURE__*/ _createFunction(
	function parseRegex(text: string): RegExp | Error {
		try {
			return new RegExp(text);
		}
		catch (error) {
			return error as Error;
		}
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
		]
	}
);
export const escapeRegex = /*#__PURE__*/ _createFunction(
	function escapeRegex(text: string): RegExp {
		return new RegExp(text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
		]
	}
);
export const matchRegex = /*#__PURE__*/ _createFunction(
	function matchRegex(text: string, pattern: RegExp) {
		const match = text.match(pattern);
		return match
			? {
				namedCaptures: match.groups,
				unnamedCaptures: Array.from(match),
			}
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'text',
				type: _Text,
			},
			{
				name: 'pattern',
				type: _Regex,
			},
		]
	}
);
/**
 * Das Pattern eines interpolierten regex§-Literals: Jedes Teilmuster wird als (?:source) eingesetzt,
 * damit ein Quantor dahinter für das ganze Teilmuster gilt und nichts mit dem Gerüst verschmilzt.
 */
function regexSource(strings: readonly string[], patterns: readonly RegExp[]): string {
	let source = strings[0]!;
	patterns.forEach((pattern, index) => {
		source += `(?:${pattern.source})${strings[index + 1]}`;
	});
	return source;
}
/**
 * Ein interpoliertes regex§-Literal, dessen Gültigkeit der Checker bewiesen hat.
 */
export function _createRegex(strings: readonly string[], patterns: readonly RegExp[]): RegExp {
	return new RegExp(regexSource(strings, patterns));
}
/**
 * Ein interpoliertes regex§-Literal mit Teilmustern, deren Gruppen erst zur Laufzeit feststehen:
 * Doppelte Gruppennamen ergeben einen Error.
 */
export function _tryCreateRegex(strings: readonly string[], patterns: readonly RegExp[]): RegExp | Error {
	try {
		return _createRegex(strings, patterns);
	}
	catch (error) {
		return error as Error;
	}
}
//#endregion Text
//#region Date
export const addDate = /*#__PURE__*/ _createFunction(
	function addDate(
		date: Date,
		years: RuntimeInteger | undefined,
		months: RuntimeInteger | undefined,
		days: RuntimeInteger | undefined,
		hours: RuntimeInteger | undefined,
		minutes: RuntimeInteger | undefined,
		seconds: RuntimeInteger | undefined,
		milliseconds: RuntimeInteger | undefined
	) {
		return new Date(
			date.getFullYear() + Number(years ?? 0),
			date.getMonth() + Number(months ?? 0),
			date.getDate() + Number(days ?? 0),
			date.getHours() + Number(hours ?? 0),
			date.getMinutes() + Number(minutes ?? 0),
			date.getSeconds() + Number(seconds ?? 0),
			date.getMilliseconds() + Number(milliseconds ?? 0),
		);
	},
	{
		singleNames: [
			{
				name: 'date',
				type: _Date
			},
			{
				name: 'years',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'months',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'days',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'hours',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'minutes',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'seconds',
				type: /*#__PURE__*/ optionalType(Integer)
			},
			{
				name: 'milliseconds',
				type: /*#__PURE__*/ optionalType(Integer)
			},
		]
	}
);
export const currentDate = /*#__PURE__*/ _createFunction(
	function currentDate() {
		return new Date();
	},
	{}
);
export const toIsoDateText = /*#__PURE__*/ _createFunction(
	function toIsoDateText(
		date: Date,
	) {
		return date.toISOString();
	},
	{
		singleNames: [
			{
				name: 'date',
				type: _Date
			},
		]
	}
);
//#endregion Date
//#region List
export const length = /*#__PURE__*/ _createFunction(
	function length(
		values: any[] | undefined,
	): number {
		if (!values) {
			return 0;
		}
		return values.length;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
		]
	}
);
export const getElement = /*#__PURE__*/ _createFunction(
	function getElement<T>(
		values: T[] | undefined,
		index: RuntimeInteger,
	): T | undefined {
		// Ein bigint-Index liegt jenseits von 2^53, also außerhalb jeder Liste
		return typeof index === 'number'
			? values?.[index - 1]
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'index',
				type: PositiveInteger
			},
		]
	}
);
export const setElement = /*#__PURE__*/ _createFunction(
	function setElement<T>(
		values: T[] | undefined,
		index: RuntimeInteger,
		value: T,
	): T[] {
		const copy = values
			? [...values]
			: [];
		copy[Number(index) - 1] = value;
		return copy;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'index',
				type: PositiveInteger
			},
			{
				name: 'value',
			},
		]
	}
);
export const map = /*#__PURE__*/ _createFunction(
	function map<T, U>(
		values: T[] | undefined,
		transform: (value: T, index: number) => U,
	): U[] | undefined {
		if (!values) {
			return;
		}
		// Schleifen statt Array-Methoden mit Index-Adapter: kein zusätzlicher Aufruf und keine Closure je
		// Aufruf, und im CPU-Profil steht der Jul-Callback direkt unter map (gilt für alle Listenfunktionen
		// hier). Jul-Listen haben keine Lücken, das Verhalten ist dasselbe.
		const mappedValues: U[] = [];
		for (let index = 0; index < values.length; index++) {
			mappedValues.push(transform(values[index]!, index + 1));
		}
		return mappedValues.length
			? mappedValues
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'transform',
				type: _Function
			},
		]
	}
);
export const filter = /*#__PURE__*/ _createFunction(
	function filter<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): T[] | undefined {
		if (!values) {
			return;
		}
		const filtered: T[] = [];
		for (let index = 0; index < values.length; index++) {
			const value = values[index]!;
			if (predicate(value, index + 1)) {
				filtered.push(value);
			}
		}
		return filtered.length
			? filtered
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const filterMap = /*#__PURE__*/ _createFunction(
	function filterMap<T, U>(
		values: T[] | undefined,
		transform: (value: T, index: number) => U | undefined,
	): U[] | undefined {
		if (!values) {
			return;
		}
		const mappedValues: U[] = [];
		for (let index = 0; index < values.length; index++) {
			const mapped = transform(values[index]!, index + 1);
			if (mapped !== undefined) {
				mappedValues.push(mapped);
			}
		}
		return mappedValues.length
			? mappedValues
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'transform',
				type: _Function
			},
		]
	}
);
export const flatten = /*#__PURE__*/ _createFunction(
	function flatten<T>(
		values: (T[] | undefined)[] | undefined,
	): T[] | undefined {
		if (!values) {
			return;
		}
		// Schleife statt flatMap: flatMap inlinet V8 nicht, es läuft über einen langsamen C++-Pfad.
		const flattened: T[] = [];
		for (let outerIndex = 0; outerIndex < values.length; outerIndex++) {
			const inner = values[outerIndex];
			if (inner !== undefined) {
				for (let index = 0; index < inner.length; index++) {
					flattened.push(inner[index]!);
				}
			}
		}
		return flattened.length
			? flattened
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(/*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))))
			},
		]
	}
);
export const sort = /*#__PURE__*/ _createFunction(
	function sort<T>(
		values: T[] | undefined,
		compare: (first: T, second: T) => 'less' | 'equal' | 'greater',
	): T[] | undefined {
		if (!values) {
			return;
		}
		// Array.prototype.sort braucht einen Vergleicher, benannt für CPU-Profile
		const compareJs = (first: T, second: T): number => {
			switch (compare(first, second)) {
				case 'less':
					return -1;
				case 'greater':
					return 1;
				default:
					return 0;
			}
		};
		return [...values].sort(compareJs);
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'compare',
				type: _Function
			},
		]
	}
);
export const slice = /*#__PURE__*/ _createFunction(
	function slice<T>(
		values: T[] | undefined,
		start: RuntimeInteger,
		end: RuntimeInteger | undefined,
	): T[] | undefined {
		if (!values) {
			return;
		}
		const sliced = values.slice(
			Number(start) - 1,
			end === undefined
				? undefined
				: Number(end)
		);
		return sliced.length ? sliced : undefined;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'start',
				type: Integer
			},
			{
				name: 'end',
				type: /*#__PURE__*/ optionalType(Integer)
			},
		]
	}
);
export const range = /*#__PURE__*/ _createFunction(
	function range(start: RuntimeInteger, end: RuntimeInteger): RuntimeInteger[] | undefined {
		if (start > end) {
			return;
		}
		const values: RuntimeInteger[] = [];
		if (typeof start === 'number' && typeof end === 'number') {
			for (let value = start; value <= end; value++) {
				values.push(value);
			}
			return values;
		}
		// Grenzen jenseits des sicheren Bereichs: exakt mit bigint, jeder Wert kanonisch
		const bigEnd = _toBigInt(end);
		for (let value = _toBigInt(start); value <= bigEnd; value++) {
			values.push(_toCanonicalInteger(value));
		}
		return values;
	},
	{
		singleNames: [
			{
				name: 'start',
				type: Integer
			},
			{
				name: 'end',
				type: Integer
			},
		]
	}
);
export const findFirst =/*#__PURE__*/ _createFunction(
	function findFirst<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): T | undefined {
		if (!values) {
			return;
		}
		for (let index = 0; index < values.length; index++) {
			const value = values[index]!;
			if (predicate(value, index + 1)) {
				return value;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const findFirstIndex = /*#__PURE__*/ _createFunction(
	function findFirstIndex<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): number | undefined {
		if (!values) {
			return;
		}
		for (let index = 0; index < values.length; index++) {
			if (predicate(values[index]!, index + 1)) {
				return index + 1;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const findLast = /*#__PURE__*/ _createFunction(
	function findLast<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): T | undefined {
		if (!values) {
			return;
		}
		for (let index = values.length - 1; index >= 0; index--) {
			const value = values[index]!;
			if (predicate(value, index + 1)) {
				return value;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const findLastIndex = /*#__PURE__*/ _createFunction(
	function findLastIndex<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): number | undefined {
		if (!values) {
			return;
		}
		for (let index = values.length - 1; index >= 0; index--) {
			if (predicate(values[index]!, index + 1)) {
				return index + 1;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const lastElement = /*#__PURE__*/ _createFunction(
	function lastElement<T>(values: T[] | undefined): T | undefined {
		return values?.[values.length - 1];
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
		]
	}
);
export const forEach = /*#__PURE__*/ _createFunction(
	function forEach<T>(
		values: T[] | undefined,
		callback: (value: T, index: number) => void,
	) {
		if (!values) {
			return;
		}
		for (let index = 0; index < values.length; index++) {
			callback(values[index]!, index + 1);
		}
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'callback',
				type: _Function
			},
		]
	}
);
export const exists = /*#__PURE__*/ _createFunction(
	function exists<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): boolean {
		if (!values) {
			return false;
		}
		for (let index = 0; index < values.length; index++) {
			if (predicate(values[index]!, index + 1)) {
				return true;
			}
		}
		return false;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);

export const all = /*#__PURE__*/ _createFunction(
	function all<T>(
		values: T[] | undefined,
		predicate: (value: T, index: number) => boolean,
	): boolean {
		if (!values) {
			return true;
		}
		for (let index = 0; index < values.length; index++) {
			if (!predicate(values[index]!, index + 1)) {
				return false;
			}
		}
		return true;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const toDictionary = /*#__PURE__*/ _createFunction(
	function toDictionary(
		values: any[] | undefined,
		getKey: (value: any, index: number) => string,
		getValue: (value: any, index: number) => any,
	): RuntimeDictionary | undefined {
		if (!values) {
			return;
		}
		const dictionary: RuntimeDictionary = {};
		let position = 1;
		for (let index = 0; index < values.length; index++) {
			const oldValue = values[index];
			const key = getKey(oldValue, position);
			const newValue = getValue(oldValue, position);
			dictionary[key] = newValue;
			position++;
		}
		return dictionary;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'getKey',
				type: _Function
			},
			{
				name: 'getValue',
				type: _Function
			},
		]
	}
);
export const aggregate = /*#__PURE__*/ _createFunction(
	function aggregate<T, U>(
		values: T[] | undefined,
		_accumulatorType: unknown,
		initialValue: U,
		callback: (accumulator: U, value: T, index: number) => U,
	): U {
		if (!values) {
			return initialValue;
		}
		let accumulator = initialValue;
		for (let index = 0; index < values.length; index++) {
			accumulator = callback(accumulator, values[index]!, index + 1);
		}
		return accumulator;
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(Any))
			},
			{
				name: 'AccumulatorType',
			},
			{
				name: 'initialValue',
			},
			{
				name: 'callback',
				type: _Function
			},
		]
	}
);
//#endregion List
//#region Dictionary
export const getField = /*#__PURE__*/ _createFunction(
	function getField<T>(
		dictionary: { [key: string]: T; } | undefined,
		key: string,
	): T | undefined {
		return dictionary?.[key];
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'key',
				type: _Text
			},
		]
	}
);
export const hasField = /*#__PURE__*/ _createFunction(
	function hasField(
		dictionary: { [key: string]: unknown; } | undefined,
		key: string,
	): boolean {
		// Der eigene Schlüssel zählt, auch mit leerem Wert. Nicht über den Prototyp (toString).
		return dictionary != null
			&& Object.hasOwn(dictionary, key);
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'key',
				type: _Text
			},
		]
	}
);
export const removeField = /*#__PURE__*/ _createFunction(
	function removeField<T>(
		dictionary: { [key: string]: T; } | undefined,
		key: string,
	): { [key: string]: T; } | undefined {
		if (!dictionary) {
			return;
		}
		const newDictionary: { [key: string]: T; } = {};
		let hasField = false;
		for (const oldKey in dictionary) {
			if (oldKey !== key) {
				newDictionary[oldKey] = dictionary[oldKey]!;
				hasField = true;
			}
		}
		return hasField
			? newDictionary
			: undefined;
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'key',
				type: _Text
			},
		]
	}
);
export const setField = /*#__PURE__*/ _createFunction(
	function setField<T>(
		dictionary: { [key: string]: T; } | undefined,
		key: string,
		value: T,
	): { [key: string]: T; } {
		return {
			...dictionary,
			[key]: value,
		};
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'key',
				type: _Text
			},
			{
				name: 'value',
			},
		]
	}
);
export const toList = /*#__PURE__*/ _createFunction(
	function toList<T>(
		dictionary: { [key: string]: T; } | undefined,
	): T[] | undefined {
		if (!dictionary) {
			return;
		}
		return Object.values(dictionary);
	},
	{
		singleNames: [
			{
				name: 'values',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
		]
	}
);
export const mapDictionary = /*#__PURE__*/ _createFunction(
	function mapDictionary<T, U>(
		dictionary: { [key: string]: T; } | undefined,
		transform: (value: T, key: string) => U,
	): { [key: string]: U; } | undefined {
		if (!dictionary) {
			return;
		}
		const mappedDictionary: { [key: string]: U; } = {};
		for (const key in dictionary) {
			mappedDictionary[key] = transform(dictionary[key]!, key);
		}
		return mappedDictionary;
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'transform',
				type: _Function
			},
		]
	}
);
export const findField = /*#__PURE__*/ _createFunction(
	function findField<T>(
		dictionary: { [key: string]: T; } | undefined,
		predicate: (value: T, key: string) => boolean,
	): T | undefined {
		if (!dictionary) {
			return;
		}
		for (const key in dictionary) {
			const value = dictionary[key]!;
			if (predicate(value, key)) {
				return value;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
export const findKey = /*#__PURE__*/ _createFunction(
	function findKey<T>(
		dictionary: { [key: string]: T; } | undefined,
		predicate: (value: T, key: string) => boolean,
	): string | undefined {
		if (!dictionary) {
			return;
		}
		for (const key in dictionary) {
			if (predicate(dictionary[key]!, key)) {
				return key;
			}
		}
		return;
	},
	{
		singleNames: [
			{
				name: 'dictionary',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(Any))
			},
			{
				name: 'predicate',
				type: _Function
			},
		]
	}
);
//#endregion Dictionary
//#region Stream
//#region helper
type Listener<T> = (value: T) => void;

class StreamClass<T> {
	constructor(
		/**
		 * Aktualisiert diesen Stream und alle Dependencies und benachrichtigt Subscriber.
		 */
		public readonly getValue: () => T,
	) {
		this.getValue = getValue;
	}

	/**
	 * Bei Quell-Streams (z.B. mit interval$ oder create$) wird immer sofort ein Startwert mit push eingetragen.
	 * 
	 * Falls abgeleiteter Stream (createDerived$, map$, combine$, etc):
	 * lastValue wird lazy gesetzt.
	 * Wenn getValue noch nicht aufgerufen wurde, dann ist lastValue noch null.
	 */
	lastValue: T | null = null;
	lastProcessId?: number;
	completed: boolean = false;
	listeners: Listener<T>[] = [];
	onCompletedListeners: (() => void)[] = [];

	push(value: T, processId: number): void {
		if (processId === this.lastProcessId) {
			return;
		}
		if (isDeepEqual(value, this.lastValue)) {
			return;
		}
		if (this.completed) {
			throw new Error('Can not push to completed stream.');
		}
		this.lastValue = value;
		this.lastProcessId = processId;
		// Über eine Kopie, denn ein Listener kann sich währenddessen abmelden: das splice in
		// unsubscribe würde sonst den nächsten Listener überspringen lassen.
		[...this.listeners].forEach(listener => listener(value));
	}
	/**
	 * Gibt einen unsubscribe callback zurück.
	 * Wertet den listener beim subscriben sofort aus, wenn evaluateOnSubscribe = true.
	 */
	subscribe(listener: Listener<T>, evaluateOnSubscribe: boolean = true): () => void {
		if (evaluateOnSubscribe) {
			listener(this.getValue());
		}
		if (this.completed) {
			return () => { };
		}
		this.listeners.push(listener);
		return () => {
			if (this.completed) {
				return;
			}
			const index = this.listeners.indexOf(listener);
			if (index === -1) {
				throw new Error('Can not unsubscribe listener, because listener was not subscribed.');
			}
			this.listeners.splice(index, 1);
		};
	}
	complete(): void {
		if (this.completed) {
			return;
		}
		this.completed = true;
		// dispose listeners
		this.listeners = [];
		this.onCompletedListeners.forEach(onCompletedListener => {
			onCompletedListener();
		});
		this.onCompletedListeners = [];
	}
	/**
	 * Wenn der Stream schon completed ist wird der callback sofort aufgerufen.
	 */
	onCompleted(callback: () => void): void {
		if (this.completed) {
			callback();
		}
		else {
			this.onCompletedListeners.push(callback);
		}
	}
}
/**
 * Für die Ausgabe von Werten in test-runtime.ts.
 */
export { StreamClass as _StreamClass };

//#region create

function _create$<T>(initialValue: T): StreamClass<T> {
	const stream$: StreamClass<T> = new StreamClass(
		() =>
			stream$.lastValue as T,
	);
	stream$.push(initialValue, processId);
	return stream$;
}

function _completed$<T>(value: T): StreamClass<T> {
	const $ = _create$(value);
	$.complete();
	return $;
}

type HttpResponseType =
	| 'blob'
	| 'text'
	;

/**
 * Der Timeout gilt für die ganze Anfrage einschließlich des Lesens der Antwort. Er ist Pflicht,
 * damit der Stream sicher endet, auch wenn der Server nie antwortet.
 */
function httpRequest$(
	url: string,
	method: string,
	timeoutMs: number,
	headers: { [key: string]: string; } | undefined,
	body: any,
	responseType: HttpResponseType,
): StreamClass<undefined | string | Blob | Error> {
	const abortController = new AbortController();
	const response$ = _create$<undefined | string | Blob | Error>(undefined);
	const timeoutId = setTimeout(() => {
		abortController.abort(new Error(`Timeout after ${timeoutMs} ms`));
	}, timeoutMs);
	response$.onCompleted(() => {
		clearTimeout(timeoutId);
		abortController.abort();
	});
	fetch(url, {
		method: method,
		headers: headers ?? undefined,
		body: body,
		signal: abortController.signal,
	}).then<string | Blob>(response => {
		if (response.ok) {
			switch (responseType) {
				case 'text':
					return response.text();
				case 'blob':
					return response.blob();
				default: {
					const assertNever: never = responseType;
					throw new Error(`Unexpected HttpResponseType ${assertNever}`);
				}
			}
		}
		else {
			// TODO improve error handling: return error response body (text)
			// return response.text();
			throw new Error(response.statusText);
		}
	}).then(responseText => {
		processId++;
		response$.push(responseText, processId);
	}).catch(error => {
		processId++;
		response$.push(error, processId);
	}).finally(() => {
		response$.complete();
	});
	return response$;
}

/**
 * Startwert undefined (Empty), nach delayMs einmal value, dann beendet. Wird der Stream vorher
 * beendet, wird der Timeout gelöscht und nichts mehr gepusht.
 */
function _delay$<T>(delayMs: number, value: T): StreamClass<T | undefined> {
	const delayed$ = _create$<T | undefined>(undefined);
	const timeoutId = setTimeout(() => {
		processId++;
		delayed$.push(value, processId);
		delayed$.complete();
	}, delayMs);
	delayed$.onCompleted(() => {
		clearTimeout(timeoutId);
	});
	return delayed$;
}

/**
 * Startwert 0, nach jedem Intervall von delayMs die Anzahl der vergangenen Intervalle. Mit count
 * nach count Intervallen beendet, bei 0 sofort. Beendet wird das Intervall gelöscht.
 */
function _interval$(delayMs: number, count?: RuntimeInteger): StreamClass<number> {
	const interval$ = _create$(0);
	if (count === 0) {
		interval$.complete();
		return interval$;
	}
	const intervalId = setInterval(() => {
		processId++;
		const elapsed = interval$.lastValue! + 1;
		interval$.push(elapsed, processId);
		if (elapsed === count) {
			interval$.complete();
		}
	}, delayMs);
	interval$.onCompleted(() => {
		clearInterval(intervalId);
	});
	return interval$;
}

//#endregion create

//#region transform

function createDerived$<T>(getValue: () => T): StreamClass<T> {
	const derived$: StreamClass<T> = new StreamClass(
		() => {
			if (processId === derived$.lastProcessId
				|| derived$.completed) {
				return derived$.lastValue!;
			}
			return getValue();
		},
	);
	return derived$;
}

function _map$<TSource, TTarget>(
	source$: StreamClass<TSource>,
	mapFunction: (value: TSource) => TTarget,
): StreamClass<TTarget> {
	let lastSourceValue: TSource | null = null;
	const mapped$: StreamClass<TTarget> = createDerived$(
		() => {
			const currentSourceValue = source$.getValue();
			if (isDeepEqual(currentSourceValue, lastSourceValue)) {
				mapped$.lastProcessId = processId;
				return mapped$.lastValue!;
			}
			const currentMappedValue = mapFunction(currentSourceValue);
			lastSourceValue = currentSourceValue;
			mapped$.push(currentMappedValue, processId);
			return currentMappedValue;
		},
	);
	const unsubscribe = source$.subscribe(sourceValue => {
		mapped$.getValue();
	});
	mapped$.onCompleted(() => {
		unsubscribe();
	});
	source$.onCompleted(() => {
		mapped$.complete();
	});
	return mapped$;
}

function _combine$<T>(
	...source$s: StreamClass<T>[]
): StreamClass<T[]> {
	const combined$: StreamClass<T[]> = createDerived$(
		() => {
			const lastValues = combined$.lastValue!;
			const currentValues = source$s.map(source$ =>
				source$.getValue());
			if (isDeepEqual(currentValues, lastValues)) {
				combined$.lastProcessId = processId;
				return lastValues;
			}
			combined$.push(currentValues, processId);
			return currentValues;
		},
	);
	const unsubscribes = source$s.map((source$, index) => {
		source$.onCompleted(() => {
			// combined ist complete, wenn alle Sources complete sind.
			if (source$s.every(source$ => source$.completed)) {
				combined$.complete();
			}
		});
		return source$.subscribe(value => {
			combined$.getValue();
		});
	});
	combined$.onCompleted(() => {
		unsubscribes.forEach((unsubscribe, index) => {
			unsubscribe();
		});
	});
	if (!source$s.length) {
		// Ohne Sources sind alle Sources von Anfang an complete. Vorher den Wert berechnen, ein
		// completed Stream liefert nur noch seinen letzten Wert.
		combined$.getValue();
		combined$.complete();
	}
	return combined$;
}

function _take$<T>(source$: StreamClass<T>, count: RuntimeInteger): StreamClass<T> {
	let counter = 0;
	const mapped$ = _create$<T>(source$.lastValue!);
	const unsubscribe = source$.subscribe(
		(value) => {
			mapped$.push(value, processId);
			counter++;
			if (counter === count) {
				unsubscribe();
				mapped$.complete();
			}
		},
		false);
	source$.onCompleted(() => {
		mapped$.complete();
	});
	return mapped$;
}

function _takeUntil$<T>(source$: StreamClass<T>, notifier$: StreamClass<any>): StreamClass<T> {
	const mapped$ = _map$(source$, x => x);
	const unsubscribeNotifier = notifier$.subscribe(
		() => {
			mapped$.complete();
		},
		false);
	notifier$.onCompleted(() => {
		mapped$.complete();
	});
	mapped$.onCompleted(() => {
		unsubscribeNotifier();
	});
	return mapped$;
}

function flatMerge$<T>(source$$: StreamClass<StreamClass<T>>): StreamClass<T> {
	const inner$s: StreamClass<T>[] = [];
	const unsubscribeInners: (() => void)[] = [];
	const flat$: StreamClass<T> = createDerived$(
		() => {
			const lastValue = flat$.lastValue!;
			const currentValue = source$$.getValue().getValue();
			if (isDeepEqual(currentValue, lastValue)) {
				flat$.lastProcessId = processId;
				return lastValue;
			}
			flat$.push(currentValue, processId);
			return currentValue;
		},
	);
	const unsubscribeOuter = source$$.subscribe(source$ => {
		inner$s.push(source$);
		const unsubscribeInner = source$.subscribe(value => {
			flat$.getValue();
		});
		unsubscribeInners.push(unsubscribeInner);
	});
	flat$.onCompleted(() => {
		unsubscribeOuter();
		unsubscribeInners.forEach(unsubscribeInner => {
			unsubscribeInner();
		});
	});
	// flat ist complete, wenn outerSource und alle innerSources complete sind
	source$$.onCompleted(() => {
		inner$s.forEach(inner$ => {
			inner$.onCompleted(() => {
				if (inner$s.every(source$ => source$.completed)) {
					flat$.complete();
				}
			});
		});
	});
	return flat$;
}

function flatSwitch$<T>(source$$: StreamClass<StreamClass<T>>): StreamClass<T> {
	let unsubscribeInner: () => void;
	const flat$: StreamClass<T> = createDerived$(
		() => {
			const lastValue = flat$.lastValue!;
			const currentValue = source$$.getValue().getValue();
			if (isDeepEqual(currentValue, lastValue)) {
				flat$.lastProcessId = processId;
				return lastValue;
			}
			flat$.push(currentValue, processId);
			return currentValue;
		},
	);
	const unsubscribeOuter = source$$.subscribe(source$ => {
		unsubscribeInner?.();
		unsubscribeInner = source$.subscribe(value => {
			flat$.getValue();
		});
	});
	flat$.onCompleted(() => {
		unsubscribeOuter();
		unsubscribeInner?.();
	});
	// flat ist complete, wenn outerSource und die aktuelle innerSource complete sind
	source$$.onCompleted(() => {
		source$$.getValue().onCompleted(() => {
			flat$.complete();
		});
	});
	return flat$;
}

function flatMap$<T, U>(
	source$: StreamClass<T>,
	transform$: (value: T) => StreamClass<U>,
	merge: boolean,
): StreamClass<U> {
	const mapped$ = _map$(
		source$,
		transform$,
	);
	if (merge) {
		return flatMerge$(mapped$);
	}
	else {
		return flatSwitch$(mapped$);
	}
}

// TODO testen
function accumulate$<TSource, TAccumulated>(
	source$: StreamClass<TSource>,
	initialAccumulator: TAccumulated,
	accumulate: (previousAccumulator: TAccumulated, value: TSource) => TAccumulated,
): StreamClass<TAccumulated> {
	const mapped$ = _map$(
		source$,
		value => {
			const newAccumulator = accumulate(
				mapped$.lastValue === null
					? initialAccumulator
					: mapped$.lastValue,
				value);
			return newAccumulator;
		},
	);
	return mapped$;
}

function retry$<T>(
	method$: () => StreamClass<T | Error>,
	maxAttempts: number,
	currentAttempt: number = 1,
): StreamClass<T | Error> {
	if (currentAttempt === maxAttempts) {
		return method$();
	}
	const withRetry$$ = _map$(
		method$(),
		result => {
			if (result instanceof Error) {
				console.log('Error! Retrying... Attempt:', currentAttempt, 'process:', processId);
				return retry$(method$, maxAttempts, currentAttempt + 1);
			}
			return _completed$<T | Error>(result);
		},
	);
	return flatSwitch$(withRetry$$);
};

//#endregion transform
//#endregion helper
//#region core
export const complete = /*#__PURE__*/ _createFunction(
	function complete(stream$: StreamClass<any>): undefined {
		stream$.complete();
	},
	{
		singleNames: [
			{
				name: 'stream$',
				type: _StreamType
			},
		]
	}
);
export const push = /*#__PURE__*/ _createFunction(
	function push(stream$: StreamClass<any>, value: any) {
		processId++;
		stream$.push(value, processId);
	},
	{
		singleNames: [
			{
				name: 'stream$',
				type: _StreamType
			},
			{
				name: 'value',
			},
		]
	}
);
export const subscribe = /*#__PURE__*/ _createFunction(
	function subscribe<T>(stream$: StreamClass<T>, listener: Listener<T>) {
		return stream$.subscribe(listener);
	},
	{
		singleNames: [
			{
				name: 'stream$',
				type: _StreamType
			},
			{
				name: 'listener',
				type: _Function
			},
		]
	}
);
export const getCurrentValue = /*#__PURE__*/ _createFunction(
	function getCurrentValue<T>(stream$: StreamClass<T>): T {
		return stream$.getValue();
	},
	{
		singleNames: [
			{
				name: 'stream$',
				type: _StreamType
			},
		]
	}
);
//#endregion core
//#region create
export const create$ = /*#__PURE__*/ _createFunction(
	function create$(ValueType: any, initialValue: any) {
		return _create$(initialValue);
	},
	{
		singleNames: [
			{
				name: 'ValueType',
				type: Type
			},
			{
				name: 'initialValue',
			},
		]
	}
);
export const completed$ = /*#__PURE__*/ _createFunction(
	_completed$,
	{
		singleNames: [
			{
				name: 'initialValue',
			},
		]
	}
);
export const httpTextRequest$ = /*#__PURE__*/ _createFunction(
	function httpTextRequest$(
		url: string,
		method: string,
		timeoutMs: number,
		headers: { [key: string]: string; } | undefined,
		body: any,
	) {
		return httpRequest$(url, method, timeoutMs, headers, body, 'text');
	},
	{
		singleNames: [
			{
				name: 'url',
				type: _Text
			},
			{
				name: 'method',
				type: _Text
			},
			{
				name: 'timeoutMs',
				type: Float
			},
			{
				name: 'headers',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(_Text))
			},
			{
				name: 'body',
			},
		]
	}
);
export const httpBlobRequest$ = /*#__PURE__*/ _createFunction(
	function httpBlobRequest$(
		url: string,
		method: string,
		timeoutMs: number,
		headers: { [key: string]: string; } | undefined,
		body: any,
	) {
		return httpRequest$(url, method, timeoutMs, headers, body, 'blob');
	},
	{
		singleNames: [
			{
				name: 'url',
				type: _Text
			},
			{
				name: 'method',
				type: _Text
			},
			{
				name: 'timeoutMs',
				type: Float
			},
			{
				name: 'headers',
				type: /*#__PURE__*/ optionalType(/*#__PURE__*/ Dictionary(_Text))
			},
			{
				name: 'body',
			},
		]
	}
);
export const interval$ = /*#__PURE__*/ _createFunction(
	_interval$,
	{
		singleNames: [
			{
				name: 'delayMs',
				type: Float
			},
			{
				name: 'count',
				type: /*#__PURE__*/ optionalType(Integer)
			},
		]
	}
);
export const delay$ = /*#__PURE__*/ _createFunction(
	_delay$,
	{
		singleNames: [
			{
				name: 'delayMs',
				type: Float
			},
			{
				name: 'value',
			},
		]
	}
);
//#endregion create
//#region transform
export const map$ = /*#__PURE__*/ _createFunction(
	function map$<T, U>(source$: StreamClass<T>, transform$: (value: T) => U) {
		return _map$(source$, transform$);
	},
	{
		singleNames: [
			{
				name: 'source$',
				type: _StreamType
			},
			{
				name: 'transform$',
				type: _Function
			}
		]
	}
);
export const flatMergeMap$ = /*#__PURE__*/ _createFunction(
	function flatMergeMap$<T, U>(source$: StreamClass<T>, transform$: (value: T) => StreamClass<U>) {
		return flatMap$(source$, transform$, true);
	},
	{
		singleNames: [
			{
				name: 'source$',
				type: _StreamType
			},
			{
				name: 'transform$',
				type: _Function
			}
		]
	}
);
export const flatSwitchMap$ = /*#__PURE__*/ _createFunction(
	function flatSwitchMap$<T, U>(source$: StreamClass<T>, transform$: (value: T) => StreamClass<U>) {
		return flatMap$(source$, transform$, false);
	},
	{
		singleNames: [
			{
				name: 'source$',
				type: _StreamType
			},
			{
				name: 'transform$',
				type: _Function
			}
		]
	}
);
export const combine$ = /*#__PURE__*/ _createFunction(
	_combine$,
	{
		rest: {
			type: /*#__PURE__*/ optionalType(/*#__PURE__*/ List(_StreamType))
		}
	}
);
export const take$ = /*#__PURE__*/ _createFunction(
	_take$,
	{
		singleNames: [
			{
				name: 'source$',
				type: _StreamType
			},
			{
				name: 'count',
				type: NonZeroInteger
			}
		]
	}
);
export const takeUntil$ = /*#__PURE__*/ _createFunction(
	_takeUntil$,
	{
		singleNames: [
			{
				name: 'source$',
				type: _StreamType
			},
			{
				name: 'notifier$',
				type: _StreamType
			}
		]
	}
);
//#endregion transform
//#endregion Stream
//#region Utility
export const log = /*#__PURE__*/ _createFunction(
	function log(...args: any[]) {
		console.log(...args);
	},
	{
		rest: {}
	}
);
export const repeat = /*#__PURE__*/ _createFunction(
	function repeat(
		count: RuntimeInteger,
		iteratee: (index: number) => void,
	) {
		for (let index = 1; index <= Number(count); index++) {
			iteratee(index);
		}
	},
	{
		singleNames: [
			{
				name: 'count',
				type: Integer
			},
			{
				name: 'iteratee',
				type: _Function
			},
		]
	}
);
export const runJs = /*#__PURE__*/ _createFunction(
	// Indirektes eval, läuft im globalen Scope. Eine eigene Funktion statt eval selbst, sonst hinge
	// _createFunction die params an das globale eval. Über globalThis statt als Bezeichner: Ein
	// Bezeichner eval könnte ein direktes eval sein, ein Minimizer ließe dann im ganzen Bundle jede
	// unbenutzte Definition stehen.
	function runJs(js: string) {
		return globalThis.eval(js);
	},
	{
		singleNames: [{
			name: 'js',
			type: _Text
		}]
	}
);
// TODO dynamische imports erlauben??
// export const _import = _createFunction(require, {
// 	singleNames: [{
// 		name: 'path',
// 		type: (x) => typeof x === 'string'
// 	}]
// });
//#endregion Utility
//#endregion Functions
//#endregion builtins