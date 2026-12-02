import { extname, join } from '../path-util.js';
import * as runtime from '../runtime/runtime.js';
import { constantValueToType, resetFoldBudget, typeToConstantValue, tryBuildCallable } from './constant-folding.js';
import {
	BracketedExpression,
	CompileTimeDictionary,
	CompileTimeDictionaryLiteralType,
	CompileTimeFields,
	CompileTimeFunctionType,
	CompileTimeLengthOfType,
	CompileTimeType,
	createCompileTimeConcatType,
	createCompileTimeComplementType,
	createCompileTimeDictionaryLiteralType,
	createCompileTimeDictionaryType,
	createCompileTimeFunctionType,
	createCompileTimeBoundType,
	createCompileTimeListType,
	getPathLengthTerm,
	createCompileTimeIndexRangeType,
	createCompileTimeStreamType,
	createCompileTimeTupleType,
	createCompileTimeTypeOfType,
	createCompileTimeValueAsType,
	createNestedReference,
	ConditionalTypeBranch,
	createParameterReference,
	createParametersType,
	ParsedExpressions2,
	ParsedFile,
	ParseDictionaryField,
	ParseExpression,
	ParseDictionaryLiteral,
	ParseDestructuringField,
	ParseDictionaryTypeField,
	ParseFunctionCall,
	ParseFunctionLiteral,
	ParseFunctionTypeLiteral,
	ParseListLiteral,
	ParseParameterField,
	ParseParameterFields,
	ParseTextLiteral,
	ParseSpreadValueExpression,
	ParseValueExpression,
	ParseBranching,
	ParseReference,
	PredicateContract,
	PredicateFacts,
	Purity,
	SimpleExpression,
	SymbolDefinition,
	DefinitionExpression,
	SymbolTable,
	Name,
	TextToken,
	TypedExpression,
	TypeInfo,
	ParseExpressionBase,
	PositionedExpression,
	CompileTimeAliasType,
	createCompileTimeAliasType,
	forEachChild,
	forEachChildType,
	NestedReferenceType,
	builtinAny,
	builtinInvalid,
	discardName,
	builtinBlob,
	builtinEmpty,
	builtinBoolean,
	builtinInteger,
	builtinText,
	builtinFloat,
	builtinDate,
	builtinError,
	builtinRegex,
	createRegexType,
	builtinType,
	createBooleanLiteral,
	createIntegerLiteral,
	createFloatLiteral,
	createTextLiteral,
	FunctionIdentity,
	createFunctionIdentity,
	getFunctionTypeFacts,
	copyFunctionType,
	getOwnField,
	getOwnLiteralField,
	toRequiredFields,
} from '../syntax-tree.js';
import { Extension, NonEmptyArray, elementsEqual, escapeReservedJsVariableName, forEach, isDefined, isNonEmpty, isTestFilePath, last, mapDictionary } from '../util.js';
import { coreLibFileName, getPathFromImport, isCoreLibPath, isImportFunctionCall, isTopLevelImport, parseCode } from '../parser/parser.js';
import { CompilerError, ErrorCode, Positioned } from '../compiler-errors.js';
import { getCheckedEscapableName, getAssertCallArguments, getExportedSymbols, getJunction, getTestCallArguments, getNameFromValue, getTestName, isInsideFunctionLiteral } from '../parser/parser-utils.js';
import { FieldSymbolLocation, getFieldSymbolsFromDictionaryType, ReferenceIndex, ReferenceLocation, resolveCanonicalSymbol, resolveImportBinding } from './reference-index.js';
import { collectCompletedNames, collectCompletedNamesByBody, reportStreamsWithoutEnd } from './stream-lifetime.js';
import { applyIgnoreComments } from '../parser/comment-directives.js';
import { checkerStats } from './checker-stats.js';
import { analyzeRegex, InvalidInterpolationReason, RegexPart } from './regex-analysis.js';
import { CheckResult, createCheckResult, getAliasSymbolType, getDeclaredSignature, getExpectedType, getFunctionRef, getSymbolTypeInfo, getSymbolUse, getTypeInfo, markSymbolUsed, setCalledFunctionType, setCalledParameterNames, setDeclaredSignature, setExpectedType, setFunctionRef, setSymbolTypeInfo, setTypeInfo } from './check-result.js';
import {
	applyBranchHead,
	createBranchCoverage,
	getBranchHead,
	getBranchHeadOfFunction,
	isCoverageExhausted,
	isCoverageProvablyExhausted,
	mayNarrowAt,
	narrowArgumentType,
} from './branch-coverage.js';
import { getBranchDispatchOrFallback, hasExactHead } from './branch-dispatch.js';
import {
	addFromTypes,
	subtractFromTypes,
	canHaveFields,
	concatFromTypes,
	createConditionalType,
	createNormalizedIntersectionType,
	createNormalizedUnionType,
	dereferenceArgumentTypesNested,
	dereferenceIndexFromObject,
	dereferenceNameFromObject,
	dereferenceNestedKeyFromObject,
	getParameterUpperBound,
	getAllArgTypes,
	getArgumentsAssignability,
	getElementTypeAtIndex,
	getLengthFromType,
	getKeyOfFromType,
	withValueTerm,
	hasTermChoice,
	eraseValueTerms,
	getNamedAccess,
	hasKnownFields,
	hasKnownLength,
	isDictionaryLiteralType,
	isDictionaryType,
	isFunctionType,
	createUnnamedParametersType,
	isParametersType,
	isSubtypeOf,
	isUnnamedParameters,
	isTupleType,
	isTypeAssignable,
	isTypeAssignableForPredicateFunction,
	isTypePropertyOfValue,
	isUnionType,
	getLookupType,
	isDeferredType,
	mapElementsFromTypes,
	resolveAlias,
	resolvePlaceholders,
	setErrorFieldsType,
	splitReceiver,
	spreadDictionaryTypes,
	typeEquals,
	typeErrorToString,
	typePropertyAccess,
	typeToString,
	valueFieldAccess,
	valueOf,
	withElementAtFromTypes,
	type TypeAssignability,
} from './type-algebra.js';

export type ParsedDocuments = { [filePath: string]: ParsedFile; };

/**
 * Trägt einen Feldnamen als Referenz auf die Felddeklaration(en) seines Quelltyps ein.
 * Zeigt der Quelltyp auf keine Deklaration (z.B. Any oder ein rein berechneter Typ), gibt es nichts
 * einzutragen - der Feldname bleibt dann ohne Identität, statt über den blossen Namen zu raten.
 */
function recordFieldReference(
	nestedKey: Name | ParseTextLiteral,
	sourceType: CompileTimeType | undefined,
	referenceIndex: ReferenceIndex,
	filePath: string,
): void {
	const fieldName = getCheckedEscapableName(nestedKey);
	if (!fieldName || !sourceType) {
		return;
	}
	getDeclaredFieldSymbols(sourceType, fieldName).forEach(fieldSymbol => {
		referenceIndex.recordReference(fieldSymbol.symbol, fieldSymbol.filePath, toReferenceLocation(nestedKey, filePath));
	});
}

/**
 * Die Felddeklarationen, auf die ein Feldname in sourceType zeigt, ohne builtins.
 */
function getDeclaredFieldSymbols(sourceType: CompileTimeType, fieldName: string): FieldSymbolLocation[] {
	const fieldSymbols = getFieldSymbolsFromDictionaryType(sourceType, fieldName);
	if (!fieldSymbols.length) {
		getFieldSymbolsFromDictionaryType(resolvePlaceholders(sourceType), fieldName, fieldSymbols);
	}
	return fieldSymbols.filter(fieldSymbol => fieldSymbol.filePath !== '');
}

function toReferenceLocation(position: Positioned, filePath: string): ReferenceLocation {
	return {
		filePath: filePath,
		startRowIndex: position.startRowIndex,
		startColumnIndex: position.startColumnIndex,
		endRowIndex: position.endRowIndex,
		endColumnIndex: position.endColumnIndex,
	};
}

/**
 * Destructuring eines Dictionary-Werts: Das Feld-Token (source beim Alias, sonst name) ist eine
 * Referenz auf das Feld des Werttyps. Ohne Alias ist der lokale Name das Feld selbst, wie beim
 * Import. Er wird deshalb mit den Typfeldern verknüpft, damit seine Verwendungen zu ihnen gehören.
 * Ist das Feld des Werttyps selbst ein Literalfeld mit erwartetem Typ (a: MyType = [...]), sind
 * dessen Typfelder gemeint.
 */
function recordDestructuringFieldReferences(
	field: ParseDestructuringField,
	valueType: CompileTimeType,
	localSymbol: SymbolDefinition | undefined,
	referenceIndex: ReferenceIndex,
	filePath: string,
): void {
	const fieldToken = field.source ?? field.name;
	getDeclaredFieldSymbols(valueType, fieldToken.name).forEach(valueField => {
		referenceIndex.recordReference(valueField.symbol, valueField.filePath, toReferenceLocation(fieldToken, filePath));
		if (field.source || !localSymbol) {
			return;
		}
		const typeFields = referenceIndex.getRelatedTypeFields(valueField.symbol, valueField.filePath);
		(typeFields.length ? typeFields : [valueField]).forEach(typeField => {
			referenceIndex.recordRelatedSymbol(typeField, { symbol: localSymbol, filePath: filePath });
		});
	});
}

/**
 * Trägt die Feldnamen eines Dictionary-Literals als Referenzen auf die Felder seines erwarteten
 * Typs ein und verknüpft die Feldsymbole des Literals mit ihnen. Über die Verknüpfung findet sich
 * auch ein späterer Zugriff auf das Literalfeld (a/name). Bei einer Union zählen die Zweige, die
 * nach dem Aussortieren übrig bleiben, und zwar alle davon.
 */
function recordContextualFieldReferences(
	checkResult: CheckResult,
	dictionary: ParseDictionaryLiteral,
	fieldTypes: CompileTimeDictionary,
	referenceIndex: ReferenceIndex,
	filePath: string,
): void {
	const expectedType = narrowExpectedTypeByFields(getExpectedType(checkResult, dictionary), fieldTypes, getWrittenFieldNames(dictionary));
	if (!expectedType) {
		return;
	}
	dictionary.fields.forEach(field => {
		if (field.type !== 'singleDictionaryField') {
			return;
		}
		const fieldName = getCheckedEscapableName(field.name);
		const literalFieldSymbol = fieldName === undefined
			? undefined
			: dictionary.symbols[fieldName];
		if (!fieldName || !literalFieldSymbol) {
			return;
		}
		getDeclaredFieldSymbols(expectedType, fieldName).forEach(typeField => {
			referenceIndex.recordReference(typeField.symbol, typeField.filePath, toReferenceLocation(field.name, filePath));
			referenceIndex.recordRelatedSymbol(typeField, { symbol: literalFieldSymbol, filePath: filePath });
		});
	});
}

/**
 * Die Verweise auf Parameter je Funktion (getParameterProjections), einmal gesammelt statt je Aufruf.
 * Muss vor der core-lib Initialisierung stehen, die den Checker bereits benutzt.
 */
const parameterProjectionsCache = new WeakMap<CompileTimeFunctionType, ParameterProjection[]>();

/**
 * Schutz gegen Zyklen über Aliase und verschachtelte Typen in classifyTypeness. Echte Typen sind
 * nie annähernd so tief.
 */
const maxTypenessDepth = 50;

/**
 * Kombinieren auf derselben Ebene, statt eine Datenebene hinzuzufügen - siehe
 * findUnproductiveSelfReference.
 */
const typeCombinatorNames = ['Or', 'And', 'Not', 'TypeOf', 'Greater'];
/**
 * Typfunktionen, deren Ergebnis ungültig ist, wenn einer ihrer Operanden schon als Fehler gemeldet
 * ist. And, Or, Not und TypeOf folgen dem über die Normalisierung bzw. ihren eigenen Zweig.
 */
const invalidAbsorbingTypeFunctionNames = ['ElementAt', 'LengthOf', 'KeyOf', 'WithElementAt', 'IndexRange', 'MapElements', 'Concat', 'Add', 'Subtract', 'GreaterInteger', 'LessInteger', 'GreaterFloat'];
/**
 * Builtins, die wie ein Keyword nur direkt aufgerufen werden dürfen, mit dem Fehlercode für eine
 * andere Verwendung. import fehlt, es meldet JUL3140 schon im Parser.
 */
const directCallOnlyBuiltins = new Map<string, ErrorCode>([
	['test', ErrorCode.testNotCalled],
	['assume', ErrorCode.assumeNotCalled],
	['assert', ErrorCode.assertNotCalled],
]);

/**
 * Stream(ValueType) und FiniteStream(ValueType): dieselbe Typfunktion, nur das Merkmal finite
 * unterscheidet sie.
 */
function createStreamTypeFunction(finite: boolean): CompileTimeFunctionType {
	const parameterReference = createParameterReference('ValueType', 0);
	const functionType = createCompileTimeFunctionType(
		createParametersType([{
			name: 'ValueType',
			type: builtinType,
		}]),
		createCompileTimeTypeOfType(createCompileTimeStreamType(createCompileTimeValueAsType(parameterReference), finite)),
		'pure',
	);
	parameterReference.functionRef = functionType.identity;
	return functionType;
}

const coreBuiltInSymbolTypes: { [key: string]: CompileTimeType; } = Object.assign(Object.create(null), {
	true: createBooleanLiteral(true),
	false: createBooleanLiteral(false),
	Any: createCompileTimeTypeOfType(builtinAny),
	Type: createCompileTimeTypeOfType(builtinType),
	Empty: createCompileTimeTypeOfType(builtinEmpty),
	Boolean: createCompileTimeTypeOfType(builtinBoolean),
	Integer: createCompileTimeTypeOfType(builtinInteger),
	Float: createCompileTimeTypeOfType(builtinFloat),
	Text: createCompileTimeTypeOfType(builtinText),
	Date: createCompileTimeTypeOfType(builtinDate),
	Blob: createCompileTimeTypeOfType(builtinBlob),
	Error: createCompileTimeTypeOfType(builtinError),
	Regex: createCompileTimeTypeOfType(builtinRegex),
	List: (() => {
		const parameterReference = createParameterReference('ElementType', 0);
		const functionType = createCompileTimeFunctionType(
			createParametersType([{
				name: 'ElementType',
				type: builtinType,
			}]),
			// Das Argument ist ein Typwert, gemeint ist der Typ, den er beschreibt.
			createCompileTimeTypeOfType(createCompileTimeListType(createCompileTimeValueAsType(parameterReference))),
			'pure',
		);
		parameterReference.functionRef = functionType.identity;
		return functionType;
	})(),
	Dictionary: (() => {
		const parameterReference = createParameterReference('ElementType', 0);
		const functionType = createCompileTimeFunctionType(
			createParametersType([{
				name: 'ElementType',
				type: builtinType,
			}]),
			// Das Argument ist ein Typwert, gemeint ist der Typ, den er beschreibt.
			createCompileTimeTypeOfType(createCompileTimeDictionaryType(createCompileTimeValueAsType(parameterReference))),
			'pure',
		);
		parameterReference.functionRef = functionType.identity;
		return functionType;
	})(),
	Stream: createStreamTypeFunction(false),
	FiniteStream: createStreamTypeFunction(true),
	native: (() => {
		const parameterReference = createParameterReference('ValueType', 0);
		const functionType = createCompileTimeFunctionType(
			createParametersType([
				{
					name: 'ValueType',
					type: builtinType,
				},
				{
					name: 'js',
					type: builtinText,
				},
				{
					name: 'Fields',
					type: createNormalizedUnionType([builtinEmpty, builtinType]),
				},
			]),
			createCompileTimeValueAsType(parameterReference),
			'impure',
		);
		parameterReference.functionRef = functionType.identity;
		return functionType;
	})(),
});

/**
 * Je Rumpf die Namen, auf die dort irgendwo complete aufgerufen wird. Vor dem Rumpf gesammelt,
 * damit ein so beendeter Stream schon an seiner Definition ein FiniteStream ist.
 */
const completedNamesByScope = new WeakMap<SymbolTable, Set<string>>();

/** Die Mengen aus einem Durchlauf je Datei (collectCompletedNamesByBody), je Rumpf. */
const completedNamesByBody = new WeakMap<readonly PositionedExpression[], Set<string>>();

//#region core-lib

// Die core-lib gehört zum Compiler, nicht zum Projekt, ändert sich während eines Laufs nicht und
// wird deshalb einmal je Prozess geprüft statt je Host. Den Text liefert der Einstieg: unter Node
// node-host.ts beim Laden, im Browser browser.ts.
export let coreLibCheckResult: CheckResult;
export let builtInSymbols: SymbolTable;
/** Die Symbole aus builtInSymbols, die jede andere Datei in ihren Scopes sieht. */
let coreLibSymbols: Set<SymbolDefinition>;

export function isCoreLibInitialized(): boolean {
	return builtInSymbols !== undefined;
}

/**
 * Parst und prüft die core-lib. Nur der erste Aufruf wirkt, alle Dateien eines Prozesses teilen
 * sich deren Symbole.
 * @param filePath unter Node der Pfad der Datei, für Fehlermeldungen in der core-lib
 */
export function initCoreLib(code: string, filePath = coreLibFileName): void {
	if (isCoreLibInitialized()) {
		return;
	}
	const parsedCoreLib = parseCode(code, filePath);
	const syntax = parsedCoreLib.syntax;
	const checkResult = createCheckResult(parsedCoreLib);
	parsedCoreLib.checkResult = checkResult;
	parsedCoreLib.checked = {
		...syntax,
		errors: checkResult.errors,
	};
	coreLibCheckResult = checkResult;
	inferFileTypes([], {
		documents: {},
		file: parsedCoreLib.checked,
		result: checkResult,
		folder: '',
		filePath: '',
		referenceIndex: undefined,
		onProgress: undefined,
		warnUnknown: false,
		reportBranchingFallback: false,
	});
	builtInSymbols = syntax.symbols;
	coreLibSymbols = new Set(Object.values(builtInSymbols));
	setErrorFieldsType(getNativeFieldsType(checkResult, builtInSymbols, 'Error'));
}

/**
 * Die Felder der Instanzen eines eingebauten Typs, das dritte Argument von `native` in seiner
 * Definition in der core-lib. Wirft, wenn dort kein Record-Typ-Literal steht.
 */
export function getNativeFieldsType(
	coreLibResult: CheckResult,
	symbols: SymbolTable,
	name: string,
): CompileTimeDictionaryLiteralType {
	const definition = symbols[name]?.definition;
	const value = definition?.type === 'definition'
		? definition.value
		: undefined;
	const fieldsArgument = value?.type === 'functionCall'
		&& value.functionExpression?.type === 'reference'
		&& value.functionExpression.name.name === 'native'
		&& value.arguments
		? getArgValueExpressions(value.arguments)[2]
		: undefined;
	const fieldsType = fieldsArgument && valueOf(getTypeInfo(coreLibResult, fieldsArgument)?.type);
	if (!isDictionaryLiteralType(fieldsType)
		|| !fieldsType.declaration) {
		throw new Error(`${name} in der core-lib braucht ein Record-Typ-Literal als Fields von native.`);
	}
	return fieldsType;
}

//#endregion core-lib

/**
 * Das Ergebnis, in dem Typ und Verwendung eines Symbols aus den Scopes einer Datei stehen: für ein
 * Symbol aus builtInSymbols das der core-lib, sonst das der Datei.
 */
export function getSymbolResult(fileResult: CheckResult, symbol: SymbolDefinition): CheckResult {
	return coreLibSymbols.has(symbol)
		? coreLibCheckResult
		: fileResult;
}

/**
 * Der Typ eines Symbols aus den Scopes einer Datei, siehe getSymbolResult.
 */
export function getScopeSymbolTypeInfo(fileResult: CheckResult, symbol: SymbolDefinition | undefined): TypeInfo | undefined {
	return symbol && getSymbolTypeInfo(getSymbolResult(fileResult, symbol), symbol);
}

//#region dereference

/**
 * JUL-Konvention: Typdefinitionen beginnen mit einem Grossbuchstaben, Werte mit einem
 * Kleinbuchstaben. Während eine Definition selbst gecheckt wird, ist ihr typeInfo noch leer -
 * der Name ist dann das Einzige, woran eine Selbstreferenz die beiden unterscheiden kann.
 */
function isTypeName(name: string): boolean {
	return /^\p{Lu}/u.test(name);
}

/**
 * Steht die Referenz innerhalb der Definition dieses Namens?
 * Ein leeres typeInfo heißt nur "Symbol noch nicht gecheckt" und trifft auch auf eine
 * Vorwärtsreferenz zu - die ist aber bereits als JUL3202 gemeldet und darf keinen Folgefehler
 * bekommen. Nur die Selbstreferenz beschreibt einen rekursiven Typ.
 * Verglichen wird der Name, nicht die Objektidentität: die parent-Kette endet an einem anderen
 * Definition-Objekt als dem in der Symboltabelle (siehe TODO, Parser-Backtracking). Eine
 * Namensüberdeckung wäre ohnehin bereits JUL3203.
 */
/**
 * Ruft sich eine Typfunktion im eigenen Rumpf auf (`Tree(T)` in `Tree = (T: Type) => ...`)? Ihr
 * Symbol hat dann noch keinen Typ, und die Referenz steht für den Alias (siehe dereferenceType).
 */
function getSelfAppliedTypeFunction(checkResult: CheckResult, functionExpression: SimpleExpression): CompileTimeAliasType | undefined {
	if (functionExpression.type !== 'reference') {
		return undefined;
	}
	const type = getTypeInfo(checkResult, functionExpression)?.type;
	if (type?.julType !== 'typeOf'
		|| type.value.julType !== 'alias'
		|| type.value.args) {
		return undefined;
	}
	const alias = type.value;
	if (getAliasSymbolType(alias)) {
		return undefined;
	}
	const definition = alias.symbol.definition;
	return definition?.type === 'definition'
		&& definition.value?.type === 'functionLiteral'
		? alias
		: undefined;
}

function isSelfReference(reference: ParseReference, name: string): boolean {
	let current: PositionedExpression | undefined = reference.parent;
	while (current) {
		if (current.type === 'definition'
			&& current.name.name === name) {
			return true;
		}
		current = current.parent;
	}
	return false;
}

function dereferenceType(checkResult: CheckResult, reference: ParseReference, scopes: SymbolTable[]): {
	type: CompileTimeType;
	found: boolean;
	/**
	 * Undefined, wenn symbol in coreBuiltInSymbolTypes gefunden.
	 */
	foundSymbol?: SymbolDefinition;
	isBuiltIn: boolean;
} {
	const name = reference.name.name;
	const coreType = coreBuiltInSymbolTypes[name];
	if (coreType !== undefined) {
		return {
			type: coreType,
			found: true,
			isBuiltIn: true,
		};
	}
	const findResult = findSymbolInScopes(name, scopes);
	if (!findResult) {
		return {
			type: builtinInvalid,
			found: false,
			isBuiltIn: false,
		};
	}
	const foundSymbol = findResult.symbol;
	// Der oberste Scope ist builtInSymbols.
	// Beim Checken der core-lib selbst ist der oberste Scope ihre eigene Symboltabelle
	// (sie wird ohne builtInSymbols gecheckt). Auch dann ist isBuiltIn korrekt:
	// innerhalb der core-lib sind Vorwärtsreferenzen erlaubt (kein usedBeforeDefined).
	const isBuiltIn = findResult.scopeIndex === 0;
	// Aus den Scopes kommt ein Symbol aus der geprüften Datei oder aus der core-lib, die initCoreLib
	// geprüft hat. Verglichen wird die Tabelle, nicht der Index: Prüft ein Test die core-lib erneut,
	// steht an Index 0 ihre eigene, neu geparste Tabelle. Während initCoreLib ist builtInSymbols noch
	// leer, die geprüfte Datei ist dann die core-lib selbst.
	const symbolResult = scopes[findResult.scopeIndex] === builtInSymbols
		? coreLibCheckResult
		: checkResult;
	if (foundSymbol.functionParameterIndex !== undefined) {
		// TODO ParameterReference nur liefern, wenn Symbol im untersten Scope gefunden,
		// da ParameterReference auf höhere Funktionen problematisch ist?
		const parameterReference = createParameterReference(reference.name.name, foundSymbol.functionParameterIndex);
		parameterReference.functionRef = getFunctionRef(symbolResult, foundSymbol);
		return {
			type: parameterReference,
			found: true,
			foundSymbol: foundSymbol,
			isBuiltIn: isBuiltIn,
		};
	}
	const referencedType = getSymbolTypeInfo(symbolResult, foundSymbol);
	if (!referencedType) {
		// Das Symbol wird gerade selbst gecheckt: eine Selbstreferenz. Ein Typ bekommt den
		// Alias-Knoten, der den Namen hält und erst auflöst, wenn das Symbol fertig ist -
		// unproduktive Zyklen sind hier bereits als JUL5170 gemeldet. Eine rekursive Funktion
		// bekommt ihre deklarierte Signatur, ohne Rückgabetyp bleibt sie bei Any, sonst stünde
		// ihr Name fälschlich für einen Typ.
		const isSelf = isSelfReference(reference, name);
		return {
			type: isTypeName(name) && isSelf
				? createCompileTimeTypeOfType(createCompileTimeAliasType(name, foundSymbol, symbolResult))
				: (isSelf && getDeclaredSignature(symbolResult, foundSymbol)) || builtinAny,
			found: true,
			foundSymbol: foundSymbol,
			isBuiltIn: isBuiltIn,
		};
	}
	// Jede Referenz auf eine Typdefinition trägt ihren Namen mit: nur so erscheint er an der
	// Schreibstelle statt des ausgeschriebenen Typs. Der Name gilt pro Schreibstelle, PositiveInteger
	// wird also nirgends zu GameCardId, nur weil GameCardId darauf zeigt.
	return {
		type: isTypeName(name) && referencedType.type.julType === 'typeOf'
			? createCompileTimeTypeOfType(createCompileTimeAliasType(name, foundSymbol, symbolResult))
			: referencedType.type,
		found: true,
		foundSymbol: foundSymbol,
		isBuiltIn: isBuiltIn,
	};
}

/**
 * Wie canHaveFields, aber Empty zählt nicht mit: Aus Empty liest jeder Zugriff Empty, über den
 * Namen wie über die Position. Or([] List(X)) trägt also ebenso wenig benannte Felder wie List(X).
 */
function canHaveFieldsBesideEmpty(rawType: CompileTimeType): boolean {
	const type = resolveAlias(rawType);
	switch (type.julType) {
		case 'empty':
			return false;
		case 'or':
			return type.ChoiceTypes.some(canHaveFieldsBesideEmpty);
		default:
			return canHaveFields(type);
	}
}

/**
 * Kann dieser Typ überhaupt Positionen tragen?
 * Gegenstück zu canHaveFields, mit derselben Zweifelsregel.
 */
function canHaveIndexes(rawType: CompileTimeType): boolean {
	const type = resolveAlias(rawType);
	switch (type.julType) {
		case 'boolean':
		case 'booleanLiteral':
		case 'dictionary':
		case 'dictionaryLiteral':
		case 'float':
		case 'floatLiteral':
		case 'integer':
		case 'integerLiteral':
		case 'text':
		case 'textLiteral':
			return false;
		default:
			return true;
	}
}

export function findSymbolInScopesWithBuiltIns(name: string, scopes: SymbolTable[]): {
	isBuiltIn: boolean;
	symbol: SymbolDefinition;
} | undefined {
	const builtInSymbol = builtInSymbols[name];
	if (builtInSymbol) {
		return {
			isBuiltIn: true,
			symbol: builtInSymbol,
		};
	}
	const ownSymbol = findSymbolInScopes(name, scopes);
	return ownSymbol && {
		isBuiltIn: false,
		symbol: ownSymbol.symbol,
	};
}

function findSymbolInScopes(name: string, scopes: SymbolTable[]): {
	symbol: SymbolDefinition,
	scopeIndex: number,
} | undefined {
	// beim untersten scope beginnen, damit ggf narrowed symbol gefunden wird
	for (let index = scopes.length - 1; index >= 0; index--) {
		const scope = scopes[index]!;
		const symbol = scope[name];
		if (symbol) {
			return {
				symbol: symbol,
				scopeIndex: index,
			};
		}
	}
}

function findParameterSymbol(
	expression: ParseParameterField,
	scopes: NonEmptyArray<SymbolTable>,
): SymbolDefinition {
	const currentScope = last(scopes);
	const parameterName = expression.name.name;
	const parameterSymbol = currentScope[parameterName];
	if (!parameterSymbol) {
		throw new Error(`parameterSymbol ${parameterName} not found`);
	}
	return parameterSymbol;
}

/**
 * Instanziiert die Signatur eines Callbacks gegen die konkreten Argumente des Aufrufs: ein Typ wie
 * `TypeOf(values)/ElementType` in seinen Parametern wird konkret, ebenso der Rückgabetyp (`:> T`).
 * Roh bliebe er ein Platzhalter, den isTypeAssignable permissiv durchwinkt, und der Rückgabewert des
 * Callbacks würde nicht verglichen. Gemeinsam für die Prüfung (dereferenceCallbackParams) und den
 * erwarteten Typ eines Funktionsliterals (instantiateExpectedCallback).
 * Unverändert kommt derselbe Funktionstyp zurück.
 */
function instantiateCallbackSignature(
	calledFunction: CompileTimeType,
	argsType: CompileTimeType,
	callbackType: CompileTimeFunctionType,
): CompileTimeFunctionType {
	const callbackParamsType = callbackType.ParamsType;
	let changed = false;
	const instantiatedParamsType = isParametersType(callbackParamsType)
		? createParametersType(
			callbackParamsType.singleNames.map(callbackParameter => {
				const callbackParameterType = callbackParameter.type;
				if (!callbackParameterType) {
					return callbackParameter;
				}
				const instantiated = dereferenceArgumentTypesNested(calledFunction, argsType, callbackParameterType);
				if (instantiated === callbackParameterType) {
					return callbackParameter;
				}
				changed = true;
				return { name: callbackParameter.name, type: instantiated };
			}),
			callbackParamsType.rest)
		: callbackParamsType;
	const instantiatedReturnType = dereferenceArgumentTypesNested(calledFunction, argsType, callbackType.ReturnType);
	if (instantiatedReturnType !== callbackType.ReturnType) {
		changed = true;
	}
	if (!changed) {
		return callbackType;
	}
	return createCompileTimeFunctionType(
		instantiatedParamsType,
		instantiatedReturnType,
		callbackType.purity,
		callbackType.aliasName,
		{ predicate: callbackType.predicate },
	);
}

/**
 * Instanziiert die Signaturen der Callback-Parameter gegen die konkreten Argumente des Aufrufs.
 * Ein Parametertyp wie `TypeOf(values)/ElementType` in einer Callback-Signatur wird erst hier
 * konkret; ohne das bliebe er ein Platzhalter, den isTypeAssignable permissiv durchwinkt.
 *
 * Bewusst nur diese eine Verschachtelungsebene statt einer Erweiterung von traversePlaceholders:
 * dort steigt der argumentContext-Zweig nicht in Funktions- und Parameterknoten ab, und das
 * nachzurüsten zerstört die Auflösung generischer Rückgabetypen (`TypeOf(callback)/ReturnType`).
 */
function dereferenceCallbackParams(
	calledFunction: CompileTimeType,
	argsType: CompileTimeType,
	paramsType: CompileTimeType,
): CompileTimeType {
	if (!isParametersType(paramsType)) {
		return paramsType;
	}
	let changed = false;
	const dereferencedSingleNames = paramsType.singleNames.map(parameter => {
		const parameterType = parameter.type;
		if (!parameterType) {
			return parameter;
		}
		if (!isFunctionType(parameterType)) {
			// Ein Parametertyp wie `TypeOf(stream$)/ValueType` verweist auf ein anderes Argument und
			// wird erst mit dessen Typ prüfbar.
			const dereferenced = dereferenceArgumentTypesNested(calledFunction, argsType, parameterType);
			if (dereferenced === parameterType) {
				return parameter;
			}
			changed = true;
			return { name: parameter.name, type: dereferenced };
		}
		const instantiatedCallbackType = instantiateCallbackSignature(calledFunction, argsType, parameterType);
		if (instantiatedCallbackType === parameterType) {
			return parameter;
		}
		changed = true;
		return { name: parameter.name, type: instantiatedCallbackType };
	});
	if (!changed) {
		return paramsType;
	}
	return createParametersType(dereferencedSingleNames, paramsType.rest);
}

//#region Signatur am Aufruf

/**
 * Ein Verweis wie `TypeOf(stream$)/ValueType` oder `TypeOf(values)/ElementType` in der Signatur einer
 * Funktion: der Parameter, auf den er zeigt, spielt die Rolle eines Typparameters.
 */
interface ParameterProjection {
	index: number;
	/** Von außen nach innen, bei `TypeOf(x)/ElementType/ValueType` also ElementType, ValueType. */
	path: ProjectionStep[];
	/**
	 * Der Verweis selbst, er wird gegen die Argumente aufgelöst. Als Typ gelesen (valueAsType) samt
	 * dieser Hülle, sonst käme der Typwert heraus statt des Typs, den er beschreibt.
	 */
	reference: CompileTimeType;
}

/**
 * Ein Schlüssel im Pfad. Hinter TypeOf ist er eine Eigenschaft des Typs (`TypeOf(values)/ElementType`),
 * sonst ein Feld des Werts (`point/x`) - wie beim Lesen, siehe dereferenceNameFromObject.
 */
interface ProjectionStep {
	name: string;
	ofType: boolean;
}

function getParameterProjections(functionType: CompileTimeFunctionType): ParameterProjection[] {
	const cached = parameterProjectionsCache.get(functionType);
	if (cached) {
		return cached;
	}
	const projections: ParameterProjection[] = [];
	const visit = (type: CompileTimeType): void => {
		const reference = type.julType === 'valueAsType'
			? type.Source
			: type;
		if (reference.julType === 'nestedReference') {
			const projection = getParameterProjection(reference, functionType);
			if (projection) {
				projections.push({ ...projection, reference: type });
				return;
			}
		}
		forEachChildType(type, visit);
	};
	visit(functionType.ParamsType);
	visit(functionType.ReturnType);
	parameterProjectionsCache.set(functionType, projections);
	return projections;
}

function getParameterProjection(
	reference: NestedReferenceType,
	functionType: CompileTimeFunctionType,
): ParameterProjection | undefined {
	const path: ProjectionStep[] = [];
	let source: CompileTimeType = reference;
	while (source.julType === 'nestedReference') {
		if (typeof source.nestedKey !== 'string') {
			return undefined;
		}
		path.unshift({ name: source.nestedKey, ofType: source.source.julType === 'typeOf' });
		source = source.source;
	}
	if (source.julType === 'typeOf') {
		source = source.value;
	}
	if (source.julType !== 'parameterReference'
		|| source.functionRef !== functionType.identity) {
		return undefined;
	}
	return { index: source.index, path: path, reference: reference };
}

/**
 * Setzt in die Parameter, auf die ein Verweis zeigt, den projizierten Argumenttyp ein - in die
 * deklarierte Form, nicht den ganzen Argumenttyp: aus `stream$: Stream(Any)` wird am Aufruf
 * `Stream(Or([] PlayerInput))`, wie ein Typparameter in TypeScript. So bleibt jede Zeile eine
 * Anforderung. Lässt sich der Verweis nicht auflösen (falsches Argument), bleibt der Parameter
 * deklariert.
 */
function substituteParameterProjections(
	resolvedFunctionType: CompileTimeFunctionType,
	calledFunction: CompileTimeType,
	argsType: CompileTimeType,
	paramsType: CompileTimeType,
): CompileTimeType {
	if (!isParametersType(paramsType)) {
		return paramsType;
	}
	const projections = getParameterProjections(resolvedFunctionType);
	if (!projections.length) {
		return paramsType;
	}
	let changed = false;
	const substitutedSingleNames = paramsType.singleNames.map((parameter, index) => {
		const parameterType = parameter.type;
		if (!parameterType) {
			return parameter;
		}
		const substituted = projections.reduce<CompileTimeType>(
			(currentType, projection) => {
				if (projection.index !== index) {
					return currentType;
				}
				const projected = dereferenceArgumentTypesNested(calledFunction, argsType, projection.reference);
				// Empty und Never sagen nichts über die Form: aus einem leeren Argument würde sonst
				// List(Empty).
				if (projected.isDeferred
					|| projected.julType === 'any'
					|| projected.julType === 'empty'
					|| projected.julType === 'never') {
					return currentType;
				}
				return substituteProjection(currentType, projection.path, projected);
			},
			parameterType);
		if (substituted === parameterType) {
			return parameter;
		}
		changed = true;
		return { name: parameter.name, type: substituted };
	});
	if (!changed) {
		return paramsType;
	}
	return createParametersType(substitutedSingleNames, paramsType.rest);
}

/**
 * Schreibt projected an die Stelle, die path in declared bezeichnet, über dieselben Tabellen, über
 * die auch gelesen wird. Or wird durchgereicht, damit `Or([] List(Any))` das Empty behält. Eine
 * Form ohne diese Eigenschaft bleibt, wie sie ist.
 */
function substituteProjection(
	declared: CompileTimeType,
	path: ProjectionStep[],
	projected: CompileTimeType,
): CompileTimeType {
	const [step, ...restPath] = path;
	if (step === undefined) {
		return projected;
	}
	const resolved = resolveAlias(declared);
	if (resolved.julType === 'or') {
		const choices = resolved.ChoiceTypes;
		const substitutedChoices = choices.map(choice => substituteProjection(choice, path, projected));
		return elementsEqual(choices, substitutedChoices)
			? declared
			: createNormalizedUnionType(substitutedChoices);
	}
	const access = getNamedAccess(step.ofType ? typePropertyAccess : valueFieldAccess, resolved);
	const current = access?.get(resolved, step.name);
	if (!access || !current) {
		return declared;
	}
	// Gelesen ergibt eine Typeigenschaft einen Typwert, in die Form gehört aber der Typ selbst:
	// aus Stream(Any) wird Stream(Integer), nicht Stream(TypeOf(Integer)).
	const leaf = !restPath.length
		&& projected.julType === 'typeOf'
		&& (step.ofType || isTypePropertyOfValue(resolved.julType, step.name))
		? projected.value
		: projected;
	const substituted = substituteProjection(current, restPath, leaf);
	return access.set(resolved, step.name, substituted) ?? declared;
}

//#endregion Signatur am Aufruf

/**
 * Bindet den Empfänger von a.f(b) als erstes Argument in die Argumentkollektion, danach ist er nur
 * noch ein Argument. Tuple und leere Argumente werden zu einem Tuple mit dem Empfänger vorn, so
 * hängt ihn auch die Laufzeit an. Sonst Concat([Empfänger] args): bei benannten Argumenten ist der
 * Schlüssel des ersten Parameters in Checker und Laufzeit verschieden (name gegen source ?? name),
 * und vor einer List ginge beim Falten verloren, dass der Empfänger an erster Stelle steht.
 */
export function bindReceiver(
	receiverType: CompileTimeType | undefined,
	rawArgsType: CompileTimeType,
): CompileTimeType {
	if (!receiverType) {
		return rawArgsType;
	}
	const argsType = resolveAlias(rawArgsType);
	switch (argsType.julType) {
		case 'empty':
			return createCompileTimeTupleType([receiverType]);
		case 'tuple':
			return createCompileTimeTupleType([receiverType, ...argsType.ElementTypes]);
		default:
			return createCompileTimeConcatType([createCompileTimeTupleType([receiverType]), rawArgsType]);
	}
}

//#endregion dereference

export interface CheckOptions {
	/**
	 * Wird während des Checklaufs mit den aufgelösten Referenzen der Datei befüllt (vorher
	 * geleert). Nur der Language Server hält einen Index über die Lebensdauer mehrerer Checkläufe
	 * hinweg; CLI und Tests lassen ihn weg und zahlen keine Buchführungskosten.
	 */
	readonly referenceIndex?: ReferenceIndex;
	/**
	 * Wird während des Checklaufs regelmäßig aufgerufen, damit der Aufrufer aus der synchronen
	 * Arbeit heraus etwas tun kann, wofür sein Event-Loop nicht drankommt (CLI: Fortschritt
	 * zeichnen). Der Abstand ist eine Anzahl inferierter Ausdrücke, keine Zeit.
	 */
	readonly onProgress?: () => void;
	/**
	 * Ob für diese Datei ein unknown an einer meldenden Stelle (Definition mit Typ, Argument,
	 * Rückgabewert) als Warnung typeNotProven gemeldet wird. Fehlt die Funktion, wird nicht gemeldet.
	 * Eine Funktion statt eines Werts, weil der Language Server mehrere Projekte mit je eigener
	 * jul-config.yaml hält.
	 */
	readonly warnUnknown?: (filePath: string) => boolean;
	/**
	 * Ob ein branching, das zur Laufzeit beim vollen Typcheck bleibt, als Hinweis branchingFallback
	 * gemeldet wird. Nur der Language Server setzt es: Hinweise zeigt nur der Editor, CLI und Tests
	 * zahlen so nichts dafür.
	 */
	readonly reportBranchingFallback?: boolean;
}

/**
 * infer types of expressions, normalize typeGuards
 * fills errors
 * Die Typen der Ausdrücke und die Fehler landen in einem neuen CheckResult (document.checkResult),
 * checked teilt Ausdrücke und Symbole mit syntax und hat nur die Fehler des Ergebnisses. Der Baum
 * bleibt unverändert, ein erneuter Check desselben Baums gibt ein neues Ergebnis (project-loader:
 * recheckFile, docs/backlog/immutable-syntax-tree.md).
 */
export function checkTypes(
	document: ParsedFile,
	documents: ParsedDocuments,
	options: CheckOptions = {},
): void {
	const { referenceIndex, onProgress } = options;
	referenceIndex?.clearReferencesFromFile(document.filePath);
	resetFoldBudget();
	const result = createCheckResult(document);
	document.checkResult = result;
	const checked: ParsedExpressions2 = {
		...document.syntax,
		errors: result.errors,
	};
	document.checked = checked;
	// Große Datendateien liefern dem Importeur Any, ihr Typ wird nie gelesen. Der Emitter
	// braucht für Daten keine typeInfo.
	if (document.untyped
		&& isDataFilePath(document.filePath)) {
		return;
	}
	// Die core-lib definiert die builtInSymbols selbst. Bekäme sie sie zusätzlich als oberen
	// Scope, stünde ihre Symboltabelle zweimal im Stack und jede Definition wäre
	// alreadyDefinedInUpperScope. Daher ohne Scopes checken, genau wie beim initialen Laden.
	const scopes = isCoreLibPath(document.filePath)
		? []
		: [builtInSymbols];
	inferFileTypes(scopes, {
		documents: documents,
		file: checked,
		result: result,
		folder: document.sourceFolder,
		filePath: document.filePath,
		referenceIndex: referenceIndex,
		onProgress: onProgress,
		warnUnknown: !isCoreLibPath(document.filePath)
			&& !isTypeScriptFile(document.filePath)
			&& !!options.warnUnknown?.(document.filePath),
		reportBranchingFallback: !!options.reportBranchingFallback
			&& extname(document.filePath) === Extension.jul
			&& !isCoreLibPath(document.filePath),
	});
	if (extname(document.filePath) === Extension.jul
		&& !isCoreLibPath(document.filePath)) {
		reportUnusedDefinitions(result, checked, isTestFilePath(document.filePath));
		reportStreamsWithoutEnd(result, checked.expressions, checked.errors);
	}
	if (isTestFilePath(document.filePath)) {
		reportDuplicateTestNames(checked);
	}
	// Zuletzt, erst dann stehen alle Warnungen der Datei fest.
	applyIgnoreComments(checked);
}

//#region ungenutzte Definitionen

/**
 * Meldet lokale Bindungen, die keine Referenz gefunden hat oder nur in den Argumenten von assert
 * (getSymbolUse).
 * Ausgenommen ist, was außerhalb des Scopes noch ankommt: Top-Level-Definitionen sind exportiert,
 * die letzte Definition eines Funktionsrumpfs ist sein Rückgabewert, Parameter werden vom Aufrufer
 * belegt. Destructuring auf oberster Ebene wird nicht exportiert und daher geprüft.
 * In einer Testdatei gilt die Nutzung in assert als Nutzung: Unter jul test fällt kein assert weg.
 */
function reportUnusedDefinitions(result: CheckResult, file: ParsedExpressions2, isTestFile: boolean): void {
	const { errors } = file;
	forEach(file.symbols, (symbol, name) => {
		if (symbol.definition?.type === 'destructuringField') {
			reportIfUnused(result, symbol, name, errors, isTestFile);
		}
	});
	file.expressions?.forEach(expression => {
		reportUnusedInFunctionBodies(result, expression, errors, isTestFile);
	});
}

function reportUnusedInFunctionBodies(
	result: CheckResult,
	expression: PositionedExpression,
	errors: CompilerError[],
	isTestFile: boolean,
): void {
	if (expression.type === 'functionLiteral') {
		const returnedDefinition = last(expression.body);
		forEach(expression.symbols, (symbol, name) => {
			const definition = symbol.definition;
			if ((definition?.type === 'definition' && definition !== returnedDefinition)
				|| definition?.type === 'destructuringField') {
				reportIfUnused(result, symbol, name, errors, isTestFile);
			}
		});
	}
	forEachChild(expression, child => {
		reportUnusedInFunctionBodies(result, child, errors, isTestFile);
	});
}

function reportIfUnused(
	result: CheckResult,
	symbol: SymbolDefinition,
	name: string,
	errors: CompilerError[],
	isTestFile: boolean,
): void {
	const use = getSymbolUse(result, symbol);
	if (use === 'used') {
		return;
	}
	if (use === 'onlyInAssert') {
		// Ohne assert wird hier nichts umsonst berechnet: In einer Testdatei bleibt jedes assert,
		// und ein Import bindet nur einen Namen.
		if (isTestFile
			|| isImportedName(symbol)) {
			return;
		}
		errors.push({
			code: ErrorCode.usedOnlyInAssert,
			message: `'${name}' is only used in assert, but is computed even when assert is removed. Move the computation into a function called in the condition.`,
			startRowIndex: symbol.startRowIndex,
			startColumnIndex: symbol.startColumnIndex,
			endRowIndex: symbol.endRowIndex,
			endColumnIndex: symbol.endColumnIndex,
		});
		return;
	}
	errors.push({
		code: ErrorCode.unusedDefinition,
		message: `'${name}' is defined but never used.`,
		startRowIndex: symbol.startRowIndex,
		startColumnIndex: symbol.startColumnIndex,
		endRowIndex: symbol.endRowIndex,
		endColumnIndex: symbol.endColumnIndex,
	});
}

/** Feld eines Destructurings, dessen Wert ein import(…) ist. */
function isImportedName(symbol: SymbolDefinition): boolean {
	const definition = symbol.definition;
	if (definition?.type !== 'destructuringField') {
		return false;
	}
	const destructuring = definition.parent?.parent;
	return destructuring?.type === 'destructuring'
		&& !!destructuring.value
		&& isImportFunctionCall(destructuring.value);
}

/**
 * Liegt der Ausdruck in einem Argument eines assert-Aufrufs, auch verschachtelt? Wie bei `test`
 * entscheidet der Name, `assert` zu überschatten ist JUL3203.
 */
function isInsideAssertArgument(expression: PositionedExpression): boolean {
	for (let current = expression; current.parent; current = current.parent) {
		const parent = current.parent;
		if (parent.type === 'functionCall'
			&& current !== parent.functionExpression
			&& parent.functionExpression?.type === 'reference'
			&& parent.functionExpression.name.name === 'assert') {
			return true;
		}
	}
	return false;
}

/**
 * Liegt der Ausdruck innerhalb von ancestor (oder ist er es selbst)?
 */
function isInside(expression: PositionedExpression, ancestor: PositionedExpression | undefined): boolean {
	if (!ancestor) {
		return false;
	}
	for (let current: PositionedExpression | undefined = expression; current; current = current.parent) {
		if (current === ancestor) {
			return true;
		}
	}
	return false;
}

//#endregion ungenutzte Definitionen

function inferFileTypes(
	scopes: SymbolTable[],
	checkContext: CheckContext,
): void {
	const { file } = checkContext;
	const fileScopes = [
		...scopes,
		file.symbols,
	] as any as NonEmptyArray<SymbolTable>;
	const fileExpressions = file.expressions ?? [];
	collectCompletedNamesByBody(fileExpressions).forEach((names, body) => {
		completedNamesByBody.set(body, names);
	});
	registerCompletedNames(file.symbols, fileExpressions);
	file.expressions?.forEach(expression => {
		setInferredType(expression, { scopes: fileScopes, narrowedTypes: undefined }, undefined, checkContext);
	});
}

function registerCompletedNames(scope: SymbolTable, body: readonly PositionedExpression[]): void {
	if (!completedNamesByScope.has(scope)) {
		completedNamesByScope.set(scope, completedNamesByBody.get(body) ?? collectCompletedNames(body));
	}
}

/**
 * Ein Stream, auf den im Rumpf seiner Definition complete steht, endet: nach außen wie im Rumpf
 * ein FiniteStream. Andere Typen bleiben unverändert.
 */
function withCompletedStream(typeInfo: TypeInfo, scope: SymbolTable, name: string): TypeInfo {
	if (!completedNamesByScope.get(scope)?.has(name)) {
		return typeInfo;
	}
	const rawType = typeInfo.type;
	const resolved = resolvePlaceholders(rawType);
	if (resolved.julType !== 'stream' || resolved.finite) {
		return typeInfo;
	}
	// Ist der Stream selbst ein Platzhalter (ein Parameter), bleibt auch sein Wertetyp einer
	// (TypeOf(x)/ValueType) und wird erst am Aufruf konkret. Aufgelöst wäre er hier der deklarierte.
	const valueType = rawType.julType === 'parameterReference' || rawType.julType === 'nestedReference'
		? valueOf(createNestedReference(createCompileTimeTypeOfType(rawType), 'ValueType'))
		: resolved.ValueType;
	return {
		...typeInfo,
		type: createCompileTimeStreamType(valueType, true),
	};
}

/**
 * Was für einen ganzen checkTypes-Lauf gilt, im Unterschied zu TypeContext, das sich je Stelle im
 * Baum ändert. Eine neue Angabe für den Lauf wird hier ein Feld, statt durch alle gegenseitig
 * rekursiven inferType/setInferredType-Aufrufe als eigener Parameter zu wandern.
 */
interface CheckContext {
	readonly documents: ParsedDocuments;
	readonly file: ParsedExpressions2;
	/** Wohin dieser Prüflauf seine Ergebnisse schreibt, siehe check-result.ts. */
	readonly result: CheckResult;
	/**
	 * Leerstring, wenn builtin.
	 */
	readonly folder: string;
	/**
	 * Leerstring, wenn builtin.
	 */
	readonly filePath: string;
	/** Siehe CheckOptions. */
	readonly referenceIndex: ReferenceIndex | undefined;
	/** Siehe CheckOptions. */
	readonly onProgress: (() => void) | undefined;
	/**
	 * Ob ein unknown an einer meldenden Stelle als Warnung gemeldet wird: nur für .jul-Dateien des
	 * Projekts, nicht für die core-lib und nicht für TS/JS, deren Rumpf nur ein Artefakt des Parsers ist.
	 */
	readonly warnUnknown: boolean;
	/** Siehe CheckOptions, nur für .jul-Dateien des Projekts. */
	readonly reportBranchingFallback: boolean;
}

/**
 * Unter welchem Kontext ein Ausdruck typisiert wird: was hier sichtbar ist und was zusätzlich
 * über Pfade bekannt ist. Beides ändert sich nur gemeinsam, beim Eintritt in einen Funktionsrumpf.
 */
interface TypeContext {
	scopes: NonEmptyArray<SymbolTable>;
	/** Verengte Typen des umgebenden branch-Rumpfs. Undefined außerhalb jedes branchings. */
	narrowedTypes: NarrowedTypes | undefined;
}

//#region branch narrowing

/**
 * Verengte Typen je Zugriffspfad, gültig im Rumpf eines branches.
 * Die Wurzel ist die Identität des Symbols, nicht sein Name: Ein Nachschlag für einen nicht
 * verengten Ausdruck kostet damit einen Zugriff, unabhängig von der Schachtelungstiefe - und
 * praktisch jeder Nachschlag ist ein Fehlschlag.
 */
type NarrowedTypes = Map<SymbolDefinition, NarrowedPath[]>;

interface NarrowedPath {
	/** Feldnamen und Indizes ab der Wurzel. Leer = die Wurzel selbst. */
	keys: (string | number)[];
	/**
	 * Erst beim ersten Nachschlag berechnet: Die Schnitte über große Typen sind teuer, und die
	 * meisten Verengungen liest der Rumpf nie.
	 */
	getType: () => CompileTimeType;
}

function createLazyType(compute: () => CompileTimeType): () => CompileTimeType {
	let computed: CompileTimeType | undefined;
	return () => computed ??= compute();
}

interface AccessPath {
	symbol: SymbolDefinition;
	keys: (string | number)[];
}

/**
 * Der Zugriffspfad, den dieser Ausdruck bezeichnet.
 * undefined, sobald ein Glied kein Name und kein literaler Schlüssel ist - ein Aufruf als Quelle
 * (getStep(flag)/type) bezeichnet keinen Pfad, denn zwei Aufrufe sind zwei Werte.
 * Ein Name, der für einen Feldzugriff steht (record = holder/state), hat keinen eigenen Pfad, er
 * bezeichnet den seiner Herkunft. So treffen record/flag und holder/state/flag denselben Eintrag.
 */
function getAccessPath(
	expression: ParseValueExpression,
	scopes: SymbolTable[],
): AccessPath | undefined {
	switch (expression.type) {
		case 'reference': {
			const symbol = findSymbolInScopesWithBuiltIns(expression.name.name, scopes)?.symbol;
			return symbol && getSymbolAccessPath(symbol, scopes);
		}
		case 'nestedReference': {
			const nestedKey = expression.nestedKey;
			if (!nestedKey) {
				return undefined;
			}
			const sourcePath = getAccessPath(expression.source, scopes);
			if (!sourcePath) {
				return undefined;
			}
			const key = nestedKey.type === 'index'
				? nestedKey.name
				: getCheckedEscapableName(nestedKey);
			if (key === undefined) {
				return undefined;
			}
			return {
				symbol: sourcePath.symbol,
				keys: [...sourcePath.keys, key],
			};
		}
		default:
			return undefined;
	}
}

/**
 * Der Zugriffspfad, den dieses Symbol bezeichnet: der seiner Herkunft, falls es für einen
 * Feldzugriff steht, sonst das Symbol selbst.
 * Die Herkunft wird in den aktuellen Scopes aufgelöst. Das trifft dasselbe Symbol wie am Ort der
 * Definition, denn die liegt im selben oder einem äußeren Scope, und Überdeckung gibt es nicht (JUL3203).
 */
function getSymbolAccessPath(
	symbol: SymbolDefinition,
	scopes: SymbolTable[],
): AccessPath {
	const originExpression = getOriginExpression(symbol);
	// Die Herkunft eines Namens kann ihn selbst nennen (a = a/b), das ist bereits ein Fehler.
	// Ohne diese Prüfung liefe die Auflösung endlos.
	const originPath = originExpression && !refersToSymbol(originExpression, symbol, scopes)
		? getAccessPath(originExpression, scopes)
		: undefined;
	return originPath ?? {
		symbol: symbol,
		keys: [],
	};
}

/**
 * Ob die Wurzel dieses Feldzugriffs über Namen, die für Feldzugriffe stehen, auf das Symbol
 * zurückführt.
 */
function refersToSymbol(
	expression: ParseValueExpression,
	symbol: SymbolDefinition,
	scopes: SymbolTable[],
): boolean {
	const visited = new Set<SymbolDefinition>();
	let current: ParseValueExpression | undefined = expression;
	while (current) {
		if (current.type === 'nestedReference') {
			current = current.source;
			continue;
		}
		if (current.type !== 'reference') {
			return false;
		}
		const root = findSymbolInScopesWithBuiltIns(current.name.name, scopes)?.symbol;
		if (!root) {
			return false;
		}
		if (root === symbol
			|| visited.has(root)) {
			return true;
		}
		visited.add(root);
		current = getOriginExpression(root);
	}
	return false;
}

/**
 * Der verengte Typ für diesen Pfad, falls einer bekannt ist.
 * Trifft kein Eintrag genau, wird vom längsten passenden Präfix aus dereferenziert - so wirkt ein
 * Eintrag für die Quelle auch auf alle Felder darunter.
 */
function getNarrowedType(
	narrowedTypes: NarrowedTypes | undefined,
	symbol: SymbolDefinition,
	keys: (string | number)[],
): CompileTimeType | undefined {
	const paths = narrowedTypes?.get(symbol);
	if (!paths) {
		return undefined;
	}
	let longestMatch: NarrowedPath | undefined = undefined;
	for (const path of paths) {
		if (path.keys.length > keys.length
			|| (longestMatch && path.keys.length <= longestMatch.keys.length)) {
			continue;
		}
		if (path.keys.every((key, index) => key === keys[index])) {
			longestMatch = path;
		}
	}
	if (!longestMatch) {
		return undefined;
	}
	let type = longestMatch.getType();
	for (const key of keys.slice(longestMatch.keys.length)) {
		// Die Verengung legt ein And über den noch unaufgelösten Typ der Quelle ab (etwa einen
		// Parameter), erst der aufgelöste Typ kennt seine Felder.
		const sourceType = getLookupType(type);
		// Dieselben Funktionen wie die reguläre Prüfung des Zugriffs (case 'nestedReference'): sie
		// liefern undefined für ein fehlendes Feld. dereferenceNestedKeyFromObject liefert dafür Empty
		// bzw. Or(Empty X), und das ginge hier still als verengter Typ durch, ohne dass der Fehler
		// gemeldet wird. Ohne Treffer entscheidet die reguläre Prüfung.
		const dereferenced = typeof key === 'number'
			? dereferenceIndexFromObject(key, sourceType)
			: dereferenceNameFromObject(key, sourceType);
		if (!dereferenced) {
			return undefined;
		}
		type = dereferenced;
	}
	return type;
}

/**
 * Eine neue Umgebung mit diesem Eintrag. Ein vorhandener Eintrag für denselben Pfad wird ersetzt,
 * nicht ergänzt - der neue Typ entsteht als Schnitt mit dem alten und ist damit der engere.
 */
function withNarrowedType(
	narrowedTypes: NarrowedTypes | undefined,
	symbol: SymbolDefinition,
	keys: (string | number)[],
	getType: () => CompileTimeType,
): NarrowedTypes {
	const result: NarrowedTypes = new Map(narrowedTypes);
	const paths = result.get(symbol) ?? [];
	const withoutPath = paths.filter(path =>
		path.keys.length !== keys.length
		|| !path.keys.every((key, index) => key === keys[index]));
	result.set(symbol, [
		...withoutPath,
		{
			keys: keys,
			getType: getType,
		},
	]);
	return result;
}

/**
 * Eine neue Umgebung, in der dieser Ausdruck den Typ hat - und mit ihm jede Quelle darüber:
 * dass step/type ein Text ist, beweist, dass step nicht empty ist, denn Empty hat kein Feld.
 * Index-Pfade tragen diesen Schluss noch nicht.
 */
function withNarrowedPath(
	checkResult: CheckResult,
	narrowedTypes: NarrowedTypes | undefined,
	expression: ParseValueExpression,
	getType: () => CompileTimeType,
	scopes: SymbolTable[],
): NarrowedTypes | undefined {
	const path = getAccessPath(expression, scopes);
	if (!path) {
		return narrowedTypes;
	}
	let result = withNarrowedType(narrowedTypes, path.symbol, path.keys, getType);
	let narrowedExpression = followOrigin(expression, path, scopes);
	let getNarrowedSourceType = getType;
	while (narrowedExpression.type === 'nestedReference') {
		const source = narrowedExpression.source;
		const nestedKey = narrowedExpression.nestedKey;
		const key = nestedKey && nestedKey.type !== 'index'
			? getCheckedEscapableName(nestedKey)
			: undefined;
		const sourcePath = key
			? getAccessPath(source, scopes)
			: undefined;
		if (!key
			|| !sourcePath) {
			break;
		}
		const resultBefore = result;
		const getFieldType = getNarrowedSourceType;
		getNarrowedSourceType = createLazyType(() => {
			const sourceType = getNarrowedType(resultBefore, sourcePath.symbol, sourcePath.keys)
				?? getTypeInfo(checkResult, source)?.type
				?? builtinAny;
			return createNormalizedIntersectionType([
				sourceType,
				getSourceTypeOfFieldType(key, getFieldType()),
			]);
		});
		result = withNarrowedType(result, sourcePath.symbol, sourcePath.keys, getNarrowedSourceType);
		narrowedExpression = followOrigin(source, sourcePath, scopes);
	}
	return result;
}

/**
 * Alle Quellen, deren Feld key den Typ fieldType hat. Schließt fieldType Empty aus, ist das ein
 * Dictionary mit diesem Feld. Sonst passt auch eine leere Quelle und eine ohne das Feld, denn der
 * Zugriff liefert für beide Empty. Ist nicht entscheidbar, ob fieldType Empty enthält, gilt das
 * Weitere: Dann wird höchstens zu wenig verengt.
 */
function getSourceTypeOfFieldType(key: string, fieldType: CompileTimeType): CompileTimeType {
	// Aufgelöst: Ein Parameter steht hier noch als Platzhalter (TypeOf(pair)/inner), über den die
	// Typalgebra die Zuweisung nicht entscheidet.
	const excludesEmpty = isSubtypeOf(builtinEmpty, resolvePlaceholders(fieldType)) === false;
	// complete: false, denn der branch beweist nur diesen einen Fakt - über andere Felder der Quelle
	// ist damit nichts gesagt.
	const dictionaryType = createCompileTimeDictionaryLiteralType({ [key]: { type: fieldType, optional: !excludesEmpty } }, false);
	return excludesEmpty
		? dictionaryType
		: createNormalizedUnionType([builtinEmpty, dictionaryType]);
}

/**
 * Steht der Ausdruck als Name für einen Feldzugriff (record = holder/state), dessen Herkunft,
 * sonst er selbst. Sein Pfad ist bereits der der Herkunft, withNarrowedPath geht von dort aus weiter
 * zu den Quellen darüber: Auch holder ist damit nicht empty.
 */
function followOrigin(
	expression: ParseValueExpression,
	path: AccessPath,
	scopes: SymbolTable[],
): ParseValueExpression {
	// Ein Name mit Schlüsseln im Pfad hat eine Herkunft, die nicht auf ihn selbst zurückführt.
	if (expression.type !== 'reference'
		|| !path.keys.length) {
		return expression;
	}
	const symbol = findSymbolInScopesWithBuiltIns(expression.name.name, scopes)?.symbol;
	return (symbol && getOriginExpression(symbol)) ?? expression;
}

/**
 * Der Ausdruck, aus dem der Wert dieses Symbols stammt - falls das ein Feldzugriff war.
 * Ein Name bezeichnet in JUL genau einen Wert, was über ihn gilt, gilt also auch über seine
 * Herkunft. Nur für Feldzugriffe, denn zwei Aufrufe sind zwei Werte.
 */
function getOriginExpression(symbol: SymbolDefinition): ParseValueExpression | undefined {
	const definition = symbol.definition;
	if (definition?.type !== 'definition') {
		return undefined;
	}
	const value = definition.value;
	return value?.type === 'nestedReference'
		? value
		: undefined;
}

/**
 * Eine neue Umgebung mit allem, was daraus folgt, dass diese Bedingung im branch den Typ
 * getConditionType hat. Stammt sie aus einem Prädikataufruf, bekommt dessen Subjekt ifTrue, wenn sie
 * true ist, und verliert excludedIfFalse, wenn sie false ist. Ist das Subjekt selbst eine solche
 * Bedingung (x.equal().not()), geht es dort weiter. Bei and bzw. or folgt aus true bzw. false
 * dasselbe für jeden Operanden. Ist der Wert nicht entschieden, bleibt jeder Typ, wie er ist.
 */
function withNarrowedCondition(
	checkResult: CheckResult,
	narrowedTypes: NarrowedTypes | undefined,
	condition: ParseValueExpression,
	getConditionType: () => CompileTimeType,
	scopes: SymbolTable[],
): NarrowedTypes | undefined {
	const call = getConditionCall(condition, scopes);
	if (!call) {
		return narrowedTypes;
	}
	const junction = getJunction(call);
	if (junction) {
		const sharedResultType = junction.sharedResult
			? coreBuiltInSymbolTypes.true!
			: coreBuiltInSymbolTypes.false!;
		const getOperandType = createLazyType(() =>
			isSubtypeOf(getConditionType(), sharedResultType) === true
				? sharedResultType
				: builtinBoolean);
		let result = narrowedTypes;
		for (const operand of junction.operands) {
			result = withNarrowedCondition(checkResult, result, operand, getOperandType, scopes);
		}
		return result;
	}
	const predicateCall = getPredicateCall(checkResult, call);
	if (!predicateCall) {
		return narrowedTypes;
	}
	const subject = predicateCall.subject;
	const subjectPath = getAccessPath(subject, scopes);
	const facts = predicateCall.facts;
	const getSubjectNarrowedType = createLazyType(() => {
		// Aufgelöst: Ein Parameter steht hier noch als Platzhalter, und unter Not entscheidet die
		// Typalgebra die Zuweisung erst über den aufgelösten Typ.
		const currentType = resolvePlaceholders((subjectPath && getNarrowedType(narrowedTypes, subjectPath.symbol, subjectPath.keys))
			?? getTypeInfo(checkResult, subject)?.type
			?? builtinAny);
		const conditionType = getConditionType();
		if (isSubtypeOf(conditionType, coreBuiltInSymbolTypes.true!) === true) {
			return createNormalizedIntersectionType([currentType, facts.ifTrue]);
		}
		if (facts.excludedIfFalse
			&& isSubtypeOf(conditionType, coreBuiltInSymbolTypes.false!) === true) {
			return createNormalizedIntersectionType([
				currentType,
				createCompileTimeComplementType(facts.excludedIfFalse),
			]);
		}
		return currentType;
	});
	const result = subjectPath
		? withNarrowedPath(checkResult, narrowedTypes, subject, getSubjectNarrowedType, scopes)
		: narrowedTypes;
	return withNarrowedCondition(checkResult, result, subject, getSubjectNarrowedType, scopes);
}

/**
 * Die geschriebenen Werte einer Kollektion, Index für Index.
 * undefined, wenn sich kein Ausdruck zuordnen lässt - dann wird weder verengt noch gemeldet.
 */
function getWrittenArguments(args: ParseValueExpression | undefined): ParseValueExpression[] | undefined {
	// Leere Klammern, etwa nach einem Präfix-Argument: value.equal()
	if (args?.type === 'empty') {
		return [];
	}
	if (args?.type !== 'list') {
		return undefined;
	}
	// Ein Spread verschiebt alle folgenden Indizes unbekannt weit, damit ist keinem Element
	// mehr ein Ausdruck zuzuordnen.
	if (args.values.some(value => value.type === 'spread')) {
		return undefined;
	}
	return args.values as ParseValueExpression[];
}

/**
 * Der Typ, den Argument argumentIndex in diesem branch erfüllen muss.
 * undefined = der branch sagt nichts über dieses Argument aus, es wird also nicht verengt.
 */
function getBranchArgumentType(
	paramsType: CompileTimeType,
	argumentIndex: number,
): CompileTimeType | undefined {
	const rawArgumentType = getRawBranchArgumentType(paramsType, argumentIndex);
	// Ein Funktionswert im Kopf ist hier schon ein Prädikat (valueOf), mit dem geschnitten und
	// das abgezogen werden kann wie jeder andere Typ.
	return rawArgumentType && resolveAlias(rawArgumentType);
}

/**
 * Der Parametertyp aus dem geprüften params-Ausdruck. Ein Listenliteral als Kopf wird zur
 * Parameterliste ohne Namen (siehe createUnnamedParametersType).
 */
function getHeadParamsType(checkResult: CheckResult, params: ParseFunctionLiteral['params']): CompileTimeType {
	const paramsType = valueOf(getTypeInfo(checkResult, params)!.type);
	return params.type === 'list'
		? createUnnamedParametersType(paramsType)
		: paramsType;
}

function getRawBranchArgumentType(
	paramsType: CompileTimeType,
	argumentIndex: number,
): CompileTimeType | undefined {
	if (!isParametersType(paramsType)) {
		// Typ-Kopf: beschreibt die Argumentkollektion, das Argument ist deren Element
		return getElementTypeAtIndex(paramsType, argumentIndex);
	}
	const singleNames = paramsType.singleNames;
	const rest = paramsType.rest;
	if (!singleNames.length
		&& !rest) {
		// catchAll () => ...: matcht jede Kollektion und bindet nichts
		return undefined;
	}
	const singleName = singleNames[argumentIndex];
	if (singleName) {
		return singleName.type;
	}
	return rest
		? getElementTypeAtIndex(rest.type, argumentIndex - singleNames.length)
		: undefined;
}

//#region erwarteter Typ

/**
 * Any verlangt nichts und zählt deshalb wie kein erwarteter Typ. Das spart die Arbeit in allen
 * Teilbäumen unter Any-Parametern.
 */
function toExpectedType(type: CompileTimeType | undefined): CompileTimeType | undefined {
	return type && type.julType !== 'any'
		? type
		: undefined;
}

/**
 * Wendet getChildType auf jeden Zweig einer Union an. Zweige ohne Ergebnis fallen weg, sie können
 * das Literal nicht aufnehmen (z.B. Empty bei Or([] List(X))).
 */
function getExpectedChildTypeOfUnion(
	choiceTypes: CompileTimeType[],
	getChildType: (choiceType: CompileTimeType) => CompileTimeType | undefined,
): CompileTimeType | undefined {
	const childTypes: CompileTimeType[] = [];
	for (const choiceType of choiceTypes) {
		const childType = getChildType(choiceType);
		if (childType) {
			childTypes.push(childType);
		}
	}
	switch (childTypes.length) {
		case 0:
			return undefined;
		case 1:
			return childTypes[0];
		default:
			return createNormalizedUnionType(childTypes);
	}
}

/**
 * Der erwartete Typ des Elements an Position index eines Listen-Literals bzw. des Arguments an
 * Position index einer Argumentliste.
 */
function getExpectedElementType(
	expectedType: CompileTimeType | undefined,
	index: number,
): CompileTimeType | undefined {
	if (!expectedType) {
		return undefined;
	}
	const type = resolveAlias(expectedType);
	switch (type.julType) {
		case 'list':
			return toExpectedType(type.ElementType);
		case 'tuple':
			return toExpectedType(type.ElementTypes[index]);
		case 'parameters':
			return toExpectedType(getRawBranchArgumentType(type, index));
		case 'or':
			return getExpectedChildTypeOfUnion(type.ChoiceTypes, choiceType =>
				getExpectedElementType(choiceType, index));
		default:
			return undefined;
	}
}

/**
 * Der erwartete Typ eines Elements hinter einem Spread, dessen Position damit unbekannt ist. Das
 * geht nur, wo jede in Frage kommende Position dasselbe verlangt: bei List(X) und beim
 * Rest-Parameter, sofern der erste Spread nicht vor ihm beginnt.
 */
function getExpectedElementTypeAfterSpread(
	expectedType: CompileTimeType | undefined,
	/**
	 * Position des ersten Spreads, samt Präfix-Argument.
	 */
	firstSpreadIndex: number,
): CompileTimeType | undefined {
	if (!expectedType) {
		return undefined;
	}
	const type = resolveAlias(expectedType);
	switch (type.julType) {
		case 'list':
			return toExpectedType(type.ElementType);
		case 'parameters':
			if (!type.rest || firstSpreadIndex < type.singleNames.length) {
				return undefined;
			}
			return getExpectedElementTypeAfterSpread(type.rest.type, firstSpreadIndex - type.singleNames.length);
		case 'or':
			return getExpectedChildTypeOfUnion(type.ChoiceTypes, choiceType =>
				getExpectedElementTypeAfterSpread(choiceType, firstSpreadIndex));
		default:
			return undefined;
	}
}

/**
 * Der erwartete Typ des Felds fieldName eines Dictionary-Literals bzw. des benannten Arguments
 * fieldName.
 */
function getExpectedFieldType(
	expectedType: CompileTimeType | undefined,
	fieldName: string,
): CompileTimeType | undefined {
	if (!expectedType) {
		return undefined;
	}
	const type = resolveAlias(expectedType);
	switch (type.julType) {
		case 'dictionaryLiteral':
			return toExpectedType(getOwnField(type.FieldTypes, fieldName));
		case 'dictionary':
			return toExpectedType(type.ElementType);
		case 'parameters':
			return toExpectedType(type.singleNames.find(parameter => parameter.name === fieldName)?.type);
		case 'or':
			return getExpectedChildTypeOfUnion(type.ChoiceTypes, choiceType =>
				getExpectedFieldType(choiceType, fieldName));
		default:
			return undefined;
	}
}

/**
 * Der Funktionstyp, den ein Funktionsliteral erfüllen muss. Aus einer Union zählen nur die
 * Zweige, die ein Funktionsliteral aufnehmen können. Bleiben mehrere, ist nicht entscheidbar,
 * welcher gemeint ist - dann gibt es keinen.
 */
function getExpectedFunctionType(expectedType: CompileTimeType | undefined): CompileTimeFunctionType | undefined {
	if (!expectedType) {
		return undefined;
	}
	const type = resolveAlias(expectedType);
	if (isFunctionType(type)) {
		return type;
	}
	if (!isUnionType(type)) {
		return undefined;
	}
	const functionTypes = type.ChoiceTypes
		.map(choiceType => resolveAlias(choiceType))
		.filter(isFunctionType);
	return functionTypes.length === 1
		? functionTypes[0]
		: undefined;
}

/**
 * Die ausgeschriebenen Feldnamen eines Dictionary-Literals.
 * undefined bei einem Spread, dessen Felder sind nicht ausgeschrieben.
 */
function getWrittenFieldNames(dictionary: ParseDictionaryLiteral): Set<string> | undefined {
	const fieldNames = new Set<string>();
	for (const field of dictionary.fields) {
		if (field.type === 'spread') {
			return undefined;
		}
		const fieldName = getCheckedEscapableName(field.name);
		if (fieldName !== undefined) {
			fieldNames.add(fieldName);
		}
	}
	return fieldNames;
}

/**
 * Sortiert aus einer Union die Zweige aus, die ein Dictionary-Literal nicht aufnehmen können:
 * - ein schon inferiertes Feld widerspricht dem Feldtyp des Zweigs (diskriminierte Union:
 *   kind = §a§ passt nicht zu [kind: §b§ ...])
 * - der Zweig verlangt ein Feld, das im Literal nicht ausgeschrieben ist. Nur ein Feld mit ?
 *   darf fehlen.
 * Ein Zweig fällt nur bei einem nachgewiesenen Widerspruch weg.
 */
function narrowExpectedTypeByFields(
	expectedType: CompileTimeType | undefined,
	fieldTypes: CompileTimeDictionary,
	/**
	 * Alle ausgeschriebenen Feldnamen des Literals, auch die noch nicht inferierten.
	 * undefined bei einem Spread im Literal: dessen Felder sind nicht bekannt, es wird dann nicht
	 * auf fehlende Felder geprüft.
	 */
	writtenFieldNames: Set<string> | undefined,
): CompileTimeType | undefined {
	if (!expectedType) {
		return undefined;
	}
	const type = resolveAlias(expectedType);
	if (!isUnionType(type)) {
		return expectedType;
	}
	const matchingChoiceTypes = type.ChoiceTypes.filter(choiceType => {
		const resolvedChoiceType = resolveAlias(choiceType);
		if (isDictionaryType(resolvedChoiceType)) {
			return true;
		}
		if (!isDictionaryLiteralType(resolvedChoiceType)) {
			return false;
		}
		for (const fieldName in fieldTypes) {
			const choiceFieldType = getOwnField(resolvedChoiceType.FieldTypes, fieldName);
			if (choiceFieldType
				&& isSubtypeOf(resolvePlaceholders(fieldTypes[fieldName]!), resolvePlaceholders(choiceFieldType)) === false) {
				return false;
			}
			// Ein geschlossener Zweig nennt alle seine Felder: ein weiteres Feld darf er nur
			// aufnehmen, wenn es Empty sein kann.
			if (!choiceFieldType
				&& resolvedChoiceType.complete
				&& isSubtypeOf(resolvePlaceholders(fieldTypes[fieldName]!), builtinEmpty) === false) {
				return false;
			}
		}
		if (writtenFieldNames) {
			// Ein Pflichtfeld muss im Literal stehen, auch wenn sein Typ Empty zulässt. Nur ein Feld mit ?
			// darf fehlen.
			for (const fieldName in resolvedChoiceType.Fields) {
				if (!writtenFieldNames.has(fieldName)
					&& !resolvedChoiceType.Fields[fieldName]!.optional) {
					return false;
				}
			}
		}
		return true;
	});
	switch (matchingChoiceTypes.length) {
		case 0:
			return undefined;
		case 1:
			return matchingChoiceTypes[0];
		default:
			return matchingChoiceTypes.length === type.ChoiceTypes.length
				? expectedType
				: createNormalizedUnionType(matchingChoiceTypes);
	}
}

/**
 * Der erwartete Typ eines Arguments, instanziiert mit den bisher bekannten Argumenten des Aufrufs:
 * bei einem Callback dessen Parametertypen, sonst der Parametertyp selbst (value: TypeOf(stream$)/ValueType
 * wird zu value: Integer).
 */
function instantiateExpectedArgument(
	calledFunction: CompileTimeType,
	argsType: CompileTimeType,
	expectedType: CompileTimeType | undefined,
	argument: ParseValueExpression,
): CompileTimeType | undefined {
	if (argument.type === 'functionLiteral') {
		return instantiateExpectedCallback(calledFunction, argsType, expectedType);
	}
	return expectedType && dereferenceArgumentTypesNested(calledFunction, argsType, expectedType);
}

/**
 * Die Zweige einer aufgerufenen Union von Funktionen (?(mode) [§and§] => all [§or§] => exists).
 * undefined, wenn der Typ keine Union ist oder ein Zweig keine Funktion.
 */
function getUnionFunctionChoices(calledType: CompileTimeType): CompileTimeFunctionType[] | undefined {
	const type = resolveAlias(calledType);
	if (!isUnionType(type)) {
		return undefined;
	}
	const choices = type.ChoiceTypes.map(resolveAlias);
	return choices.every(isFunctionType)
		? choices as CompileTimeFunctionType[]
		: undefined;
}

/**
 * Fasst die erwarteten Typen eines Arguments aus den Zweigen einer aufgerufenen Union von Funktionen
 * zusammen. Ein Funktionsliteral braucht einen eindeutigen Callback-Parametertyp: stimmen die
 * Parameter der Zweige überein, gilt der des ersten, sonst gibt es keine Erwartung.
 */
function mergeExpectedArgumentTypes(
	expectedTypes: (CompileTimeType | undefined)[],
	argument: ParseValueExpression,
): CompileTimeType | undefined {
	const definedTypes = expectedTypes.filter(isDefined);
	if (definedTypes.length !== expectedTypes.length) {
		return undefined;
	}
	if (argument.type !== 'functionLiteral') {
		return createNormalizedUnionType(definedTypes);
	}
	const [first, ...others] = definedTypes.map(getExpectedFunctionType);
	return first && others.every(other => other && typeEquals(other.ParamsType, first.ParamsType))
		? first
		: undefined;
}

/**
 * Instanziiert die Parametertypen eines erwarteten Callbacks mit den Argumenten des Aufrufs, so
 * dass (value: TypeOf(values)/ElementType) zu (value: Integer) wird. Wie bei
 * dereferenceCallbackParams nur diese eine Ebene (beide über instantiateCallbackSignature). Was sich
 * nicht instanziieren lässt, bleibt roh.
 */
function instantiateExpectedCallback(
	calledFunction: CompileTimeType,
	argsType: CompileTimeType,
	expectedType: CompileTimeType | undefined,
): CompileTimeType | undefined {
	const expectedFunctionType = getExpectedFunctionType(expectedType);
	if (!expectedFunctionType) {
		return expectedType;
	}
	return instantiateCallbackSignature(calledFunction, argsType, expectedFunctionType);
}

//#endregion erwarteter Typ

/**
 * Was aus dem Ergebnis dieses Funktionsliterals als Prädikat folgt, je Richtung getrennt.
 * Erkannt werden bewusst nur die einfachsten Formen: ein Parameter, Rumpf genau ein branching über
 * eben diesen Parameter oder genau ein Aufruf, der ihn einem Prädikat übergibt. undefined ("keine
 * Aussage") ist überall erlaubt, zu klein bzw. zu groß wäre der Fehler, der verengt, wo nichts folgt.
 */
function getPredicateFacts(
	checkResult: CheckResult,
	expression: ParseFunctionLiteral,
	returnType: CompileTimeType,
): PredicateFacts | undefined {
	const params = expression.params;
	if (params.type !== 'parameters'
		|| params.singleFields.length !== 1
		|| params.rest) {
		return undefined;
	}
	const body = expression.body.length === 1
		? expression.body[0]
		: undefined;
	const parameterName = params.singleFields[0]!.name.name;
	if (body?.type === 'functionCall') {
		return getPredicateFactsFromCall(checkResult, body, parameterName, returnType);
	}
	if (body?.type !== 'branching') {
		return undefined;
	}
	const branching = body;
	// Die Aussage gilt dem Parameter, also muss genau er gebrancht werden.
	const branchedValues = getWrittenArguments(branching.args);
	const branchedValue = branchedValues?.length === 1
		? branchedValues[0]
		: undefined;
	if (branchedValue?.type !== 'reference'
		|| branchedValue.name.name !== parameterName) {
		return undefined;
	}
	// Die Laufzeit matcht ein Prädikat in Typ-Position mit einer Wahrheitsprüfung. Damit würde
	// auch der Error eines nicht erschöpfenden branchings matchen, für einen Wert, den kein
	// branch nennt - ifTrue wäre dann zu klein. Steht hinter den Formprüfungen, weil es die
	// einzige teure Bedingung ist.
	if (isSubtypeOf(resolvePlaceholders(returnType), builtinBoolean) !== true) {
		return undefined;
	}
	const ifTrueTypes: CompileTimeType[] = [];
	const definitelyTrueTypes: CompileTimeType[] = [];
	const caughtTypes: CompileTimeType[] = [];
	let caughtUnknown = false;
	for (const branch of branching.branches) {
		const branchReturnType = getReturnTypeFromFunctionType(getTypeInfo(checkResult, branch));
		const isLiteral = branchReturnType.julType === 'booleanLiteral';
		const isAlwaysFalse = isLiteral && !branchReturnType.value;
		const branchValueType = getBranchArgumentType(
			getParamsType(getTypeInfo(checkResult, branch) && resolvePlaceholders(getTypeInfo(checkResult, branch)!.type)),
			0);
		if (!branchValueType) {
			if (!isAlwaysFalse) {
				// Ein branch, der alles matcht und true liefern kann (der Rest hinter einem Wächter):
				// Er bekommt genau das, was die vorherigen branches nicht abfangen. Steht das nicht
				// fest, kann der Wert alles sein.
				if (caughtUnknown
					|| !caughtTypes.length) {
					return undefined;
				}
				const restType = createCompileTimeComplementType(createNormalizedUnionType(caughtTypes));
				ifTrueTypes.push(restType);
				if (isLiteral) {
					definitelyTrueTypes.push(restType);
				}
				caughtUnknown = true;
				continue;
			}
			// Was dieser branch abfängt, steht nicht fest - danach ist kein branch mehr
			// nachweislich erreichbar.
			caughtUnknown = true;
			continue;
		}
		if (!isAlwaysFalse) {
			// Alles, was nicht nachweislich false ist, zählt mit: das macht ifTrue höchstens
			// größer, und zu groß ist beim Schneiden harmlos.
			ifTrueTypes.push(branchValueType);
		}
		if (isLiteral
			&& branchReturnType.value
			&& !caughtUnknown) {
			// Nachweislich true - aber nur für Werte, die keiner der vorherigen branches
			// abfängt, denn _branch nimmt den ersten Treffer.
			definitelyTrueTypes.push(caughtTypes.length
				? createNormalizedIntersectionType([
					branchValueType,
					createCompileTimeComplementType(createNormalizedUnionType(caughtTypes)),
				])
				: branchValueType);
		}
		caughtTypes.push(branchValueType);
	}
	if (!ifTrueTypes.length) {
		return undefined;
	}
	return {
		ifTrue: createNormalizedUnionType(ifTrueTypes),
		excludedIfFalse: definitelyTrueTypes.length
			? createNormalizedUnionType(definitelyTrueTypes)
			: undefined,
	};
}

/**
 * Rumpf ist genau ein Aufruf, der den Parameter an die Stelle übergibt, über die das gerufene
 * Prädikat etwas aussagt, direkt oder über weitere Prädikate (value.equal().not()).
 */
function getPredicateFactsFromCall(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	parameterName: string,
	returnType: CompileTimeType,
): PredicateFacts | undefined {
	const facts = getParameterFactsOfCall(checkResult, call, parameterName);
	if (!facts
		|| isSubtypeOf(resolvePlaceholders(returnType), builtinBoolean) !== true) {
		return undefined;
	}
	return facts;
}

/**
 * Was das Ergebnis dieses Aufrufs über den Parameter aussagt: Ist das Subjekt des Prädikats selbst
 * ein Aufruf, gilt, was dessen Ergebnis über den Parameter aussagt, gesehen durch dieses Prädikat.
 */
function getParameterFactsOfCall(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	parameterName: string,
): PredicateFacts | undefined {
	const predicateCall = getPredicateCall(checkResult, call);
	const subject = predicateCall?.subject;
	if (subject?.type === 'reference') {
		return subject.name.name === parameterName
			? predicateCall!.facts
			: undefined;
	}
	if (subject?.type !== 'functionCall') {
		return undefined;
	}
	const subjectFacts = getParameterFactsOfCall(checkResult, subject, parameterName);
	return subjectFacts && chainPredicateFacts(predicateCall!.facts, subjectFacts);
}

/**
 * Die Aussagen eines inneren Prädikats über seinen Wert, gesehen durch ein äußeres Prädikat über das
 * Boolean des inneren. Es gilt nur, was das äußere über das innere Ergebnis entscheidet:
 * not(value.equal()) ist true genau dann, wenn value.equal() false ist.
 */
function chainPredicateFacts(outer: PredicateFacts, inner: PredicateFacts): PredicateFacts | undefined {
	const trueType = coreBuiltInSymbolTypes.true!;
	const falseType = coreBuiltInSymbolTypes.false!;
	// Ist das äußere true, liegt das innere Ergebnis in outer.ifTrue.
	const ifTrue = isSubtypeOf(outer.ifTrue, trueType) === true
		? inner.ifTrue
		: isSubtypeOf(outer.ifTrue, falseType) === true && inner.excludedIfFalse
			? createCompileTimeComplementType(inner.excludedIfFalse)
			: undefined;
	// Ist das äußere false, liegt das innere Ergebnis nicht in outer.excludedIfFalse.
	const outerExcluded = outer.excludedIfFalse;
	const excludedIfFalse = !outerExcluded
		? undefined
		: isSubtypeOf(trueType, outerExcluded) === true
			? inner.excludedIfFalse
			: isSubtypeOf(falseType, outerExcluded) === true
				? createCompileTimeComplementType(inner.ifTrue)
				: undefined;
	if (!ifTrue
		&& !excludedIfFalse) {
		return undefined;
	}
	return {
		// Any als Obermenge sagt nichts aus, ist aber nie falsch.
		ifTrue: ifTrue ?? builtinAny,
		excludedIfFalse: excludedIfFalse,
	};
}

interface PredicateCall {
	/** Das Argument, über das das gerufene Prädikat etwas aussagt */
	readonly subject: ParseValueExpression;
	readonly facts: PredicateFacts;
}

/**
 * Was ein Aufruf eines Prädikats über eines seiner Argumente aussagt: Fakten einer JUL-Funktion
 * gelten unverändert (Argument 0), die Zusicherung eines Builtins (Is) wird mit den Argumenten des
 * Aufrufs instanziiert. Die billigen Formprüfungen stehen vorn, denn sie laufen für jedes
 * Funktionsliteral mit einem Aufruf als Rumpf und für jeden Aufruf, über den gebrancht wird.
 */
function getPredicateCall(checkResult: CheckResult, call: ParseFunctionCall): PredicateCall | undefined {
	const calleeType = getTypeInfo(checkResult, call.functionExpression) && resolveAlias(getTypeInfo(checkResult, call.functionExpression)!.type);
	if (!calleeType
		|| !isFunctionType(calleeType)
		|| (!calleeType.contract && !calleeType.predicate)) {
		return undefined;
	}
	const writtenArgs = getWrittenArguments(call.arguments);
	if (!writtenArgs) {
		return undefined;
	}
	const args = call.prefixArgument
		? [call.prefixArgument, ...writtenArgs]
		: writtenArgs;
	const contract = calleeType.contract;
	const parameterIndex = contract?.parameterIndex ?? 0;
	const subject = args[parameterIndex];
	if (!subject) {
		return undefined;
	}
	if (!contract) {
		return calleeType.predicate && {
			subject: subject,
			facts: calleeType.predicate,
		};
	}
	// Die Zusicherung ist exakt (true und false sagen beide etwas), solange die übrigen Argumente
	// feststehen. x.equal(n) mit n: Integer hieße sonst bei false "x ist kein Integer".
	const hasOnlySingletonOthers = args.every((otherArgument, index) =>
		index === parameterIndex
		|| (getTypeInfo(checkResult, otherArgument) !== undefined
			&& isSingletonValue(resolvePlaceholders(getTypeInfo(checkResult, otherArgument)!.type))));
	if (!hasOnlySingletonOthers) {
		return undefined;
	}
	const argsType = bindReceiver(getTypeInfo(checkResult, call.prefixArgument)?.type, getTypeInfo(checkResult, call.arguments)?.type ?? builtinAny);
	const rawContractType = dereferenceArgumentTypesNested(calleeType, argsType, contract.type);
	// Die Länge eines Parameters steht im Rumpf noch als Platzhalter (LengthOf(TypeOf(values))) und
	// bekommt ihren Längen-Term erst beim Auflösen. Ebenso die Schlüssel eines Parameters
	// (KeyOf(dictionary) bei hasField). Nur dann auflösen, das kostet sonst bei jedem Prädikataufruf.
	const contractType = hasUndecidableBound(rawContractType)
		|| (rawContractType.julType === 'keyOf' && rawContractType.isDeferred)
		? resolvePlaceholders(rawContractType)
		: rawContractType;
	if (isDeferredType(contractType)
		|| hasUndecidableBound(contractType)) {
		return undefined;
	}
	return {
		subject: subject,
		facts: {
			ifTrue: contractType,
			excludedIfFalse: contractType,
		},
	};
}

/**
 * Der Aufruf, aus dem der Wert einer Bedingung stammt: der Aufruf selbst oder die Definition, auf
 * die sie verweist. Ein Name bezeichnet in JUL genau einen Wert, das Ergebnis des Aufrufs gilt also
 * auch im branching über den Namen.
 */
function getConditionCall(
	condition: ParseValueExpression,
	scopes: SymbolTable[],
): ParseFunctionCall | undefined {
	if (condition.type === 'functionCall') {
		return condition;
	}
	if (condition.type !== 'reference') {
		return undefined;
	}
	// Ein Builtin ist in der core-lib definiert, deren Knoten nicht im Ergebnis dieser Datei stehen.
	const found = findSymbolInScopesWithBuiltIns(condition.name.name, scopes);
	const definition = found && !found.isBuiltIn
		? found.symbol.definition
		: undefined;
	return definition?.type === 'definition'
		&& definition.value?.type === 'functionCall'
		? definition.value
		: undefined;
}

/**
 * Bezeichnet der Typ genau einen Wert? Ein Literal, oder die Länge einer Liste mit Längen-Term
 * (plus Konstante): Der Term gehört zu einem bestimmten, unveränderlichen Wert, seine Länge steht also
 * fest, auch wenn sie unbekannt ist. Eine Länge ohne Term gilt für jede Liste gleichen Typs. Ebenso
 * ein Dictionary mit Term: Seine Schlüssel stehen fest (hasField), auch wenn
 * es leer sein kann (dann hat es keine).
 */
function isSingletonValue(type: CompileTimeType): boolean {
	switch (type.julType) {
		case 'booleanLiteral':
		case 'integerLiteral':
		case 'floatLiteral':
		case 'textLiteral':
			return true;
		case 'dictionary':
			return type.Keys !== undefined;
		case 'or': {
			const dictionaries = type.ChoiceTypes.filter(choice => choice.julType !== 'empty');
			const first = dictionaries[0];
			return first?.julType === 'dictionary'
				&& first.Keys !== undefined
				&& dictionaries.every(choice => choice.julType === 'dictionary' && choice.Keys === first.Keys);
		}
		case 'lengthOf':
			return isLengthTermOf(type);
		default:
			return false;
	}
}

function isLengthTermOf(type: CompileTimeLengthOfType): boolean {
	return type.Source.julType === 'list'
		&& type.Source.Length !== undefined;
}

/**
 * Eine Grenze, deren Wert kein Literal ihrer Familie ist (GreaterInteger(1.5)), kann die Typalgebra
 * nicht entscheiden: Die Verengung damit wäre nicht falsch, aber unbrauchbar. Eine Integer-Grenze über
 * einen Längen-Term entscheidet sie dagegen, sobald der Index dieselbe Länge trifft.
 */
function hasUndecidableBound(type: CompileTimeType): boolean {
	switch (type.julType) {
		case 'bound':
			if (type.Family === 'integer'
				&& type.Value.julType === 'lengthOf') {
				return !isLengthTermOf(type.Value);
			}
			return type.Value.julType !== (type.Family === 'integer' ? 'integerLiteral' : 'floatLiteral');
		case 'or':
		case 'and':
			return type.ChoiceTypes.some(hasUndecidableBound);
		case 'not':
			return hasUndecidableBound(type.SourceType);
		default:
			return false;
	}
}

/**
 * Die native-Signatur, deren Rückgabetyp isCall ist. undefined, wenn Is anderswo steht.
 */
function getContractSignature(isCall: ParseFunctionCall): ParseFunctionTypeLiteral | undefined {
	const signature = isCall.parent;
	if (signature?.type !== 'functionTypeLiteral'
		|| signature.returnType !== isCall) {
		return undefined;
	}
	const nativeCall = signature.parent?.parent;
	if (nativeCall?.type !== 'functionCall'
		|| nativeCall.functionExpression?.type !== 'reference'
		|| nativeCall.functionExpression.name.name !== 'native'
		|| !nativeCall.arguments
		|| getArgValueExpressions(nativeCall.arguments)[0] !== signature) {
		return undefined;
	}
	return signature;
}

/**
 * Is(parameter Typ) als Rückgabetyp einer native-Signatur. Der Typ darf Platzhalter auf die
 * übrigen Parameter enthalten, eingesetzt wird erst in getPredicateFactsFromCall.
 */
function getPredicateContract(checkResult: CheckResult, signature: ParseFunctionTypeLiteral): PredicateContract | undefined {
	const isCall = signature.returnType;
	if (isCall.type !== 'functionCall'
		|| isCall.functionExpression?.type !== 'reference'
		|| isCall.functionExpression.name.name !== 'Is'
		|| signature.params.type !== 'parameters'
		|| !getContractSignature(isCall)) {
		return undefined;
	}
	const [valueArgument, typeArgument] = getWrittenArguments(isCall.arguments) ?? [];
	if (valueArgument?.type !== 'reference'
		|| !getTypeInfo(checkResult, typeArgument)) {
		return undefined;
	}
	const parameterIndex = signature.params.singleFields.findIndex(field =>
		field.name.name === valueArgument.name.name);
	if (parameterIndex === -1) {
		return undefined;
	}
	return {
		parameterIndex: parameterIndex,
		type: valueOf(getTypeInfo(checkResult, typeArgument)!.type),
	};
}

//#endregion branch narrowing

function setInferredType(
	expression: TypedExpression,
	typeContext: TypeContext,
	/**
	 * Was die Stelle verlangt, an der der Ausdruck steht. Pflicht, damit jede Aufrufstelle
	 * ausdrücklich entscheidet, was sie weitergibt.
	 */
	expectedType: CompileTimeType | undefined,
	checkContext: CheckContext,
): void {
	if (getTypeInfo(checkContext.result, expression)) {
		return;
	}
	const checkedExpectedType = toExpectedType(expectedType);
	if (checkedExpectedType) {
		setExpectedType(checkContext.result, expression, checkedExpectedType);
	}
	setTypeInfo(checkContext.result, expression, withExpressionValueTerm(expression, inferType(expression, typeContext, checkContext), typeContext, checkContext));
}

/**
 * Gibt einer Liste oder einem Dictionary, das ein Pfad (values, a/past) liefert, den Term genau
 * dieses Werts: die Länge (docs/backlog/laengen-terme.md), die Schlüssel (KeyOf).
 * Andere Ausdrücke bekommen keinen: Ohne Term beweist ein lengthOf oder keyOf nichts. Nur
 * Wert-Ausdrücke: Ein Parameter- oder Feldtyp darf keinen Term bekommen, sonst passte nur noch genau
 * dieser Wert darauf.
 */
function withExpressionValueTerm(
	expression: TypedExpression,
	typeInfo: TypeInfo,
	typeContext: TypeContext,
	checkContext: CheckContext,
): TypeInfo {
	const type = typeInfo.type;
	// Ein aufgeschobener Typ (etwa die Verengung eines Parameters) bekommt seine Länge beim Auflösen,
	// siehe case 'parameterReference' in traversePlaceholdersUncached.
	if (type.isDeferred) {
		return typeInfo;
	}
	if (!hasTermChoice(type)) {
		return typeInfo;
	}
	let lengthType: CompileTimeType;
	switch (expression.type) {
		case 'reference':
		case 'nestedReference': {
			const path = getAccessPath(expression, typeContext.scopes);
			if (!path) {
				return typeInfo;
			}
			const origin = getTermOrigin(path.symbol, checkContext);
			const name = [origin.name, ...path.keys].join('/');
			lengthType = withValueTerm(type, getPathLengthTerm(origin.key, path.keys, name, origin.global), true);
			break;
		}
		case 'functionCall':
			// Eine Länge aus dem Rückgabetyp entfernen: Die Signatur kann eine Länge des Arguments
			// durchreichen, ohne dass der Rückgabewert dieselbe Liste ist.
			lengthType = withValueTerm(type, undefined, true);
			break;
		default:
			return typeInfo;
	}
	return lengthType === type
		? typeInfo
		: { ...typeInfo, type: lengthType };
}

/**
 * Woran der Term eines Pfads hängt. Eine Top-Level-Bindung über Datei und Name, nicht über das
 * Symbol-Objekt: Dieselbe Datei kann mehrfach geparst sein (jul test mit mehreren Wurzeln, Recheck im
 * Language Server), KeyOf(allCardData) muss trotzdem derselbe Typ bleiben. Ein importierter Name steht
 * für die Definition in seiner Datei, sonst wäre KeyOf(allCardData) in jeder importierenden Datei ein
 * anderer Typ. global: Der Pfad beginnt an einer Top-Level-Bindung, siehe LengthTerm.global.
 */
function getTermOrigin(
	symbol: SymbolDefinition,
	checkContext: CheckContext,
): TermOrigin {
	// Je Symbol nur einmal: Jede Referenz auf eine Liste fragt, und das Auflösen eines Imports rechnet
	// Pfade. Der Eintrag veraltet nicht: Datei und Name ändern sich nur mit dem Import selbst, und der
	// ist dann ein neues Symbol.
	const cached = termOrigins.get(symbol);
	if (cached) {
		return cached;
	}
	const definition = symbol.definition;
	const imported = definition?.type === 'destructuringField'
		? resolveImportBinding(definition, checkContext.filePath, checkContext.documents)
		: undefined;
	const origin = getTermOriginUncached(symbol, definition, imported?.filePath, checkContext.filePath);
	termOrigins.set(symbol, origin);
	return origin;
}

function getTermOriginUncached(
	symbol: SymbolDefinition,
	definition: DefinitionExpression | undefined,
	importedFilePath: string | undefined,
	filePath: string,
): TermOrigin {
	if (importedFilePath
		&& definition?.type === 'destructuringField') {
		const name = definition.source?.name ?? definition.name.name;
		return { key: `${importedFilePath}#${name}`, name: name, global: true };
	}
	const name = getSymbolName(symbol);
	return isTopLevelDefinition(definition)
		? { key: `${filePath}#${name}`, name: name, global: true }
		: { key: symbol, name: name, global: false };
}

interface TermOrigin {
	/** Datei und Name einer Top-Level-Bindung, sonst das Symbol. */
	key: object | string;
	/** Nur zur Anzeige (KeyOf(allCardData)). */
	name: string;
	global: boolean;
}

const termOrigins = new WeakMap<SymbolDefinition, TermOrigin>();

/** Steht die Definition auf oberster Ebene einer Datei, auch als Feld eines Destructurings? */
function isTopLevelDefinition(definition: DefinitionExpression | undefined): boolean {
	if (!definition) {
		return false;
	}
	const node: { parent?: unknown; } | undefined = definition.type === 'destructuringField'
		? definition.parent?.parent
		: definition;
	return node !== undefined
		&& !node.parent;
}

/** Nur für die Anzeige eines Terms (KeyOf(allCardData)). */
function getSymbolName(symbol: SymbolDefinition): string {
	const definition = symbol.definition;
	return definition && 'name' in definition && definition.name && typeof definition.name === 'object' && 'name' in definition.name
		? String(definition.name.name)
		: 'value';
}

// TODO flatten nested or/and
// TODO distribute and>or nesting chain
// TODO merge dictionaries bei and, spread
// TODO resolve dereferences
/**
 * Füllt errors
 */
function inferType(
	expression: TypedExpression,
	typeContext: TypeContext,
	checkContext: CheckContext,
): TypeInfo {
	checkerStats.inferType++;
	// Jeder 256. Ausdruck: selten genug, dass der Aufruf nicht ins Gewicht fällt, oft genug, dass
	// auch bei einer großen Datei mehrmals je Frame-Takt nachgefragt wird.
	if ((checkerStats.inferType & 0xff) === 0) {
		checkContext.onProgress?.();
	}
	const { scopes, narrowedTypes } = typeContext;
	const { documents: parsedDocuments, folder, filePath, referenceIndex } = checkContext;
	const errors = checkContext.file.errors;
	switch (expression.type) {
		case 'binding':
		case 'data':
			// Der Parser konnte die Klammer nicht zu einer Kollektion auflösen und hat es gemeldet.
			return { type: builtinInvalid };
		case 'branching': {
			// union branch return types
			// TODO conditional type?
			const args = expression.args;
			if (args) {
				setInferredType(args, typeContext, undefined, checkContext);
			}
			const branches = expression.branches;
			// Der Rest vor jedem branch, siehe branch-coverage.ts. Die Verengung im Rumpf liest ihn.
			let coverage = createBranchCoverage(getTypeInfo(checkContext.result, args) && resolvePlaceholders(getTypeInfo(checkContext.result, args)!.type));
			branches.forEach(branch => {
				checkContext.result.coverageBeforeBranch.set(branch.id!, coverage);
				setInferredType(branch, typeContext, undefined, checkContext);
				checkIsFunction(checkContext.result, branch, ErrorCode.branchIsNotFunction, 'Expected branch to be a function.', errors);
				const typedHead = getBranchHeadOfFunction(getTypeInfo(checkContext.result, branch) && resolvePlaceholders(getTypeInfo(checkContext.result, branch)!.type));
				// Ein berechneter Wert im Kopf ([values.length().add(1)]) fängt nur diesen einen Wert,
				// sein Typ ist eine Obermenge: Er verengt den eigenen branch, zieht aber nichts ab.
				const head = typedHead.exact
					&& branch.type === 'functionLiteral'
					&& !hasExactHead(checkContext.result, branch)
					? { ...typedHead, exact: false }
					: typedHead;
				// Ein geschriebener catchAll gilt als erreichbar (applyBranchHead), er darf defensiv
				// dastehen. Der Rest eines Rumpfs ist dagegen gewöhnlicher Code: Ist nachweislich nichts
				// mehr übrig, wird er nie ausgeführt.
				const isRestOfBlock = branch.type === 'functionLiteral' && !!branch.isRestOfBlock;
				const restIsCovered = isRestOfBlock
					&& !coverage.afterCatchAll
					&& isCoverageProvablyExhausted(coverage);
				const step = applyBranchHead(coverage, head);
				coverage = step.coverage;
				if (step.unreachable || restIsCovered) {
					errors.push({
						code: ErrorCode.unreachableBranch,
						message: isRestOfBlock
							? 'Unreachable code detected. The branches above already cover every value.'
							: 'Unreachable branch detected.',
						startRowIndex: branch.startRowIndex,
						startColumnIndex: branch.startColumnIndex,
						endRowIndex: branch.endRowIndex,
						endColumnIndex: branch.endColumnIndex,
					});
				}
			});
			if (checkContext.reportBranchingFallback) {
				checkBranchingFallback(checkContext.result, expression, errors);
			}
			const branchReturnTypes = expression.branches.map(branch => {
				return getReturnTypeFromFunctionType(getTypeInfo(checkContext.result, branch));
			});
			// _branch (runtime.ts) gibt Error zurück, wenn kein branch matcht. Das gehört nur
			// dann nicht in den Typ, wenn beweisbar kein Wert von args durchrutschen kann.
			// Nicht entscheidbar zählt als nicht exhaustiv - lieber Error zu viel im Typ als ein
			// unsound weggelassenes Error (Prinzip Freiheit).
			const isExhaustive = isCoverageExhausted(coverage);
			const rawType = createNormalizedUnionType(
				isExhaustive
					? branchReturnTypes
					: [...branchReturnTypes, builtinError]);
			return { type: rawType };
		}
		case 'typeBranching': {
			// Nur als Rückgabetyp erlaubt: dort wird es nie emittiert, anderswo bräuchte es eine
			// Runtime-Implementierung.
			const parent = expression.parent;
			const isReturnType = (parent?.type === 'functionLiteral' || parent?.type === 'functionTypeLiteral')
				&& parent.returnType === expression;
			if (!isReturnType) {
				errors.push({
					code: ErrorCode.typeBranchingOutsideReturnType,
					message: 'Type branching (:?) is only allowed as return type.',
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.startRowIndex,
					endColumnIndex: expression.startColumnIndex + 2,
				});
			}
			const args = expression.args;
			if (args) {
				setInferredType(args, typeContext, undefined, checkContext);
			}
			// Operanden, Köpfe und Ergebnisse werden gelesen wie der Ausdruck hinter ->: als
			// Wertemenge, nicht als Typwert.
			const operands = args
				? getArgValueExpressions(args).map(arg => valueOf(getTypeInfo(checkContext.result, arg)?.type))
				: [];
			const conditionalBranches: ConditionalTypeBranch[] = [];
			expression.branches.forEach(branch => {
				setInferredType(branch, typeContext, undefined, checkContext);
				if (!checkIsFunction(checkContext.result, branch, ErrorCode.branchIsNotFunction, 'Expected branch to be a function.', errors)) {
					return;
				}
				const branchType = resolveAlias(getTypeInfo(checkContext.result, branch)!.type);
				if (!isFunctionType(branchType)) {
					return;
				}
				const paramsType = branchType.ParamsType;
				let head: CompileTimeType;
				if (isParametersType(paramsType) && isUnnamedParameters(paramsType)) {
					// Ein Kopf ohne Namen bindet nichts: [Integer] => Integer. Er bleibt eine Parameterliste
					// und lässt weitere Operanden zu, wie ein Branch-Kopf (createConditionalType).
					head = paramsType;
				}
				else if (isParametersType(paramsType)) {
					// () ist der catchAll. Eine Bindung im Kopf bleibt für ihre Bedeutung auf
					// Typebene frei. Als Kopf gelten dann die Typen der Parameter, damit auf den
					// Fehler keine Folgefehler kommen.
					if (paramsType.singleNames.length || paramsType.rest) {
						head = paramsType.singleNames.length && !paramsType.rest
							? createCompileTimeTupleType(paramsType.singleNames.map(parameter => parameter.type ?? builtinAny))
							: builtinAny;
						errors.push({
							code: ErrorCode.typeBranchHeadBinding,
							message: 'A branch of :? must not bind a name in its head. Use a type as head, e.g. [Integer] => Integer.',
							startRowIndex: branch.startRowIndex,
							startColumnIndex: branch.startColumnIndex,
							endRowIndex: branch.endRowIndex,
							endColumnIndex: branch.endColumnIndex,
						});
					}
					else {
						head = builtinAny;
					}
				}
				else {
					head = valueOf(paramsType);
				}
				conditionalBranches.push({
					Head: head,
					Result: valueOf(branchType.ReturnType),
				});
			});
			return { type: createCompileTimeTypeOfType(createConditionalType(operands, conditionalBranches)) };
		}
		case 'definition': {
			const value = expression.value;
			const name = expression.name.name;
			// Der Typguard vor dem Wert: er legt fest, was der Wert erfüllen muss.
			const typeGuard = expression.typeGuard;
			if (typeGuard) {
				setInferredType(typeGuard, typeContext, undefined, checkContext);
				checkTypeGuardIsType(checkContext.result, typeGuard, errors);
			}
			if (value) {
				const expectedValueType = getTypeInfo(checkContext.result, typeGuard) && valueOf(getTypeInfo(checkContext.result, typeGuard)!.type);
				setInferredType(value, typeContext, expectedValueType, checkContext);
			}
			const circularReference = value && findUnproductiveSelfReferenceInDefinition(value, name);
			if (circularReference) {
				errors.push({
					code: ErrorCode.circularTypeDefinition,
					message: `Circular type definition '${name}'. A type can only refer to itself through a field, list, tuple, stream or function.`,
					startRowIndex: circularReference.startRowIndex,
					startColumnIndex: circularReference.startColumnIndex,
					endRowIndex: circularReference.endRowIndex,
					endColumnIndex: circularReference.endColumnIndex,
				});
			}
			let typeInfo: TypeInfo;
			if (name in coreBuiltInSymbolTypes) {
				const rawType = coreBuiltInSymbolTypes[name]!;
				typeInfo = { type: rawType };
			}
			else {
				if (getTypeInfo(checkContext.result, value)) {
					typeInfo = getTypeInfo(checkContext.result, value)!;
				}
				else {
					// Ohne Wert hat der Parser die Definition schon gemeldet (assignedValue missing).
					typeInfo = { type: builtinInvalid };
				}
			}
			// Ein hingeschriebener TypeGuard ist der Typ des Namens und des Ausdrucks, auch wenn der Wert
			// nicht passt (der Fehler gehört an die Definition, nicht an jede Verwendung). Der Wert wird
			// nur dagegen geprüft, sein inferierter Typ verlässt die Definition nicht - wie beim
			// deklarierten Rückgabetyp. Ohne TypeGuard gilt der inferierte Typ.
			// Siehe docs/design-principles.md, Signatur statt Rumpf.
			const typeGuardInfo = getTypeInfo(checkContext.result, typeGuard);
			let resultTypeInfo: TypeInfo = typeGuardInfo && !(name in coreBuiltInSymbolTypes)
				? { type: valueOf(typeGuardInfo.type) }
				: typeInfo;
			// _ bindet nichts: kein Symbol, keine Namensprüfung, nur der Wert gegen den TypeGuard.
			if (name !== discardName) {
				checkNameDefinedInUpperScope(expression, scopes, errors, name);
				const currentScope = last(scopes);
				const symbol = currentScope[name];
				if (!symbol) {
					throw new Error(`Definition Symbol ${name} not found`);
				}
				// Der beendete Stream gilt für die Prüfung des Werts und für den Typ des Namens.
				typeInfo = withCompletedStream(typeInfo, currentScope, name);
				resultTypeInfo = withCompletedStream(resultTypeInfo, currentScope, name);
				setSymbolTypeInfo(checkContext.result, symbol, resultTypeInfo);
				checkNamingCase(expression.name, resultTypeInfo.type, errors);
			}
			if (typeGuard) {
				const typeGuardType = getTypeInfo(checkContext.result, typeGuard);
				const dereferencedTargetType = typeGuardType && valueOf(resolvePlaceholders(typeGuardType.type));
				const assignability = dereferencedTargetType && isTypeAssignable(resolvePlaceholders(typeInfo.type), dereferencedTargetType);
				if (assignability && assignability.assignable === false) {
					const assignmentError = typeErrorToString(assignability.error);
					// Position wandert beim Abstieg durch verschachtelte Dictionary-Literale auf
					// die innerste noch vorhandene, tatsächlich falsche Stelle (TypeScript/
					// Rust/Elm-Vorbild: eine Diagnose, eine möglichst genaue Position, statt
					// einer zweiten Diagnose mit demselben Text an einer weniger genauen Stelle).
					const innerPosition = dereferencedTargetType && findInnermostErrorPosition(checkContext.result, value);
					const position = innerPosition ?? expression;

					// Ob die umhüllende "Can not assign X to Y."-Zeile fehlt, entscheidet
					// isTypeAssignable bereits an der Quelle (case 'dictionaryLiteral') - hier nur
					// noch die fertige Meldung übernehmen, kein nachträgliches Textschneiden mehr.
					const message = `Definition type mismatch.\n${assignmentError}`;

					errors.push({
						code: ErrorCode.definitionTypeMismatch,
						message,
						startRowIndex: position.startRowIndex,
						startColumnIndex: position.startColumnIndex,
						endRowIndex: position.endRowIndex,
						endColumnIndex: position.endColumnIndex,
					});
				}
				else if (assignability && dereferencedTargetType) {
					reportUnknown(assignability, checkContext, 'Definition', typeInfo.type, dereferencedTargetType, expression);
				}
			}
			return resultTypeInfo;
		}
		case 'destructuring': {
			const value = expression.value;
			if (value) {
				setInferredType(value, typeContext, undefined, checkContext);
			}
			const currentScope = last(scopes);
			let allFieldsResolved = true;
			expression.fields.fields.forEach((field, index) => {
				// TODO spread
				const fieldName = field.name.name;
				if (!fieldName) {
					allFieldsResolved = false;
					return;
				}
				// _ überspringt die Position, gelesen wird nichts.
				if (fieldName === discardName
					&& !field.source) {
					return;
				}
				checkNameDefinedInUpperScope(expression, scopes, errors, fieldName);
				const referenceName = field.source?.name ?? fieldName;
				if (referenceIndex) {
					const localSymbol = currentScope[fieldName];
					if (localSymbol) {
						if (field.source) {
							// Alias: source zeigt auf den Ursprung, name ist eine eigene, unabhängige
							// lokale Identität (siehe resolveCanonicalSymbol in reference-index.ts).
							const imported = resolveImportBinding(field, filePath, parsedDocuments);
							if (imported) {
								referenceIndex.recordReference(imported.symbol, imported.filePath, {
									filePath,
									startRowIndex: field.source.startRowIndex,
									startColumnIndex: field.source.startColumnIndex,
									endRowIndex: field.source.endRowIndex,
									endColumnIndex: field.source.endColumnIndex,
								});
							}
						} else {
							// Kein Alias: der lokale Name ist der geteilte Name, folgt der Importkette.
							const canonical = resolveCanonicalSymbol(localSymbol, filePath, parsedDocuments);
							referenceIndex.recordReference(canonical.symbol, canonical.filePath, {
								filePath,
								startRowIndex: field.name.startRowIndex,
								startColumnIndex: field.name.startColumnIndex,
								endRowIndex: field.name.endRowIndex,
								endColumnIndex: field.name.endColumnIndex,
							});
						}
					}
					if (value && getTypeInfo(checkContext.result, value) && !isImportFunctionCall(value)) {
						recordDestructuringFieldReferences(field, getTypeInfo(checkContext.result, value)!.type, localSymbol, referenceIndex, filePath);
					}
				}
				const valueType: CompileTimeType = getTypeInfo(checkContext.result, value)
					? getTypeInfo(checkContext.result, value)!.type
					: builtinAny;
				// Die Laufzeit greift bei einem Array über die Position zu, sonst über den Namen
				// (_isArray ? _temp[index] : _temp.name) - der Checker prüft deshalb beides.
				// Bei einer offenen Quelle legt sich dereferenceNameFromObject aber auf den Namen
				// fest (a/x), und die Position ginge verloren. Schließt der Typ der Quelle benannte
				// Felder aus, ist jedes Argument ein Array, gelesen wird also über die Position.
				const readsByPosition = isDeferredType(valueType)
					&& !canHaveFieldsBesideEmpty(resolvePlaceholders(valueType));
				// Die Verengung legt ein And über den noch offenen Parameter, erst der aufgelöste Typ
				// kennt seine Felder.
				const lookupType = getLookupType(valueType);
				const fieldType = readsByPosition
					? dereferenceIndexFromObject(index + 1, lookupType)
					: dereferenceNameFromObject(referenceName, lookupType)
					?? dereferenceIndexFromObject(index + 1, lookupType);
				if (!fieldType) {
					allFieldsResolved = false;
					errors.push({
						code: ErrorCode.dereferenceFailed,
						message: `Failed to dereference '${referenceName}' in type ${typeToString(resolvePlaceholders(valueType), 0, 0)}`,
						startRowIndex: field.startRowIndex,
						startColumnIndex: field.startColumnIndex,
						endRowIndex: field.endRowIndex,
						endColumnIndex: field.endColumnIndex,
					});
					return;
				}
				const symbol = currentScope[fieldName]!;
				setSymbolTypeInfo(checkContext.result, symbol, { type: fieldType });
				checkNamingCase(field.name, fieldType, errors);
				const typeGuard = field.typeGuard;
				if (typeGuard) {
					setInferredType(typeGuard, typeContext, undefined, checkContext);
					checkTypeGuardIsType(checkContext.result, typeGuard, errors);
					// TODO check value?
					const assignability = getTypeInfo(checkContext.result, typeGuard) && isTypeAssignable(fieldType, valueOf(resolvePlaceholders(getTypeInfo(checkContext.result, typeGuard)!.type)));
					if (assignability && assignability.assignable === false) {
						errors.push({
							code: ErrorCode.destructuringFieldTypeMismatch,
							message: typeErrorToString(assignability.error),
							startRowIndex: field.startRowIndex,
							startColumnIndex: field.startColumnIndex,
							endRowIndex: field.endRowIndex,
							endColumnIndex: field.endColumnIndex,
						});
					}
				}
			});
			// Erst wenn jeder gewünschte Name im Wert steht, heißt ein übriges Feld "niemand
			// bindet es". Sonst ist der gemeldete Name die Ursache und diese Warnung nur ihre Folge.
			if (allFieldsResolved) {
				checkDiscardedDestructuringFields(value, expression.fields.fields, errors);
			}
			return { type: builtinAny };
		}
		case 'dictionary': {
			const aliasName = getNameFromValue(expression);
			const createDictionary = (fields: CompileTimeFields, complete = true) => createCompileTimeDictionaryLiteralType(
				fields,
				complete,
				{ expression: expression, filePath: filePath, result: checkContext.result },
				aliasName);
			// Das Literal entsteht von links nach rechts: jeder Spread wird auf das bisherige Ergebnis
			// gemergt. undefined heißt, der Typ ist nicht mehr entscheidbar.
			let literalType: CompileTimeType | undefined = createDictionary({});
			// Aufeinanderfolgende Felder werden gesammelt und erst vor dem nächsten Spread bzw. am
			// Ende gemergt. Ein Merge je Feld kopiert jedes Mal alle Felder und normalisiert eine
			// Union jedes Mal neu, das hat parse+check von yugioh mehr als verdreifacht.
			let pendingFields: CompileTimeFields = {};
			const mergePendingFields = () => {
				if (Object.keys(pendingFields).length) {
					literalType = literalType
						&& spreadDictionaryTypes(literalType, createDictionary(pendingFields), createDictionary);
					pendingFields = {};
				}
			};
			// Die schon inferierten und alle ausgeschriebenen Felder, für das Aussortieren einer
			// erwarteten Union.
			const writtenFieldTypes: CompileTimeDictionary = {};
			const writtenFieldNames = getWrittenFieldNames(expression);
			expression.fields.forEach(field => {
				const value = field.value;
				if (value) {
					const fieldName = field.type === 'singleDictionaryField'
						? getCheckedEscapableName(field.name)
						: undefined;
					let expectedFieldType: CompileTimeType | undefined;
					if (fieldName !== undefined) {
						// Aussortieren braucht isTypeAssignable, deshalb nur, wo ein Kind einen eindeutigen
						// Zweig verlangen kann.
						const needsUniqueChoice = value.type === 'functionLiteral'
							|| value.type === 'dictionary'
							|| value.type === 'list';
						const expectedDictionaryType = needsUniqueChoice
							? narrowExpectedTypeByFields(getExpectedType(checkContext.result, expression), writtenFieldTypes, writtenFieldNames)
							: getExpectedType(checkContext.result, expression);
						expectedFieldType = getExpectedFieldType(expectedDictionaryType, fieldName);
					}
					setInferredType(value, typeContext, expectedFieldType, checkContext);
					if (fieldName !== undefined && getTypeInfo(checkContext.result, value)) {
						writtenFieldTypes[fieldName] = getTypeInfo(checkContext.result, value)!.type;
					}
				}
				switch (field.type) {
					case 'singleDictionaryField': {
						const fieldName = getCheckedEscapableName(field.name);
						if (!fieldName) {
							return;
						}
						const fieldType = getTypeInfo(checkContext.result, field.value)?.type ?? builtinAny;
						pendingFields[fieldName] = { type: fieldType, optional: false };
						const fieldSymbol = expression.symbols[fieldName];
						if (!fieldSymbol) {
							throw new Error(`fieldSymbol ${fieldName} not found`);
						}
						setSymbolTypeInfo(checkContext.result, fieldSymbol, { type: fieldType });
						return;
					}
					case 'spread':
						// resolvePlaceholders nötig: sonst wird z.B. eine Parameter-Typreferenz
						// nicht als dictionaryLiteral erkannt und der gesamte Literal-Typ fällt
						// still auf Any zurück (verschluckt dann jeden Folgefehler).
						const valueType = getTypeInfo(checkContext.result, value) && resolvePlaceholders(getTypeInfo(checkContext.result, value)!.type);
						mergePendingFields();
						literalType = literalType
							&& valueType
							&& spreadDictionaryTypes(literalType, valueType, createDictionary);
						return;
					default: {
						const assertNever: never = field;
						throw new Error('Unexpected Dictionary field type ' + (assertNever as ParseDictionaryField).type);
					}
				}
			});
			mergePendingFields();
			if (referenceIndex) {
				recordContextualFieldReferences(checkContext.result, expression, writtenFieldTypes, referenceIndex, filePath);
			}
			return { type: literalType ?? builtinAny };
		}
		case 'dictionaryType': {
			const fields: CompileTimeFields = {};
			expression.fields.forEach(field => {
				switch (field.type) {
					case 'singleDictionaryTypeField': {
						const typeGuard = field.typeGuard;
						if (!typeGuard) {
							return;
						}
						setInferredType(typeGuard, typeContext, undefined, checkContext);
						checkTypeGuardIsType(checkContext.result, typeGuard, errors);
						const fieldName = getCheckedEscapableName(field.name);
						if (!fieldName) {
							return;
						}
						const fieldType = valueOf(getTypeInfo(checkContext.result, typeGuard)?.type);
						fields[fieldName] = { type: fieldType, optional: field.optional ?? false };
						const fieldSymbol = expression.symbols[fieldName];
						if (!fieldSymbol) {
							throw new Error(`fieldSymbol ${fieldName} not found`);
						}
						setSymbolTypeInfo(checkContext.result, fieldSymbol, { type: fieldType });
						return;
					}
					case 'spread': {
						setInferredType(field.value, typeContext, undefined, checkContext);
						// resolvePlaceholders/valueOf nötig: die Quelle steht als Typausdruck
						// (TypeOf(dictionaryLiteral)) da, nicht als Wert - dieselbe Begründung
						// wie beim Spread in case 'dictionary'.
						const spreadType = getTypeInfo(checkContext.result, field.value)
							&& resolveAlias(valueOf(resolvePlaceholders(getTypeInfo(checkContext.result, field.value)!.type)));
						if (isDictionaryLiteralType(spreadType)) {
							for (const key in spreadType.Fields) {
								fields[key] = getOwnLiteralField(spreadType.Fields, key)!;
							}
						}
						else if (spreadType
							&& !spreadType.isDeferred
							&& spreadType.julType !== 'invalid') {
							// Ein Record-Typ ist geschlossen und nennt alle seine Felder. Was kein Record
							// ist, trüge keine Felder bei und würde sonst still ignoriert.
							errors.push({
								code: ErrorCode.dictionaryTypeSpreadNotRecord,
								message: 'Only a record type can be spread into a record type.',
								startRowIndex: field.value.startRowIndex,
								startColumnIndex: field.value.startColumnIndex,
								endRowIndex: field.value.endRowIndex,
								endColumnIndex: field.value.endColumnIndex,
							});
						}
						return;
					}
					default: {
						const assertNever: never = field;
						throw new Error('Unexpected DictionaryType field type ' + (assertNever as ParseDictionaryTypeField).type);
					}
				}
			});
			const aliasName = getNameFromValue(expression);
			const rawType = createCompileTimeTypeOfType(createCompileTimeDictionaryLiteralType(
				fields,
				true,
				{ expression: expression, filePath: filePath, result: checkContext.result },
				aliasName));
			return { type: rawType };
		}
		case 'empty':
			return { type: builtinEmpty };
		case 'field':
			// TODO?
			return { type: builtinEmpty };
		case 'float': {
			const rawType = createFloatLiteral(expression.value);
			return { type: rawType };
		}
		case 'fraction': {
			const rawType = createCompileTimeDictionaryLiteralType(toRequiredFields({
				numerator: createIntegerLiteral(expression.numerator),
				denominator: createIntegerLiteral(expression.denominator),
			}), true);
			return { type: rawType };
		}
		case 'functionCall': {
			// TODO provide args types for conditional/generic/derived type?
			// TODO infer last body expression type for returnType
			const prefixArgument = expression.prefixArgument;
			const functionExpression = expression.functionExpression;
			if (!functionExpression) {
				// Beim Tippen von `a.` fehlt die Funktion noch, das Präfix-Argument braucht die
				// Completion trotzdem inferiert.
				if (prefixArgument) {
					setInferredType(prefixArgument, typeContext, undefined, checkContext);
				}
				return { type: builtinInvalid };
			}
			// Die Funktion vor dem Präfix-Argument: es erwartet ihren ersten Parameter.
			setInferredType(functionExpression, typeContext, undefined, checkContext);
			const selfApplied = !prefixArgument && getSelfAppliedTypeFunction(checkContext.result, functionExpression);
			if (selfApplied) {
				// Die Typfunktion wird selbst noch geprüft, ihr Rückgabetyp steht noch nicht fest:
				// der Aufruf bleibt als Knoten stehen und wird erst beim Zugriff aufgelöst.
				const selfArgs = expression.arguments;
				if (selfArgs) {
					setInferredType(selfArgs, typeContext, undefined, checkContext);
				}
				const selfArgsType = getTypeInfo(checkContext.result, selfArgs)?.type ?? builtinEmpty;
				return {
					type: createCompileTimeTypeOfType(createCompileTimeAliasType(selfApplied.name, selfApplied.symbol, selfApplied.symbolResult, selfArgsType)),
				};
			}
			const isFunction = checkIsFunction(checkContext.result, functionExpression, ErrorCode.valueIsNotFunction, 'Expected a function to call.', errors);
			// Wie typeNotProven nur mit warnUnknown. Ein rekursiver Aufruf sieht den eigenen Typ erst nach
			// dem Rumpf: bis dahin ist er Any, aber nicht unsicher.
			if (checkContext.warnUnknown
				&& resolvePlaceholders(getTypeInfo(checkContext.result, functionExpression)!.type).julType === 'any'
				&& !(functionExpression.type === 'reference'
					&& isSelfReference(functionExpression, functionExpression.name.name))) {
				errors.push({
					code: ErrorCode.callOfAny,
					message: 'Calling a value of type Any is unsafe: it is not known to be a function.',
					startRowIndex: functionExpression.startRowIndex,
					startColumnIndex: functionExpression.startColumnIndex,
					endRowIndex: functionExpression.endRowIndex,
					endColumnIndex: functionExpression.endColumnIndex,
				});
			}
			const functionType = getTypeInfo(checkContext.result, functionExpression)!.type;
			const paramsType = getParamsType(functionType);
			if (prefixArgument) {
				setInferredType(prefixArgument, typeContext, getExpectedElementType(paramsType, 0), checkContext);
			}
			const args = expression.arguments;
			if (!args) {
				return { type: builtinAny };
			}
			//#region erwartete Typen der Argumente
			// Jedes Argument erwartet seinen Parametertyp. Dafür werden die Argumente hier einzeln und
			// in Reihenfolge inferiert, die Argumentliste setzt sie danach nur noch zusammen.
			const argsPrefixCount = prefixArgument ? 1 : 0;
			// Wie bei der Prüfung unten gilt der aufgelöste Empfänger. Ein roher Parameter-Platzhalter
			// ergab den Callback-Parameter nur, solange er allein steht: nach einem Match steht er in
			// einer Schnittmenge (And(values List(X))), und der Elementtyp des Callbacks wäre Any.
			// Preis: im Rumpf einer generischen Funktion ist der Callback-Parameter damit der
			// aufgelöste Typ (bei a: List(Any) also Any) statt TypeOf(a)/ElementType. Der Rückgabetyp
			// am Aufrufort ist davon unabhängig, er wird dort aus den konkreten Argumenten berechnet.
			const prefixArgumentTypeForArgs = getTypeInfo(checkContext.result, prefixArgument)
				&& resolvePlaceholders(getTypeInfo(checkContext.result, prefixArgument)!.type);
			// Bei einer aufgerufenen Union von Funktionen wird pro Zweig erwartet und instanziiert,
			// die Ergebnisse fasst mergeExpectedArgumentTypes zusammen.
			const unionFunctionChoices = getUnionFunctionChoices(functionType);
			const getExpectedArgumentType = (
				getRawType: (paramsType: CompileTimeType) => CompileTimeType | undefined,
				getProvisionalArgsType: () => CompileTimeType,
				value: ParseValueExpression,
			): CompileTimeType | undefined => {
				const expectedTypes = (unionFunctionChoices ?? [functionType]).map(calledFunction => {
					const rawType = getRawType(unionFunctionChoices
						? getParamsType(calledFunction)
						: paramsType);
					return value.type === 'functionLiteral' || rawType?.isDeferred
						? instantiateExpectedArgument(
							calledFunction, bindReceiver(prefixArgumentTypeForArgs, getProvisionalArgsType()), rawType, value)
						: rawType;
				});
				return unionFunctionChoices
					? mergeExpectedArgumentTypes(expectedTypes, value)
					: expectedTypes[0];
			};
			switch (args.type) {
				case 'list': {
					// Ein Spread verschiebt alle folgenden Positionen unbekannt weit.
					let firstSpreadIndex: number | undefined;
					args.values.forEach((value, index) => {
						if (value.type === 'spread') {
							firstSpreadIndex ??= index + argsPrefixCount;
							setInferredType(value.value, typeContext, undefined, checkContext);
							return;
						}
						const expectedArgumentType = getExpectedArgumentType(
							calledParamsType => firstSpreadIndex === undefined
								? getExpectedElementType(calledParamsType, index + argsPrefixCount)
								: getExpectedElementTypeAfterSpread(calledParamsType, firstSpreadIndex),
							// Vorläufige Argumente: die vorherigen sind schon inferiert, die übrigen Any.
							() => createCompileTimeTupleType(args.values.map(otherValue =>
								getTypeInfo(checkContext.result, (otherValue as ParseExpressionBase))?.type ?? builtinAny)),
							value);
						setInferredType(value, typeContext, expectedArgumentType, checkContext);
					});
					break;
				}
				case 'dictionary': {
					const provisionalFieldTypes: CompileTimeDictionary = {};
					args.fields.forEach(field => {
						const value = field.value;
						if (!value) {
							return;
						}
						const fieldName = field.type === 'singleDictionaryField'
							? getCheckedEscapableName(field.name)
							: undefined;
						const expectedArgumentType = getExpectedArgumentType(
							calledParamsType => fieldName === undefined
								? undefined
								: getExpectedFieldType(calledParamsType, fieldName),
							() => createCompileTimeDictionaryLiteralType(toRequiredFields(provisionalFieldTypes), true),
							value);
						setInferredType(value, typeContext, expectedArgumentType, checkContext);
						if (fieldName !== undefined && getTypeInfo(checkContext.result, value)) {
							provisionalFieldTypes[fieldName] = getTypeInfo(checkContext.result, value)!.type;
						}
					});
					break;
				}
				default:
					break;
			}
			//#endregion erwartete Typen der Argumente
			setInferredType(args, typeContext, undefined, checkContext);
			if (!isFunction) {
				// Die Argumente sind inferiert, ihre eigenen Fehler also gemeldet.
				// Alles weitere setzt eine Funktion voraus und wäre wirkungslos.
				return { type: builtinInvalid };
			}
			// Präfix-Argument (z.B. `values` in `values.slice(1)`) referenziert einen eigenen
			// Parameter und bleibt sonst eine abstrakte parameterReference statt des konkreten
			// deklarierten Typs - unaufgelöst in generischen Rückgabetypen der aufgerufenen
			// Funktion (TypeOf(values)/ElementType), als unknown verschluckt von der
			// nestedReference-Rückfallregel in isTypeAssignable. resolvePlaceholders löst über
			// functionRef+Index auf.
			// Nur das Präfix, nicht argsType: args kann selbst generische Typwerte enthalten
			// (z.B. die Signatur eines native-Aufrufs) - die dürfen nicht vorschnell
			// über den eigenen (noch generischen) Deklarationskontext aufgelöst werden.
			const argsType = getTypeInfo(checkContext.result, args)!.type;
			const rawPrefixArgumentType = getTypeInfo(checkContext.result, prefixArgument)?.type;
			const prefixArgumentType = rawPrefixArgumentType && resolvePlaceholders(rawPrefixArgumentType);
			// Die Signaturen der Callback-Parameter werden gegen die konkreten Argumente
			// instanziiert, bevor geprüft wird: ein generischer Parametertyp darin
			// (TypeOf(values)/ElementType) bliebe sonst ein Platzhalter, und die Prüfung liefe als
			// unknown durch - die Kontravarianzprüfung des Callbacks liefe ins Leere.
			// Nur diese eine Ebene, nicht der ganze Baum: traversePlaceholders steigt mit
			// argumentContext bewusst nicht in Funktions- und Parameterknoten ab, weil das die
			// Auflösung des Rückgabetyps (TypeOf(callback)/ReturnType) zerstört.
			// Ab hier ist der Empfänger das erste Argument (wie bei Uniform Function Call Syntax).
			const boundArgsType = bindReceiver(prefixArgumentType, argsType);
			const dereferencedParamsType = dereferenceCallbackParams(functionType, boundArgsType, paramsType);
			const argsAssignability = getArgumentsAssignability(boundArgsType, dereferencedParamsType);
			const hasArgsError = argsAssignability.assignable === false;
			if (argsAssignability.assignable === false) {
				const position = (prefixArgument && findErrorPositionInChild(checkContext.result, prefixArgument))
					?? findInnermostErrorPosition(checkContext.result, args)
					?? expression;
				errors.push({
					code: ErrorCode.argumentTypeMismatch,
					message: `Argument type mismatch.\n${typeErrorToString(argsAssignability.error)}`,
					startRowIndex: position.startRowIndex,
					startColumnIndex: position.startColumnIndex,
					endRowIndex: position.endRowIndex,
					endColumnIndex: position.endColumnIndex,
				});
			}
			else {
				reportUnknown(argsAssignability, checkContext, 'Argument', boundArgsType, dereferencedParamsType, expression);
			}
			// Ein Parameter mit Funktionstyp ist eine Referenz, deren Stelligkeit erst aufgelöst
			// bekannt ist. Aufgelöst wird nur dann, weil es sonst jeden Aufruf verteuert.
			const discardCheckParamsType = paramsType.julType === 'any' && isFunction
				? getParamsType(resolvePlaceholders(functionType))
				: paramsType;
			checkDiscardedArguments(args, discardCheckParamsType, !!prefixArgument, errors);
			// Ein rekursiver Aufruf sieht den eigenen Typ erst nach dem Rumpf: Seine Parameternamen stehen
			// dann nur am Funktionsliteral.
			const calledParameterNames = getKnownFieldNames(discardCheckParamsType)
				?? getSelfReferenceParameterNames(functionExpression);
			checkArgumentOrder(args, calledParameterNames, !!prefixArgument, errors);
			checkSpreadArgument(checkContext.result, args, errors);
			// Name statt Symbol wie bei den übrigen Builtins: `test` zu überschatten ist JUL3203.
			if (functionExpression.type === 'reference'
				&& functionExpression.name.name === 'test') {
				checkTestCall(expression, checkContext.filePath, errors);
			}
			// Wie `test`: Name statt Symbol.
			if (functionExpression.type === 'reference'
				&& functionExpression.name.name === 'assume'
				&& !hasArgsError) {
				checkAssume(expression, prefixArgument ?? getArgValueExpressions(args)[0], boundArgsType, checkContext.filePath, errors);
			}
			// Wie `test`: Name statt Symbol.
			if (functionExpression.type === 'reference'
				&& functionExpression.name.name === 'assert'
				&& !hasArgsError) {
				checkConstantAssert(checkContext.result, expression, boundArgsType, checkContext.filePath, errors);
			}
			const returnType = getReturnTypeFromFunctionCall(expression, functionExpression, checkContext);
			// Für den Rückgabetyp bleibt ein Platzhalter stehen, statt hier schon auf den
			// deklarierten Parametertyp zu fallen: erst der Aufrufort kennt den konkreten Typ,
			// und der generische Rückgabetyp der gerufenen Funktion kann ihn dort exakt
			// weiterrechnen. Geprüft wird weiter gegen den aufgelösten Typ (siehe oben).
			const returnPrefixArgumentType = rawPrefixArgumentType && isDeferredType(rawPrefixArgumentType)
				? rawPrefixArgumentType
				: prefixArgumentType;
			// evaluate generic ReturnType
			const outermostFunctionTypeArg = getArgValueExpressions(args)[0];
			// :> an der äußersten Signatur eines native-Aufrufs ist eine bedingte
			// Zusicherung (Purity folgt den übergebenen Funktionsargumenten), keine unbestimmte -
			// verschachtelte :> an Callback-Parametern derselben Signatur bleiben unknown. Der
			// Klon teilt die Identität des Originals, die parameterReference-Knoten in ParamsType und
			// ReturnType lösen sich also weiter auf.
			const isConditionallyPureSignature = functionExpression.type === 'reference'
				&& functionExpression.name.name === 'native'
				&& outermostFunctionTypeArg?.type === 'functionTypeLiteral'
				&& outermostFunctionTypeArg.arrow === 'unknown';
			const unadjustedReturnType = dereferenceArgumentTypesNested(functionType, bindReceiver(returnPrefixArgumentType, argsType), returnType);
			const resolvedUnadjustedReturnType = resolveAlias(unadjustedReturnType);
			const dereferencedReturnType = isConditionallyPureSignature && isFunctionType(resolvedUnadjustedReturnType)
				? copyFunctionType(resolvedUnadjustedReturnType, { purity: 'pureIfArgsPure' })
				: unadjustedReturnType;
			// Für Hover und Co.: die Signatur, gegen die dieser Aufruf geprüft wurde. Eine Kopie,
			// denn die Platzhalter in Parameter- und Rückgabetyp zeigen auf das Original.
			// Der Aliasname entfällt, er stünde sonst in der Anzeige statt der verengten Typen.
			const resolvedFunctionType = resolveAlias(functionType);
			if (isFunctionType(resolvedFunctionType)) {
				const callSiteParamsType = substituteParameterProjections(
					resolvedFunctionType, functionType, boundArgsType, dereferencedParamsType);
				setCalledFunctionType(checkContext.result, expression, copyFunctionType(resolvedFunctionType, {
					ParamsType: callSiteParamsType,
					ReturnType: dereferencedReturnType,
					aliasName: undefined,
					isDeferred: callSiteParamsType.isDeferred
						|| dereferencedReturnType.isDeferred,
				}));
			}
			// Nur der Emitter-Pfad für benannte Argumente liest sie.
			if (expression.arguments?.type === 'dictionary') {
				setCalledParameterNames(checkContext.result, expression, calledParameterNames);
			}
			const foldedType = tryFoldCall(
				functionExpression, functionType, boundArgsType, hasArgsError);
			const boundReturnType = !foldedType && !hasArgsError
				? bindClosureArguments(functionExpression, functionType, boundArgsType, dereferencedReturnType)
				: undefined;
			return { type: foldedType ?? boundReturnType ?? dereferencedReturnType };
		}
		case 'functionLiteral': {
			const ownSymbols = expression.symbols;
			registerCompletedNames(ownSymbols, expression.body);
			const functionScopes: NonEmptyArray<SymbolTable> = [...scopes, ownSymbols];
			const params = expression.params;
			// Der Funktionstyp entsteht erst nach dem Rumpf. Bis dahin zeigen Parameter und
			// parameterReference auf die Identität, die nur ParamsType trägt.
			const identity = createFunctionIdentity(builtinEmpty, false);
			if (params.type === 'parameters') {
				setFunctionRefForParams(checkContext.result, params, identity, functionScopes);
			}
			// Die Params sagen die Verengung erst aus, sie sehen sie also noch nicht.
			const functionTypeContext: TypeContext = {
				scopes: functionScopes,
				narrowedTypes: narrowedTypes,
			};
			// Untypisierte Parameter bekommen ihren Typ aus dem erwarteten Funktionstyp.
			const expectedFunctionType = getExpectedFunctionType(getExpectedType(checkContext.result, expression));
			setInferredType(params, functionTypeContext, expectedFunctionType?.ParamsType, checkContext);
			const paramsTypeValue = getHeadParamsType(checkContext.result, params);
			checkParamsTypeIsCollection(checkContext.result, params, errors);
			checkTypeHeadPredicates(checkContext.result, params, errors);
			identity.ParamsType = paramsTypeValue;
			identity.sealed = true;
			//#region verengte Typen für branching
			let branchNarrowedTypes = narrowedTypes;
			const branching = expression.parent;
			if (branching?.type === 'branching') {
				// Fehlt der Rest (der branch wird außerhalb der Reihenfolge inferiert), verengt nur der Kopf.
				const coverage = checkContext.result.coverageBeforeBranch.get(expression.id!)
					?? createBranchCoverage(getTypeInfo(checkContext.result, branching.args) && resolvePlaceholders(getTypeInfo(checkContext.result, branching.args)!.type));
				const head = getBranchHead(paramsTypeValue);
				getWrittenArguments(branching.args)?.forEach((argument, argumentIndex) => {
					// Der Parameter an dieser Stelle ist das Argument, er bekommt im Rumpf denselben Typ:
					// seinen Kopf, geschnitten mit dem, was die Arme davor übrig lassen.
					const parameter = params.type === 'parameters'
						? params.singleFields[argumentIndex]
						: undefined;
					if (parameter
						&& parameter.name.name !== discardName) {
						const getParameterNarrowedType = createLazyType(() => {
							const argumentPath = getAccessPath(argument, functionScopes);
							const currentType = (argumentPath && getNarrowedType(narrowedTypes, argumentPath.symbol, argumentPath.keys))
								?? getTypeInfo(checkContext.result, argument)?.type
								?? builtinAny;
							return narrowArgumentType(coverage, head, argumentIndex, currentType);
						});
						branchNarrowedTypes = withNarrowedType(branchNarrowedTypes, findParameterSymbol(parameter, functionScopes), [], getParameterNarrowedType);
					}
					if (!mayNarrowAt(coverage, head, argumentIndex)) {
						return;
					}
					branchNarrowedTypes = withNarrowedCondition(
						checkContext.result,
						branchNarrowedTypes,
						argument,
						() => narrowArgumentType(coverage, head, argumentIndex, getTypeInfo(checkContext.result, argument)?.type ?? builtinBoolean),
						functionScopes);
					const path = getAccessPath(argument, functionScopes);
					if (!path) {
						return;
					}
					// branching.args wird in case 'branching' vor den branches inferiert
					const outerNarrowedTypes = branchNarrowedTypes;
					// verengen heißt schneiden, nicht ersetzen: sonst würde z.B. Any => ... verbreitern
					const getBranchNarrowedType = createLazyType(() => {
						const currentType = getNarrowedType(outerNarrowedTypes, path.symbol, path.keys)
							?? getTypeInfo(checkContext.result, argument)?.type
							?? builtinAny;
						return narrowArgumentType(coverage, head, argumentIndex, currentType);
					});
					branchNarrowedTypes = withNarrowedPath(checkContext.result, branchNarrowedTypes, argument, getBranchNarrowedType, functionScopes);
				});
			}
			//#endregion verengte Typen für branching
			const branchTypeContext: TypeContext = {
				scopes: functionScopes,
				narrowedTypes: branchNarrowedTypes,
			};
			// Der deklarierte Rückgabetyp vor dem Rumpf: er legt fest, was der Rumpf liefern muss.
			// Er darf die Parameter nennen (TypeOf(a)), die sind hier schon inferiert.
			const declaredReturnType = expression.returnType;
			if (declaredReturnType) {
				setInferredType(declaredReturnType, branchTypeContext, undefined, checkContext);
				setDeclaredSignatureOfDefinition(expression, scopes, paramsTypeValue, identity, checkContext.result);
			}
			// Der letzte Ausdruck ist der Rückgabewert: er erwartet den deklarierten Rückgabetyp, sonst
			// den des erwarteten Funktionstyps, sonst als branch, was das branching erwartet. Ein branch
			// bekommt keinen erwarteten Funktionstyp, seine Parameter kommen aus den Argumenten.
			const expectedReturnType = getTypeInfo(checkContext.result, declaredReturnType)
				? valueOf(getTypeInfo(checkContext.result, declaredReturnType)!.type)
				: expectedFunctionType?.ReturnType
				?? (branching?.type === 'branching'
					? getExpectedType(checkContext.result, branching)
					: undefined);
			const lastBodyExpression = last(expression.body);
			expression.body.forEach(bodyExpression => {
				const expectedBodyType = bodyExpression === lastBodyExpression
					? expectedReturnType
					: undefined;
				setInferredType(bodyExpression, branchTypeContext, expectedBodyType, checkContext);
			});
			let purity: CompileTimeFunctionType['purity'] = expression.arrow ?? 'unknown';
			//#region Purity-Inferenz (docs/pure-inference-umsetzung.md Schritt 3)
			// E6: der Dummy-Rumpf importierter TS-Funktionen ist keine Aussage über das JS dahinter -
			// für sie gilt der Pfeil, den der typescript-parser aus dem JSDoc ableitet. @pure heißt
			// dort nur "ruft nichts Unreines außer den übergebenen Funktionen auf".
			if (isTypeScriptFile(filePath)) {
				if (expression.arrow === 'pure'
					&& !canNotHoldFunction(paramsTypeValue)) {
					purity = 'pureIfArgsPure';
				}
			}
			else {
				const bodyPurity = inferBodyPurity(checkContext.result, expression.body, identity);
				// Ein Rumpf, der nur deshalb unentscheidbar ist, weil er eigene funktionswertige
				// Parameter aufruft, ist nicht grundsätzlich unentscheidbar, sondern bedingt rein.
				const conditionallyPure = bodyPurity.purity === 'unknown' && bodyPurity.unknownOnlyFromOwnParameterCalls;
				switch (expression.arrow) {
					case undefined:
					case 'unknown':
						purity = conditionallyPure ? 'pureIfArgsPure' : bodyPurity.purity;
						break;
					case 'impure':
						break;
					case 'pure':
						if (conditionallyPure) {
							// Still herabgesetzt, keine Diagnose: das Ergebnis ist strikt
							// präziser als die geschriebene Zusicherung und erhält das bisherige
							// konservative Verhalten an der Aufrufstelle.
							purity = 'pureIfArgsPure';
						}
						else if (bodyPurity.purity === 'impure') {
							purity = 'impure';
							// expression.returnType ist gesetzt: ein Pfeil bedingt einen Rückgabetyp
							// (functionTypeBodyParser), siehe "Geprüfte Voraussetzungen".
							const declaredReturnType = expression.returnType!;
							const impureExpression = bodyPurity.impureExpression ?? expression;
							errors.push({
								code: ErrorCode.purityMismatch,
								message: 'Purity mismatch.\nThe function is declared pure, but this call is not.',
								startRowIndex: impureExpression.startRowIndex,
								startColumnIndex: impureExpression.startColumnIndex,
								endRowIndex: impureExpression.endRowIndex,
								endColumnIndex: impureExpression.endColumnIndex,
								relatedInformation: {
									message: 'Declared as pure here.',
									startRowIndex: declaredReturnType.startRowIndex,
									startColumnIndex: declaredReturnType.startColumnIndex,
									endRowIndex: declaredReturnType.endRowIndex,
									endColumnIndex: declaredReturnType.endColumnIndex,
								},
							});
						}
						break;
				}
			}
			//#endregion Purity-Inferenz
			//#region Faltbarkeit
			// Ein Funktionsliteral ist faltbar, wenn sein Rumpf kein native-
			// Literal enthält (containsNativeLiteral, die Sicherheitsgrenze) und es nicht aus einer
			// .ts/.js-Datei stammt (deren Rumpf ist ein Emitter-Artefakt, keine Aussage über das
			// tatsächliche JS dahinter). Beides wird hier beim Prüfen des Literals berechnet, nicht
			// erst beim Falten: eine Aufrufstelle in einer anderen Datei kennt filePath nicht mehr.
			// Die dritte Bedingung - jede freie Referenz des Rumpfs lässt sich auflösen - hängt von
			// der Umgebung an der jeweiligen Aufrufstelle ab und wird deshalb nicht hier, sondern
			// im Auswerter geprüft (constant-folding.ts, buildEnvironment).
			// Ein leerer Rumpf ist ungültig und wertet zu Empty aus: gefaltet verdeckte das den Fehler.
			const foldable = !isTypeScriptFile(filePath)
				&& expression.body.length > 0
				&& !expression.body.some(containsNativeLiteral);
			//#endregion Faltbarkeit
			// Ein leerer body ist ungültig, nicht leer (Empty). Invalid als Ergebnis, damit sich der
			// Fehler nicht kaskadierend fortsetzt - beim Tippen ist der Zustand der Normalfall.
			const inferredReturnType: CompileTimeType = getTypeInfo(checkContext.result, last(expression.body))?.type ?? builtinInvalid;
			// Ein deklarierter Rückgabetyp ist der Typ jedes Aufrufs, der Rumpf wird nur dagegen
			// geprüft: Der Aufrufer liest die Signatur, nicht den Rumpf. Ohne Deklaration gilt der
			// Rumpftyp, ohne Längen-Terme: Sie bezeichnen Werte dieses einen Aufrufs
			// (docs/backlog/laengen-terme.md). Nicht bei einem Zweig: Er läuft im Aufruf der
			// umgebenden Funktion, ihre Terme gelten in ihm weiter (Early Exit mit hasField auf einem
			// Parameter). Verlassen sie die Funktion, entfernt sie deren eigener Rückgabetyp.
			let returnType = expression.parent?.type === 'branching'
				? inferredReturnType
				: eraseValueTerms(inferredReturnType);
			if (declaredReturnType) {
				// Roh: Ein Platzhalter (z.B. TypeOf(values)/ElementType) wird je Aufruf aufgelöst,
				// nicht hier mit dem an der Deklaration sichtbaren Parametertyp fest verdrahtet.
				const rawDeclaredReturnType = valueOf(getTypeInfo(checkContext.result, declaredReturnType)!.type);
				const dereferencedDeclaredReturnType = resolvePlaceholders(rawDeclaredReturnType);
				const returnAssignability = isTypeAssignable(resolvePlaceholders(inferredReturnType), dereferencedDeclaredReturnType);
				reportUnknown(returnAssignability, checkContext, 'Return', inferredReturnType, dereferencedDeclaredReturnType, last(expression.body) ?? expression);
				if (returnAssignability.assignable === false) {
					// Markiert wird nur der zurückgegebene Ausdruck (last(body)), nicht die
					// ganze Funktion - sonst ummantelt die mehrzeilige Klammerung (formatErrors)
					// den kompletten Funktionsrumpf statt der tatsächlich betroffenen Stelle.
					const returnedExpression = last(expression.body) ?? expression;
					errors.push({
						code: ErrorCode.returnTypeMismatch,
						message: `Return type mismatch.\n${typeErrorToString(returnAssignability.error)}`,
						startRowIndex: returnedExpression.startRowIndex,
						startColumnIndex: returnedExpression.startColumnIndex,
						endRowIndex: returnedExpression.endRowIndex,
						endColumnIndex: returnedExpression.endColumnIndex,
						// Verweist auf die Deklaration, damit sichtbar wird, WARUM der Zieltyp
						// gilt - besonders bei langen Funktionsrümpfen, wo die Signatur beim
						// Lesen der Rückgabe längst nicht mehr im Bild ist.
						relatedInformation: {
							message: `Declared as ${typeToString(dereferencedDeclaredReturnType, 0, 1)} here.`,
							startRowIndex: declaredReturnType.startRowIndex,
							startColumnIndex: declaredReturnType.startColumnIndex,
							endRowIndex: declaredReturnType.endRowIndex,
							endColumnIndex: declaredReturnType.endColumnIndex,
						},
					});
				}
				// Auch bei einem Fehler: Er gehört an die Rückgabe, nicht zusätzlich an jeden Aufrufer.
				returnType = rawDeclaredReturnType;
			}
			const functionType = createCompileTimeFunctionType(paramsTypeValue, returnType, purity, undefined, {
				identity: identity,
				literal: expression,
				literalResult: checkContext.result,
				foldable: foldable,
				predicate: getPredicateFacts(checkContext.result, expression, returnType),
			});
			return { type: functionType };
		}
		case 'functionTypeLiteral': {
			const functionScopes: NonEmptyArray<SymbolTable> = [...scopes, expression.symbols];
			const params = expression.params;
			const identity = createFunctionIdentity(builtinEmpty, false);
			if (params.type === 'parameters') {
				setFunctionRefForParams(checkContext.result, params, identity, functionScopes);
			}
			const functionTypeContext: TypeContext = {
				scopes: functionScopes,
				narrowedTypes: narrowedTypes,
			};
			setInferredType(params, functionTypeContext, undefined, checkContext);
			const paramsType = getHeadParamsType(checkContext.result, params);
			identity.ParamsType = paramsType;
			identity.sealed = true;
			checkParamsTypeIsCollection(checkContext.result, params, errors);
			// TODO check returnType muss pure sein
			setInferredType(expression.returnType, functionTypeContext, undefined, checkContext);
			const inferredReturnType = getTypeInfo(checkContext.result, expression.returnType)!.type;
			const functionType = createCompileTimeFunctionType(
				paramsType,
				valueOf(inferredReturnType),
				expression.arrow ?? 'unknown',
				undefined,
				{ identity: identity, contract: getPredicateContract(checkContext.result, expression) },
			);
			const rawType = createCompileTimeTypeOfType(functionType);
			return { type: rawType };
		}
		case 'integer': {
			const rawType = createIntegerLiteral(expression.value);
			return { type: rawType };
		}
		case 'list': {
			// TODO error when spread dictionary
			// Ein Spread verschiebt alle folgenden Positionen unbekannt weit.
			let firstSpreadIndex: number | undefined;
			expression.values.forEach((element, index) => {
				if (element.type === 'spread') {
					firstSpreadIndex ??= index;
					setInferredType(element.value, typeContext, undefined, checkContext);
					return;
				}
				const expectedElementType = firstSpreadIndex === undefined
					? getExpectedElementType(getExpectedType(checkContext.result, expression), index)
					: getExpectedElementTypeAfterSpread(getExpectedType(checkContext.result, expression), firstSpreadIndex);
				setInferredType(element, typeContext, expectedElementType, checkContext);
			});

			// Bleibt eine Spread-Quelle bis zum Aufruf offen (z.B. ein eigener Parameter), muss
			// die Aneinanderreihung ebenso offen bleiben - sonst fällt sie hier schon auf den
			// deklarierten Parametertyp zurück, obwohl Concat sie am Aufrufort exakt berechnen
			// könnte (docs/generic-types-through-function-body.md).
			const hasDeferredSpread = expression.values.some(element =>
				element.type === 'spread' && isDeferredType(getTypeInfo(checkContext.result, element.value)!.type));
			if (hasDeferredSpread) {
				const sources = expression.values.map(element =>
					element.type === 'spread'
						? getTypeInfo(checkContext.result, element.value)!.type
						: createCompileTimeTupleType([getTypeInfo(checkContext.result, element)!.type]));
				return { type: concatFromTypes(sources) };
			}

			// Akkumuliere Element-Typen, handle Spreads durch Flattening/Collapsing
			const tupleElements: CompileTimeType[] = [];
			let hasListSpread = false;
			let mayBeEmpty = true;

			for (const element of expression.values) {
				if (element.type !== 'spread') {
					mayBeEmpty = false;
					tupleElements.push(getTypeInfo(checkContext.result, element)!.type);
					continue;
				}
				const sourceType = resolvePlaceholders(getTypeInfo(checkContext.result, element.value)!.type);
				const spreadResult = getSpreadElementTypes(sourceType);
				if (!spreadResult) {
					// Nicht auflösbare Quelle (z.B. Any): fallback zu any
					mayBeEmpty = false;
					tupleElements.push(builtinAny);
					continue;
				}
				if (spreadResult.isListSpread) {
					hasListSpread = true;
				}
				if (!spreadResult.mayBeEmpty) {
					mayBeEmpty = false;
				}
				tupleElements.push(...spreadResult.elementTypes);
			}

			return { type: createSpreadLiteralType(tupleElements, hasListSpread, mayBeEmpty) };
		}
		case 'nestedReference': {
			const source = expression.source;
			setInferredType(source, typeContext, undefined, checkContext);
			const nestedKey = expression.nestedKey;
			if (!nestedKey) {
				return { type: builtinInvalid };
			}
			// Vor der Verengung, die weiter unten früh zurückkehrt: der Feldzugriff ist unabhängig
			// vom verengten Ergebnis eine Referenz auf die Felddeklaration.
			if (referenceIndex && nestedKey.type !== 'index') {
				recordFieldReference(nestedKey, getTypeInfo(checkContext.result, source)?.type, referenceIndex, filePath);
			}
			if (narrowedTypes) {
				const path = getAccessPath(expression, scopes);
				const narrowedType = path && getNarrowedType(narrowedTypes, path.symbol, path.keys);
				if (narrowedType) {
					return { type: narrowedType };
				}
			}
			switch (nestedKey.type) {
				case 'index': {
					// Ein ungültiger Index kann nichts dereferenzieren. Der Parser hat ihn schon
					// gemeldet, hier also gar nicht erst nachsehen.
					if (nestedKey.name < 1) {
						return { type: builtinInvalid };
					}
					const sourceType = resolvePlaceholders(getTypeInfo(checkContext.result, source)!.type);
					// Auf dem Nachschlagetyp (ein bloßer Platzhalter bleibt roh, ein zusammengesetzter
					// wird aufgelöst, z.B. das and aus der Verengung eines branches). Bleibt ein roher
					// Typ ohne Treffer, auf dem aufgelösten nachsehen, bevor der Index als daneben gilt.
					const dereferencedType = dereferenceIndexFromObject(nestedKey.name, getLookupType(getTypeInfo(checkContext.result, source)!.type))
						?? dereferenceIndexFromObject(nestedKey.name, sourceType);
					if (!dereferencedType) {
						// Zwei verschiedene Aussagen: die Art passt nicht zur Quelle (beweisbar
						// falsch, unabhängig von der Länge) oder der Index liegt daneben (nur
						// beweisbar, wenn die Länge feststeht).
						const kindMismatch = !canHaveIndexes(sourceType);
						if (kindMismatch || hasKnownLength(sourceType)) {
							const baseMessage = `Failed to dereference index ${nestedKey.name} in type ${typeToString(sourceType, 0, 0)}`;
							errors.push({
								code: ErrorCode.dereferenceFailed,
								message: kindMismatch
									? `${baseMessage}. An index needs a List.`
									: baseMessage,
								startRowIndex: nestedKey.startRowIndex,
								startColumnIndex: nestedKey.startColumnIndex,
								endRowIndex: nestedKey.endRowIndex,
								endColumnIndex: nestedKey.endColumnIndex,
							});
						}
						// Invalid als Ergebnis, damit sich der Fehler nicht kaskadierend fortsetzt
						return { type: builtinInvalid };
					}
					return { type: dereferencedType };
				}
				case 'name':
				case 'text': {
					const fieldName = getCheckedEscapableName(nestedKey);
					if (!fieldName) {
						return { type: builtinAny };
					}
					const sourceType = resolvePlaceholders(getTypeInfo(checkContext.result, source)!.type);
					// Wie beim Index: erst auf dem Nachschlagetyp, ohne Treffer auf dem aufgelösten, bevor
					// das Feld als fehlend gilt.
					const rawDereferencedType = dereferenceNameFromObject(fieldName, getLookupType(getTypeInfo(checkContext.result, source)!.type));
					const resolvedDereferencedType = dereferenceNameFromObject(fieldName, sourceType);
					const dereferencedType = rawDereferencedType ?? resolvedDereferencedType;
					if (!dereferencedType
						|| (isDeferredType(dereferencedType) && !resolvedDereferencedType)) {
						// Ein Zugriff über einen unaufgelösten Verweis (parameterReference/
						// nestedReference) liefert selbst IMMER einen aufgeschobenen Knoten, nie
						// undefined - richtig fürs echte Generic-Warten, würde ein konkret
						// fehlendes Feld sonst aber für immer verschleiern (die Quelle ist z.B.
						// ein Funktionsparameter mit bereits vollständig bekanntem Typ). Deshalb
						// zusätzlich am AUFGELÖSTEN Typ prüfen, ob das Feld dort nachweislich fehlt.
						// Entweder passt die Art nicht zur Quelle, oder das Feld fehlt - letzteres
						// nur melden, wenn der Quelltyp seine Feldmenge kennt. Sonst würde aus
						// "weiß ich nicht" ein "gibt es nicht" und jeder noch unaufgelöste Typ
						// lieferte Falschfehler.
						const kindMismatch = !canHaveFields(sourceType);
						if (kindMismatch || hasKnownFields(sourceType)) {
							const baseMessage = `Failed to dereference field '${fieldName}' in type ${typeToString(sourceType, 0, 0)}`;
							errors.push({
								code: ErrorCode.dereferenceFailed,
								message: kindMismatch
									? `${baseMessage}. A field name needs a Dictionary.`
									: isTypePropertyOfValue(resolveAlias(sourceType).julType, fieldName)
										? `${baseMessage}. ${fieldName} is a property of the type: TypeOf(…)/${fieldName}.`
										: baseMessage,
								startRowIndex: nestedKey.startRowIndex,
								startColumnIndex: nestedKey.startColumnIndex,
								endRowIndex: nestedKey.endRowIndex,
								endColumnIndex: nestedKey.endColumnIndex,
							});
							// Invalid als Ergebnis, damit sich der Fehler nicht kaskadierend fortsetzt
							return { type: builtinInvalid };
						}
						if (!dereferencedType) {
							// Weder roh noch aufgelöst entscheidbar - abwarten wie bisher.
							return { type: builtinAny };
						}
						// Nicht entscheidbar (weder Fehler noch Erfolg bewiesen): der aufgeschobene
						// Platzhalter bleibt stehen, genau wie vor dieser zusätzlichen Prüfung.
					}
					return { type: dereferencedType };
				}
				default: {
					const assertNever: never = nestedKey;
					throw new Error(`Unexpected nestedKey.type ${(assertNever as TypedExpression).type}`);
				}
			}
		}
		case 'object': {
			// TODO error when List/Dictionary mixed
			expression.values.forEach(element => {
				setInferredType(element.value, typeContext, undefined, checkContext);
			});

			// Bleibt eine Spread-Quelle bis zum Aufruf offen, muss die Aneinanderreihung ebenso
			// offen bleiben (dieselbe Begründung wie bei case 'list').
			const hasDeferredSpread = expression.values.some(element =>
				isDeferredType(getTypeInfo(checkContext.result, element.value)!.type));
			if (hasDeferredSpread) {
				return { type: concatFromTypes(expression.values.map(element => getTypeInfo(checkContext.result, element.value)!.type)) };
			}

			// Nur reine Spreads (siehe ParseUnknownObjectLiteral) - Bug (CHECKER-AUDIT.md #6):
			// f(...values) landete bisher komplett auf Any, weil dieser Fall bislang gar nicht
			// aufgelöst wurde. Auflösung wie bei case 'list': lässt sich jede Quelle als
			// Liste/Tuple/Empty auflösen, wird genauso zu Tuple bzw. List zusammengesetzt.
			const tupleElements: CompileTimeType[] = [];
			let hasListSpread = false;
			let mayBeEmpty = true;
			let isResolvableAsList = true;
			for (const element of expression.values) {
				const sourceType = resolvePlaceholders(getTypeInfo(checkContext.result, element.value)!.type);
				const spreadResult = getSpreadElementTypes(sourceType);
				if (!spreadResult) {
					isResolvableAsList = false;
					break;
				}
				if (spreadResult.isListSpread) {
					hasListSpread = true;
				}
				if (!spreadResult.mayBeEmpty) {
					mayBeEmpty = false;
				}
				tupleElements.push(...spreadResult.elementTypes);
			}
			if (isResolvableAsList) {
				return { type: createSpreadLiteralType(tupleElements, hasListSpread, mayBeEmpty) };
			}

			// Lässt sich nicht als Liste/Tuple auflösen: laut ParseUnknownObjectLiteral kann die
			// Quelle statt dessen auch ein Dictionary sein (f(...namedArgs)). Wie beim Spread in
			// case 'dictionary': spätere Felder überschreiben frühere gleichnamige. Eine Quelle, die
			// sich nicht als Dictionary auflösen lässt, macht den Typ unentscheidbar (Any).
			let dictionaryType: CompileTimeType | undefined = createCompileTimeDictionaryLiteralType({}, true);
			for (const element of expression.values) {
				const sourceType = resolvePlaceholders(getTypeInfo(checkContext.result, element.value)!.type);
				dictionaryType = dictionaryType && spreadDictionaryTypes(
					dictionaryType,
					sourceType,
					(fieldTypes, complete) => createCompileTimeDictionaryLiteralType(fieldTypes, complete));
			}
			return { type: dictionaryType ?? builtinAny };
		}
		case 'parameter': {
			const typeGuard = expression.typeGuard;
			if (typeGuard) {
				setInferredType(typeGuard, typeContext, undefined, checkContext);
				checkTypeGuardIsType(checkContext.result, typeGuard, errors);
			}
			if (expression.name.name !== discardName) {
				checkNameDefinedInUpperScope(expression, scopes, errors, expression.name.name);
			}
			const typeGuardType = getTypeInfo(checkContext.result, typeGuard)?.type;
			// Ein hingeschriebener TypeGuard gilt, auch wenn der Aufrufkontext etwas anderes
			// zusichert - sonst wäre er stillschweigend wirkungslos und die Kontravarianzprüfung
			// vergliche den erwarteten Typ mit sich selbst. Der Kontext füllt nur untypisierte
			// Parameter (`values.map((item) => ...)`). Die Fallunterscheidung muss am TypeGuard
			// selbst hängen, nicht an valueOf: valueOf(undefined) liefert Any, nicht undefined.
			const inferredType = typeGuardType
				? valueOf(typeGuardType)
				: getExpectedType(checkContext.result, expression) ?? builtinAny;
			// TODO check array type bei spread
			const typeInfo: TypeInfo = { type: inferredType };
			if (expression.name.name === discardName) {
				return typeInfo;
			}
			const parameterSymbol = findParameterSymbol(expression, scopes);
			setSymbolTypeInfo(checkContext.result, parameterSymbol, typeInfo);
			checkNamingCase(expression.name, inferredType, errors);
			return typeInfo;
		}
		case 'parameters': {
			expression.singleFields.forEach((field, index) => {
				const expectedParameterType = getExpectedElementType(getExpectedType(checkContext.result, expression), index);
				setInferredType(field, typeContext, expectedParameterType, checkContext);
			});
			const rest = expression.rest;
			if (rest) {
				setInferredType(rest, typeContext, undefined, checkContext);
				// TODO check rest type is list type
			}
			const rawType = createParametersType(
				expression.singleFields.map(field => {
					return {
						name: field.source?.name ?? field.name.name,
						type: getTypeInfo(checkContext.result, field)?.type
					};
				}),
				rest && {
					name: rest.name.name,
					type: getTypeInfo(checkContext.result, rest)?.type
				},
			);
			return { type: rawType };
		}
		case 'reference': {
			const name = expression.name.name;
			if (name === discardName) {
				errors.push({
					code: ErrorCode.discardRead,
					message: `'${discardName}' discards a value and can not be read.`,
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.endRowIndex,
					endColumnIndex: expression.endColumnIndex,
				});
				return { type: builtinInvalid };
			}
			const {
				found,
				foundSymbol,
				type,
				isBuiltIn,
			} = dereferenceType(checkContext.result, expression, scopes);
			// Name statt Symbol wie bei den übrigen Builtins: `test`, `assume` und `assert` zu überschatten ist
			// JUL3203.
			const notCalledCode = directCallOnlyBuiltins.get(name);
			if (notCalledCode !== undefined
				&& isBuiltIn
				&& !isCalledFunction(expression)) {
				errors.push({
					code: notCalledCode,
					message: `'${name}' can only be called directly.`,
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.endRowIndex,
					endColumnIndex: expression.endColumnIndex,
				});
			}
			if (!found) {
				errors.push({
					code: ErrorCode.notDefined,
					message: `'${name}' is not defined.`,
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.endRowIndex,
					endColumnIndex: expression.endColumnIndex,
				});
			}
			// check position: reference (expression) darf nicht vor definition (foundSymbol) benutzt werden
			// wenn kein foundSymbol: symbol ist in core-lib definiert, dann ist alles erlaubt
			if (foundSymbol
				&& !isBuiltIn
				&& (expression.startRowIndex < foundSymbol.startRowIndex
					|| (expression.startRowIndex === foundSymbol.startRowIndex
						&& expression.startColumnIndex < foundSymbol.startColumnIndex))) {
				errors.push({
					code: ErrorCode.usedBeforeDefined,
					message: `'${name}' is used before it is defined.`,
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.endRowIndex,
					endColumnIndex: expression.endColumnIndex,
				});
			}
			if (foundSymbol
				&& !isBuiltIn
				&& getSymbolUse(checkContext.result, foundSymbol) !== 'used'
				&& !isInside(expression, foundSymbol.definition)) {
				markSymbolUsed(checkContext.result, foundSymbol, isInsideAssertArgument(expression));
			}
			if (referenceIndex && foundSymbol && !isBuiltIn) {
				const canonical = resolveCanonicalSymbol(foundSymbol, filePath, parsedDocuments);
				referenceIndex.recordReference(canonical.symbol, canonical.filePath, {
					filePath,
					startRowIndex: expression.startRowIndex,
					startColumnIndex: expression.startColumnIndex,
					endRowIndex: expression.endRowIndex,
					endColumnIndex: expression.endColumnIndex,
				});
			}
			const foundPath = foundSymbol && narrowedTypes && getSymbolAccessPath(foundSymbol, scopes);
			const narrowedType = foundPath && getNarrowedType(narrowedTypes, foundPath.symbol, foundPath.keys);
			return { type: narrowedType ?? type };
		}
		case 'text': {
			if (expression.language === 'regex') {
				return { type: inferRegexLiteralType(expression, typeContext, checkContext) };
			}
			// TODO string template type?
			if (expression.values.every((part): part is TextToken => part.type === 'textToken')) {
				// string literal type
				// TODO sollte hier überhaupt mehrelementiger string möglich sein?
				const rawType = createTextLiteral(
					expression.values.map(part => part.value).join(''));
				return { type: rawType };
			}
			expression.values.forEach(part => {
				if (part.type !== 'textToken') {
					setInferredType(part, typeContext, undefined, checkContext);
				}
			});
			return { type: builtinText };
		}
		default: {
			const assertNever: never = expression;
			throw new Error(`Unexpected valueExpression.type: ${(assertNever as TypedExpression).type}`);
		}
	}
}

/**
 * Ein `regex§`-Literal ist ein Regex mit den Gruppen seines Patterns. Interpolierbar ist nur ein
 * Regex. Mit einem interpolierten allgemeinen Regex sind die Gruppen unbekannt, und erst die Laufzeit
 * stellt doppelte Namen fest: Or(Regex Error). Ein ungültiges Pattern ist gemeldet und ergibt den
 * allgemeinen Regex, damit an den Aufrufstellen keine Folgefehler entstehen.
 */
function inferRegexLiteralType(
	expression: ParseTextLiteral,
	typeContext: TypeContext,
	checkContext: CheckContext,
): CompileTimeType {
	const errors = checkContext.file.errors;
	const parts: RegexPart[] = [];
	const interpolations: ParseValueExpression[] = [];
	expression.values.forEach(part => {
		if (part.type === 'textToken') {
			const previous = parts.at(-1);
			if (typeof previous === 'string') {
				parts[parts.length - 1] = previous + part.value;
			}
			else {
				parts.push(part.value);
			}
			return;
		}
		setInferredType(part, typeContext, undefined, checkContext);
		const partType = getTypeInfo(checkContext.result, part)!.type;
		interpolations.push(part);
		if (isTypeAssignable(partType, builtinRegex).assignable !== true) {
			errors.push({
				code: ErrorCode.regexInterpolationNotRegex,
				message: `Only a Regex can be interpolated in a regex literal, got ${typeToString(partType, 0, 0)}. Use escapeRegex for a Text.`,
				startRowIndex: part.startRowIndex,
				startColumnIndex: part.startColumnIndex,
				endRowIndex: part.endRowIndex,
				endColumnIndex: part.endColumnIndex,
			});
			// Ohne Gruppen weiter, das Literal bleibt sonst bis auf diese Stelle prüfbar.
			parts.push({ groups: [] });
			return;
		}
		const resolved = resolveAlias(resolvePlaceholders(partType));
		parts.push({ groups: resolved.julType === 'regex' ? resolved.Groups : undefined });
	});
	const analysis = analyzeRegex(parts);
	const reportAtLiteral = (code: ErrorCode, message: string) => {
		errors.push({
			code: code,
			message: message,
			startRowIndex: expression.startRowIndex,
			startColumnIndex: expression.startColumnIndex,
			endRowIndex: expression.endRowIndex,
			endColumnIndex: expression.endColumnIndex,
		});
	};
	analysis.invalidInterpolations.forEach(invalid => {
		const part = interpolations[invalid.index]!;
		errors.push({
			code: ErrorCode.invalidRegexInterpolationPosition,
			message: `A pattern can not be interpolated ${regexPositionDescriptions[invalid.reason]}.`,
			startRowIndex: part.startRowIndex,
			startColumnIndex: part.startColumnIndex,
			endRowIndex: part.endRowIndex,
			endColumnIndex: part.endColumnIndex,
		});
	});
	analysis.duplicateNames.forEach(name => {
		reportAtLiteral(ErrorCode.duplicateRegexGroupName, `Duplicate group name ${name}.`);
	});
	if (analysis.syntaxError !== undefined) {
		reportAtLiteral(ErrorCode.invalidRegex, analysis.syntaxError);
		return builtinRegex;
	}
	return analysis.isDynamic
		? createNormalizedUnionType([builtinRegex, builtinError])
		: createRegexType(analysis.groups);
}

const regexPositionDescriptions: { [Reason in InvalidInterpolationReason]: string; } = {
	escape: 'after \\',
	characterClass: 'in a character class',
	quantifier: 'in a quantifier',
	groupHead: 'in a group head',
};

function isTypeCombinatorCall(functionCall: ParseFunctionCall): boolean {
	const functionExpression = functionCall.functionExpression;
	return functionExpression?.type === 'reference'
		&& typeCombinatorNames.includes(functionExpression.name.name);
}

/**
 * Die Selbstreferenz einer Definition, die durch keinen datentragenden Konstruktor läuft.
 * Eine solche Gleichung (Bad = Or(Integer Bad)) hat keine eindeutige Lösung - sie wird von jeder
 * Obermenge von Integer erfüllt - und beim Prüfen eines Werts wird nichts kleiner. Genau daran
 * würde auch die Auflösung nicht terminieren.
 * Konservativ: was hier nicht als Kombinator erkannt wird, gilt als produktiv und wird nicht
 * gemeldet. Eine Falschmeldung wäre teurer als eine ausgelassene.
 */
function findUnproductiveSelfReferenceInDefinition(
	value: ParseValueExpression,
	definitionName: string,
): ParseReference | undefined {
	if (value.type === 'functionLiteral') {
		// Eine Typfunktion, die sich ohne Datenebene selbst aufruft (Loop = (T: Type) => Loop(T)),
		// liefe beim Auflösen und beim Prüfen zur Laufzeit ebenso endlos. Maßgeblich ist, was sie
		// liefert, also der letzte Ausdruck des Rumpfs.
		const result = last(value.body);
		return isTypeName(definitionName) && result
			? findUnproductiveSelfReference(result, definitionName, true)
			: undefined;
	}
	return findUnproductiveSelfReference(value, definitionName, false);
}

function findUnproductiveSelfReference(
	expression: PositionedExpression,
	definitionName: string,
	/**
	 * Im Rumpf einer Typfunktion steht ihr Aufruf für den Typ selbst. Außerhalb nicht: dort ruft
	 * sich etwa native = native(...) auf, ohne einen Typ zu beschreiben.
	 */
	isTypeFunctionBody: boolean,
): ParseReference | undefined {
	switch (expression.type) {
		case 'reference':
			return expression.name.name === definitionName
				? expression
				: undefined;
		case 'dictionary':
		case 'dictionaryType':
		case 'list':
		case 'object':
		case 'functionLiteral':
		case 'functionTypeLiteral':
			return undefined;
		case 'functionCall': {
			const functionExpression = expression.functionExpression;
			if (isTypeFunctionBody
				&& functionExpression?.type === 'reference'
				&& functionExpression.name.name === definitionName) {
				return functionExpression;
			}
			if (!isTypeCombinatorCall(expression)) {
				return undefined;
			}
			// Nur in die Argumente absteigen: die Argumentliste ist syntaktisch eine Kollektion
			// (list/dictionary), fügt aber keine Datenebene hinzu.
			const args = expression.arguments;
			return args
				&& forEachChild(args, child =>
					findUnproductiveSelfReference(child, definitionName, isTypeFunctionBody));
		}
		default:
			return forEachChild(expression, child =>
				findUnproductiveSelfReference(child, definitionName, isTypeFunctionBody));
	}
}

//#region get Type from FunctionCall

/**
 * Warnung ineffectiveNot für jedes Not(X) in And(…), dessen X keinen Wert mit den übrigen Choices
 * gemeinsam hat: Das Not nimmt dann nichts heraus (And(Float Not(0.5)), 0.5 ist eine Fraction).
 * Nicht beurteilt wird, was erst am Aufrufort feststeht, und ein And aus lauter Not-Choices.
 */
function reportIneffectiveNots(
	functionCall: ParseFunctionCall,
	choiceTypes: CompileTimeType[],
	errors: CompilerError[],
): void {
	if (choiceTypes.some(choiceType => isDeferredType(choiceType))) {
		return;
	}
	const argumentExpressions = getWrittenArgumentExpressions(functionCall);
	choiceTypes.forEach((choiceType, index) => {
		const resolved = resolveAlias(choiceType);
		if (resolved.julType !== 'not') {
			return;
		}
		const otherTypes = choiceTypes.filter((_otherType, otherIndex) => otherIndex !== index);
		if (!otherTypes.some(otherType => resolveAlias(otherType).julType !== 'not')) {
			return;
		}
		const overlap = createNormalizedIntersectionType([...otherTypes, resolved.SourceType]);
		if (resolveAlias(overlap).julType !== 'never') {
			return;
		}
		const position: Positioned = argumentExpressions?.[index] ?? functionCall;
		errors.push({
			code: ErrorCode.ineffectiveNot,
			message: `Not excludes nothing: ${typeToString(resolved.SourceType, 0, 1)} has no value in common with the other types of And.`,
			startRowIndex: position.startRowIndex,
			startColumnIndex: position.startColumnIndex,
			endRowIndex: position.endRowIndex,
			endColumnIndex: position.endColumnIndex,
		});
	});
}

/** Die Argumente eines Aufrufs in Reihenfolge (Empfänger zuerst), undefined bei Spread oder benannten Argumenten. */
function getWrittenArgumentExpressions(functionCall: ParseFunctionCall): Positioned[] | undefined {
	const args = functionCall.arguments;
	if (args && args.type !== 'list') {
		return undefined;
	}
	const values = args?.values ?? [];
	if (values.some(value => value.type === 'spread')) {
		return undefined;
	}
	return functionCall.prefixArgument
		? [functionCall.prefixArgument, ...values]
		: values;
}

function getReturnTypeFromFunctionCall(
	functionCall: ParseFunctionCall,
	functionExpression: SimpleExpression,
	checkContext: CheckContext,
): CompileTimeType {
	const { documents: parsedDocuments, folder } = checkContext;
	const errors = checkContext.file.errors;
	const argsType = getTypeInfo(checkContext.result, functionCall.arguments)?.type ?? builtinAny;
	const boundArgsType = bindReceiver(getTypeInfo(checkContext.result, functionCall.prefixArgument)?.type, argsType);
	// TODO statt functionname functionref value/inferred type prüfen?
	if (functionExpression.type === 'reference') {
		const functionName = functionExpression.name.name;
		if (invalidAbsorbingTypeFunctionNames.includes(functionName)) {
			const argTypes = getAllArgTypes(boundArgsType);
			// Der Wert von WithElementAt ist ein Element, kein Operand des Containers: ein Fehler dort
			// macht den Container nicht ungültig.
			const operandTypes = functionName === 'WithElementAt'
				? argTypes?.slice(0, 2)
				: argTypes;
			if (operandTypes?.some(argType => resolveAlias(valueOf(argType)).julType === 'invalid')) {
				return createCompileTimeTypeOfType(builtinInvalid);
			}
		}
		switch (functionName) {
			case 'import': {
				const { path, error } = getPathFromImport(functionCall, folder);
				// Für einen Top-Level-Import hat der Parser den Fehler schon gemeldet
				// (getImportedPaths), und checked.errors enthält die Fehler aus syntax - sonst stünde er
				// doppelt da.
				if (error
					&& !isTopLevelImport(functionCall)) {
					errors.push(error);
				}
				if (!path) {
					// Der Pfad ist nicht bestimmbar, der Fehler ist schon gemeldet.
					return error
						? builtinInvalid
						: builtinAny;
				}
				const importedDocument = parsedDocuments[join(folder, path)];
				const declaredType = getImportTypeArgument(boundArgsType);
				if (!declaredType) {
					return importedDocument?.untyped
						? builtinAny
						: getImportedType(importedDocument);
				}
				checkImportType(functionCall, importedDocument, declaredType, errors);
				return declaredType;
			}
			case 'And': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					// TODO unknown?
					return builtinAny;
				}
				const choiceTypes = argTypes.map(valueOf);
				reportIneffectiveNots(functionCall, choiceTypes, errors);
				return createCompileTimeTypeOfType(createNormalizedIntersectionType(choiceTypes));
			}
			case 'ElementAt': {
				const argTypes = getAllArgTypes(boundArgsType);
				const sourceType = argTypes?.[0];
				const indexType = argTypes?.[1];
				if (!sourceType
					|| !indexType) {
					return builtinAny;
				}
				const elementType = dereferenceNestedKeyFromObject(valueOf(indexType), valueOf(sourceType));
				return createCompileTimeTypeOfType(elementType ?? builtinAny);
			}
			case 'LengthOf': {
				const argTypes = getAllArgTypes(boundArgsType);
				const sourceType = argTypes?.[0];
				if (!sourceType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(getLengthFromType(valueOf(sourceType)));
			}
			case 'KeyOf': {
				// Das Argument ist ein Wert wie bei TypeOf, kein Typ: Sein Typ trägt den Term, über den
				// KeyOf genau diesen Wert bezeichnet.
				const argTypes = getAllArgTypes(boundArgsType);
				const sourceType = argTypes?.[0];
				if (!sourceType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(getKeyOfFromType(sourceType));
			}
			case 'WithElementAt': {
				const argTypes = getAllArgTypes(boundArgsType);
				const sourceType = argTypes?.[0];
				const indexType = argTypes?.[1];
				const valueType = argTypes?.[2];
				if (!sourceType
					|| !indexType
					|| !valueType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(
					withElementAtFromTypes(valueOf(sourceType), valueOf(indexType), valueOf(valueType)));
			}
			case 'IndexRange': {
				const argTypes = getAllArgTypes(boundArgsType);
				const startType = argTypes?.[0];
				if (!startType) {
					return builtinAny;
				}
				const endType = argTypes?.[1] ?? builtinEmpty as CompileTimeType;
				return createCompileTimeTypeOfType(
					createCompileTimeIndexRangeType(valueOf(startType), valueOf(endType)));
			}
			case 'MapElements': {
				const argTypes = getAllArgTypes(boundArgsType);
				const sourceType = argTypes?.[0];
				const callbackType = argTypes?.[1];
				if (!sourceType
					|| !callbackType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(
					mapElementsFromTypes(valueOf(sourceType), valueOf(callbackType)));
			}
			case 'Concat': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(
					concatFromTypes(argTypes.map(valueOf)));
			}
			case 'Add': {
				const argTypes = getAllArgTypes(boundArgsType);
				const argType = argTypes?.[0];
				if (!argType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(addFromTypes(valueOf(argType)));
			}
			case 'Subtract': {
				const argTypes = getAllArgTypes(boundArgsType);
				const minuendType = argTypes?.[0];
				const subtrahendType = argTypes?.[1];
				if (!minuendType
					|| !subtrahendType) {
					return builtinAny;
				}
				return createCompileTimeTypeOfType(subtractFromTypes(valueOf(minuendType), valueOf(subtrahendType)));
			}
			case 'Is': {
				// Die Zusicherung liest getPredicateContract aus der Signatur, als Typ steht hier nur Boolean.
				if (!getContractSignature(functionCall)) {
					errors.push({
						code: ErrorCode.isOutsideNativeSignature,
						message: 'Is is only allowed as return type of a native signature.',
						startRowIndex: functionCall.startRowIndex,
						startColumnIndex: functionCall.startColumnIndex,
						endRowIndex: functionCall.endRowIndex,
						endColumnIndex: functionCall.endColumnIndex,
					});
				}
				return createCompileTimeTypeOfType(builtinBoolean);
			}
			case 'Not': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					// TODO unknown?
					return builtinAny;
				}
				if (!isNonEmpty(argTypes)) {
					// TODO unknown?
					return builtinAny;
				}
				const complementSource = valueOf(argTypes[0]);
				return createCompileTimeTypeOfType(resolveAlias(complementSource).julType === 'invalid'
					? builtinInvalid
					: createCompileTimeComplementType(complementSource));
			}
			case 'Or': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					// TODO unknown?
					return builtinAny;
				}
				const choices = argTypes.map(valueOf);
				const unionType = createNormalizedUnionType(choices);
				return createCompileTimeTypeOfType(unionType);
			}
			case 'TypeOf': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					// TODO unknown?
					return builtinAny;
				}
				if (!isNonEmpty(argTypes)) {
					// TODO unknown?
					return builtinAny;
				}
				return createCompileTimeTypeOfType(argTypes[0]);
			}
			case 'GreaterInteger':
			case 'LessInteger':
			case 'GreaterFloat': {
				const argTypes = getAllArgTypes(boundArgsType);
				if (!argTypes) {
					// TODO unknown?
					return builtinAny;
				}
				if (!isNonEmpty(argTypes)) {
					// TODO unknown?
					return builtinAny;
				}
				return createCompileTimeTypeOfType(createCompileTimeBoundType(
					functionName === 'LessInteger' ? 'less' : 'greater',
					functionName === 'GreaterFloat' ? 'float' : 'integer',
					valueOf(argTypes[0])));
			}
			default:
				break;
		}
	}
	const functionType = getTypeInfo(checkContext.result, functionExpression);
	return getReturnTypeFromFunctionType(functionType);
}

//#endregion get Type from FunctionCall

//#region import

/**
 * Typ des importierten Werts, ohne angegebenen Typ. Any, wenn die Datei nicht geladen ist (der
 * Language Server überspringt große Dateien, fileNotFound ist schon gemeldet) oder ihr Wert keinen
 * Typ hat (.ts/.js mit default-Export).
 */
function getImportedType(importedDocument: ParsedFile | undefined): CompileTimeType {
	const importedFile = importedDocument?.checked;
	if (!importedFile) {
		return builtinAny;
	}
	// Dieselbe Entscheidung wie beim Emitter des Importeurs.
	if (!importedDocument.hasDefaultExport) {
		// definitions import
		// a dictionary containing all definitions is imported
		const exportedSymbols = getExportedSymbols(importedFile.symbols);
		if (!Object.keys(exportedSymbols).length) {
			return builtinAny;
		}
		const importedResult = importedDocument.checkResult;
		const importedTypes = mapDictionary(exportedSymbols, symbol => {
			const symbolType: CompileTimeType = (importedResult && getSymbolTypeInfo(importedResult, symbol)?.type)
				?? builtinAny;
			return symbolType;
		});
		// TODO exrepssion, filePath?
		return createCompileTimeDictionaryLiteralType(toRequiredFields(importedTypes), true);
	}
	// value import
	// the last expression is imported
	// Den default-Export einer .ts/.js übersetzt der TS-Parser nicht.
	if (importedDocument.extension === Extension.ts
		|| importedDocument.extension === Extension.js
		|| !importedFile.expressions) {
		return builtinAny;
	}
	const lastExpression = last(importedFile.expressions);
	if (!lastExpression) {
		return builtinAny;
	}
	// Der Ausdruck gehört zur importierten Datei, sein Typ steht in deren Ergebnis.
	return (importedDocument.checkResult && getTypeInfo(importedDocument.checkResult, lastExpression)?.type)
		?? builtinAny;
}

/**
 * Der angegebene Typ eines Imports (`import(§./data.json§ Dictionary(CardData))`), positionell
 * oder als `ValueType = …`.
 */
function getImportTypeArgument(boundArgsType: CompileTimeType): CompileTimeType | undefined {
	const typeArgument = getAllArgTypes(boundArgsType)?.[1]
		?? getNamedImportArgument(boundArgsType, 'ValueType');
	if (!typeArgument
		|| typeArgument.julType === 'empty') {
		return undefined;
	}
	return valueOf(typeArgument);
}

function getNamedImportArgument(boundArgsType: CompileTimeType, name: string): CompileTimeType | undefined {
	const argsType = resolveAlias(boundArgsType);
	return argsType.julType === 'dictionaryLiteral'
		? argsType.FieldTypes[name]
		: undefined;
}

/**
 * Ein Import mit Typ hat beim Importeur den angegebenen Typ, der Wert der Datei muss ihn erfüllen.
 *
 * Unter maxTypedFileSize ist das der inferierte Typ der Datei. Darüber gibt es keinen Syntaxbaum,
 * der Typ einer Datendatei entsteht dann aus dem geparsten Wert: derselbe Literal-Typ, nur ohne
 * Inferenz, und dieselbe Prüfung. Ist die Datei nicht geladen (der Language Server überspringt
 * große Dateien), gilt der angegebene Typ ungeprüft, der Build prüft ihn.
 */
function checkImportType(
	importCall: ParseFunctionCall,
	importedDocument: ParsedFile | undefined,
	declaredType: CompileTimeType,
	errors: CompilerError[],
): void {
	if (!importedDocument?.checked) {
		return;
	}
	const importedType = importedDocument.untyped
		? getUntypedFileType(importedDocument)
		: getImportedType(importedDocument);
	const assignability = isTypeAssignable(resolvePlaceholders(importedType), declaredType);
	if (assignability.assignable === true) {
		return;
	}
	const message = assignability.assignable === false
		? `Import type mismatch.\n${shortenImportTypeError(typeErrorToString(assignability.error))}`
		: `The imported value can not be proven to be ${typeToString(declaredType, 0, 1)}.`;
	errors.push({
		code: ErrorCode.importTypeMismatch,
		message: message,
		startRowIndex: importCall.startRowIndex,
		startColumnIndex: importCall.startColumnIndex,
		endRowIndex: importCall.endRowIndex,
		endColumnIndex: importCall.endColumnIndex,
	});
}

const maxImportTypeErrorBlocks = 3;

/**
 * Eine Datendatei hat oft tausende gleichartige Einträge. Ist der Typ eines Eintrags falsch, nennt
 * der Typfehler jeden einzeln (bei card-data.json 780 kB), gezeigt werden nur die ersten.
 * Ein Block ist eine Zeile ohne Einrückung samt ihren eingerückten Folgezeilen.
 */
function shortenImportTypeError(text: string): string {
	const lines = text.split('\n');
	const blockStarts = lines.flatMap((line, index) => /^\s/.test(line) ? [] : [index]);
	const cutIndex = blockStarts[maxImportTypeErrorBlocks];
	if (cutIndex === undefined) {
		return text;
	}
	return [
		...lines.slice(0, cutIndex),
		`… ${blockStarts.length - maxImportTypeErrorBlocks} more`,
	].join('\n');
}

/**
 * Typ einer Datei über maxTypedFileSize aus ihrem geparsten Wert. Nur JSON hat einen (jsonValue),
 * sonst Any.
 */
function getUntypedFileType(importedDocument: ParsedFile): CompileTimeType {
	if (importedDocument.extension !== Extension.json) {
		return builtinAny;
	}
	return constantValueToType(importedDocument.jsonValue, false, Infinity)
		?? builtinAny;
}

//#endregion import

//#region Sequenz Arithmetik

interface SpreadElementTypes {
	elementTypes: CompileTimeType[];
	/**
	 * Die Gesamtlänge wird durch den Spread unbestimmt, das Literal muss zur List werden statt zum
	 * Tuple.
	 */
	isListSpread: boolean;
	/**
	 * Die Quelle kann leer sein und bringt dann kein Element ein.
	 */
	mayBeEmpty: boolean;
}

/**
 * Elemente, die ein Spread in ein List-Literal einbringt, und ob dadurch die Gesamtlänge
 * unbestimmt wird. `Or([] List(X))` (Idiom für eine möglicherweise leere Liste) muss dafür durch
 * seine Choices hindurchschauen: unterschiedliche Längen zwischen den Choices bedeuten ebenfalls
 * eine unbestimmte Gesamtlänge.
 */
function getSpreadElementTypes(rawSourceType: CompileTimeType): SpreadElementTypes | undefined {
	const sourceType = resolveAlias(rawSourceType);
	switch (sourceType.julType) {
		case 'tuple':
			return {
				elementTypes: sourceType.ElementTypes,
				isListSpread: false,
				mayBeEmpty: !sourceType.ElementTypes.length,
			};
		case 'list':
			return { elementTypes: [sourceType.ElementType], isListSpread: true, mayBeEmpty: false };
		case 'empty':
			return { elementTypes: [], isListSpread: false, mayBeEmpty: true };
		case 'or': {
			const subResults = sourceType.ChoiceTypes.map(getSpreadElementTypes);
			if (subResults.some(subResult => !subResult)) {
				return undefined;
			}
			const resolvedResults = subResults as SpreadElementTypes[];
			const lengths = new Set(resolvedResults.map(subResult => subResult.elementTypes.length));
			return {
				elementTypes: resolvedResults.flatMap(subResult => subResult.elementTypes),
				isListSpread: resolvedResults.some(subResult => subResult.isListSpread) || lengths.size > 1,
				mayBeEmpty: resolvedResults.some(subResult => subResult.mayBeEmpty),
			};
		}
		default:
			return undefined;
	}
}

/**
 * Der Typ eines List-Literals aus den aneinandergereihten Elementen seiner Einträge. Eine List
 * schließt das Leere aus: Können alle Einträge leer sein (nur Spreads, die jeweils leer sein
 * können), gehört Empty deshalb zusätzlich in den Typ.
 */
function createSpreadLiteralType(
	tupleElements: CompileTimeType[],
	hasListSpread: boolean,
	mayBeEmpty: boolean,
): CompileTimeType {
	if (!hasListSpread) {
		// Alle Spreads sind Tuples (oder keine Spreads) → Tuple mit bekannter Länge
		return createCompileTimeTupleType(tupleElements);
	}
	// Placeholders auf jedem Element auflösen (z.B. parameterReference in List(T))
	const listType = createCompileTimeListType(createNormalizedUnionType(tupleElements.map(resolvePlaceholders)));
	return mayBeEmpty
		? createNormalizedUnionType([builtinEmpty, listType])
		: listType;
}

//#endregion Sequenz Arithmetik

//#region Typ Arithmetik

/** pure < unknown < impure. Ein beweisbar unreiner Beitrag gewinnt, sonst ein unbekannter. */
function joinPurity(first: Purity, second: Purity): Purity {
	if (first === 'impure' || second === 'impure') {
		return 'impure';
	}
	if (first === 'unknown' || second === 'unknown') {
		return 'unknown';
	}
	return 'pure';
}

/**
 * Purity-Beitrag eines übergebenen Werts (Argument, Prefix-Argument oder ganze Argumentliste).
 * ownFunctionType ist gesetzt, wenn innerhalb eines Rumpfes inferiert wird (Schritt 2): dann zählt
 * die Weitergabe eines eigenen Parameters als rein (E1), aber nur solange die Referenz nicht aus
 * einer fremden Funktion stammt (E2). Ohne den Kontext - also bei der Faltung - zählt sie als
 * 'unknown'.
 */
function getArgumentPurity(rawArgType: CompileTimeType, ownFunctionType: FunctionIdentity | undefined): Purity {
	const argType = resolveAlias(rawArgType);
	if (isFunctionType(argType)) {
		// Mit welchen Argumenten eine bedingt reine Funktion später gerufen wird, ist an der
		// Übergabestelle nicht bekannt - sie zählt hier wie 'unknown'.
		return argType.purity === 'pureIfArgsPure' ? 'unknown' : argType.purity;
	}
	if (argType.julType === 'parameterReference') {
		if (argType.functionRef === ownFunctionType) {
			return 'pure';
		}
		// Ein fremder (aus einer äußeren Funktion geschlossener) Parameter ist nicht pauschal
		// unentscheidbar, sondern nur so weit, wie sein deklarierter Typ überhaupt eine Funktion
		// sein kann - ein Integer ist nie aufrufbar und kann die Weitergabe nicht unrein machen.
		// Ein Funktionsparameter landet über den deklarierten Typ oben im Funktionstyp-Zweig und
		// trägt dort weiterhin seine eigene (bei `:>` unbekannte) Purity - für ihn ändert sich
		// nichts.
		const declaredType = getParameterUpperBound(argType);
		return declaredType && declaredType !== argType
			? getArgumentPurity(declaredType, ownFunctionType)
			: 'unknown';
	}
	// Ein Schnitt ist höchstens so groß wie sein kleinster Teil: kann ein Teil keine Funktion
	// sein, kann es der ganze Schnitt nicht. Deshalb genügt hier ein reiner Teil - anders als bei
	// der Vereinigung unten, wo jeder Teil möglich ist und deshalb jeder rein sein muss.
	// Ohne diesen Abstieg fällt schon ein verengter Parameter durch (im branch steht statt `a`
	// der genarrowte Typ `And(a Not(0))`).
	if (argType.julType === 'and') {
		return argType.ChoiceTypes.some(choiceType =>
			getArgumentPurity(choiceType, ownFunctionType) === 'pure')
			? 'pure'
			: 'unknown';
	}
	if (argType.julType === 'or') {
		return argType.ChoiceTypes.reduce<Purity>(
			(purity, choiceType) => joinPurity(purity, getArgumentPurity(choiceType, ownFunctionType)),
			'pure');
	}
	if (isTupleType(argType)) {
		return argType.ElementTypes.reduce<Purity>(
			(purity, elementType) => joinPurity(purity, getArgumentPurity(elementType, ownFunctionType)),
			'pure');
	}
	if (isDictionaryLiteralType(argType)) {
		return Object.values(argType.FieldTypes).reduce<Purity>(
			(purity, fieldType) => joinPurity(purity, getArgumentPurity(fieldType, ownFunctionType)),
			'pure');
	}
	switch (argType.julType) {
		case 'empty':
		case 'integer':
		case 'integerLiteral':
		case 'float':
		case 'floatLiteral':
		case 'text':
		case 'textLiteral':
		case 'boolean':
		case 'booleanLiteral':
		case 'date':
		case 'blob':
		case 'error':
		case 'regex':
			return 'pure';
		// Ein Typ als Wert (Integer in aggregate(values Integer ...)) ist ein Beschreibungsobjekt und
		// nicht aufrufbar, die Weitergabe kann nichts Unreines auslösen.
		case 'typeOf':
			return 'pure';
		default:
			return 'unknown';
	}
}

/**
 * Purity eines konkreten Aufrufs, dreiwertig (Argument-Regel aus docs/pure-functions.md, verschärft
 * in docs/pure-inference-umsetzung.md Schritt 1): die aufgerufene Funktion muss 'pure' sein, und
 * jeder übergebene Wert - Prefix-Argument eingeschlossen - muss seinerseits 'pure' sein, sonst
 * gewinnt der schwächste Beitrag (joinPurity). Kein Fixpunkt, kein neuer Zustand im Typ - das
 * Ergebnis gilt nur für diese eine Aufrufstelle.
 */
export function getCallPurityInfo(
	functionType: CompileTimeType,
	boundArgsType: CompileTimeType,
	ownFunctionType?: FunctionIdentity,
): Purity {
	const { receiverType: prefixArgumentType, argsType } = splitReceiver(boundArgsType);
	const resolvedFunctionType = resolveAlias(functionType);
	if (!isFunctionType(resolvedFunctionType)) {
		return 'unknown';
	}
	if (resolvedFunctionType.purity !== 'pureIfArgsPure') {
		return resolvedFunctionType.purity;
	}
	const prefixPurity = prefixArgumentType
		? getArgumentPurity(prefixArgumentType, ownFunctionType)
		: 'pure';
	const argsPurity = getArgumentPurity(argsType, ownFunctionType);
	return joinPurity(prefixPurity, argsPurity);
}

/** Zweiwertige Auskunft für die Faltung: nur ein Beweis genügt. */
export function getCallPurity(
	functionType: CompileTimeType,
	argsType: CompileTimeType,
): Purity {
	return getCallPurityInfo(functionType, argsType) === 'pure' ? 'pure' : 'impure';
}

function isDataFilePath(filePath: string): boolean {
	const extension = extname(filePath);
	return extension === Extension.json || extension === Extension.yaml;
}

/**
 * E6: der Dummy-Rumpf (`native`) importierter TS-Funktionen ist ein Artefakt des
 * typescript-parsers, keine Aussage über das JS dahinter - ihre Purity kommt aus dem JSDoc,
 * nicht aus der Inferenz.
 */
function isTypeScriptFile(filePath: string): boolean {
	const extension = extname(filePath);
	return extension === Extension.ts || extension === Extension.js;
}

/**
 * Nimmt kein Parameter eine Funktion auf? Nach derselben Regel wie ein übergebener Wert
 * (getArgumentPurity): was sich nicht als funktionsfrei erweisen lässt, etwa Any oder eine
 * Liste, zählt als möglicher Callback.
 */
function canNotHoldFunction(paramsType: CompileTimeType): boolean {
	if (paramsType.julType !== 'parameters') {
		return false;
	}
	const parameters = paramsType.rest
		? [...paramsType.singleNames, paramsType.rest]
		: paramsType.singleNames;
	return parameters.every(parameter =>
		parameter.type !== undefined
		&& getArgumentPurity(parameter.type, undefined) === 'pure');
}

export interface BodyPurity {
	purity: Purity;
	/** Erste beweisbar unreine Stelle - für JUL5101, damit der Fehler dort steht, wo er entsteht. */
	impureExpression?: PositionedExpression;
	/**
	 * Nur relevant, wenn purity 'unknown' ist: true, wenn jeder unentscheidbare Beitrag aus dem
	 * Aufruf eines eigenen funktionswertigen Parameters stammt (E1) - dann ist der Rumpf nicht
	 * grundsätzlich unentscheidbar, sondern bedingt rein (pureIfArgsPure). Ein fremder, über eine
	 * äußere Funktion geschlossener Parameter (E2) oder jede andere Unknown-Quelle macht false.
	 */
	unknownOnlyFromOwnParameterCalls: boolean;
}

/**
 * Inferiert die Purity eines Funktionsrumpfs aus dem bereits geprüften Baum (jeder Knoten trägt
 * typeInfo). Keine eigene Typauflösung, nur Lesen - docs/pure-inference-umsetzung.md Schritt 2.
 * ownFunctionType ist der Typ der Funktion, deren Rumpf gerade untersucht wird - er entscheidet,
 * ob ein aufgerufener oder weitergegebener Parameter der eigene ist (E1) oder ein fremder,
 * geschlossen über eine äußere Funktion (E2).
 */
export function inferBodyPurity(
	checkResult: CheckResult,
	body: ParseExpression[],
	ownFunctionType: FunctionIdentity,
): BodyPurity {
	let purity: Purity = 'pure';
	let impureExpression: PositionedExpression | undefined;
	let unknownOnlyFromOwnParameterCalls = true;

	function contribute(contributedPurity: Purity, expression: PositionedExpression, fromOwnParameterCall = false): void {
		if (contributedPurity === 'impure' && !impureExpression) {
			impureExpression = expression;
		}
		if (contributedPurity === 'unknown' && !fromOwnParameterCall) {
			unknownOnlyFromOwnParameterCalls = false;
		}
		purity = joinPurity(purity, contributedPurity);
	}

	function walk(expression: PositionedExpression): undefined {
		switch (expression.type) {
			case 'functionLiteral':
				// Eine Funktion zu erzeugen ist rein; ihr Aufruf trägt bei, nicht ihre Erzeugung -
				// und ihre Purity steht bereits an ihrem Typ, weil sie vorher inferiert wurde.
				return undefined;
			case 'functionCall': {
				const functionExpression = expression.functionExpression;
				if (functionExpression?.type === 'reference'
					&& isSelfReference(functionExpression, functionExpression.name.name)) {
					// E5: der rekursive Aufruf wird optimistisch als rein angenommen.
					contribute('pure', expression);
				}
				else {
					const calleeType = getTypeInfo(checkResult, functionExpression) && resolveAlias(getTypeInfo(checkResult, functionExpression)!.type);
					if (calleeType?.julType === 'parameterReference') {
						// E1/E2: der eigene Parameter direkt aufzurufen ist bedingt rein - mit
						// welchen Argumenten er später gerufen wird, entscheidet sich erst an der
						// Aufrufstelle dieser Funktion (Schritt 4). Ein fremder (aus einer äußeren
						// Funktion geschlossener) Parameter bleibt uneingeschränkt unentscheidbar.
						const isOwnParameter = calleeType.functionRef === ownFunctionType;
						contribute('unknown', expression, isOwnParameter);
					}
					else {
						const argsType = bindReceiver(
							getTypeInfo(checkResult, expression.prefixArgument)?.type,
							getTypeInfo(checkResult, expression.arguments)?.type ?? builtinEmpty);
						contribute(
							getCallPurityInfo(
								getTypeInfo(checkResult, functionExpression)?.type ?? builtinAny,
								argsType,
								ownFunctionType),
							expression);
					}
				}
				// Weitere Aufrufe können in den Argumentausdrücken stehen.
				forEachChild(expression, walk);
				return undefined;
			}
			case 'branching': {
				// In die Zweig-Literale wird nicht abgestiegen - ihre Purity steht bereits an
				// ihrem Typ, genau wie bei jedem anderen aufgerufenen Wert. Ein Zweig muss kein
				// Literal sein, er kann auch eine Referenz auf eine Funktion sein.
				const branchesPurity = expression.branches.reduce<Purity>((accumulated, branch) => {
					const branchType = getTypeInfo(checkResult, branch) && resolveAlias(getTypeInfo(checkResult, branch)!.type);
					if (!branchType || !isFunctionType(branchType)) {
						return joinPurity(accumulated, 'unknown');
					}
					// Ein Zweig-Literal, das nur deshalb unentscheidbar ist, weil es Parameter der
					// umgebenden Funktion aufruft (an seinem eigenen Typ fremd, E2), ist für die
					// umgebende Funktion bedingt rein: sein Rumpf wird aus ihrer Sicht noch einmal
					// untersucht, dort sind diese Parameter die eigenen.
					if (branch.type === 'functionLiteral' && branchType.purity === 'unknown') {
						const branchBodyPurity = inferBodyPurity(checkResult, branch.body, ownFunctionType);
						contribute(
							branchBodyPurity.purity,
							branchBodyPurity.impureExpression ?? branch,
							branchBodyPurity.unknownOnlyFromOwnParameterCalls);
						return accumulated;
					}
					// Mit welchen Argumenten der getroffene Zweig gerufen wird, ist hier nicht
					// bekannt - eine bedingt reine Funktion zählt wie bei getArgumentPurity als 'unknown'.
					return joinPurity(accumulated, branchType.purity === 'pureIfArgsPure' ? 'unknown' : branchType.purity);
				}, 'pure');
				contribute(branchesPurity, expression);
				if (expression.args) {
					walk(expression.args);
				}
				return undefined;
			}
			case 'typeBranching':
				// Rechnet nur auf Typen, und die Zweige werden nie aufgerufen.
				return undefined;
			case 'reference':
				// Der bloße Zugriff ist rein, auch auf einen fremden Parameter (E2) - nur Aufruf
				// und Weitergabe zählen.
				return undefined;
			default:
				forEachChild(expression, walk);
				return undefined;
		}
	}

	body.forEach(walk);
	return { purity, impureExpression, unknownOnlyFromOwnParameterCalls };
}

/**
 * Die Sicherheitsgrenze für constant folding von Nutzerfunktionen: ein Funktionsliteral ist nur
 * faltbar, wenn sein Rumpf keinen Aufruf von native enthält - es ist
 * gewöhnliche core-lib-Builtins, über die Nutzercode beliebiges JS einbetten kann (siehe
 * tryBuildCallable). Die Menge der zur Prüfzeit ausgeführten Funktionen war bis zu dieser Stufe
 * kuratiert (nur runtime.ts); seither läuft erstmals emittierter Nutzercode zur Prüfzeit, und der
 * Language Server prüft beim Öffnen einer Datei ungefragt - eine Lücke hier bedeutet
 * Codeausführung beim bloßen Öffnen einer fremden .jul-Datei. Der Rumpf ist dabei beweisbar unrein
 * (native ist `~>`) und fällt deshalb meist schon am Purity-Gate in
 * tryFoldCall durch - dieser Walker ist trotzdem der unabhängige, strukturelle zweite Riegel:
 * Purity ruht auf dem geschriebenen `~>` in der core-lib, einer Deklaration, keinem Beweis.
 * Anders als inferBodyPurity steigt dieser Walker auch in verschachtelte Funktionsliterale ab -
 * sie werden als Teil desselben emittierten Slice mit ausgeführt, wenn die äußere Funktion
 * gefaltet wird, ihre eigene Purity ist dafür irrelevant.
 */
function containsNativeLiteral(expression: PositionedExpression): boolean {
	if (expression.type === 'functionCall') {
		const functionExpression = expression.functionExpression;
		if (functionExpression?.type === 'reference'
			&& functionExpression.name.name === 'native') {
			return true;
		}
	}
	return forEachChild(expression, child => containsNativeLiteral(child) ? true : undefined) ?? false;
}

/**
 * Versucht, einen Aufruf eines `->`-Builtins mit compile-time bekannten Argumenten auszuführen
 * und sein Ergebnis als präziseren Typ zurückzugeben - der emittierte Code bleibt unverändert,
 * gefaltet wird nur der Typ. `undefined` heißt "nicht gefaltet"; das ist kein Fehler und wird nie
 * gemeldet. Die Bedingungen (kein Argumentfehler, Aufruf über eine Referenz, beweisbar reiner
 * Aufruf, Konstante Argumente, Runtime-Export unter dem Namen bzw. baubarer Callable) werden unten
 * in dieser Reihenfolge geprüft.
 */
function tryFoldCall(
	functionExpression: SimpleExpression,
	functionType: CompileTimeType,
	boundArgsType: CompileTimeType,
	hasArgsError: boolean,
): CompileTimeType | undefined {
	// Die Laufzeit bekommt den Empfänger wieder getrennt, das ist ihre Aufrufkonvention.
	const { receiverType: prefixArgumentType, argsType } = splitReceiver(boundArgsType);
	if (hasArgsError) {
		return undefined;
	}
	if (functionExpression.type !== 'reference') {
		return undefined;
	}
	const resolvedFunctionType = resolveAlias(functionType);
	if (!isFunctionType(resolvedFunctionType) || getCallPurity(resolvedFunctionType, boundArgsType) !== 'pure') {
		return undefined;
	}
	// Ein Typkonstruktor (List, Or, ...) liefert ein Typobjekt, das sich nicht in einen Typ
	// zurückübersetzen lässt (constantValueToType): der Aufruf liefe umsonst. Gefragt ist der
	// Rückgabetyp dieses Aufrufs: Ein offener Rückgabetyp kann je nach Argument einen Typ liefern
	// (TypeOf(xs)/ElementType) oder einen Wert (AccumulatorType mit Integer).
	const declaredReturnJulType = resolveAlias(
		dereferenceArgumentTypesNested(resolvedFunctionType, boundArgsType, resolvedFunctionType.ReturnType)).julType;
	if (declaredReturnJulType === 'type'
		|| declaredReturnJulType === 'typeOf') {
		return undefined;
	}
	// Die Argumente zuerst: Sind sie nicht konstant, wäre der Callable (new Function mit der
	// ganzen Runtime als Bindungen) umsonst gebaut.
	const prefixValue = prefixArgumentType && typeToConstantValue(prefixArgumentType);
	if (prefixArgumentType && !prefixValue) {
		return undefined;
	}
	const argsValue = typeToConstantValue(argsType);
	if (!argsValue) {
		return undefined;
	}
	// Trägt der Typ ein literal, ist es eine Nutzerfunktion (case 'functionLiteral' setzt es) -
	// dafür der Auswerter (tryBuildCallable). Sonst ein Runtime-Export mit params unter diesem
	// Namen; params hängt nur an Builtins, die runtime.ts selbst per _createFunction(...)
	// registriert, ihre Namen sind über JUL3203 überdeckungsgeschützt. Eine per native
	// definierte Funktion (z.B. myFn = native(...)) trägt weder literal (sie entsteht aus
	// einer Signatur, nicht aus einem geprüften Rumpf) noch params (das hängt nur an runtime.ts-
	// Exporten) und faltet hier deshalb nicht - ihre `->`-Signatur ist eine ungeprüfte Zusicherung.
	const name = functionExpression.name.name;
	let callable: Function | undefined;
	if (resolvedFunctionType.literal) {
		callable = resolvedFunctionType.foldable ? tryBuildCallable(resolvedFunctionType) : undefined;
	}
	else {
		const runtimeFunction = (runtime as { [key: string]: unknown; })[escapeReservedJsVariableName(name)];
		callable = typeof runtimeFunction === 'function' && 'params' in runtimeFunction
			? runtimeFunction as Function
			: undefined;
	}
	if (!callable) {
		return undefined;
	}
	checkerStats.foldableCall++;
	try {
		const result = callWithConstantArguments(callable, resolvedFunctionType.ParamsType, prefixValue?.value, argsValue.value);
		const declaredReturnType = dereferenceArgumentTypesNested(resolvedFunctionType, boundArgsType, resolvedFunctionType.ReturnType);
		return constantValueToType(result, typeMayContainFloat(declaredReturnType));
	}
	catch {
		return undefined;
	}
}

/**
 * Kann ein Wert dieses Typs nachweislich einen Float enthalten? Dann bleibt eine
 * ganzzahlige number im Ergebnis ungefaltet (constantValueToType). Unbekanntes (Any, Rational, offene Rückgabetypen von
 * Nutzerfunktionen) zählt als nein: Eine ganzzahlige number ist dort ein Integer. Zur Laufzeit sind 2 und 2.0 ohnehin
 * nicht zu unterscheiden.
 */
function typeMayContainFloat(rawType: CompileTimeType, visited: Set<CompileTimeType> = new Set()): boolean {
	if (visited.has(rawType)) {
		return false;
	}
	visited.add(rawType);
	const type = resolveAlias(rawType);
	switch (type.julType) {
		case 'float':
		case 'floatLiteral':
			return true;
		case 'bound':
			return type.Family === 'float';
		case 'never':
		case 'empty':
		case 'boolean':
		case 'booleanLiteral':
		case 'integer':
		case 'integerLiteral':
		case 'text':
		case 'textLiteral':
		case 'date':
		case 'blob':
		case 'error':
		case 'regex':
			return false;
		case 'list':
		case 'dictionary':
			return typeMayContainFloat(type.ElementType, visited);
		case 'tuple':
			return type.ElementTypes.some(elementType => typeMayContainFloat(elementType, visited));
		case 'dictionaryLiteral':
			return Object.values(type.FieldTypes).some(fieldType => typeMayContainFloat(fieldType, visited));
		case 'or':
		case 'and':
			return type.ChoiceTypes.some(choiceType => typeMayContainFloat(choiceType, visited));
		default:
			return false;
	}
}

/**
 * Ruft callable mit konstanten Argumenten auf, wie der Emitter es für denselben Aufruf schreibt:
 * Eine List gibt die Argumente der Reihe nach, ein Dictionary ordnet nach den Parameternamen, das
 * Prefix-Argument belegt den ersten Parameter (ein Name für ihn fällt weg). Wirft, wenn die
 * Parameternamen unbekannt sind: Der Aufruf bleibt dann ungefaltet.
 */
function callWithConstantArguments(
	callable: Function,
	paramsType: CompileTimeType,
	prefixValue: unknown,
	args: unknown,
): unknown {
	const hasPrefix = prefixValue !== undefined;
	if (args === undefined || Array.isArray(args)) {
		return callable(...(hasPrefix ? [prefixValue] : []), ...(args ?? []));
	}
	const parameterNames = getKnownFieldNames(paramsType);
	if (!parameterNames) {
		throw new Error('Parameter names are unknown.');
	}
	return callable(...parameterNames.map((name, index) =>
		hasPrefix && !index
			? prefixValue
			: (args as { [name: string]: unknown; })[name]));
}

/**
 * Liefert der Aufruf eine Funktion, die im Rumpf der aufgerufenen steht, hält der Funktionstyp
 * fest, woran die Parameter gebunden sind - sonst teilen alle Aufrufe denselben deklarierten
 * Rückgabetyp, und divisibleBy(5) wäre weder faltbar noch von divisibleBy(3) zu unterscheiden.
 * Nur bei einem reinen Aufruf mit konstanten Argumenten, und nur wenn die aufgerufene Funktion
 * selbst nichts Ungebundenes aus einer umgebenden Funktion mitbringt. undefined heißt: bleibt
 * beim deklarierten Rückgabetyp.
 */
function bindClosureArguments(
	functionExpression: SimpleExpression,
	functionType: CompileTimeType,
	boundArgsType: CompileTimeType,
	returnType: CompileTimeType,
): CompileTimeFunctionType | undefined {
	const { receiverType: prefixArgumentType, argsType } = splitReceiver(boundArgsType);
	if (functionExpression.type !== 'reference') {
		return undefined;
	}
	const callee = resolveAlias(functionType);
	const result = resolveAlias(returnType);
	if (!isFunctionType(callee)
		|| !isFunctionType(result)
		|| !result.literal
		|| callee.purity !== 'pure') {
		return undefined;
	}
	const calleeLiteral = callee.literal;
	if (!calleeLiteral
		|| calleeLiteral.params.type !== 'parameters'
		|| calleeLiteral.params.rest) {
		return undefined;
	}
	if (isInsideFunctionLiteral(calleeLiteral)
		&& !callee.boundArguments) {
		return undefined;
	}
	if (!isInside(result.literal, calleeLiteral)) {
		return undefined;
	}
	const argsValue = typeToConstantValue(argsType);
	const prefixValue = prefixArgumentType && typeToConstantValue(prefixArgumentType);
	if (!argsValue
		|| (prefixArgumentType && !prefixValue)) {
		return undefined;
	}
	const positionalValues: unknown[] = [
		...(prefixValue ? [prefixValue.value] : []),
		...(Array.isArray(argsValue.value)
			? argsValue.value
			: argsValue.value === undefined
				? []
				: [argsValue.value]),
	];
	const parameterNames = calleeLiteral.params.singleFields.map(field => field.name.name);
	if (positionalValues.length > parameterNames.length) {
		return undefined;
	}
	const values: { [name: string]: unknown; } = { ...callee.boundArguments?.values };
	parameterNames.forEach((parameterName, index) => {
		values[parameterName] = positionalValues[index];
	});
	const argumentsDisplay = getAllArgTypes(boundArgsType)
		?.map(argType => typeToString(argType, 0, 1))
		.join(' ') ?? '';
	return createCompileTimeFunctionType(result.ParamsType, result.ReturnType, result.purity, result.aliasName, {
		...getFunctionTypeFacts(result),
		boundArguments: {
			values: values,
			display: `${functionExpression.name.name}(${argumentsDisplay})`,
		},
	});
}

//#endregion Typ Arithmetik

//#region assume

/**
 * `assume` behauptet einen Typ, den der Checker nicht beweisen kann.
 *
 * Unbewiesen (`assignable !== true`) ist genau der Fall, für den `assume` gedacht ist. Außerhalb
 * von *.test.jul prüft ihn aber nichts: Ein normaler Build übernimmt die Behauptung ungeprüft,
 * deshalb die Warnung, die der Aufrufer mit `#ignore` begründet.
 *
 * Beweist der Checker den Typ schon, ist die Behauptung überflüssig und verdeckt nur, dass sie
 * nicht mehr gebraucht wird (z. B. nach einer verbesserten Typinferenz). Ausgenommen ist das
 * bewusste Verbreitern auf Any und ein Literal als Wert.
 */
function checkAssume(
	call: ParseFunctionCall,
	valueExpression: ParseValueExpression | undefined,
	boundArgsType: CompileTimeType,
	filePath: string,
	errors: CompilerError[],
): void {
	const argTypes = getAllArgTypes(boundArgsType);
	if (!argTypes) {
		return;
	}
	// Ein weggelassenes Argument ist Empty, als Zieltyp also der Typ Empty.
	const valueType = resolvePlaceholders(argTypes[0] ?? builtinEmpty);
	const targetType = argTypes[1]
		? resolvePlaceholders(valueOf(argTypes[1]))
		: builtinEmpty;
	if (isTypeAssignable(valueType, targetType).assignable !== true) {
		if (isTestFilePath(filePath)) {
			return;
		}
		errors.push({
			code: ErrorCode.uncheckedAssume,
			message: `Unchecked assume: outside of tests nothing checks that the value is ${typeToString(targetType, 0, 1)}. Explain why it always holds with #ignore JUL${ErrorCode.uncheckedAssume}.`,
			startRowIndex: call.startRowIndex,
			startColumnIndex: call.startColumnIndex,
			endRowIndex: call.endRowIndex,
			endColumnIndex: call.endColumnIndex,
		});
		return;
	}
	// Ein hingeschriebenes Literal zu verbreitern (`assume(5 Integer)`) ist die Art, einen
	// Wert undurchsichtig zu machen, kein Leerlauf.
	switch (valueExpression?.type) {
		case 'integer':
		case 'float':
		case 'fraction':
		case 'text':
		case 'list':
		case 'dictionary':
			return;
		default:
			break;
	}
	// `assume(x Any)` mit einem genaueren x vergisst den Typ absichtlich, das ist kein Leerlauf.
	if (targetType.julType === 'any'
		&& valueType.julType !== 'any') {
		return;
	}
	errors.push({
		code: ErrorCode.redundantAssume,
		message: `Redundant assume: the value is already known to be ${typeToString(targetType, 0, 1)}.`,
		startRowIndex: call.startRowIndex,
		startColumnIndex: call.startColumnIndex,
		endRowIndex: call.endRowIndex,
		endColumnIndex: call.endColumnIndex,
	});
}

//#endregion assume

//#region assert

/**
 * Eine Bedingung, die schon beim Kompilieren feststeht, ist sinnloser Code: true prüft nichts,
 * false schlägt bei jeder Ausführung fehl. Je Fall ein eigener Code, das Zweite ist eher ein Bug.
 * In *.test.jul ist true der Normalfall (ein Test über pure Funktionen mit festen Werten), false
 * ein fehlschlagender Test (JUL5200). Gefaltet wird dafür nichts Zusätzliches: Die Bedingung ist
 * beim Check des Aufrufs bereits gefaltet, ihr Typ ist dann das Literal.
 */
function checkConstantAssert(
	checkResult: CheckResult,
	call: ParseFunctionCall,
	boundArgsType: CompileTimeType,
	filePath: string,
	errors: CompilerError[],
): void {
	const argTypes = getAllArgTypes(boundArgsType);
	if (argTypes?.length !== 2) {
		return;
	}
	const conditionType = resolvePlaceholders(argTypes[1]!);
	if (conditionType.julType !== 'booleanLiteral') {
		return;
	}
	if (isTestFilePath(filePath)) {
		if (!conditionType.value) {
			errors.push(getTestFailsError(checkResult, call));
		}
		return;
	}
	errors.push(conditionType.value
		? {
			code: ErrorCode.assertConditionAlwaysTrue,
			message: 'The condition of assert is always true, the assert checks nothing.',
			startRowIndex: call.startRowIndex,
			startColumnIndex: call.startColumnIndex,
			endRowIndex: call.endRowIndex,
			endColumnIndex: call.endColumnIndex,
		}
		: {
			code: ErrorCode.assertConditionAlwaysFalse,
			message: 'The condition of assert is always false, the assert fails every time.',
			startRowIndex: call.startRowIndex,
			startColumnIndex: call.startColumnIndex,
			endRowIndex: call.endRowIndex,
			endColumnIndex: call.endColumnIndex,
		});
}

//#endregion assert

//#region test

/**
 * Ein assert in *.test.jul, dessen Bedingung statisch false ist: Der Test schlägt in jedem Lauf
 * fehl. Die Meldung nennt den äußersten Aufruf der Bedingung mit den gefalteten Argumenten.
 */
function getTestFailsError(checkResult: CheckResult, assertCall: ParseFunctionCall): CompilerError {
	const { condition } = getAssertCallArguments(assertCall);
	const callText = condition?.type === 'functionCall'
		? getFoldedCallText(checkResult, condition)
		: undefined;
	const position = callText
		? condition!
		: assertCall;
	return {
		code: ErrorCode.testFails,
		message: `Test fails.\n${callText ? `${callText} returns false.` : 'The condition is false.'}`,
		startRowIndex: position.startRowIndex,
		startColumnIndex: position.startColumnIndex,
		endRowIndex: position.endRowIndex,
		endColumnIndex: position.endColumnIndex,
	};
}

/**
 * `test` ist nur in *.test.jul erlaubt.
 */
function checkTestCall(
	call: ParseFunctionCall,
	filePath: string,
	errors: CompilerError[],
): void {
	if (!isTestFilePath(filePath)) {
		errors.push({
			code: ErrorCode.testOutsideTestFile,
			message: `'test' is only allowed in *.test.jul files.`,
			startRowIndex: call.startRowIndex,
			startColumnIndex: call.startColumnIndex,
			endRowIndex: call.endRowIndex,
			endColumnIndex: call.endColumnIndex,
		});
		return;
	}
	if (call.parent) {
		errors.push({
			code: ErrorCode.testNotTopLevel,
			message: `'test' is only allowed at the top level of a file.`,
			startRowIndex: call.startRowIndex,
			startColumnIndex: call.startColumnIndex,
			endRowIndex: call.endRowIndex,
			endColumnIndex: call.endColumnIndex,
		});
	}
	const { name } = getTestCallArguments(call);
	if (name && getTestName(call) === undefined) {
		errors.push({
			code: ErrorCode.testNameNotLiteral,
			message: 'The name of a test must be a text literal without interpolation.',
			startRowIndex: name.startRowIndex,
			startColumnIndex: name.startColumnIndex,
			endRowIndex: name.endRowIndex,
			endColumnIndex: name.endColumnIndex,
		});
	}
}

/**
 * Die Referenz ist selbst die aufgerufene Funktion eines Aufrufs, auch in der Präfixform.
 */
function isCalledFunction(reference: ParseReference): boolean {
	const parent = reference.parent;
	return parent?.type === 'functionCall'
		&& parent.functionExpression === reference;
}

/**
 * Jeder weitere Test gleichen Namens in der Datei. Nur auf oberster Ebene, ein test anderswo ist
 * schon JUL2702, und ohne literalen Namen JUL2701.
 */
function reportDuplicateTestNames(file: ParsedExpressions2): void {
	const names = new Set<string>();
	file.expressions?.forEach(expression => {
		if (expression.type !== 'functionCall'
			|| expression.functionExpression?.type !== 'reference'
			|| expression.functionExpression.name.name !== 'test') {
			return;
		}
		const name = getTestName(expression);
		if (name === undefined) {
			return;
		}
		if (names.has(name)) {
			const nameExpression = getTestCallArguments(expression).name!;
			file.errors.push({
				code: ErrorCode.duplicateTestName,
				message: `Duplicate test name '${name}' in this file.`,
				startRowIndex: nameExpression.startRowIndex,
				startColumnIndex: nameExpression.startColumnIndex,
				endRowIndex: nameExpression.endRowIndex,
				endColumnIndex: nameExpression.endColumnIndex,
			});
		}
		names.add(name);
	});
}

/**
 * Aufruf mit seinen gefalteten Argumenten, z.B. `equal(600 400)`. Nur für eine Referenz als
 * Funktion und für Argumente, deren Typen sich als Liste lesen lassen.
 */
function getFoldedCallText(checkResult: CheckResult, call: ParseFunctionCall): string | undefined {
	const functionExpression = call.functionExpression;
	const argsType = getTypeInfo(checkResult, call.arguments)?.type;
	if (functionExpression?.type !== 'reference'
		|| !argsType) {
		return undefined;
	}
	const argTypes = getAllArgTypes(bindReceiver(getTypeInfo(checkResult, call.prefixArgument)?.type, argsType));
	if (!argTypes) {
		return undefined;
	}
	const argsText = argTypes.map(argType => typeToString(resolvePlaceholders(argType), 0, 1)).join(' ');
	return `${functionExpression.name.name}(${argsText})`;
}

//#endregion test

//#region verworfene Werte

/**
 * Meldet Argumente, die im Quelltext stehen und nirgends ankommen, weil die Parameterliste sie
 * nicht aufnimmt. Dass mehr Argumente überhaupt zulässig sind, ist die Regel der Sprache und kein
 * Fehler: ein Typ nennt Anforderungen, kein vollständiges Bild. Gemeldet wird deshalb nur, was an
 * dieser Stelle geschrieben steht und gelöscht werden kann.
 *
 * Nur beim Aufruf: assignArgs bindet ausschließlich die deklarierten Parameter, alles weitere
 * fällt weg. Eine Zuweisung verwirft dagegen nichts - der TypeGuard prüft, er formt nicht um,
 * und das Symbol behält den Typ des Werts samt aller Elemente und Felder.
 */
function checkDiscardedArguments(
	writtenArgs: BracketedExpression,
	paramsType: CompileTimeType,
	hasReceiver: boolean,
	errors: CompilerError[],
): void {
	const prefixArgumentCount = hasReceiver ? 1 : 0;
	// Die Parameter-Namen, die bereits vom Prefix gebunden sind
	const prefixParameterNames = prefixArgumentCount > 0
		? getKnownFieldNames(paramsType)?.slice(0, prefixArgumentCount)
		: undefined;
	switch (writtenArgs.type) {
		case 'list':
			checkDiscardedElements(writtenArgs, paramsType, prefixArgumentCount, errors);
			return;
		case 'dictionary': {
			const knownNames = getKnownFieldNames(paramsType);
			if (knownNames) {
				checkDiscardedFields(
					writtenArgs,
					knownNames,
					fieldName => `There is no parameter named '${fieldName}'.`,
					errors,
					prefixParameterNames,
				);
			}
			return;
		}
		default:
			return;
	}
}

function checkDiscardedElements(
	writtenList: ParseListLiteral,
	paramsType: CompileTimeType,
	prefixArgumentCount: number,
	errors: CompilerError[],
): void {
	// Ein Spread verschiebt alle folgenden Indizes unbekannt weit, damit steht nicht fest,
	// welches Element überzählig wäre.
	if (writtenList.values.some(value => value.type === 'spread')) {
		return;
	}
	const arity = getKnownArity(paramsType);
	if (arity === undefined) {
		return;
	}
	const writtenValues = writtenList.values as ParseValueExpression[];
	const writtenFrom = arity - prefixArgumentCount;
	if (writtenFrom >= writtenValues.length) {
		return;
	}
	const totalCount = writtenValues.length + prefixArgumentCount;
	const subject = arity === 1
		? 'argument'
		: 'arguments';
	writtenValues.slice(Math.max(0, writtenFrom)).forEach(writtenValue => {
		errors.push({
			code: ErrorCode.discardedValue,
			message: `This value is discarded. Expected ${arity} ${subject}, got ${totalCount}.`,
			startRowIndex: writtenValue.startRowIndex,
			startColumnIndex: writtenValue.startColumnIndex,
			endRowIndex: writtenValue.endRowIndex,
			endColumnIndex: writtenValue.endColumnIndex,
		});
	});
}

function checkDiscardedFields(
	writtenDictionary: ParseDictionaryLiteral,
	knownNames: string[],
	getMessage: (fieldName: string) => string,
	errors: CompilerError[],
	prefixParameterNames?: string[],
): void {
	// Ein Spread bringt unbekannte Felder mit, damit steht nicht fest, welches überzählig wäre.
	if (writtenDictionary.fields.some(field => field.type === 'spread')) {
		return;
	}
	writtenDictionary.fields.forEach(field => {
		if (field.type !== 'singleDictionaryField') {
			return;
		}
		const fieldName = getCheckedEscapableName(field.name);
		if (!fieldName) {
			return;
		}
		// Prüfe ZUERST ob der Name vom Prefix-Argument bereits gebunden ist
		if (prefixParameterNames?.includes(fieldName)) {
			errors.push({
				code: ErrorCode.discardedValue,
				message: `This value is discarded. Parameter '${fieldName}' is already bound by the prefix argument.`,
				startRowIndex: field.startRowIndex,
				startColumnIndex: field.startColumnIndex,
				endRowIndex: field.endRowIndex,
				endColumnIndex: field.endColumnIndex,
			});
			return;
		}
		// Dann: ist der Name bekannt (als Parameter)?
		if (knownNames.includes(fieldName)) {
			return;  // Alles OK
		}
		// Sonst: unbekannter Name
		errors.push({
			code: ErrorCode.discardedValue,
			message: `This value is discarded. ${getMessage(fieldName)}`,
			startRowIndex: field.startRowIndex,
			startColumnIndex: field.startColumnIndex,
			endRowIndex: field.endRowIndex,
			endColumnIndex: field.endColumnIndex,
		});
	});
}

/**
 * Meldet Felder eines Literals, die beim Destructuring niemand bindet. Anders als bei einer
 * Definition hält hier keine Variable den ganzen Wert - gebunden werden nur die genannten Namen,
 * alles andere ist danach unerreichbar.
 */
function checkDiscardedDestructuringFields(
	writtenValue: ParseValueExpression | undefined,
	fields: ParseDestructuringField[],
	errors: CompilerError[],
): void {
	if (writtenValue?.type !== 'dictionary') {
		return;
	}
	const boundNames = fields.map(field => field.source?.name ?? field.name.name);
	checkDiscardedFields(
		writtenValue,
		boundNames,
		fieldName => `'${fieldName}' is not destructured.`,
		errors,
	);
}

/**
 * Wie viele Argumente die Parameterliste positionell aufnimmt.
 * undefined heißt "nicht entscheidbar" - ein rest nimmt beliebig viele, und bei List, Any, Or
 * oder einem Platzhalter ist die Stelligkeit unbekannt.
 */
function getKnownArity(paramsType: CompileTimeType): number | undefined {
	if (isParametersType(paramsType)) {
		return paramsType.rest
			? undefined
			: paramsType.singleNames.length;
	}
	if (paramsType.julType === 'tuple') {
		return paramsType.ElementTypes.length;
	}
	return undefined;
}

/**
 * Welche Namen die Parameterliste aufnimmt.
 * undefined heißt "nicht entscheidbar" - ein rest nimmt beliebige, und bei Dictionary, Any oder
 * einem Platzhalter ist die Feldmenge unbekannt.
 */
function getKnownFieldNames(paramsType: CompileTimeType): string[] | undefined {
	if (isParametersType(paramsType)) {
		return paramsType.rest
			? undefined
			: paramsType.singleNames.map(parameter => parameter.name);
	}
	if (isDictionaryLiteralType(paramsType)) {
		return Object.keys(paramsType.FieldTypes);
	}
	return undefined;
}

//#endregion verworfene Werte

//#region Reihenfolge der Argumente

/**
 * Die Parameternamen (source ?? name) der Funktion, in deren eigener Definition der Aufruf steht,
 * wenn sie ein Literal mit einfacher Parameterliste ist. undefined sonst.
 */
/**
 * Steht das Funktionsliteral direkt als Wert einer Definition und hat einen deklarierten
 * Rückgabetyp, gilt im eigenen Rumpf die deklarierte Signatur: Ein rekursiver Aufruf liefert den
 * deklarierten Rückgabetyp statt Any. Das ist sicher, weil der Rumpf gegen ihn geprüft wird. Der
 * Rückgabetyp bleibt roh, damit ein Verweis auf eigene Parameter je Aufruf aufgelöst wird: Er zeigt
 * über die gemeinsame Identität auf diese Parameter. Die Purity ist unbekannt, der rekursive Aufruf
 * zählt in inferBodyPurity ohnehin als rein.
 */
function setDeclaredSignatureOfDefinition(
	functionLiteral: ParseFunctionLiteral,
	scopes: SymbolTable[],
	paramsType: CompileTimeType,
	identity: FunctionIdentity,
	checkResult: CheckResult,
): void {
	const definition = functionLiteral.parent;
	if (definition?.type !== 'definition'
		|| definition.value !== functionLiteral) {
		return;
	}
	const ownSymbol = findSymbolInScopes(definition.name.name, scopes)?.symbol;
	if (!ownSymbol
		|| getSymbolTypeInfo(checkResult, ownSymbol)) {
		return;
	}
	const returnType = valueOf(getTypeInfo(checkResult, functionLiteral.returnType)!.type);
	setDeclaredSignature(checkResult, ownSymbol, createCompileTimeFunctionType(paramsType, returnType, 'unknown', undefined, {
		identity: identity,
	}));
}

function getSelfReferenceParameterNames(functionExpression: SimpleExpression): string[] | undefined {
	if (functionExpression.type !== 'reference') {
		return undefined;
	}
	const name = functionExpression.name.name;
	let current: PositionedExpression | undefined = functionExpression.parent;
	while (current) {
		if (current.type === 'definition'
			&& current.name.name === name) {
			const literal = current.value;
			return literal?.type === 'functionLiteral'
				&& literal.params.type === 'parameters'
				&& !literal.params.rest
				? literal.params.singleFields.map(field => field.source?.name ?? field.name.name)
				: undefined;
		}
		current = current.parent;
	}
	return undefined;
}

/**
 * Benannte Argumente stehen in der Reihenfolge der Parameter, Auslassen ist erlaubt. Ein Aufruf
 * mit Namen ist ein positionaler Aufruf mit Beschriftung: Die Namen werden geprüft, nicht zur Laufzeit
 * zugeordnet. Namen, die kein Parameter kennt, oder die das Prefix-Argument schon bindet, meldet
 * checkDiscardedArguments und gehen hier nicht in die Reihenfolge ein.
 */
function checkArgumentOrder(
	writtenArgs: BracketedExpression,
	knownNames: string[] | undefined,
	hasReceiver: boolean,
	errors: CompilerError[],
): void {
	if (writtenArgs.type !== 'dictionary'
		|| !knownNames) {
		return;
	}
	const prefixParameterName = hasReceiver
		? knownNames[0]
		: undefined;
	let highestIndex = -1;
	let highestName = '';
	writtenArgs.fields.forEach(field => {
		if (field.type !== 'singleDictionaryField') {
			return;
		}
		const fieldName = getCheckedEscapableName(field.name);
		if (fieldName === undefined
			|| fieldName === prefixParameterName) {
			return;
		}
		const parameterIndex = knownNames.indexOf(fieldName);
		if (parameterIndex < 0) {
			return;
		}
		if (parameterIndex > highestIndex) {
			highestIndex = parameterIndex;
			highestName = fieldName;
			return;
		}
		errors.push({
			code: ErrorCode.argumentsOutOfOrder,
			message: `Named arguments must follow the parameter order (${knownNames.join(', ')}). '${fieldName}' comes after '${highestName}'.`,
			startRowIndex: field.startRowIndex,
			startColumnIndex: field.startColumnIndex,
			endRowIndex: field.endRowIndex,
			endColumnIndex: field.endColumnIndex,
		});
	});
}

/**
 * Ein Spread in der Argumentliste muss eine List sein. Ein Dictionary hat keine Reihenfolge,
 * die sich den Parametern zuordnen ließe, ebenso wenig ein Wert unbekannten Typs.
 */
function checkSpreadArgument(
	checkResult: CheckResult,
	writtenArgs: BracketedExpression,
	errors: CompilerError[],
): void {
	const spreads: ParseSpreadValueExpression[] = writtenArgs.type === 'object'
		? writtenArgs.values
		: writtenArgs.type === 'dictionary'
			? writtenArgs.fields.filter((field): field is ParseSpreadValueExpression => field.type === 'spread')
			: [];
	spreads.forEach(spread => {
		const sourceType = getTypeInfo(checkResult, spread.value) && resolvePlaceholders(getTypeInfo(checkResult, spread.value)!.type);
		if (sourceType && getSpreadElementTypes(sourceType)) {
			return;
		}
		errors.push({
			code: ErrorCode.spreadArgumentNotList,
			message: 'A spread in the argument list must be a list.',
			startRowIndex: spread.startRowIndex,
			startColumnIndex: spread.startColumnIndex,
			endRowIndex: spread.endRowIndex,
			endColumnIndex: spread.endColumnIndex,
		});
	});
}

//#endregion Reihenfolge der Argumente

/**
 * Ein Params-Typ wird gegen die Argumentkollektion geprüft. Kann keiner seiner Werte eine
 * Kollektion sein, ist die Funktion nicht aufrufbar und greift auch als branch nie.
 */
function checkParamsTypeIsCollection(
	checkResult: CheckResult,
	params: SimpleExpression | ParseParameterFields,
	errors: CompilerError[],
): void {
	if (params.type === 'parameters') {
		return;
	}
	const paramsType = valueOf(getTypeInfo(checkResult, params) && resolvePlaceholders(getTypeInfo(checkResult, params)!.type));
	if (!isDefinitelyNotCollectionType(paramsType)) {
		return;
	}
	errors.push({
		code: ErrorCode.paramsTypeIsNotCollection,
		message: `Expected the params type to describe an argument collection. Did you mean [${typeToString(paramsType, 0, 0)}]?`,
		startRowIndex: params.startRowIndex,
		startColumnIndex: params.startColumnIndex,
		endRowIndex: params.endRowIndex,
		endColumnIndex: params.endColumnIndex,
	});
}

/**
 * Ein Funktionswert in einem Typ-Kopf wie [isEven] ist ein Prädikat und muss dieselben
 * Bedingungen erfüllen wie in einem Typguard. Tiefer verschachtelte, etwa in Or(isEven Text),
 * prüft bereits der Type-Parameter von Or.
 */
function checkTypeHeadPredicates(
	checkResult: CheckResult,
	params: SimpleExpression | ParseParameterFields,
	errors: CompilerError[],
): void {
	if (params.type !== 'list') {
		return;
	}
	params.values.forEach(value => {
		if (value.type === 'spread') {
			return;
		}
		const valueType = getTypeInfo(checkResult, value) && resolveAlias(resolvePlaceholders(getTypeInfo(checkResult, value)!.type));
		if (!isFunctionType(valueType)) {
			return;
		}
		const assignability = isTypeAssignableForPredicateFunction(valueType);
		// TODO warnen bei unbekannter assignability?
		if (assignability.assignable === false) {
			errors.push({
				code: ErrorCode.typeGuardIsNotType,
				message: assignability.error.getMessage(),
				startRowIndex: value.startRowIndex,
				startColumnIndex: value.startColumnIndex,
				endRowIndex: value.endRowIndex,
				endColumnIndex: value.endColumnIndex,
			});
		}
	});
}

/**
 * true, wenn kein Wert dieses Typs eine Argumentkollektion sein kann.
 * Empty gehört dazu (der Aufruf ohne Argumente) und fällt daher nicht darunter.
 * Im Zweifel false: nicht aufgelöste Typen und Never bleiben ungemeldet.
 */
function isDefinitelyNotCollectionType(rawType: CompileTimeType): boolean {
	const type = resolveAlias(rawType);
	switch (type.julType) {
		case 'blob':
		case 'boolean':
		case 'booleanLiteral':
		case 'date':
		case 'float':
		case 'floatLiteral':
		case 'function':
		case 'bound':
		case 'integer':
		case 'integerLiteral':
		case 'text':
		case 'textLiteral':
			return true;
		case 'or':
			// nur wenn keiner der Choices eine Kollektion sein kann
			return type.ChoiceTypes.every(isDefinitelyNotCollectionType);
		default:
			// and bleibt bewusst draußen: ein unbewohnter Schnitt wäre sonst ein Fehler
			return false;
	}
}

function setFunctionRefForParams(
	checkResult: CheckResult,
	params: ParseParameterFields,
	identity: FunctionIdentity,
	functionScopes: NonEmptyArray<SymbolTable>,
): void {
	params.singleFields.forEach(parameter => {
		if (parameter.name.name === discardName) {
			return;
		}
		const parameterSymbol = findParameterSymbol(parameter, functionScopes);
		setFunctionRef(checkResult, parameterSymbol, identity);
	});
	const restParameter = params.rest;
	if (restParameter
		&& restParameter.name.name !== discardName) {
		const parameterSymbol = findParameterSymbol(restParameter, functionScopes);
		setFunctionRef(checkResult, parameterSymbol, identity);
	}
}

/**
 * Findet die innerste Position im Quelltext, an der der Zuweisungsfehler tatsächlich sitzt:
 * steigt durch verschachtelte Listen- und Dictionary-Literale sowie durch die Argumentliste
 * eines Aufrufs ab, solange ein geschriebenes Kind dem Typ widerspricht, den seine Stelle
 * verlangt. Welcher Typ das ist, hat der Checker beim Inferieren am Kind gemerkt (expectedType),
 * samt Spread und Aussortieren von Union-Zweigen. Ein fehlendes Feld oder Element hat keinen
 * Ausdruck zum Zeigen und bricht den Abstieg an dieser Stelle ab - undefined heißt "keine
 * genauere Position als die aufrufende Stelle".
 * Nach dem Vorbild von TypeScript/Rust/Elm: eine Diagnose, eine möglichst genaue Position,
 * statt einer zweiten Diagnose mit demselben Text an einer weniger genauen Stelle.
 */
function findInnermostErrorPosition(checkResult: CheckResult, value: PositionedExpression | undefined): Positioned | undefined {
	for (const child of getWrittenChildValues(value)) {
		const position = findErrorPositionInChild(checkResult, child);
		if (position) {
			return position;
		}
	}
	return undefined;
}

/**
 * Die innerste Position in child, falls child selbst seinem erwarteten Typ widerspricht.
 */
function findErrorPositionInChild(checkResult: CheckResult, child: ParseValueExpression): Positioned | undefined {
	return hasExpectedTypeError(checkResult, child)
		? findInnermostErrorPosition(checkResult, child) ?? child
		: undefined;
}

/**
 * Die geschriebenen Elemente einer Liste bzw. Feldwerte eines Dictionaries, ohne Spreads.
 */
function getWrittenChildValues(value: PositionedExpression | undefined): ParseValueExpression[] {
	switch (value?.type) {
		case 'list':
			return value.values.filter((element): element is ParseValueExpression => element.type !== 'spread');
		case 'dictionary':
			return value.fields
				.map(field => field.type === 'singleDictionaryField' ? field.value : undefined)
				.filter(isDefined);
		default:
			return [];
	}
}

function hasExpectedTypeError(checkResult: CheckResult, expression: ParseValueExpression): boolean {
	const expectedType = getExpectedType(checkResult, expression);
	const ownType = getTypeInfo(checkResult, expression)?.type;
	if (!expectedType || !ownType) {
		return false;
	}
	// Zuerst ungelöst, wie die Prüfung des Aufrufs selbst (isTypeAssignable bekommt argsType
	// bewusst ungelöst) - sonst findet die Suche den Fehler nicht wieder, den sie erklären soll.
	return isSubtypeOf(ownType, expectedType) === false
		|| isSubtypeOf(resolvePlaceholders(ownType), resolvePlaceholders(expectedType)) === false;
}

function getParamsType(possibleFunctionType: CompileTimeType | undefined): CompileTimeType {
	const functionType = possibleFunctionType && resolveAlias(possibleFunctionType);
	if (isFunctionType(functionType)) {
		return resolveAlias(functionType.ParamsType);
	}
	// Eine übergebene Funktion ist im Rumpf ein Parameterverweis und wird gegen ihren deklarierten Typ
	// aufgerufen. Roh, nicht aufgelöst: Sonst stünde für einen Parametertyp wie TypeOf(x) schon die
	// Schranke von x, und der Rumpf würde nur für irgendeinen Aufruf geprüft statt für jeden.
	if (functionType?.julType === 'parameterReference') {
		const declaredType = getParameterUpperBound(functionType);
		const declaredFunctionType = declaredType && resolveAlias(declaredType);
		if (isFunctionType(declaredFunctionType)) {
			return resolveAlias(declaredFunctionType.ParamsType);
		}
	}
	// Ein Aufruf von etwas Ungültigem prüft seine Argumente gegen nichts Erfundenes.
	if (functionType?.julType === 'invalid') {
		return builtinInvalid;
	}
	return builtinAny;
}

function getReturnTypeFromFunctionType(possibleFunctionType: TypeInfo | undefined): CompileTimeType {
	if (!possibleFunctionType) {
		return builtinAny;
	}
	const rawType = possibleFunctionType.type;
	if (isFunctionType(rawType)) {
		return rawType.ReturnType;
	}
	// Ein Funktions-Parameter ist im Rumpf ein offener Verweis. Zugesichert ist sein deklarierter
	// Funktionstyp, also auch dessen Rückgabetyp.
	if (isDeferredType(rawType)) {
		const declaredType = resolvePlaceholders(rawType);
		if (isFunctionType(declaredType)) {
			return declaredType.ReturnType;
		}
	}
	if (resolveAlias(rawType).julType === 'invalid') {
		return builtinInvalid;
	}
	return builtinAny;
}

function getArgValueExpressions(args: BracketedExpression): (ParseValueExpression | undefined)[] {
	switch (args.type) {
		case 'binding':
		case 'data':
			return [];
		case 'dictionary':
			return args.fields.map(field => field.value);
		case 'dictionaryType':
			return [];
		case 'empty':
			return [];
		case 'list':
			return args.values.map(value => {
				return value.type === 'spread'
					? value.value
					: value;
			});
		case 'object':
			return args.values.map(value => {
				return value.value;
			});
		default: {
			const assertNever: never = args;
			throw new Error(`Unexpected args.type: ${(assertNever as BracketedExpression).type}`);
		}
	}
}

//#region Warnung bei unknown

/**
 * Meldet ein unknown an einer meldenden Stelle als Warnung. Die Prüfung selbst bleibt unverändert:
 * unknown ist weiter zulässig, es wird nur sichtbar.
 */
function reportUnknown(
	assignability: TypeAssignability,
	checkContext: CheckContext,
	subject: 'Definition' | 'Argument' | 'Return',
	source: CompileTimeType,
	target: CompileTimeType,
	position: Positioned,
): void {
	if (!checkContext.warnUnknown
		|| assignability.assignable !== undefined) {
		return;
	}
	checkContext.file.errors.push({
		code: ErrorCode.typeNotProven,
		message: `${subject} type can not be verified.
Can not prove that ${typeToString(resolvePlaceholders(source), 0, 1, true)} is assignable to ${typeToString(resolvePlaceholders(target), 0, 1)}.`,
		startRowIndex: position.startRowIndex,
		startColumnIndex: position.startColumnIndex,
		endRowIndex: position.endRowIndex,
		endColumnIndex: position.endColumnIndex,
	});
}

//#endregion Warnung bei unknown

//#region Schreibweise

/**
 * 'type': die Werte sind sicher Typen, 'value': sicher keine, 'unknown': lässt sich nicht sagen.
 * Kriterium ist der statische Typ, nicht die Zuweisbarkeit an Type - die erfüllt jeder Literalwert.
 */
export type Typeness = 'type' | 'value' | 'unknown';

/**
 * Teilt einen statischen Typ danach ein, ob die Werte, die er beschreibt, Typen sind.
 * Eine Funktion ist so viel Typ wie ihr Rückgabetyp: liefert sie sicher einen Typ, ist sie ein
 * höherer Typ. Prädikate sind vorerst ausgenommen.
 */
export function classifyTypeness(type: CompileTimeType | undefined): Typeness {
	return classifyTypenessOnPath(type, 0, []) ?? 'unknown';
}

/**
 * undefined: ein Alias, der schon auf dem Pfad liegt (Node in den eigenen children). Diese Stelle
 * ist so viel Typ wie der umgebende Typ und trägt nichts Eigenes bei. Ohne das liefe der Durchlauf
 * bei zwei rekursiven Feldern (Bin mit left und right) exponentiell, bis zur Tiefenbremse.
 */
function classifyTypenessOnPath(
	type: CompileTimeType | undefined,
	depth: number,
	/** Kurz, deshalb ein Array statt eines Set: das entstünde bei jedem Aufruf neu. */
	aliasesOnPath: SymbolDefinition[],
): Typeness | undefined {
	if (!type || depth > maxTypenessDepth) {
		return 'unknown';
	}
	if (type.julType === 'alias') {
		if (aliasesOnPath.includes(type.symbol)) {
			return undefined;
		}
		aliasesOnPath.push(type.symbol);
		try {
			return classifyTypenessOnPath(resolveAlias(type), depth + 1, aliasesOnPath);
		}
		finally {
			aliasesOnPath.pop();
		}
	}
	const resolved = resolveAlias(type);
	switch (resolved.julType) {
		case 'type':
		case 'typeOf':
			return 'type';
		case 'boolean':
		case 'booleanLiteral':
		case 'integer':
		case 'integerLiteral':
		case 'float':
		case 'floatLiteral':
		case 'text':
		case 'textLiteral':
		case 'date':
		case 'blob':
		case 'error':
		case 'regex':
		case 'empty':
		case 'stream':
		case 'bound':
		case 'add':
		case 'subtract':
		case 'lengthOf':
		case 'keyOf':
		case 'indexRange':
			return 'value';
		case 'list':
		case 'dictionary':
			return classifyTypenessOnPath(resolved.ElementType, depth + 1, aliasesOnPath);
		case 'tuple':
			return combineTypeness(resolved.ElementTypes.map(elementType => classifyTypenessOnPath(elementType, depth + 1, aliasesOnPath)));
		// Ein Dictionary mit = ist ein Wert, auch wenn alle Felder Typen sind. Der Dictionary-Typ
		// [x: Integer] hat den Typ TypeOf(...) und wird oben als Typ erkannt. Anders als beim Tupel
		// gibt es hier keine gemeinsame Schreibweise für Wert und Typ.
		case 'dictionaryLiteral':
			return 'value';
		case 'or':
			return combineTypeness(resolved.ChoiceTypes.map(choiceType => classifyTypenessOnPath(choiceType, depth + 1, aliasesOnPath)));
		case 'and': {
			// Der Schnitt ist Teilmenge jedes Operanden: ein eindeutiger Operand genügt.
			const choices = resolved.ChoiceTypes.map(choiceType => classifyTypenessOnPath(choiceType, depth + 1, aliasesOnPath));
			const isType = choices.includes('type');
			const isValue = choices.includes('value');
			return isType === isValue
				? 'unknown'
				: isType ? 'type' : 'value';
		}
		// Wie jede Funktion nach ihrem Rückgabetyp: ein Prädikat liefert einen Boolean und wird
		// klein geschrieben wie or und equal, auch wenn es in Typ-Position stehen kann.
		case 'function':
			return classifyTypenessOnPath(resolved.ReturnType, depth + 1, aliasesOnPath);
		// Ein Wert, der das Prädikat erfüllt, ist einer aus der Obermenge.
		case 'predicate':
			return classifyTypenessOnPath(resolved.UpperBound, depth + 1, aliasesOnPath);
		case 'parameterReference': {
			// Die Referenz steht für das Argument selbst (`(T: Type) => T`) oder für die Werte, die
			// es beschreibt (`(T: Type v: T) => v`). Bei einem Wert als Argument ist beides dasselbe
			// Singleton, bei einem Typ nicht - dann bleibt es offen.
			const declared = classifyTypenessOnPath(getParameterUpperBound(resolved), depth + 1, aliasesOnPath);
			return declared === 'value' ? 'value' : 'unknown';
		}
		// Dasselbe Argument, nur als Typ gelesen.
		case 'valueAsType':
			return resolved.Source.julType === 'parameterReference'
				? classifyTypenessOnPath(resolved.Source, depth + 1, aliasesOnPath)
				: 'unknown';
		case 'any':
		case 'invalid':
		case 'never':
		case 'not':
		case 'conditional':
		case 'mapElements':
		case 'concat':
		case 'withElementAt':
		case 'nestedReference':
		case 'parameters':
			return 'unknown';
		default: {
			const assertNever: never = resolved;
			throw new Error(`Unexpected julType: ${(assertNever as CompileTimeType).julType}`);
		}
	}
}

/**
 * Eindeutig nur, wenn alle Teile dasselbe sagen.
 */
function combineTypeness(rawParts: (Typeness | undefined)[]): Typeness | undefined {
	// Ein Alias, der schon auf dem Pfad liegt, trägt nichts bei (siehe classifyTypenessOnPath).
	const parts = rawParts.filter(isDefined);
	const first = parts[0];
	if (!first) {
		return rawParts.length ? undefined : 'unknown';
	}
	return parts.every(part => part === first)
		? first
		: 'unknown';
}

/**
 * Typen und höhere Typen beginnen groß, alles, was sicher kein Typ ist, klein.
 * Namen, die nicht mit einem Buchstaben beginnen, bleiben frei.
 */
function checkNamingCase(
	name: Name,
	type: CompileTimeType,
	errors: CompilerError[],
): void {
	const firstCharacter = name.name[0];
	if (!firstCharacter) {
		return;
	}
	const isUpperCase = /\p{Lu}/u.test(firstCharacter);
	const isLowerCase = /\p{Ll}/u.test(firstCharacter);
	if (!isUpperCase && !isLowerCase) {
		return;
	}
	const typeness = classifyTypeness(type);
	let message: string | undefined;
	if (typeness === 'type' && isLowerCase) {
		message = `'${name.name}' is a type and should start with an uppercase letter.`;
	}
	else if (typeness === 'value' && isUpperCase) {
		message = `'${name.name}' is not a type and should start with a lowercase letter.`;
	}
	if (message) {
		errors.push({
			code: ErrorCode.namingCase,
			message,
			startRowIndex: name.startRowIndex,
			startColumnIndex: name.startColumnIndex,
			endRowIndex: name.endRowIndex,
			endColumnIndex: name.endColumnIndex,
		});
	}
}

//#endregion Schreibweise

function checkNameDefinedInUpperScope(
	expression: TypedExpression,
	scopes: NonEmptyArray<SymbolTable>,
	errors: CompilerError[],
	name: string,
): void {
	const alreadyDefined = scopes.some((scope, index) =>
		// nur vorherige scopes prüfen
		index < scopes.length - 1
		&& scope[name] !== undefined);
	if (alreadyDefined) {
		errors.push({
			code: ErrorCode.alreadyDefinedInUpperScope,
			message: `'${name}' is already defined in upper scope`,
			startRowIndex: expression.startRowIndex,
			startColumnIndex: expression.startColumnIndex,
			endRowIndex: expression.endRowIndex,
			endColumnIndex: expression.endColumnIndex,
		});
	}
}

/**
 * typeGuard.inferredType muss gesetzt sein
 */
function checkTypeGuardIsType(
	checkResult: CheckResult,
	typeGuard: ParseValueExpression,
	errors: CompilerError[],
): void {
	const typeGuardType = resolvePlaceholders(getTypeInfo(checkResult, typeGuard)!.type);
	const typeGuardAssignability = isTypeAssignable(typeGuardType, builtinType);
	if (typeGuardAssignability.assignable === false) {
		errors.push({
			code: ErrorCode.typeGuardIsNotType,
			message: typeErrorToString(typeGuardAssignability.error),
			startRowIndex: typeGuard.startRowIndex,
			startColumnIndex: typeGuard.startColumnIndex,
			endRowIndex: typeGuard.endRowIndex,
			endColumnIndex: typeGuard.endColumnIndex,
		});
	}
}

/**
 * Hinweis, wenn der Emitter für das branching keinen billigen Test findet und bei _branch bleibt
 * (voller Typcheck zur Laufzeit, je Aufruf ein Funktionsobjekt je branch). Markiert wird das
 * Argument oder der Kopf des branches, an dem es scheitert.
 */
function checkBranchingFallback(
	checkResult: CheckResult,
	branching: ParseBranching,
	errors: CompilerError[],
): void {
	const result = getBranchDispatchOrFallback(checkResult, branching);
	if (!('reason' in result)
		|| result.reason === 'unknown') {
		return;
	}
	const prefix = 'Branching uses the full runtime type check';
	const reportAt = (position: Positioned, reason: string): void => {
		errors.push({
			code: ErrorCode.branchingFallback,
			message: `${prefix}: ${reason}.`,
			startRowIndex: position.startRowIndex,
			startColumnIndex: position.startColumnIndex,
			endRowIndex: position.endRowIndex,
			endColumnIndex: position.endColumnIndex,
		});
	};
	const argumentPosition: Positioned = branching.args ?? branching;
	switch (result.reason) {
		case 'arguments':
			reportAt(argumentPosition, 'a cheap test needs exactly one argument without spread');
			return;
		case 'argumentType':
			reportAt(argumentPosition, `the argument type ${result.whole ? 'is' : 'contains'} ${typeToString(result.uncheckable, 0, 1)}`);
			return;
		case 'branchHead':
			reportAt(getBranchHeadPosition(branching.branches[result.branchIndex]!), 'this branch is not a function with a single type as head');
			return;
		case 'branchTest': {
			const remaining = result.remaining.map(type => typeToString(type, 0, 1)).join(' ');
			reportAt(getBranchHeadPosition(branching.branches[result.branchIndex]!), `no cheap test separates ${typeToString(result.head, 0, 1)} from ${remaining}`);
			return;
		}
	}
}

/** Der Kopf eines Funktionsliterals, sonst der ganze branch. */
function getBranchHeadPosition(branch: ParseValueExpression): Positioned {
	return branch.type === 'functionLiteral'
		&& !branch.isRestOfBlock
		? branch.params
		: branch;
}

/**
 * Meldet, wenn der Ausdruck sicher keine Funktion ist. Genutzt für branches und für den
 * aufgerufenen Ausdruck eines functionCalls — beide unterscheiden sich nur in code und message.
 * Für any und unaufgelöste Referenzen ist das Ergebnis unbekannt, gemeldet wird also nur, wenn es
 * feststeht.
 * Liefert false, wenn gemeldet wurde. Der Aufrufer kann daran erkennen, dass die weitere
 * Auswertung als Funktion sinnlos ist.
 */
function checkIsFunction(
	checkResult: CheckResult,
	expression: TypedExpression,
	code: ErrorCode,
	message: string,
	errors: CompilerError[],
): boolean {
	const anyFunctionType = createCompileTimeFunctionType(builtinAny, builtinAny, 'unknown');
	const functionAssignability = isTypeAssignable(resolvePlaceholders(getTypeInfo(checkResult, expression)!.type), anyFunctionType);
	if (functionAssignability.assignable === false) {
		errors.push({
			code: code,
			message: `${message}\n${typeErrorToString(functionAssignability.error)}`,
			startRowIndex: expression.startRowIndex,
			startColumnIndex: expression.startColumnIndex,
			endRowIndex: expression.endRowIndex,
			endColumnIndex: expression.endColumnIndex,
		});
		return false;
	}
	return true;
}
