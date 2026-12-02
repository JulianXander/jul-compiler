import { CheckResult, getFileCheckResult, getSymbolTypeInfo, getTypeInfo } from './check-result.js';
import { expect } from 'chai';

import {
	builtinEmpty,
	createCompileTimeDictionaryLiteralType,
	toRequiredFields,
	createCompileTimeFunctionType,
	createCompileTimeListType,
	createCompileTimeTupleType,
	createParameterReference,
	forEachChild,
	ParseExpression,
	ParseFunctionCall,
	ParseFunctionLiteral,
	ParseSingleDefinition,
	PositionedExpression,
	Purity,
	TypePurity,
} from '../syntax-tree.js';
import { CompilerError, ErrorCode, errorInfos } from '../compiler-errors.js';
import { reportAtCaller } from '../test-util.js';
import { parseCode } from '../parser/parser.js';
import { coreLibPath, parseFile } from '../compiler/node-host.js';
import { checkTypes } from './checker.js';
import { bindReceiver, builtInSymbols, coreLibCheckResult, getCallPurity, getCallPurityInfo, getNativeFieldsType, inferBodyPurity } from './checker.js';
import { isFunctionType, resolvePlaceholders, typeToString } from './type-algebra.js';

const expectCheck = reportAtCaller((code: string, { result, errors, filePath }: {
	result?: ParseExpression[];
	errors?: CompilerError[];
	filePath?: string;
} = {}) => {
	const parserResult = parseCode(code, filePath ?? 'dummy.jul');
	// Sonst gilt ein Syntaxfehler als bestandener Checker Test, weil der Checker auf dem
	// unvollständigen Baum schlicht nichts zu melden hat. syntax.errors hält nur die Fehler des
	// Parsers. Seine Warnungen stehen nach dem Check auch in checked.errors und werden dort
	// mitgeprüft.
	expect(parserResult.syntax.errors.filter(error => errorInfos[error.code].severity === 'error')).to.deep.equal([]);
	checkTypes(parserResult, {});
	expect(parserResult.checked?.errors).to.deep.equal(errors ?? []);
	if (result) {
		expect(parserResult.checked?.expressions).to.deep.equal(result);
	}
});

/**
 * Wie expectCheck, prüft aber zusätzlich den Typ des letzten Ausdrucks als Text.
 */
const expectLastTypeString = reportAtCaller((code: string, typeString: string, errors: CompilerError[] = []) => {
	const parserResult = parseCode(code, 'dummy.jul');
	expect(parserResult.syntax.errors.filter(error => errorInfos[error.code].severity === 'error')).to.deep.equal([]);
	expectCheckedLastTypeString(parserResult, typeString, errors);
});

/**
 * Prüft den aufgelösten Rückgabetyp der ersten Definition, einer Funktion: Ihre Parameter stehen
 * dann für ihren deklarierten Typ, nicht für das Argument eines Aufrufs.
 */
const expectResolvedReturnType = reportAtCaller((code: string, typeString: string) => {
	const parserResult = parseCode(code, 'dummy.jul');
	checkTypes(parserResult, {});
	expect(parserResult.checked?.errors).to.deep.equal([]);
	const functionType = getTypeInfo(parserResult.checkResult!, parserResult.checked?.expressions?.[0])?.type;
	expect(functionType && isFunctionType(functionType), 'die erste Definition ist keine Funktion').to.equal(true);
	if (functionType && isFunctionType(functionType)) {
		expect(typeToString(resolvePlaceholders(functionType.ReturnType), 0, 1)).to.equal(typeString);
	}
});

/**
 * Prüft nur die Fehlercodes (ohne Meldung und Position), für Fälle, in denen die Meldung nichts
 * zur Aussage beiträgt.
 */
const expectErrorCodes = reportAtCaller((code: string, errorCodes: ErrorCode[], filePath: string = 'dummy.jul') => {
	const parserResult = parseCode(code, filePath);
	expect(parserResult.syntax.errors.filter(error => errorInfos[error.code].severity === 'error')).to.deep.equal([]);
	checkTypes(parserResult, {});
	expect(parserResult.checked?.errors.map(error => error.code)).to.deep.equal(errorCodes);
});

/**
 * Prüft die Art des ParamsType der ersten Definition. Mit branchIndex stattdessen der des
 * Branch-Arms in deren erstem Branching (die Definition ist dann eine Funktion).
 */
const expectParamsJulType = reportAtCaller((code: string, julType: string, branchIndex?: number) => {
	const parserResult = parseCode(code, 'dummy.jul');
	checkTypes(parserResult, {});
	expect(parserResult.checked?.errors).to.deep.equal([]);
	const definition = parserResult.checked?.expressions?.[0] as ParseSingleDefinition;
	let literal: ParseExpression | undefined = definition.value;
	if (branchIndex !== undefined) {
		const body = (literal as ParseFunctionLiteral).body;
		const branching = body[body.length - 1] as ParseExpression & { branches?: ParseExpression[]; };
		literal = branching.branches?.[branchIndex];
	}
	const functionType = getTypeInfo(parserResult.checkResult!, literal)?.type;
	expect(functionType && isFunctionType(functionType), 'kein Funktionstyp: ' + functionType?.julType).to.equal(true);
	if (functionType && isFunctionType(functionType)) {
		expect(functionType.ParamsType.julType).to.equal(julType);
	}
});

/**
 * Wie expectLastTypeString für unvollständigen Code: Der Parser hat seinen Fehler schon gemeldet
 * (er steht in errors), der Checker darf nichts hinzufügen.
 */
const expectLastTypeStringOfIncompleteCode = reportAtCaller((code: string, typeString: string, errors: CompilerError[]) => {
	const parserResult = parseCode(code, 'dummy.jul');
	expect(parserResult.syntax.errors.filter(error => errorInfos[error.code].severity === 'error')).to.not.deep.equal([]);
	expectCheckedLastTypeString(parserResult, typeString, errors);
});

function expectCheckedLastTypeString(parserResult: ReturnType<typeof parseCode>, typeString: string, errors: CompilerError[]): void {
	checkTypes(parserResult, {});
	expect(parserResult.checked?.errors).to.deep.equal(errors);
	const typeInfo = getTypeInfo(parserResult.checkResult!, parserResult.checked?.expressions?.at(-1));
	expect(typeInfo, 'der letzte Ausdruck hat keinen typeInfo').to.not.equal(undefined);
	expect(typeToString(typeInfo!.type, 0, 1)).to.equal(typeString);
}

/**
 * Code mit genau einem unbekannten Namen `undefinedName` in der ersten Zeile: gemeldet wird nur
 * JUL3201, und der letzte Ausdruck hat den angegebenen Typ.
 */
const expectTypeWithUndefinedName = reportAtCaller((code: string, typeString: string) => {
	const startColumnIndex = code.indexOf('undefinedName');
	expectLastTypeString(code, typeString, [
		{
			code: ErrorCode.notDefined,
			message: "'undefinedName' is not defined.",
			startRowIndex: 0,
			startColumnIndex,
			endRowIndex: 0,
			endColumnIndex: startColumnIndex + 'undefinedName'.length,
		},
	]);
});

describe('Checker', () => {
	it('text-interpolation-reference-error', () => {
		expectCheck('§§(a)§', {
			errors: [
				{
					"code": ErrorCode.notDefined,
					"endColumnIndex": 4,
					"endRowIndex": 0,
					"message": "'a' is not defined.",
					"startColumnIndex": 3,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('used-before-defined-error', () => {
		expectCheck(`a
a = 5`, {
			errors: [
				{
					"code": ErrorCode.usedBeforeDefined,
					"endColumnIndex": 1,
					"endRowIndex": 0,
					"message": "'a' is used before it is defined.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Position zeigt über findInnermostErrorPosition auf das falsche Element (4),
	// nicht mehr auf die ganze Definition.
	it('list-type-error', () => {
		expectCheck('a: List(Text) = [4]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 18,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nCan not assign 4 to Text.",
					"startColumnIndex": 17,
					"startRowIndex": 0,
				},
			],
		});
	});
	//#region Params-Typ
	// Ein Typ als Params-Typ ist zulässig, die Funktion bleibt aufrufbar.
	it('type-function', () => {
		expectCheck(`t = Any => []
t(1)`);
	});
	// Der Params-Typ wird gegen die Argumentkollektion geprüft, und die ist List,
	// Dictionary oder Empty. Integer kann das nie sein, die Funktion ist also nicht
	// aufrufbar — unabhängig davon, ob sie je in einem branching auftaucht.
	it('params-type-must-be-collection', () => {
		expectCheck('f = Integer => 0', {
			errors: [
				{
					"code": ErrorCode.paramsTypeIsNotCollection,
					"endColumnIndex": 11,
					"endRowIndex": 0,
					"message": "Expected the params type to describe an argument collection. Did you mean [Integer]?",
					"startColumnIndex": 4,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gegenprobe: gewickelt ist derselbe Typ aufrufbar.
	it('params-type-collection-is-callable', () => {
		expectCheck(`f = [Integer] => 0
f(1)`);
	});
	// Dieselbe Regel am branch: ein Kopf, der keine Argumentkollektion sein kann, ist
	// eine nicht aufrufbare Funktion — gemeldet an der Funktion, nicht am branching.
	it('branch-head-must-be-collection', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		Integer => 0
	1`, {
			errors: [
				{
					"code": ErrorCode.paramsTypeIsNotCollection,
					"endColumnIndex": 9,
					"endRowIndex": 2,
					"message": "Expected the params type to describe an argument collection. Did you mean [Integer]?",
					"startColumnIndex": 2,
					"startRowIndex": 2,
				},
			],
		});
	});
	// Empty ist die Kollektion eines Aufrufs ohne Argumente und damit gültig.
	it('params-type-empty-is-collection', () => {
		expectCheck(`f = Empty => 0
f()`);
	});
	// Never ist unbewohnt, es gibt also keinen Wert, der keine Kollektion sein könnte.
	// Schreibbar ist Never nicht, es entsteht nur aus Typarithmetik — ein Fehler hier
	// träfe niemanden, der etwas Falsches geschrieben hat.
	it('params-type-never-is-not-reported', () => {
		expectCheck('f = And(Integer Text) => 0');
	});
	// Unwissen ist keine Ablehnung: ein nicht auflösbarer Params-Typ darf nicht gemeldet
	// werden, sonst wird aus "nicht entscheidbar" ein "passt nicht".
	it('params-type-unknown-is-not-reported', () => {
		expectCheck(`T = Any
f = T => 0`);
	});
	//#endregion Params-Typ
	//#region branching: Bindung
	// ? ist ein Präfix-Operator mit runder Argumentliste: ein Kopf prüft ausnahmslos gegen
	// die Argumentkollektion, und der gebranchte Wert ist deren Element 0.
	// Ein branch ist eine Funktion — ein anderer Wert kann nicht matchen.
	it('branch-non-function-error', () => {
		expectCheck('_ = ?([])\n\t4', {
			errors: [
				{
					"code": ErrorCode.branchIsNotFunction,
					"endColumnIndex": 2,
					"endRowIndex": 1,
					"message": "Expected branch to be a function.\nCan not assign 4 to Any :> Any.",
					"startColumnIndex": 1,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Kein Auto-Spread mehr: ein geschriebenes Argument bleibt ein Argument, auch wenn
	// es eine Collection ist. Der 1. Parameter bekommt die ganze Liste.
	it('branch-binds-whole-collection', () => {
		expectCheck(`h = (x: List(Integer)) => x
f = (someVar: List(Integer)) =>
	result = ?(someVar)
		(a: List(Integer)) => h(a)
		() => []
	result`);
	});
	// Gegenstück: gespreadet wird nur mit geschriebenem ..., dann beschreiben die
	// Parameter die Elemente.
	it('branch-spread-binds-elements', () => {
		expectCheck(`g = (x: Integer) => x
f = (pair: [Integer Integer]) =>
	result = ?(...pair)
		(a: Integer b: Integer) => g(a)
		() => 0
	result`);
	});
	// Ein leerer Wert ist kein leeres Argument: ?(value) schreibt ein Argument, die
	// Kollektion ist also [()] und der passende Kopf [Empty], nicht Empty.
	it('branch-empty-value-is-one-argument', () => {
		expectCheck(`f = (value: Or([] Integer)) =>
	?(value)
		[Empty] => 0
	1`);
	});
	// Umgekehrt: ohne geschriebenes Argument ist die Kollektion selbst Empty.
	it('branch-empty-collection-matches-empty-head', () => {
		expectCheck(`_ = ?()
	Empty => 0
	() => 1`);
	});
	//#endregion branching: Bindung
	//#region branching: Verengung
	// Die Verengung schneidet (sie ersetzt nicht) und wirkt auf den gebundenen Wert.
	// Der catchAll () => ... bindet nichts und matcht jeden Wert, sagt über den Wert
	// also nichts aus. countdown behält daher Integer und ist weiter an einen
	// Integer-Parameter zuweisbar. Vgl. jul-examples/fibonacci/fibonacci.jul.
	it('branch-narrowing-catch-all', () => {
		expectCheck(`g = (x: Integer) => x
f = (countdown: Integer) =>
	?(countdown)
		[0] => 0
	g(countdown)`);
	});
	// Die Parameterliste beschreibt die Argumentkollektion, der 1. Parameter bekommt
	// also das 1. Argument. Verengt wird auf dessen Typ, nicht auf die Liste als Ganzes.
	it('branch-narrowing-named-param', () => {
		expectCheck(`g = (x: Integer) => x
f = (countdown: Integer) =>
	?(countdown)
		[0] => 0
		(y: Integer) => g(countdown)`);
	});
	// Ohne Einzelparameter bekommt der rest die ganze Kollektion, also [countdown].
	// Verengt wird daher auf den Elementtyp der rest-Liste, hier Integer.
	it('branch-narrowing-rest-param', () => {
		expectCheck(`g = (x: Integer) => x
f = (countdown: Integer) =>
	?(countdown)
		[0] => 0
		(...rest: List(Integer)) => g(countdown)`);
	});
	// Ein Parameter ohne TypeGuard hat den Typ Any, das darf nicht verbreitern.
	it('branch-narrowing-untyped-param', () => {
		expectCheck(`g = (x: Integer) => x
f = (countdown: Integer) =>
	result = ?(countdown)
		[0] => 0
		(y) => g(countdown)
	result`);
	});
	// Any matcht auch die Kollektion und bleibt daher ungewickelt. Verbreitern darf
	// es nicht, der Schnitt behält Integer.
	it('branch-narrowing-any-branch', () => {
		expectCheck(`g = (x: Integer) => x
f = (countdown: Integer) =>
	?(countdown)
		[0] => 0
	g(countdown)`);
	});
	// Ein Typ-Kopf bindet nichts und prüft die Kollektion. Verengt wird auf sein
	// Element 0: someVar wird hier zu Integer.
	it('branch-narrowing-type-param', () => {
		expectCheck(`g = (x: Integer) => x
f = (someVar: Any) =>
	?(someVar)
		[Integer] => g(someVar)
	0`);
	});
	// Distributivgesetz: And(Or(Text Integer) Text) => Or(Text Never) => Text
	it('branch-narrowing-union', () => {
		expectCheck(`t = (x: Text) => x
f = (someVar: Or(Text Integer)) =>
	?(someVar)
		(y: Text) => t(someVar)
	§§`);
	});
	// Gegenprobe: die Verengung muss auch wirklich greifen. Im Text-Branch ist someVar
	// auf Text verengt und damit nicht mehr an einen Integer-Parameter zuweisbar.
	it('branch-narrowing-applies', () => {
		expectCheck(`g = (x: Integer) => x
f = (someVar: Or(Text Integer)) =>
	?(someVar)
		(y: Text) => g(someVar)
	0`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 24,
					"endRowIndex": 3,
					"message": "Argument type mismatch.\nInvalid value for parameter 'x'\n  Can not assign Text to Integer.",
					"startColumnIndex": 17,
					"startRowIndex": 3,
				},
			],
		});
	});
	// _branch probiert die branches der Reihe nach. Wer den Empty-branch passiert hat,
	// kann kein Empty mehr sein — die Verengung muss die Typen der vorherigen branches
	// also abziehen.
	it('branch-narrowing-excludes-previous-branches', () => {
		expectCheck(`g = (x: Integer) => x
f = (value: Or([] Integer)) =>
	?(value)
		[Empty] => 0
	g(value)`);
	});
	// Gegenprobe: ohne vorherigen branch bleibt Empty möglich und muss gemeldet werden.
	// Die Verengung darf also nicht pauschal Empty abziehen.
	it('branch-narrowing-keeps-unhandled-types', () => {
		expectCheck(`g = (x: Integer) => x
f = (value: Or([] Integer)) =>
	result = ?(value)
		Any => g(value)
	result`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 16,
					"endRowIndex": 3,
					"message": "Argument type mismatch.\nInvalid value for parameter 'x'\n  Can not assign Empty to Integer.",
					"startColumnIndex": 11,
					"startRowIndex": 3,
				},
			],
		});
	});
	// Branching über mehrere Werte: Element i des Kopfes verengt das i-te Argument.
	it('branch-narrowing-multiple-values', () => {
		expectCheck(`g = (x: Integer y: Integer) => x
f = (a: Or(Text Integer) b: Or(Text Integer)) =>
	?(a b)
		[Integer Integer] => g(a b)
	0`);
	});
	// b ist immer Integer: Der Kopf schränkt in Wahrheit nur a ein, und der zweite branch
	// sieht a ohne Integer.
	it('branch-narrowing-multi-value-head-with-covered-other-position', () => {
		expectCheck(`g = (x: Text) => x
f = (a: Or(Text Integer) b: Integer) =>
	?(a b)
		[Integer Integer] => 0
		[Any Any] => g(a)`);
	});
	// Ein mehrstelliger Kopf fängt nur das Paar ab, nicht jede Position einzeln: Nach
	// (x: Integer y: Integer) ist a kein Integer nur, wenn auch b keins ist. Mit a = 1 und
	// b = §b§ landet der zweite branch hier mit einem Integer in a.
	it('branch-narrowing-previous-multi-value-branch-does-not-exclude-per-position', () => {
		expectCheck(`g = (x: Text) => x
f = (a: Or(Text Integer) b: Or(Text Integer)) =>
	result = ?(a b)
		(x: Integer y: Integer) => 0
		(x: Any y: Any) => g(a)
	result`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'x\'\n  Can not assign Integer to Text.',
					startRowIndex: 4,
					startColumnIndex: 23,
					endRowIndex: 4,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Ohne Parameternamen ist bei mehreren Argumenten nicht erkennbar, welches falsch ist -
	// Fund an einem echten Aufruf mit mehreren Kandidaten-Fehlern ohne Zuordnung
	// (game-logic.jul: 3 "Can not assign"-Zeilen, keine sagt welches Argument gemeint ist).
	it('argument-type-mismatch-names-the-parameter', () => {
		expectCheck(`f = (a: Integer b: GreaterInteger(0)) => a
f(1 0)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 5,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'b'\n  Can not assign 0 to GreaterInteger(0).",
					"startColumnIndex": 4,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Ein Parametertyp, der auf einen früheren Parameter verweist (value: TypeOf(stream$)/ValueType),
	// wird mit dem Argument für diesen Parameter aufgelöst und dann geprüft wie ein fester Typ.
	it('argument-type-mismatch-parameter-type-from-previous-parameter', () => {
		expectCheck(`i$ = create$(Integer 1)
push(i$ §text§)
complete(i$)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 14,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'value'\n  Can not assign §text§ to Integer.",
					"startColumnIndex": 8,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Eine Eigenschaft einer offenen Rechnung bleibt im Rumpf offen und wird erst am Aufruf mit dem
	// Argument ausgerechnet: für [1 2] genau die Elemente des Ergebnisses, nicht die Schranke Integer.
	it('type-property-of-open-operation-is-computed-at-call', () => {
		expectLastTypeString(`F = (xs: List(Integer)) => TypeOf(setElement(xs 1 §a§))/ElementType
F([1 2])`, 'TypeOf(Or(§a§ 2))');
	});
	// Eine übergebene Funktion wird gegen ihren deklarierten Typ aufgerufen, wie eine definierte.
	it('argument-type-mismatch-calling-function-parameter', () => {
		expectCheck(`f = (g: (x: Integer) :> Integer) => g(§a§)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 41,
					"endRowIndex": 0,
					"message": "Argument type mismatch.\nInvalid value for parameter 'x'\n  Can not assign §a§ to Integer.",
					"startColumnIndex": 38,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('calling-function-parameter-with-matching-argument', () => {
		expectCheck(`f = (g: (x: Integer) :> Integer) => g(1)`);
	});
	// Im Rumpf steht TypeOf(x) für den Typ des Arguments, das ein beliebiger Aufrufer übergibt, nicht
	// für die Schranke Integer: f(3 (y: 3) => y) bekäme sonst 5.
	it('argument-type-mismatch-parameter-type-is-rigid-in-body', () => {
		expectCheck(`f = (x: Integer g: (y: TypeOf(x)) :> Integer) => g(5)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 52,
					"endRowIndex": 0,
					"message": "Argument type mismatch.\nInvalid value for parameter 'y'\n  Can not assign 5 to TypeOf(x).",
					"startColumnIndex": 51,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('parameter-type-accepts-same-parameter-in-body', () => {
		expectCheck(`f = (x: Integer g: (y: TypeOf(x)) :> Integer) => g(x)`);
	});
	// Wie beim Parameter selbst: Der Elementtyp hängt am Argument, xs = [1 2] erlaubt nur 1 und 2.
	it('argument-type-mismatch-element-type-of-parameter-is-rigid-in-body', () => {
		expectCheck(`f = (xs: List(Integer) g: (y: TypeOf(xs)/ElementType) :> Integer) => g(5)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 72,
					"endRowIndex": 0,
					"message": "Argument type mismatch.\nInvalid value for parameter 'y'\n  Can not assign 5 to TypeOf(xs)/ElementType.",
					"startColumnIndex": 71,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('element-type-of-parameter-accepts-element-in-body', () => {
		expectCheck(`f = (xs: List(Integer) g: (y: TypeOf(xs)/ElementType) :> Integer) => g(xs/1)`);
	});
	// Ein Feldpfad als Branch-Argument verengt die Quelle: im Integer-Zweig ist d/a auf
	// Integer verengt, also auch beim erneuten Lesen.
	it('branch-narrowing-through-field-path', () => {
		expectCheck(`f = (d: [a: Or(Text Integer)]) =>
	?(d/a)
		(y: Integer) =>
			narrowed: Integer = d/a
			narrowed
	0`);
	});
	// Die Verengung wirkt auch rückwärts auf die Quelle: dass stepType ein Text ist,
	// beweist, dass step nicht empty ist — Empty hat kein Feld type. Auch über die
	// Zwischenvariable hinweg, denn ein Name bezeichnet in JUL genau einen Wert.
	it('branch-narrowing-reaches-source-of-field', () => {
		expectCheck(`g = (q: Text) => q
Step = [
	type: Text
	query: Text
]
getStep = (flag: Boolean) :> Or([] Step) =>
	?(flag)
		[true] => [
			type = §a§
			query = §b§
		]
	[]
f = (flag: Boolean) =>
	step = getStep(flag)
	stepType = step/type
	?(stepType)
		[Text] => g(step/query)
	§§`);
	});
	// Das Feld der Quelle wählt die Choice aus: im Zweig §a§ bleibt von step nur die
	// Choice mit type §a§ übrig, die andere fällt weg. Die Zuweisung an Empty macht den
	// verengten Typ sichtbar.
	it('branch-narrowing-field-selects-choice-of-source', () => {
		expectCheck(`f = (step: Or([type: §a§ amount: Integer] [type: §b§])) =>
	t = step/type
	?(t)
		[§a§] =>
			narrowed: Empty = step
			narrowed
		[§b§] => []`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 25,
					"endRowIndex": 4,
					"message": "Definition type mismatch.\nCan not assign [\n  type: §a§\n  amount: Integer\n] to Empty.",
					"startColumnIndex": 3,
					"startRowIndex": 4,
				},
			],
		});
	});
	// Dasselbe als Argument: mit Any statt Integer wählte der bedingte Rückgabetyp von add
	// den Rational-Zweig.
	it('branch-narrowing-field-selects-choice-of-source-as-argument', () => {
		expectCheck(`f = (step: Or([type: §a§ amount: Integer] [type: §b§])) =>
	t = step/type
	?(t)
		[§a§] =>
			sum: Integer = assume(3 Integer).add(step/amount)
			sum
		[§b§] => 0`);
	});
	// Ein Name und seine Herkunft bezeichnen denselben Wert, die Verengung gilt in beide Richtungen.
	it('branch-narrowing-over-origin-narrows-field-of-alias', () => {
		expectCheck(`Flagged = [level: Or([] Integer) flag: Boolean]
Holder = [state: Flagged]
f = (holder: Holder) :> Integer =>
	record = holder/state
	?(holder/state/level)
		[Empty] => 0
	record/level`);
	});
	// Ein Feld, das Empty ist, beweist nicht, dass die Quelle da ist: Ein Zugriff auf eine leere
	// Quelle liefert ebenfalls Empty.
	it('branch-narrowing-empty-field-keeps-empty-source', () => {
		expectCheck(`Pair = [inner: Or([] Integer)]
f = (pair: Or([] Pair)) :> Text =>
	?(pair/inner)
		[Empty] =>
			?(pair)
				[Empty] => §pair leer§
				Any => §inner leer§
		Any => §inner da§`, {
			errors: [],
		});
	});
	// Ein Feld, das Empty ist, schließt auch keine Variante ohne dieses Feld aus: Der Zugriff liefert
	// dort ebenfalls Empty.
	it('branch-narrowing-empty-field-keeps-choice-without-field', () => {
		expectCheck(`Pair = [inner: Or([] Integer)]
Other = [other: Integer]
f = (value: Or(Pair Other)) :> Text =>
	?(value/inner)
		[Empty] =>
			?(value)
				[Other] => §other§
				Any => §pair§
		Any => §inner da§`, {
			errors: [],
		});
	});
	// Nach einem Early Exit über and(…) ist nur bekannt, dass nicht alle Operanden true sind. Über
	// den einzelnen Operanden und die Quelle seines Feldes ist nichts bekannt.
	it('early-exit-over-and-of-field-equal-keeps-empty-source', () => {
		expectCheck(`Pair = [inner: Or([] Integer)]
f = (links: Or([] Integer) pair: Or([] Pair)) :> Text =>
	?(and(links.equal() pair/inner.equal()))
		[true] => §beide leer§
	?(pair)
		[Empty] => §pair leer§
		Any => §pair da§`, {
			errors: [],
		});
	});
	// Die Herkunft eines Namens kann auf ihn selbst zurückführen. Die Suche nach dem Zugriffspfad
	// darf dabei nicht endlos laufen.
	it('branch-narrowing-over-self-referencing-origin-terminates', () => {
		const parserResult = parseCode(`f = (x: [b: Boolean]) =>
	a = c/b
	c = a/b
	?(a/b)
		[true] => 1
	a/b`, 'dummy.jul');
		expect(() => checkTypes(parserResult, {})).not.to.throw();
	});
	// Bug: Destructuring eines im Zweig verengten Parameters. Die Verengung ist ein Schnitt über dem
	// noch offenen Parameter, das Destructuring schlägt Name bzw. Position aber ohne getLookupType
	// nach und meldet "Failed to dereference", obwohl ein nicht verengtes Argument funktioniert.
	it('branch-narrowing-destructures-by-name-in-remaining-branch', () => {
		expectCheck(`H = [x: Integer y: Text]
f = (v: Or(H Error)) :> [Integer Text] =>
	?(v)
		[Error] => [0 §§]
	(x y) = v
	[x y]`);
	});
	// Bug: Nach dem Zweig [0] ist zahl And(Integer Not(0)). Das passt zu NonZeroRational =
	// Or(And(Integer Not(0)) Fraction), der Checker meldet trotzdem einen Typfehler. Gegen einen
	// Parameter NonZeroInteger ohne Or passt es.
	it('branch-narrowing-excluded-literal-passes-to-or-parameter', () => {
		expectCheck(`f = (zahl: Integer) =>
	?(zahl)
		[0] => 0
	divide(1 zahl)`);
	});
	// Ein fehlendes Feld bleibt ein Fehler, auch wenn der verengte Typ noch auf den Parameter wartet.
	it('branch-narrowing-destructuring-reports-missing-field', () => {
		expectErrorCodes(`H = [x: Integer y: Text]
f = (v: Or(H Error)) =>
	?(v)
		[Error] => []
	(x z) = v
	[x z]`, [ErrorCode.dereferenceFailed]);
	});
	it('branch-narrowing-destructures-by-index-in-remaining-branch', () => {
		expectCheck(`f = (v: Or([Integer Text] Error)) :> [Integer Text] =>
	?(v)
		[Error] => [0 §§]
	(a b) = v
	[a b]`);
	});
	// Gegenprobe: die Verengung darf nur an einem Namen hängen. Zwei Aufrufe sind zwei
	// Werte — vom Typ des einen folgt nichts über den anderen.
	it('branch-narrowing-needs-a-name-as-source', () => {
		expectCheck(`g = (q: Text) => q
Step = [
	type: Text
	query: Text
]
getStep = (flag: Boolean) :> Or([] Step) =>
	?(flag)
		[true] => [
			type = §a§
			query = §b§
		]
	[]
f = (flag: Boolean) =>
	?(getStep(flag)/type)
		[Text] => g(getStep(flag)/query)
	§§`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 33,
					"endRowIndex": 14,
					"message": "Argument type mismatch.\nInvalid value for parameter 'q'\n  Can not assign Empty to Text.",
					"startColumnIndex": 14,
					"startRowIndex": 14,
				},
			],
		});
	});
	// Gegenprobe: jeder branch verengt für sich. Im Text-Zweig ist d/a Text und damit
	// nicht an Integer zuweisbar, obwohl ein vorheriger Zweig auf Integer verengt hat.
	it('branch-narrowing-field-path-is-per-branch', () => {
		expectCheck(`f = (d: [a: Or(Text Integer)]) =>
	?(d/a)
		(y: Integer) => 0
		(y: Text) =>
			narrowed: Integer = d/a
			narrowed
		() => 0`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 26,
					"endRowIndex": 4,
					"message": "Definition type mismatch.\nCan not assign Text to Integer.",
					"startColumnIndex": 3,
					"startRowIndex": 4,
				},
			],
		});
	});
	// Gegenprobe: Any sagt über den Wert nichts aus, der Schnitt darf also nicht
	// verbreitern — d/a bleibt Or(Text Integer).
	it('branch-narrowing-field-path-any-does-not-widen', () => {
		expectCheck(`f = (d: [a: Or(Text Integer)]) =>
	result = ?(d/a)
		(y: Any) =>
			narrowed: Integer = d/a
			narrowed
		() => 0
	result`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 26,
					"endRowIndex": 3,
					"message": "Definition type mismatch.\nCan not assign Text to Integer.",
					"startColumnIndex": 3,
					"startRowIndex": 3,
				},
			],
		});
	});
	// Gegenprobe: die Verengung gilt nur im Rumpf des branches. Danach ist d/a wieder
	// Or(Text Integer) — das verengte Symbol liegt im Scope des branches, nicht außen.
	it('branch-narrowing-field-path-ends-with-the-branch', () => {
		expectCheck(`f = (d: [a: Or(Text Integer)]) =>
	_ = ?(d/a)
		(y: Integer) => 0
		() => 0
	narrowed: Integer = d/a
	narrowed`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 24,
					"endRowIndex": 4,
					"message": "Definition type mismatch.\nCan not assign Text to Integer.",
					"startColumnIndex": 1,
					"startRowIndex": 4,
				},
			],
		});
	});
	// Ein innerer branch sieht die Verengung des äußeren.
	it('branch-narrowing-field-path-in-nested-branching', () => {
		expectCheck(`g = (n: Integer) => n
getD = (flag: Boolean) =>
	?(flag)
		[true] => [a = 1]
	[a = §x§]
f = (flag: Boolean) =>
	d = getD(flag)
	?(d/a)
		(y: Integer) =>
			?(flag)
				[true] => g(d/a)
			0
	0`);
	});
	// Auch ein mehrstufiger Pfad verengt: der Fakt liegt auf d/a/b, gelesen wird
	// derselbe Pfad.
	it('branch-narrowing-deep-field-path', () => {
		expectCheck(`g = (n: Integer) => n
getD = (flag: Boolean) =>
	?(flag)
		[true] => [a = [b = 1]]
	[a = [b = §x§]]
f = (flag: Boolean) =>
	d = getD(flag)
	?(d/a/b)
		(y: Integer) => g(d/a/b)
	0`);
	});
	// Ist die Quelle vom Typ Any, weiß der Checker über ihre Felder nichts. Der
	// Schnitt aus Any und dem Fakt [index: ...] darf daher nicht heißen, dass s nur
	// noch dieses eine Feld hat - sonst gilt jedes andere Feld (hier boards) als Empty.
	it('branch-narrowing-through-any-source-keeps-other-fields', () => {
		expectCheck(`start: [boards: Integer index: Or([] Integer)] = [boards = 1 index = 1]
s = assume(start Any)
_ = ?(s/index)
	[Integer] => 0
	() =>
		boardsValue: Integer = s/boards`, {
			errors: [],
		});
	});
	// Der Schnitt aus einem vollständig bekannten Typ und einem unvollständigen Fakt
	// (aus der Verengung über einen Feldpfad) darf den vollständigen Typ nicht ersetzen.
	// card/face wird auf §up§ verengt, das erzeugt für card den Fakt [face: §up§] mit
	// complete: false. Der ist "zuweisbar an" Card (fehlende Felder gelten als unbekannt),
	// der Teilmengen-Shortcut in createNormalizedIntersectionType gibt ihn deshalb
	// wholesale zurück statt die Felder zu vereinigen - dataId geht beim Spread verloren.
	it('branch-narrowing-field-fact-does-not-replace-known-type', () => {
		expectCheck(`Card = [
	dataId: Text
	face: Or([] Text)
]
getCard = () :> Card =>
	assume([dataId = §a§ face = []] Card)
card = getCard()
_ = ?(card/face)
	[§up§] =>
		newCard: Card = [
			...card
			face = §up§
		]
	() => card`, {
			errors: [],
		});
	});
	// Branch-Narrowing auf einem Any-Ursprung ergibt And(Any Not(Integer)): ein unbekannter Wert,
	// der nur kein Integer ist. Er bleibt so unwissend wie das Any davor. Not(Integer) allein hieße
	// "alles außer Integer" und wäre keinem engeren Typ zuweisbar.
	it('narrowed-not-type-from-any-source-is-not-checked', () => {
		expectCheck(`combined = assume([] Any)
_ = ?(combined/index)
	[Integer] => 0
	() =>
		result: Or([] Integer) = combined/index
		result`, {
			errors: [],
		});
	});
	// Gegenprobe zu narrowed-not-type-from-any-source-is-not-checked: Liegt das Ziel ganz im
	// Ausgeschlossenen, passt kein Wert hinein, auch wenn der Rest unbekannt ist.
	it('narrowed-not-type-still-errors-when-target-is-subset-of-excluded', () => {
		expectCheck(`combined = assume([] Any)
_ = ?(combined/index)
	[Integer] => 0
	() =>
		result: Integer = combined/index
		result`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign And(Any Not(Integer)) to Integer.',
					startRowIndex: 4,
					startColumnIndex: 2,
					endRowIndex: 4,
					endColumnIndex: 34,
				},
			],
		});
	});
	// Ein Prädikat als Typ-Kopf: _branch ruft es über getTypeError auf (runtime.ts, case
	// 'function'). Im branch selbst wird mit dem geschnitten, was das Prädikat höchstens
	// durchlässt: aus isInteger(x) == true folgt x ist Integer.
	it('branch-narrowing-predicate-head', () => {
		expectCheck(`isInteger = (x: Any) :> Boolean =>
	?(x)
		[Integer] => true
	false
g = (n: Integer) => n
f = (someVar: Or(Integer Text)) =>
	?(someVar)
		[isInteger] => g(someVar)
	0`, {
			errors: [],
		});
	});
	// Gegenrichtung: was ein späterer branch NICHT mehr sein kann. Dafür reicht
	// narrowsTo nicht - das sagt nur "höchstens diese Werte liefern true". Abziehen
	// darf man nur, was nachweislich true liefert: branches mit Rückgabetyp literal
	// true, abzüglich dessen, was frühere branches des Prädikats abfangen. Hier deckt
	// [Integer] => true ganz Integer ab, im catchAll bleibt also Text.
	it('branch-narrowing-predicate-head-false-branch', () => {
		expectCheck(`isInteger = (x: Any) :> Boolean =>
	?(x)
		[Integer] => true
	false
g = (t: Text) => t
f = (someVar: Or(Integer Text)) =>
	?(someVar)
		[isInteger] => 0
	g(someVar)`, {
			errors: [],
		});
	});
	// Ein Prädikat ist ein Type-Wert und geht deshalb als Argument für einen Type-Parameter durch.
	it('predicate-assignable-to-type-1a', () => {
		expectCheck(`isInteger = (x: Any) :> Boolean =>
	?(x)
		[Integer] => true
	false
useType = (T: Type) => T
useType(isInteger)`, {
			errors: [],
		});
	});
	// Auch ein Boolean-Callback ohne erkannte Branching-Form ist ein Typ: Die Laufzeit ruft es in
	// Typ-Position auf. Der Checker weiß darüber nur nichts.
	it('arbitrary-boolean-function-assignable-to-type', () => {
		expectCheck(`isLegal = (x: Any) :> Boolean => true
useType = (T: Type) => T
useType(isLegal)`);
	});
	//#endregion branching: Verengung

	//#region branching: Erreichbarkeit
	it('unreachable-branch-is-detected', () => {
		expectCheck(`f = (value: Integer) =>
	?(value)
		[Integer] => 1
		[Integer] => 2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 16,
				},
			],
		});
	});
	it('orthogonal-branches-are-not-unreachable', () => {
		expectCheck(`f = (value: Or(Integer Empty)) =>
	?(value)
		[Integer] => 1
	2`, {
			errors: [],
		});
	});
	it('subset-branch-is-unreachable', () => {
		expectCheck(`f = (value: Integer) =>
	?(value)
		[Integer] => 1
		[0] => 2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 10,
				},
			],
		});
	});
	// Auch ohne vorherigen Branch ist ein Kopf unerreichbar, wenn der gebranchte Wert ihn nie
	// treffen kann.
	it('branch-disjoint-to-value-is-unreachable', () => {
		expectCheck(`f = (value: Integer) =>
	?(value)
		[Text] => 1
	2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 2,
					startColumnIndex: 2,
					endRowIndex: 2,
					endColumnIndex: 13,
				},
			],
		});
	});
	// ?([a b]) übergibt ein einziges Argument, ein Tupel. Ein zweistelliger Kopf trifft das nie.
	it('branch-with-more-params-than-args-is-unreachable', () => {
		expectCheck(`f = (value: Integer) =>
	?([value value])
		(a: Integer b: Integer) => 1
	2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 2,
					startColumnIndex: 2,
					endRowIndex: 2,
					endColumnIndex: 30,
				},
			],
		});
	});
	// Der erste Kopf fängt nur [Integer Integer] ab. Der zweite trifft mit a = 1, b = §b§ noch,
	// obwohl sein erstes Element dasselbe ist.
	it('branch-differing-in-second-position-is-reachable', () => {
		expectCheck(`f = (a: Integer b: Or(Integer Text)) =>
	?(a b)
		(x: Integer y: Integer) => 1
		(x: Integer y: Text) => 2
		() => 3`, {
			errors: [],
		});
	});
	it('branch-with-matching-param-count-is-reachable', () => {
		expectCheck(`f = (value: Integer) =>
	result = ?(value value)
		(a: Integer b: Integer) => 1
		() => 2
	result`, {
			errors: [],
		});
	});
	// Zwei Köpfe über zwei Stellen: Was der erste abfängt, trifft der zweite nie.
	it('branch-repeating-a-multi-value-head-is-unreachable', () => {
		expectCheck(`f = (a: Integer b: Integer) =>
	?(a b)
		[Integer Integer] => 1
		[Integer Integer] => 2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Die Argumente sind beide Integer, der erste Kopf fängt also jedes Paar.
	it('branch-after-head-covering-all-argument-combinations-is-unreachable', () => {
		expectCheck(`f = (a: Integer b: Integer) =>
	?(a b)
		[Integer Integer] => 1
		[Any Any] => 2`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable branch detected.',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 16,
				},
			],
		});
	});
	//#endregion branching: Erreichbarkeit

	//#region Prädikate als Typ
	// Ein Funktionswert in Typ-Position ist ein Prädikat: Er beschreibt die Werte, für die er
	// true liefert, nicht die Funktionen mit seiner Signatur. isEven wird vom Checker nicht als
	// Prädikat erkannt, bekannt ist nur sein Parametertyp Integer.
	it('predicate-as-parameter-type', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
g = (n: Integer) => n
f = (a: isEven) => g(a)
f(2)`);
	});
	it('predicate-as-return-type', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (a: Integer) :> isEven => 2`);
	});
	it('predicate-as-definition-type', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
x: isEven = 2`);
	});
	it('predicate-in-type-functions', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (a: List(isEven)) => a
g = (a: Or(isEven Text)) => a
h = (a: And(Integer isEven)) => a
f([2 4])
g(§x§)
g(2)
h(2)`);
	});
	// Ein Wert außerhalb des Parametertyps kann das Prädikat nie erfüllen.
	it('predicate-rejects-value-outside-parameter-type', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (a: isEven) => a
f(§x§)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'a\'\n  Can not assign §x§ to isEven.',
					startRowIndex: 2,
					startColumnIndex: 2,
					endRowIndex: 2,
					endColumnIndex: 5,
				},
			],
		});
	});
	// Ob ein beliebiger Integer gerade ist, weiß der Checker nicht. Das prüft die Laufzeit.
	it('predicate-accepts-unknown-value-inside-parameter-type', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (a: isEven) => a
g = (n: Integer) => f(n)`);
	});
	// Ein Literal rechnet der Checker aus, wenn das Prädikat faltbar ist.
	it('predicate-rejects-folded-constant', () => {
		expectCheck(`isFive = (dividend: Integer) => dividend.modulo(5).equal(0)
x: isFive = 45
y: isFive = 44`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 44 to isFive.',
					startRowIndex: 2,
					startColumnIndex: 0,
					endRowIndex: 2,
					endColumnIndex: 14,
				},
			],
		});
	});
	// Ein Prädikat, das ein Aufruf liefert, ist nur faltbar, wenn sein Funktionstyp das
	// gebundene Argument kennt.
	it('predicate-with-bound-argument-rejects-folded-constant', () => {
		expectCheck(`divisibleBy = (divisor: NonZeroInteger) =>
	(dividend: Integer) =>
		dividend.modulo(divisor).equal(0)
x: divisibleBy(5) = 45
y: divisibleBy(5) = 44`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 44 to divisibleBy(5).',
					startRowIndex: 4,
					startColumnIndex: 0,
					endRowIndex: 4,
					endColumnIndex: 22,
				},
			],
		});
	});
	// Not dreht die Richtung um: 3 ist nicht gerade und kein Text, 4 ist gerade.
	it('predicate-nested-in-not', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
h = (v: Not(Or(isEven Text))) => v
h(3)
h(4)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'v\'\n  Can not assign 4 to Not(Or(isEven Text)).',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 3,
				},
			],
		});
	});
	// Im catchAll ist der isEven-Anteil schon abgefangen, übrig bleibt Text. Dafür muss der
	// Checker erkennen, dass Parametertyp und Kopf dasselbe Prädikat sind.
	it('predicate-identity-subtracts-in-catch-all', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
g = (t: Text) => t
f = (v: Or(isEven Text)) =>
	?(v)
		[isEven] => 0
	g(v)`);
	});
	it('predicate-identity-through-stored-value', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
even = isEven
g = (t: Text) => t
f = (v: Or(even Text)) =>
	?(v)
		[isEven] => 0
	g(v)`);
	});
	it('predicate-identity-with-bound-argument', () => {
		expectCheck(`divisibleBy = (divisor: NonZeroInteger) =>
	(dividend: Integer) =>
		dividend.modulo(divisor).equal(0)
g = (t: Text) => t
f = (v: Or(divisibleBy(5) Text)) =>
	?(v)
		[divisibleBy(5)] => 0
	g(v)`);
	});
	// Gleiches Verhalten ist nicht dasselbe Prädikat: zwei Literale sind nie gleich. Sichtbar wird
	// das an der Erschöpfung - [isEvenB] fängt den isEvenA-Anteil nicht sicher ab, also bleibt
	// Error im Rückgabetyp. Mit [isEvenA] ist dasselbe branching erschöpfend
	// (predicate-or-empty-is-exhaustive).
	it('predicate-identity-needs-same-literal', () => {
		expectCheck(`isEvenA = (n: Integer) => n.modulo(2).equal(0)
isEvenB = (n: Integer) => n.modulo(2).equal(0)
f = (v: Or(isEvenA Empty)) :> Integer =>
	?(v)
		[isEvenB] => 1
		[Empty] => 2`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Error to Integer.',
					startRowIndex: 3,
					startColumnIndex: 1,
					endRowIndex: 6,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 2,
						startColumnIndex: 30,
						endRowIndex: 2,
						endColumnIndex: 37,
					},
				},
			],
		});
	});
	it('predicate-and-its-complement-are-exhaustive', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (n: Integer) :> Text =>
	?(n)
		[isEven] => §gerade§
		[Not(isEven)] => §ungerade§`);
	});
	it('predicate-or-empty-is-exhaustive', () => {
		expectCheck(`isEven = (n: Integer) => n.modulo(2).equal(0)
f = (v: Or(isEven Empty)) :> Integer =>
	?(v)
		[isEven] => 1
		[Empty] => 2`);
	});
	// Das Funktionstyp-Literal ist davon nicht betroffen: Es verlangt weiter eine Funktion.
	it('function-type-literal-still-requires-function', () => {
		expectCheck(`isAnything = (x: Any) => true
f = (callback: (x: Any) :> Boolean) => callback
f(isAnything)
f(5)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'callback\'\n  Can not assign 5 to (x: Any) :> Boolean.',
					startRowIndex: 3,
					startColumnIndex: 2,
					endRowIndex: 3,
					endColumnIndex: 3,
				},
			],
		});
	});
	// Identität und Faltung setzen voraus, dass das Prädikat für denselben Wert immer dasselbe
	// liefert.
	it('impure-predicate-rejected-as-type-guard', () => {
		expectCheck(`isChecked = (x: Integer) ~> Boolean => true
f = (a: isChecked) => a`, {
			errors: [
				{
					code: ErrorCode.typeGuardIsNotType,
					message: 'A predicate used as a type must be pure.',
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 17,
				},
			],
		});
	});
	it('impure-predicate-rejected-as-branch-head', () => {
		expectCheck(`isChecked = (x: Integer) ~> Boolean => true
f = (a: Integer) =>
	?(a)
		[isChecked] => 1
	2`, {
			errors: [
				{
					code: ErrorCode.typeGuardIsNotType,
					message: 'A predicate used as a type must be pure.',
					startRowIndex: 3,
					startColumnIndex: 3,
					endRowIndex: 3,
					endColumnIndex: 12,
				},
			],
		});
	});
	// Unbekannte Reinheit ist keine Ablehnung, es wird dann nur nicht gefaltet.
	it('predicate-with-unknown-purity-is-accepted', () => {
		expectCheck(`f = (p: (x: Integer) :> Boolean v: Integer) =>
	g = (a: p) => a
	g(v)`);
	});
	//#endregion Prädikate als Typ

	//#region Not
	// Not(X) schließt X aus. NonZeroInteger ist Integer.Without(0), also
	// And(Integer Not(0)) — 0 muss daran scheitern, obwohl es zu Integer passt.
	it('not-type-is-checked', () => {
		expectCheck('a: NonZeroInteger = 0', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 21,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nCan not assign 0 to Not(0).",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Not(X) muss auch für Mengentypen greifen, nicht nur für Literale. Der Unterschied:
	// verboten ist alles, was X überlappt — bei einem Literal ist das dasselbe wie
	// "ist Teilmenge von X", bei Integer gegen Not(0) nicht. Integer ist keine Teilmenge
	// von 0, enthält 0 aber, ist also unzulässig. Deshalb dieser Fall zusätzlich zu
	// not-type-is-checked.
	it('not-type-is-checked-for-set-types', () => {
		expectCheck('f = (x: Integer) => modulo(1 x)', {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 30,
					"endRowIndex": 0,
					"message": "Argument type mismatch.\nInvalid value for parameter 'divisor'\n  Can not assign Integer to Not(0).",
					"startColumnIndex": 29,
					"startRowIndex": 0,
				},
			],
		});
	});
	// 5 liegt in GreaterInteger(0), Not(5) muss die Grenze also ablehnen.
	it('not-type-is-not-checked-against-greater', () => {
		expectCheck('f = (positive: GreaterInteger(0)) :> Not(5) => positive', {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign GreaterInteger(0) to Not(5).',
					startColumnIndex: 47,
					startRowIndex: 0,
					endColumnIndex: 55,
					endRowIndex: 0,
					relatedInformation: {
						message: 'Declared as Not(5) here.',
						startColumnIndex: 37,
						startRowIndex: 0,
						endColumnIndex: 43,
						endRowIndex: 0,
					},
				},
			],
		});
	});
	// Für And genügt ein passender Choice. Not(0) passt als Quelle aber fast überall, weil es
	// absichtlich permissiv ist - das darf nicht als "passt" zählen, sonst ist ein Integer
	// ohne die 0 einem Text zuweisbar.
	// Not(1) als Quelle ist permissiv, "kein Fehler" heißt dort nicht "Teilmenge". Die 2 trifft
	// den zweiten branch, er ist also erreichbar.
	it('complement-head-after-literal-is-reachable', () => {
		expectCheck(`f = (n: Integer) =>
	?(n)
		[0] => 1
		[Not(1)] => 2
	3`);
	});
	// Aus demselben Grund darf der Teilmengen-Shortcut And(A B) => A hier nicht greifen, sonst
	// geht Integer verloren und ein Text wäre zuweisbar.
	it('and-with-complement-keeps-both-choices', () => {
		expectCheck(`f = (n: And(Not(0) Integer)) => n
f(§x§)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign §x§ to Integer.',
					startRowIndex: 1,
					startColumnIndex: 2,
					endRowIndex: 1,
					endColumnIndex: 5,
				},
			],
		});
	});
	it('and-with-complement-is-not-assignable-to-unrelated-type', () => {
		expectCheck(`g = (t: Text) => t
h = (n: And(Integer Not(0))) => g(n)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'t\'\n  Can not assign And(Integer Not(0)) to Text.',
					startRowIndex: 1,
					startColumnIndex: 34,
					endRowIndex: 1,
					endColumnIndex: 35,
				},
			],
		});
	});
	// Not(0) enthält auch Text, ist also kein Integer.
	it('complement-does-not-fit-base-type', () => {
		expectCheck(`f = (a: Not(0)) :> Integer =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Not(0) to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 19,
						endRowIndex: 0,
						endColumnIndex: 26,
					},
				},
			],
		});
	});
	it('upper-bound-does-not-fit-smaller-upper-bound', () => {
		expectCheck(`f = (a: Not(GreaterInteger(3))) :> Not(GreaterInteger(2)) =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Not(GreaterInteger(3)) to Not(GreaterInteger(2)).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Not(GreaterInteger(2)) here.',
						startRowIndex: 0,
						startColumnIndex: 35,
						endRowIndex: 0,
						endColumnIndex: 57,
					},
				},
			],
		});
	});
	// Das Ziel-And wird zerlegt, für Not(GreaterInteger(2)) muss dann die Überlappung von
	// "höchstens 3" mit "größer als 2" erkannt werden: 3 liegt in beiden.
	it('integer-upper-bound-does-not-fit-smaller-integer-upper-bound', () => {
		expectCheck(`f = (a: And(Integer Not(GreaterInteger(3)))) :> And(Integer Not(GreaterInteger(2))) =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign And(Integer Not(GreaterInteger(3))) to Not(GreaterInteger(2)).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as And(Integer Not(GreaterInteger(2))) here.',
						startRowIndex: 0,
						startColumnIndex: 48,
						endRowIndex: 0,
						endColumnIndex: 83,
					},
				},
			],
		});
	});
	//#endregion Not
	//#region Grenzen
	// Blob ist ein Basistyp wie Date, kein Any.
	it('blob-rejects-integer', () => {
		expectCheck('x: Blob = 5', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 5 to Blob.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 11,
				},
			],
		});
	});
	it('greater-integer-is-strict', () => {
		expectCheck('x: GreaterInteger(0) = 0', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 0 to GreaterInteger(0).',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Die Familie steht im Namen: 1f ist größer als 0, aber keine ganze Zahl.
	it('greater-integer-rejects-float', () => {
		expectCheck('x: GreaterInteger(0) = 1f', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 1f to GreaterInteger(0).',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 25,
				},
			],
		});
	});
	it('less-integer-is-strict', () => {
		expectCheck('x: LessInteger(3) = 3', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 3 to LessInteger(3).',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 21,
				},
			],
		});
	});
	it('less-integer-does-not-fit-greater-integer', () => {
		expectCheck(`f = (a: LessInteger(3)) :> GreaterInteger(0) =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign LessInteger(3) to GreaterInteger(0).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as GreaterInteger(0) here.',
						startRowIndex: 0,
						startColumnIndex: 27,
						endRowIndex: 0,
						endColumnIndex: 44,
					},
				},
			],
		});
	});
	// Eine ausgenommene Zahl im Inneren ist eine Lücke, kein kleinerer Bereich: die 5 bleibt drin.
	it('excluded-inner-value-does-not-move-the-bound', () => {
		expectCheck(`f = (a: And(Integer Not(GreaterInteger(5)) Not(3))) :> Not(GreaterInteger(4)) =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign And(Integer Not(GreaterInteger(5)) Not(3)) to Not(GreaterInteger(4)).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Not(GreaterInteger(4)) here.',
						startRowIndex: 0,
						startColumnIndex: 55,
						endRowIndex: 0,
						endColumnIndex: 77,
					},
				},
			],
		});
	});
	it('range-does-not-fit-listed-values-with-gap', () => {
		expectCheck(`f = (a: And(GreaterInteger(0) LessInteger(4))) :> Or(1 3) =>
	a`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign GreaterInteger(0) to 1.\nCan not assign LessInteger(4) to 1.\nCan not assign GreaterInteger(0) to 3.\nCan not assign LessInteger(4) to 3.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Or(1 3) here.',
						startRowIndex: 0,
						startColumnIndex: 50,
						endRowIndex: 0,
						endColumnIndex: 57,
					},
				},
			],
		});
	});
	it('repeat-index-fits-listed-values', () => {
		expectCheck('repeat(3 (index: Or(1 2 3)) => [])');
	});
	// Ein Index, der sicher zwischen 1 und der Länge liegt, trifft immer ein Element: kein Empty.
	it('element-at-index-within-range-is-not-empty', () => {
		expectCheck(`f = (
	board: [[Integer Integer Integer] [Text Text Text] [Integer Integer Integer]]
	rowIndex: And(PositiveInteger Not(GreaterInteger(3)))
) :> Or([Integer Integer Integer] [Text Text Text]) =>
	board.getElement(rowIndex)`);
	});
	// Wie in tic-tac-toe: der Index von repeat(3 …) liegt zwischen 1 und 3.
	it('element-at-repeat-index-is-not-empty', () => {
		expectCheck(`f = (board: [[Integer Integer Integer] [Text Text Text] [Integer Integer Integer]]) =>
	repeat(
		3
		(rowIndex = index) =>
			row: Or([Integer Integer Integer] [Text Text Text]) = board.getElement(rowIndex)
	)`);
	});
	it('empty-range-is-never', () => {
		expectCheck('x: And(GreaterInteger(2) LessInteger(2)) = 2', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 2 to Never.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 44,
				},
			],
		});
	});
	it('empty-range-of-three-choices-is-never', () => {
		expectCheck('x: And(Integer GreaterInteger(2) LessInteger(2)) = 2', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 2 to Never.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 52,
				},
			],
		});
	});
	//#endregion Grenzen
	//#region generische Rückgabetypen
	// slice liefert eine Teilliste, der Elementtyp bleibt also erhalten: aus
	// List(Integer) wird Or([] List(Integer)), nicht Or([] List(Any)).
	// Der Verlust wird erst über filterMap sichtbar, dessen Rückgabetyp
	// Or([] List(Without(TypeOf(callback)/ReturnType []))) ist: aus einem Any wird dabei
	// Not(Empty), und das passt zu keinem konkreten Elementtyp mehr.
	it('slice-keeps-element-type', () => {
		expectCheck(`f = (values: List(Integer)) :> Or([] List(Integer)) =>
	sliced = values.slice(1)
	sliced.filterMap((value) => value)`);
	});
	// Der Elementtyp bleibt erhalten (slice-keeps-element-type), die Länge nicht: bei
	// einem Tuple mit Literalgrenzen steht sie aber fest. [1 2 3] ab 2 bis 3 (1-basiert,
	// beide inklusive) sind genau zwei Elemente - dieselbe Arity-Erhaltung, die map
	// schon leistet (map-keeps-tuple-arity). Weil die Länge damit feststeht und größer
	// 0 ist, gehört auch kein Empty ins Ergebnis.
	it('slice-keeps-tuple-arity-for-literal-bounds', () => {
		expectCheck('x: [Integer Integer] = [1 2 3].slice(2 3)');
	});
	// Mit einer unbekannten Grenze wird range nicht gefaltet. Die Elemente liegen dann trotzdem
	// zwischen start und end: ab 1 ist jedes Element eine PositiveInteger.
	it('range-elements-are-at-least-start', () => {
		expectCheck(`f = (n: PositiveInteger) :> Or([] List(PositiveInteger)) =>
	range(1 n)`);
	});
	it('range-elements-are-at-most-end', () => {
		expectCheck(`f = (start: Integer) :> Or([] List(Not(GreaterInteger(0)))) =>
	range(start 0)`);
	});
	// Eine unbekannte obere Grenze darf die Elemente nicht auf ihren kleinsten möglichen Wert begrenzen.
	it('range-unknown-end-is-no-upper-bound', () => {
		expectCheck(`f = (n: PositiveInteger) :> Or([] List(Not(GreaterInteger(1)))) =>
	range(1 n)`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					endColumnIndex: 11,
					endRowIndex: 1,
					message: 'Return type mismatch.\nCan not assign List(Or(1 GreaterInteger(1))) to Or(Empty List(Not(GreaterInteger(1)))).\n  Can not assign List(Or(1 GreaterInteger(1))) to List(Not(GreaterInteger(1))).\n    Can not assign GreaterInteger(1) to Not(GreaterInteger(1)).',
					relatedInformation: {
						endColumnIndex: 63,
						endRowIndex: 0,
						message: 'Declared as Or(Empty List(Not(GreaterInteger(1)))) here.',
						startColumnIndex: 28,
						startRowIndex: 0,
					},
					startColumnIndex: 1,
					startRowIndex: 1,
				},
			],
		});
	});
	// Ebenso darf eine unbekannte untere Grenze die Elemente nicht über ihren kleinsten möglichen Wert heben.
	it('range-unknown-start-is-no-strict-lower-bound', () => {
		expectCheck(`f = (start: PositiveInteger) :> Or([] List(GreaterInteger(1))) =>
	range(start 5)`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					endColumnIndex: 15,
					endRowIndex: 1,
					message: 'Return type mismatch.\nCan not assign List(Or(\n  5\n  And(LessInteger(5) PositiveInteger)\n  And(LessInteger(5) GreaterInteger(PositiveInteger))\n)) to Or(Empty List(GreaterInteger(1))).\n  Can not assign List(Or(\n    5\n    And(LessInteger(5) PositiveInteger)\n    And(LessInteger(5) GreaterInteger(PositiveInteger))\n  )) to List(GreaterInteger(1)).\n    Can not assign LessInteger(5) to GreaterInteger(1).\n    Can not assign GreaterInteger(0) to GreaterInteger(1).\n    Can not assign LessInteger(5) to GreaterInteger(1).\n    Can not assign GreaterInteger(PositiveInteger) to GreaterInteger(1).',
					relatedInformation: {
						endColumnIndex: 62,
						endRowIndex: 0,
						message: 'Declared as Or(Empty List(GreaterInteger(1))) here.',
						startColumnIndex: 32,
						startRowIndex: 0,
					},
					startColumnIndex: 1,
					startRowIndex: 1,
				},
			],
		});
	});
	it('range-from-zero-is-not-positive', () => {
		expectCheck(`f = (n: PositiveInteger) :> Or([] List(PositiveInteger)) =>
	range(0 n)`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					endColumnIndex: 11,
					endRowIndex: 1,
					message: 'Return type mismatch.\nCan not assign List(Or(And(LessInteger(PositiveInteger) 0) PositiveInteger)) to Or(Empty List(PositiveInteger)).\n  Can not assign List(Or(And(LessInteger(PositiveInteger) 0) PositiveInteger)) to List(PositiveInteger).\n    Can not assign LessInteger(PositiveInteger) to GreaterInteger(0).\n    Can not assign 0 to GreaterInteger(0).',
					relatedInformation: {
						endColumnIndex: 56,
						endRowIndex: 0,
						message: 'Declared as Or(Empty List(PositiveInteger)) here.',
						startColumnIndex: 28,
						startRowIndex: 0,
					},
					startColumnIndex: 1,
					startRowIndex: 1,
				},
			],
		});
	});
	// Der Index von repeat läuft von 1 bis count, der von forEach von 1 bis zur Länge.
	it('repeat-index-is-at-most-count', () => {
		expectCheck('repeat(3 (index: Not(GreaterInteger(3))) => [])');
	});
	it('repeat-index-can-reach-count', () => {
		expectCheck('repeat(3 (index: Not(GreaterInteger(2))) => [])', {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'iteratee\'\n  Invalid type for parameter \'index\'\n    Can not assign 3 to Not(GreaterInteger(2)).',
					startRowIndex: 0,
					startColumnIndex: 9,
					endRowIndex: 0,
					endColumnIndex: 46,
				},
			],
		});
	});
	it('repeat-index-with-unknown-count-is-positive', () => {
		expectCheck(`f = (n: PositiveInteger) =>
	repeat(n (index: PositiveInteger) => [])`);
	});
	it('for-each-index-is-at-most-length', () => {
		expectCheck('[1 2 3].forEach((value index: Not(GreaterInteger(3))) => [])');
	});
	it('for-each-index-can-reach-length', () => {
		expectCheck('[1 2 3].forEach((value index: Not(GreaterInteger(2))) => [])', {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'callback\'\n  Invalid type for parameter \'index\'\n    Can not assign And(PositiveInteger Not(GreaterInteger(3))) to Not(GreaterInteger(2)).',
					startRowIndex: 0,
					startColumnIndex: 16,
					endRowIndex: 0,
					endColumnIndex: 59,
				},
			],
		});
	});
	it('for-each-index-with-unknown-length-is-positive', () => {
		expectCheck(`f = (values: Or([] List(Integer))) =>
	values.forEach((value index: PositiveInteger) => [])`);
	});
	// Die obere Grenze hängt an der Länge, die erst am Aufruf feststeht. Sie darf nicht schon bei
	// der Deklaration im And mit PositiveInteger verloren gehen.
	it('upper-bound-from-open-length-survives-and', () => {
		expectCheck(`f = (
	values: List(Integer)
	callback: (index: And(PositiveInteger Or(length(values) LessInteger(length(values))))) ~> Any
) ~> [] => []
g = () => f([1 2 3] (index: Not(GreaterInteger(3))) => [])`);
	});
	// flatten löst eine Ebene Verschachtelung auf und erhält dabei den Elementtyp
	// (analog zu slice-keeps-element-type): aus List(List(Integer)) wird
	// Or([] List(Integer)), nicht Or([] List(Any)).
	it('flatten-keeps-element-type', () => {
		expectCheck(`f = (values: List(List(Integer))) :> Or([] List(Integer)) =>
	values.flatten()`);
	});
	// Leere innere Listen (Or([] List(...)) als Elementtyp) tragen nichts zum
	// Ergebnis bei, sind aber ein gültiges Element der äußeren Liste.
	it('flatten-accepts-empty-inner-lists', () => {
		expectCheck('x: Or([] List(Integer)) = [[1 2] [] [3]].flatten()');
	});
	// sort erhält den Elementtyp, der Callback bekommt Elemente dieses Typs.
	it('sort-keeps-element-type', () => {
		expectCheck(`f = (values: List(Text)) :> Or([] List(Text)) =>
	values.sort((first second) => compareOrdinal(first second))`);
	});
	it('sort-callback-must-return-ordering', () => {
		expectCheck(`f = (values: List(Integer)) =>
	values.sort((first second) => §smaller§)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'compare\'\n  Invalid return value\n    Can not assign §smaller§ to §less§.\n    Can not assign §smaller§ to §equal§.\n    Can not assign §smaller§ to §greater§.',
					startRowIndex: 1,
					startColumnIndex: 13,
					endRowIndex: 1,
					endColumnIndex: 40,
				},
			],
		});
	});
	it('compareOrdinal-rejects-integer', () => {
		expectCheck('x = compareOrdinal(§a§ 1)', {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'second\'\n  Can not assign 1 to Text.',
					startRowIndex: 0,
					startColumnIndex: 23,
					endRowIndex: 0,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Wie filter-return-type-accounts-for-possibly-empty-result: flatten kann die
	// Liste leeren (alle inneren Listen sind Empty), ein deklarierter Rückgabetyp ohne
	// Or([] ...) muss daran scheitern.
	it('flatten-return-type-accounts-for-possibly-empty-result', () => {
		expectCheck(`f = (values: List(List(Integer))) :> List(Integer) =>
	values.flatten()`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to List(Integer).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 17,
					relatedInformation: {
						message: 'Declared as List(Integer) here.',
						startRowIndex: 0,
						startColumnIndex: 37,
						endRowIndex: 0,
						endColumnIndex: 50,
					},
				},
			],
		});
	});
	// Fund (Session 2026-09-10, echter yugioh-Fehler activatableGameCardIds): filter
	// kann die Liste genau wie slice leeren (Laufzeit: `return filtered.length ?
	// filtered : undefined`) - die Signatur in core-lib.jul deklariert das inzwischen
	// korrekt als `Or([] TypeOf(values))`. Dieser Test prüft genau das: ein deklarierter
	// Rückgabetyp ohne Or([] ...) (List(Integer) statt Or([] List(Integer))) muss am
	// möglichen Empty-Ergebnis scheitern.
	it('filter-return-type-accounts-for-possibly-empty-result', () => {
		expectCheck(`f = (values: List(Integer)) :> List(Integer) =>
	values.filter((value) => true)`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to List(Integer).',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 31,
					relatedInformation: {
						message: 'Declared as List(Integer) here.',
						startRowIndex: 0,
						startColumnIndex: 31,
						endRowIndex: 0,
						endColumnIndex: 44,
					},
				},
			],
		});
	});
	// isInteger hat die erkannte Branching-Form (PredicateFacts.ifTrue = Integer).
	// filters Signatur soll den ElementType daher auf Integer schneiden, statt ihn
	// unverändert als Or(Integer Text) durchzureichen.
	it('filter-narrows-element-type-through-predicate', () => {
		expectCheck(`isInteger = (value: Any) :> Boolean =>
	?(value)
		[Integer] => true
	false
f = (values: List(Or(Integer Text))) :> Or([] List(Integer)) =>
	values.filter(isInteger)`, {
			errors: [],
		});
	});
	// Dasselbe Prädikat als Wächter: Der Arm schließt den Sonderfall mit false aus, der Rest liefert
	// true. Wahr ist das Ergebnis also nur für Integer.
	it('filter-narrows-element-type-through-guard-predicate', () => {
		expectCheck(`isInteger = (value: Any) :> Boolean =>
	?(value)
		[Not(Integer)] => false
	true
f = (values: List(Or(Integer Text))) :> Or([] List(Integer)) =>
	values.filter(isInteger)`, {
			errors: [],
		});
	});
	it('filter-narrows-element-type-through-empty-guard-in-callback', () => {
		expectCheck(`f = (values: List(Or([] Integer))) :> Or([] List(Integer)) =>
	values.filter(
		(value) =>
			?(value)
				[Empty] => false
			true
	)`, {
			errors: [],
		});
	});
	// Gegenprobe: ohne erkannte Prädikat-Form bleibt der ElementType unverändert -
	// TypeOf(predicate)/PredicateIfTrue muss dann neutral (Any) sein, sonst würde And(...)
	// den ElementType fälschlich einschränken.
	it('filter-keeps-element-type-without-recognized-predicate', () => {
		expectCheck(`isLegal = (value: Any) :> Boolean => true
f = (values: List(Integer)) :> Or([] List(Integer)) =>
	values.filter(isLegal)`, {
			errors: [],
		});
	});
	// Ein leeres Argument steuert zum Elementtyp nichts bei: TypeOf(Empty)/ElementType darf beim
	// Aufruf nicht zu Empty werden, sonst bekommt das Ergebnis leere Elemente.
	it('filter-on-spread-of-empty-argument-has-no-empty-element', () => {
		expectLastTypeString(`f = (x: Or([] List(Integer)) entry: Integer) => [...x entry].filter((value) => true)
f([] 1)`, 'Or(Empty List(1))');
	});
	// Besteht ein List-Literal nur aus Spreads, die alle leer sein können, kann auch das Ergebnis
	// leer sein: Empty gehört dann in den Typ.
	it('spread-of-two-possibly-empty-lists-may-be-empty', () => {
		expectLastTypeString(`getList = (flag: Boolean) :> Or([] List(Integer)) =>
	?(flag)
		[true] => []
		Any => [1]
condition: Boolean = true
[...getList(condition) ...getList(condition)]`, 'Or(Empty List(Integer))');
	});
	it('empty-branch-after-spread-of-two-possibly-empty-lists-is-reachable', () => {
		expectCheck(`getList = (flag: Boolean) :> Or([] List(Integer)) =>
	?(flag)
		[true] => []
		Any => [1]
isSpreadEmpty = (flag: Boolean) :> Boolean =>
	combined = [...getList(flag) ...getList(flag)]
	?(combined)
		[Empty] => true
		Any => false`, {
			errors: [],
		});
	});
	it('filter-on-spread-of-empty-field-is-assignable-to-declared-type', () => {
		expectCheck(`History = [past: Or([] List(Integer))]
pushHistory = (history: History entry: Integer) :> History =>
	[past = [...history/past entry].filter((value) => true)]
pushed: History = pushHistory([past = []] 1)`, {
			errors: [],
		});
	});
	// findFirst schneidet wie filter über TypeOf(predicate)/PredicateIfTrue, statt stur
	// Or([] TypeOf(values)/ElementType) zu liefern.
	it('find-first-narrows-element-type-through-predicate', () => {
		expectCheck(`isInteger = (value: Any) :> Boolean =>
	?(value)
		[Integer] => true
	false
f = (values: List(Or(Integer Text))) :> Or([] Integer) =>
	values.findFirst(isInteger)`, {
			errors: [],
		});
	});
	// findFirstIndex ist wie der Index von forEach durch die Länge begrenzt: Bei einem Tupel steht
	// die obere Grenze fest, der Index passt dann in die Union seiner Positionen.
	it('find-first-index-is-bounded-by-tuple-length', () => {
		expectCheck(`f = (values: [Integer Integer Integer]) :> Or([] 1 2 3) =>
	values.findFirstIndex((value) => value.equal(2))`);
	});
	// findLast hat denselben Fix und dasselbe Narrowing wie findFirst.
	it('find-last-narrows-element-type-through-predicate', () => {
		expectCheck(`isInteger = (value: Any) :> Boolean =>
	?(value)
		[Integer] => true
	false
f = (values: List(Or(Integer Text))) :> Or([] Integer) =>
	values.findLast(isInteger)`, {
			errors: [],
		});
	});
	it('filter-narrows-through-greater-call', () => {
		expectResolvedReturnType(`f = (values: List(Integer)) =>
	values.filter((value) => value.greaterInteger(1))`, 'Or(Empty List(GreaterInteger(1)))');
	});
	it('filter-narrows-through-named-greater-predicate', () => {
		expectCheck(`check = (value: Integer) => value.greaterInteger(1)
f = (values: List(Integer)) :> Or([] List(GreaterInteger(1))) =>
	values.filter(check)`);
	});
	it('filter-narrows-through-greater-call-in-prefix-free-form', () => {
		expectResolvedReturnType(`f = (values: List(Integer)) =>
	values.filter((value) => greaterInteger(value 1))`, 'Or(Empty List(GreaterInteger(1)))');
	});
	it('filter-narrows-through-predicate-calling-predicate', () => {
		expectCheck(`check = (value: Integer) => value.greaterInteger(1)
isBig = (value: Integer) => check(value)
f = (values: List(Integer)) :> Or([] List(GreaterInteger(1))) =>
	values.filter(isBig)`);
	});
	it('filter-narrows-through-equal-call-with-literal', () => {
		expectResolvedReturnType(`f = (values: List(Text)) =>
	values.filter((value) => value.equal(§draw§))`, 'Or(Empty List(§draw§))');
	});
	it('filter-narrows-through-greater-float-call', () => {
		expectResolvedReturnType(`f = (values: List(Float)) =>
	values.filter((value) => value.greaterFloat(1f))`, 'Or(Empty List(GreaterFloat(1f)))');
	});
	it('filter-keeps-element-type-through-greater-call-with-unknown-bound', () => {
		expectResolvedReturnType(`f = (values: List(Integer) count: Integer) =>
	values.filter((value) => value.greaterInteger(count))`, 'Or(Empty List(Integer))');
	});
	it('filter-keeps-element-type-through-equal-call-with-non-literal', () => {
		expectResolvedReturnType(`f = (values: List(Integer) other: Integer) =>
	values.filter((value) => value.equal(other))`, 'Or(Empty List(Integer))');
	});
	it('filter-keeps-element-type-when-parameter-is-second-argument', () => {
		expectResolvedReturnType(`f = (values: List(Integer)) =>
	values.filter((value) => 1.greaterInteger(value))`, 'Or(Empty List(Integer))');
	});
	it('branching-false-branch-subtracts-predicate-from-call', () => {
		expectCheck(`check = (value: Integer) => value.greaterInteger(1)
f = (value: Integer) :> Or([] LessInteger(2)) =>
	result = ?(value)
		[check] => []
		(rest: Integer) => rest
	result`);
	});
	// Ein untypisierter Parameter im Arm-Kopf ist das Argument ohne die Arme davor, nicht Any.
	it('branching-untyped-parameter-is-argument-without-previous-branches', () => {
		expectResolvedReturnType(`f = (x: Or(Integer Text)) =>
	result = ?(x)
		[Integer] => 1
		(rest) => rest
	result`, 'Or(1 Text)');
	});
	// Choices ohne ganze Zahlen (hier Empty) nehmen von einem Integer-Bereich nichts auf.
	it('integer-range-is-assignable-to-or-with-non-integer-choice', () => {
		expectCheck(`f = (value: And(Integer Not(GreaterInteger(1)))) :> Or([] LessInteger(2)) => value`);
	});
	it('branching-over-predicate-call-narrows-subject-in-true-branch', () => {
		expectResolvedReturnType(`f = (value: Integer) =>
	?(value.greaterInteger(1))
		[true] => value
		[false] => []`, 'Or(GreaterInteger(1) Empty)');
	});
	it('branching-over-predicate-call-narrows-subject-in-false-branch', () => {
		expectCheck(`f = (value: Integer) :> Or([] LessInteger(2)) =>
	?(value.greaterInteger(1))
		[true] => []
		[false] => value`);
	});
	it('branching-over-predicate-call-narrows-subject-in-rest-branch', () => {
		expectCheck(`f = (value: Integer) :> Or([] LessInteger(2)) =>
	?(value.greaterInteger(1))
		[true] => []
	value`);
	});
	it('branching-over-predicate-call-in-prefix-free-form', () => {
		expectResolvedReturnType(`f = (value: Integer) =>
	?(greaterInteger(value 1))
		[true] => value
		[false] => []`, 'Or(GreaterInteger(1) Empty)');
	});
	it('branching-over-equal-call-narrows-union-of-field', () => {
		expectCheck(`State = Or([phase: §draw§ drawn: Integer] [phase: §battle§ attacker: Integer])
f = (state: State) :> Integer =>
	?(state/phase.equal(§battle§))
		[true] => state/attacker
		[false] => state/drawn`);
	});
	it('branching-over-definition-of-predicate-call-narrows-subject', () => {
		expectResolvedReturnType(`f = (value: Integer) =>
	isBig = value.greaterInteger(1)
	?(isBig)
		[true] => value
		[false] => []`, 'Or(GreaterInteger(1) Empty)');
	});
	it('branching-over-predicate-call-calling-predicate-narrows-subject', () => {
		expectCheck(`check = (value: Integer) => value.greaterInteger(1)
f = (value: Integer) :> Or([] GreaterInteger(1)) =>
	?(check(value))
		[true] => value
		[false] => []`);
	});
	it('branching-over-predicate-call-with-unknown-bound-keeps-subject-type', () => {
		expectResolvedReturnType(`f = (value: Integer count: Integer) =>
	?(value.greaterInteger(count))
		[true] => value
		[false] => []`, 'Or(Integer Empty)');
	});
	//#region Verengung über not/and/or
	it('branching-over-not-narrows-subject-in-true-branch', () => {
		expectCheck(`f = (value: Or([] Integer)) :> Integer =>
	?(value.equal().not())
		[true] => value
		[false] => 0`);
	});
	it('branching-over-not-narrows-subject-in-false-branch', () => {
		expectCheck(`f = (value: Integer) :> Or([] GreaterInteger(1)) =>
	?(value.greaterInteger(1).not())
		[true] => []
		[false] => value`);
	});
	it('branching-over-not-in-prefix-free-form', () => {
		expectCheck(`f = (value: Or([] Integer)) :> Integer =>
	?(not(value.equal()))
		[true] => value
		[false] => 0`);
	});
	it('branching-over-double-not-narrows-subject', () => {
		expectCheck(`f = (value: Integer) :> Or([] GreaterInteger(1)) =>
	?(value.greaterInteger(1).not().not())
		[true] => value
		[false] => []`);
	});
	it('branching-over-definition-of-not-narrows-subject', () => {
		expectCheck(`f = (value: Or([] Integer)) :> Integer =>
	isSet = value.equal().not()
	?(isSet)
		[true] => value
		[false] => 0`);
	});
	it('branching-over-predicate-calling-not-narrows-subject', () => {
		expectCheck(`isSet = (value: Or([] Integer)) => value.equal().not()
f = (value: Or([] Integer)) :> Integer =>
	?(isSet(value))
		[true] => value
		[false] => 0`);
	});
	it('filter-narrows-through-not', () => {
		expectCheck(`f = (values: List(Or([] Integer))) :> Or([] List(Integer)) =>
	values.filter((value) => value.equal().not())`);
	});
	it('branching-over-and-narrows-all-subjects-in-true-branch', () => {
		expectCheck(`f = (first: Or([] Integer) second: Or([] Integer)) :> Integer =>
	?(and(first.equal().not() second.equal().not()))
		[true] => first.add(second)
		[false] => 0`);
	});
	it('branching-over-and-in-prefix-form-narrows-all-subjects', () => {
		expectCheck(`f = (first: Or([] Integer) second: Or([] Integer)) :> Integer =>
	?(first.equal().not().and(second.equal().not()))
		[true] => first.add(second)
		[false] => 0`);
	});
	it('branching-over-and-narrows-same-subject-twice', () => {
		expectCheck(`f = (value: Integer) :> Or([] And(GreaterInteger(1) Not(GreaterInteger(3)))) =>
	?(and(value.greaterInteger(1) value.greaterInteger(3).not()))
		[true] => value
		[false] => []`);
	});
	it('branching-over-and-does-not-narrow-in-false-branch', () => {
		expectResolvedReturnType(`f = (first: Or([] Integer) second: Or([] Integer)) =>
	?(and(first.equal().not() second.equal().not()))
		[true] => 0
		[false] => first`, 'Or(Empty Integer)');
	});
	it('branching-over-and-with-spread-does-not-narrow', () => {
		expectResolvedReturnType(`f = (value: Or([] Integer) conditions: List(Boolean)) =>
	?(and(value.equal().not() ...conditions))
		[true] => value
		[false] => 0`, 'Or(Empty Integer)');
	});
	it('branching-over-or-narrows-all-subjects-in-false-branch', () => {
		expectCheck(`f = (first: Or([] Integer) second: Or([] Integer)) :> Integer =>
	?(or(first.equal() second.equal()))
		[true] => 0
		[false] => first.add(second)`);
	});
	it('branching-over-or-does-not-narrow-in-true-branch', () => {
		expectResolvedReturnType(`f = (first: Or([] Integer) second: Or([] Integer)) =>
	?(or(first.equal() second.equal()))
		[true] => first
		[false] => 0`, 'Or(Empty Integer)');
	});
	it('branching-over-and-of-field-paths-narrows-fields', () => {
		expectCheck(`State = [card: Or([] Integer) zone: Or([] Integer)]
f = (state: State) :> Integer =>
	?(and(state/card.equal().not() state/zone.equal().not()))
		[true] => state/card.add(state/zone)
		[false] => 0`);
	});
	//#endregion Verengung über not/and/or
	//#region Verengung über Längen-Terme
	// Die Länge eines bestimmten Werts steht so fest wie ein Literal: Derselbe Pfad bezeichnet im
	// selben Gültigkeitsbereich immer denselben Wert. Die Zusicherung von greaterInteger gilt deshalb
	// auch mit length(values) als Grenze, in beiden Richtungen.
	it('branching-over-greater-than-length-narrows-to-index-in-false-branch', () => {
		expectCheck(`f = (values: List(Integer) index: PositiveInteger) :> Integer =>
	?(index.greaterInteger(values.length()))
		[false] => getElement(values index)
	0`);
	});
	it('branching-over-and-of-index-bounds-narrows-to-index', () => {
		expectCheck(`f = (values: List(Integer) index: Integer) :> Integer =>
	?(and(index.greaterInteger(0) index.greaterInteger(values.length()).not()))
		[true] => getElement(values index)
	0`);
	});
	it('branching-over-greater-than-length-of-definition-narrows-to-index', () => {
		expectCheck(`f = (values: List(Integer) index: PositiveInteger) :> Integer =>
	count = values.length()
	?(index.greaterInteger(count))
		[false] => getElement(values index)
	0`);
	});
	it('branching-over-greater-than-length-minus-one-narrows-to-index', () => {
		expectCheck(`f = (values: List(Integer) index: PositiveInteger) :> Integer =>
	?(index.greaterInteger(values.length().subtract(1)))
		[false] => getElement(values index)
	0`);
	});
	// Größer als die Länge ist nie ein gültiger Index.
	it('branching-over-greater-than-length-keeps-empty-in-true-branch', () => {
		expectErrorCodes(`f = (values: List(Integer) index: PositiveInteger) :> Integer =>
	?(index.greaterInteger(values.length()))
		[true] => getElement(values index)
	0`, [ErrorCode.returnTypeMismatch]);
	});
	// Die Länge einer anderen Liste beweist nichts über values.
	it('branching-over-greater-than-length-of-other-list-keeps-empty', () => {
		expectErrorCodes(`f = (values: List(Integer) other: List(Integer) index: PositiveInteger) :> Integer =>
	?(index.greaterInteger(other.length()))
		[false] => getElement(values index)
	0`, [ErrorCode.returnTypeMismatch]);
	});
	// Ein Typmuster als Wächter verengt den Rest auf das Komplement, auch wenn der Wert eine Länge
	// ist: Nach [Not(GreaterInteger(1))] ist count größer als 1.
	it('type-guard-on-length-narrows-rest', () => {
		expectCheck(`f = (values: List(Integer)) :> GreaterInteger(1) =>
	count = values.length()
	?(count)
		[Not(GreaterInteger(1))] => 2
	count`);
	});
	it('type-guard-on-length-of-field-narrows-rest', () => {
		expectCheck(`f = (history: [gameStates: List(Integer)]) :> GreaterInteger(1) =>
	count = history/gameStates.length()
	?(count)
		[Not(GreaterInteger(1))] => 2
	count`);
	});
	it('type-guard-on-length-of-field-narrows-index-in-rest', () => {
		expectCheck(`f = (history: [gameStates: List(Integer)]) :> Integer =>
	gameStates = history/gameStates
	count = gameStates.length()
	?(count)
		[Not(GreaterInteger(1))] => 0
	gameStates.getElement(count.subtract(1))`);
	});
	//#endregion Verengung über Längen-Terme
	it('is-outside-native-signature', () => {
		expectCheck(`f = (value: Integer) -> Is(value PositiveInteger) => value.greaterInteger(0)`, {
			errors: [
				{
					code: ErrorCode.isOutsideNativeSignature,
					message: 'Is is only allowed as return type of a native signature.',
					startRowIndex: 0,
					startColumnIndex: 24,
					endRowIndex: 0,
					endColumnIndex: 49,
				},
			],
		});
	});
	// Ein unbenanntes Klammer-Pattern wie `[Integer] => true` (dieselbe Form wie ein
	// ?-Branch-Arm) bekommt beim Checken einen 'tuple'-förmigen ParamsType, filter
	// verlangt für predicate aber die 'parameters'-förmige Form
	// `(value: X index: Y) :> Boolean`. Die Zuweisung muss beide Formen verbinden.
	it('unnamed-tuple-predicate-is-assignable-to-named-filter-predicate', () => {
		expectCheck(`f = (values: List(Integer)) :> Or([] List(Integer)) =>
	values.filter([Integer] => true)`, {
			errors: [],
		});
	});
	// Ein generischer Rückgabetyp muss auch dann noch auflösbar sein, wenn der Wert
	// vorher durch ein branching gelaufen ist. Die Union der branch Rückgabetypen
	// enthält im rawType noch das unaufgelöste TypeOf(values)/ElementType aus slice,
	// und der folgende filterMap-Aufruf leitet seinen Callback-Parametertyp aus genau
	// diesem rawType ab. Scheitert das, wird der Elementtyp zu Any und über
	// Without(Any []) zu Not(Empty).
	it('generic-return-type-survives-branching', () => {
		expectCheck(`f = (values: List(Integer) flag: Boolean) :> Or([] List(Integer)) =>
	picked = ?(flag)
		[true] => values.slice(1)
		[false] => values
	picked.filterMap((value) => value)`);
	});
	// Präfix-Argument (values in values.first()) referenzierte beim Type-Checken den
	// eigenen Parameter nur als abstrakte parameterReference (zeigt auf f), nicht als
	// deren konkreten deklarierten Typ List(Text). Die unaufgelöste Referenz floss in
	// firsts generische Rückgabetyp-Auflösung (TypeOf(values)/ElementType) und blieb
	// dort hängen - getTypeErrors laxe nestedReference-Rückfallregel verschluckte den
	// Fehler lautlos. Fix: resolvePlaceholders auf prefixArgumentType vor der Verwendung.
	// Wie core-lib (slice, filter, ...) via native deklariert - eine reine
	// Signatur ohne Rumpf (case 'functionTypeLiteral'), damit der generische
	// Rückgabetyp nicht wie bei einer echten Funktion mit Rumpf (case 'functionLiteral')
	// schon bei der Deklaration über resolvePlaceholders fest verdrahtet wird.
	it('prefix-argument-resolves-to-declared-type-in-generic-return', () => {
		expectCheck(`first = native(
	(values: List(Any)) :> TypeOf(values)/ElementType
	§js values => values[0]§
)
g = (n: Integer) => n
f = (values: List(Text)) =>
	g(values.first())`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign Text to Integer.',
					startRowIndex: 6,
					startColumnIndex: 3,
					endRowIndex: 6,
					endColumnIndex: 17,
				},
			],
		});
	});
	// Anderer Fall als oben, nicht dieselbe Ursache: first hat hier einen echten Rumpf
	// (case 'functionLiteral' statt 'functionTypeLiteral') mit einem Any-Fallback
	// (assume(1 Any)) statt einer functionTypeLiteral-Deklaration - der deklarierte
	// Rückgabetyp TypeOf(values)/ElementType wird dadurch über einen anderen Codepfad
	// aufgelöst als in der Signatur-Variante oben.
	it('generic-return-type-is-frozen-at-declaration-for-function-literal', () => {
		expectCheck(`first = (values: List(Any)) :> TypeOf(values)/ElementType => assume(1 Any)
g = (n: Integer) => n
f = (values: List(Text)) =>
	g(values.first())`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign Text to Integer.',
					startRowIndex: 3,
					startColumnIndex: 3,
					endRowIndex: 3,
					endColumnIndex: 17,
				},
			],
		});
	});
	// Ursprünglicher Fund (Vorarbeit zu Schritt 3, Callback-Konsumstelle): derselbe Bug
	// wie oben, hier am echten core-lib-Fall slice statt am minimalen Repro first.
	it('chained-generic-call-checks-element-type', () => {
		expectCheck(`g = (n: Or(List(Integer) [])) => n
f = (values: List(Or(Integer Text))) =>
	g(values.slice(1))`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign List(Or(Integer Text)) to Or(List(Integer) Empty).\n    Can not assign List(Or(Integer Text)) to List(Integer).\n      Can not assign Text to Integer.',
					startRowIndex: 2,
					startColumnIndex: 3,
					endRowIndex: 2,
					endColumnIndex: 18,
				},
			],
		});
	});
	// Gegenprobe zum vorigen Fund: derselbe Zieltyp meldet den Fehler korrekt, wenn
	// der Wert nicht durch eine Aufrufkette läuft.
	it('direct-value-checks-element-type-without-chaining', () => {
		expectCheck(`g = (n: Or(List(Integer) [])) => n
f = (value: Or([] List(Or(Integer Text)))) =>
	g(value)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign List(Or(Integer Text)) to Or(List(Integer) Empty).\n    Can not assign List(Or(Integer Text)) to List(Integer).\n      Can not assign Text to Integer.',
					startRowIndex: 2,
					startColumnIndex: 3,
					endRowIndex: 2,
					endColumnIndex: 8,
				},
			],
		});
	});
	// Gegenprobe zum vorigen Test: OHNE Prädikat wird Or([] List(Or(Integer Text)))
	// zurecht NICHT als Or([] List(Integer)) akzeptiert. Zeigt, dass ein grüner
	// vorheriger Test tatsächlich an einer echten Verengung liegt (nicht an einer
	// generell laxen Prüfung).
	it('list-or-text-not-assignable-to-list-or-integer', () => {
		expectCheck(`g = (n: Or([] List(Integer))) => n
f = (values: List(Or(Integer Text))) =>
	g(values)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'n\'\n  Can not assign List(Or(Integer Text)) to Or(Empty List(Integer)).\n    Can not assign List(Or(Integer Text)) to List(Integer).\n      Can not assign Text to Integer.',
					startRowIndex: 2,
					startColumnIndex: 3,
					endRowIndex: 2,
					endColumnIndex: 9,
				},
			],
		});
	});
	// Branching innerhalb des filterMap-callback selbst: TypeOf(callback)/ReturnType wird zu
	// Or(Integer Empty), Without(... Empty) muss davon Integer übrig lassen. Statt
	// dessen wird der Parametertyp offenbar zu Never aufgelöst, sobald values ein
	// Funktionsparameter ist (ein Literal oder eine lokale Variable mit derselben
	// Deklaration lösen den Fehler nicht aus).
	it('generic-return-type-survives-branching-inside-callback', () => {
		expectCheck(`f = (values: List(Integer)) :> Or([] List(Integer)) =>
	values.filterMap(
		(value) =>
			result = ?(value)
				[Integer] => value
				() => []
			result
	)`);
	});
	// map liefert laut Implementierung nur dann empty, wenn schon die Eingabe empty war.
	// Empty ist ein eigener Typ, List und Tuple schließen es also aus: für beide darf
	// im Ergebnis kein Empty stehen.
	it('map-adds-no-empty-for-list', () => {
		expectCheck(`f = (values: List(Integer)) :> List(Integer) =>
	values.map((value) => value)`);
	});
	// Zusätzlich zum Empty muss bei einem Tuple die Arity erhalten bleiben: map bildet
	// elementweise ab, die Länge ändert sich nicht.
	it('map-keeps-tuple-arity', () => {
		expectCheck(`T = [Integer Integer]
f = (values: T) :> T =>
	values.map((value) => value)`);
	});
	// Die Arity darf nicht am geschriebenen Namen hängen: über einen Alias trifft kein
	// Namens-Sonderfall mehr, die Deklaration muss sie allein tragen.
	it('map-keeps-tuple-arity-via-alias', () => {
		expectCheck(`T = [Integer Integer]
m = map
f = (values: T) :> T =>
	m(values (value) => value)`);
	});
	// Gegenprobe: kann die Eingabe empty sein, ist das Empty im Ergebnis korrekt.
	it('map-keeps-empty-for-possibly-empty-input', () => {
		expectCheck(`f = (values: Or([] List(Integer))) :> Or([] List(Integer)) =>
	values.map((value) => value)`);
	});
	// Bug #2, Kandidat lastElement: bei garantiert nicht-leerer Eingabe deklariert
	// lastElement dennoch Or([] TypeOf(values)/ElementType) unconditioned - map macht es
	// mit And(TypeOf(values) []) richtig (siehe map-adds-no-empty-for-list oben).
	it('last-element-adds-no-empty-for-list', () => {
		expectCheck(`f = (values: List(Integer)) :> Integer =>
	values.lastElement()`);
	});
	// TypeOf(value) meint den Typ des Arguments, ein nacktes T das Argument als Typ. Wird
	// beides zum selben Platzhalter, bekommt ein Typ als Argument den Typ "ist ein Integer"
	// statt TypeOf(Integer). Geprüft wird über die Zuweisung an Integer: Ein Typ ist kein
	// Integer. Die Zuweisung an Type taugt dafür nicht, die nimmt auch Integer an.
	it('type-of-parameter-keeps-type-value', () => {
		expectCheck(`typeOfValue = (value: Any) :> TypeOf(value) => value
x: Integer = typeOfValue(Integer)`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign TypeOf(Integer) to Integer.',
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 33,
				},
			],
		});
	});
	it('element-type-keeps-type-value', () => {
		expectCheck('x: Integer = [Integer 5].getElement(1)', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign TypeOf(Integer) to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 38,
				},
			],
		});
	});
	// Typeigenschaften von Stream- und Funktionstypen, gelesen als Annotation. Eingepackt oder
	// nicht, an der Annotation wird ausgepackt, x muss also ein Wert des Werttyps sein.
	it('stream-type-value-type-as-annotation', () => {
		expectCheck('n: Stream(Text)/ValueType = 5', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 5 to Text.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 29,
				},
			],
		});
	});
	it('type-of-stream-value-type-as-annotation', () => {
		expectCheck(`k = (s$: Stream(Integer)) =>
	x: TypeOf(s$)/ValueType = §a§
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign §a§ to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 30,
				},
			],
		});
	});
	it('type-of-function-return-type-as-annotation', () => {
		expectCheck(`m = (cb: (q: Integer) :> Text) =>
	x: TypeOf(cb)/ReturnType = 5
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 5 to Text.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 29,
				},
			],
		});
	});
	// Eine Typeigenschaft ergibt einen Typwert, wie ein direkt geschriebener Typ auch
	// (type-of-parameter-keeps-type-value). Ausgepackt wird erst, wo ein Wert als Typ gelesen wird.
	it('type-property-is-type-value', () => {
		expectCheck('x: Integer = List(Integer)/ElementType', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign TypeOf(Integer) to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 38,
				},
			],
		});
	});
	it('stream-type-value-type-is-type-value', () => {
		expectCheck('x: Integer = Stream(Text)/ValueType', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign TypeOf(Text) to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 35,
				},
			],
		});
	});
	// Typeigenschaften gibt es nur über einen Typwert. Ein Stream-Wert hat keine Felder, der Hinweis
	// zeigt die richtige Schreibweise.
	it('value-type-of-stream-value-needs-type-of', () => {
		expectCheck(`f = (s$: Stream(Text)) =>
	x = s$/ValueType
	x`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'ValueType' in type Stream(Text). ValueType is a property of the type: TypeOf(…)/ValueType.",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 17,
				},
			],
		});
	});
	it('getCurrentValue liefert den ValueType des Streams', () => {
		expectCheck(`f = (s$: Stream(Text)) =>
	x: Text = s$.getCurrentValue()
	x`);
	});
	it('getCurrentValue passt nicht zu einem anderen Typ als dem ValueType', () => {
		const code = `f = (s$: Stream(Text)) =>
	x: Integer = s$.getCurrentValue()
	x`;
		expectCheck(code, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Text to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: code.split('\n')[1]!.length,
				},
			],
		});
	});
	// Der aktuelle Wert kommt über getCurrentValue, ein Stream-Wert hat keine Felder.
	it('ein Stream-Wert hat kein Feld getValue', () => {
		expectCheck(`f = (s$: Stream(Text)) =>
	x = s$/getValue()
	x`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'getValue' in type Stream(Text)",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 16,
				},
			],
		});
	});
	it('return-type-of-function-value-needs-type-of', () => {
		expectCheck(`g = (cb: (q: Integer) :> Text) =>
	y = cb/ReturnType
	y`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'ReturnType' in type (q: Integer) :> Text. ReturnType is a property of the type: TypeOf(…)/ReturnType.",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 18,
				},
			],
		});
	});
	// Ein Typwert hat genau die Eigenschaften seiner Typart (Integer keine, List ElementType). Fehlt
	// eine nachweislich, ist das ein Fehler wie ein fehlendes Feld eines Records, nicht still Any.
	it('missing-property-of-type-value-is-an-error', () => {
		expectCheck('f = (T: TypeOf(Integer)) => T/Foo', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'Foo' in type TypeOf(Integer)",
					startRowIndex: 0,
					startColumnIndex: 30,
					endRowIndex: 0,
					endColumnIndex: 33,
				},
			],
		});
	});
	it('value-type-of-list-type-is-an-error', () => {
		expectCheck('f = (T: TypeOf(List(Integer))) => T/ValueType', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'ValueType' in type TypeOf(List(Integer))",
					startRowIndex: 0,
					startColumnIndex: 36,
					endRowIndex: 0,
					endColumnIndex: 45,
				},
			],
		});
	});
	it('element-type-of-type-of-integer-value-is-an-error', () => {
		expectCheck('f = (x: Integer) => TypeOf(x)/ElementType', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'ElementType' in type TypeOf(Integer)",
					startRowIndex: 0,
					startColumnIndex: 30,
					endRowIndex: 0,
					endColumnIndex: 41,
				},
			],
		});
	});
	// Empty hat als leere Kollektion keine Felder, sein Typ aber die Eigenschaft ElementType (Never).
	it('missing-property-of-empty-type-is-an-error', () => {
		expectCheck('f = (T: TypeOf(Empty)) => T/Foo', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'Foo' in type TypeOf(Empty)",
					startRowIndex: 0,
					startColumnIndex: 28,
					endRowIndex: 0,
					endColumnIndex: 31,
				},
			],
		});
	});
	it('element-type-of-empty-type-is-not-an-error', () => {
		expectCheck('f = (T: TypeOf(Empty)) => T/ElementType', {
			errors: [],
		});
	});
	// T hält einen Typ, die Großschreibung ist also richtig.
	// Keiner der Typwerte hat eine Eigenschaft Foo, wie bei einem einzelnen Typwert ein Fehler.
	// Die leere Union wäre Never, das überall zuweisbar ist und den Fehler verdeckte.
	it('name-access-on-union-of-type-values-is-an-error', () => {
		expectCheck('f = (T: Or(TypeOf(Integer) TypeOf(Text))) :> Integer => [T/Foo]', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'Foo' in type Or(TypeOf(Integer) TypeOf(Text))",
					startRowIndex: 0,
					startColumnIndex: 59,
					endRowIndex: 0,
					endColumnIndex: 62,
				},
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign [Invalid] to Integer.',
					startRowIndex: 0,
					startColumnIndex: 56,
					endRowIndex: 0,
					endColumnIndex: 63,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 45,
						endRowIndex: 0,
						endColumnIndex: 52,
					},
				},
			],
		});
	});
	// Dasselbe über TypeOf eines Werts, dessen Typ eine Union ist.
	it('name-access-on-type-of-union-is-an-error', () => {
		expectCheck('f = (x: Or(Integer Text)) :> Integer => [TypeOf(x)/Foo]', {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'Foo' in type TypeOf(Or(Integer Text))",
					startRowIndex: 0,
					startColumnIndex: 51,
					endRowIndex: 0,
					endColumnIndex: 54,
				},
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign [Invalid] to Integer.',
					startRowIndex: 0,
					startColumnIndex: 40,
					endRowIndex: 0,
					endColumnIndex: 55,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 29,
						endRowIndex: 0,
						endColumnIndex: 36,
					},
				},
			],
		});
	});
	it('type-property-named-as-type', () => {
		expectCheck('T = List(Integer)/ElementType');
	});
	// Der Rückgabetyp TypeOf(s$)/ValueType wird erst am Aufruf aufgelöst. Er bleibt dabei ein
	// Typwert, und der Parameter s$ darf durch das Einpacken keinen falschen Typ bekommen.
	it('deferred-type-property-is-type-value', () => {
		expectCheck(`f = (s$: Stream(Any)) => TypeOf(s$)/ValueType
a$ = create$(Integer 1)
x: Integer = f(a$)
complete(a$)`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign TypeOf(Integer) to Integer.',
					startRowIndex: 2,
					startColumnIndex: 0,
					endRowIndex: 2,
					endColumnIndex: 18,
				},
			],
		});
	});
	// Stream(Text) ist ein Typwert mit dem Feld ValueType. map über ein Tupel solcher Typwerte
	// liest es je Position, das Ergebnis ist also das Tupel der beiden Werttypen - weder
	// Never noch Any. Geprüft wird wie oben über die Zuweisung an Integer. Der Parameter muss
	// value heißen, weil map ihn so deklariert, und hält hier einen Typ. Ohne Warnung geht es mit
	// einem Alias: (Value = value) => Value/ValueType.
	it('map-over-stream-types-reads-value-type-per-position', () => {
		expectCheck('x: Integer = [Stream(Text) Stream(Integer)].map((value) => value/ValueType)', {
			errors: [
				{
					code: ErrorCode.namingCase,
					message: "'value' is a type and should start with an uppercase letter.",
					startRowIndex: 0,
					startColumnIndex: 49,
					endRowIndex: 0,
					endColumnIndex: 54,
				},
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [TypeOf(Text) TypeOf(Integer)] to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 75,
				},
			],
		});
	});
	// Rückgabetyp-Fehler in einer einzeiligen Funktion mit deklariertem Rückgabetyp Integer.
	function integerReturnTypeMismatch(type: string, startColumnIndex: number, endColumnIndex: number, declaredColumnIndex: number): CompilerError {
		return {
			code: ErrorCode.returnTypeMismatch,
			message: `Return type mismatch.\nCan not assign ${type} to Integer.`,
			startRowIndex: 0,
			startColumnIndex: startColumnIndex,
			endRowIndex: 0,
			endColumnIndex: endColumnIndex,
			relatedInformation: {
				message: 'Declared as Integer here.',
				startRowIndex: 0,
				startColumnIndex: declaredColumnIndex,
				endRowIndex: 0,
				endColumnIndex: declaredColumnIndex + 7,
			},
		};
	}
	// map über ein Tupel wertet den Callback je Position aus, mit dem Element und seinem Index.
	it('map-over-tuple-passes-element-and-index-per-position', () => {
		expectCheck('x: Integer = [Integer Text].map((value index) => [value index])', {
			errors: [
				{
					code: ErrorCode.namingCase,
					message: "'value' is a type and should start with an uppercase letter.",
					startRowIndex: 0,
					startColumnIndex: 33,
					endRowIndex: 0,
					endColumnIndex: 38,
				},
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [[TypeOf(Integer) 1] [TypeOf(Text) 2]] to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 63,
				},
			],
		});
	});
	it('map-over-tuple-parameter-maps-per-position', () => {
		expectCheck('f = (t: [Integer Text]) :> Integer => t.map((value) => [value])', {
			errors: [integerReturnTypeMismatch('[[Integer] [Text]]', 38, 63, 27)],
		});
	});
	it('map-over-tuple-parameter-passes-index-per-position', () => {
		expectCheck('f = (t: [Integer Text]) :> Integer => t.map((value index) => index)', {
			errors: [integerReturnTypeMismatch('[1 2]', 38, 67, 27)],
		});
	});
	it('map-over-tuple-of-streams-reads-value-type-per-position', () => {
		expectCheck('f = (a$: Stream(Integer) b$: Stream(Text)) :> Integer => [a$ b$].map((value) => TypeOf(value)/ValueType)', {
			errors: [integerReturnTypeMismatch('[TypeOf(Integer) TypeOf(Text)]', 57, 104, 46)],
		});
	});
	// Empty bleibt Empty, das Tupel wird je Position abgebildet.
	it('map-over-tuple-or-empty-maps-per-position', () => {
		expectCheck('f = (t: Or([] [Integer Text])) :> Integer => t.map((value) => [value])', {
			errors: [
				{
					...integerReturnTypeMismatch('', 45, 70, 34),
					message: 'Return type mismatch.\nCan not assign Empty to Integer.\nCan not assign [[Integer] [Text]] to Integer.',
				},
			],
		});
	});
	// Gegenprobe: eine List hat keine Positionen, jedes Element bekommt denselben Typ.
	// Ohne Kenntnis der Quelle kann das Ergebnis auch leer sein.
	it('map-over-unknown-source-may-be-empty', () => {
		expectCheck('f = (s: Any) :> Integer => s.map((value) => [value])', {
			errors: [
				{
					...integerReturnTypeMismatch('', 27, 52, 16),
					message: 'Return type mismatch.\nCan not assign Empty to Integer.\nCan not assign List([Any]) to Integer.',
				},
			],
		});
	});
	// Im Rumpf hat ein Rest-Parameter seinen deklarierten Typ, wie jeder andere Parameter.
	it('rest-parameter-has-declared-type-in-body', () => {
		expectCheck('f = (...xs: Or([] List(Integer))) :> Integer => xs', {
			errors: [
				{
					...integerReturnTypeMismatch('', 48, 50, 37),
					message: 'Return type mismatch.\nCan not assign Empty to Integer.\nCan not assign List(Integer) to Integer.',
				},
			],
		});
	});
	it('map-over-list-keeps-one-element-type', () => {
		expectCheck('f = (t: List(Integer)) :> Integer => t.map((value) => [value])', {
			errors: [integerReturnTypeMismatch('List([Integer])', 37, 62, 26)],
		});
	});
	// Bug: Über eine List steht der Index nicht fest, er bleibt ungebunden und fällt auf seinen
	// deklarierten Typ PositiveInteger zurück (siehe mapElementType). Stattdessen ergibt
	// (value index) => index List(Empty). Damit scheitert in yugioh auch toGameCards:
	// firstGameCardId.add(index).subtract(1) im Callback wird zu Rational.
	it('map-over-list-index-falls-back-to-declared-type', () => {
		expectCheck(`f = (xs: List(Text)) :> List(PositiveInteger) =>
	xs.map((value index) => index)`);
	});
	// Über eine unmögliche Quelle ist auch das Ergebnis unmöglich und passt damit überall.
	it('map-over-never-is-never', () => {
		expectCheck('f = (n: And(Integer Text)) :> Integer => n.map((value) => value)');
	});
	// Ein nicht leeres Dictionary bleibt nicht leer, jeder Wert bekommt denselben Typ.
	it('map-dictionary-keeps-dictionary', () => {
		expectCheck('f = (d: Dictionary(Integer)) :> Integer => d.mapDictionary((value) => [value])', {
			errors: [integerReturnTypeMismatch('Dictionary([Integer])', 43, 78, 32)],
		});
	});
	it('map-dictionary-result-fits-non-empty-dictionary', () => {
		expectCheck('f = (d: Dictionary(Integer)) :> Dictionary(Text) => d.mapDictionary((value) => §§(value)§)');
	});
	// Bei bekannten Feldern wird jedes Feld einzeln abgebildet, mit seinem Namen als Schlüssel.
	it('map-dictionary-over-fields-passes-value-and-key-per-field', () => {
		expectCheck('f = (d: [a: Integer b: Text]) :> Integer => d.mapDictionary((value key) => [value key])', {
			errors: [integerReturnTypeMismatch('[\n  a: [Integer §a§]\n  b: [Text §b§]\n]', 44, 87, 33)],
		});
	});
	it('map-dictionary-or-empty-may-be-empty', () => {
		expectCheck('f = (d: Or([] Dictionary(Integer))) :> Integer => d.mapDictionary((value) => [value])', {
			errors: [
				{
					...integerReturnTypeMismatch('', 50, 85, 39),
					message: 'Return type mismatch.\nCan not assign Empty to Integer.\nCan not assign Dictionary([Integer]) to Integer.',
				},
			],
		});
	});
	// Ohne Kenntnis der Quelle ist das Ergebnis trotzdem ein Dictionary, keine List.
	it('map-dictionary-over-unknown-source-is-dictionary', () => {
		expectCheck('f = (s: Any) :> Integer => s.mapDictionary((value) => [value])', {
			errors: [
				{
					...integerReturnTypeMismatch('', 27, 62, 16),
					message: 'Return type mismatch.\nCan not assign Empty to Integer.\nCan not assign Dictionary([Any]) to Integer.',
				},
			],
		});
	});
	// Ein Schnitt aus Dictionary und Feldern bleibt ein Dictionary (jul-findings 64 in yugioh).
	it('map-dictionary-over-intersection-is-dictionary', () => {
		expectCheck('f = (d: And(Dictionary(Integer) [x: 1 y: 2])) :> Dictionary(Text) => d.mapDictionary((value) => §§(value)§)');
	});
	// combine$ liefert die Werte seiner Quellen in deren Reihenfolge, jede Position mit ihrem Typ.
	it('combine-keeps-value-type-per-position', () => {
		expectCheck('f = (a$: Stream(Text) b$: Stream(Or([] Integer)) c$: Stream(Boolean)) :> Integer => combine$(a$ b$ c$)', {
			errors: [integerReturnTypeMismatch('Stream([Text Or(Empty Integer) Boolean])', 84, 102, 73)],
		});
	});
	// Bei einer List von Streams steht die Anzahl nicht fest, jeder Wert hat den Werttyp der Streams.
	it('combine-of-stream-list-is-stream-of-value-list', () => {
		expectCheck('f = (s: List(Stream(Integer))) :> Integer => combine$(...s)', {
			errors: [integerReturnTypeMismatch('Stream(List(Integer))', 45, 59, 34)],
		});
	});
	// Ohne Quellen enden alle Quellen von Anfang an, der Stream ist also endlich.
	it('combine-without-sources-is-finite-stream-of-empty', () => {
		expectCheck('f = () :> Integer => combine$()', {
			errors: [integerReturnTypeMismatch('FiniteStream(Empty)', 21, 31, 10)],
		});
	});
	// Der Rumpf wird einmal gegen die Union der Elemente geprüft, nicht je Position: ein Fehler
	// darin erscheint genau einmal.
	it('map-over-tuple-reports-body-error-once', () => {
		expectCheck('f = (t: [Integer Text]) => t.map((value) => add(value 1))', {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'args'\n  Can not assign Text to Integer.\n  Can not assign Text to [\n    numerator: Integer\n    denominator: NonZeroInteger\n  ].",
					startRowIndex: 0,
					startColumnIndex: 48,
					endRowIndex: 0,
					endColumnIndex: 53,
				},
			],
		});
	});
	// Gegenprobe: ein Callback, der kein Literal ist, hat einen festen Rückgabetyp.
	it('map-over-tuple-with-callback-parameter-keeps-its-return-type', () => {
		expectCheck('f = (t: [Integer Text] cb: (value: Or(Integer Text)) :> Text) :> Integer => t.map(cb)', {
			errors: [integerReturnTypeMismatch('[Text Text]', 76, 85, 65)],
		});
	});
	// Eine Funktion als Argument bleibt ein Funktionswert und wird nicht zum Prädikat.
	it('type-of-parameter-keeps-function-type', () => {
		expectCheck(`typeOfValue = (value: Any) :> TypeOf(value) => value
f = (x: Integer) => x
b: (x: Integer) :> Integer = typeOfValue(f)
s: Stream((x: Integer) :> Integer) = completed$(f)`);
	});
	//#endregion generische Rückgabetypen
	//#region FiniteStream
	// Die Definition in der zweiten Zeile, im Rumpf von f, passt nicht zu ihrem Typ.
	const streamDefinitionMismatch = (code: string, valueType: string, targetType: string): CompilerError => ({
		code: ErrorCode.definitionTypeMismatch,
		message: `Definition type mismatch.\nCan not assign ${valueType} to ${targetType}.`,
		startRowIndex: 1,
		startColumnIndex: 1,
		endRowIndex: 1,
		endColumnIndex: code.split('\n')[1]!.length,
	});
	// Nicht endende Streams kommen als Parameter herein: geliehen, also ohne Pflicht, sie zu beenden.
	it('stream-is-not-assignable-to-finite-stream', () => {
		const code = `f = (source$: Stream(Integer)) =>
	s: FiniteStream(Integer) = source$
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream(Integer)', 'FiniteStream(Integer)')],
		});
	});
	it('completed-is-finite', () => {
		expectCheck('s: FiniteStream(Integer) = completed$(1)');
	});
	// Der Timeout ist Pflicht, deshalb endet ein Request in jedem Fall.
	it('http-request-is-finite', () => {
		expectCheck('s: FiniteStream(Or([] Text Error)) = httpTextRequest$(§u§ §get§ 1f)');
	});
	// Liefert einmal und endet: kein Leak, also auch keine Warnung.
	it('delay-is-finite', () => {
		expectCheck('s: FiniteStream(Or([] Integer)) = delay$(1f 5)');
	});
	it('interval-is-not-finite', () => {
		const code = `f = () =>
	s: FiniteStream(Integer) = interval$(1f)
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream(Or(0 PositiveInteger))', 'FiniteStream(Integer)')],
		});
	});
	it('interval-with-count-is-finite', () => {
		expectCheck('s: FiniteStream(Integer) = interval$(1f 3)');
	});
	// Mit 0 endet der Stream sofort.
	it('interval-with-count-0-is-finite', () => {
		expectCheck('s: FiniteStream(Integer) = interval$(1f 0)');
	});
	it('map-of-finite-stream-is-finite', () => {
		expectCheck('s: FiniteStream(Integer) = completed$(1).map$((value) => 2)');
	});
	it('map-of-stream-is-not-finite', () => {
		const code = `f = (source$: Stream(Float)) =>
	s: FiniteStream(Integer) = source$.map$((value) => 2)
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream(2)', 'FiniteStream(Integer)')],
		});
	});
	// take$ und takeUntil$ enden, auch wenn ihre Quelle weiterläuft.
	it('take-is-finite', () => {
		expectCheck(`f = (source$: Stream(Float)) =>
	s: FiniteStream(Float) = source$.take$(1)
	s`);
	});
	it('take-until-is-finite', () => {
		expectCheck(`f = (source$: Stream(Float) notifier$: Stream(Any)) =>
	s: FiniteStream(Float) = source$.takeUntil$(notifier$)
	s`);
	});
	it('combine-of-finite-streams-is-finite', () => {
		expectCheck('s: FiniteStream([Integer Text]) = combine$(completed$(1) completed$(§a§))');
	});
	it('combine-with-a-stream-is-not-finite', () => {
		const code = `f = (source$: Stream(Float)) =>
	s: FiniteStream([Integer Float]) = combine$(completed$(1) source$)
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream([1 Float])', 'FiniteStream([Integer Float])')],
		});
	});
	it('flat-map-of-finite-source-and-finite-inner-is-finite', () => {
		expectCheck('s: FiniteStream(Integer) = completed$(1).flatMergeMap$((value) => completed$(2))');
	});
	it('flat-map-with-stream-inner-is-not-finite', () => {
		const code = `f = () =>
	s: FiniteStream(Integer) = completed$(1).flatMergeMap$((value) => interval$(1f))
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream(Or(0 PositiveInteger))', 'FiniteStream(Integer)')],
		});
	});
	it('flat-switch-map-of-stream-source-is-not-finite', () => {
		const code = `f = (source$: Stream(Float)) =>
	s: FiniteStream(Integer) = source$.flatSwitchMap$((value) => completed$(2))
	s`;
		expectCheck(code, {
			errors: [streamDefinitionMismatch(code, 'Stream(2)', 'FiniteStream(Integer)')],
		});
	});
	// Eine Union aus Streams wird zu einem Stream zusammengefasst, endlich nur, wenn jeder Choice
	// endlich ist.
	it('union-of-finite-stream-and-stream-is-not-finite', () => {
		expectCheck(`f = (s: Or(FiniteStream(Integer) Stream(Text))) =>
	t: FiniteStream(Any) = s
	t`, {
			errors: [{
				code: ErrorCode.definitionTypeMismatch,
				message: 'Definition type mismatch.\nCan not assign Stream(Or(Integer Text)) to FiniteStream(Any).',
				startRowIndex: 1,
				startColumnIndex: 1,
				endRowIndex: 1,
				endColumnIndex: 25,
			}],
		});
	});
	//#endregion FiniteStream
	//#region Lebensdauer von Streams
	const streamNeverCompleted = (
		name: string | undefined,
		rowIndex: number,
		startColumnIndex: number,
		endColumnIndex: number,
	): CompilerError => ({
		code: ErrorCode.streamNeverCompleted,
		message: name
			? `Stream '${name}' is never completed. Call complete on it or return it.`
			: 'Stream is never completed. Assign it to a name and call complete on it, or return it.',
		startRowIndex: rowIndex,
		startColumnIndex: startColumnIndex,
		endRowIndex: rowIndex,
		endColumnIndex: endColumnIndex,
	});
	// Auch auf oberster Ebene: Ob ein ewiger Stream gewollt ist, sagt nur der Autor.
	it('stream-without-complete-warns', () => {
		expectCheck('seconds$ = interval$(1f)', {
			errors: [streamNeverCompleted('seconds$', 0, 11, 24)],
		});
	});
	it('complete-ends-stream', () => {
		expectCheck(`seconds$ = interval$(1f)
complete(seconds$)`);
	});
	it('complete-as-method-ends-stream', () => {
		expectCheck(`seconds$ = interval$(1f)
seconds$.complete()`);
	});
	// Ob der Callback je läuft, ist nicht beweisbar. Gesucht wird fehlende Absicht.
	it('complete-in-callback-ends-stream', () => {
		expectCheck(`seconds$ = interval$(1f)
stop = () => seconds$.complete()`);
	});
	// Das Ende gilt für den ganzen Stream, schon an der Definition.
	it('completed-stream-is-finite', () => {
		expectCheck(`result$ = create$(Integer 1)
result$.complete()
r: FiniteStream(Integer) = result$`);
	});
	// Mit der Rückgabe geht die Pflicht an den Aufrufer.
	it('returned-stream-does-not-warn', () => {
		expectCheck('clock$ = (ms: Float) => interval$(ms)');
	});
	it('stream-returned-by-name-does-not-warn', () => {
		expectCheck(`f = () =>
	seconds$ = interval$(1f)
	seconds$`);
	});
	it('stream-passed-on-in-dictionary-does-not-warn', () => {
		expectCheck(`f = () =>
	seconds$ = interval$(1f)
	[source$ = seconds$]`);
	});
	// Ein Argument ist nur geliehen, die Pflicht bleibt beim Erzeuger.
	it('stream-passed-as-argument-warns', () => {
		expectCheck(`g = (s$: Stream(Integer)) => []
f = () =>
	seconds$ = interval$(1f)
	g(seconds$)`, {
			errors: [streamNeverCompleted('seconds$', 2, 12, 25)],
		});
	});
	it('stream-without-name-warns', () => {
		expectCheck('interval$(1f).subscribe((value) => [])', {
			errors: [streamNeverCompleted(undefined, 0, 0, 13)],
		});
	});
	// take$ endet, meldet sich aber nur ab: die Quelle läuft weiter.
	it('take-does-not-end-its-source', () => {
		expectCheck('f = () => interval$(1f).take$(1)', {
			errors: [streamNeverCompleted(undefined, 0, 10, 23)],
		});
	});
	// Ableitungen deckt die Warnung an der Quelle mit ab.
	it('derived-stream-does-not-warn-again', () => {
		expectCheck(`seconds$ = interval$(1f)
text$ = seconds$.map$((value) => 1)`, {
			errors: [streamNeverCompleted('seconds$', 0, 11, 24)],
		});
	});
	// Die Abmeldung über takeUntil$ geht auf einen geliehenen Stream und erzeugt keine Pflicht.
	it('borrowed-stream-does-not-warn', () => {
		expectCheck(`f = (text$: Stream(Text) until$: Stream(Any)) =>
	text$.takeUntil$(until$).subscribe((value) => [])`);
	});
	//#endregion Lebensdauer von Streams
	//#region #ignore
	const ignoreCommentWarning = (code: ErrorCode, message: string, rowIndex: number, endColumnIndex: number): CompilerError => ({
		code: code,
		message: message,
		startRowIndex: rowIndex,
		startColumnIndex: 0,
		endRowIndex: rowIndex,
		endColumnIndex: endColumnIndex,
	});
	it('ignore-comment-suppresses-warning-in-next-line', () => {
		expectCheck(`#ignore JUL2800 lebt mit der App
seconds$ = interval$(1f)`);
	});
	// Wie bei #region: # direkt gefolgt vom Wort ist eine Anweisung, mit Leerzeichen ist es Text.
	it('comment-with-space-is-no-ignore-comment', () => {
		expectCheck(`# ignore JUL2800
seconds$ = interval$(1f)`, {
			errors: [streamNeverCompleted('seconds$', 1, 11, 24)],
		});
	});
	// Maßgeblich ist, wo die Warnung beginnt, nicht wie weit der Ausdruck reicht.
	it('ignore-comment-covers-multiline-expression', () => {
		expectCheck(`#ignore JUL2800
seconds$ = interval$(
	1f
)`);
	});
	it('ignore-comment-skips-comments-and-empty-lines', () => {
		expectCheck(`#ignore JUL2800

# Sekunden seit dem Start
seconds$ = interval$(1f)`);
	});
	it('ignore-comment-in-function-body', () => {
		expectCheck(`f = () =>
	#ignore JUL2800
	seconds$ = interval$(1f)
	seconds$.subscribe((value) => [])`);
	});
	// Nur die nächste Zeile: eine Warnung weiter unten bleibt stehen.
	it('ignore-comment-does-not-reach-further-lines', () => {
		expectCheck(`#ignore JUL2800
first$ = interval$(1f)
second$ = interval$(1f)`, {
			errors: [streamNeverCompleted('second$', 2, 10, 23)],
		});
	});
	it('ignore-comment-with-other-code-suppresses-nothing', () => {
		expectCheck(`#ignore JUL2600
seconds$ = interval$(1f)`, {
			errors: [
				streamNeverCompleted('seconds$', 1, 11, 24),
				ignoreCommentWarning(ErrorCode.unusedIgnoreComment, 'This #ignore comment suppresses nothing: the next line has no warning or hint JUL2600.', 0, 15),
			],
		});
	});
	it('unused-ignore-comment-warns', () => {
		expectCheck(`#ignore JUL2800
x = 1`, {
			errors: [
				ignoreCommentWarning(ErrorCode.unusedIgnoreComment, 'This #ignore comment suppresses nothing: the next line has no warning or hint JUL2800.', 0, 15),
			],
		});
	});
	it('ignore-comment-without-code-warns', () => {
		expectCheck(`#ignore
x = 1`, {
			errors: [
				ignoreCommentWarning(ErrorCode.invalidIgnoreComment, '#ignore needs the code of a warning or hint, e.g. #ignore JUL2800.', 0, 7),
			],
		});
	});
	// Fehler lassen sich nicht unterdrücken, sonst würde kaputter Code gebaut.
	it('ignore-comment-can-not-suppress-error', () => {
		expectCheck(`#ignore JUL3201
a`, {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'a' is not defined.",
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 1,
				},
				ignoreCommentWarning(ErrorCode.invalidIgnoreComment, 'JUL3201 is an error and can not be suppressed.', 0, 15),
			],
		});
	});
	it('ignore-comment-with-unknown-code-warns', () => {
		expectCheck(`#ignore JUL9999
x = 1`, {
			errors: [
				ignoreCommentWarning(ErrorCode.invalidIgnoreComment, 'JUL9999 is not a known code.', 0, 15),
			],
		});
	});
	const unknownDirective = (directive: string, rowIndex: number, startColumnIndex: number, endColumnIndex: number): CompilerError => ({
		code: ErrorCode.unknownDirective,
		message: `Unknown directive '#${directive}'. Known directives are #region, #endregion, #ignore and #TODO. For a comment, write a space after #.`,
		startRowIndex: rowIndex,
		startColumnIndex: startColumnIndex,
		endRowIndex: rowIndex,
		endColumnIndex: endColumnIndex,
	});
	// Ein Tippfehler in einer Anweisung soll nicht still als Kommentar durchgehen.
	it('unknown-directive-warns', () => {
		expectCheck(`#ignroe JUL2800
x = 1`, {
			errors: [unknownDirective('ignroe', 0, 0, 15)],
		});
	});
	it('unknown-directive-in-function-body-warns', () => {
		expectCheck(`f = () =>
	#note
	1`, {
			errors: [unknownDirective('note', 1, 1, 6)],
		});
	});
	const commentDiagnostic = (code: ErrorCode, message: string, rowIndex: number, startColumnIndex: number, endColumnIndex: number): CompilerError => ({
		code: code,
		message: message,
		startRowIndex: rowIndex,
		startColumnIndex: startColumnIndex,
		endRowIndex: rowIndex,
		endColumnIndex: endColumnIndex,
	});
	const todoSpellingMessage = 'Write TODO comments as #TODO, without a space after # and in uppercase.';
	// #TODO ist eine bekannte Anweisung ohne eigene Meldung, sichtbar über die Färbung.
	it('todo-comment-reports-nothing', () => {
		expectCheck(`#TODO Fehlerbehandlung
x = 1`);
	});
	it('todo-comment-in-function-body-reports-nothing', () => {
		expectCheck(`f = () =>
	#TODO? zusammenfassen
	1`);
	});
	// Genau eine Schreibweise, damit sich alle offenen Punkte finden lassen.
	it('todo-with-space-warns', () => {
		expectCheck(`# TODO Fehlerbehandlung
x = 1`, {
			errors: [commentDiagnostic(ErrorCode.todoSpelling, todoSpellingMessage, 0, 0, 23)],
		});
	});
	it('todo-in-lowercase-warns', () => {
		expectCheck(`#todo Fehlerbehandlung
x = 1`, {
			errors: [commentDiagnostic(ErrorCode.todoSpelling, todoSpellingMessage, 0, 0, 22)],
		});
	});
	it('todo-in-the-middle-of-a-comment-does-not-warn', () => {
		expectCheck(`# hier fehlt ein TODO
x = 1`);
	});
	// Ein TODO sagt nichts über die folgende Definition aus.
	it('todo-comment-is-not-a-description', () => {
		const parsed = parseCode(`#TODO später
x = 1`, 'dummy.jul');
		expect(parsed.syntax.symbols['x']?.description).to.equal(undefined);
	});
	it('known-directives-and-comments-do-not-warn', () => {
		expectCheck(`#region Werte
# gewöhnlicher Kommentar
#
x = 1
#endregion Werte`);
	});
	// Der Kommentar ist eine Anweisung an den Checker, keine Beschreibung der Definition.
	it('ignore-comment-is-not-a-description', () => {
		const parsed = parseCode(`# Zustand der Seite
#ignore JUL2800
page$ = create$(Integer 1)`, 'dummy.jul');
		expect(parsed.syntax.symbols['page$']?.description).to.equal(' Zustand der Seite');
	});
	//#endregion #ignore
	//#region dereference
	// Ein Feld, das der Dictionary-Typ nicht hat, ist ein Fehler und nicht Any.
	// Der stille Rückfall auf Any schaltet in getTypeError alle Folgeprüfungen ab,
	// ein einziger blinder Ausdruck macht damit die ganze Kette darunter blind.
	// Der Fehler sitzt auf dem Schlüssel, wie beim Destructuring.
	it('unknown-dictionary-field', () => {
		expectCheck(`d = [a = 1]
d/b`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 3,
					"endRowIndex": 1,
					"message": "Failed to dereference field 'b' in type [a: 1]",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Gegenprobe: ein vorhandenes Feld darf nicht melden.
	it('known-dictionary-field', () => {
		expectCheck(`d = [a = 1]
d/a`);
	});
	// Gegenprobe: bei Any kann der Checker nicht wissen, ob es das Feld gibt.
	// "weiß ich nicht" darf nicht zu "gibt es nicht" werden.
	it('dictionary-field-on-unknown-type', () => {
		expectCheck(`f = (d: Any) => d/b`);
	});
	// Ein Record ist geschlossen, jedes Feld, das er nicht nennt, ist Empty. Hat nur ein Teil der
	// Glieder einer Union das Feld, tragen die übrigen Empty bei.
	it('field-of-some-union-records-is-optional', () => {
		expectResolvedReturnType(`f = (e: Or([type: §a§ x: Integer] [type: §b§ y: Text])) => e/x`, 'Or(Integer Empty)');
	});
	it('field-of-some-union-records-can-be-returned-as-optional', () => {
		expectCheck(`f = (e: Or([type: §a§ x: Integer] [type: §b§ y: Text])) :> Or([] Integer) => e/x`);
	});
	// Das Empty der übrigen Glieder geht nicht verloren.
	it('field-of-some-union-records-is-not-the-field-type', () => {
		expectErrorCodes(`f = (e: Or([type: §a§ x: Integer] [type: §b§ y: Text])) :> Integer => e/x`, [ErrorCode.returnTypeMismatch]);
	});
	// Ist ein Glied selbst eine Union von Records (über einen Alias), gilt dasselbe für deren Glieder.
	it('field-of-some-nested-union-records-is-optional', () => {
		expectCheck(`A = Or([type: §a§ x: Integer] [type: §b§ y: Text])
B = Or([type: §c§ z: Text] [type: §d§ w: Text])
f = (e: Or(A B)) :> Or([] Integer) => e/x`);
	});
	// Hat kein Glied das Feld, bleibt es ein Fehler wie beim einzelnen Record: ein Tippfehler.
	it('field-of-no-union-record-is-an-error', () => {
		expectCheck(`f = (e: Or([type: §a§ x: Integer] [type: §b§ y: Text])) => e/z`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'z' in type Or(\n  [\n    type: §a§\n    x: Integer\n  ]\n  [\n    type: §b§\n    y: Text\n  ]\n)",
					startRowIndex: 0,
					startColumnIndex: 61,
					endRowIndex: 0,
					endColumnIndex: 62,
				},
			],
		});
	});
	// Keiner der beiden Choices hat das Feld 'b': Empty liefert bei JEDEM Feldnamen vakuos
	// Empty zurück (dereferenceNameFromObject, case 'empty'), [a: Integer] hat 'b' nicht.
	// dereferenceNameFromObject's 'or'-Fall muss deshalb prüfen, ob ALLE Choices das Feld
	// haben, statt nur die erfolgreichen herauszufiltern und zu vereinigen - sonst
	// verschluckt der vakuose Erfolg von Empty den echten Fehler von [a: Integer]
	// (Fund: yugioh game-logic.jul:2194, targets: Or([] SelectInputTargets), targets/gameCardId
	// - SelectInputTargets hat nur gameCardIds, nicht gameCardId).
	it('unknown-field-on-union-with-empty-choice', () => {
		expectCheck(`f = (d: Or([] [a: Integer])) => d/b`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'b' in type Or(Empty [a: Integer])",
					startRowIndex: 0,
					startColumnIndex: 34,
					endRowIndex: 0,
					endColumnIndex: 35,
				},
			],
		});
	});
	// Fund: yugioh game-logic.jul, combinationFn = ?(mode) [§and§] => all [§or§] => exists:
	// der Callback bei einer Union von Funktionen bekam keinen erwarteten Parametertyp (Any).
	it('callback-param-type-when-calling-union-of-functions', () => {
		expectCheck(`f = (values: List([a: Integer]) mode: Or(§and§ §or§)) =>
	fn = ?(mode)
		[§and§] => all
		[§or§] => exists
	values.fn((value) => value/b)`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'b' in type [a: Integer]",
					startRowIndex: 4,
					startColumnIndex: 28,
					endRowIndex: 4,
					endColumnIndex: 29,
				},
			],
		});
	});
	// Fund: yugioh game-logic.jul, ?(conditions) [List(Any)] => conditions.all((condition = value) => ...):
	// nach dem Match auf einen Zweig verlor der Callback den Elementtyp (Any).
	it('callback-param-type-after-match-on-list', () => {
		expectCheck(`f = (values: Or([] List([a: Integer]))) =>
	?(values)
		[List([a: Integer])] => values.exists((value) => value/b)
	false`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'b' in type [a: Integer]",
					startRowIndex: 2,
					startColumnIndex: 57,
					endRowIndex: 2,
					endColumnIndex: 58,
				},
			],
		});
	});
	// Verengung eines Parameters (siehe docs/verengung-und-platzhalter.md): Das Nachschlagen im
	// verengten Typ meldet ein fehlendes Feld bzw. einen Index wie ohne Verengung.
	it('field-on-narrowed-dictionary-parameter-is-checked', () => {
		expectCheck(`f = (d: Or(Integer [x: Integer])) =>
	?(d)
		[[x: Integer]] => d/y
	0`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'y' in type [x: Integer]",
					startRowIndex: 2,
					startColumnIndex: 22,
					endRowIndex: 2,
					endColumnIndex: 23,
				},
			],
		});
	});
	it('field-on-narrowed-list-parameter-is-checked', () => {
		expectCheck(`f = (l: Or([] List(Integer))) =>
	?(l)
		[List(Integer)] => l/foo
	0`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'foo' in type List(Integer). A field name needs a Dictionary.",
					startRowIndex: 2,
					startColumnIndex: 23,
					endRowIndex: 2,
					endColumnIndex: 26,
				},
			],
		});
	});
	it('element-field-on-narrowed-list-parameter-is-checked', () => {
		expectCheck(`f = (l: Or([] List([n: Integer]))) =>
	?(l)
		[List([n: Integer])] => l/1/m
	0`, {
			errors: [
				{
					code: ErrorCode.dereferenceFailed,
					message: "Failed to dereference field 'm' in type [n: Integer]",
					startRowIndex: 2,
					startColumnIndex: 30,
					endRowIndex: 2,
					endColumnIndex: 31,
				},
			],
		});
	});
	// Gegenproben, die ein Umbau der Verengung nicht brechen darf.
	it('narrowed-field-path-of-parameter-is-usable', () => {
		expectCheck(`f = (d: [x: Or([] Integer)]) =>
	?(d/x)
		[Integer] => d/x.add(1)
	0`);
	});
	it('return-type-stays-concrete-through-narrowed-parameter', () => {
		expectCheck(`g = (a: List(Any)) => a
f = (l: Or([] List(Integer))) =>
	?(l)
		[List(Integer)] =>
			r: Text = g(l)
	0`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign List(Integer) to Text.",
					startRowIndex: 4,
					startColumnIndex: 3,
					endRowIndex: 4,
					endColumnIndex: 17,
				},
			],
		});
	});
	// Ein And mit Platzhalter in einer Signatur (der Rückgabetyp von range) ist keine Verengung.
	it('and-with-placeholder-in-signature-is-not-resolved', () => {
		expectCheck(`f = (n: Integer) =>
	a: Or([] List(PositiveInteger)) = range(1 n)`);
		expectCheck(`f = (n: Integer) =>
	a: Or([] List(PositiveInteger)) = range(0 n)`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign List(Or(0 GreaterInteger(0))) to Or(Empty List(PositiveInteger)).\n  Can not assign List(Or(0 GreaterInteger(0))) to List(PositiveInteger).\n    Can not assign 0 to GreaterInteger(0).",
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 45,
				},
			],
		});
	});
	// Der geschriebene Rückgabetyp nennt einen Wert, der erst zur Laufzeit feststeht (add(a 1) mit dem
	// Parameter a). Ob add(a 2) darin liegt, ist nicht beweisbar, aber auch nicht widerlegt: keine Meldung.
	it('return-type-with-bound-of-unknown-value-is-not-rejected', () => {
		expectCheck(`f = (a: Integer) :> GreaterInteger(add(a 1)) => add(a 2)`);
	});
	// Spread eines Dictionary-Typs (Dictionary(X)) in ein Dictionary-Literal: Fund beim Verfolgen von
	// yugioh cards: Any. Das Ergebnis war Any, der Wert hat aber den Typ Dictionary(X).
	it('spread-of-dictionary-type-into-dictionary-literal', () => {
		expectCheck(`g = (d: Dictionary(Integer)) =>
	r: Boolean = [...d]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign Dictionary(Integer) to Boolean.",
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 20,
				},
			],
		});
	});
	it('spread-of-two-dictionary-types-merges-element-types', () => {
		expectCheck(`g = (d: Dictionary(Integer) e: Dictionary(Text)) =>
	r: Boolean = [...d ...e]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign Dictionary(Or(Integer Text)) to Boolean.",
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 25,
				},
			],
		});
	});
	it('spread-of-dictionary-type-with-additional-field', () => {
		expectCheck(`g = (d: Dictionary(Integer)) =>
	r: Boolean = [...d x = 1]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign Dictionary(Integer) to Boolean.",
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 26,
				},
			],
		});
	});
	// Nach dem Verengen eines Feldes ist d ein Schnitt aus Dictionary und unvollständigem Record, den
	// die Normalisierung nicht zusammenfassen kann. Die Operationen verteilen sich über die Operanden
	// (distributeOverChoices), vorher war mapDictionary eine List und der Spread Any.
	it('map-dictionary-over-narrowed-dictionary-maps-each-operand', () => {
		expectResolvedReturnType(`g = (d: Dictionary(Or(Integer Text))) =>
	?(d/x)
		[Integer] => d.mapDictionary((value) => [value])
		() => []`, 'Or(And(Dictionary([Or(Integer Text)]) [x: [Integer]]) Empty)');
	});
	it('spread-of-narrowed-dictionary-spreads-each-operand', () => {
		expectResolvedReturnType(`g = (d: Dictionary(Or(Integer Text))) =>
	?(d/x)
		[Integer] => [...d z = 3]
		() => []`, 'Or(\n  And(\n    Dictionary(Or(Integer Text))\n    [\n      x: Integer\n      z: 3\n    ]\n  )\n  Empty\n)');
	});
	// Spread eines Schnitts aus Dictionary und Feldern: war Any (jul-findings 64 in yugioh).
	it('spread-of-intersection-with-dictionary-type', () => {
		expectResolvedReturnType('g = (d: And(Dictionary(Integer) [x: 1 y: 2])) => [...d z = 3]', '[\n  x: 1\n  y: 2\n  z: 3\n]');
	});
	// Ein vollständiger Record ist geschlossen, der Schnitt mit Dictionary(X) ist der Record selbst,
	// jedes Feld mit X geschnitten. Wie And(List(Integer) [1 2]) => [1 2].
	it('intersection-of-dictionary-type-and-record-is-record', () => {
		expectResolvedReturnType('g = (d: And(Dictionary(Integer) [x: 1 y: 2])) => d', '[\n  x: 1\n  y: 2\n]');
	});
	// Spread von Or([] Dictionary(X)): der Dictionary-Zweig ging verloren, der Typ war nur Empty.
	it('spread-of-optional-dictionary-type-keeps-both-cases', () => {
		expectCheck(`g = (d: Or([] Dictionary(Integer))) =>
	r: Boolean = [...d]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign Empty to Boolean.\nCan not assign Dictionary(Integer) to Boolean.",
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 20,
				},
			],
		});
	});
	// Ein Stream, der im Rumpf beendet wird (complete), ist ein FiniteStream. Der Wertetyp eines
	// generischen Parameters muss dabei erhalten bleiben und am Aufruf konkret werden.
	it('completed-stream-keeps-generic-value-type', () => {
		expectCheck(`f = (s$: Stream(Any)) =>
	t$ = s$
	t$.complete()
	t$
g = (x$: Stream(Text)) =>
	r: Boolean = f(x$)`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: "Definition type mismatch.\nCan not assign FiniteStream(Text) to Boolean.",
					startRowIndex: 5,
					startColumnIndex: 1,
					endRowIndex: 5,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Ein fehlendes Feld sah bisher identisch aus wie ein vorhandenes Feld vom Typ
	// Empty ("Can not assign Empty to Text."), weil ein fehlendes Feld intern durch
	// Empty ersetzt wurde. Das verschleiert beim Suchen, ob ein Feld wirklich fehlt oder
	// ob sein Wert tatsächlich Empty ist - deshalb eine eigene, eindeutige Meldung.
	// KEINE zusätzliche Elaboration (anders als bei falschen Feldwerten): fehlt ein Feld,
	// gibt es keinen Feld-Ausdruck, auf den man präziser zeigen könnte, als es die
	// Hauptmeldung schon tut (dieselbe Literal-Klammer) - eine zweite CompilerError mit
	// identischem Text an fast derselben Position wäre reine Verdopplung, besonders
	// sichtbar seit dem Rust-Code-Frame (C2): zwei fast gleiche mehrzeilige Frames statt
	// einem. Fund: docs/error-message-elaboration.md, Session 2026-09-10.
	it('missing-dictionary-field-has-distinct-message', () => {
		expectCheck(`T = [a: Integer b: Text]
x: T = [a = 1]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [a: 1] to T.\n  Missing field \'b\'.',
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 14,
				},
			],
		});
	});
	// Gegenprobe: ein tatsächlich vorhandenes Empty-Feld bleibt bei der bisherigen
	// Meldung - der Unterschied ist nur, ob das Feld überhaupt geschrieben wurde. Eine
	// Diagnose, Position am Feldwert [] (TypeScript/Rust/Elm-Vorbild, Session 2026-09-10).
	it('present-empty-dictionary-field-keeps-assignment-message', () => {
		expectCheck(`T = [a: Integer b: Text]
x: T = [a = 1 b = []]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nInvalid value for field \'b\'\n  Can not assign Empty to Text.',
					startRowIndex: 1,
					startColumnIndex: 18,
					endRowIndex: 1,
					endColumnIndex: 20,
				},
			],
		});
	});
	// Wie present-empty-dictionary-field-keeps-assignment-message, aber Ziel ist ein
	// generisches Dictionary(T) statt eines dictionaryLiteral mit benannten Feldern -
	// der Abstieg geht hier durch ZWEI Ebenen (Eintrag "bad", darin Feld "a") bis zum
	// tatsächlichen Wert §wrong§.
	it('generic-dictionary-target-elaborates-per-entry', () => {
		expectCheck(`T = [a: Integer]
x: Dictionary(T) = [
	bad = [a = §wrong§]
]`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nInvalid value for field \'bad\'\n  Can not assign [a: §wrong§] to T.\n    Invalid value for field \'a\'\n      Can not assign §wrong§ to Integer.',
					startRowIndex: 2,
					startColumnIndex: 12,
					endRowIndex: 2,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Auch über einen Alias: ein Pflichtfeld muss dastehen, sein Typ ändert daran nichts. Darf es
	// fehlen, schreibt der Typ b?: X.
	it('field-with-or-empty-type-cannot-be-omitted-via-alias', () => {
		expectErrorCodes(`T = [a: Integer b: Or([] Text)]
x: T = [a = 1]`, [ErrorCode.definitionTypeMismatch]);
	});
	// Ein aliasierter Callback-Parameter ("item = value") referenziert sich im Rumpf
	// über eine ParameterReference mit dem LOKALEN Namen ("item"). Deren Auflösung
	// (getParameterUpperBound, früher dereferenceParameterTypeFromFunctionRef) suchte bisher per Name in ParamsType,
	// wo der Parameter aber unter dem QUELLNAMEN ("value") steht - bei einem Alias
	// liefen beide auseinander und der Typ fiel still auf Any zurück. Fund/Ursache
	// eines falschen returnTypeMismatch bei draw() in yugioh/game-logic.jul.
	it('map-callback-parameter-infers-element-type-through-alias', () => {
		expectCheck(`T = [a: Integer]
f = (values: List(T)) :> Text =>
	newValues = values.map(
		(item = value) => item
	)
	newValues`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign List(T) to Text.',
					startRowIndex: 5,
					startColumnIndex: 1,
					endRowIndex: 5,
					endColumnIndex: 10,
					relatedInformation: {
						message: 'Declared as Text here.',
						startRowIndex: 1,
						startColumnIndex: 25,
						endRowIndex: 1,
						endColumnIndex: 29,
					},
				},
			],
		});
	});
	// Aufgeschobener Zugriff: beim Prüfen von f ist d noch ein Platzhalter, der Zugriff
	// bleibt als Knoten stehen und wird erst am Aufruf aufgelöst. Ein bekanntes Feld
	// muss dabei seinen genauen Typ behalten.
	it('deferred-dictionary-field-keeps-exact-type', () => {
		expectCheck(`f = (d: [a: Integer b: Text]) => d/b
y: Text = f([a = 1 b = §x§])`);
	});
	// Gegenprobe zum vorigen: aufgelöst wird gegen den Argumenttyp, das Ergebnis ist
	// also das Textliteral und nicht die Vereinigung aller Felder.
	it('deferred-dictionary-field-is-not-union-of-all-fields', () => {
		expectCheck(`f = (d: [a: Integer b: Text]) => d/b
y: Integer = f([a = 1 b = §x§])`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 31,
					"endRowIndex": 1,
					"message": "Definition type mismatch.\nCan not assign §x§ to Integer.",
					"startColumnIndex": 0,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Die Länge eines Tuples ist bekannt, ein Zugriff dahinter also nachweisbar falsch.
	// Indizes sind 1-basiert.
	it('index-out-of-tuple-range', () => {
		expectCheck(`a = [1 2]
a/5`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 3,
					"endRowIndex": 1,
					"message": "Failed to dereference index 5 in type [1 2]",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Gegenprobe: eine List hat keine bekannte Länge, dort ist kein Index zu weit.
	it('index-on-list', () => {
		expectCheck(`f = (x: List(Integer)) => x/5`);
	});
	// Ohne bekannte Länge ist die Position aber auch nicht beweisbar vorhanden: eine
	// List kann ein einziges Element haben, Empty gehört also in den Typ.
	it('index-on-list-may-be-empty', () => {
		expectCheck(`f = (x: List(Integer)) => x/5
y: Integer = f([1 2])`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 21,
					"endRowIndex": 1,
					"message": "Definition type mismatch.\nCan not assign Empty to Integer.",
					"startColumnIndex": 0,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Eine positionale Kollektion trägt keine benannten Felder. Der Name kann dort nicht
	// danebenliegen, er passt gar nicht zur Art der Quelle - beweisbar falsch, nicht unbekannt.
	// Die Meldung nennt die Anforderung des Zugriffs, nicht die Beschaffenheit der Quelle:
	// sonst bräuchte jede Quellart eine eigene Variante.
	it('field-name-on-positional-collection', () => {
		expectCheck(`a = [1 5]
a/name`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 6,
					"endRowIndex": 1,
					"message": "Failed to dereference field 'name' in type [1 5]. A field name needs a Dictionary.",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Gegenstück: ein Dictionary hat keine Positionen.
	it('index-on-dictionary', () => {
		expectCheck(`dict = [key = 5]
dict/1`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 6,
					"endRowIndex": 1,
					"message": "Failed to dereference index 1 in type [key: 5]. An index needs a List.",
					"startColumnIndex": 5,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Ein Primitive trägt weder Felder noch Positionen - dieselben beiden Meldungen greifen,
	// ohne dass der Typ in ihnen vorkommt.
	it('field-name-on-primitive', () => {
		expectCheck(`n = 5
n/name`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 6,
					"endRowIndex": 1,
					"message": "Failed to dereference field 'name' in type 5. A field name needs a Dictionary.",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	it('index-on-primitive', () => {
		expectCheck(`n = 5
n/1`, {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 3,
					"endRowIndex": 1,
					"message": "Failed to dereference index 1 in type 5. An index needs a List.",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	//#endregion dereference
	//#region Zugriffstypen
	// getElement deklariert seinen Rückgabetyp über ElementAt, die Präzision hängt also
	// nicht mehr am Funktionsnamen. Von der genauesten Lage zur unbestimmtesten sortiert.
	// Ein Literal-Index in ein Tuple kennt seine Position exakt: Text, nicht die
	// Vereinigung aller Positionen und kein Empty.
	it('get-element-literal-index-in-tuple', () => {
		expectCheck(`x: Text = [1 §a§].getElement(2)`);
	});
	// Ein Literal-Index hinter dem Ende eines bekannten Tuples trifft nachweisbar
	// nichts. getElement meldet das nicht (ein berechneter Index darf danebenliegen),
	// liefert aber Empty statt der Vereinigung aller Positionen.
	it('get-element-index-out-of-tuple-range-is-empty', () => {
		expectCheck(`x: [] = [1 §a§].getElement(5)`);
	});
	// Bug: add über zwei PositiveInteger bleibt PositiveInteger, add(...).subtract(1) fiel
	// aber auf Integer zurück, obwohl p + i - 1 mindestens 1 ist. Der Typ verlor die
	// untere Schranke bei subtract (yugioh: firstGameCardId.add(index).subtract(1) brauchte
	// deshalb ein assume auf GameCardId).
	it('subtract-keeps-lower-bound-of-added-positives', () => {
		expectCheck(`f = (p: PositiveInteger i: PositiveInteger) =>
	x: PositiveInteger = p.add(i).subtract(1)
	x`);
	});
	// Gegenprobe: ohne Obergrenze des Subtrahenden kann die Differenz beliebig klein werden.
	it('subtract-without-upper-bound-of-subtrahend-is-integer', () => {
		expectCheck(`f = (p: PositiveInteger i: PositiveInteger) =>
	y: PositiveInteger = p.subtract(i)
	y`, {
			errors: [{
				code: ErrorCode.definitionTypeMismatch,
				message: 'Definition type mismatch.\nCan not assign Integer to GreaterInteger(0).',
				startRowIndex: 1,
				startColumnIndex: 1,
				endRowIndex: 1,
				endColumnIndex: 35,
			}],
		});
	});
	// Eine Obergrenze des Minuenden und eine Untergrenze des Subtrahenden ergeben eine Obergrenze.
	it('subtract-keeps-upper-bound', () => {
		expectCheck(`f = (a: LessInteger(10) b: PositiveInteger) =>
	x: LessInteger(10) = a.subtract(b)
	x`);
	});
	// Jeder Choice eines Union-Index ist ein eigener Zugriff. Trifft jeder von ihnen
	// eine vorhandene Position, gehört kein Empty ins Ergebnis. Der Index muss dafür
	// als Variable mit Union-Typ ankommen — ein Literal-Argument wäre schon verengt.
	it('get-element-union-index-in-tuple-range', () => {
		expectCheck(`f = (index: Or(1 2)) =>
	values: [Integer Text] = [1 §a§]
	element: Or(Integer Text) = values.getElement(index)
	element`);
	});
	// Gegenprobe: liegt ein Choice daneben, steuert er Empty bei.
	it('get-element-union-index-partly-out-of-range', () => {
		expectCheck(`f = (index: Or(2 5)) =>
	values: [Integer Text] = [1 §a§]
	element: Or([] Text) = values.getElement(index)
	element`);
	});
	// Ohne Literal-Index steht die Position nicht fest: Vereinigung aller Positionen,
	// dazu Empty, weil der Index danebenliegen kann.
	it('get-element-non-literal-index', () => {
		expectCheck(`f = (values: [Integer Text] index: PositiveInteger) => values.getElement(index)
y: Or([] Integer Text) = f([1 §a§] 1)`);
	});
	// Kann die Quelle selbst empty sein, bleibt Empty im Ergebnis.
	it('get-element-on-possibly-empty-list', () => {
		expectCheck(`f = (values: Or([] List(Integer))) => values.getElement(1)
y: Or([] Integer) = f([1])`);
	});
	// ElementAt faltet den Zugriff schon in der Typposition.
	it('element-at-in-type-position', () => {
		expectCheck(`x: ElementAt([Integer Text] 2) = §a§`);
	});
	// Dieselbe Präzision steht Nutzercode offen: ein eigener Wrapper kann den genauen
	// Rückgabetyp deklarieren, statt ihn an getElement zu binden.
	it('element-at-in-user-function', () => {
		expectCheck(`second = (values: List(Any)) :> ElementAt(TypeOf(values) 2) => values.getElement(2)
y: Text = [1 §a§].second()`);
	});
	// Ein Spread im Literal setzt die Folgen schon heute genau zusammen ([...a ...b] auf
	// zwei Tupeln ergibt deren Aneinanderreihung). Diese Faltung ist von einer
	// Deklaration aus aber nicht erreichbar - Concat gibt ihr einen Namen.
	it('concat-in-type-position', () => {
		expectCheck(`x: Concat([Integer Text] [Boolean]) = [1 §a§ true]`);
	});
	// Der eigentliche Fund: über die Funktionsgrenze geht die Zusammensetzung verloren.
	// Der Rumpf wird einmal mit den deklarierten Parametertypen inferiert, hier also zu
	// List(Any); nur ein deklarierter Rückgabetyp aus aufschiebbaren Konstruktoren wird
	// je Aufruf neu aufgelöst.
	it('concat-in-user-function', () => {
		expectCheck(`myConcat = (a: List(Any) b: List(Any)) :> Concat(TypeOf(a) TypeOf(b)) => [...a ...b]
y: [Integer Text Boolean] = myConcat([1 §a§] [true])`);
	});
	// Gegenprobe: bei Listen steht die Länge nicht fest, also bleibt nur eine List -
	// aber eine nicht-leere, denn beide Teile sind es.
	it('concat-of-lists-keeps-element-types', () => {
		expectCheck(`f = (a: List(Integer) b: List(Text)) :> Concat(TypeOf(a) TypeOf(b)) => [...a ...b]
y: List(Or(Integer Text)) = f([1] [§a§])`);
	});
	// Ohne Annotation: Spread im Rumpf faltet heute eager mit resolvePlaceholders auf den
	// deklarierten Parametertyp (List(Any)), statt wie am Aufrufort mit
	// dereferenceArgumentTypesNested die konkreten Argumenttypen einzusetzen - die
	// Tuple-Arität geht verloren, obwohl Concat sie mit Annotation exakt berechnet
	// (siehe concat-in-user-function). Red test für
	// docs/generic-types-through-function-body.md.
	it('concat-in-user-function-without-annotation', () => {
		expectCheck(`myConcat = (a: List(Any) b: List(Any)) => [...a ...b]
y: [Integer Text Boolean] = myConcat([1 §a§] [true])`);
	});
	//#endregion Zugriffstypen
	//#region Aufruf
	// Infix-Aufruf: das prefixArgument wird zum 1. Argument.
	it('prefix-function-call', () => {
		expectCheck('4.log()');
	});
	// Ein Wert, der keine Funktion ist, kann nicht aufgerufen werden. Heute liefert
	// getParamsType dafür Any, damit ist auch die Argumentprüfung wirkungslos und der
	// Fehler bleibt still. Die Meldung folgt dem Muster von branchIsNotFunction.
	// Der Fehler sitzt auf dem aufgerufenen Ausdruck, nicht auf dem ganzen Aufruf.
	it('call-of-non-function', () => {
		expectCheck(`a = 1
a(1)`, {
			errors: [
				{
					"code": ErrorCode.valueIsNotFunction,
					"endColumnIndex": 1,
					"endRowIndex": 1,
					"message": "Expected a function to call.\nCan not assign 1 to Any :> Any.",
					"startColumnIndex": 0,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Gegenprobe: der Aufruf einer Funktion darf nicht melden.
	it('call-of-function', () => {
		expectCheck(`a = (x: Integer) => x
a(1)`);
	});
	// Gegenprobe: bei Any kann der Checker nicht wissen, ob der Wert aufrufbar ist.
	it('call-of-unknown-type', () => {
		expectCheck(`f = (a: Any) => a(1)`);
	});
	// Argumente werden auch dann geprüft, wenn der Aufruf selbst ungültig ist —
	// sie sind eigene Ausdrücke mit eigenen Fehlern.
	it('call-of-non-function-still-checks-arguments', () => {
		expectCheck(`g = (x: Text) => x
a = 1
a(g(5))`, {
			errors: [
				{
					"code": ErrorCode.valueIsNotFunction,
					"endColumnIndex": 1,
					"endRowIndex": 2,
					"message": "Expected a function to call.\nCan not assign 1 to Any :> Any.",
					"startColumnIndex": 0,
					"startRowIndex": 2,
				},
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 5,
					"endRowIndex": 2,
					"message": "Argument type mismatch.\nInvalid value for parameter 'x'\n  Can not assign 5 to Text.",
					"startColumnIndex": 4,
					"startRowIndex": 2,
				},
			],
		});
	});
	//#endregion Aufruf
	//#region Callback-Parametertypen
	// Kontravarianz an der Parameterposition: der Callback muss alles annehmen, was der
	// Aufrufer ihm übergibt. Fordert er PositiveInteger, wo Integer durchgereicht wird,
	// bleibt die 0 (und jede negative Zahl) unversorgt.
	// Beschriftet wird der TYP des Parameters, nicht ein Wert: hier steht die Signatur des
	// Callbacks zur Prüfung, kein Argument, das an 'value' übergeben würde.
	it('callback-parameter-type-narrower-than-declared', () => {
		expectCheck(`f = (callback: (value: Integer) :> Any) => callback(1)
f((value: PositiveInteger) => value)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 35,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid type for parameter 'value'\n    Can not assign Integer to GreaterInteger(0).",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Gegenprobe: fordert der Callback weniger, als der Aufrufer zusichert, ist alles gut.
	it('callback-parameter-type-wider-than-declared', () => {
		expectCheck(`f = (callback: (value: PositiveInteger) :> Any) => callback(1)
f((value: Integer) => value)`);
	});
	// Bug: anders als bei einem Parameter (siehe callback-parameter-type-narrower-
	// than-declared, "Invalid value for parameter 'value'") bekommt der Rückgabetyp
	// keine eigene Beschriftung - der Leser sieht nur "Can not assign 0 to Text." unter
	// 'callback' und muss selbst erschliessen, dass damit der Rückgabewert gemeint ist.
	it('callback-return-type-mismatch-names-the-return-value', () => {
		expectCheck(`f = (callback: (value: Integer) :> Text) => callback(1)
f((value: Integer) => 0)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid return value\n    Can not assign 0 to Text.",
					startColumnIndex: 2,
					startRowIndex: 1,
					endColumnIndex: 23,
					endRowIndex: 1,
				},
			],
		});
	});
	// Bug: Nennt der Callback-Rückgabetyp einen Typparameter der Funktion (`:> T`), bleibt er am
	// Aufruf ungeprüft. Mit festem Rückgabetyp (`:> Integer`) meldet der Checker den Text, hier
	// wird der Verweis auf T nicht aufgelöst und der Rückgabewert nirgends verglichen.
	it('callback-return-type-from-type-parameter-is-checked', () => {
		expectCheck(`f = (T: Type callback: (accumulator: T) :> T) :> T => 0
f(Integer (accumulator) => §text§)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid return value\n    Can not assign §text§ to Integer.",
					startColumnIndex: 10,
					startRowIndex: 1,
					endColumnIndex: 33,
					endRowIndex: 1,
				},
			],
		});
	});
	// Gegenprobe: liefert der Callback den Typ aus dem Typparameter, passt er.
	it('callback-return-type-from-type-parameter-accepts-matching-value', () => {
		expectCheck(`f = (T: Type callback: (accumulator: T) :> T) :> T => 0
f(Integer (accumulator) => 1)`);
	});
	// Derselbe Fall über einen generischen Elementtyp: aggregate reicht die Elemente von
	// [0 1 2] durch, der Callback fordert aber PositiveInteger - die 0 passt nicht.
	it('callback-parameter-type-narrower-than-passed-element', () => {
		expectCheck(`aggregate(
	[0 1 2]
	Integer
	0
	(accumulator value: PositiveInteger) => value
)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 46,
					"endRowIndex": 4,
					"message": "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid type for parameter 'value'\n    Can not assign 0 to GreaterInteger(0).",
					"startColumnIndex": 1,
					"startRowIndex": 4,
				},
			],
		});
	});
	// Gegenprobe: fordert der Callback nur Integer, passt jedes Element.
	it('callback-parameter-type-wide-enough', () => {
		expectCheck(`aggregate(
	[0 1 2]
	Integer
	0
	(accumulator value: Integer) => value
)`);
	});
	//#region aggregate: Typ des Akkumulators
	// Der Akkumulatortyp ist ein Parameter von aggregate. Startwert und Rückgabewert des
	// Callbacks müssen ihn erfüllen, der Callback bekommt ihn als Typ seines Akkumulators.
	it('aggregate-accumulator-type-checks-callback-return', () => {
		expectCheck(`aggregate([1 2 3] Integer 0 (accumulator value) => §text§)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid return value\n    Can not assign §text§ to Integer.",
					startColumnIndex: 28,
					startRowIndex: 0,
					endColumnIndex: 57,
					endRowIndex: 0,
				},
			],
		});
	});
	it('aggregate-accumulator-type-checks-initial-value', () => {
		expectCheck(`aggregate([1 2 3] Integer §x§ (accumulator value) => accumulator)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'initialValue'\n  Can not assign §x§ to Integer.",
					startColumnIndex: 26,
					startRowIndex: 0,
					endColumnIndex: 29,
					endRowIndex: 0,
				},
			],
		});
	});
	// Gegenprobe: passt alles zum Akkumulatortyp, gibt es keinen Fehler.
	it('aggregate-accumulator-type-accepts-matching-callback', () => {
		expectCheck(`aggregate([1 2 3] Integer 0 (accumulator value) => accumulator.add(value))`);
	});
	// Das Ergebnis hat den Akkumulatortyp, auch wenn values leer sein kann.
	it('aggregate-result-has-accumulator-type', () => {
		expectCheck(`f = (values: Or([] List(Integer))) =>
	result: Integer = aggregate(values Integer 0 (accumulator value) => accumulator.add(value))
	result`);
	});
	//#endregion aggregate: Typ des Akkumulators
	//#endregion Callback-Parametertypen
	//#region erwarteter Typ
	// Ein Funktionsliteral bekommt die Typen seiner untypisierten Parameter aus dem erwarteten
	// Typ der Stelle, an der es steht - nicht nur als direktes Argument eines Aufrufs. Der Rumpf
	// wird dann gegen diesen Typ geprüft: x ist Integer, der Rückgabewert also kein Text.
	// Die erwarteten Meldungen entsprechen denen mit ausgeschriebenem (x: Integer).
	it('expected-type-definition-type-guard', () => {
		expectCheck('f: (x: Integer) :> Text = (x) => x', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 34,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nInvalid return value\n  Can not assign Integer to Text.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('expected-type-dictionary-field-behind-type-guard', () => {
		expectCheck('h: [cb: (x: Integer) :> Text] = [cb = (x) => x]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 46,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nCan not assign [cb: (x: Integer) -> Integer] to [cb: (x: Integer) :> Text].\n  Invalid value for field 'cb'\n    Invalid return value\n      Can not assign Integer to Text.",
					"startColumnIndex": 38,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('expected-type-dictionary-argument', () => {
		expectCheck(`g = (o: [cb: (x: Integer) :> Text]) => o
g([cb = (x) => x])`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 16,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'o'\n  Can not assign [cb: (x: Integer) -> TypeOf(x)] to [cb: (x: Integer) :> Text].\n    Invalid value for field 'cb'\n      Invalid return value\n        Can not assign Integer to Text.",
					"startColumnIndex": 8,
					"startRowIndex": 1,
				},
			],
		});
	});
	it('expected-type-list-element', () => {
		expectCheck('l: List((x: Integer) :> Text) = [(x) => x]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 41,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nInvalid return value\n  Can not assign Integer to Text.",
					"startColumnIndex": 33,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Bei List(X) verlangt jede Position dasselbe, ein Spread davor ändert daran nichts.
	it('expected-type-list-element-after-spread', () => {
		expectCheck(`others: List((x: Integer) :> Text) = [(x: Integer) => §a§]
l: List((x: Integer) :> Text) = [...others (x) => x]`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 51,
					"endRowIndex": 1,
					"message": "Definition type mismatch.\nCan not assign List(Or((x: Integer) :> Text (x: Integer) -> Integer)) to List((x: Integer) :> Text).\n  Invalid return value\n    Can not assign Integer to Text.",
					"startColumnIndex": 43,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Hinter einem Spread ist die Position unbekannt, das Argument landet aber in jedem Fall
	// im Rest-Parameter, wenn der Spread erst dort beginnt.
	it('expected-type-rest-argument-after-spread', () => {
		expectCheck(`g = (...cbs: List((x: Integer) :> Text)) => cbs
others: List((x: Integer) :> Text) = [(x: Integer) => §a§]
g(...others (x) => x)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 20,
					"endRowIndex": 2,
					"message": "Argument type mismatch.\nInvalid value for parameter 'cbs'\n  Can not assign List(Or((x: Integer) :> Text (x: Integer) -> Integer)) to List((x: Integer) :> Text).\n    Invalid return value\n      Can not assign Integer to Text.",
					"startColumnIndex": 12,
					"startRowIndex": 2,
				},
			],
		});
	});
	// Das benannte Argument bekommt den erwarteten Typ seines Parameters.
	it('expected-type-named-argument', () => {
		expectCheck(`g = (a: Integer cb: (x: Integer) :> Text) => a
g(a = 1 cb = (x) => x)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 21,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'cb'\n  Invalid return value\n    Can not assign Integer to Text.",
					"startColumnIndex": 13,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Das Präfix-Argument ist das erste Argument, es erwartet den ersten Parameter.
	it('expected-type-prefix-argument', () => {
		expectCheck(`g = (o: [cb: (v: Integer) :> Text]) => o
x = [cb = (v) => v].g()`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 18,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'o'\n  Can not assign [cb: (v: Integer) -> Integer] to [cb: (v: Integer) :> Text].\n    Invalid value for field 'cb'\n      Invalid return value\n        Can not assign Integer to Text.",
					"startColumnIndex": 10,
					"startRowIndex": 1,
				},
			],
		});
	});
	it('expected-type-declared-return-type', () => {
		expectCheck(`k = ()
	:>
		(x: Integer) :> Text
	=>
		(x) => x`, {
			errors: [
				{
					"code": ErrorCode.returnTypeMismatch,
					"endColumnIndex": 10,
					"endRowIndex": 4,
					"message": "Return type mismatch.\nInvalid return value\n  Can not assign Integer to Text.",
					"relatedInformation": {
						"endColumnIndex": 22,
						"endRowIndex": 2,
						"message": "Declared as (x: Integer) :> Text here.",
						"startColumnIndex": 2,
						"startRowIndex": 2,
					},
					"startColumnIndex": 2,
					"startRowIndex": 4,
				},
			],
		});
	});
	it('expected-type-nested-dictionary', () => {
		expectCheck('h: [outer: [cb: (x: Integer) :> Text]] = [outer = [cb = (x) => x]]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 64,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nCan not assign [outer: [cb: (x: Integer) -> Integer]] to [outer: [cb: (x: Integer) :> Text]].\n  Invalid value for field 'outer'\n    Can not assign [cb: (x: Integer) -> Integer] to [cb: (x: Integer) :> Text].\n      Invalid value for field 'cb'\n        Invalid return value\n          Can not assign Integer to Text.",
					"startColumnIndex": 56,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Ein Platzhalter auf einen Parameter der umgebenden Funktion bleibt im erwarteten Typ
	// stehen und wird erst beim Prüfen über dessen Deklaration aufgelöst.
	it('expected-type-placeholder-of-enclosing-function', () => {
		expectCheck(`f = (values: List(Integer)) =>
	h: [cb: (x: TypeOf(values)/ElementType) :> Text] = [cb = (x) => x]
	h`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 66,
					"endRowIndex": 1,
					"message": "Definition type mismatch.\nCan not assign [cb: (x: Integer) -> Integer] to [cb: (x: Integer) :> Text].\n  Invalid value for field 'cb'\n    Invalid return value\n      Can not assign Integer to Text.",
					"startColumnIndex": 58,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Aus einer Union zählen nur die Zweige, die ein Funktionsliteral aufnehmen können.
	it('expected-type-optional-callback-argument', () => {
		expectCheck(`g = (cb: Or([] (x: Integer) :> Text)) => 1
g((x) => x)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 10,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nInvalid value for parameter 'cb'\n  Can not assign (x: Integer) -> TypeOf(x) to Or(Empty (x: Integer) :> Text).\n    Invalid return value\n      Can not assign Integer to Text.",
					"startColumnIndex": 2,
					"startRowIndex": 1,
				},
			],
		});
	});
	it('expected-type-optional-callback-type-guard', () => {
		expectCheck('f: Or([] (x: Integer) :> Text) = (x) => x', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 41,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nCan not assign (x: Integer) -> Integer to Or(Empty (x: Integer) :> Text).\n  Invalid return value\n    Can not assign Integer to Text.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Die schon geschriebenen Felder des Literals sortieren die Zweige aus: kind = §a§
	// passt nur zum ersten, cb erwartet also (x: Integer) :> Text. Markiert wird deshalb cb.
	it('expected-type-discriminated-union', () => {
		expectCheck('h: Or([kind: §a§ cb: (x: Integer) :> Text] [kind: §b§ cb: (x: Text) :> Text]) = [kind = §a§ cb = (x) => x]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 105,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nInvalid value for field 'cb'\n  Invalid return value\n    Can not assign Integer to Text.\nInvalid value for field 'kind'\n  Can not assign §a§ to §b§.\nInvalid value for field 'cb'\n  Invalid type for parameter 'x'\n    Can not assign Text to Integer.",
					"startColumnIndex": 97,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Ein Zweig, der ein im Literal fehlendes Feld verlangt, fällt weg: species fehlt, also
	// erwartet cb (v: Integer) :> Text. Markiert wird deshalb cb.
	it('expected-type-union-branch-with-missing-field', () => {
		expectCheck('x: Or([name: Text age: Integer cb: (v: Integer) :> Text] [name: Text species: Text cb: (v: Text) :> Text]) = [name = §Ada§ age = 36 cb = (v) => v]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 145,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nInvalid value for field 'cb'\n  Invalid return value\n    Can not assign Integer to Text.\nUnexpected field 'age'.\nMissing field 'species'.\nInvalid value for field 'cb'\n  Invalid type for parameter 'v'\n    Can not assign Text to Integer.",
					"startColumnIndex": 137,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gegenprobe: ein Feld, das fehlen darf (?), lässt beide Zweige stehen - es bleiben also zwei
	// Funktionszweige und v ohne Typ.
	it('expected-type-union-branch-with-optional-field-stays', () => {
		expectCheck('x: Or([name: Text age?: Integer cb: (v: Integer) :> Text] [name: Text species?: Text cb: (v: Text) :> Text]) = [name = §Ada§ cb = (v) => v]');
	});
	// Gegenprobe: ohne erwarteten Typ bleibt ein untypisierter Parameter Any.
	it('expected-type-absent-leaves-parameter-untyped', () => {
		expectCheck('f = (x) => x');
	});
	// Gegenprobe: ein passender Rumpf bleibt ohne Meldung.
	it('expected-type-matching-body', () => {
		expectCheck('f: (x: Integer) :> Integer = (x) => x');
	});
	// Gegenprobe: ein geschriebener Parametertyp geht dem erwarteten vor, gemeldet wird die
	// Kontravarianz.
	it('expected-type-written-parameter-type-wins', () => {
		expectCheck('f: (x: Integer) :> Text = (x: Text) => x', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 40,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nInvalid type for parameter 'x'\n  Can not assign Integer to Text.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gegenprobe: bleiben nach dem Aussortieren mehrere Funktionszweige, gibt es keinen
	// erwarteten Parametertyp, x bleibt Any.
	it('expected-type-several-function-branches-leave-parameter-untyped', () => {
		expectCheck(`g = (cb: Or((x: Integer) :> Text (x: Text) :> Text)) => 1
g((x) => x)`);
	});
	//#endregion erwarteter Typ
	//#region verworfene Werte
	// Ein längerer Wert ist zulässig - ein Typ nennt Anforderungen, kein vollständiges
	// Bild. Die 2 steht aber im Quelltext und kommt nirgends an. Gemeldet wird der
	// überzählige Ausdruck selbst, damit der Leser sieht, was er löschen kann.
	it('call-surplus-argument-is-discarded', () => {
		expectCheck(`f = (a: Integer) => a
f(1 2)`, {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 5,
					"endRowIndex": 1,
					"message": "This value is discarded. Expected 1 argument, got 2.",
					"startColumnIndex": 4,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Ein Parameter mit Funktionstyp (Callback) verwirft überzählige Argumente genauso wie
	// eine direkt definierte Funktion.
	it('call-surplus-argument-of-function-typed-parameter-is-discarded', () => {
		expectCheck(`g = (callback: (a: Integer) ~> Integer) => callback(1 2)`, {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 55,
					"endRowIndex": 0,
					"message": "This value is discarded. Expected 1 argument, got 2.",
					"startColumnIndex": 54,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Jeder überzählige Ausdruck ist einzeln löschbar und wird einzeln gemeldet.
	it('every-surplus-argument-is-reported', () => {
		expectCheck(`f = (a: Integer) => a
f(1 2 3)`, {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 5,
					"endRowIndex": 1,
					"message": "This value is discarded. Expected 1 argument, got 3.",
					"startColumnIndex": 4,
					"startRowIndex": 1,
				},
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 7,
					"endRowIndex": 1,
					"message": "This value is discarded. Expected 1 argument, got 3.",
					"startColumnIndex": 6,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Ein Spread verschiebt die Zuordnung unbekannt weit: welcher Wert überzählig wäre,
	// steht nicht im Quelltext, und zu löschen gäbe es nichts.
	it('spread-argument-is-not-discarded', () => {
		expectCheck(`values = [1 2 3]
f = (a: Integer) => a
f(...values)`);
	});
	// War CHECKER-AUDIT.md #6: eine reine Spread-Argumentliste (kein Feld/Element daneben)
	// parst zu 'object' statt zu 'list' (ParseUnknownObjectLiteral - Liste oder
	// Dictionary, je nach Typ der Quelle), und case 'object' löste das nie auf, sondern
	// gab immer Any zurück. Fix: Auflösung wie in case 'list' über getSpreadElementTypes.
	it('spread-argument-is-not-type-checked', () => {
		expectCheck(`values = [§x§]
f = (a: Integer) => a
f(...values)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'a\'\n  Can not assign §x§ to Integer.',
					startRowIndex: 2,
					startColumnIndex: 0,
					endRowIndex: 2,
					endColumnIndex: 12,
				},
			],
		});
	});
	// Gegenstück zu spread-argument-is-not-type-checked: eine reine Spread-Argumentliste
	// kann laut ParseUnknownObjectLiteral auch ein Dictionary werden. case 'object' meldet
	// denselben Typfehler wie derselbe Wert direkt geschrieben (f(a = §x§)), nicht nur case 'list'.
	// Ein Dictionary-Spread in der Argumentliste ist zusätzlich nicht zulässig (spreadArgumentNotList).
	it('dictionary-spread-argument-is-an-error', () => {
		expectCheck(`namedArgs = [a = §x§]
f = (a: Integer) => a
f(...namedArgs)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'a\'\n  Can not assign §x§ to Integer.',
					startRowIndex: 2,
					startColumnIndex: 0,
					endRowIndex: 2,
					endColumnIndex: 15,
				},
				{
					code: ErrorCode.spreadArgumentNotList,
					message: 'A spread in the argument list must be a list.',
					startRowIndex: 2,
					startColumnIndex: 2,
					endRowIndex: 2,
					endColumnIndex: 14,
				},
			],
		});
	});
	// Der Spread einer Union verteilt sich über ihre Choices: jede Choice ergibt ein eigenes
	// Dictionary mit den zusätzlichen Feldern. Die Zuweisung an Empty macht den Typ sichtbar.
	it('dictionary-spread-of-union-distributes-over-choices', () => {
		expectCheck(`f = (s: Or([a: Integer] [b: Text])) =>
	x: Empty = [...s c = 1]
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [\n  a: Integer\n  c: 1\n] to Empty.\nCan not assign [\n  b: Text\n  c: 1\n] to Empty.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Empty trägt beim Spread keine Felder bei. Aus Or([] [a: Integer]) werden [c: 1] und
	// [a: Integer c: 1]. Beide bleiben, denn ein Record mit weiterem Feld ist kein Teil des Records
	// ohne dieses Feld.
	it('dictionary-spread-of-possibly-empty-value', () => {
		expectCheck(`f = (s: Or([] [a: Integer])) =>
	x: Empty = [...s c = 1]
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [c: 1] to Empty.\nCan not assign [\n  a: Integer\n  c: 1\n] to Empty.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Der Empfänger ist das erste Argument, der Spread beginnt dahinter.
	it('receiver-before-spread-of-parameter', () => {
		expectCheck(`f = (a: Integer b: Text) => a
g = (xs: List(Text)) => 1.f(...xs)`);
	});
	it('receiver-before-spread-checks-spread-elements', () => {
		expectCheck(`f = (a: Integer b: Text) => a
g = (xs: List(Integer)) => 1.f(...xs)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'b\'\n  Can not assign Integer to Text.',
					startRowIndex: 1,
					startColumnIndex: 27,
					endRowIndex: 1,
					endColumnIndex: 37,
				},
			],
		});
	});
	it('receiver-before-spread-checks-receiver', () => {
		expectCheck(`f = (a: Integer b: Text) => a
g = (xs: List(Text)) => §x§.f(...xs)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'a\'\n  Can not assign §x§ to Integer.',
					startRowIndex: 1,
					startColumnIndex: 24,
					endRowIndex: 1,
					endColumnIndex: 27,
				},
			],
		});
	});
	// Nach dem Verengen über ein Feld ist x ein unvollständiges Dictionary: bekannt ist nur b, die
	// übrigen Felder kann x trotzdem haben. Das Ergebnis des Spreads bleibt unvollständig, ein
	// fehlendes c ist kein Beweis, dass es fehlt. Der erste Zweig fängt Empty mit ab, sonst könnte x
	// im Rest auch leer sein.
	it('dictionary-spread-of-incomplete-dictionary-stays-incomplete', () => {
		expectCheck(`T = [a: Integer b: Text c: Text]
x = assume([] Any)
r = ?(x/b)
	[Or([] Integer)] => 0
	() =>
		y: T = [...x a = 1]
		y`);
	});
	// Wechsel des Diskriminators per Spread: kommt der Wert aus einer Choice ohne
	// attackerId, fehlt das Feld, das die Ziel-Choice zu §attack§ verlangt.
	it('dictionary-spread-of-union-checks-each-choice', () => {
		expectCheck(`State = Or([status: []] [status: §attack§ attackerId: Integer])
f = (s: State) =>
	x: State = [...s status = §attack§]
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign [status: §attack§] to [status: Empty].\n  Invalid value for field \'status\'\n    Can not assign §attack§ to Empty.\nMissing field \'attackerId\'.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 36,
				},
			],
		});
	});
	// Eine Variable darf legitim mehr enthalten, als die Parameterliste fordert - das ist
	// die Regel der Sprache, und im Quelltext steht an dieser Stelle nichts zu löschen.
	it('variable-with-longer-tuple-is-not-discarded', () => {
		expectCheck(`v = [1 2 3]
f = (a: Integer) => a
f(...v)`);
	});
	// Die Werteliste gehört dem branching, nicht einem einzelnen branch: ein späterer
	// branch darf das zweite Element aufnehmen.
	it('branch-value-list-is-not-discarded', () => {
		expectCheck(`x = ?(1 2)
	(a: Integer) => a`);
	});
	// Der Rest-Parameter nimmt alles auf, überzählig ist damit nichts.
	it('rest-parameter-consumes-surplus', () => {
		expectCheck(`f = (...args: Or([] List(Integer))) => args
f(1 2 3)`);
	});
	// Gegenprobe: genau so viele Argumente wie Parameter meldet nicht.
	it('matching-argument-count-is-not-discarded', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
f(1 2)`);
	});
	// Dasselbe für ein Dictionary-Literal als Argumentkollektion: b kommt nirgends an,
	// weil die Parameterliste kein b hat. Gemeldet wird das ganze Feld, denn das ist
	// die Einheit, die gelöscht wird.
	it('call-surplus-named-argument-is-discarded', () => {
		expectCheck(`f = (a: Integer) => a
f(a = 1 b = 2)`, {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 13,
					"endRowIndex": 1,
					"message": "This value is discarded. There is no parameter named 'b'.",
					"startColumnIndex": 8,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Eine Zuweisung verwirft nichts: der TypeGuard prüft, er formt nicht um. Ein Tupel und ein
	// Record sind geschlossen, ein drittes Element passt deshalb nicht auf [Integer Integer] (siehe
	// longer-tuple-is-not-assignable-to-tuple-type) und ein weiteres Feld nicht auf [a: Integer].
	// Nur der Aufruf lässt überzählige Werte fallen.
	// Vgl. jul-examples/type-checking-test.jul testDictionaryLiteral3a.
	it('assignment-rejects-surplus-field', () => {
		expectCheck('x: [a: Integer] = [a = 1 b = 2]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 31,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nUnexpected field 'b'.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Auch ein weiteres Feld mit dem Wert Empty passt nicht: Zur Laufzeit legt es den Schlüssel an,
	// deepEqual unterscheidet das von einem fehlenden Feld. Typischer Fall ist ein umbenanntes oder
	// verschobenes Feld, das im Literal mit [] stehen geblieben ist (yugioh Jul-Fund 48).
	it('surplus-field-with-empty-is-rejected', () => {
		expectCheck('x: [a: Integer] = [a = 1 b = []]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 32,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nUnexpected field 'b'.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Kann das weitere Feld einen Wert haben, ist die Zuweisung nicht bewiesen sicher.
	it('surplus-field-that-may-be-non-empty-is-rejected', () => {
		expectCheck(`f = (x: [a: Integer b: Or([] Integer)]) =>
	y: [a: Integer] = x
	y`, {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 20,
					"endRowIndex": 1,
					"message": "Definition type mismatch.\nUnexpected field 'b'.",
					"startColumnIndex": 1,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Der Fall, der mit offenen Records unbemerkt blieb: x hat laut Typ nur a, der Aufruf reicht
	// aber ein b durch. Mit geschlossenen Records scheitert schon der Aufruf.
	it('optional-field-from-declared-record-is-sound', () => {
		expectCheck(`f = (x: [a: Integer]) =>
	y: [a: Integer b?: Integer] = x
	y
z = f([a = 1 b = §s§])`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 21,
					"endRowIndex": 3,
					"message": "Argument type mismatch.\nInvalid value for parameter 'x'\n  Unexpected field 'b'.",
					"startColumnIndex": 6,
					"startRowIndex": 3,
				},
			],
		});
	});
	// Ein Spread in einem Record-Typ muss ein Record sein. Any wurde bisher still ignoriert,
	// damit war [a: Integer ...Any] ein geschlossener Typ, der offen aussieht.
	it('spread-of-non-record-in-dictionary-type-is-error', () => {
		expectCheck('x: [a: Integer ...Any] = [a = 1]', {
			errors: [
				{
					"code": ErrorCode.dictionaryTypeSpreadNotRecord,
					"endColumnIndex": 21,
					"endRowIndex": 0,
					"message": "Only a record type can be spread into a record type.",
					"startColumnIndex": 18,
					"startRowIndex": 0,
				},
			],
		});
	});
	// b?: X darf im Wert fehlen, der Schlüssel ist dann nicht vorhanden (docs/backlog/stabile-objektformen.md).
	it('optional-field-may-be-omitted', () => {
		expectCheck('x: [a: Integer b?: Text] = [a = 1]');
	});
	it('optional-field-accepts-value', () => {
		expectCheck('x: [a: Integer b?: Text] = [a = 1 b = §s§]');
	});
	// Empty ist kein Text: ein vorhandenes b mit Empty passt nur auf b?: Or([] Text).
	it('optional-field-rejects-empty-value', () => {
		expectErrorCodes('x: [a: Integer b?: Text] = [a = 1 b = []]', [ErrorCode.definitionTypeMismatch]);
	});
	it('optional-field-accepts-empty-value-if-type-allows-empty', () => {
		expectCheck('x: [a: Integer b?: Or([] Text)] = [a = 1 b = []]');
	});
	// Eine Quelle, bei der b fehlen darf, passt nicht auf ein Ziel mit Pflichtfeld b.
	it('optional-field-is-not-assignable-to-required-field', () => {
		expectErrorCodes(`f = (x: [a: Integer b?: Text]) =>
	y: [a: Integer b: Text] = x
	y`, [ErrorCode.definitionTypeMismatch]);
	});
	it('required-field-is-assignable-to-optional-field', () => {
		expectCheck(`f = (x: [a: Integer b: Text]) =>
	y: [a: Integer b?: Text] = x
	y`);
	});
	// Ein optionales Feld im Ziel, das die Quelle nicht kennt, ist kein weiteres Feld mit Wert.
	it('optional-field-omitted-in-declared-source', () => {
		expectCheck(`f = (x: [a: Integer]) =>
	y: [a: Integer b?: Text] = x
	y`);
	});
	//#region strenge Prüfung: ein Pflichtfeld muss im Wert stehen, auch wenn sein Typ Empty zulässt
	it('required-field-with-empty-type-cannot-be-omitted', () => {
		expectCheck('x: [a: Integer b: Or([] Text)] = [a = 1]', {
			errors: [
				{
					"code": ErrorCode.definitionTypeMismatch,
					"endColumnIndex": 40,
					"endRowIndex": 0,
					"message": "Definition type mismatch.\nMissing field 'b'.",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('required-field-with-empty-type-accepts-empty-value', () => {
		expectCheck('x: [a: Integer b: Or([] Text)] = [a = 1 b = []]');
	});
	it('optional-field-with-empty-type-may-be-omitted', () => {
		expectCheck('x: [a: Integer b?: Or([] Text)] = [a = 1]');
	});
	// Auch eine deklarierte Quelle ohne das Feld füllt es nicht auf.
	it('required-field-with-empty-type-is-missing-in-declared-source', () => {
		expectErrorCodes(`f = (x: [a: Integer]) =>
	y: [a: Integer b: Or([] Text)] = x
	y`, [ErrorCode.definitionTypeMismatch]);
	});
	it('optional-field-source-does-not-fit-required-field-with-empty-type', () => {
		expectErrorCodes(`f = (x: [a: Integer b?: Text]) =>
	y: [a: Integer b: Or([] Text)] = x
	y`, [ErrorCode.definitionTypeMismatch]);
	});
	it('required-field-with-empty-type-fits-optional-field', () => {
		expectCheck(`f = (x: [a: Integer b: Or([] Text)]) =>
	y: [a: Integer b?: Or([] Text)] = x
	y`);
	});
	//#endregion strenge Prüfung
	// Gegenprobe: ein Feld, das die Parameterliste kennt, meldet nicht.
	it('known-named-argument-is-not-discarded', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
f(a = 1 b = 2)`);
	});
	// assume für einen Typ, den der Checker schon beweist, ist überflüssig.
	it('assume-of-proven-type-is-redundant', () => {
		expectCheck(`f = (a: Integer) => assume(a Integer)`, {
			errors: [
				{
					code: ErrorCode.redundantAssume,
					message: 'Redundant assume: the value is already known to be Integer.',
					startRowIndex: 0,
					startColumnIndex: 20,
					endRowIndex: 0,
					endColumnIndex: 37,
				},
			],
		});
	});
	it('assume-with-prefix-argument-of-proven-type-is-redundant', () => {
		expectCheck(`f = (a: Integer) => a.assume(Integer)`, {
			errors: [
				{
					code: ErrorCode.redundantAssume,
					message: 'Redundant assume: the value is already known to be Integer.',
					startRowIndex: 0,
					startColumnIndex: 20,
					endRowIndex: 0,
					endColumnIndex: 37,
				},
			],
		});
	});
	// Gegenprobe: unbewiesen ist genau der Fall, für den assume da ist. In einer Testdatei prüft
	// jul test die Behauptung.
	it('assume-of-unproven-type-is-not-redundant', () => {
		expectCheck(`f = (a: Any) => assume(a Integer)`, { filePath: 'dummy.test.jul' });
	});
	// Außerhalb von Tests prüft ein normaler Build die Behauptung nicht.
	it('assume-of-unproven-type-outside-test-file-is-unchecked', () => {
		expectCheck(`f = (a: Any) => assume(a Integer)`, {
			errors: [
				{
					code: ErrorCode.uncheckedAssume,
					message: 'Unchecked assume: outside of tests nothing checks that the value is Integer. Explain why it always holds with #ignore JUL2509.',
					startRowIndex: 0,
					startColumnIndex: 16,
					endRowIndex: 0,
					endColumnIndex: 33,
				},
			],
		});
	});
	it('assume-of-unproven-literal-outside-test-file-is-unchecked', () => {
		expectCheck(`Point = [x: Integer]
p = assume([] Point)`, {
			errors: [
				{
					code: ErrorCode.uncheckedAssume,
					message: 'Unchecked assume: outside of tests nothing checks that the value is Point. Explain why it always holds with #ignore JUL2509.',
					startRowIndex: 1,
					startColumnIndex: 4,
					endRowIndex: 1,
					endColumnIndex: 20,
				},
			],
		});
	});
	it('unchecked-assume-justified-with-ignore-comment', () => {
		expectCheck(`#ignore JUL2509 Aufrufer übergeben nur Integer
f = (a: Any) => assume(a Integer)`);
	});
	// Gegenprobe: ein genauerer Wert wird absichtlich auf Any verbreitert.
	it('assume-widening-to-any-is-not-redundant', () => {
		expectCheck(`f = (a: Integer) => assume(a Any)`);
	});
	// Gegenprobe: ein hingeschriebenes Literal wird verbreitert, um es undurchsichtig zu machen.
	it('assume-of-written-literal-is-not-redundant', () => {
		expectCheck(`x = assume(5 Integer)`);
	});
	// Weggelassene Argumente sind Empty: assume() ist assume([] []) und behauptet nichts Neues.
	it('assume-without-arguments-is-redundant', () => {
		expectCheck(`x = assume()`, {
			errors: [
				{
					code: ErrorCode.redundantAssume,
					message: 'Redundant assume: the value is already known to be Empty.',
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 12,
				},
			],
		});
	});
	// Der weggelassene Zieltyp ist Empty, 1 ist das nicht.
	it('assume-without-target-type-is-unchecked', () => {
		expectCheck(`x = assume(1)`, {
			errors: [
				{
					code: ErrorCode.uncheckedAssume,
					message: 'Unchecked assume: outside of tests nothing checks that the value is Empty. Explain why it always holds with #ignore JUL2509.',
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 13,
				},
			],
		});
	});
	it('assume-as-value', () => {
		expectCheck('f = assume', {
			errors: [
				{
					code: ErrorCode.assumeNotCalled,
					message: `'assume' can only be called directly.`,
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 10,
				},
			],
		});
	});
	it('assume-in-list', () => {
		expectCheck('x = [assume]', {
			errors: [
				{
					code: ErrorCode.assumeNotCalled,
					message: `'assume' can only be called directly.`,
					startRowIndex: 0,
					startColumnIndex: 5,
					endRowIndex: 0,
					endColumnIndex: 11,
				},
			],
		});
	});
	it('assume-direct-call-is-allowed', () => {
		expectCheck('x = assume(1 Any)');
	});
	it('assume-prefix-call-is-allowed', () => {
		expectCheck('x = 1.assume(Any)');
	});
	it('assert-direct-call-is-allowed', () => {
		expectCheck(`f = (a: Integer) =>
	assert(§positiv§ greaterInteger(a 0))
	a`);
	});
	it('assert-as-value', () => {
		expectCheck('f = assert', {
			errors: [
				{
					code: ErrorCode.assertNotCalled,
					message: `'assert' can only be called directly.`,
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 10,
				},
			],
		});
	});
	it('assert-condition-must-be-boolean', () => {
		expectErrorCodes(`f = (a: Integer) =>
	assert(§m§ a)
	a`, [ErrorCode.argumentTypeMismatch]);
	});
	it('assert-condition-always-true', () => {
		expectCheck(`f = (a: Integer) =>
	assert(§m§ equal(1 1))
	a`, {
			errors: [
				{
					code: ErrorCode.assertConditionAlwaysTrue,
					message: 'The condition of assert is always true, the assert checks nothing.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 23,
				},
			],
		});
	});
	it('assert-condition-always-false', () => {
		expectCheck(`f = (a: Integer) =>
	assert(§m§ false)
	a`, {
			errors: [
				{
					code: ErrorCode.assertConditionAlwaysFalse,
					message: 'The condition of assert is always false, the assert fails every time.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 18,
				},
			],
		});
	});
	it('assert-definition-used-only-in-assert', () => {
		expectCheck(`f = (a: Integer) =>
	doubled = multiply(a 2)
	assert(§m§ greaterInteger(doubled 0))
	a`, {
			errors: [
				{
					code: ErrorCode.usedOnlyInAssert,
					message: `'doubled' is only used in assert, but is computed even when assert is removed. Move the computation into a function called in the condition.`,
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 8,
				},
			],
		});
	});
	it('assert-definition-used-only-in-message', () => {
		expectErrorCodes(`f = (a: Integer) =>
	text = §a ist §
	assert(text greaterInteger(a 0))
	a`, [ErrorCode.usedOnlyInAssert]);
	});
	it('assert-definition-used-only-in-nested-function', () => {
		expectErrorCodes(`f = (values: List(Integer) limit: Integer) =>
	doubled = multiply(limit 2)
	assert(§m§ all(values (value) => greaterInteger(doubled value)))
	values`, [ErrorCode.usedOnlyInAssert]);
	});
	// Gegenprobe: auch außerhalb von assert verwendet, die Rechnung bleibt ohnehin.
	it('assert-definition-also-used-elsewhere', () => {
		expectCheck(`f = (a: Integer) =>
	doubled = multiply(a 2)
	assert(§m§ greaterInteger(doubled 0))
	doubled`);
	});
	it('assert-definition-used-elsewhere-before-assert', () => {
		expectCheck(`f = (a: Integer) =>
	doubled = multiply(a 2)
	result = add(doubled 1)
	assert(§m§ greaterInteger(doubled 0))
	result`);
	});
	// Gegenprobe: Die Reihenfolge der Referenzen ändert nichts.
	it('assert-definition-used-elsewhere-after-assert', () => {
		expectCheck(`f = (a: Integer) =>
	doubled = multiply(a 2)
	assert(§m§ greaterInteger(doubled 0))
	result = add(doubled 1)
	result`);
	});
	// Unter jul test wird jedes assert geprüft, in einer Testdatei fällt nie eines weg.
	it('assert-definition-used-only-in-assert-in-test-file', () => {
		expectCheck(`f = (a: Integer) =>
	doubled = multiply(a 2)
	assert(§m§ greaterInteger(doubled 0))
	a`, { filePath: 'dummy.test.jul' });
	});
	it('assert-definition-used-only-in-assert-in-test-callback', () => {
		expectCheck(`test(
	§a§
	() =>
		date = toIsoDateText(currentDate())
		assert(§m§ equal(date §x§))
)`, { filePath: 'dummy.test.jul' });
	});
	// Ein Import bindet nur einen Namen, berechnet wird nichts.
	// Entschieden wird am Syntaxbaum, die importierte Datei muss dafür nicht geladen sein.
	it('imported-name-used-only-in-assert', () => {
		expectCheck(`(isPositive) = import(§./helper.jul§)
f = (a: Integer) =>
	assert(§m§ isPositive(a))
	a`);
	});
	// Gegenprobe: Ein importierter Name, der gar nicht vorkommt, bleibt ungenutzt.
	it('imported-name-never-used', () => {
		expectErrorCodes(`(isPositive) = import(§./helper.jul§)
f = (a: Integer) => a`, [ErrorCode.unusedDefinition]);
	});
	// Benannte Argumente stehen in der Reihenfolge der Parameter. Gemeldet wird das Argument,
	// das vor einem bereits geschriebenen späteren Parameter steht.
	it('named-arguments-out-of-order', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
f(b = 2 a = 1)`, {
			errors: [
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b). 'a' comes after 'b'.",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 13,
				},
			],
		});
	});
	// Auslassen ist erlaubt, wo der Typ Empty zulässt, die Reihenfolge der übrigen bleibt.
	it('named-arguments-with-omission-in-order', () => {
		expectCheck(`f = (a: Integer b: Or([] Integer) c: Integer) => a
f(a = 1 c = 3)`);
	});
	it('named-arguments-with-omission-out-of-order', () => {
		expectCheck(`f = (a: Integer b: Or([] Integer) c: Integer) => a
f(c = 3 a = 1)`, {
			errors: [
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b, c). 'a' comes after 'c'.",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 13,
				},
			],
		});
	});
	// Ein Name ohne Parameter ist verworfen (discardedValue), geht aber nicht in die Reihenfolge ein.
	it('unknown-named-argument-does-not-count-for-order', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
f(b = 2 c = 3 a = 1)`, {
			errors: [
				{
					code: ErrorCode.discardedValue,
					message: "This value is discarded. There is no parameter named 'c'.",
					startRowIndex: 1,
					startColumnIndex: 8,
					endRowIndex: 1,
					endColumnIndex: 13,
				},
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b). 'a' comes after 'b'.",
					startRowIndex: 1,
					startColumnIndex: 14,
					endRowIndex: 1,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Das Prefix-Argument belegt den ersten Parameter, die übrigen Namen folgen ihm.
	// Ein Parameter mit Alias heißt für den Aufrufer wie seine Quelle: (a1: Boolean = a) wird als a übergeben.
	it('named-arguments-use-source-name-for-order', () => {
		expectCheck(`f = (a1: Boolean = a b1: Text = b) => b1
f(b = §x§ a = true)`, {
			errors: [
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b). 'a' comes after 'b'.",
					startRowIndex: 1,
					startColumnIndex: 10,
					endRowIndex: 1,
					endColumnIndex: 18,
				},
			],
		});
	});
	it('prefix-argument-then-named-arguments-in-order', () => {
		expectCheck(`f = (a: Integer b: Integer c: Integer) => a
1.f(b = 2 c = 3)`);
	});
	it('prefix-argument-then-named-arguments-out-of-order', () => {
		expectCheck(`f = (a: Integer b: Integer c: Integer) => a
1.f(c = 3 b = 2)`, {
			errors: [
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b, c). 'b' comes after 'c'.",
					startRowIndex: 1,
					startColumnIndex: 10,
					endRowIndex: 1,
					endColumnIndex: 15,
				},
			],
		});
	});
	// Ein rekursiver Aufruf kennt den eigenen Typ noch nicht, die Namen kommen vom Funktionsliteral.
	it('recursive-call-named-arguments-out-of-order', () => {
		expectCheck(`f = (a: Integer b: Integer) =>
	?(a)
		[0] => b
	f(b = 1 a = 0)`, {
			errors: [
				{
					code: ErrorCode.argumentsOutOfOrder,
					message: "Named arguments must follow the parameter order (a, b). 'a' comes after 'b'.",
					startRowIndex: 3,
					startColumnIndex: 9,
					endRowIndex: 3,
					endColumnIndex: 14,
				},
			],
		});
	});
	// Ein Spread in der Argumentliste ist nur als List zulässig.
	it('list-spread-argument-is-allowed', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
values = [1 2]
f(...values)`);
	});
	it('any-spread-argument-is-an-error', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
g = (x: Any) => f(...x)`, {
			errors: [
				{
					code: ErrorCode.spreadArgumentNotList,
					message: 'A spread in the argument list must be a list.',
					startRowIndex: 1,
					startColumnIndex: 18,
					endRowIndex: 1,
					endColumnIndex: 22,
				},
			],
		});
	});
	it('dictionary-spread-next-to-named-argument-is-an-error', () => {
		expectCheck(`f = (a: Integer b: Integer) => a
rest = [b = 2]
f(a = 1 ...rest)`, {
			errors: [
				{
					code: ErrorCode.spreadArgumentNotList,
					message: 'A spread in the argument list must be a list.',
					startRowIndex: 2,
					startColumnIndex: 8,
					endRowIndex: 2,
					endColumnIndex: 15,
				},
			],
		});
	});
	// Ein Prefix-Argument bindet schon Parameter — eine gleichnamige explizite
	// Bindung sollte als discarded gemeldet werden, tut es aber nicht.
	// Beispiel: 1.f(a = 2) bindet a = 1 positionell, a = 2 ist überzählig.
	it('prefix-argument-overrides-same-named-argument', () => {
		expectCheck(`f = (a: Integer) => a
1.f(a = 2)`, {
			errors: [
				{
					code: ErrorCode.discardedValue,
					message: "This value is discarded. Parameter 'a' is already bound by the prefix argument.",
					startRowIndex: 1,
					startColumnIndex: 4,
					endRowIndex: 1,
					endColumnIndex: 9,
				},
			],
		});
	});
	// Benannte Argumente gegen einen rest-Parameter sind nicht umgesetzt: der Checker
	// meldet es, und tryAssignArgs wirft zur Laufzeit. Der Test hält den Zustand fest -
	// verschwindet die Meldung, ist die Lücke geschlossen.
	it('named-arguments-with-rest-parameter-are-not-supported', () => {
		expectCheck(`f = (a: Integer ...args: Or([] List(Any))) => a
f(a = 1 b = 2)`, {
			errors: [
				{
					"code": ErrorCode.argumentTypeMismatch,
					"endColumnIndex": 14,
					"endRowIndex": 1,
					"message": "Argument type mismatch.\nCan not assign dictionary to rest parameter",
					"startColumnIndex": 0,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Beim Destructuring hält keine Variable den ganzen Wert: _temp ist blocklokal, nur
	// die gebundenen Namen kommen heraus. b ist danach unerreichbar.
	it('destructuring-surplus-field-is-discarded', () => {
		expectCheck('(a) = [a = 1 b = 2]\nc = a', {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 18,
					"endRowIndex": 0,
					"message": "This value is discarded. 'b' is not destructured.",
					"startColumnIndex": 13,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gelesen wird über die Quelle, nicht über den neuen Namen: (x = a) bindet a.
	it('destructuring-alias-uses-source-name', () => {
		expectCheck('(x = a) = [a = 1 b = 2]\nc = x', {
			errors: [
				{
					"code": ErrorCode.discardedValue,
					"endColumnIndex": 22,
					"endRowIndex": 0,
					"message": "This value is discarded. 'b' is not destructured.",
					"startColumnIndex": 17,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gegenprobe: alle Felder werden gebunden.
	it('destructuring-known-fields-are-not-discarded', () => {
		expectCheck('(a b) = [a = 1 b = 2]\nc = [a b]');
	});
	// Positionelles Destructuring: die Liste hat keine Felder namens a/b, nur Indizes.
	// Die Laufzeit löst das über die Position auf (_isArray ? _temp[0] : _temp.a), der
	// Checker sucht bisher nur über den Namen und meldet fälschlich dereferenceFailed.
	it('positional-destructuring-from-list', () => {
		expectCheck('(a b) = [1 2]\nc = [a b]');
	});
	// Im Rumpf ist a noch ein Parameter, der Spread bleibt deshalb ein unaufgelöstes Concat.
	// Auch daraus sind die Positionen lesbar, das Destructuring darf nicht scheitern.
	it('positional-destructuring-from-spread-of-generic-list-parameter', () => {
		expectCheck(`myFn = (a: List(Integer)) =>
	(x y) = [...a 1]
	[x y]`);
	});
	// Position 1 existiert in einer List immer, x ist also Integer und nicht Or(Empty Integer).
	// Die Position darf nicht verloren gehen, nur weil die Quelle ein Parameter ist.
	it('positional-destructuring-from-generic-list-parameter-keeps-first-position', () => {
		expectCheck(`f = (i: Integer) => i
myFn = (a: List(Integer)) =>
	(x y) = a
	[f(x) y]`);
	});
	// Die Quelle ist eine List oder Empty, x also ein Element oder Empty. Aus dem Empty-Zweig darf
	// nicht allein Empty werden, sonst hält der Checker den true-Zweig für unerreichbar.
	it('positional-destructuring-from-list-or-empty-keeps-element-type', () => {
		expectCheck(`myFn = (a: Or([] List(Boolean))) =>
	(x) = a
	?(x)
		[true] => 1
	2`);
	});
	// Eine Variable darf legitim mehr Felder haben, und zu löschen gäbe es hier nichts.
	it('destructuring-from-variable-is-not-discarded', () => {
		expectCheck(`v = [a = 1 b = 2]
(a) = v
c = a`);
	});
	// Löst ein gewünschter Name nicht auf, ist das die Ursache - dass a übrig bleibt,
	// ist nur ihre Folge. Gemeldet wird deshalb nur der Name, nicht zusätzlich das Feld.
	it('unresolved-destructuring-name-suppresses-discarded-warning', () => {
		expectCheck('(myA1 b) = [a = 1 b = 2]\nc = [myA1 b]', {
			errors: [
				{
					"code": ErrorCode.dereferenceFailed,
					"endColumnIndex": 5,
					"endRowIndex": 0,
					"message": "Failed to dereference 'myA1' in type [\n  a: 1\n  b: 2\n]",
					"startColumnIndex": 1,
					"startRowIndex": 0,
				},
			],
		});
	});
	//#endregion verworfene Werte
	//#region Schreibweise
	const namingCaseWarning = (name: string, isType: boolean, row: number, column: number): CompilerError => ({
		code: ErrorCode.namingCase,
		message: isType
			? `'${name}' is a type and should start with an uppercase letter.`
			: `'${name}' is not a type and should start with a lowercase letter.`,
		startRowIndex: row,
		startColumnIndex: column,
		endRowIndex: row,
		endColumnIndex: column + name.length,
	});
	it('naming-case-conforming', () => {
		expectCheck(`Pair = [Integer Text]
Point = [x: Integer y: Integer]
Number = Or(Integer Float)
Wrap = (T: Type) => List(T)
x = 4
values = [1 2]
f = (value: Integer) => value`);
	});
	it('naming-case-tuple-type-lowercase', () => {
		expectCheck('pair = [Integer Text]', {
			errors: [namingCaseWarning('pair', true, 0, 0)],
		});
	});
	it('naming-case-dictionary-type-lowercase', () => {
		expectCheck('point = [x: Integer y: Integer]', {
			errors: [namingCaseWarning('point', true, 0, 0)],
		});
	});
	// Ein Dictionary mit = ist ein Wert, auch wenn alle Felder Typen sind. Der Typ heißt [x: Integer].
	it('naming-case-dictionary-of-types-uppercase', () => {
		expectCheck('Bad = [a = Integer b = Or(1 2)]', {
			errors: [namingCaseWarning('Bad', false, 0, 0)],
		});
	});
	it('naming-case-dictionary-of-types-lowercase', () => {
		expectCheck('types = [a = Integer b = Or(1 2)]');
	});
	it('naming-case-alias-lowercase', () => {
		expectCheck('number = Integer', {
			errors: [namingCaseWarning('number', true, 0, 0)],
		});
	});
	it('naming-case-value-uppercase', () => {
		expectCheck('X = 4', {
			errors: [namingCaseWarning('X', false, 0, 0)],
		});
	});
	it('naming-case-list-value-uppercase', () => {
		expectCheck('Values = [1 2]', {
			errors: [namingCaseWarning('Values', false, 0, 0)],
		});
	});
	// Eine Funktion, die sicher einen Typ liefert, ist ein höherer Typ.
	it('naming-case-higher-type-lowercase', () => {
		expectCheck('wrap = (T: Type) => List(T)', {
			errors: [namingCaseWarning('wrap', true, 0, 0)],
		});
	});
	it('naming-case-function-value-uppercase', () => {
		expectCheck('F = (x: Integer) => x', {
			errors: [namingCaseWarning('F', false, 0, 0)],
		});
	});
	it('naming-case-parameter-type-lowercase', () => {
		expectCheck('f = (t: Type) => []', {
			errors: [namingCaseWarning('t', true, 0, 5)],
		});
	});
	it('naming-case-parameter-value-uppercase', () => {
		expectCheck('f = (X: Integer) => []', {
			errors: [namingCaseWarning('X', false, 0, 5)],
		});
	});
	// And ist Teilmenge jedes Operanden, Integer genügt für die Einteilung.
	it('naming-case-parameter-intersection-uppercase', () => {
		expectCheck('f = (N: PositiveInteger) => []', {
			errors: [namingCaseWarning('N', false, 0, 5)],
		});
	});
	it('naming-case-rest-parameter-lowercase', () => {
		expectCheck('f = (...types: List(Type)) => []', {
			errors: [namingCaseWarning('types', true, 0, 8)],
		});
	});
	it('naming-case-destructuring', () => {
		expectCheck(`(t N) = [Integer 4]
[t N]`, {
			errors: [
				namingCaseWarning('t', true, 0, 1),
				namingCaseWarning('N', false, 0, 3),
			],
		});
	});
	// Der TypeGuard ist die erklärte Absicht: Any sagt nichts, also keine Meldung.
	it('naming-case-type-guard-wins', () => {
		expectCheck('x: Any = Integer');
	});
	// Ohne TypeGuard ist der Parameter Any, und die Rückgabe damit auch.
	it('naming-case-any-is-free', () => {
		expectCheck(`F = (x) => x
g = (X) => X`);
	});
	it('naming-case-mixed-tuple-is-free', () => {
		expectCheck(`Mixed = [Integer 4]
mixed = [Integer 4]`);
	});
	// T kann das Argument selbst sein oder für die Werte stehen, die es beschreibt.
	it('naming-case-generic-return-is-free', () => {
		expectCheck(`H = (T: Type) => T
h = (T: Type) => T
P = (T: Type v: T) => v
p = (T: Type v: T) => v`);
	});
	// Ein Prädikat liefert einen Boolean und wird deshalb klein geschrieben wie or und equal,
	// auch wenn der Checker es als Prädikat erkennt.
	it('naming-case-predicate-is-lowercase', () => {
		expectCheck(`IsInteger = (x: Any) :> Boolean =>
	?(x)
		[Integer] => true
	false`, {
			errors: [
				namingCaseWarning('IsInteger', false, 0, 0),
			],
		});
	});
	//#endregion Schreibweise
	// Ein generischer Parameter vom Typ Type muss als Typargument zulässig sein.
	it('type-parameter-as-type-argument', () => {
		expectCheck('F = (T: Type) => Stream(T)');
	});
	// Wie bei List(T) muss T auch in einem Dictionary-Literal bis zum Aufruf offen bleiben:
	// Box(Integer) ist [value: Integer], nicht [value: Type].
	it('type-parameter-in-dictionary-literal-is-substituted-at-call', () => {
		expectCheck(`Box = (T: Type) => [value: T]
f = (box: Box(Integer)) =>
	x: Integer = box/value
	x`);
	});
	// Dasselbe für ein Tupel: Pair(Integer) ist [Integer Integer], nicht [Type Type].
	it('type-parameter-in-tuple-is-substituted-at-call', () => {
		expectCheck(`Pair = (T: Type) => [T T]
f = (pair: Pair(Integer)) =>
	(a) = pair
	x: Integer = a
	x`);
	});
	// Eine Typfunktion darf sich im eigenen Rumpf aufrufen, solange der Aufruf in einer
	// Datenebene steht (hier List).
	it('recursive-type-function-is-callable-in-own-body', () => {
		expectCheck(`Tree = (T: Type) => [value: T children: Or([] List(Tree(T)))]
f = (tree: Tree(Integer)) =>
	x: Integer = tree/value
	x`);
	});
	// JsonValue der core-lib ist rekursiv: verschachtelte Records und Listen gehen an toJson.
	it('json-value-accepts-nested-records-and-lists', () => {
		expectCheck(`R = [c: List(Integer) d: [a: Integer] e: List([b: Integer])]
f = (r: R) :> Text => toJson(r)`);
	});
	// Die Kinder sind wieder Tree(Integer), nicht Any: ihr value ist Integer und passt nicht zu Text.
	it('recursive-type-function-keeps-the-argument-in-nested-levels', () => {
		expectCheck(`Tree = (T: Type) => [value: T children: Or([] List(Tree(T)))]
f = (tree: Tree(Integer)) =>
	x: Text = tree/children/1/value
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Empty to Text.\nCan not assign Integer to Text.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 32,
				},
			],
		});
	});
	// Steht die Selbstreferenz direkt in einem Or, darf sie beim Normalisieren der Union nicht zu
	// Any werden: left ist Or([] Node), sein value also Or(Empty Integer), und das passt nicht zu Text.
	it('recursive-type-in-union-stays-recursive', () => {
		expectCheck(`Node = [value: Integer left: Or([] Node)]
f = (node: Node) =>
	x: Text = node/left/value
	x`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Empty to Text.\nCan not assign Integer to Text.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 26,
				},
			],
		});
	});
	// Steht die Selbstanwendung direkt in einem Or, darf das Normalisieren der Union sie nicht
	// auflösen: jede Auflösung enthielte wieder ein solches Or, und der Checker liefe endlos.
	it('recursive-type-function-in-union-is-not-expanded-by-normalization', () => {
		expectCheck(`Bin = (T: Type) => [value: T left: Or([] Bin(T)) right: Or([] Bin(T))]
first = (t: Bin(Or(Integer Text))) => t
second = (t: Bin(Integer)) => first(t)`);
	});
	// Zwei Auflösungen von Tree(Integer) erzeugen verschiedene innere Knoten. Der Vergleich muss
	// sie als gleich erkennen, sonst endet er nicht.
	it('recursive-type-function-same-application-is-assignable', () => {
		expectCheck(`Tree = (T: Type) => [value: T children: Or([] List(Tree(T)))]
first = (t: Tree(Integer)) => t/value
second = (t: Tree(Integer)) => first(t)`);
	});
	// Der Fehler reicht eine Ebene tief: dort liegt derselbe Vergleich schon auf dem Stapel.
	it('recursive-type-function-different-application-is-reported-once-per-level', () => {
		expectCheck(`Tree = (T: Type) => [value: T children: Or([] List(Tree(T)))]
first = (t: Tree(Integer)) => t/value
second = (t: Tree(Text)) => first(t)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: `Argument type mismatch.
Invalid value for parameter 't'
  Invalid value for field 'value'
    Can not assign Text to Integer.
  Invalid value for field 'children'
    Can not assign List(Tree(Text)) to Or(Empty List(Tree(Integer))).
      Can not assign List(Tree(Text)) to List(Tree(Integer)).
        Invalid value for field 'value'
          Can not assign Text to Integer.`,
					startRowIndex: 2,
					startColumnIndex: 34,
					endRowIndex: 2,
					endColumnIndex: 35,
				},
			],
		});
	});
	it('recursive-type-function-without-data-layer-is-circular', () => {
		expectCheck('Loop = (T: Type) => Loop(T)', {
			errors: [
				{
					code: ErrorCode.circularTypeDefinition,
					message: "Circular type definition 'Loop'. A type can only refer to itself through a field, list, tuple, stream or function.",
					startRowIndex: 0,
					startColumnIndex: 20,
					endRowIndex: 0,
					endColumnIndex: 24,
				},
			],
		});
	});
	// Der eigene Typparameter U, weitergereicht an Box, darf im Rumpf von BoxOf nicht schon zu
	// seinem deklarierten Typ werden: erst BoxOf(Integer) legt ihn fest.
	it('type-parameter-passed-on-to-dictionary-literal-stays-open-until-outer-call', () => {
		expectCheck(`Box = (T: Type) => [value: T]
BoxOf = (U: Type) => Box(U)
f = (box: BoxOf(Integer)) =>
	x: Integer = box/value
	x`);
	});
	// Der functionType wird mit Platzhaltern erzeugt, an die Parameter-Symbole gehängt und
	// erst danach mutiert (ParamsType, ReturnType). Wer ihn zwischendurch auflöst - hier die
	// Selbstreferenz im body - darf kein Zwischenergebnis festhalten.
	it('recursive-function-return-type', () => {
		expectCheck(`f = (x: Integer) :> Integer =>
	?(x)
		[0] => 0
	f(x)
g: Integer = f(3)`);
	});
	// Der Aufruf einer rekursiven Funktion hat den deklarierten Rückgabetyp, g: Text = f(3) wird
	// gemeldet.
	it('recursive-function-return-type-is-not-checked', () => {
		expectCheck(`f = (x: Integer) :> Integer =>
	?(x)
		[0] => 0
	f(x)
g: Text = f(3)`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Integer to Text.',
					startRowIndex: 4,
					startColumnIndex: 0,
					endRowIndex: 4,
					endColumnIndex: 14,
				},
			],
		});
	});
	// Der rekursive Aufruf im eigenen Rumpf hat den deklarierten Rückgabetyp, auch wenn er nicht
	// der Rückgabewert ist.
	it('recursive-call-result-is-checked-in-own-body', () => {
		expectCheck(`g = (t: Text) => 0
f = (n: Integer) :> Integer =>
	?(n)
		[0] => 0
	g(f(subtract(n 1)))`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'t\'\n  Can not assign Integer to Text.',
					startRowIndex: 4,
					startColumnIndex: 3,
					endRowIndex: 4,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Der Aufruf hat den deklarierten Rückgabetyp, auch wenn der Rumpf enger ist. Der Parameter als
	// Argument verhindert, dass der Aufruf gefaltet wird.
	it('call-has-declared-return-type', () => {
		expectCheck(`f = (x: Integer) :> Or(Integer Text) => x
g = (n: Integer) =>
	y: Integer = f(n)
	y`, {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Text to Integer.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 18,
				},
			],
		});
	});
	// Ein Rumpf, der nicht zur Deklaration passt, wird an der Rückgabe gemeldet. Der Aufrufer sieht
	// den deklarierten Typ und bekommt keinen Folgefehler.
	it('return-type-mismatch-is-not-reported-at-call', () => {
		expectCheck(`f = (x: Integer) :> Integer => §a§
g = (n: Integer) =>
	y: Integer = f(n)
	y`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign §a§ to Integer.',
					startRowIndex: 0,
					startColumnIndex: 31,
					endRowIndex: 0,
					endColumnIndex: 34,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 20,
						endRowIndex: 0,
						endColumnIndex: 27,
					},
				},
			],
		});
	});
	// Ein gefalteter Aufruf liefert seinen ausgewerteten Wert, nicht den deklarierten Typ.
	it('folded-call-keeps-folded-type', () => {
		expectCheck(`f = (x: Integer) :> Integer => x.add(1)
y: 2 = f(1)`);
	});
	// Gegenprobe zu isCoreLibPath: in einer normalen Datei muss das Überschreiben
	// eines core-lib Namens weiterhin ein Fehler sein.
	it('redefinition-of-core-lib-name-still-errors', () => {
		expectCheck('add = 4', {
			errors: [
				{
					"code": ErrorCode.alreadyDefinedInUpperScope,
					"endColumnIndex": 7,
					"endRowIndex": 0,
					"message": "'add' is already defined in upper scope",
					"startColumnIndex": 0,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Fund in jul-examples/types.jul (addNums): der letzte Ausdruck im Funktionsrumpf war
	// ein mehrzeiliges branching. returnTypeMismatch markierte davor die GANZE Funktion
	// (Zeile 0 bis Ende des branchings) statt nur des branchings selbst, das den
	// tatsächlich zurückgegebenen Wert bildet.
	it('return-type-mismatch-marks-only-the-last-body-expression', () => {
		expectCheck(`f = (x: Integer) :> Integer =>
	?(x)
		[0] => true
	1`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign true to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 3,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 20,
						endRowIndex: 0,
						endColumnIndex: 27,
					},
				},
			],
		});
	});
	// Fund in jul-examples/yugioh/game-logic.jul: fehlende Tupel-Elemente werden alle als
	// Empty behandelt (getTupleTypeError2, `argumentElementTypes[index] ?? { julType:
	// 'empty' }`) - bei mehreren fehlenden Elementen mit demselben Zieltyp entsteht so
	// dieselbe Meldung mehrfach hintereinander, ohne neue Information je Wiederholung.
	// Deduplikation nach demselben Muster wie beim 'and'-Fall in getTypeError
	// (`new Set(subErrors.map(typeErrorToString))`).
	it('duplicate-tuple-element-errors-are-deduplicated', () => {
		expectCheck('x: [Integer Integer Integer] = [1]', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 34,
				},
			],
		});
	});
	// Nachbar-Fall zu 'duplicate-tuple-element-errors-are-deduplicated': Ziel List(X) mit
	// Tupel-Literal als Wert (case 'list' => case 'tuple' in getTypeError) hatte denselben
	// Dedup-Fehler, nur ohne den getTupleTypeError2-Fix von oben. Fund im selben
	// yugioh-Beispiel: eine List(GameBoard) mit mehreren strukturell identischen Boards
	// erzeugte denselben mehrzeiligen Fehler mehrfach hintereinander.
	// Seit constant folding für Nutzerfunktionen faltet f(...) zum präzisen Tupel-Typ
	// statt zu List(Text) - mit zwei unterschiedlichen
	// Argumenten dedupte die Meldung deshalb nicht mehr (zwei verschiedene Literale). Mit
	// demselben Argument zweimal bleiben beide Elemente dasselbe Literal und die Meldung
	// dedupt weiterhin - das ist der eigentliche Testzweck.
	it('duplicate-list-element-errors-are-deduplicated', () => {
		expectCheck('f = (a: Text b: Text) => [a b]\nx: List(Integer) = f(§a§ §a§)', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign §a§ to Integer.',
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 29,
				},
			],
		});
	});
	// Kontravarianz bei Parametern: map erwartet (value: X, index: PositiveInteger) => Y.
	// Wer eine Funktion mit anderslautenden Parameternamen schreibt, bricht den Contract.
	// Die Fehlermeldung muss "Got 'i' but expected 'value'" sagen (an Position 1 wird
	// 'value' erwartet, wir geben aber 'i') - nicht umgekehrt.
	it('parameter-name-mismatch-reports-names-in-wrong-order', () => {
		expectCheck(`x = map([1 2] (i: Integer value: Integer) => i)`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'transform'\n  Parameter name mismatch. Got 'i' but expected 'value'",
					startRowIndex: 0,
					startColumnIndex: 14,
					endRowIndex: 0,
					endColumnIndex: 46,
				},
			],
		});
	});
	// Ein Spread einer Liste unbekannter Länge macht die Argumentliste selbst zu einem
	// Listentyp. Gegen einen Rest-Parameter ist das gültig, solange der Elementtyp passt:
	// List(Integer) erfüllt ...args: List(Rational).
	it('spread-list-into-rest-parameter', () => {
		expectCheck(`myFn = (a: List(Integer)) =>
	c = add(...a)`, {
			errors: [],
		});
	});
	// Ein Funktionsliteral ohne Ausdruck im Rumpf ist ungültig. Der Parser meldet expectedExpression,
	// liefert den Knoten aber mit leerem body. Früher warf der Checker daran:
	// "Cannot read properties of undefined (reading 'type')" in case 'functionLiteral',
	// weil last(expression.body) undefined ist und das ! darüber hinwegtäuscht.
	// Prinzip 8: halbfertiger Code ist der Normalfall, der Checker darf nicht werfen.
	// Beim Tippen entsteht der Zustand bei jedem Funktionsliteral, und im Sprachserver
	// fällt dann die Diagnostik für die ganze Datei aus. Vgl. jul-examples/ui/dialog/dialog.jul.
	// Eigener Test, weil expectCheck fehlerfreies Parsen voraussetzt.
	const expectEmptyBodyDoesNotThrow = reportAtCaller((code: string) => {
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors.map(error => error.code)).to.deep.equal([ErrorCode.expectedExpression]);
		checkTypes(parsed, {});
	});
	it('function-with-empty-body-does-not-throw: "f = () =>\\n\\t# Kommentar"', () => {
		expectEmptyBodyDoesNotThrow('f = () =>\n\t# Kommentar');
	});
	it('function-with-empty-body-does-not-throw: "f = () =>"', () => {
		expectEmptyBodyDoesNotThrow('f = () =>');
	});
	// Der Parser meldet Import-Fehler schon beim Auflösen der Abhängigkeiten. checked.errors
	// beginnt mit den Fehlern aus syntax und enthält sie also bereits - der Checker darf sie nicht
	// ein zweites Mal anhängen, sonst steht jede Meldung doppelt im Editor und in der CLI.
	// fileNotFound meldet der Loader, dafür siehe project-loader.test.ts.
	it('import-error-reported-once', () => {
		const parsed = parseCode('(a) = import(§./datei.txt§)\nb = a', 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors.map(error => error.code)).to.deep.equal([ErrorCode.invalidImportExtension]);
	});
	// Ein verschachtelter Import ist keine Abhängigkeit, getImportedPaths meldet ihn nicht - hier
	// bleibt die Meldung des Checkers die einzige.
	it('nested-import-error-reported-by-checker', () => {
		const parsed = parseCode('a = [import(§./datei.txt§)]', 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors.map(error => error.code)).to.include(ErrorCode.invalidImportExtension);
		expect(parsed.checked?.errors.filter(error => error.code === ErrorCode.invalidImportExtension)).to.have.lengthOf(1);
	});
	//#region Mehrzeiliger Funktionskopf
	// Eigene Tests, weil nur Code und Position der Meldungen geprüft werden, nicht ihr Wortlaut.
	const expectMultilineHead = reportAtCaller((
		code: string,
		errors: { code: ErrorCode; startRowIndex: number; startColumnIndex: number; }[],
	) => {
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors?.map(error => ({
			code: error.code,
			startRowIndex: error.startRowIndex,
			startColumnIndex: error.startColumnIndex,
		}))).to.deep.equal(errors);
	});
	it('C1 Rückgabetyp im Typblock wird gegen den Rumpf geprüft', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tText\n\t=> a', [{ code: ErrorCode.returnTypeMismatch, startRowIndex: 3, startColumnIndex: 4 }]);
	});
	it('C2 Parameter im Typblock auflösbar', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tTypeOf(a)\n\t=> a', []);
	});
	it('C3 Funktionstyp als Rückgabetyp', () => {
		expectMultilineHead('F = (a: Integer)\n\t:>\n\t\t(b: Integer) :> Integer\nf: F = (a: Integer) => (b: Integer) => b', []);
	});
	//#endregion Mehrzeiliger Funktionskopf
	// Passt der Elementtyp des gespreadeten Listentyps nicht zum Rest-Parameter, muss ein
	// echter Typfehler kommen - keine Platzhaltermeldung über eine nicht behandelte Form.
	// Eigener Test, weil nur die Meldung geprüft wird, nicht ihr genauer Wortlaut.
	it('spread-list-with-wrong-element-type-reports-real-error', () => {
		const code = `myFn = (a: List(Text)) =>
	c = add(...a)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const errors = parsed.checked!.errors!;
		expect(errors, 'Typfehler erwartet').to.have.lengthOf(1);
		expect(errors[0]!.message).to.not.contain('not implemented');
	});
	// Ein Index kleiner 1 ist ungültig, nicht "daneben" - der Parser meldet das bereits
	// (parser.test.ts: index-zero). Der Checker darf nicht zusätzlich dereferenceFailed melden.
	// Eigener Test, weil expectCheck fehlerfrei parsenden Code voraussetzt.
	it('index-zero-reports-once', () => {
		const parsed = parseCode('a = [1 2]\na/0', 'dummy.jul');
		const parseErrors = parsed.syntax.errors;
		expect(parseErrors, 'Parse-Fehler erwartet').to.have.lengthOf(1);
		checkTypes(parsed, {});
		expect(parsed.checked!.errors).to.deep.equal(parseErrors);
	});
	// lastElement deklariert seinen Rückgabetyp über ElementAt(TypeOf(values) length(values)) und
	// hat keinen Namens-Sonderfall im Checker. Die Präzision hängt damit an der Deklaration, nicht
	// am geschriebenen Namen - über einen Alias muss sie deshalb genauso erhalten bleiben.
	it('last-element-via-alias-adds-no-empty-for-list', () => {
		const code = `le = lastElement
f = (values: List(Integer)) :> Integer =>
	le(values)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	it('last-element-via-alias-keeps-empty-for-possibly-empty-input', () => {
		// Gegenprobe: kann die Eingabe empty sein, bleibt Empty im Ergebnis korrekt - sonst
		// hätte der Fix die Bedingung nur entfernt statt sie an TypeOf(values) zu knüpfen.
		const code = `le = lastElement
f = (values: Or([] List(Integer))) :> Or([] Integer) =>
	le(values)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Die Fallunterscheidung steckt in And/Or: And(Integer And(A B)) ist genau dann nicht Never,
	// wenn beide Operanden Integer sind, And(Fraction Or(A B)) genau dann nicht Never, wenn
	// mindestens einer Fraction ist. Fraction minus Integer muss damit exakt Fraction ergeben.
	// Dreistellig geschrieben trifft der Checker das heute (Gegenprobe unten) - nur weil die
	// Normalisierung erst ab genau zwei Choices anläuft. Sobald dieselbe Bedingung paarweise
	// geschachtelt steht, kürzt der Teilmengen-Shortcut das noch unbestimmte And(A B) weg und
	// übrig bleibt Or(Integer Fraction).
	it('nested-condition-keeps-fraction-precise', () => {
		const code = `mySubtract = (a: Rational b: Rational) -> Or(And(Integer And(TypeOf(a) TypeOf(b))) And(Fraction Or(TypeOf(a) TypeOf(b)))) => subtract(a b)
f = (x: Fraction y: Integer) :> Fraction =>
	mySubtract(x y)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Dieselbe Bedingung hinter einem Namen. Ohne tragende Abstraktion müsste die Formel an jeder
	// Signatur ausgeschrieben werden, die Fallunterscheidung wäre also nur theoretisch verfügbar.
	it('type-function-keeps-condition-until-arguments-are-known', () => {
		const code = `SumType = (A: Type B: Type) => Or(And(Integer And(A B)) And(Fraction Or(A B)))
mySubtract = (a: Rational b: Rational) -> SumType(TypeOf(a) TypeOf(b)) => subtract(a b)
f = (x: Fraction y: Integer) :> Fraction =>
	mySubtract(x y)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Gegenprobe, heute grün: dieselbe Bedingung dreistellig statt geschachtelt. Sie hält die
	// beiden Tests darüber ehrlich - scheitert sie mit, liegt es nicht am Teilmengen-Shortcut,
	// sondern daran, dass die Formel selbst nicht ausdrückt, was sie ausdrücken soll.
	it('flat-condition-keeps-fraction-precise', () => {
		const code = `mySubtract = (a: Rational b: Rational) -> Or(And(Integer TypeOf(a) TypeOf(b)) And(Fraction Or(TypeOf(a) TypeOf(b)))) => subtract(a b)
f = (x: Fraction y: Integer) :> Fraction =>
	mySubtract(x y)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: kommt die List nicht als Parameter selbst, sondern über einen Feldzugriff
	// (history/gameStates), bricht die Identitätserkennung weg. getLengthFromType kennt
	// nur 'list', 'tuple', 'empty', 'or' und 'parameterReference' - ein Feldzugriff hat an
	// dieser Stelle den Typ 'nestedReference' und fällt auf den default-Zweig zurück, der ein
	// anonymes Integer statt eines an die Quelle gebundenen lengthOf liefert. Damit erkennt
	// dereferenceNestedKeyFromObject den Index nicht mehr als "Länge genau dieser Quelle" und
	// hängt fälschlich Empty an (siehe yugioh: game-logic.jul, getCurrentGameState).
	it('last-element-via-field-access-adds-no-empty-for-list', () => {
		const code = `f = (history: [gameStates: List(Integer)]) :> Integer =>
	lastElement(history/gameStates)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: Nach einer Verzweigung `[List(Any)]` ist values garantiert nicht leer, lastElement liefert
	// trotzdem Or(Empty Integer). Direkt auf einem List(Integer)-Parameter (Test darüber) stimmt es.
	it('last-element-after-narrowing-to-list-adds-no-empty', () => {
		const code = `needInt = (x: Integer) :> Integer => x
a = (values: Or([] List(Integer))) :> Integer =>
	?(values)
		[List(Any)] => needInt(lastElement(values))
	0`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	it('last-element-in-fallback-branch-keeps-empty', () => {
		// Gegenprobe: im Zweig, der die List ausschließt, ist values nur noch Empty. Die Auflösung
		// der Verengung darf Empty dort nicht verlieren.
		const code = `a = (values: Or([] List(Integer))) :> Or([] Integer) =>
	?(values)
		[List(Any)] => 0
	lastElement(values)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// getElement(values length(values)) liefert bei garantiert nicht-leerer List präzise Integer,
	// ohne dass es dafür einen Sonderfall im Checker braucht: length(List(T)) faltet zu
	// lengthOf(List(T)); ElementAt erkennt, dass der Index exakt die Länge derselben Quelle ist,
	// und lässt Empty weg.
	it('element-at-plus-length-adds-no-empty-for-list', () => {
		const code = `f = (values: List(Integer)) :> Integer =>
	getElement(values length(values))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	it('element-at-plus-length-keeps-empty-for-different-source', () => {
		// Gegenprobe: die Länge einer ANDEREN Liste beweist nichts über die Position in dieser -
		// die Identitätserkennung darf nur bei derselben Quelle greifen.
		const code = `f = (values: List(Integer) other: List(Integer)) :> Or([] Integer) =>
	getElement(values length(other))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Schärfere Gegenprobe: Der Rückgabetyp Integer ohne Empty muss scheitern. Die Quelle ist nur
	// über den Typ gleich (List(Integer)), nicht dieselbe Liste: Ist other länger, liefert
	// getElement zur Laufzeit Empty.
	it('element-at-plus-length-of-other-list-with-same-type-keeps-empty', () => {
		expectCheck(`f = (values: List(Integer) other: List(Integer)) :> Integer =>
	getElement(values length(other))`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 33,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 52,
						endRowIndex: 0,
						endColumnIndex: 59,
					},
				},
			],
		});
	});
	// Dasselbe über gleichnamige Felder zweier Records gleichen Typs.
	it('element-at-plus-length-of-same-field-in-other-record-keeps-empty', () => {
		expectCheck(`History = [past: List(Integer)]
f = (a: History b: History) :> Integer =>
	getElement(a/past length(b/past))`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 34,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 1,
						startColumnIndex: 31,
						endRowIndex: 1,
						endColumnIndex: 38,
					},
				},
			],
		});
	});
	// Die Länge in einer lokalen Definition behält ihren Bezug zur Liste.
	it('element-at-plus-length-in-local-definition-adds-no-empty', () => {
		expectCheck(`f = (values: List(Integer)) :> Integer =>
	count = length(values)
	getElement(values count)`);
	});
	// Der Index im Callback von map ist höchstens die Länge derselben Liste (Or(length(values)
	// LessInteger(length(values))) in der core-lib), ein Zugriff damit ist sicher.
	it('element-at-callback-index-of-same-list-adds-no-empty', () => {
		expectCheck(`f = (values: List(Integer)) :> List(Integer) =>
	values.map((value index) => getElement(values index))`);
	});
	// Gegenprobe: Der Index einer anderen Liste beweist nichts.
	it('element-at-callback-index-of-other-list-keeps-empty', () => {
		expectCheck(`f = (values: List(Integer) other: List(Integer)) :> List(Integer) =>
	values.map((value index) => getElement(other index))`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign List(Or(Empty Integer)) to List(Integer).\n  Can not assign Empty to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 53,
					relatedInformation: {
						message: 'Declared as List(Integer) here.',
						startRowIndex: 0,
						startColumnIndex: 52,
						endRowIndex: 0,
						endColumnIndex: 65,
					},
				},
			],
		});
	});
	// Länge minus Konstante: Mit der Untergrenze aus der Verengung liegt count - 1 zwischen 1 und der
	// Länge (docs/backlog/laengen-terme.md, Schritt 3).
	it('element-at-length-minus-one-with-narrowed-lower-bound-adds-no-empty', () => {
		expectCheck(`f = (values: List(Integer)) :> Integer =>
	count = length(values)
	?(count)
		[GreaterInteger(1)] => getElement(values count.subtract(1))
	0`);
	});
	// Ohne Untergrenze kann count - 1 bei einer einelementigen Liste 0 sein.
	it('element-at-length-minus-one-without-lower-bound-keeps-empty', () => {
		expectCheck(`f = (values: List(Integer)) :> Integer =>
	getElement(values length(values).subtract(1))`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'index\'\n  Can not assign GreaterInteger(-1) to GreaterInteger(0).',
					startRowIndex: 1,
					startColumnIndex: 19,
					endRowIndex: 1,
					endColumnIndex: 45,
				},
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 46,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 31,
						endRowIndex: 0,
						endColumnIndex: 38,
					},
				},
			],
		});
	});
	// count - 2 bei count > 1 kann 0 sein.
	it('element-at-length-minus-two-with-too-low-bound-keeps-empty', () => {
		expectCheck(`f = (values: List(Integer)) :> Or([] Integer) =>
	count = length(values)
	?(count)
		[GreaterInteger(1)] => getElement(values count.subtract(2))
	0`, {
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: 'Argument type mismatch.\nInvalid value for parameter \'index\'\n  Can not assign GreaterInteger(-2) to GreaterInteger(0).\n  Can not assign GreaterInteger(-1) to GreaterInteger(0).',
					startRowIndex: 3,
					startColumnIndex: 43,
					endRowIndex: 3,
					endColumnIndex: 60,
				},
			],
		});
	});
	// Die verengte Länge einer anderen Liste beweist nichts.
	it('element-at-length-minus-one-of-other-list-keeps-empty', () => {
		expectCheck(`f = (values: List(Integer) other: List(Integer)) :> Integer =>
	count = length(other)
	?(count)
		[GreaterInteger(1)] => getElement(values count.subtract(1))
	0`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 4,
					endColumnIndex: 2,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 52,
						endRowIndex: 0,
						endColumnIndex: 59,
					},
				},
			],
		});
	});
	// Zwei Aufrufe liefern zwei Werte, auch mit demselben Ausdruck: Jeder Aufruf hat seine eigene Länge.
	it('element-at-plus-length-of-other-call-keeps-empty', () => {
		// g als Parameter: Eine definierte Funktion würde der Checker falten oder ihren Rumpf als
		// Tupel fester Länge ableiten.
		expectCheck(`f = (g: () :> List(Integer)) :> Integer =>
	getElement(g() length(g()))`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 28,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 0,
						startColumnIndex: 32,
						endRowIndex: 0,
						endColumnIndex: 39,
					},
				},
			],
		});
	});
	// Eine Länge, die eine Funktion ohne deklarierten Rückgabetyp liefert, bezeichnet einen Wert
	// ihres Aufrufs. Beim Aufrufer beweist sie nichts mehr, auch nicht für das eigene Argument.
	it('element-at-plus-length-from-inferred-return-type-keeps-empty', () => {
		expectCheck(`len = (values: List(Integer)) => length(values)
f = (values: List(Integer) other: List(Integer)) :> Integer =>
	getElement(values len(other))`, {
			errors: [
				{
					code: ErrorCode.returnTypeMismatch,
					message: 'Return type mismatch.\nCan not assign Empty to Integer.',
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 30,
					relatedInformation: {
						message: 'Declared as Integer here.',
						startRowIndex: 1,
						startColumnIndex: 52,
						endRowIndex: 1,
						endColumnIndex: 59,
					},
				},
			],
		});
	});
	// Positivprobe: Derselbe Feldpfad auf demselben Record ist dieselbe Liste.
	it('element-at-plus-length-of-same-field-path-adds-no-empty', () => {
		expectCheck(`History = [past: List(Integer)]
f = (a: History) :> Integer =>
	getElement(a/past length(a/past))`);
	});
	it('element-at-plus-length-keeps-empty-for-possibly-empty-input', () => {
		// Gegenprobe, die zeigt, dass die Erkennung gar nicht erst greifen kann, wenn values
		// selbst empty sein könnte: length(values) wäre dann Or(0 lengthOf(...)), und die 0 aus
		// dem Empty-Zweig scheitert schon an getElements eigenem index: PositiveInteger, bevor
		// die Identitätserkennung überhaupt zum Zug kommt. lengthOf.Source ist also nie
		// Or([] List(T)), sondern per Konstruktion (getLengthFromType, case 'or') immer schon
		// der reine List-Zweig - die Erkennung kann Empty nicht fälschlich unterschlagen.
		const code = `f = (values: Or([] List(Integer))) :> Or([] Integer) =>
	getElement(values length(values))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([
			{
				code: ErrorCode.argumentTypeMismatch,
				message: 'Argument type mismatch.\nInvalid value for parameter \'index\'\n  Can not assign 0 to GreaterInteger(0).',
				startRowIndex: 1,
				startColumnIndex: 19,
				endRowIndex: 1,
				endColumnIndex: 33,
			},
		]);
	});
	// Dieselbe Komposition, die lastElement in core-lib benutzt, in Nutzercode nachgebaut: der
	// Rückgabetyp wird in der eigenen Deklaration aus ElementAt und length zusammengesetzt. Weil
	// kein Namens-Sonderfall mehr existiert, muss die Deklaration allein tragen - auch durch einen
	// Alias hindurch, der jeden Namensbezug kappt.
	it('element-at-plus-length-composed-in-declaration-survives-alias', () => {
		const code = `myLast = (values: List(Any)) :> ElementAt(TypeOf(values) length(values)) =>
	getElement(values length(values))
alias = myLast
f = (values: List(Integer)) :> Integer =>
	alias(values)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// length deklariert seinen Rückgabetyp über LengthOf(TypeOf(values)) und hat keinen
	// Namens-Sonderfall im Checker. Nur deshalb entsteht der lengthOf-Knoten auch hinter einem
	// Alias, und nur mit ihm erkennt ElementAt, dass der Index genau die Länge dieser Quelle ist -
	// sonst bliebe fälschlich ein Empty im Ergebnis.
	it('length-via-alias-keeps-length-identity', () => {
		const code = `len = length
f = (values: List(Integer)) :> Integer =>
	getElement(values len(values))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// setElement deklariert nur :> List(Any) und bekommt seine Präzision ausschließlich aus dem
	// Namens-Sonderfall setElementFromTypes. Hinter einem Alias trifft der nicht mehr, und
	// List(Any) nimmt jeden Wert an - das ist kein Präzisionsverlust, sondern ein Loch in der
	// Prüfung: derselbe Aufruf meldet direkt geschrieben korrekt einen Fehler.
	it('set-element-via-alias-keeps-value-type-check', () => {
		const code = `se = setElement
f = (values: List(Integer)) :> List(Integer) =>
	se(values 1 §kaputt§)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const messages = (parsed.checked?.errors ?? []).map(error => error.message).join('\n');
		expect(messages).to.include('Can not assign §kaputt§ to Integer.',
			'Ein Text an einer List(Integer)-Position muss auch hinter einem Alias auffallen');
	});
	// Die Deklaration kann den Elementtyp erhalten, aber nicht die Tuple-Arity: an welcher Position
	// ersetzt wurde, steht nur bei literalem Index fest, und dafür gibt es kein Vokabular außer
	// einem Typkonstruktor (WithElementAt, docs/type-level-sequence-algebra.md). Direkt greift
	// noch der Namens-Sonderfall, über einen Alias fällt die Präzision auf List(Or(...)) zurück.
	it('set-element-via-alias-keeps-tuple-arity', () => {
		const code = `se = setElement
x: [1 5] = se([1 §a§] 2 5)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: setElement liefert innerhalb der eigenen Funktionsdefinition (also ohne konkreten
	// Aufrufkontext) ein ungefaltetes WithElementAt(...) - Source und Index sind ja gerade erst
	// die eigenen Parameter (siehe withElementAtFromTypes: Platzhalter bleibt stehen, bis
	// Source/Index feststehen). Solange dieser Wert die Funktion nur verlässt und direkt
	// zurückgegeben wird, fällt das nicht auf. Erst wenn er an einer WEITEREN Stelle erneut als
	// Argument geprüft wird (hier useRow, in yugioh: reduceLifePoints), schlägt getTypeError zu:
	// es behandelt ein unaufgelöstes WithElementAt als Argument nicht permissiv - nur als Zieltyp
	// (getTypeError, case 'withElementAt' im zweiten switch)
	// (siehe yugioh: game-logic.jul:1105, spellTraps = oldBoard2/spellTraps.setElement(...)).
	it('set-element-with-unresolved-index-assigns-via-nested-call', () => {
		const code = `useRow = (row: List(Integer)) :> List(Integer) =>
	row
f = (row: List(Integer) index: PositiveInteger value: Integer) :> List(Integer) =>
	newRow = row.setElement(index value)
	useRow(newRow)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: dasselbe Muster wie bei withElementAt, diesmal bei Concat. Innerhalb der eigenen
	// Funktionsdefinition ist chain noch der eigene, offene Parameter (parameterReference) -
	// [...chain value] bleibt deshalb als Concat(...) stehen (concatFromTypes:
	// isDeferredType-Guard). Solange dieser Wert die Funktion nur verlässt und
	// direkt zurückgegeben wird, fällt das nicht auf. Erst wenn er an einer WEITEREN Stelle
	// erneut als Argument geprüft wird (hier useChain, in yugioh: getController), schlägt
	// getTypeError zu: es behandelt ein unaufgelöstes Concat als Argument nicht permissiv - nur
	// als Zieltyp (siehe yugioh: game-logic.jul, addChainLink: chain = [...oldChain chainLink],
	// zugewiesen an chain: Or([] List(ChainLink)), Fehler beim nachfolgenden
	// getController(newGameState5 ...)).
	it('concat-with-unresolved-source-assigns-via-nested-call', () => {
		const code = `useChain = (chain: List(Integer)) :> List(Integer) =>
	chain
f = (chain: Or([] List(Integer)) value: Integer) :> List(Integer) =>
	newChain = [
		...chain
		value
	]
	useChain(newChain)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Dasselbe Muster wie bei Concat, diesmal bei MapElements. Solange cards der eigene, offene
	// Parameter ist, bleibt der Knoten stehen. getTypeError muss ihn deshalb auch auf der
	// Argumentseite permissiv behandeln, nicht nur als Zieltyp - aufgelöst ist das Ergebnis eine
	// List aus Integern und an List(Integer) zuweisbar.
	it('map-with-unresolved-source-assigns-to-list', () => {
		const code = `g = (b: Or([] List(Integer))) => b
f = (cards: List(Integer)) =>
	g(cards.map((value: Integer index: Integer) => value))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: Innerhalb der Funktion ist state ein offener Parameter, state/boards.map(...) bleibt
	// deshalb als MapElements(...) stehen. Der Positionszugriff first(state2) → state/boards/1
	// auf diesem Platzhalter lieferte undefined, also Any, statt auf die aufgelösten Quellen zu
	// warten (siehe yugioh: game-logic.jul, returnGameCardIds → addMonsterToField).
	it('index-access-on-map-of-open-parameter-keeps-resolved-type', () => {
		const code = `Board = [x: Integer]
State = [boards: [Board Board]]
first = (state: State) => state/boards/1
f = (state: State) =>
	newBoards = state/boards.map((b = value) => b)
	state2: State = [boards = newBoards]
	first(state2)
source = assume([] State)
f(source)`;
		const parsed = parseCode(code, 'dummy.test.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
		const type = getTypeInfo(parsed.checkResult!, parsed.checked?.expressions?.at(-1))?.type;
		expect(type && typeToString(type, 0, 3)).to.equal('Board');
	});
	// Bug: Der Aufruf eines Funktions-Parameters lieferte Any statt des deklarierten Rückgabetyps,
	// weil der Parameter im Rumpf ein offener Verweis ist und kein Funktionstyp (siehe yugioh:
	// processPlayerInput$, inputSource/getInput$()).
	it('call-of-function-parameter-returns-declared-return-type', () => {
		const code = `f = (g: () :> Integer) => g()`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
		const type = getTypeInfo(parsed.checkResult!, parsed.checked?.expressions?.at(-1))?.type;
		expect(type?.julType === 'function' && typeToString(type.ReturnType, 0, 3)).to.equal('Integer');
	});
	// Bug: withElementAtFromTypes ignoriert bei Source Empty den tatsächlichen Index und liefert
	// immer ein 1-elementiges Tuple [valueType] (siehe checker.ts, case 'empty' in
	// withElementAtFromTypes) - der Wert landet damit an Position 1 statt an der wirklichen
	// Position (hier 2). Zur Laufzeit legt setElement auf einem leeren Array ein Array der Länge
	// index an (core-lib.jul: copy[Number(index) - 1] = value) - bei index 2 also mit einer Lücke
	// an Position 1 und dem Wert an Position 2. Der Zieltyp [[] Integer] bildet genau das ab (nur
	// eine Position gesetzt), ist also selbst korrekt/sound - der Fehler zeigt trotzdem, dass die
	// Positionen vertauscht sind: "Can not assign 5 to Empty" (Wert an Position 1 statt Position 2)
	// und "Can not assign Empty to Integer" (Position 2 fehlt)
	// (siehe yugioh: game-logic.jul:1332, newBoards = [].setElement(defender ...).setElement(attacker ...)).
	it('set-element-on-empty-at-literal-index-two-keeps-value-at-correct-position', () => {
		const code = `x: [[] Integer] = [].setElement(2 5)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Bug: withElementAtFromTypes' case 'empty'/'tuple' setzt bei literalem Index über das
	// bisherige Ende hinaus nur elementTypes[position - 1] = valueType - dabei bleibt ein rohes
	// JS-Array-Loch (kein {julType: 'empty'}-Objekt) an den übersprungenen Positionen. Beim
	// nächsten verketteten setElement wird dieses Tuple erneut per Spread kopiert
	// ([...existingElementTypes]); Spread "verdichtet" Löcher zu echten undefined-Werten, die
	// keine CompileTimeType-Objekte sind. Erzwingt man hier einen Typfehler (Zuweisung an
	// Integer), baut getTypeError die Fehlermeldung über typeToString, das jedes Element per
	// .map() direkt anfasst - für ein derartiges undefined-Element crasht das mit
	// "Cannot read properties of undefined (reading 'julType')" statt eine Fehlermeldung zu
	// bilden. Trat live als Absturz beim Hovern über eine solche Stelle auf.
	it('set-element-chained-on-empty-with-union-index-does-not-crash', () => {
		const code = `f = (x: Or(1 2)) :> Integer =>
	[].setElement(x true).setElement(x false)`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(() => checkTypes(parsed, {})).not.to.throw();
	});
	it('union-deduplicates-function-types', () => {
		// Zwei branches mit identischer Funktion als Rückgabetyp sollten nicht zu
		// Or(FunctionType FunctionType) führen, sondern zu einer einzigen FunctionType.
		// catchAll im 2. branch, damit das Ergebnis nicht durch das Error-in-Union-Verhalten
		// (branching ohne catchAll) verfälscht wird - das ist hier nicht das Thema des Tests.
		// Ein Integer, der nicht feststeht: Bei ?(5) wäre der Kopf [1] unerreichbar.
		const code = `x = ?(assume(5 Integer))
	[1] => (a) => a
	() => (a) => a`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		// Prüfe, dass der Rückgabetyp des Branchings kein 'or' Typ ist
		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		expect(definition).to.exist;
		expect(getTypeInfo(parsed.checkResult!, definition.value)?.type.julType).to.not.equal('or',
			'Union sollte dedupliziert werden — erwarteter Typ: function, tatsächlich: ' + getTypeInfo(parsed.checkResult!, definition.value)?.type.julType);
		expect(getTypeInfo(parsed.checkResult!, definition.value)?.type.julType).to.equal('function');
	});
	// Fehlt ein catchAll-Branch, kann `_branch` zur Laufzeit ein Error zurückgeben (siehe
	// runtime.ts). Der Rückgabetyp muss das zeigen.
	it('branching-without-catchall-adds-error-to-union', () => {
		// Ein Integer, der nicht feststeht: Bei ?(5) wäre der Kopf [1] unerreichbar.
		const code = `x = ?(assume(5 Integer))
	[1] => §eins§
	[2] => §zwei§`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const type = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		expect(type?.julType).to.equal('or',
			'Ohne catchAll muss Error Teil der Union sein — tatsächlich: ' + type?.julType);
		const choiceTypes = type?.julType === 'or' ? type.ChoiceTypes : [];
		expect(choiceTypes.some(choice => choice.julType === 'error')).to.equal(true,
			'Error fehlt in der Union: ' + choiceTypes.map(choice => choice.julType).join(', '));
	});
	// Gegenstück: Mit catchAll ist _branch nie ohne Match, Error gehört also nicht in den Typ.
	it('branching-with-catchall-has-no-error-in-union', () => {
		// Ein Integer, der nicht feststeht: Bei ?(5) wäre der Kopf [1] unerreichbar.
		const code = `x = ?(assume(5 Integer))
	[1] => §eins§
	() => §andere§`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const type = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		// Zwei verschiedene Textliterale ergeben unabhängig vom catchAll ein 'or' — geprüft wird
		// hier nur, dass darin kein 'error' als Choice auftaucht.
		const choiceTypes = type?.julType === 'or' ? type.ChoiceTypes : [type];
		expect(choiceTypes.some(choice => choice?.julType === 'error')).to.equal(false,
			'Mit catchAll darf kein Error in der Union stehen: ' + choiceTypes.map(choice => choice?.julType).join(', '));
	});
	// Ohne catchAll, aber die branches decken den ganzen deklarierten Eingabetyp bereits ab -
	// _branch kann dann nie Error zurückgeben, das muss der Checker beweisen können.
	it('branching-without-catchall-but-exhaustive-has-no-error-in-union', () => {
		const code = `f = (x: Or(1 2)) => ?(x)
	[1] => §eins§
	[2] => §zwei§`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const valueType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
			const returnType = valueType?.julType === 'function' ? valueType.ReturnType : undefined;
		const choiceTypes = returnType?.julType === 'or' ? returnType.ChoiceTypes : [returnType];
		expect(choiceTypes.some(choice => choice?.julType === 'error')).to.equal(false,
			'Vollständig abgedeckter Eingabetyp darf kein Error erzeugen: ' + choiceTypes.map(choice => choice?.julType).join(', '));
	});
	// Die Köpfe decken nur [Integer Integer] und [Text Text] ab. [Integer Text] kommt durch, obwohl
	// jede Position einzeln abgedeckt ist: _branch gibt dann Error zurück.
	it('multi-value-branching-with-uncovered-combination-has-error-in-union', () => {
		const code = `f = (a: Or(Text Integer) b: Or(Text Integer)) => ?(a b)
	(x: Integer y: Integer) => 1
	(x: Text y: Text) => 2`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const valueType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
			const returnType = valueType?.julType === 'function' ? valueType.ReturnType : undefined;
		const choiceTypes = returnType?.julType === 'or' ? returnType.ChoiceTypes : [returnType];
		expect(choiceTypes.some(choice => choice?.julType === 'error')).to.equal(true,
			'[Integer Text] fehlt, Error muss im Rückgabetyp stehen: ' + choiceTypes.map(choice => choice?.julType).join(', '));
	});
	// Die vier Köpfe decken jede Kombination ab, auch wenn keiner eine Position allein abdeckt.
	it('multi-value-branching-with-all-combinations-has-no-error-in-union', () => {
		const code = `f = (a: Or(Text Integer) b: Or(Text Integer)) => ?(a b)
	[Integer Integer] => 1
	[Integer Text] => 2
	[Text Integer] => 3
	[Text Text] => 4`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const valueType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
			const returnType = valueType?.julType === 'function' ? valueType.ReturnType : undefined;
		const choiceTypes = returnType?.julType === 'or' ? returnType.ChoiceTypes : [returnType];
		expect(choiceTypes.some(choice => choice?.julType === 'error')).to.equal(false,
			'Jede Kombination ist abgedeckt, es darf kein Error im Rückgabetyp stehen: ' + choiceTypes.map(choice => choice?.julType).join(', '));
	});
	// Motivbeispiel: Fall 3 fehlt, ohne catchAll.
	it('branching-without-catchall-non-exhaustive-has-error-in-union', () => {
		const code = `f = (x: Or(1 2 3)) => ?(x)
	[1] => §eins§
	[2] => §zwei§`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const valueType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
			const returnType = valueType?.julType === 'function' ? valueType.ReturnType : undefined;
		const choiceTypes = returnType?.julType === 'or' ? returnType.ChoiceTypes : [returnType];
		expect(choiceTypes.some(choice => choice?.julType === 'error')).to.equal(true,
			'Fall 3 fehlt, Error muss im Rückgabetyp stehen: ' + choiceTypes.map(choice => choice?.julType).join(', '));
	});
	// functionType.ReturnType wird beim functionLiteral immer auf inferredReturnType gesetzt,
	// auch wenn ein deklarierter Rückgabetyp vorhanden und die Prüfung fehlerfrei ist (die
	// Prüfung vergleicht nur, sie ersetzt nichts). Ist der inferierte Typ Any (weil irgendwo im
	// Rumpf etwas nicht aufgelöst werden konnte), sehen alle Aufrufer Any statt des engeren
	// deklarierten Typs - und Any ist bei jeder Zuweisbarkeitsprüfung permissiv, ein Fehler
	// bleibt also aus. Deshalb hier eine direkte Typ-Inspektion statt einer Fehlerprüfung.
	it('function-return-type-uses-declared-type-not-inferred-any', () => {
		const code = `f = () :> Integer =>
	x = assume(1 Any)
	x`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		const returnType = functionType?.julType === 'function' ? functionType.ReturnType : undefined;
		expect(returnType?.julType).to.equal('integer',
			'Deklarierter Rückgabetyp Integer sollte gelten, tatsächlich: ' + returnType?.julType);
	});
	// Ein Spread innerhalb eines List-Literals muss den tatsächlichen Elementtyp der gespreadeten
	// Quelle übernehmen (nicht zu Any verbreitern) - sonst ein falscher returnTypeMismatch wie in
	// yugioh/game-logic.jul (updatePendingTriggers, activatableGameCardIds).
	it('list-literal-spread-collapses-to-list', () => {
		// List-Spreads sollten sich zu einer List zusammensetzen (unbekannte Länge bleibt unbekannt)
		const code = `f = (values: List(Integer)) =>
	[
		...values
		§"hello"§
	]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		const rawReturnType = functionType && functionType.julType === 'function' ? functionType.ReturnType : undefined;
		// Ohne Annotation bleibt der Rückgabetyp ein aufschiebbarer Concat-Knoten (für die
		// präzise Auflösung am Aufrufort) - resolvePlaceholders liefert die deklarationsseitige,
		// verbreiterte Anzeige, wie beim Hover über die Funktion selbst.
		const returnType = rawReturnType && resolvePlaceholders(rawReturnType);

		// Erwartet: List(Union(Integer, Text))
		expect(returnType?.julType).to.equal('list',
			'List-Spread sollte zu einer List werden, tatsächlich: ' + returnType?.julType);
		if (returnType && returnType.julType === 'list') {
			expect(returnType.ElementType.julType).to.equal('or',
				'ElementType sollte Union sein (Integer | Text), tatsächlich: ' + returnType.ElementType.julType);
		}
	});

	// Fund in yugioh (game-logic.jul, allGameCardIds): Or([] List(X)) ist das Idiom für eine
	// möglicherweise leere Liste (CLAUDE.md) - ihr julType ist 'or', nicht 'list'. Umgesetzt in
	// getSpreadElementTypes (checker.ts): schaut durch die Or-Choices hindurch und erkennt an
	// unterschiedlichen Choice-Längen, dass die Gesamtlänge unbestimmt ist.
	it('possibly-empty-list-spread-collapses-to-list', () => {
		const code = `f = (hand: Or([] List(Integer)) spellTraps: [Integer Integer] field: Integer) =>
	[
		...hand
		...spellTraps
		field
	]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		const rawReturnType = functionType && functionType.julType === 'function' ? functionType.ReturnType : undefined;
		const returnType = rawReturnType && resolvePlaceholders(rawReturnType);

		expect(returnType?.julType).to.equal('list',
			'Or([] List)-Spread sollte zu einer List werden, tatsächlich: ' + returnType?.julType);
		if (returnType && returnType.julType === 'list') {
			expect(returnType.ElementType.julType).to.equal('integer',
				'ElementType sollte Integer sein, tatsächlich: ' + returnType.ElementType.julType);
		}
	});

	// Ein Tupeltyp ist geschlossen: [Integer] hat genau ein
	// Element, List(Integer) ist keine Teilmenge davon. Sonst verschwindet die List aus einer Union
	// mit einem Tupel, und die Länge der Union gilt danach fälschlich als 1.
	it('length-of-spread-of-possibly-empty-list-is-not-constant', () => {
		expectCheck(`f = (l: Or([] List(Integer)) entry: Integer) =>
	extended = [...l entry]
	?(extended.length().greaterInteger(100))
		[true] => 1
		[false] => 2`);
	});
	it('length-of-union-of-tuple-literal-and-list-is-not-constant', () => {
		expectCheck(`f = (l: List(Integer) n: Integer b: Boolean) =>
	x = ?(b)
		[true] => [n]
		[false] => l
	?(x.length().greaterInteger(1))
		[true] => 1
		[false] => 2`);
	});
	it('union-of-tuple-literal-and-list-keeps-later-elements', () => {
		expectCheck(`f = (l: List(Integer) n: Integer b: Boolean) =>
	x = ?(b)
		[true] => [n]
		[false] => l
	?(x.getElement(2))
		[Empty] => 0
		[Integer] => 1`);
	});
	// Länge und Index eines Tupeltyps sind exakt, auch bei einer Annotation. Das gilt schon heute
	// und muss nach dem Schließen so bleiben.
	it('length-of-annotated-tuple-is-its-element-count', () => {
		expectResolvedReturnType('f = (t: [Integer]) => t.length()', '1');
	});
	it('element-after-annotated-tuple-is-empty', () => {
		expectResolvedReturnType('f = (t: [Integer]) => t.getElement(2)', 'Empty');
	});
	it('length-of-tuple-literal-is-exact', () => {
		expectResolvedReturnType('f = (n: Integer) => [n].length()', '1');
	});
	// Geschlossen: ein längeres Tupel und eine List passen nicht auf einen Tupeltyp.
	it('longer-tuple-is-not-assignable-to-tuple-type', () => {
		expectErrorCodes('x: [Integer Integer] = [1 2 3]', [ErrorCode.definitionTypeMismatch]);
	});
	it('list-is-not-assignable-to-tuple-type', () => {
		expectErrorCodes(`f = (l: List(Integer)) =>
	u: [Integer] = l
	u`, [ErrorCode.definitionTypeMismatch]);
	});
	it('longer-tuple-argument-is-not-assignable-to-tuple-parameter', () => {
		expectErrorCodes(`f = (t: [Integer]) => t
f([1 2])`, [ErrorCode.argumentTypeMismatch]);
	});
	it('shorter-tuple-is-not-assignable-to-tuple-type', () => {
		expectErrorCodes('x: [Integer Integer] = [1]', [ErrorCode.definitionTypeMismatch]);
	});
	it('tuple-is-assignable-to-list-type', () => {
		expectErrorCodes('x: List(Integer) = [1 2 3]', []);
	});
	// Ein unbenannter Kopf ist eine Parameterliste, kein Datentupel: Er nennt die Argumente, die er
	// braucht, und lässt weitere zu.
	it('unnamed-head-has-parameters-type', () => {
		expectParamsJulType('f = [Integer] => 1', 'parameters');
	});
	it('unnamed-head-of-branch-has-parameters-type', () => {
		expectParamsJulType(`f = (x: Any) => ?(x)
	[Integer] => 1
2`, 'parameters', 0);
	});
	// Ein Kopf wird wie das Listenliteral ausgegeben, aus dem er entstanden ist, nicht als
	// Parameterliste mit leeren Namen.
	it('unnamed-head-is-printed-as-list', () => {
		expectLastTypeString('f = [Integer] => 1', '[Integer] -> 1');
	});
	// Ein Feld mit ? kann fehlen, gelesen ergibt es Empty oder den Wert.
	it('optional-field-read-includes-empty', () => {
		expectResolvedReturnType('f = (x: [a: Integer b?: Text]) => x/b', 'Or(Empty Text)');
	});
	// ein Feld, das fehlen darf, steht mit ? im Typ
	it('optional-field-is-shown-with-question-mark', () => {
		expectResolvedReturnType('f = (x: [a: Integer b?: Text]) => x', '[\n  a: Integer\n  b?: Text\n]');
	});
	it('unnamed-head-with-two-positions-is-printed-as-list', () => {
		expectLastTypeString('f = [Integer Text] => 1', '[Integer Text] -> 1');
	});
	// Gegenproben, die schon heute grün sind: Ein Kopf mit weniger Positionen als Argumenten passt
	// weiter, auch auf die zweistellige Signatur von map.
	it('unnamed-head-fits-callback-with-more-arguments', () => {
		expectErrorCodes('r = [1 2].map([Integer] => 1)', []);
	});

	// a.filterMap(...) und [...a].filterMap(...) müssen denselben Elementtyp liefern - a wird nur
	// zwischenzeitlich in ein neues List-Literal gespreadet, nicht verändert. Der Spread-Zweig
	// (checker.ts, case 'list') bestimmt den ElementType für das neue Literal über a's Typ, und a
	// ist als Parameter der noch nicht aufgerufenen Funktion ein unaufgelöster Platzhalter - der
	// darf dabei nicht auf Any verbreitert werden.
	it('spread-of-generic-list-parameter-keeps-element-type', () => {
		const code = `myFn = (a: List(Or([] Integer))) =>
	c = a.filterMap((value) => value)
	b = [...a].filterMap((value) => value)
	[b c]
`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const fnDef = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const fnLiteral = fnDef.value as ParseFunctionLiteral;
		const cDef = fnLiteral.body[0] as ParseSingleDefinition;
		const bDef = fnLiteral.body[1] as ParseSingleDefinition;

		const cType = getTypeInfo(parsed.checkResult!, cDef.value)?.type;
		const bType = getTypeInfo(parsed.checkResult!, bDef.value)?.type;

		expect(cType && typeToString(resolvePlaceholders(cType), 0, 5)).to.equal(
			'Or(Empty List(Integer))');
		expect(bType && typeToString(resolvePlaceholders(bType), 0, 5)).to.equal(
			'Or(Empty List(Integer))');
	});

	// Der Parser kürzt Bruchliterale nicht (TODO in parser.ts), deshalb bekommen zwei
	// Schreibweisen derselben Zahl verschiedene Typen. Das verletzt 'gleiche Werte, gleiche
	// Typen' schon ohne constant folding und würde mit der Faltung in den Checker
	// durchschlagen. Erwartet wird der gekürzte Bruch, bei Nenner 1 ein Integer-Literal.
	it('fraction-literals-are-reduced', () => {
		const code = `a = 0.5
b = 0.50
c = 1.0`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		const typeOf = (index: number) => {
			const def = parsed.checked?.expressions?.[index] as ParseSingleDefinition;
			const type = getTypeInfo(parsed.checkResult!, def.value)?.type;
			return type && typeToString(resolvePlaceholders(type), 0, 5);
		};
		expect(typeOf(0)).to.equal(typeOf(1));
		expect(typeOf(2)).to.equal('1');
	});

	// Grosser Zieltyp (Dictionary mit vielen Feldern) in der Fehlermeldung wird gekürzt
	// (checker.ts maxFieldsInTypeDump) statt alle Felder aufzulisten. Wert ist ein Integer
	// statt eines dictionaryLiteral, damit keine Feld-Elaboration greift und der Zieltyp
	// direkt (ungekürzt wäre er 20 Zeilen lang) in den Header gerendert wird.
	it('large-dictionary-type-in-error-message-is-truncated', () => {
		const fieldNames = Array(20).fill(null).map((_, i) => `field${i}`);
		const fieldDeclarations = fieldNames.map(name => `${name}: Integer`).join(' ');
		const code = `x: [${fieldDeclarations}] = 5`;

		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.[0];

		expect(error?.message).to.include('# and 15 more fields',
			`Zieltyp sollte nach maxFieldsInTypeDump gekuerzt sein:\n${error?.message}`);
	});

	// Fund in yugioh (draw() liefert GameState statt des deklarierten GameBoard): fehlt einem
	// Dictionary-Ziel ein Feld komplett, gibt es keinen Wert zum Vergleichen - der erwartete Typ
	// steht bereits an der Zieltyp-Deklaration selbst. TypeScript/Rust/Elm/GHC schreiben ihn dort
	// deshalb nicht noch einmal aus, TypeScript sammelt mehrere fehlende Felder zusätzlich in
	// einer Zeile. Siehe docs/missing-field-message-format.md. Keine separate Elaboration-Zeile
	// je fehlendem Feld (Fund Session 2026-09-10): ohne Feld-Ausdruck gibt es keine präzisere
	// Position als die Hauptmeldung schon zeigt - eine zweite CompilerError wäre nur Verdopplung.
	it('missing-fields-are-collected-in-one-line', () => {
		const code = `T = [a: Integer b: Text c: Boolean]
x: T = [a = 1]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const messages = parsed.checked?.errors.map(error => error.message);
		expect(messages).to.deep.equal([
			'Definition type mismatch.\nCan not assign [a: 1] to T.\n  Missing fields: \'b\', \'c\'.',
		]);
	});
	// Fund in jul-examples/yugioh/game-logic.jul (Session 2026-09-10): bei verschachtelten
	// Dictionary-Literalen erzeugte das frühere Zwei-Diagnosen-Modell (volle Kette an der
	// AEUSSEREN Position + Elaboration mit dem inneren Teil der Kette an der PRÄZISEN Position)
	// denselben Text zweimal - bei mehreren Verschachtelungsebenen mit dem Rust-Code-Frame (C2)
	// zwei fast komplette, sich überlappende Frames. TypeScript/Rust/Elm lösen das strukturell
	// anders (siehe docs/error-message-elaboration.md): EINE Diagnose, deren Position beim
	// rekursiven Abstieg durch die Literale auf die innerste noch vorhandene, tatsächlich
	// falsche Stelle wandert (hier: der Wert §wrong§ im inneren Literal) - die Kette bleibt
	// vollständig, aber nur einmal (findInnermostErrorPosition in checker.ts).
	//
	// Außerdem (echtes yugioh-Fehlerbild): die Typ-Kette liest sich aussen nach innen ("Can not
	// assign X to Outer." vor "... to Inner." vor "... to Integer."), aber die "Invalid value for
	// field"-Zeilen hängen alle ans Ende, in umgekehrter Verschachtelungs-Reihenfolge (innerstes
	// Feld zuerst) - man muss sie im Kopf wieder der richtigen Ebene der Typ-Kette zuordnen statt
	// sie direkt an der Stelle zu lesen, wo sie hingehören. TypeScript interleaved das (Feldname
	// direkt vor dem Fehler, den er erklärt) UND rückt jede Zeile eine Ebene tiefer ein, je
	// weiter man in die Verschachtelung absteigt - ohne Einrückung bleibt bei 3+ Ebenen (wie im
	// echten Fund: GameState -> boards -> GameBoard -> activatableGameCardIds) unklar, welche
	// Zeile zu welcher Tiefe gehört. Umgesetzt in getDictionaryFieldError/indentLines.
	it('field-name-precedes-the-type-mismatch-it-explains', () => {
		const code = `Inner = [a: Integer]
Outer = [inner: Inner]
x: Outer = [inner = [a = §wrong§]]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const messages = parsed.checked?.errors.map(error => error.message);
		expect(messages).to.deep.equal([
			[
				'Definition type mismatch.',
				'Can not assign [inner: [a: §wrong§]] to Outer.',
				'  Invalid value for field \'inner\'',
				'    Can not assign [a: §wrong§] to Inner.',
				'      Invalid value for field \'a\'',
				'        Can not assign §wrong§ to Integer.',
			].join('\n'),
		]);
	});

	// Fund im echten yugioh-Fehlerbild (Session 2026-09-10): typeToString hat für mehrzeilige
	// Typen (Tupel/Dictionary) eine EIGENE Einrückung (`bracketedExpressionToString`, Tabs, own
	// depth-Zähler ab 0), die nichts von der Kettentiefe weiss, in die sie via indentLines
	// eingebettet wird - Tabs und Leerzeichen mischen sich, die Verschachtelung sieht zufällig
	// aus statt konsistent. Ziel: typeToString nutzt dieselbe Leerzeichen-Einheit wie indentLines
	// (2 Leerzeichen), dann fügt sich die eigene Einrückung sauber in jede Einbettungstiefe.
	// Umgesetzt in bracketedExpressionToString (indentUnit).
	it('multiline-type-dump-uses-the-same-indent-unit-as-the-surrounding-chain', () => {
		const code = `Inner = [a: [Integer Integer Integer Integer Integer Integer Integer Integer Integer Integer Integer Integer]]
x: Inner = [a = []]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const messages = parsed.checked?.errors.map(error => error.message);
		expect(messages).to.deep.equal([
			[
				'Definition type mismatch.',
				'Can not assign [a: Empty] to Inner.',
				'  Invalid value for field \'a\'',
				'    Can not assign Empty to [',
				...Array<string>(12).fill('      Integer'),
				'    ].',
			].join('\n'),
		]);
	});

	// Fund/Plan Session 2026-09-10 (docs/error-message-elaboration.md): Tupel-/Listen-Literale
	// bekommen dieselbe Elaboration wie Dictionary-Literale - ein falsches Element markiert
	// nur das Element selbst, nicht die ganze Definition (findInnermostErrorPosition, Fall
	// value.type === 'list').
	it('tuple-literal-element-error-points-at-the-element-not-the-whole-definition', () => {
		const code = 'x: [Integer Integer Integer] = [1 §wrong§ 3]';
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([
			{
				code: ErrorCode.definitionTypeMismatch,
				message: 'Definition type mismatch.\nCan not assign §wrong§ to Integer.',
				startRowIndex: 0,
				startColumnIndex: 34,
				endRowIndex: 0,
				endColumnIndex: 41,
			},
		]);
	});

	// Dieselbe Elaboration am Aufruf: ein falsches Argument markiert nur dieses Argument,
	// nicht den ganzen Aufruf samt Argumentliste.
	it('argument-error-points-at-the-argument-not-the-whole-call', () => {
		const code = `f = (a: Integer b: GreaterInteger(0)) => a
f(1 0)`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([
			{
				code: ErrorCode.argumentTypeMismatch,
				message: 'Argument type mismatch.\nInvalid value for parameter \'b\'\n  Can not assign 0 to GreaterInteger(0).',
				startRowIndex: 1,
				startColumnIndex: 4,
				endRowIndex: 1,
				endColumnIndex: 5,
			},
		]);
	});

	// Die Fehlerposition folgt dem Typ, den die Stelle verlangt: auch hinter einem Spread, solange
	// jede Position dasselbe verlangt, und in einer Union, wenn nur ein Zweig passen kann.
	// marked ist der Text, den die einzige Meldung markieren soll.
	const expectErrorMarks = reportAtCaller((code: string, marked: string) => {
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		const errors = parsed.checked?.errors ?? [];
		expect(errors).to.have.length(1);
		const error = errors[0]!;
		const rows = code.split('\n');
		const markedText = error.startRowIndex === error.endRowIndex
			? rows[error.startRowIndex]!.slice(error.startColumnIndex, error.endColumnIndex)
			: '(mehrzeilig)';
		expect(markedText).to.equal(marked);
	});
	it('error-position-list-element-after-spread', () => {
		expectErrorMarks('xs: List(Integer) = [1]\nl: List(Integer) = [...xs §x§]', '§x§');
	});
	it('error-position-rest-argument-after-spread', () => {
		expectErrorMarks('g = (...ns: List(Integer)) => ns\nxs: List(Integer) = [1]\ng(...xs §x§)', '§x§');
	});
	it('error-position-dictionary-field-in-union', () => {
		expectErrorMarks('h: Or([] [a: Integer]) = [a = §x§]', '§x§');
	});
	it('error-position-list-element-in-union', () => {
		expectErrorMarks('l: Or([] List(Integer)) = [1 §x§]', '§x§');
	});
	it('error-position-argument-field-in-union', () => {
		expectErrorMarks('g = (o: Or([] [a: Integer])) => o\ng([a = §x§])', '§x§');
	});
	it('error-position-prefix-argument-field', () => {
		expectErrorMarks('g = (o: [a: Integer]) => o\nx = [a = §x§].g()', '§x§');
	});

	// Der Aufruf wird gegen den ungelösten Argumenttyp geprüft (areArgsAssignableTo bekommt
	// argsType bewusst ungelöst). Suchte die Positionssuche nur auf dem gelösten Typ, fände sie
	// den gemeldeten Fehler nicht wieder und fiele auf den ganzen Aufruf zurück.
	it('argument-error-points-at-the-argument-for-unresolved-argument-types', () => {
		const code = `g = (b: Or([] List(Text))) => b
f = (cards: List(Integer)) =>
	g(cards.map((value: Integer index: Integer) => value))`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors[0];
		expect(error?.code).to.equal(ErrorCode.argumentTypeMismatch);
		expect([error?.startColumnIndex, error?.endColumnIndex]).to.deep.equal([3, 54]);
	});

	// Fund: Fehlermeldung für Definitions mit verschachtelten Type-Mismatch ist verwirrend.
	// Sie sagt "Can not assign newGameState to [...]", aber newGameState ist der Name
	// der Definition, nicht der Wert, der zugewiesen wird. Das Problem liegt tiefer in
	// einem Feld, und die erste Zeile sollte nicht vom Definitionsnamen sprechen.
	// Umgesetzt: wenn detaillierte Fehler vorhanden sind (z.B. "Invalid value for field X"),
	// skippen wir die erste "Can not assign X to Y" Zeile, die verwirrend ist.
	it('definition-error-first-line-should-not-name-the-definition', () => {
		// Vereinfacht aus dem yugioh-Fehler: newGameState mit einem fehlerhaften Feld boards
		const code = `newGameState: [boards: [a: Integer b: Integer]] = [
	boards = []
]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.[0];

		// Nach dem Fix: erste Zeile nach "Definition type mismatch." sollte mit
		// "Invalid value for field" anfangen, nicht "Can not assign newGameState"
		const lines = error?.message.split('\n') ?? [];
		const secondLine = lines[1] ?? '';
		expect(secondLine).to.include('Invalid value for field',
			`Zweite Zeile sollte "Invalid value for field" sein, aber ist: ${secondLine}\nGanze Message:\n${error?.message}`);
	});

	it('assigned-value-alias-name-should-not-appear-as-type-name', () => {
		// Realer yugioh-Fehler: "Can not assign newGameState to GameState." - newGameState
		// ist der Name der Definition, die den Wert hält, kein Typname. aliasName wird für
		// jede Dictionary-Definition gesetzt (auch für normale Werte), aber beim Ausdrucken
		// der argumentsType-Seite (der tatsächliche Wert) darf er nicht verwendet werden -
		// nur die targetType-Seite (der erwartete Typ) darf ihren Alias zeigen.
		const code = `GameState = [board: Integer]
newGameState: GameState = [
	board = []
]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.[0];

		expect(error?.message).not.to.include('newGameState to GameState',
			`Definitionsname darf nicht als Typ auf der linken Seite erscheinen: ${error?.message}`);
	});

	// Fund im echten yugioh-Fehlerbild (Session 2026-09-10): Ziel Or(Empty List(Integer)),
	// Wert List(Text) - der List-gegen-List-Zweig in getTypeError gibt den Element-Fehler
	// unverändert durch, ohne ihn als "Can not assign List(X) to List(Y)." zu umhüllen (anders
	// als der dictionaryLiteral-Fall). Im Or-Ziel stehen dadurch zwei Fehler ohne erkennbaren
	// Zusammenhang nebeneinander: "Can not assign List(Text) to Empty." (Choice Empty) und roh
	// "Can not assign Text to Integer." (Choice List(Integer), ohne "das war in einer Liste").
	it('list-element-error-is-wrapped-with-the-enclosing-list-types', () => {
		const code = `f = (y: List(Text)) =>
	x: List(Integer) = y
	x`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.[0];
		expect(error?.message).to.include('Can not assign List(Text) to List(Integer).',
			`Element-Fehler sollte mit dem umschliessenden List-Typ-Paar eingeleitet werden: ${error?.message}`);
	});

	// Fund im echten yugioh-Fehlerbild (Session 2026-09-10): Ziel Or(Empty List(Integer))
	// (Idiom "möglicherweise leere Liste"), Wert List(Or(Integer Empty)) (Idiom "Liste mit
	// möglicherweise fehlenden Einträgen") - strukturell verschieden, aber leicht zu verwechseln.
	// Bisher wurden ALLE Or-Choices einzeln gegen den Wert geprüft und ALLE Fehler gezeigt,
	// auch der triviale/uninteressante ("List ist kein Empty") - der eigentlich relevante Choice
	// (List(Integer)) ging darin unter, und der volle Or-Zieltyp war nirgends sichtbar (TS/Flow-
	// Vorbild: Ziel-Union vollständig im Kopf zeigen, dann nur den strukturell nächsten Choice
	// vertiefen statt alle Choices einzeln durchzukauen).
	it('or-target-shows-full-union-and-elaborates-only-the-closest-choice', () => {
		const code = `f = (y: List(Or(Integer Empty))) =>
	x: Or(Empty List(Integer)) = y
	x`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.[0];

		expect(error?.message).to.include('Or(Empty List(Integer))',
			`Der volle Or-Zieltyp sollte sichtbar bleiben: ${error?.message}`);
		expect(error?.message).not.to.include('to Empty.',
			`Der triviale/uninteressante Choice (List ist kein Empty) sollte nicht als eigene Zeile erscheinen: ${error?.message}`);
	});

	it('tuple-literal-spread-flattens-elements', () => {
		// Tuple-Spreads sollten Element-für-Element eingefügt werden
		const code = `f = (myTuple: [Integer Text]) =>
	[
		...myTuple
		[a = 1]
	]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		const rawReturnType = functionType && functionType.julType === 'function' ? functionType.ReturnType : undefined;
		const returnType = rawReturnType && resolvePlaceholders(rawReturnType);

		// Erwartet: [Integer, Text, [a: Integer]]
		if (!returnType || returnType.julType !== 'tuple') {
			throw new Error(`Return type sollte Tuple sein, ist aber: ${returnType?.julType}`);
		}
		expect(returnType.ElementTypes.length).to.equal(3, 'Tuple sollte 3 Elemente haben (2 aus Spread + 1 literal)');
		expect(returnType.ElementTypes[0]?.julType).to.equal('integer', 'Element 0 sollte integer sein');
		expect(returnType.ElementTypes[1]?.julType).to.equal('text', 'Element 1 sollte text sein');
		expect(returnType.ElementTypes[2]?.julType).to.equal('dictionaryLiteral', 'Element 2 sollte dictionaryLiteral sein');
	});
	it('dictionary-literal-spread-merges-fields', () => {
		// Dictionary-Spreads sollten Felder aus dem Source in den Target mergen
		const code = `T = [a: Integer b: Text]
f = (source: T) => [
	...source
	c = true
]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const definition = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		const returnType = functionType && functionType.julType === 'function' ? functionType.ReturnType : undefined;

		// Erwartet: dictionaryLiteral mit 3 Feldern: [a: Integer, b: Text, c: Boolean]
		expect(returnType?.julType).to.equal('dictionaryLiteral',
			'Return type sollte dictionaryLiteral sein, tatsächlich: ' + returnType?.julType);
		if (returnType && returnType.julType === 'dictionaryLiteral') {
			expect(Object.keys(returnType.Fields).length).to.equal(3,
				'Sollte 3 Felder haben (a, b, c)');
			expect(returnType.FieldTypes['a']?.julType).to.equal('integer',
				'Feld a sollte integer sein');
			expect(returnType.FieldTypes['b']?.julType).to.equal('text',
				'Feld b sollte text sein');
			expect(returnType.FieldTypes['c']?.julType).to.equal('booleanLiteral',
				'Feld c sollte booleanLiteral sein');
		}
	});
	it('dictionary-type-spread-merges-fields', () => {
		const code = `SourceType = [x: Integer y: Text]
TargetType = [...SourceType z: Boolean]`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const targetDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const targetType = getTypeInfo(parsed.checkResult!, targetDef.value)?.type;
		expect(targetType && typeToString(resolvePlaceholders(targetType), 0, 0)).to.equal(
			'TypeOf([\n  x: Integer\n  y: Text\n  z: Boolean\n])');
	});
	// Die Tiefenregel in typeToString (nur die äußerste Ebene ausschreiben, darunter den Namen
	// zeigen) greift nur, wenn der Typ einen aliasName trägt. Gesetzt wird der bisher allein für
	// Dictionary- und Funktionstypen - ein per Or/And definierter Typ verliert seinen Namen und
	// wird in jeder Position voll ausgepackt, obwohl er genauso benannt geschrieben wurde.
	it('type-alias-name-survives-for-union-definitions', () => {
		const code = `ZoneIndex = Or(1 2 3)
Target = [
	zone: ZoneIndex
	zones: List(ZoneIndex)
]`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const targetDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const targetType = getTypeInfo(parsed.checkResult!, targetDef.value)?.type;
		expect(targetType && typeToString(resolvePlaceholders(targetType), 0, 0)).to.equal(
			'TypeOf([\n  zone: ZoneIndex\n  zones: List(ZoneIndex)\n])');
	});
	// Ein benannter Union-Typ als Choice einer weiteren Union behält seinen Namen in der Anzeige,
	// obwohl createNormalizedUnionType die inneren Choices in die äußere Union hineinzieht.
	// Or([] X) ist die Standardschreibweise für "optional", der Fall trifft also fast jedes
	// optionale Feld.
	it('type-alias-name-survives-flattening-into-an-outer-union', () => {
		const code = `ZoneIndex = Or(1 2 3)
Target = [
	zone: Or([] ZoneIndex)
	other: Integer
]`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const targetDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const targetType = getTypeInfo(parsed.checkResult!, targetDef.value)?.type;
		expect(targetType && typeToString(resolvePlaceholders(targetType), 0, 0)).to.equal(
			'TypeOf([\n  zone: Or(Empty ZoneIndex)\n  other: Integer\n])');
	});
	// And(X Obermenge) ändert die Menge nicht: createNormalizedIntersectionType liefert X, aber
	// aufgelöst statt wie geschrieben. Der Alias fehlt danach in der Anzeige, obwohl er im Code
	// steht - anders als bei Or(Alias 2) und And(Alias Any), die den Namen behalten.
	const expectFieldAliasShown = reportAtCaller((definitions: string, fieldType: string, shown: string) => {
		const parsed = parseCode(`${definitions}\nTarget = [a: ${fieldType}]`, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const expressions = parsed.checked?.expressions ?? [];
		const targetDef = expressions[expressions.length - 1] as ParseSingleDefinition;
		const targetType = getTypeInfo(parsed.checkResult!, targetDef.value)?.type;
		expect(targetType && typeToString(resolvePlaceholders(targetType), 0, 0)).to.equal(
			`TypeOf([a: ${shown}])`);
	});
	it('type-alias-name-survives-intersection-with-superset', () => expectFieldAliasShown(
		'Pos = PositiveInteger', 'And(Pos Integer)', 'Pos'));
	it('type-alias-name-survives-intersection-with-superset-first', () => expectFieldAliasShown(
		'Pos = PositiveInteger', 'And(Integer Pos)', 'Pos'));
	it('type-alias-name-survives-intersection-with-itself', () => expectFieldAliasShown(
		'Pos = PositiveInteger', 'And(Pos Pos)', 'Pos'));
	it('type-alias-name-survives-intersection-of-union-with-superset', () => expectFieldAliasShown(
		'Idx = Or(1 2 3)', 'And(Idx Integer)', 'Idx'));
	it('type-alias-name-survives-intersection-of-range-with-superset', () => expectFieldAliasShown(
		'Rng = And(GreaterInteger(0) LessInteger(4))', 'And(Rng Integer)', 'Rng'));
	// Ein Typalias, der sich selbst nennt, fällt lautlos auf Any zurück: beim Konstruieren seines
	// Werts ist die Definition noch nicht fertig, es gibt nichts einzusetzen. Kein Fehler, kein
	// sichtbarer Unterschied - die Rekursion verschwindet einfach aus dem Typ, und jeder Zugriff
	// über children liefert danach Any statt eines Baumknotens.
	it('recursive-type-alias-keeps-the-self-reference', () => {
		const code = `Tree = [
	value: Integer
	children: Or([] List(Tree))
]`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);

		const treeDef = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const treeType = getTypeInfo(parsed.checkResult!, treeDef.value)?.type;
		expect(treeType && typeToString(resolvePlaceholders(treeType), 0, 0)).to.equal(
			'TypeOf([\n  value: Integer\n  children: Or(Empty List(Tree))\n])');
	});
	// Gegenstück zum Tree-Test: eine Selbstreferenz, die durch keinen datentragenden Konstruktor
	// läuft, beschreibt keinen Typ. Die Gleichung Bad = Or(Integer Bad) wird von jeder Obermenge
	// von Integer erfüllt, hat also keine eindeutige Lösung. Nichts wird beim Prüfen kleiner,
	// weshalb derselbe Fall auch die Endlosrekursion wäre. Heute bleibt er stumm und liefert Any.
	it('unproductive-type-cycle-is-reported', () => {
		const code = 'Bad = Or(Integer Bad)';
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.have.lengthOf(1);
		expect(parsed.checked?.errors[0]?.message).to.equal(
			'Circular type definition \'Bad\'. A type can only refer to itself through a field, list, tuple, stream or function.');
	});
	// Ein rekursiver Typ macht den Typ zum Graph mit Zyklus. Werden zwei davon verglichen, landet
	// jeder Schritt über die Alias-Knoten wieder beim selben Paar - ohne Besuchsmenge endet das im
	// Stack Overflow, im Language Server also als Absturz beim Tippen. Die einzige Annahme, unter
	// der der Vergleich terminiert: ein Paar, das bereits geprüft wird, gilt als zuweisbar.
	it('comparing-two-recursive-types-terminates', () => {
		const code = `Tree = [
	value: Integer
	children: Or([] List(Tree))
]
Tree2 = [
	value: Integer
	children: Or([] List(Tree2))
]
f = (t: Tree) => t
g = (t: Tree2) => f(t)`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Dieselbe Zyklusfalle auf dem zweiten Vergleichspfad: createNormalizedUnionType dedupliziert
	// über typeEquals, und das steigt bei zwei rekursiven Choices genauso im Kreis ab. Eigener
	// Test, weil getTypeError und typeEquals getrennte Rekursionen sind - ein Schutz im einen
	// deckt den anderen nicht ab.
	it('deduplicating-recursive-types-in-a-union-terminates', () => {
		const code = `Tree = [
	value: Integer
	children: Or([] List(Tree))
]
Tree2 = [
	value: Integer
	children: Or([] List(Tree2))
]
Both = Or(Tree Tree2)`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Die Besuchsmenge deckt nur Zyklen ab; eine sehr tiefe, nicht zyklische Verschachtelung läuft
	// an ihr vorbei und kippt irgendwann in den Stack Overflow (gemessen: ab rund 4000 Ebenen,
	// plattformabhängig). Die Notbremse muss vorher greifen und eine Diagnose liefern, statt den
	// Language Server zu killen. 150 Ebenen liegen weit jenseits jeder realen Verschachtelung.
	it('excessively-deep-type-comparison-is-reported', () => {
		const depth = 150;
		let code = 'T0 = [a: Integer]\n';
		for (let index = 1; index <= depth; index++) {
			code += `T${index} = [a: T${index - 1}]\n`;
		}
		code += 'U0 = [a: Integer]\n';
		for (let index = 1; index <= depth; index++) {
			code += `U${index} = [a: U${index - 1}]\n`;
		}
		code += `f = (t: T${depth}) => t\n`;
		code += `g = (u: U${depth}) => f(u)`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		const messages = parsed.checked?.errors.map(error => error.message) ?? [];
		expect(messages.some(message => message.includes('excessively deep'))).to.equal(
			true,
			`Erwartete Tiefen-Diagnose, bekam: ${JSON.stringify(messages)}`);
	});
	// Präfix-Argument eines Methodenaufrufs im Funktionsrumpf: `values` ist dort ein
	// parameterReference, wird aber eager über resolvePlaceholders auf den deklarierten Typ
	// List(Any) zurückgefaltet. Damit steht der Rückgabetyp von `second` schon bei der
	// Deklaration als Any fest, und der Aufruf mit einem konkreten Tuple kann die Präzision
	// nicht mehr zurückholen - obwohl getElement sie über ElementAt(TypeOf(values) index)
	// exakt berechnen könnte. Geprüft wird der Typ, nicht die Fehlerliste: über Fehler ist
	// die Lücke unsichtbar.
	it('prefix-argument-keeps-precision-until-call', () => {
		const code = `second = (values: List(Any)) =>
	values.getElement(2)
result = [1 §a§].second()`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});

		const resultDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const resultType = getTypeInfo(parsed.checkResult!, resultDef.value)?.type;
		expect(resultType && typeToString(resolvePlaceholders(resultType), 0, 0)).to.equal('§a§');
	});
	// Gegenstück: der Index-/Namenszugriff hält den Platzhalter bereits, weil
	// dereferenceIndexFromObject/dereferenceNameFromObject den rohen Typ zuerst probieren.
	// Beide Zugriffsarten müssen dieselbe Präzision liefern - sonst stünde die willkürliche
	// Grenze "Methodenaufruf ist schlau, Feldzugriff nicht".
	it('index-access-keeps-precision-until-call', () => {
		const code = `second = (values: List(Any)) =>
	values/2
result = [1 §a§].second()`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});

		const resultDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const resultType = getTypeInfo(parsed.checkResult!, resultDef.value)?.type;
		expect(resultType && typeToString(resolvePlaceholders(resultType), 0, 0)).to.equal('§a§');
	});
	it('field-access-keeps-precision-until-call', () => {
		const code = `getX = (o: [x: Any]) =>
	o/x
result = [x = §a§].getX()`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});

		const resultDef = parsed.checked?.expressions?.[1] as ParseSingleDefinition;
		const resultType = getTypeInfo(parsed.checkResult!, resultDef.value)?.type;
		expect(resultType && typeToString(resolvePlaceholders(resultType), 0, 0)).to.equal('§a§');
	});
	// Fund aus yugioh/game-logic.jul:136 (10.09.2026): cardEffect/mandatoryTriggers.getElement(
	// effectIndex), effectIndex kommt aus einem Feld, das als Integer deklariert ist, nicht als
	// PositiveInteger. Vorher lautlos verschluckt: der Feldzugriff auf einen Parameter bleibt
	// bis zur Auflösung ein nestedReference, und getTypeError war dafür permissiv (kein Fehler
	// bedeutete dort nicht "zuweisbar"). Jetzt wird vor der Prüfung aufgelöst (wie bei concat/
	// withElementAt), der Fehler wird sichtbar.
	it('field-access-on-parameter-reports-mismatch-after-resolving', () => {
		const code = `PendingTrigger = [effectIndex: Integer]
getEffect = (values: List(Any) trigger: PendingTrigger) =>
	values.getElement(trigger/effectIndex)`;
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.have.lengthOf(1);
		expect(parsed.checked?.errors[0]?.message).to.equal(
			'Argument type mismatch.\nInvalid value for parameter \'index\'\n  Can not assign Integer to GreaterInteger(0).');
	});
	// Gegenstück zu 'core-lib parses without errors' für die Checker Stufe.
	// Regression: Die core-lib definiert die builtInSymbols selbst und muss daher ohne oberen
	// Scope gecheckt werden. Sonst stand ihre Symboltabelle doppelt im Scope Stack und jede
	// Definition wurde als alreadyDefinedInUpperScope gemeldet (94 Scheinfehler im Editor).
	it('core-lib checks without errors', () => {
		const parsed = parseFile(coreLibPath);
		checkTypes(parsed, {});
		expect(parsed.checked!.errors).to.deep.equal([]);
	});

	function getNativeFieldsTypeOf(code: string): ReturnType<typeof getNativeFieldsType> {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		return getNativeFieldsType(getFileCheckResult(parsed), parsed.syntax.symbols, 'MyError');
	}

	it('native-Felder: ein Record-Typ-Literal wird gelesen', () => {
		const fieldsType = getNativeFieldsTypeOf('MyError = native(Type §_Error§ [message: Text])');
		expect(typeToString(fieldsType, 0, 0)).to.equal('[message: Text]');
	});

	it('native-Felder: ohne Record-Typ-Literal wirft es', () => {
		expect(() => getNativeFieldsTypeOf('MyError = native(Type §_Error§ Text)')).to.throw('MyError');
	});

	it('native-Felder: ohne Fields wirft es', () => {
		expect(() => getNativeFieldsTypeOf('MyError = native(Type §_Error§)')).to.throw('MyError');
	});
	// Hält den Befund fest, der zu den Purity-Pfeilen geführt hat (docs/pure-functions.md,
	// "Stand"): früher trug jede core-lib-Funktion pure: true, weil functionTypeLiteral das
	// hart setzte - auch log und currentDate, die offensichtlich nicht pure sind. Seit der
	// Migration kommt die Purity aus dem geschriebenen Pfeil.
	function purityOf(name: string): TypePurity | undefined {
		const type = getSymbolTypeInfo(coreLibCheckResult, builtInSymbols[name])?.type;
		return type && isFunctionType(type) ? type.purity : undefined;
	}

	it('core-lib: log und currentDate sind nicht pure', () => {
		expect(purityOf('log')).to.equal('impure');
		expect(purityOf('currentDate')).to.equal('impure');
		expect(purityOf('add')).to.equal('pure');
	});
	// Seit Schritt 3 (docs/pure-inference-umsetzung.md) wird der Rumpf inferiert und der
	// geschriebene Pfeil nach der E3-Tabelle damit abgeglichen - kein reines Durchreichen mehr.
	function purityOfDefinition(code: string, name: string): TypePurity | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const type = getTypeInfo(parsed.checkResult!, parsed.checked?.expressions
			?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === name)
			?.value)?.type;
		return type && isFunctionType(type) ? type.purity : undefined;
	}
	// Für die beiden "Rumpf unbekannt"-Fälle der Tabelle: nur über eine Closure erreichbar
	// (E2, "outer"s Parameter ist für die zurückgegebene innere Funktion fremd), da eine
	// Top-Level-Funktion den eigenen Parameter immer als rein zählen darf (E1).
	function innerPurityOf(code: string): TypePurity | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const outer = parsed.checked?.expressions
			?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'outer')
			?.value;
		const inner = outer?.type === 'functionLiteral' ? outer.body[outer.body.length - 1] : undefined;
		const type = getTypeInfo(parsed.checkResult!, inner)?.type;
		return type && isFunctionType(type) ? type.purity : undefined;
	}

	// E3-Tabelle, Zeile "-> ": beweisbar rein bleibt stumm pure, beweisbar unrein wird zu impure
	// und meldet JUL5101 (Schritt 4, eigene Tests weiter unten), unbekannt bleibt stumm pure
	// (ungeprüfte Zusicherung).
	it('-> mit beweisbar reinem Rumpf bleibt pure', () => {
		expect(purityOfDefinition('f = (a: Integer) -> Integer => a', 'f')).to.equal('pure');
	});
	it('-> mit beweisbar unreinem Rumpf wird zu impure', () => {
		expect(purityOfDefinition('f = () -> Any => log()', 'f')).to.equal('impure');
	});
	it('-> mit unentscheidbarem Rumpf bleibt pure (ungeprüfte Zusicherung)', () => {
		expect(innerPurityOf('outer = (cb: () :> Any) => () -> Any => cb()')).to.equal('pure');
	});
	// E3-Tabelle, Zeile "~>": bleibt immer impure, unabhängig vom Rumpf.
	it('~> bleibt impure, auch bei beweisbar reinem Rumpf', () => {
		expect(purityOfDefinition('f = () ~> Integer => 1', 'f')).to.equal('impure');
	});
	// E3-Tabelle, Zeile ":> oder kein Pfeil": das Inferenzergebnis ersetzt die Zusicherung.
	it(':> mit beweisbar reinem Rumpf wird zu pure', () => {
		expect(purityOfDefinition('f = (a: Integer) :> Integer => a', 'f')).to.equal('pure');
	});
	it('Funktion ohne Pfeil mit beweisbar reinem Rumpf wird zu pure', () => {
		expect(purityOfDefinition('f = (a) => a', 'f')).to.equal('pure');
	});
	it('Funktion ohne Pfeil mit beweisbar unreinem Rumpf wird zu impure', () => {
		expect(purityOfDefinition('f = () => log()', 'f')).to.equal('impure');
	});
	it('Funktion ohne Pfeil mit unentscheidbarem Rumpf bleibt unknown', () => {
		expect(innerPurityOf('outer = (cb: () :> Any) => () => cb()')).to.equal('unknown');
	});
	// Ein fremder (aus einer äußeren Funktion geschlossener) Parameter macht die Weitergabe nicht
	// pauschal unentscheidbar, sondern nur so weit, wie sein deklarierter Typ überhaupt eine
	// Funktion sein kann - ein Integer ist nie aufrufbar und kann die Weitergabe nicht unrein
	// machen. Ohne diese Unterscheidung wäre praktisch jede geschachtelte Funktion, die einen
	// äußeren Wert weiterreicht, unentscheidbar.
	it('fremder Parameter mit nicht-funktionalem Typ ist rein weitergebbar (nested)', () => {
		expect(innerPurityOf('outer = (a: Integer) => () => a.add(1)')).to.equal('pure');
	});
	// Derselbe Fall in der Branch-Variante - das ist die Struktur von
	// jul-examples/fibonacci/fibonacci.jul, hier ohne Rekursion. Eine zweite, unabhängige Ursache:
	// im Branch ist a durch das Narrowing kein parameterReference mehr, sondern der verengte Typ
	// (And(a Not(0))) - getArgumentPurity muss auch in and/or absteigen.
	it('fremder Parameter mit nicht-funktionalem Typ ist rein weitergebbar (branch)', () => {
		expect(purityOfDefinition(`f = (a: Integer) =>
	?(a)
		[0] => 0
	subtract(a 1)`, 'f')).to.equal('pure');
	});
	// Der Dummy-Rumpf (native) importierter TS-Funktionen ist keine Aussage über das JS
	// dahinter - die Inferenz greift nicht, auch nicht mit @pure, das der Rumpf sonst bestätigen
	// oder widerlegen müsste.
	it('aus TypeScript importierte Funktion mit @pure wird nicht inferiert', () => {
		const tsPath = 'imported.ts';
		const parsed = parseCode('/** @pure */\nexport function imported(x: number): number { return x; }\n', tsPath);
		checkTypes(parsed, { [tsPath]: parsed });
		const type = getTypeInfo(parsed.checkResult!, parsed.checked?.expressions
			?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'imported')
			?.value)?.type;
		expect(type && isFunctionType(type) ? type.purity : undefined).to.equal('pure');
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	// Schritt 4 (docs/pure-inference-umsetzung.md): JUL5101, gemeldet nur gegen einen echten
	// Widerspruch, nicht gegen einen bloß unentscheidbaren Rumpf.
	it('JUL5101: -> mit beweisbar unreinem Rumpf wird gemeldet', () => {
		const parsed = parseCode('f = () -> Any => log()', 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.have.lengthOf(1);
		expect(parsed.checked?.errors?.[0]?.code).to.equal(ErrorCode.purityMismatch);
	});
	it('JUL5101: -> über einem unentscheidbaren Rumpf meldet nichts', () => {
		const parsed = parseCode('outer = (cb: () :> Any) => () -> Any => cb()', 'dummy.jul');
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
	});
	it('JUL5101: der Fehler steht an der Aufrufstelle, nicht an der ganzen Funktion', () => {
		const code = `f = () -> Any =>
	1
	log()`;
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const error = parsed.checked?.errors?.find(e => e.code === ErrorCode.purityMismatch);
		expect(error).to.not.equal(undefined);
		// Die Funktion selbst spannt Zeile 0-2 auf - steht der Fehler an "log()" (Zeile 2), nicht
		// an der ganzen Funktion (die bei Zeile 0 begänne), ist die Position korrekt verengt.
		expect(error?.startRowIndex).to.equal(2);
		expect(error?.relatedInformation?.message).to.equal('Declared as pure here.');
	});

	// Schritt 7: die Argument-Regel hat in dieser Hälfte noch keinen Konsumenten (der kommt erst
	// mit dem Constant Folding) - getCallPurity wird deshalb direkt getestet, an einem
	// functionCall-Knoten, den letzten im Code, statt über einen sichtbaren Effekt.
	function callPurityOf(code: string): Purity | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		function findLastCall(expression: PositionedExpression): ParseFunctionCall | undefined {
			return forEachChild(expression, findLastCall)
				?? (expression.type === 'functionCall' ? expression : undefined);
		}
		let lastCall: ParseFunctionCall | undefined;
		parsed.checked?.expressions?.forEach(expression => {
			lastCall = findLastCall(expression) ?? lastCall;
		});
		const functionType = getTypeInfo(parsed.checkResult!, lastCall?.functionExpression)?.type;
		const prefixArgumentType = getTypeInfo(parsed.checkResult!, lastCall?.prefixArgument)?.type;
		const argsType = getTypeInfo(parsed.checkResult!, lastCall?.arguments)?.type;
		if (!functionType || !isFunctionType(functionType) || !argsType) {
			return undefined;
		}
		return getCallPurity(functionType, bindReceiver(prefixArgumentType, argsType));
	}

	it('map(add ...) ist pure', () => {
		expect(callPurityOf('map([1 2] add)')).to.equal('pure');
	});
	it('map(log ...) ist impure', () => {
		expect(callPurityOf('map([1 2] log)')).to.equal('impure');
	});
	it('map(myFn ...) mit unknown Callback ist impure (konservativ)', () => {
		expect(callPurityOf(`someFn = () ~> Any => log()
myFn = () :> Any => someFn()
map([1 2] myFn)`)).to.equal('impure');
	});
	it('toDictionary mit einem reinen und einem unreinen Callback ist impure', () => {
		expect(callPurityOf(`toDictionary(
	[§a§ §b§]
	(value index) -> value
	(value index) ~> log(value)
)`)).to.equal('impure');
	});
	it('add(2 3) ist pure (keine Funktionsargumente)', () => {
		expect(callPurityOf('add(2 3)')).to.equal('pure');
	});
	it('f = map, dann f(add ...) ist pure (die Regel arbeitet am Typ, nicht am Symbol)', () => {
		expect(callPurityOf(`f = map
f([1 2] add)`)).to.equal('pure');
	});
	// Schritt 1: die drei Lücken der bisherigen Argument-Regel.
	it('unreine Funktion im Prefix-Argument ist impure', () => {
		expect(callPurityOf(`imp = () ~> Any => 1
apply = (cb: () :> Any) -> Any => cb()
imp.apply()`)).to.equal('impure');
	});
	// Direkt an getCallPurityInfo statt über Quelltext: eine bedingt reine Zielfunktion ist
	// Voraussetzung dafür, dass die Argument-Regel überhaupt greift (nur pureIfArgsPure löst sie
	// aus, nicht mehr jede -> Funktion unabhängig davon, ob sie ihr Argument überhaupt benutzt).
	it('getCallPurityInfo: unreine Funktion in einem Dictionary-Argument ist impure', () => {
		const conditionallyPureFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const impureFieldType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'impure');
		const dictionaryArgType = createCompileTimeDictionaryLiteralType(toRequiredFields({ cb: impureFieldType }), true);
		const argsType = createCompileTimeTupleType([dictionaryArgType]);
		expect(getCallPurityInfo(conditionallyPureFunctionType, argsType)).to.equal('impure');
	});
	// Eine Spread-Argumentliste wird zu List(Type), nicht zu einem Tuple mit einem Element je
	// Position - getArgumentPurity kann dann nicht mehr in die einzelnen Argumente absteigen und
	// bleibt bei 'unknown', selbst wenn jedes einzelne Element für sich pure wäre. getCallPurity
	// faltet das zweiwertig auf 'impure' ab, weil nur ein Beweis als pure zählt.
	it('getCallPurity: Spread-Argumentliste (List, kein Tuple) ist impure, weil sie nicht mehr durchrutscht', () => {
		const conditionallyPureFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const pureFieldType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pure');
		const listArgsType = createCompileTimeListType(pureFieldType);
		expect(getCallPurity(conditionallyPureFunctionType, listArgsType)).to.equal('impure');
	});
	it('getCallPurityInfo: Spread-Argumentliste ist unknown, nicht impure', () => {
		const conditionallyPureFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const listArgsType = createCompileTimeListType(builtinEmpty);
		expect(getCallPurityInfo(conditionallyPureFunctionType, listArgsType)).to.equal('unknown');
	});
	it('getCallPurityInfo: Weitergabe des eigenen Parameters ist pure', () => {
		const ownFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const ownParameter = createParameterReference('cb', 0);
		ownParameter.functionRef = ownFunctionType.identity;
		const argsType = createCompileTimeTupleType([ownParameter]);
		expect(getCallPurityInfo(ownFunctionType, argsType, ownFunctionType.identity)).to.equal('pure');
	});
	it('getCallPurityInfo: Weitergabe eines Parameters ohne Eigentümer-Kontext ist unknown', () => {
		const ownFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const someParameter = createParameterReference('cb', 0);
		someParameter.functionRef = ownFunctionType.identity;
		const argsType = createCompileTimeTupleType([someParameter]);
		expect(getCallPurityInfo(ownFunctionType, argsType)).to.equal('unknown');
	});
	it('getCallPurityInfo: Weitergabe eines fremden Parameters ist unknown', () => {
		const ownFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const otherFunctionType = createCompileTimeFunctionType(builtinEmpty, builtinEmpty, 'pureIfArgsPure');
		const foreignParameter = createParameterReference('cb', 0);
		foreignParameter.functionRef = otherFunctionType.identity;
		const argsType = createCompileTimeTupleType([foreignParameter]);
		expect(getCallPurityInfo(ownFunctionType, argsType, ownFunctionType.identity)).to.equal('unknown');
	});

	// Vierter Purity-Zustand pureIfArgsPure: rein, sofern die übergebenen Funktionsargumente
	// rein sind. Trägt künftig, was heute unsichtbar in getCallPurityInfo steckt.
	it('map trägt bedingte Purity, kein pure', () => {
		expect(purityOf('map')).to.equal('pureIfArgsPure');
	});
	it('map(add ...) bleibt pure', () => {
		expect(callPurityOf('map([1 2] add)')).to.equal('pure');
	});
	it('map(log ...) bleibt impure', () => {
		expect(callPurityOf('map([1 2] log)')).to.equal('impure');
	});
	it('-> ignoriert die Argumente: unbedingte Zusicherung', () => {
		expect(callPurityOf(`imp = () ~> Any => 1
f = (cb: () :> Any) -> Any => 1
f(imp)`)).to.equal('pure');
	});
	it('Nutzer-HOF, die den eigenen Parameter aufruft, wird bedingt rein', () => {
		expect(purityOfDefinition('apply = (cb: () :> Any) -> Any => cb()', 'apply')).to.equal('pureIfArgsPure');
	});
	it('Parameteraufruf in einem Branch-Zweig macht die Funktion bedingt rein', () => {
		expect(purityOfDefinition(`apply = (cb: () :> Any n: Integer) -> Any =>
	?(n)
		[0] => 1
	cb()`, 'apply')).to.equal('pureIfArgsPure');
	});
	it('bedingt reine Nutzer-HOF mit unreinem Argument ist impure', () => {
		expect(callPurityOf(`imp = () ~> Any => 1
apply = (cb: () :> Any) -> Any => cb()
imp.apply()`)).to.equal('impure');
	});
	// Anders als im vorigen Test ruft f hier cb tatsächlich auf und wird dadurch selbst
	// pureIfArgsPure - erst das macht die Argument-Regel an dieser Aufrufstelle scharf: map ist
	// selbst pureIfArgsPure und zählt als Argument-Wert (nicht als Aufruf) wie unknown.
	it('bedingt reine Funktion als Wert weitergegeben zählt als unknown', () => {
		expect(callPurityOf(`f = (cb: () :> Any) -> Any => cb()
f(map)`)).to.equal('impure');
	});
	it('unbekannter Callback bleibt unknown, auch bei reinen Datenargumenten', () => {
		expect(innerPurityOf('outer = (cb: (x: Integer) :> Any) => () => cb(5)')).to.equal('unknown');
	});

	// docs/pure-inference-umsetzung.md Schritt 2: der Rumpf-Walker. Läuft direkt auf dem bereits
	// geprüften Baum, unabhängig von der Verdrahtung in case 'functionLiteral' (Schritt 3).
	function bodyPurityOf(code: string, definitionName = 'f'): Purity | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const definition = parsed.checked?.expressions
			?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === definitionName);
		const value = definition?.value;
		if (value?.type !== 'functionLiteral') {
			return undefined;
		}
		const functionType = getTypeInfo(parsed.checkResult!, value)?.type;
		if (!functionType || !isFunctionType(functionType)) {
			return undefined;
		}
		return inferBodyPurity(parsed.checkResult!, value.body, functionType.identity).purity;
	}

	// Für die Closure-Fälle (E2): der Rumpf, dessen Purity geprüft wird, ist die ZURÜCKGEGEBENE
	// innere Funktion von "outer", nicht "outer" selbst.
	function innerBodyPurityOf(code: string): Purity | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		const definition = parsed.checked?.expressions
			?.find((expression): expression is ParseSingleDefinition =>
				expression.type === 'definition' && expression.name.name === 'outer');
		const outerValue = definition?.value;
		if (outerValue?.type !== 'functionLiteral') {
			return undefined;
		}
		const inner = outerValue.body[outerValue.body.length - 1];
		if (inner?.type !== 'functionLiteral') {
			return undefined;
		}
		const functionType = getTypeInfo(parsed.checkResult!, inner)?.type;
		if (!functionType || !isFunctionType(functionType)) {
			return undefined;
		}
		return inferBodyPurity(parsed.checkResult!, inner.body, functionType.identity).purity;
	}

	it('konstanter Rumpf ist pure', () => {
		expect(bodyPurityOf('f = (a: Integer) => a')).to.equal('pure');
	});
	it('Aufruf von log ist impure', () => {
		expect(bodyPurityOf('f = () => log()')).to.equal('impure');
	});
	// Kein Fall mehr "Aufruf einer :>-Funktion ist unknown" mit einem einfachen (nicht über eine
	// Closure oder TypeScript geschlossenen) g: seit der Verdrahtung in Schritt 3 wird jedes
	// beweisbar reine g selbst zu -> - :> überlebt nur noch als Closure über einen fremden
	// Parameter (E2, siehe unten) oder als TypeScript-Import (E6, siehe "Verdrahtung"-Suite unten).
	it('erzeugtes, aber nicht aufgerufenes unreines Literal ist pure', () => {
		expect(bodyPurityOf('f = () => () ~> Any => log()')).to.equal('pure');
	});
	it('sofort aufgerufenes unreines Literal ist impure', () => {
		expect(bodyPurityOf(`f = () =>
	g = () ~> Any => log()
	g()`)).to.equal('impure');
	});
	it('Branching mit einem unreinen Zweig ist impure', () => {
		expect(bodyPurityOf(`f = (x: Or(1 2)) => ?(x)
	[1] -> Integer => 1
	[2] ~> Integer => log(2)`)).to.equal('impure');
	});
	it('Branching mit einer unreinen Referenz als Zweig ist impure', () => {
		expect(bodyPurityOf(`onOne = (n: 1) -> Integer => 1
onTwo = (n: 2) ~> Integer => log(n)
f = (x: Or(1 2)) => ?(x)
	onOne
	onTwo`)).to.equal('impure');
	});
	it('Closure über einen fremden Parameter als Wert ist pure', () => {
		expect(innerBodyPurityOf('outer = (cb: () :> Any) => () => cb')).to.equal('pure');
	});
	it('Closure über einen fremden Parameter als Aufruf ist unknown', () => {
		expect(innerBodyPurityOf('outer = (cb: () :> Any) => () => cb()')).to.equal('unknown');
	});
	it('direkte Rekursion ohne log ist pure', () => {
		expect(bodyPurityOf('f = (n: Integer) => f(n)')).to.equal('pure');
	});
	it('direkte Rekursion mit log ist impure', () => {
		expect(bodyPurityOf('f = (n: Integer) => f(log(n))')).to.equal('impure');
	});
	it('Weitergabe des eigenen Parameters an map ist pure', () => {
		expect(bodyPurityOf('f = (cb: () :> Any) => map([1 2] cb)')).to.equal('pure');
	});
	// id gibt x nur zurück, ruft es nicht auf - id selbst bleibt beweisbar pure (-> ist eine
	// unbedingte Zusicherung, keine Argumentprüfung), auch wenn das übergebene Dictionary
	// eine unreine Funktion enthält. Unrein wäre erst ein Aufruf des Rückgabewerts.
	it('log tief in einem Dictionary-Argument bleibt pure, weil id es nur durchreicht', () => {
		expect(bodyPurityOf(`id = (x) -> Any => x
f = () => id([cb = log])`)).to.equal('pure');
	});
	//#region Invalid
	// Ein Ausdruck mit gemeldetem Fehler hat den Typ Invalid, nicht Any: Any hieße "unbekannt".
	it('invalid-undefinierter-name', () => {
		expectLastTypeString(`x = undefinedName
x`, 'Invalid', [
			{
				code: ErrorCode.notDefined,
				message: "'undefinedName' is not defined.",
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 17,
			},
		]);
	});
	it('invalid-feld-auf-invalid', () => {
		expectLastTypeString(`x = undefinedName
x/foo`, 'Invalid', [
			{
				code: ErrorCode.notDefined,
				message: "'undefinedName' is not defined.",
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 17,
			},
		]);
	});
	it('invalid-aufruf-einer-nichtfunktion', () => {
		expectLastTypeString(`f = 1
f(2)`, 'Invalid', [
			{
				code: ErrorCode.valueIsNotFunction,
				message: 'Expected a function to call.\nCan not assign 1 to Any :> Any.',
				startRowIndex: 1,
				startColumnIndex: 0,
				endRowIndex: 1,
				endColumnIndex: 1,
			},
		]);
	});
	// Gegenprobe: Any ohne Fehler bleibt Any.
	it('any-ohne-fehler-bleibt-any', () => {
		expectLastTypeString(`x = assume(1 Any)
x`, 'Any');
	});
	// Ein Parameter-Element mit gemeldetem Fehler ist wie Any ein catchAll: Er ist nicht beweisbar
	// unerreichbar, und die Meldung käme zum gemeldeten Fehler hinzu.
	it('invalid-parameterelement-ist-nicht-unerreichbar', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		[1] => §a§
		[undefinedName] => §b§`, {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 3,
					startColumnIndex: 3,
					endRowIndex: 3,
					endColumnIndex: 16,
				},
			],
		});
	});
	// Ein Typoperator mit gemeldetem Fehler im Operanden ist selbst ungültig. Sonst rechnet er mit
	// dem Fehler wie mit Any, und aus Not(Any) wird Never.
	it('not-invalid-meldet-keine-folgefehler', () => {
		expectCheck('a: Not(undefinedName) = 1', {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 0,
					startColumnIndex: 7,
					endRowIndex: 0,
					endColumnIndex: 20,
				},
			],
		});
	});
	it('without-invalid-meldet-keine-folgefehler', () => {
		expectCheck('a: Without(undefinedName Integer) = 1', {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 0,
					startColumnIndex: 11,
					endRowIndex: 0,
					endColumnIndex: 24,
				},
			],
		});
	});
	it('and-invalid-meldet-keine-folgefehler', () => {
		expectCheck('a: And(undefinedName Integer) = §t§', {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 0,
					startColumnIndex: 7,
					endRowIndex: 0,
					endColumnIndex: 20,
				},
			],
		});
	});
	// Gegenproben: ohne Fehler rechnen die Operatoren mit Any wie bisher.
	it('or-invalid-meldet-nur-den-fehler', () => {
		expectCheck('a: Or(undefinedName Integer) = §t§', {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 0,
					startColumnIndex: 6,
					endRowIndex: 0,
					endColumnIndex: 19,
				},
			],
		});
	});
	it('not-any-bleibt-never', () => {
		expectCheck('a: Not(Any) = 1', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign 1 to Not(Any).',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 15,
				},
			],
		});
	});
	it('and-any-bleibt-neutral', () => {
		expectCheck('a: And(Any Integer) = §t§', {
			errors: [
				{
					code: ErrorCode.definitionTypeMismatch,
					message: 'Definition type mismatch.\nCan not assign §t§ to Integer.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 25,
				},
			],
		});
	});
	// Ein vorheriger Branch mit gemeldetem Fehler im Parametertyp fängt nichts sicher ab: Der
	// folgende Branch ist nicht beweisbar unerreichbar.
	it('branch-vorheriger-parametertyp-invalid-macht-nachfolger-nicht-unerreichbar', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		(u: undefinedName) => 1
		(i: Integer) => 2`, {
			errors: [
				{
					code: ErrorCode.notDefined,
					message: "'undefinedName' is not defined.",
					startRowIndex: 2,
					startColumnIndex: 6,
					endRowIndex: 2,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Ein Scrutinee mit gemeldetem Fehler passt zu jedem Branch, der Rückgabetyp bleibt die
	// Vereinigung der Branches und enthält kein Error.
	it('branch-scrutinee-invalid-ergebnis-ohne-error', () => {
		expectLastTypeString(`a = undefinedName
r = ?(a)
	(i: Integer) => 1
	(t: Text) => 2
r`, 'Or(1 2)', [
			{
				code: ErrorCode.notDefined,
				message: "'undefinedName' is not defined.",
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 17,
			},
		]);
	});
	// Typfunktionen: ein Operand mit gemeldetem Fehler macht das Ergebnis ungültig, statt mit Any zu
	// rechnen oder den Fehler in einen Knoten zu verpacken.
	it('typfunktion-lengthof-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('LengthOf(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-elementat-index-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('ElementAt([1 2] undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-indexrange-start-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('IndexRange(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-indexrange-ende-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('IndexRange(1 undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-mapelements-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('MapElements(undefinedName Integer)', 'TypeOf(Invalid)');
	});
	it('typfunktion-concat-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('Concat(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-concat-zweiter-operand-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('Concat([1] undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-add-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('Add(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-greaterinteger-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('GreaterInteger(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-lessinteger-invalid-ist-invalid', () => {
		expectTypeWithUndefinedName('LessInteger(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-and-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('And(undefinedName Integer)', 'TypeOf(Invalid)');
	});
	it('typfunktion-or-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('Or(undefinedName Integer)', 'TypeOf(Invalid)');
	});
	it('typfunktion-not-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('Not(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-typeof-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('TypeOf(undefinedName)', 'TypeOf(Invalid)');
	});
	it('typfunktion-elementat-quelle-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('ElementAt(undefinedName 1)', 'TypeOf(Invalid)');
	});
	it('typfunktion-withelementat-wert-bleibt-container-invalid-bleibt-invalid', () => {
		expectTypeWithUndefinedName('WithElementAt([1 2] 1 undefinedName)', 'TypeOf([Invalid 2])');
	});
	// Der Aufruf eines Werts mit gemeldetem Fehler ist selbst ungültig, nicht Any.
	it('invalid-aufruf-eines-invalid-werts', () => {
		expectLastTypeString(`x = undefinedName
y = x(1)
y`, 'Invalid', [
			{
				code: ErrorCode.notDefined,
				message: "'undefinedName' is not defined.",
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 17,
			},
		]);
	});
	// Gegenprobe: der Aufruf eines Any-Werts bleibt Any.
	it('any-aufruf-eines-any-werts-bleibt-any', () => {
		expectLastTypeString(`x = assume(1 Any)
y = x(1)
y`, 'Any');
	});
	// Unvollständiger Code: Der Parser hat den Fehler gemeldet, der Ausdruck ist ungültig.
	it('invalid-aufruf-ohne-funktion', () => {
		expectLastTypeStringOfIncompleteCode(`x = 1
x.`, 'Invalid', [
			{
				code: ErrorCode.invalidName,
				message: 'Invalid name',
				startRowIndex: 1,
				startColumnIndex: 2,
				endRowIndex: 1,
				endColumnIndex: 2,
			},
		]);
	});
	it('invalid-nestedreference-ohne-schluessel', () => {
		expectLastTypeStringOfIncompleteCode(`x = [a = 1]
x/`, 'Invalid', [
			{
				code: ErrorCode.expectedNestedKey,
				message: 'Expected a nested key',
				startRowIndex: 1,
				startColumnIndex: 1,
				endRowIndex: 1,
				endColumnIndex: 2,
			},
		]);
	});
	it('invalid-index-null', () => {
		expectLastTypeStringOfIncompleteCode(`x = [1 2]
x/0`, 'Invalid', [
			{
				code: ErrorCode.invalidIndexSyntax,
				message: 'Invalid index 0, indexes start at 1',
				startRowIndex: 1,
				startColumnIndex: 2,
				endRowIndex: 1,
				endColumnIndex: 3,
			},
		]);
	});
	it('invalid-aufruf-einer-funktion-mit-leerem-rumpf', () => {
		expectLastTypeStringOfIncompleteCode(`f = () =>
f()`, 'Invalid', [
			{
				code: ErrorCode.expectedExpression,
				message: 'expression expected after =>',
				startRowIndex: 0,
				startColumnIndex: 7,
				endRowIndex: 0,
				endColumnIndex: 9,
			},
		]);
	});
	// Ein Import, dessen Pfad nicht bestimmbar ist, ist ungültig: Der Fehler ist gemeldet, und die
	// importierten Werte sind unbekannt, nicht Any.
	it('invalid-import-mit-leerem-pfad', () => {
		expectLastTypeStringOfIncompleteCode(`x = import(§§)
x`, 'Invalid', [
			{
				code: ErrorCode.dynamicImportNotAllowed,
				message: 'dynamic import not allowed',
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 14,
			},
		]);
	});
	it('invalid-import-mit-dynamischem-pfad', () => {
		expectLastTypeStringOfIncompleteCode(`a = §./x.jul§
x = import(a)
x`, 'Invalid', [
			{
				code: ErrorCode.dynamicImportNotAllowed,
				message: 'dynamic import not allowed',
				startRowIndex: 1,
				startColumnIndex: 4,
				endRowIndex: 1,
				endColumnIndex: 13,
			},
		]);
	});
	// Eine Definition, deren Wert der Parser nicht umsetzen konnte, hat den Typ Invalid, nicht Any.
	it('invalid-definition-ohne-wert', () => {
		expectLastTypeStringOfIncompleteCode(`x = [...]
x`, 'Invalid', [
			{
				code: ErrorCode.assignedValueMissingForDefinition,
				message: 'assignedValue missing for definition',
				startRowIndex: 0,
				startColumnIndex: 0,
				endRowIndex: 0,
				endColumnIndex: 4,
			},
			{
				code: ErrorCode.unparsedRestOfRow,
				message: `Unexpected '['. Expected end of row.`,
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 9,
			},
		]);
	});
	it('invalid-definition-mit-unvollstaendigem-dictionary', () => {
		expectLastTypeStringOfIncompleteCode(`d = [a = 1 b =]
d`, 'Invalid', [
			{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ].',
				startRowIndex: 0,
				startColumnIndex: 12,
				endRowIndex: 0,
				endColumnIndex: 12,
			},
			{
				code: ErrorCode.invalidBracketedExpression,
				message: 'could not convert bracketedExpression to ValueExpression',
				startRowIndex: 0,
				startColumnIndex: 4,
				endRowIndex: 0,
				endColumnIndex: 12,
			},
			{
				code: ErrorCode.unparsedRestOfRow,
				message: `Unexpected ' '. Expected end of row.`,
				startRowIndex: 0,
				startColumnIndex: 12,
				endRowIndex: 0,
				endColumnIndex: 15,
			},
		]);
	});
	// Ein Kopf mit gemeldetem Fehler verengt den Wert nicht: x bleibt im Branch, was es war. Sonst
	// würde aus dem Fehler im Kopf ein ungültiger Wert und mit ihm der ganze Rückgabetyp.
	it('invalid-kopf-verengt-nicht', () => {
		expectLastTypeString(`f = (x: Integer) =>
	?(x)
		[undefinedName] => x
	0
f`, '(x: Integer) -> Or(TypeOf(x) 0)', [
			{
				code: ErrorCode.notDefined,
				message: "'undefinedName' is not defined.",
				startRowIndex: 2,
				startColumnIndex: 3,
				endRowIndex: 2,
				endColumnIndex: 16,
			},
		]);
	});
	//#endregion Invalid
});

// Der letzte Ausdruck ist immer `r = <Aufruf>`, geprüft wird der Typ von r - Faltung meldet nie
// etwas, deshalb ist "keine neue Diagnose" jeweils Teil der Prüfung (errors muss leer bleiben).
describe('constant folding', () => {
	function typeOfLastDefinition(code: string): string | undefined {
		const parsed = parseCode(code, 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.deep.equal([]);
		const expressions = parsed.checked?.expressions ?? [];
		const last = expressions[expressions.length - 1] as ParseSingleDefinition;
		const type = getTypeInfo(parsed.checkResult!, last.value)?.type;
		return type && typeToString(resolvePlaceholders(type), 0, 5);
	}

	//#region 5a Faltung greift

	it('subtract(5 3) faltet zu 2', () => {
		expect(typeOfLastDefinition('r = subtract(5 3)')).to.equal('2');
	});
	it('Variablen tragen ihren Literaltyp: add(x 3) faltet zu 8', () => {
		expect(typeOfLastDefinition('x = 5\nr = add(x 3)')).to.equal('8');
	});
	it('combineTexts faltet Text-Argumente', () => {
		expect(typeOfLastDefinition('r = combineTexts([§x§ §y§] §-§)')).to.equal('§x-y§');
	});
	it('Prefixargument wird mitgefaltet', () => {
		expect(typeOfLastDefinition('r = 2.add(3)')).to.equal('5');
	});
	it('Rest-Parameter wird gefaltet', () => {
		expect(typeOfLastDefinition('r = add(2 3)')).to.equal('5');
	});
	// Ein Dictionary ordnet nach den Parameternamen, in Parameterreihenfolge.
	it('benannte Argumente werden gefaltet', () => {
		expect(typeOfLastDefinition('r = subtract(minuend = 5 subtrahend = 3)')).to.equal('2');
	});
	it('benannte Argumente mit Prefixargument werden gefaltet', () => {
		expect(typeOfLastDefinition('r = 5.subtract(subtrahend = 3)')).to.equal('2');
	});
	it('benannte Argumente einer Nutzerfunktion werden gefaltet', () => {
		expect(typeOfLastDefinition(`f = (a: Integer b: Integer) => subtract(a b)
r = f(a = 5 b = 3)`)).to.equal('2');
	});
	it('parseFloat faltet einen validen Text', () => {
		expect(typeOfLastDefinition('r = parseFloat(§1.5§)')).to.equal('1.5f');
	});
	it('parseFloat faltet zu Error bei ungültigem Text (zurückgegebener Error, kein Wurf)', () => {
		expect(typeOfLastDefinition('r = parseFloat(§abc§)')).to.equal('Error');
	});
	it('parseInteger faltet einen validen Text', () => {
		expect(typeOfLastDefinition('r = parseInteger(§-12§)')).to.equal('-12');
	});
	it('parseInteger faltet zu Error bei Nachkommastellen', () => {
		expect(typeOfLastDefinition('r = parseInteger(§1.5§)')).to.equal('Error');
	});
	it('error liefert Error', () => {
		expect(typeOfLastDefinition('r = error(§kaputt§)')).to.equal('Error');
	});
	it('das Feld message eines Errors hat den Typ Text', () => {
		expect(typeOfLastDefinition(`f = (e: Error) => e/message
R = TypeOf(f)/ReturnType`)).to.equal('TypeOf(Text)');
	});
	// Records sind geschlossen: Am Record ist message Empty.
	it('das Feld message an einem Record oder Error ist Empty oder Text', () => {
		expect(typeOfLastDefinition(`f = (x: Or([value: Integer] Error)) => x/message
R = TypeOf(f)/ReturnType`)).to.equal('TypeOf(Or(Text Empty))');
	});
	it('ein unbekanntes Feld eines Errors ist ein Fehler', () => {
		const parsed = parseCode('f = (e: Error) => e/nachricht', 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors.map(error => error.code)).to.deep.equal([ErrorCode.dereferenceFailed]);
	});
	it('slice faltet zu einem präzisen Tuple statt Or(Empty ...)', () => {
		expect(typeOfLastDefinition('r = [1 2 3].slice(2)')).to.equal('[2 3]');
	});
	it('slice außerhalb des Bereichs faltet zu Empty', () => {
		expect(typeOfLastDefinition('r = [1 2 3].slice(9)')).to.equal('Empty');
	});
	// Das Typargument (Integer) ist ein Wert vom Typ TypeOf(Integer) und für die Faltung konstant.
	it('aggregate faltet mit einem Typargument', () => {
		expect(typeOfLastDefinition('r = [1 2 3].aggregate(Integer 0 (accumulator value) => accumulator.add(value))')).to.equal('6');
	});
	it('aggregate mit leerer Liste faltet zum Startwert', () => {
		expect(typeOfLastDefinition('r = [].aggregate(Integer 7 (accumulator value) => accumulator)')).to.equal('7');
	});
	it('range faltet zu einem Tuple', () => {
		expect(typeOfLastDefinition('r = range(-1 2)')).to.equal('[-1 0 1 2]');
	});
	it('range mit gleichen Grenzen faltet zu einem Element', () => {
		expect(typeOfLastDefinition('r = range(3 3)')).to.equal('[3]');
	});
	it('range mit start größer als end faltet zu Empty', () => {
		expect(typeOfLastDefinition('r = range(3 1)')).to.equal('Empty');
	});
	it('range über die Tuple-Grenze bleibt beim deklarierten Typ', () => {
		expect(typeOfLastDefinition('r = range(1 1001)')).to.equal('Or(Empty List(Or(1 1001 And(LessInteger(1001) GreaterInteger(1)))))');
	});
	it('filter faltet mit predicate', () => {
		expect(typeOfLastDefinition(`x = [1 2 3 [] §asdf§].filter(
	(value) =>
		?(value)
			[Integer] => true
		false
)`)).to.equal('[1 2 3]');
	});
	// Ein Typalias als Parametertyp ist eine freie Referenz der Parameterliste und muss sich in
	// ein Laufzeitobjekt übersetzen lassen, sonst bleibt die ganze Funktion ungefaltet.
	it('Parametertyp Or-Alias faltet', () => {
		expect(typeOfLastDefinition('Player = Or(§x§ §o§)\nf = (p: Player) -> Boolean => p.equal(§x§)\nr = f(§x§)')).to.equal('true');
	});
	it('Parametertyp Tupel-Alias mit Or-Elementen faltet', () => {
		expect(typeOfLastDefinition('Cell = Or(§§ §x§)\nBoard = [[Cell Cell] [Cell Cell]]\nf = (b: Board) -> Boolean => b.all((row = value) => row.all((cell = value) => not(cell.equal(§§))))\nr = f([[§x§ §x§] [§x§ §x§]])')).to.equal('true');
	});
	// Ein Text aus mehreren Tokens (hier a, § und b) ergibt ein Literal ohne Trennzeichen,
	// wie es der Emitter erzeugt.
	it('Text mit §§ ist ein Literal ohne Zeilenumbruch', () => {
		expect(typeOfLastDefinition('x = §a§§b§')).to.equal('§a§§b§');
	});
	it('mehrzeiliges regex-Literal ist ein Regex mit den Gruppen aller Zeilen', () => {
		expect(typeOfLastDefinition('x = regex§\n\t^(a)\n\t(b)\n§')).to.equal('Regex(_ _)');
	});
	it('Parametertyp List-Alias faltet', () => {
		expect(typeOfLastDefinition('Numbers = List(Integer)\nf = (n: Numbers) -> Integer => n.length()\nr = f([1 2 3])')).to.equal('3');
	});
	// Eine Typfunktion wird selbst gefaltet: Pair(Integer) ist dann das Tupel, kein Alias mit Argumenten.
	it('Parametertyp aus einer Typfunktion faltet', () => {
		expect(typeOfLastDefinition('Pair = (T: Type) => [T T]\nIntPair = Pair(Integer)\nf = (p: IntPair) -> Boolean => true\nr = f([1 2])')).to.equal('true');
	});
	//#endregion 5a Faltung greift

	//#region 5b Faltung unterbleibt

	it('faltet nicht bei nicht-konstantem Argument (Funktionsparameter statt Literal)', () => {
		// Der Pfeil ist hier :> geschrieben, wird aber seit Schritt 3 durch den beweisbar reinen
		// Rumpf ersetzt (E3) - das ist nicht der Punkt dieses Tests, nur die Signatur zur
		// Identifikation. Worum es geht: add(x 3) faltet trotz Purity nicht, weil x kein
		// konstanter Wert ist.
		expect(typeOfLastDefinition('f = (x: Integer) :> Integer => add(x 3)'))
			.to.equal('(x: Integer) -> Integer');
	});
	it('faltet nicht bei log (purity impure)', () => {
		expect(typeOfLastDefinition('r = log(1)')).to.equal('Empty');
	});
	it('faltet nicht bei currentDate (purity impure)', () => {
		expect(typeOfLastDefinition('r = currentDate()')).to.equal('Date');
	});
	it('faltet nicht bei einem Callback-Argument, das nicht beweisbar rein ist (map(log ...))', () => {
		expect(typeOfLastDefinition('r = map([1 2] log)')).to.equal('[Empty Empty]');
	});
	it('faltet nicht bei einem Aufruf mit Argumenttypfehler', () => {
		// Eine Funktion mit festem Rückgabetyp, damit das Ergebnis nicht von den Argumenten abhängt.
		const parsed = parseCode('r = divideFloat(§abc§ 1.5f)', 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.have.lengthOf(1);
		const def = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const type = getTypeInfo(parsed.checkResult!, def.value)?.type;
		expect(type && typeToString(resolvePlaceholders(type), 0, 5)).to.equal('Float');
	});

	//#endregion 5b

	//#region 5c Abgleich mit den abhängigen Rückgabetypen

	// getElement, setElement, getField deklarieren ihren Rückgabetyp generisch über den
	// Aufrufort (ElementAt/WithElementAt/TypeOf(...)/ElementType); dieselben Aufrufe sind
	// zugleich mit konstanten Argumenten faltbar. Beide Mechanismen müssen übereinstimmen -
	// das ist der Riegel gegen stilles Auseinanderlaufen, den Schritt 4 sonst nicht hätte.
	it('getElement: gefalteter Wert stimmt mit dem abhängigen Typ überein', () => {
		expect(typeOfLastDefinition('r = [1 2 3].getElement(2)')).to.equal('2');
	});
	it('getElement außerhalb des Bereichs: beide Wege liefern Empty', () => {
		expect(typeOfLastDefinition('r = [1 2 3].getElement(5)')).to.equal('Empty');
	});
	it('setElement: gefalteter Wert stimmt mit dem abhängigen Typ überein', () => {
		expect(typeOfLastDefinition('r = [].setElement(2 5)')).to.equal('[Empty 5]');
	});
	it('getField: gefalteter Wert stimmt mit dem abhängigen Typ überein', () => {
		expect(typeOfLastDefinition('r = [a = 1 b = 2].getField(§a§)')).to.equal('1');
	});

	//#endregion 5c

	//#region 5d Nutzerfunktionen

	it('Nutzerfunktion mit konstantem Argument faltet', () => {
		// Eröffnungsfall, zugleich Gegenprobe zur Faltbarkeitsregel: multiply ist eine
		// native, und double ist trotzdem faltbar - die Regel hängt am emittierten
		// Slice, nicht am Aufrufgraphen.
		expect(typeOfLastDefinition(`double = (a: Integer) => a.multiply(2)
r = double(21)`)).to.equal('42');
	});

	it('freie Referenz auf eine Konstante wird in die Umgebung gebunden', () => {
		expect(typeOfLastDefinition(`factor = 3
triple = (a: Integer) => a.multiply(factor)
r = triple(7)`)).to.equal('21');
	});

	it('freie Referenz auf einen nicht konstanten Wert verhindert die Faltung', () => {
		expect(typeOfLastDefinition(`stamp = currentDate()
f = () => stamp
r = f()`)).to.equal('Date');
	});

	it('Rekursion mit Abbruchbedingung faltet', () => {
		// Wortgleich zu jul-examples/fibonacci/fibonacci.jul, damit die Rekursion echt ist.
		expect(typeOfLastDefinition(`fibonacciHelper = (
	countdown: Integer
	current: Integer
	previous: Integer
) =>
	?(countdown)
		[0] => previous
	fibonacciHelper(subtract(countdown 1) add(current previous) current)
r = fibonacciHelper(10 1 0)`)).to.equal('55');
	});

	it('Nutzerfunktion ohne konstantes Argument faltet nicht', () => {
		// Ungefaltet bleibt der Rückgabetyp von multiply stehen: Integer für Integer-Operanden,
		// kein Literal.
		expect(typeOfLastDefinition(`double = (a: Integer) => a.multiply(2)
r = (x: Integer) => double(x)`)).to.equal('(x: Integer) -> Integer');
	});

	it('eine per native definierte Funktion wird nicht gefaltet', () => {
		// myFn behauptet -> (ungeprüft, per native definiert), f ist damit rein und
		// enthält selbst kein native-Literal. Die Faltung wird also versucht und muss am
		// Umgebungsaufbau scheitern: myFn trägt weder literal noch einen Runtime-Export-Namen.
		expect(typeOfLastDefinition(`myFn = native(
	(a: Integer) -> Integer
	js§
		(a) => a
	§
)
f = (a: Integer) => myFn(a)
r = f(21)`)).to.equal('Integer');
	});

	it('nicht terminierende Rekursion faltet nicht und meldet nichts', () => {
		// Budget. Das Listen-Argument ist wesentlich: mit Dictionary-Argument liefe der Aufruf
		// über _callFunction, und der Test wäre auch mit einem Budget an der falschen Stelle
		// grün. Der erwartete Typ ist der ungefaltete Rückgabetyp - aus dem roten Lauf
		// ablesen.
		expect(typeOfLastDefinition(`spin = (n: Integer) => spin(add(n 1))
r = spin(0)`)).to.equal('Any');
	});

	it('Nutzerfunktion mit konstanten Argumenten faltet (Runtime-Export ist keine Voraussetzung mehr)', () => {
		expect(typeOfLastDefinition(
			'f = (a: Integer b: Integer) -> Integer => add(a b)\nr = f(2 3)'))
			.to.equal('5');
	});

	// Ein Parameter mit gleichem Namen wie eine äußere Definition ('factor = 99\nf = (factor:
	// Integer) => ...') ist in JUL nicht schreibbar - jede Überdeckung eines Namens aus einem
	// oberen Scope ist JUL3203, ganz unabhängig davon, ob es sich um einen Parameter oder eine
	// Definition handelt. Der Sammler kann eine solche Kollision also nie beobachten; die
	// Namensgleichheit selbst ist bereits durch den Checker ausgeschlossen.
	it('ein Parameter mit gleichem Namen wie eine äußere Definition ist JUL3203', () => {
		const parsed = parseCode('factor = 99\nf = (factor: Integer) => factor.multiply(2)\nr = f(4)', 'dummy.jul');
		expect(parsed.syntax.errors).to.deep.equal([]);
		checkTypes(parsed, {});
		expect(parsed.checked?.errors).to.have.lengthOf(1);
		expect(parsed.checked?.errors?.[0]?.code).to.equal(ErrorCode.alreadyDefinedInUpperScope);
	});

	it('eine lokale Definition ist keine freie Referenz', () => {
		expect(typeOfLastDefinition(`f = (a: Integer) =>
	step = 3
	a.multiply(step)
r = f(4)`)).to.equal('12');
	});

	// Die Typangabe eines Branches steht in dessen Parameterliste, nicht im Rumpf - eine freie
	// Referenz dort muss genauso in die Umgebung wie eine im Rumpf.
	it('freie Referenz in der Typangabe eines Branches wird in die Umgebung gebunden', () => {
		expect(typeOfLastDefinition(`isFive = (n: Integer) => n.equal(5)
f = (index: Integer) =>
	?(index)
		[isFive] => §five§
	index
r = f(5)`)).to.equal('§five§');
	});

	it('Aufruf in der Typangabe eines Branches faltet (fizz-buzz)', () => {
		expect(typeOfLastDefinition(`divisibleBy = (divisor: NonZeroInteger) =>
	(dividend: Integer) =>
		dividend.modulo(divisor).equal(0)
fizzBuzzMessage = (index: Integer) =>
	?(index)
		[divisibleBy(15)] => §FizzBuzz§
		[divisibleBy(5)] => §Buzz§
		[divisibleBy(3)] => §Fizz§
	index
r = fizzBuzzMessage(12)`)).to.equal('§Fizz§');
	});

	//#endregion 5d

	//#region 5e HOF mit Nutzerfunktionen (typeToConstantValue.case 'function')

	it('map mit Nutzer-Callback faltet', () => {
		// map erwartet den Callback-Parameter namentlich als 'value' (Kontravarianz-Vertrag,
		// siehe parameter-name-mismatch-reports-names-in-wrong-order oben).
		expect(typeOfLastDefinition(`double = (value: Integer) => value.multiply(2)
r = map([1 2 3] double)`)).to.equal('[2 4 6]');
	});

	it('map mit nicht faltbarem Callback faltet nicht', () => {
		expect(typeOfLastDefinition(`stamp = currentDate()
tag = (value: Integer) => stamp
r = map([1 2] tag)`)).to.equal('[Date Date]');
	});

	it('toDictionary mit zwei Nutzer-Callbacks faltet', () => {
		// Beide Callbacks müssen materialisiert werden, nicht nur der erste.
		expect(typeOfLastDefinition(`getKey = (value: Integer index: PositiveInteger) =>
	?(index)
		[1] => §first§
	§rest§
getValue = (value: Integer index: PositiveInteger) => value.multiply(10)
r = toDictionary([1 2] getKey getValue)`)).to.equal('[\n  first: 10\n  rest: 20\n]');
	});

	//#endregion 5e
});

//#region Bedingte Typen

// Die Definitionen f, d, s, g und n hängen nicht an der core-lib, S bis E laufen also unabhängig
// von deren Umstellung. Jeder Fall hängt h an, geprüft wird der Rückgabetyp von h.
const conditionalOneOperand = 'f = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t[Integer] => Integer\n\t\t\t() => Fraction\n\t=> a';
const conditionalTwoOperands = 'd = (a: Rational b: Rational)\n\t->\n\t\t:?(TypeOf(a) TypeOf(b))\n\t\t\t[Integer Integer] => Integer\n\t\t\t() => Fraction\n\t=> a';
// Der Kopf nennt weniger Positionen als es Operanden gibt: Er ist eine Parameterliste und lässt die
// übrigen Operanden zu, wie ein Branch-Kopf zur Laufzeit.
const conditionalHeadShorterThanOperands = 'd = (a: Rational b: Rational c: Rational)\n\t->\n\t\t:?(TypeOf(a) TypeOf(b) TypeOf(c))\n\t\t\t[Integer Integer] => Text\n\t\t\t() => Boolean\n\t=> §x§';
const conditionalVariadic ='s = (...xs: List(Rational))\n\t->\n\t\t:?(TypeOf(xs))\n\t\t\t[List(Integer)] => Integer\n\t\t\t() => Fraction\n\t=> 1';
const conditionalFirstMatch = 'g = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t[PositiveInteger] => Text\n\t\t\t[Integer] => Integer\n\t\t\t() => Fraction\n\t=> a';
const conditionalWithoutCatchAll = 'n = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t[Integer] => Integer\n\t=> 1';

describe('bedingte Typen', () => {
	function check(code: string) {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		return parsed;
	}

	/**
	 * Rückgabetyp der letzten Definition, deren Wert eine Funktion ist. Tiefe 5 wie bei
	 * typeOfLastDefinition, damit Alias-Namen (Fraction) erscheinen.
	 */
	function returnTypeOfLastDefinition(checkResult: CheckResult, expressions: ParseExpression[]): string | undefined {
		const definitions = expressions.filter((expression): expression is ParseSingleDefinition =>
			expression.type === 'definition');
		for (let index = definitions.length - 1; index >= 0; index--) {
			const type = getTypeInfo(checkResult, definitions[index]!.value)?.type;
			if (isFunctionType(type)) {
				return typeToString(resolvePlaceholders(type.ReturnType), 0, 5);
			}
		}
		return undefined;
	}

	function typeOfLastDefinition(checkResult: CheckResult, expressions: ParseExpression[]): string | undefined {
		const last = expressions[expressions.length - 1] as ParseSingleDefinition;
		const type = getTypeInfo(checkResult, last.value)?.type;
		return type && typeToString(resolvePlaceholders(type), 0, 5);
	}

	const expectConditional = reportAtCaller((code: string, { returnType, type, errors }: {
		/** Rückgabetyp der letzten Funktionsdefinition. */
		returnType?: string;
		/** Typ der letzten Definition, für Aufrufe auf oberster Ebene. */
		type?: string;
		/** Ohne errors gilt: fehlerfrei. Die Parserfehler sind in den Checker-Fehlern enthalten. */
		errors?: { code: ErrorCode; startRowIndex: number; startColumnIndex: number; }[];
	} = {}) => {
		const parsed = check(code);
		expect(parsed.checked?.errors?.map(error => ({
			code: error.code,
			startRowIndex: error.startRowIndex,
			startColumnIndex: error.startColumnIndex,
		}))).to.deep.equal(errors ?? []);
		const expressions = parsed.checked?.expressions ?? [];
		if (returnType !== undefined) {
			expect(returnTypeOfLastDefinition(parsed.checkResult!, expressions)).to.equal(returnType);
		}
		if (type !== undefined) {
			expect(typeOfLastDefinition(parsed.checkResult!, expressions)).to.equal(type);
		}
	});
	//#region S: Semantik, ein Operand
	it('S1 Teilmenge', () => expectConditional(`${conditionalOneOperand}\nh = (x: Integer) => f(x)`, { returnType: 'Integer' }));
	it('S2 Teilmenge über Untertyp', () => expectConditional(`${conditionalOneOperand}\nh = (x: PositiveInteger) => f(x)`, { returnType: 'Integer' }));
	it('S3 disjunkt', () => expectConditional(`${conditionalOneOperand}\nh = (x: Fraction) => f(x)`, { returnType: 'Fraction' }));
	it('S4 Überlappung', () => expectConditional(`${conditionalOneOperand}\nh = (x: Rational) => f(x)`, { returnType: 'Or(Integer Fraction)' }));
	it('S5 Literal wird über das reine f gefaltet', () => expectConditional(`${conditionalOneOperand}\nh = () => f(5)`, { returnType: '5' }));
	it('S6 Teilmenge beendet', () => expectConditional(`${conditionalFirstMatch}\nh = (x: PositiveInteger) => g(x)`, { returnType: 'Text' }));
	it('S7 Überlappung, dann Teilmenge', () => expectConditional(`${conditionalFirstMatch}\nh = (x: Integer) => g(x)`, { returnType: 'Or(Text Integer)' }));
	it('S8 zwei Mal disjunkt', () => expectConditional(`${conditionalFirstMatch}\nh = (x: Fraction) => g(x)`, { returnType: 'Fraction' }));
	// Kein Treffer bleibt still, auch der Teiltreffer ohne catchAll (bekanntes Risiko).
	it('S9 kein Treffer', () => expectConditional(`${conditionalWithoutCatchAll}\nh = (x: Fraction) => n(x)`, { returnType: 'Never' }));
	it('S10 Teiltreffer, bekanntes Risiko', () => expectConditional(`${conditionalWithoutCatchAll}\nh = (x: Rational) => n(x)`, { returnType: 'Integer' }));
	//#endregion S: Semantik, ein Operand
	//#region M: zwei Operanden
	it('M1', () => expectConditional(`${conditionalTwoOperands}\nh = (x: Integer y: Integer) => d(x y)`, { returnType: 'Integer' }));
	it('M2', () => expectConditional(`${conditionalTwoOperands}\nh = (x: Fraction y: Integer) => d(x y)`, { returnType: 'Fraction' }));
	it('M3', () => expectConditional(`${conditionalTwoOperands}\nh = (x: Rational y: Integer) => d(x y)`, { returnType: 'Or(Integer Fraction)' }));
	it('M4', () => expectConditional(`${conditionalTwoOperands}\nh = (x: PositiveInteger y: Integer) => d(x y)`, { returnType: 'Integer' }));
	it('M5 Präfix', () => expectConditional(`${conditionalTwoOperands}\nh = (x: Integer y: Integer) => x.d(y)`, { returnType: 'Integer' }));
	it('M6 Kopf mit weniger Positionen als Operanden trifft', () => expectConditional(`${conditionalHeadShorterThanOperands}\nh = (x: Integer y: Integer z: Integer) => d(x y z)`, { returnType: 'Text' }));
	it('M7 Kopf mit weniger Positionen prüft die genannten', () => expectConditional(`${conditionalHeadShorterThanOperands}\nh = (x: Fraction y: Integer z: Integer) => d(x y z)`, { returnType: 'Boolean' }));
	// Der Rückgabetyp bleibt unaufgelöst stehen (Hover), der Kopf erscheint wie das geschriebene Literal.
	it('M9 Kopf im bedingten Typ wird als Liste ausgegeben', () => {
		const parsed = check(conditionalHeadShorterThanOperands);
		const definition = parsed.checked?.expressions?.[0] as ParseSingleDefinition;
		const functionType = getTypeInfo(parsed.checkResult!, definition.value)?.type;
		expect(isFunctionType(functionType) && typeToString(functionType.ReturnType, 0, 5))
			.to.equal(':?(TypeOf(a) TypeOf(b) TypeOf(c)) [[Integer Integer] => Text, Any => Boolean]');
	});
	it('M8 Kopf mit weniger Positionen, ein Operand überlappt', () => expectConditional(`${conditionalHeadShorterThanOperands}\nh = (x: Rational y: Integer z: Integer) => d(x y z)`, { returnType: 'Or(Text Boolean)' }));
	//#endregion M: zwei Operanden
	//#region V: variadisch
	it('V1', () => expectConditional(`${conditionalVariadic}\nh = (x: Integer y: Integer z: Integer) => s(x y z)`, { returnType: 'Integer' }));
	it('V2', () => expectConditional(`${conditionalVariadic}\nh = (x: Integer y: Fraction) => s(x y)`, { returnType: 'Fraction' }));
	it('V3', () => expectConditional(`${conditionalVariadic}\nh = (x: Integer y: Rational) => s(x y)`, { returnType: 'Or(Integer Fraction)' }));
	it('V4 Spread Integer', () => expectConditional(`${conditionalVariadic}\nh = (ys: List(Integer)) => s(...ys)`, { returnType: 'Integer' }));
	it('V5 Spread Rational', () => expectConditional(`${conditionalVariadic}\nh = (ys: List(Rational)) => s(...ys)`, { returnType: 'Or(Integer Fraction)' }));
	it('V6 Präfix', () => expectConditional(`${conditionalVariadic}\nh = (x: Integer) => x.s(1)`, { returnType: 'Integer' }));
	//#endregion V: variadisch
	//#region P: offene Signatur und Weitergabe
	it('P1 Hover-Form', () => expectConditional(conditionalOneOperand, { returnType: 'Or(Integer Fraction)' }));
	// Trägt der vorhandene Mechanismus ein offenes :? durch eine Funktion ohne deklarierten Rückgabetyp?
	it('P2 generische Weitergabe', () => expectConditional(`${conditionalOneOperand}\nk = (y: Rational) => f(y)\nh = (x: Integer) => k(x)`, { returnType: 'Integer' }));
	//#endregion P: offene Signatur und Weitergabe
	//#region R: Rumpfprüfung gegen die Union aller Zweige
	it('R1 Rumpf in der Union', () => expectConditional(conditionalOneOperand));
	it('R2 Rumpf außerhalb der Union', () => {
		expectConditional('f = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t[Integer] => Integer\n\t\t\t() => Fraction\n\t=> §x§', {
			errors: [{ code: ErrorCode.returnTypeMismatch, startRowIndex: 5, startColumnIndex: 4 }],
		});
	});
	// Großzügig: d(1 2) sagt Integer zu, der Rumpf liefert eine Fraction.
	it('R3 bekannte Großzügigkeit', () => {
		expectConditional('d = (a: Rational b: Rational)\n\t->\n\t\t:?(TypeOf(a) TypeOf(b))\n\t\t\t[Integer Integer] => Integer\n\t\t\t() => Fraction\n\t=> 0.5');
	});
	// Rational liegt nicht in Integer: Die Rumpfprüfung fängt den fehlenden catchAll teilweise auf.
	it('R4 Teiltreffer im Rumpf', () => {
		expectConditional('n = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t[Integer] => Integer\n\t=> a', {
			errors: [{ code: ErrorCode.returnTypeMismatch, startRowIndex: 4, startColumnIndex: 4 }],
		});
	});
	//#endregion R: Rumpfprüfung gegen die Union aller Zweige
	//#region E: Fehler
	it('E1 außerhalb des Rückgabetyps', () => {
		expectConditional('X = :?(Integer)\n\t[Integer] => Integer', {
			errors: [{ code: ErrorCode.typeBranchingOutsideReturnType, startRowIndex: 0, startColumnIndex: 4 }],
		});
	});
	it('E2 Bindung im Kopf', () => {
		expectConditional('f = (a: Rational)\n\t->\n\t\t:?(TypeOf(a))\n\t\t\t(x: Integer) => Integer\n\t\t\t() => Fraction\n\t=> a', {
			errors: [{ code: ErrorCode.typeBranchHeadBinding, startRowIndex: 3, startColumnIndex: 3 }],
		});
	});
	it('E3 in der Kopfzeile', () => {
		expectConditional('F = (a: Integer) -> :?(TypeOf(a))\n\t[Integer] => Integer', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, startRowIndex: 0, startColumnIndex: 20 }],
		});
	});
	//#endregion E: Fehler
	//#region K: core-lib
	it('K1', () => expectConditional('h = (x: Integer y: Integer) => subtract(x y)', { returnType: 'Integer' }));
	it('K2', () => expectConditional('h = (x: Fraction y: Integer) => subtract(x y)', { returnType: 'Fraction' }));
	it('K3', () => expectConditional('h = (x: Rational y: Integer) => subtract(x y)', { returnType: 'Rational' }));
	it('K4', () => expectConditional('h = (x: Integer y: Integer z: Integer) => add(x y z)', { returnType: 'Integer' }));
	// Nicht Fraction: ein Tuple-Kopf nennt nur Mindestpositionen, [Integer Fraction] passte
	// auch auf [Integer Fraction Fraction], und das kann ein Integer sein.
	it('K5', () => expectConditional('h = (x: Integer y: Fraction) => add(x y)', { returnType: 'Rational' }));
	it('K6', () => expectConditional('h = (x: Integer y: Rational) => add(x y)', { returnType: 'Rational' }));
	it('K7', () => expectConditional('h = (ys: List(Integer)) => add(...ys)', { returnType: 'Integer' }));
	it('K8 Präfix', () => expectConditional('h = (x: Integer) => x.add(1)', { returnType: 'Integer' }));
	// Die Länge minus eins behält den Bezug zur Länge (docs/backlog/laengen-terme.md, Schritt 3).
	it('K9 Länge minus eins', () => expectConditional('h = (xs: List(Integer)) => xs.length().subtract(1)', { returnType: 'Subtract(LengthOf(List(Integer)) 1)' }));
	it('K10 Faltung add', () => expectConditional('r = add(2 3)', { type: '5' }));
	it('K10 Faltung subtract', () => expectConditional('r = subtract(5 3)', { type: '2' }));
	// Zwei Fractions können einen Integer ergeben: 1/2 + 1/2 = 1, 1/2 - 1/2 = 0.
	it('K13 Fraction plus Fraction', () => expectConditional('h = (x: Fraction y: Fraction) => add(x y)', { returnType: 'Rational' }));
	it('K14 Fraction minus Fraction', () => expectConditional('h = (x: Fraction y: Fraction) => subtract(x y)', { returnType: 'Rational' }));
	it('K15 Integer minus Fraction', () => expectConditional('h = (x: Integer y: Fraction) => subtract(x y)', { returnType: 'Fraction' }));
	it('K16 Faltung add normalisiert', () => expectConditional('r = add(0.5 0.5)', { type: '1' }));
	it('K16 Faltung subtract normalisiert', () => expectConditional('r = subtract(0.5 0.5)', { type: '0' }));
	it('K17 multiply Integer', () => expectConditional('h = (x: Integer y: Integer z: Integer) => multiply(x y z)', { returnType: 'Integer' }));
	// Auch ein Integer mal eine Fraction kann ein Integer sein: 2 * 1/2 = 1.
	it('K18 multiply mit Fraction', () => expectConditional('h = (x: Integer y: Fraction) => multiply(x y)', { returnType: 'Rational' }));
	it('K19 multiply Spread Integer', () => expectConditional('h = (ys: List(Integer)) => multiply(...ys)', { returnType: 'Integer' }));
	it('K20 multiply Präfix', () => expectConditional('h = (x: Integer) => x.multiply(2)', { returnType: 'Integer' }));
	it('K21 Faltung multiply', () => expectConditional('r = multiply(2 3)', { type: '6' }));
	it('K21 Faltung multiply normalisiert', () => expectConditional('r = multiply(0.5 2)', { type: '1' }));
	// Die Summe positiver Integer ist positiv, add darf GreaterInteger(0) nicht verlieren.
	it('K22 add erhält die Untergrenze', () => expectConditional('h = (x: PositiveInteger) -> PositiveInteger => x.add(1)'));
	// Gerechnet wird mit x ≥ m: PositiveInteger ist ≥ 1, das Literal ≥ 1, die Summe also ≥ 2.
	it('K23 add rechnet die Grenze für Integer genau', () => expectConditional('h = (x: PositiveInteger) => x.add(1)', { returnType: 'GreaterInteger(1)' }));
	it('K24 add mit zwei Grenzen', () => expectConditional('h = (x: PositiveInteger y: PositiveInteger) => add(x y)', { returnType: 'GreaterInteger(1)' }));
	it('K25 add mit GreaterInteger ungleich 0', () => expectConditional('h = (x: And(Integer GreaterInteger(5))) => x.add(1)', { returnType: 'GreaterInteger(6)' }));
	it('K26 add mit negativem Literal', () => expectConditional('h = (x: PositiveInteger) => x.add(-5)', { returnType: 'GreaterInteger(-5)' }));
	it('K27 add ohne Grenze eines Arguments', () => expectConditional('h = (x: PositiveInteger y: Integer) => add(x y)', { returnType: 'Integer' }));
	// Eine List ist nie leer, und jedes weitere Element ≥ 1 erhöht die Summe.
	it('K28 add über Spread einer List', () => expectConditional('h = (xs: List(PositiveInteger)) => add(...xs)', { returnType: 'GreaterInteger(0)' }));
	// Bei m < 0 senkt jedes weitere Element die Summe, sie ist nach unten offen.
	it('K29 add über Spread einer List mit negativer Grenze', () => expectConditional('h = (xs: List(And(Integer GreaterInteger(-3)))) => add(...xs)', { returnType: 'Integer' }));
	// Benannte Argumente stehen für dieselben Operanden wie positionale.
	it('K30 benannte Argumente', () => expectConditional('h = (x: Integer y: Integer) => subtract(minuend = x subtrahend = y)', { returnType: 'Integer' }));
	it('K31 Empfänger und benanntes Argument', () => expectConditional('h = (x: Integer y: Integer) => x.subtract(subtrahend = y)', { returnType: 'Integer' }));
	it('K11 ohne Argumente', () => {
		expectConditional('r = add()', {
			errors: [{ code: ErrorCode.argumentTypeMismatch, startRowIndex: 0, startColumnIndex: 4 }],
		});
	});
	//#endregion K: core-lib

	// Beim Tippen: wirft nicht und meldet dasselbe wie ein halbes ?(.
	it('E4 unvollständig', () => {
		const errorCodes = (code: string) => check(code).checked?.errors?.map(error => error.code);
		expect(errorCodes('F = (a: Integer)\n\t->\n\t\t:?('))
			.to.deep.equal(errorCodes('F = (a: Integer)\n\t->\n\t\t?('));
	});

	// Der Hover zeigt die aufgelöste Union, mit Alias statt ausgeschriebenem Dictionary.
	it('K12 Hover', () => {
		const type = getSymbolTypeInfo(coreLibCheckResult, builtInSymbols['add'])?.type;
		expect(type && typeToString(resolvePlaceholders(type), 0, 0))
			.to.equal('(...args: List(Rational)) -> Rational');
	});
});

//#endregion Bedingte Typen
//#region Branching als Anweisung und _

describe('Branching als Anweisung', () => {
	it('der Rest sieht den Wert ohne die Typen der Arme', () => {
		expectCheck(`g = (t: Text) => t
f = (x: Or(Integer Text)) =>
	?(x)
		[Integer] => §zahl§
	g(x)`);
	});
	it('der Rest sieht einen Feldpfad ohne die Typen der Arme', () => {
		expectCheck(`g = (t: Text) => t
f = (d: [a: Or(Integer Text)]) =>
	?(d/a)
		[Integer] => §zahl§
	g(d/a)`);
	});
	// Wie ein Parameter im Arm-Kopf (branching-false-branch-subtracts-predicate-from-call): Nach
	// einem Prädikat-Arm ist das Prädikat im Rest abgezogen, hier bleibt höchstens 1.
	it('der Rest sieht den Wert ohne das Prädikat eines Arms', () => {
		expectCheck(`check = (value: Integer) => value.greaterInteger(1)
f = (value: Integer) :> Or([] LessInteger(2)) =>
	?(value)
		[check] => []
	value`);
	});
	it('ohne die Arme davor ist der Wert im Rest nicht verengt', () => {
		expectErrorCodes(`g = (t: Text) => t
f = (x: Or(Integer Text)) =>
	?(x)
		[Text] => x
	g(x)`, [ErrorCode.argumentTypeMismatch]);
	});
	it('der Rückgabetyp vereint Arme und Rest', () => {
		expectResolvedReturnType(`f = (x: Or(Integer Text)) =>
	?(x)
		[Integer] => 1
	§text§`, 'Or(1 §text§)');
	});
	it('der Rest wird gegen den deklarierten Rückgabetyp geprüft', () => {
		expectErrorCodes(`f = (x: Or(Integer Text)) :> Integer =>
	?(x)
		[Integer] => 1
	§text§`, [ErrorCode.returnTypeMismatch]);
	});
	it('ein Arm wird gegen den deklarierten Rückgabetyp geprüft', () => {
		expectErrorCodes(`f = (x: Or(Integer Text)) :> Integer =>
	?(x)
		[Integer] => §zahl§
	1`, [ErrorCode.returnTypeMismatch]);
	});
	it('der Rest sieht ein Boolean ohne das Literal eines Arms als das andere Literal', () => {
		expectResolvedReturnType(`f = (b: Boolean) =>
	?(b)
		[true] => 1
	b`, 'Or(1 false)');
	});
	it('ohne Treffer am Blockende ist Error im Rückgabetyp', () => {
		expectResolvedReturnType(`f = (x: Or(Integer Text)) =>
	?(x)
		[Integer] => 1`, 'Or(1 Error)');
	});
	it('decken die Arme alles ab, ist der Rest unerreichbar', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		[Integer] => 1
	3`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable code detected. The branches above already cover every value.',
					startRowIndex: 3,
					startColumnIndex: 1,
					endRowIndex: 3,
					endColumnIndex: 2,
				},
			],
		});
	});
	it('decken erst mehrere Arme zusammen alles ab, ist der Rest unerreichbar', () => {
		expectCheck(`f = (x: Boolean) =>
	?(x)
		[true] => 1
		[false] => 2
	3`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable code detected. The branches above already cover every value.',
					startRowIndex: 4,
					startColumnIndex: 1,
					endRowIndex: 4,
					endColumnIndex: 2,
				},
			],
		});
	});
	it('hinter einem catchAll ist der Rest unerreichbar', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		[0] => 1
		() => 2
	3`, {
			errors: [
				{
					code: ErrorCode.unreachableBranch,
					message: 'Unreachable code detected. The branches above already cover every value.',
					startRowIndex: 4,
					startColumnIndex: 1,
					endRowIndex: 4,
					endColumnIndex: 2,
				},
			],
		});
	});
	it('ein catchAll als Anweisung am Blockende ist der Default', () => {
		expectResolvedReturnType(`f = (x: Integer) =>
	?(x)
		[0] => §null§
		() => §anders§`, 'Or(§null§ §anders§)');
	});
	it('ungenutzte Definition im Rest', () => {
		expectErrorCodes(`f = (x: Integer) =>
	?(x)
		[0] => 1
	unused = 2
	x`, [ErrorCode.unusedDefinition]);
	});
	it('die letzte Definition des Rests ist das Ergebnis', () => {
		expectCheck(`f = (x: Integer) =>
	?(x)
		[0] => 1
	y = 2`);
	});
	it('der Rest sieht die Definitionen vor dem Branching', () => {
		expectCheck(`f = (x: Integer) =>
	y = 2
	?(x)
		[0] => 1
	y`);
	});
});

describe('_', () => {
	it('_ lässt sich nicht lesen', () => {
		expectCheck(`f = () =>
	_ = log(1)
	_`, {
			errors: [
				{
					code: ErrorCode.discardRead,
					message: `'_' discards a value and can not be read.`,
					startRowIndex: 2,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 2,
				},
			],
		});
	});
	it('_ = ?(…) mit catchAll als Seiteneffekt', () => {
		expectCheck(`f = (x: Integer) =>
	_ = ?(x)
		[0] => log(§null§)
		() => log(§sonst§)
	x`);
	});
	it('_ mit Typ prüft den Wert', () => {
		expectErrorCodes(`f = () =>
	_: Integer = §text§
	1`, [ErrorCode.definitionTypeMismatch]);
	});
	it('_ mit passendem Typ', () => {
		expectCheck(`f = () =>
	_: Integer = 1
	2`);
	});
	it('_ im Destructuring überspringt eine Position', () => {
		expectResolvedReturnType(`f = () =>
	(_ b) = [1 2]
	b`, '2');
	});
	it('_ als Parameter eines Callbacks', () => {
		expectCheck(`f = (values: List(Integer)) => values.map((_ index) => index)`);
	});
	it('_ als Parameter ist nicht im Scope', () => {
		expectErrorCodes(`f = (_ b: Integer) => _`, [ErrorCode.discardRead]);
	});
	it('_ ist kein ungenutzter Name', () => {
		expectCheck(`f = () =>
	_ = log(1)
	_ = log(2)
	3`);
	});
});

// Signatur statt Rumpf (docs/design-principles.md): Bei name: T = wert hat name den Typ T, der Wert wird nur dagegen
// geprüft. Ohne Typguard gilt der inferierte Typ.
describe('Typguard einer Definition', () => {
	// Mit warnUnknown wie die CLI: ein Any statt des Typguards zeigt sich nur als typeNotProven.
	const errorCodesWithUnknown = (code: string): ErrorCode[] => {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {}, { warnUnknown: () => true });
		return parsed.checked!.errors.map(error => error.code);
	};
	it('dynamischer Zugriff nutzt den Typguard', () => {
		expect(errorCodesWithUnknown(`d: Dictionary(Integer) = [x = 1 y = 2]
f = (key: Text) :> Or([] Integer) => d.getField(key)`)).to.deep.equal([]);
	});
	it('Name hat den Typguard, nicht das Literal', () => {
		expectErrorCodes(`x: Or(1 2) = 1
h = () :> 1 => x`, [ErrorCode.returnTypeMismatch]);
	});
	it('ohne Typguard bleibt der inferierte Typ', () => {
		expectCheck(`x = 1
h = () :> 1 => x`);
	});
	it('falscher Wert: Fehler nur an der Definition', () => {
		expect(errorCodesWithUnknown(`d: Dictionary(Integer) = [x = §a§]
f = (key: Text) :> Or([] Integer) => d.getField(key)`)).to.deep.equal([ErrorCode.definitionTypeMismatch]);
	});
	it('unbewiesener Wert: Warnung nur an der Definition', () => {
		expect(errorCodesWithUnknown(`f = (a: Any) :> Dictionary(Integer) =>
	u: Dictionary(Integer) = a
	u`)).to.deep.equal([ErrorCode.typeNotProven]);
	});
	it('Definition als letzte Zeile liefert den Typguard', () => {
		expectResolvedReturnType(`f = () =>
	x: Or(1 2) = 1`, 'Or(1 2)');
	});
	it('beendeter Stream mit Typguard ist endlich', () => {
		expectCheck(`result$: Stream(Integer) = create$(Integer 1)
result$.complete()
r: FiniteStream(Integer) = result$`);
	});
});

//#endregion Branching als Anweisung und _
//#region Ungenutzte Definitionen

describe('ungenutzte Definitionen', () => {
	/**
	 * Erwartet genau die Hinweise auf diese Namen, an Zeile und Spalte ihrer Bindung, und keine
	 * weiteren Fehler.
	 */
	const expectUnused = reportAtCaller((code: string, unused: [name: string, rowIndex: number, columnIndex: number][]) => {
		expectCheck(code, {
			errors: unused.map(([name, rowIndex, columnIndex]) => ({
				code: ErrorCode.unusedDefinition,
				message: `'${name}' is defined but never used.`,
				startRowIndex: rowIndex,
				startColumnIndex: columnIndex,
				endRowIndex: rowIndex,
				endColumnIndex: columnIndex + name.length,
			})),
		});
	});

	it('ungenutzte Definition im Rumpf', () => {
		expectUnused('f = (a: Integer) =>\n\tunused = 1\n\tresult = a', [['unused', 1, 1]]);
	});
	// Hinweise lassen sich wie Warnungen mit #ignore abschalten.
	it('#ignore unterdrückt den Hinweis', () => {
		expectUnused(`f = (a: Integer) =>\n\t#ignore JUL${ErrorCode.unusedDefinition} zum Debuggen\n\tunused = 1\n\tresult = a`, []);
	});
	it('letzte Definition ist der Rückgabewert', () => {
		expectUnused('f = () =>\n\tx = 1', []);
	});
	it('Top-Level-Definition ist exportiert', () => {
		expectUnused('x = 1', []);
	});
	it('ungenutzter Parameter', () => {
		expectUnused('f = (a: Integer) => 1', []);
	});
	it('Dictionary-Felder sind keine Bindungen', () => {
		expectUnused('f = () =>\n\tx = [a = 1 b = 2]\n\tx', []);
	});
	it('Nutzung in verschachteltem Lambda', () => {
		expectUnused('f = (a: Integer) =>\n\tx = a\n\tg = () => x\n\tg', []);
	});
	it('Nutzung im TypeGuard', () => {
		expectUnused('f = (a: Integer) =>\n\tT = Integer\n\tx: T = a\n\tx', []);
	});
	it('Nutzung in Interpolation', () => {
		expectUnused('f = () =>\n\tx = 1\n\t§§(x)§', []);
	});
	it('Nutzung als Quelle von a/b', () => {
		expectUnused('f = () =>\n\tx = [b = 1]\n\tx/b', []);
	});
	it('ungenutzte Definition in ?-Zweig', () => {
		expectUnused('f = (a: Integer) =>\n\t?(a)\n\t\t(x: Integer) =>\n\t\t\tunused = 1\n\t\t\tx', [['unused', 3, 3]]);
	});
	it('teilweise genutztes Destructuring', () => {
		expectUnused('f = () =>\n\t(a b) = [a = 1 b = 2]\n\ta', [['b', 1, 4]]);
	});
	// Zurückgegeben wird der ganze Wert, nicht die Felder.
	it('Destructuring am Ende des Rumpfs', () => {
		expectUnused('f = () =>\n\t(a b) = [a = 1 b = 2]', [['a', 1, 2], ['b', 1, 4]]);
	});
	it('Top-Level-Destructuring ist nicht exportiert', () => {
		expectUnused('(a b) = [a = 1 b = 2]\nc = a', [['b', 0, 3]]);
	});
	it('Referenz in der eigenen Definition zählt nicht', () => {
		expectUnused('f = () =>\n\tg = (n: Integer) => g(n)\n\t1', [['g', 1, 1]]);
	});
	it('Rekursion zählt nicht, Aufruf von außen schon', () => {
		expectUnused('f = () =>\n\tg = (n: Integer) => g(n)\n\tg(1)', []);
	});
});

//#endregion Ungenutzte Definitionen

//#region test

describe('test builtin', () => {
	it('test-outside-test-file', () => {
		expectCheck('test(§a§ () => [])', {
			errors: [
				{
					code: ErrorCode.testOutsideTestFile,
					message: `'test' is only allowed in *.test.jul files.`,
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 18,
				},
			],
		});
	});
	it('folded-false-assert-fails-with-arguments', () => {
		expectCheck('test(§a§ () => assert(§m§ equal(1 2)))', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testFails,
					message: 'Test fails.\nequal(1 2) returns false.',
					startRowIndex: 0,
					startColumnIndex: 26,
					endRowIndex: 0,
					endColumnIndex: 36,
				},
			],
		});
	});
	// In einer Testdatei ist eine statisch wahre Bedingung der Normalfall, kein JUL2506.
	it('folded-true-assert-passes', () => {
		expectCheck('test(§a§ () => assert(§m§ equal(1 1)))', { filePath: 'dummy.test.jul' });
	});
	// Erst die Laufzeit kennt das Ergebnis, statisch ist es nur Boolean.
	it('impure-assert-is-not-reported', () => {
		expectCheck('test(§a§ () => assert(§m§ equal(toIsoDateText(currentDate()) §x§)))', { filePath: 'dummy.test.jul' });
	});
	// Ohne äußersten Aufruf gibt es keine Argumente zu nennen.
	it('false-literal-assert-fails-without-call', () => {
		expectCheck('test(§a§ () => assert(§m§ false))', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testFails,
					message: 'Test fails.\nThe condition is false.',
					startRowIndex: 0,
					startColumnIndex: 15,
					endRowIndex: 0,
					endColumnIndex: 32,
				},
			],
		});
	});
	// Das Präfix-Argument ist das erste Argument, genannt werden die gefalteten Werte.
	it('prefix-call-names-folded-arguments', () => {
		expectCheck('f = (x: Integer) => x.add(1)\ntest(§a§ () => assert(§m§ f(2).equal(4)))', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testFails,
					message: 'Test fails.\nequal(3 4) returns false.',
					startRowIndex: 1,
					startColumnIndex: 26,
					endRowIndex: 1,
					endColumnIndex: 39,
				},
			],
		});
	});
	// Gemeldet wird jedes falsche assert, nicht nur das letzte.
	it('false-assert-before-last-line-fails', () => {
		expectErrorCodes(`test(
	§a§
	() =>
		assert(§m§ equal(1 2))
		assert(§n§ equal(1 1))
)`, [ErrorCode.testFails], 'dummy.test.jul');
	});
	// Auch in einer Hilfsfunktion der Testdatei: Sie läuft nur unter jul test.
	it('false-assert-in-helper-of-test-file-fails', () => {
		expectErrorCodes(`f = () =>
	assert(§m§ equal(1 2))
test(§a§ () => f())`, [ErrorCode.testFails], 'dummy.test.jul');
	});
	it('named-callback-argument', () => {
		expectCheck('test(name = §a§ callback = () => assert(§m§ equal(1 1)))', { filePath: 'dummy.test.jul' });
	});
	// Der Callback liefert Empty. Ein Boolean als letzte Zeile wäre sonst eine Prüfung, die nichts prüft.
	it('boolean-callback-is-argument-mismatch', () => {
		expectCheck('test(§a§ () => equal(1 1))', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.argumentTypeMismatch,
					message: "Argument type mismatch.\nInvalid value for parameter 'callback'\n  Invalid return value\n    Can not assign true to Empty.",
					startRowIndex: 0,
					startColumnIndex: 9,
					endRowIndex: 0,
					endColumnIndex: 25,
				},
			],
		});
	});
	it('name-with-interpolation', () => {
		expectCheck('n = 1\ntest(§a §(n)§ () => [])', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNameNotLiteral,
					message: 'The name of a test must be a text literal without interpolation.',
					startRowIndex: 1,
					startColumnIndex: 5,
					endRowIndex: 1,
					endColumnIndex: 13,
				},
			],
		});
	});
	it('name-as-reference', () => {
		expectCheck('name = §a§\ntest(name () => [])', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNameNotLiteral,
					message: 'The name of a test must be a text literal without interpolation.',
					startRowIndex: 1,
					startColumnIndex: 5,
					endRowIndex: 1,
					endColumnIndex: 9,
				},
			],
		});
	});
	it('named-name-argument-as-literal', () => {
		expectCheck('test(name = §a§ callback = () => [])', { filePath: 'dummy.test.jul' });
	});
	it('test-in-function-body', () => {
		expectCheck('f = () =>\n\ttest(§a§ () => [])', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNotTopLevel,
					message: `'test' is only allowed at the top level of a file.`,
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 1,
					endColumnIndex: 19,
				},
			],
		});
	});
	// Auch als Wert einer Definition steht der Aufruf nicht selbst auf oberster Ebene.
	it('test-as-definition-value', () => {
		expectCheck('x = test(§a§ () => [])', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNotTopLevel,
					message: `'test' is only allowed at the top level of a file.`,
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 22,
				},
			],
		});
	});
	// Gemeldet wird jedes weitere Vorkommen, nicht das erste.
	it('duplicate-test-name', () => {
		expectCheck('test(§a§ () => [])\ntest(§b§ () => [])\ntest(§a§ () => [])', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.duplicateTestName,
					message: `Duplicate test name 'a' in this file.`,
					startRowIndex: 2,
					startColumnIndex: 5,
					endRowIndex: 2,
					endColumnIndex: 8,
				},
			],
		});
	});
	it('test-as-value', () => {
		expectCheck('f = test', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNotCalled,
					message: `'test' can only be called directly.`,
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 8,
				},
			],
		});
	});
	it('test-in-list', () => {
		expectCheck('x = [test]', {
			filePath: 'dummy.test.jul',
			errors: [
				{
					code: ErrorCode.testNotCalled,
					message: `'test' can only be called directly.`,
					startRowIndex: 0,
					startColumnIndex: 5,
					endRowIndex: 0,
					endColumnIndex: 9,
				},
			],
		});
	});
	it('prefix-call-is-allowed', () => {
		expectCheck('§a§.test(() => [])', { filePath: 'dummy.test.jul' });
	});
});

//#endregion test

describe('Warnung bei unknown', () => {
	const unknownMessages = (code: string, { enabled = true, filePath = 'dummy.jul' } = {}): string[] => {
		const parsed = parseCode(code, filePath);
		checkTypes(parsed, {}, { warnUnknown: () => enabled });
		return parsed.checked!.errors
			.filter(error => error.code === ErrorCode.typeNotProven)
			.map(error => error.message);
	};
	// Bug: Die Verengung von record/flag landete als Typ von holder/state statt von
	// holder/state/flag. Damit war holder leer geschnitten und holder/level danach Any.
	it('unknown-not-reported-for-other-field-of-origin-after-early-exit-over-field-of-alias', () => {
		expect(unknownMessages(`Flagged = [face: Or(§up§ §down§) flag: Boolean]
Holder = [level: Or([] Integer) state: Flagged]
f = (holder: Holder) :> Integer =>
	record = holder/state
	?(record/flag)
		[true] => 0
	level = holder/level
	?(level)
		[Empty] => 0
	level`)).to.deep.equal([]);
	});
	// Dasselbe als Wertverzweigung: In den Armen ist holder/level Any.
	it('unknown-not-reported-for-other-field-of-origin-in-branches-over-field-of-alias', () => {
		expect(unknownMessages(`Flagged = [face: Or(§up§ §down§) flag: Boolean]
Holder = [level: Or([] Integer) state: Flagged]
f = (holder: Holder) :> Or([] Integer) =>
	record = holder/state
	newLevel: Or([] Integer) = ?(record/flag)
		[true] => holder/level
		[false] => holder/level
	newLevel`)).to.deep.equal([]);
	});
	// Bug: Im verbleibenden Zweig ist history ein Schnitt aus dem eigenen, offenen Parameter und
	// dem Komplement des vorherigen Kopfes. Beim Aufruf von step löst sich old/states über diesen
	// Schnitt nicht auf (dereferenceNameFromObject kennt 'and' nicht) und wird zu Any. Der
	// Rückgabetyp bleibt dadurch als [states: Concat(Any [1])] stehen und ist nicht als History
	// beweisbar, obwohl ein nicht verengtes History-Argument den Typ auflöst.
	it('unknown-not-reported-for-call-in-remaining-branch', () => {
		expect(unknownMessages(`History = [states: List(Integer)]
step = (old: History) :> History =>
	[states = [...old/states 1]]
wrap = (history: Or(History Error)) :> Or(History Error) =>
	?(history)
		[Error] => history
	step(history)`)).to.deep.equal([]);
	});
	// Derselbe Fall über die Position statt über den Namen.
	it('unknown-not-reported-for-call-in-remaining-branch-by-index', () => {
		expect(unknownMessages(`step = (old: [List(Integer) Text]) :> [List(Integer) Text] =>
	[[...old/1 1] old/2]
wrap = (v: Or([List(Integer) Text] Error)) :> Or([List(Integer) Text] Error) =>
	?(v)
		[Error] => v
	step(v)`)).to.deep.equal([]);
	});
	// Mehrere abgezogene Branches: der Schnitt verteilt sich auf eine Vereinigung.
	it('unknown-not-reported-for-call-in-remaining-branch-of-union', () => {
		expect(unknownMessages(`History = [states: List(Integer)]
step = (old: History) :> History =>
	[states = [...old/states 1]]
wrap = (v: Or(History Text Error)) :> Or(History Text Error) =>
	?(v)
		[Error] => v
		[Text] => v
	step(v)`)).to.deep.equal([]);
	});
	// Die Quelle ist ein Feldpfad statt eines Namens.
	it('unknown-not-reported-for-call-in-remaining-branch-of-field-path', () => {
		expect(unknownMessages(`History = [states: List(Integer)]
step = (old: History) :> History =>
	[states = [...old/states 1]]
wrap = (d: [h: Or(History Error)]) :> Or(History Error) =>
	?(d/h)
		[Error] => d/h
	step(d/h)`)).to.deep.equal([]);
	});
	// Bug: TypeOf(values)/ElementType auf einem im Zweig verengten Argument liefert Any. Die Verengung
	// ist ein Schnitt über dem noch offenen Parameter, und der Zugriff auf einen Schnitt fiel auf Any.
	it('unknown-not-reported-for-element-type-of-narrowed-parameter', () => {
		expect(unknownMessages(`f = (past: Or([] List(Text))) :> Or([] List(Text)) =>
	?(past)
		[Empty] => []
	past.filter((value index) => index.greaterInteger(1))`)).to.deep.equal([]);
	});
	// Die Quelle ist ein Feldpfad statt eines Namens.
	it('unknown-not-reported-for-element-type-of-narrowed-field-path', () => {
		expect(unknownMessages(`H = [past: Or([] List(Text))]
f = (history: H) :> Or([] List(Text)) =>
	?(history/past)
		[Empty] => []
	history/past.filter((value index) => index.greaterInteger(1))`)).to.deep.equal([]);
	});
	// Dasselbe über eine Kopie des Feldes.
	it('unknown-not-reported-for-element-type-of-narrowed-field-copy', () => {
		expect(unknownMessages(`H = [past: Or([] List(Text))]
f = (history: H) :> Or([] List(Text)) =>
	past = history/past
	?(past)
		[Empty] => []
	past.filter((value index) => index.greaterInteger(1))`)).to.deep.equal([]);
	});
	it('unknown-not-reported-for-element-type-of-narrowed-field-copy-in-find-first', () => {
		expect(unknownMessages(`H = [past: Or([] List(Text))]
f = (history: H) :> Or([] Text) =>
	past = history/past
	?(past)
		[Empty] => []
	past.findFirst((value index) => index.greaterInteger(1))`)).to.deep.equal([]);
	});
	// ElementAt(TypeOf(values) length(values)): Der Index ist die Länge genau der verengten Quelle.
	it('unknown-not-reported-for-last-element-of-narrowed-parameter', () => {
		expect(unknownMessages(`Link = [id: Integer]
f = (chain: Or([] List(Link))) :> Or([] Link) =>
	?(chain)
		[List(Any)] => lastElement(chain)
	[]`)).to.deep.equal([]);
	});
	// Nicht filter ist betroffen, sondern jeder Rückgabetyp über TypeOf(values)/ElementType.
	it('unknown-not-reported-for-element-type-of-narrowed-field-copy-in-own-function', () => {
		expect(unknownMessages(`h = (values: Or([] List(Any))) :> Or([] List(TypeOf(values)/ElementType)) => values
H = [past: Or([] List(Text))]
f = (history: H) :> Or([] List(Text)) =>
	past = history/past
	?(past)
		[Empty] => []
	h(past)`)).to.deep.equal([]);
	});
	// Die Verengung darf die Generizität nicht kosten: Der Elementtyp eines verengten List(Any)-Parameters
	// kommt erst am Aufrufort aus dem Argument, nicht aus der Deklaration (die nur Any kennt).
	it('unknown-not-reported-for-element-type-of-narrowed-generic-parameter', () => {
		expect(unknownMessages(`tail = (values: Or([] List(Any))) =>
	?(values)
		[Empty] => []
	values.filter((value index) => index.greaterInteger(1))
g = (numbers: List(Integer)) :> Or([] List(Integer)) => tail(numbers)`)).to.deep.equal([]);
	});
	// Ein schon gemeldeter Fehler soll nicht zusätzlich als unbewiesen gemeldet werden.
	it('unknown-not-reported-for-invalid', () => {
		expect(unknownMessages('g = (t: Text) => t\nf = () => g(undefinedName)')).to.deep.equal([]);
	});
	it('unknown-argument', () => {
		expect(unknownMessages('g = (t: Text) => t\nf = (a: Any) => g(a)')).to.deep.equal([
			'Argument type can not be verified.\nCan not prove that [Any] is assignable to (t: Text).',
		]);
	});
	it('unknown-return', () => {
		expect(unknownMessages('f = (a: Any) :> Text => a')).to.deep.equal([
			'Return type can not be verified.\nCan not prove that Any is assignable to Text.',
		]);
	});
	it('unknown-definition', () => {
		expect(unknownMessages('f = (a: Any) =>\n\tx: Text = a\n\tx')).to.deep.equal([
			'Definition type can not be verified.\nCan not prove that Any is assignable to Text.',
		]);
	});
	// Wo das Ziel Any ist, gibt es nichts zu beweisen.
	it('unknown-not-reported-for-any-target', () => {
		expect(unknownMessages('f = (a: Any) => log(a)')).to.deep.equal([]);
	});
	it('unknown-not-reported-when-provable', () => {
		expect(unknownMessages('g = (t: Text) => t\nf = (a: Text) => g(a)')).to.deep.equal([]);
	});
	it('unknown-not-reported-when-disabled', () => {
		expect(unknownMessages('f = (a: Any) :> Text => a', { enabled: false })).to.deep.equal([]);
	});
	// Der Rumpf einer TypeScript-Funktion ist ein Artefakt des Parsers, seine Rückgabe immer Any.
	it('unknown-not-reported-in-typescript-file', () => {
		expect(unknownMessages('export function f(a: any): string { return a; }', { filePath: 'dummy.ts' })).to.deep.equal([]);
	});
	// Nach dem ersten branch zieht die Verengung dessen Typ ab. Dictionaries mit verschiedenem
	// Literal im selben Feld sind disjunkt, der Abzug darf den Feldzugriff nicht zu Any machen.
	it('unknown-not-reported-for-field-after-disjoint-branch', () => {
		const code = [
			'A = [type: §a§ card: Text]',
			'B = [type: §b§ card: Text n: Integer]',
			'g = (t: Text) => t',
			'f = (u: Or(A B)) =>',
			'\t?(u)',
			'\t\t[A] => g(u/card)',
			'\t\t[B] => g(u/card)',
		].join('\n');
		expect(unknownMessages(code)).to.deep.equal([]);
	});
	it('unknown-is-a-warning', () => {
		expect(errorInfos[ErrorCode.typeNotProven].severity).to.equal('warning');
	});
	// Aufruf eines Werts vom Typ Any: Parameterliste und Rückgabetyp sind unbekannt.
	const callOfAnyPositions = (code: string, { enabled = true } = {}): number[] => {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {}, { warnUnknown: () => enabled });
		return parsed.checked!.errors
			.filter(error => error.code === ErrorCode.callOfAny)
			.map(error => error.startColumnIndex);
	};
	it('call-of-any-is-reported', () => {
		expect(callOfAnyPositions('g = (f: Any) => f(1)')).to.deep.equal([16]);
	});
	it('call-of-any-with-named-arguments-is-reported', () => {
		expect(callOfAnyPositions('g = (f: Any) => f(a = 1)')).to.deep.equal([16]);
	});
	it('call-of-any-is-not-reported-when-disabled', () => {
		expect(callOfAnyPositions('g = (f: Any) => f(1)', { enabled: false })).to.deep.equal([]);
	});
	it('call-of-typed-function-is-not-reported', () => {
		expect(callOfAnyPositions('g = (f: (a: Integer) -> Integer) => f(1)')).to.deep.equal([]);
	});
	// Der eigene Typ steht erst nach dem Rumpf fest, bis dahin ist die Selbstreferenz Any.
	it('recursive-call-is-not-reported', () => {
		expect(callOfAnyPositions(`f = (n: Integer) =>
	?(n)
		[0] => 0
	f(subtract(n 1))`)).to.deep.equal([]);
	});
	// Im eigenen Rumpf gilt die deklarierte Signatur: der rekursive Aufruf liefert den deklarierten
	// Rückgabetyp, nicht Any.
	it('recursive-call-has-declared-return-type', () => {
		expect(unknownMessages(`f = (n: Integer) :> Text =>
	?(n)
		[0] => §fertig§
	f(subtract(n 1))`)).to.deep.equal([]);
	});
	// Ein deklarierter Rückgabetyp, der einen Parameter nennt, wird je rekursivem Aufruf aufgelöst.
	it('recursive-call-resolves-generic-declared-return-type', () => {
		expect(unknownMessages(`f = (a: Integer b: Integer) :> TypeOf(b) =>
	?(a)
		[0] => b
	x: 5 = f(subtract(a 1) 5)
	b`)).to.deep.equal([]);
	});
	// Ohne deklarierten Rückgabetyp bleibt der rekursive Aufruf Any.
	it('recursive-call-without-declared-return-type-is-unknown', () => {
		expect(unknownMessages(`f = (n: Integer) =>
	?(n)
		[0] => 0
	x: Integer = f(subtract(n 1))
	x`)).to.deep.equal([
			'Definition type can not be verified.\nCan not prove that Any is assignable to Integer.',
		]);
	});
	it('call-of-any-is-a-warning', () => {
		expect(errorInfos[ErrorCode.callOfAny].severity).to.equal('warning');
	});
});

describe('Namen aus Object.prototype', () => {
	// Die Symboltabellen und coreBuiltInSymbolTypes sind einfache Objekte. Ein Name wie toString
	// wird dort über den Prototyp gefunden und liefert eine Funktion statt eines Typs, der Checker
	// wirft dann 'Unexpected julType: undefined'.
	const expectNoThrow = reportAtCaller((code: string) => {
		const parserResult = parseCode(code, 'dummy.jul');
		expect(() => checkTypes(parserResult, {})).not.to.throw();
	});
	it('prototype-name-as-reference-does-not-throw', () => {
		expectNoThrow('x = toString');
	});
	it('prototype-name-as-field-does-not-throw', () => {
		expectNoThrow('d = [a = 1]\nx = d/constructor');
	});
	it('prototype-name-as-parameter-does-not-throw', () => {
		expectNoThrow('f = (valueOf: Integer) => valueOf');
	});
	it('prototype-name-as-parameter-is-usable', () => {
		expectLastTypeString('f = (valueOf: Integer) => valueOf\nx = f(1)', '1');
	});
	it('prototype-name-as-definition-does-not-throw', () => {
		expectNoThrow('hasOwnProperty = 1\nx = hasOwnProperty');
	});
});

//#region Integer an Float

// Ein Integer im sicheren Bereich (±2^53 − 1) ist als Float exakt darstellbar und zur Laufzeit
// dieselbe number. Darüber würde er gerundet.
describe('Integer an Float', () => {
	it('Literal an Float-Definition', () => {
		expectCheck('x: Float = 6');
	});
	it('Literale an Float-Parameter', () => {
		expectCheck('x = divideFloat(5 2)');
	});
	it('negatives Literal an der Grenze', () => {
		expectCheck('x: Float = -9007199254740991');
	});
	it('beschränkter Integer an Float-Parameter', () => {
		expectCheck('f = (a: And(Integer GreaterInteger(0) LessInteger(10))) => divideFloat(a 2f)');
	});
	it('Integer-Literal in einer Float-Liste', () => {
		expectCheck('x: List(Float) = [1 2.5f]');
	});
	// Gegenprobe: unbeschränkt kann er über 2^53 liegen und würde gerundet.
	it('unbeschränkter Integer an Float bleibt ein Fehler', () => {
		expectErrorCodes('f = (a: Integer) => divideFloat(a 2f)', [ErrorCode.argumentTypeMismatch]);
	});
	it('Literal über dem sicheren Bereich bleibt ein Fehler', () => {
		expectErrorCodes('x: Float = 9007199254740993', [ErrorCode.definitionTypeMismatch]);
	});
	it('nur nach unten beschränkter Integer bleibt ein Fehler', () => {
		expectErrorCodes('f = (a: PositiveInteger) => divideFloat(a 2f)', [ErrorCode.argumentTypeMismatch]);
	});
	// Gegenprobe: Die andere Richtung bleibt gesperrt, ein Float ist nicht exakt.
	it('Float an Rational bleibt ein Fehler', () => {
		expectErrorCodes('x = divide(0.5f 2)', [ErrorCode.argumentTypeMismatch]);
	});
	it('Float an Integer bleibt ein Fehler', () => {
		expectErrorCodes('x: Integer = 4f', [ErrorCode.definitionTypeMismatch]);
	});
});

//#endregion Integer an Float

//#region KeyOf

// KeyOf bezeichnet die Schlüssel genau eines Werts. Ein Dictionary bekommt
// den Term seines Pfads wie eine Liste ihre Länge.
describe('KeyOf', () => {
	const data = 'data: Dictionary(Integer) = [a = 1 b = 2]\n';
	const other = 'other: Dictionary(Integer) = [a = 1]\n';
	it('getField mit KeyOf desselben Dictionary liefert den Elementtyp ohne Empty', () => {
		expectErrorCodes(data + 'Id = KeyOf(data)\nget = (id: Id) :> Integer => data.getField(id)', []);
	});
	// Gegenprobe: Ein anderes Dictionary gleichen Typs hat andere Schlüssel.
	it('getField mit KeyOf eines anderen Dictionary behält Empty', () => {
		expectErrorCodes(data + other + 'get = (id: KeyOf(other)) :> Integer => data.getField(id)', [ErrorCode.returnTypeMismatch]);
	});
	it('getField mit Text behält Empty', () => {
		expectErrorCodes(data + 'get = (id: Text) :> Integer => data.getField(id)', [ErrorCode.returnTypeMismatch]);
	});
	it('ein Text ist ohne Verengung kein KeyOf', () => {
		expectErrorCodes(data + 'get = (id: Text) :> KeyOf(data) => id', [ErrorCode.returnTypeMismatch]);
	});
	it('ein KeyOf ist ein Text', () => {
		expectErrorCodes(data + 'f = (id: KeyOf(data)) :> Text => id', []);
	});
	it('KeyOf eines anderen Dictionary passt nicht', () => {
		expectErrorCodes(data + other + 'f = (id: KeyOf(other)) :> KeyOf(data) => id', [ErrorCode.returnTypeMismatch]);
	});
	it('Early Exit mit Not(KeyOf) verengt', () => {
		expectErrorCodes(data + `get = (id: Text) :> Integer =>
	?(id)
		[Not(KeyOf(data))] => 0
	data.getField(id)`, []);
	});
	it('Zweig mit KeyOf verengt', () => {
		expectErrorCodes(data + `get = (id: Text) :> Integer =>
	?(id)
		[KeyOf(data)] => data.getField(id)
		() => 0`, []);
	});
	it('hasField verengt im branching', () => {
		expectErrorCodes(data + `get = (id: Text) :> Integer =>
	?(data.hasField(id))
		[false] => 0
	data.getField(id)`, []);
	});
	it('hasField verengt in filter', () => {
		expectErrorCodes(data + `known = (ids: List(Text)) :> Or([] List(KeyOf(data))) =>
	ids.filter((value) => data.hasField(value))`, []);
	});
	// Gegenprobe: hasField auf einem anderen Dictionary beweist nichts über data.
	it('hasField eines anderen Dictionary verengt nicht für data', () => {
		expectErrorCodes(data + other + `get = (id: Text) :> Integer =>
	?(other.hasField(id))
		[false] => 0
	data.getField(id)`, [ErrorCode.returnTypeMismatch]);
	});
	it('ein Parameter-Dictionary mit KeyOf seines Parameters', () => {
		expectErrorCodes('f = (d: Dictionary(Integer) k: KeyOf(d)) :> Integer => d.getField(k)', []);
	});
	it('am Aufruf zählt das Argument', () => {
		expectErrorCodes(data + other + `f = (d: Dictionary(Integer) k: KeyOf(d)) :> Integer => d.getField(k)
g = (k: KeyOf(data)) :> Integer => f(data k)
h = (k: KeyOf(data)) :> Integer => f(other k)`, [ErrorCode.argumentTypeMismatch]);
	});
	// Zwei Aufrufe liefern vielleicht verschiedene Werte.
	it('ein Aufrufergebnis beweist nichts', () => {
		expectErrorCodes(data + `make = () :> Dictionary(Integer) => data
g = (k: KeyOf(data)) :> Integer => make().getField(k)`, [ErrorCode.returnTypeMismatch]);
	});
	// Über einen Funktionsparameter, damit der Aufruf nicht zu einem Record gefaltet wird: Bei einem
	// Record-Typ sind die Schlüssel tatsächlich dieselben (seine Pflichtfelder).
	it('KeyOf zweier Aufrufergebnisse sind verschiedene Schlüssel', () => {
		expectErrorCodes(`f = (make: () :> Dictionary(Integer) k: KeyOf(make())) :> KeyOf(make()) => k`, [ErrorCode.returnTypeMismatch]);
	});
	it('hasField verengt bei einem Parameter-Dictionary', () => {
		expectErrorCodes(`get = (d: Dictionary(Integer) id: Text) :> Integer =>
	?(d.hasField(id))
		[false] => 0
	d.getField(id)`, []);
	});
	it('KeyOf eines Record-Typs sind seine Pflichtfelder', () => {
		expectLastTypeString('R = [a: Integer b?: Integer c: Or([] Text)]\nf = (r: R) => r\nK = KeyOf(f([a = 1 c = []]))', 'TypeOf(Or(§a§ §c§))');
	});
	// Der Term eines Parameters gilt nur für einen Aufruf: Er verlässt die Funktion nicht.
	it('der Term eines Parameters entkommt nicht über den abgeleiteten Rückgabetyp', () => {
		expectErrorCodes(data + other + `keys = (d: Dictionary(Integer) ids: List(Text)) => ids.filter((value) => d.hasField(value))
g = (ids: List(Text)) :> Or([] List(KeyOf(data))) => keys(other ids)`, [ErrorCode.returnTypeMismatch]);
	});
	// Die Schlüssel einer Top-Level-Bindung bleiben im abgeleiteten Rückgabetyp.
	it('der Term einer Top-Level-Bindung bleibt im abgeleiteten Rückgabetyp', () => {
		expectErrorCodes(data + `known = (ids: List(Text)) => ids.filter((value) => data.hasField(value))
g = (ids: List(Text)) :> Or([] List(KeyOf(data))) => known(ids)`, []);
	});
	// Ein Schlüssel von d beweist, dass d nicht leer ist.
	it('hasField verengt auch bei einem optionalen Dictionary', () => {
		expectErrorCodes(`get = (d: Or([] Dictionary(Integer)) id: Text) :> Integer =>
	?(d.hasField(id))
		[false] => 0
	d.getField(id)`, []);
	});
	it('der Schlüssel im Callback von mapDictionary ist ein KeyOf', () => {
		expectErrorCodes(data + 'ids = data.mapDictionary((value key) => key).toList()\nf = () :> Or([] List(KeyOf(data))) => ids', []);
	});
	// Der Schlüssel im Callback passt zu seinem eigenen Parameter, auch ohne Term am Dictionary.
	it('mapDictionary auf einem Aufrufergebnis', () => {
		expectErrorCodes(`make = (x: Integer) :> Dictionary(Integer) => [a = x]
f = () => make(1).mapDictionary((value key) => key)`, []);
	});
	it('mapDictionary auf einem Record', () => {
		expectErrorCodes('f = () => [a = 1 b = 2].mapDictionary((value key) => key)', []);
	});
	it('findKey liefert einen KeyOf oder Empty', () => {
		expectErrorCodes(data + 'f = () :> Or([] KeyOf(data)) => data.findKey((value) => value.equal(2))', []);
	});
	// Gegenprobe: ohne Empty passt das Ergebnis von findKey nicht.
	it('findKey kann Empty liefern', () => {
		expectErrorCodes(data + 'f = () :> KeyOf(data) => data.findKey((value) => value.equal(2))', [ErrorCode.returnTypeMismatch]);
	});
	it('ein Pflichtfeld eines Record-Typs ist ein KeyOf', () => {
		expectErrorCodes('r = [a = 1 b = 2]\nx: KeyOf(r) = §a§', []);
	});
	it('ein fehlendes Feld eines Record-Typs ist kein KeyOf', () => {
		expectErrorCodes('r = [a = 1 b = 2]\nx: KeyOf(r) = §c§', [ErrorCode.definitionTypeMismatch]);
	});
	it('ein optionales Feld ist kein KeyOf', () => {
		expectErrorCodes('R = [a: Integer b?: Integer]\nf = (r: R) :> KeyOf(r) => §b§', [ErrorCode.returnTypeMismatch]);
	});
	it('KeyOf von Empty ist Never', () => {
		expectLastTypeString('x = []\nK = KeyOf(x)', 'TypeOf(Never)');
	});
	it('KeyOf zeigt den Namen des Werts', () => {
		expectLastTypeString(data + 'K = KeyOf(data)', 'TypeOf(KeyOf(data))');
	});
});

//#endregion KeyOf

//#region Regex

describe('Regex', () => {
	it('ein regex-Literal trägt die Gruppen seines Patterns', () => {
		expectLastTypeString('p = regex§^(?<year>[0-9]{4})(-(?<day>[0-9]{2}))?$§', 'Regex(year _? day?)');
	});
	it('ein regex-Literal ohne Gruppen', () => {
		expectLastTypeString('p = regex§^abc$§', 'Regex()');
	});
	it('ein Regex ohne Gruppen und eins mit einer unbenannten Gruppe sind verschiedene Typen', () => {
		expectLastTypeString('empty = regex§a§\np = regex§(a)§', 'Regex(_)');
	});
	it('ein benanntes Capture ist Text', () => {
		expectLastTypeString('p = regex§^(?<year>[0-9]{4})$§\nC = TypeOf(p)/NamedCaptures', 'TypeOf([year: Text])');
	});
	it('ein optionales benanntes Capture kann Empty sein', () => {
		expectLastTypeString('p = regex§^(?<year>[0-9]{4})?$§\nC = TypeOf(p)/NamedCaptures', 'TypeOf([year: Or(Empty Text)])');
	});
	it('ohne benannte Gruppen sind die benannten Captures Empty', () => {
		expectLastTypeString('p = regex§^(a)$§\nC = TypeOf(p)/NamedCaptures', 'TypeOf(Empty)');
	});
	it('matchRegex liefert die Captures des Patterns', () => {
		expectLastTypeString('p = regex§^(?<year>[0-9]{4})$§\nf = (text: Text) => matchRegex(text p)', `(text: Text) -> Or(
  Empty
  [
    namedCaptures: [year: Text]
    unnamedCaptures: [Text Text]
  ]
)`);
	});
	it('ein Tippfehler im Gruppennamen ist ein Fehler', () => {
		expectErrorCodes(`p = regex§^(?<year>[0-9]{4})$§
f = (text: Text) => ?(matchRegex(text p))
	([]) => §§
	(captures: Any) => captures/namedCaptures/yaer`, [ErrorCode.dereferenceFailed]);
	});
	it('die Captures nach Position sind ein Tupel aus Match und Gruppen', () => {
		expectLastTypeString(`p = regex§^(a)(b)?$§
f = (text: Text) => ?(matchRegex(text p))
	([]) => []
	(captures: Any) => captures/unnamedCaptures`, '(text: Text) -> Or(Empty [Text Text Or(Empty Text)])');
	});
	it('ein interpolierter Text ist ein Fehler', () => {
		expectErrorCodes('prefix = §a§\np = regex§^§(prefix)§', [ErrorCode.regexInterpolationNotRegex]);
	});
	it('ein interpolierter Wert vom Typ Any ist ein Fehler', () => {
		expectErrorCodes('f = (x: Any) => regex§^§(x)§', [ErrorCode.regexInterpolationNotRegex]);
	});
	it('Text kommt über escapeRegex hinein', () => {
		expectLastTypeString('prefix = §a.b§\np = regex§^§(escapeRegex(prefix))(?<rest>.*)$§', 'Regex(rest)');
	});
	it('ein interpoliertes Regex bringt seine Gruppen mit', () => {
		expectLastTypeString('inner = regex§(?<a>x)§\np = regex§^§(inner)?(b)$§', 'Regex(a? _)');
	});
	it('ein interpoliertes Regex aus parseRegex ergibt Or(Regex Error)', () => {
		expectLastTypeString(`f = (text: Text) => ?(parseRegex(text))
	(failure: Error) => failure
	(inner: Regex) => regex§^§(inner)$§`, '(text: Text) -> Or(Error Regex)');
	});
	it('ein ungültiges Pattern ist ein Fehler und ergibt den allgemeinen Regex', () => {
		expectLastTypeString('p = regex§(a§', 'Regex', [{
			code: ErrorCode.invalidRegex,
			message: 'Invalid regular expression: /(a/: Unterminated group',
			startRowIndex: 0,
			startColumnIndex: 4,
			endRowIndex: 0,
			endColumnIndex: 13,
		}]);
	});
	it('ein Pattern in einer Zeichenklasse ist ein Fehler an der Interpolation', () => {
		expectLastTypeString('inner = regex§x§\np = regex§[§(inner)]§', 'Regex()', [{
			code: ErrorCode.invalidRegexInterpolationPosition,
			message: 'A pattern can not be interpolated in a character class.',
			startRowIndex: 1,
			startColumnIndex: 13,
			endRowIndex: 1,
			endColumnIndex: 18,
		}]);
	});
	it('ein doppelter Gruppenname über Teilmuster hinweg ist ein Fehler', () => {
		expectErrorCodes('inner = regex§(?<a>x)§\np = regex§(?<a>y)§(inner)§', [ErrorCode.duplicateRegexGroupName]);
	});
	it('jedes Regex passt zum allgemeinen', () => {
		expectErrorCodes('p: Regex = regex§(?<a>x)§', []);
	});
	it('ein Regex mit anderen Gruppen passt nicht', () => {
		expectErrorCodes('p: TypeOf(regex§(?<a>x)§) = regex§(?<b>x)§', [ErrorCode.definitionTypeMismatch]);
	});
	it('ein Regex mit Pflichtgruppe passt, wo die Gruppe optional ist', () => {
		expectErrorCodes('p: TypeOf(regex§(?<a>x)?§) = regex§(?<a>x)§', []);
	});
	it('der allgemeine Regex hat optionale Captures nach Position', () => {
		expectLastTypeString('C = Regex/UnnamedCaptures', 'TypeOf(List(Or(Empty Text)))');
	});
	it('der allgemeine Regex hat optionale benannte Captures', () => {
		expectLastTypeString('C = Regex/NamedCaptures', 'TypeOf(Or(Empty Dictionary(Or(Empty Text))))');
	});
});

//#endregion Regex

//#region Hinweis branchingFallback

describe('Hinweis branchingFallback', () => {
	const getFallbackHints = (code: string, enabled = true): CompilerError[] => {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {}, { reportBranchingFallback: enabled });
		return parsed.checked!.errors.filter(error => error.code === ErrorCode.branchingFallback);
	};
	const expectFallbackMessages = reportAtCaller((code: string, messages: string[]) => {
		expect(getFallbackHints(code).map(error => error.message)).to.deep.equal(messages);
	});
	it('kein Hinweis, wenn die Laufzeitart reicht', () => {
		expectFallbackMessages(`f = (cards: Or([] List(Integer))) :> Integer =>
	?(cards)
		[Empty] => 0
	cards.length()`, []);
	});
	it('Any im Elementtyp stört den Test nach Laufzeitart nicht', () => {
		expectFallbackMessages(`f = (cards: Or([] List(Any))) :> Integer =>
	?(cards)
		[Empty] => 0
	cards.length()`, []);
	});
	it('Any im Elementtyp gegen einen engeren Elementtyp wird gemeldet', () => {
		expectFallbackMessages(`f = (cards: Or(Text List(Any))) :> Integer =>
	?(cards)
		[List(Integer)] => 0
	1`, ['Branching uses the full runtime type check: no cheap test separates List(Integer) from Text List(Any).']);
	});
	it('ein Argument vom Typ Any wird als ganzer Typ genannt', () => {
		expectFallbackMessages(`f = (value: Any) :> Integer =>
	?(value)
		[Integer] => 1
	0`, ['Branching uses the full runtime type check: the argument type is Any.']);
	});
	it('mehrere Argumente werden gemeldet', () => {
		expectFallbackMessages(`f = (a: Integer b: Integer) :> Integer =>
	?(a b)
		[Integer] => 1
	0`, ['Branching uses the full runtime type check: a cheap test needs exactly one argument without spread.']);
	});
	it('ein branch, der kein Funktionsliteral ist, wird gemeldet', () => {
		expectFallbackMessages(`g = (value: Integer) :> Integer => 1
f = (value: Integer) :> Integer =>
	?(value)
		g`, ['Branching uses the full runtime type check: this branch is not a function with a single type as head.']);
	});
	it('Records ohne unterscheidendes Literalfeld werden mit Kopf und Rest gemeldet', () => {
		expectFallbackMessages(`f = (value: Or([a: Integer] [b: Text])) :> Integer =>
	?(value)
		[[a: Integer]] => 1
	0`, ['Branching uses the full runtime type check: no cheap test separates [a: Integer] from [a: Integer] [b: Text].']);
	});
	it('markiert wird das Argument', () => {
		const [hint] = getFallbackHints(`f = (value: Any) :> Integer =>
	?(value)
		[Integer] => 1
	0`);
		expect(hint && [hint.startRowIndex, hint.startColumnIndex, hint.endRowIndex, hint.endColumnIndex]).to.deep.equal([1, 2, 1, 9]);
	});
	it('markiert wird der Kopf des branches, an dem es scheitert', () => {
		const [hint] = getFallbackHints(`f = (value: Or([a: Integer] [b: Text])) :> Integer =>
	?(value)
		[[a: Integer]] => 1
	0`);
		expect(hint && [hint.startRowIndex, hint.startColumnIndex, hint.endRowIndex, hint.endColumnIndex]).to.deep.equal([2, 2, 2, 16]);
	});
	it('ohne die Option kein Hinweis', () => {
		expect(getFallbackHints(`f = (value: Any) :> Integer =>
	?(value)
		[Integer] => 1
	0`, false)).to.deep.equal([]);
	});
	// Geprüfte Stellen lassen sich abhaken, damit jul --hints nur neue zeigt.
	const getIgnoreCodes = (code: string, enabled: boolean): ErrorCode[] => {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {}, { reportBranchingFallback: enabled });
		return parsed.checked!.errors
			.map(error => error.code)
			.filter(errorCode => errorCode === ErrorCode.branchingFallback
				|| errorCode === ErrorCode.unusedIgnoreComment
				|| errorCode === ErrorCode.invalidIgnoreComment);
	};
	const ignoredFallback = `f = (value: Any) :> Integer =>
	#ignore JUL5156 bewusst so
	?(value)
		[Integer] => 1
	0`;
	it('#ignore unterdrückt den Hinweis', () => {
		expect(getIgnoreCodes(ignoredFallback, true)).to.deep.equal([]);
	});
	// Ohne die Option wird der Hinweis nicht ermittelt, das #ignore wäre sonst im Build ohne
	// --hints jedes Mal wirkungslos.
	it('ohne die Option meldet #ignore JUL5156 nichts', () => {
		expect(getIgnoreCodes(ignoredFallback, false)).to.deep.equal([]);
	});
	it('mit der Option meldet ein #ignore JUL5156 ohne Hinweis darunter, dass es nichts unterdrückt', () => {
		expect(getIgnoreCodes(`f = (value: Or([] Integer)) :> Integer =>
	#ignore JUL5156
	?(value)
		[Empty] => 0
	value`, true)).to.deep.equal([ErrorCode.unusedIgnoreComment]);
	});
});

//#endregion Hinweis branchingFallback

//#region berechneter Wert als branch-Kopf

// Ein Wert im Kopf heißt "gleich diesem Wert". Bei einem berechneten Wert ist sein statischer Typ
// (hier GreaterInteger(1)) nur eine Obermenge: Er darf den Rest nicht verengen (Jul-Fund 96 in yugioh).
// Die Kontrollen mit einem Typ als Kopf zeigen das richtige Verhalten dort, wo es gilt.
describe('berechneter Wert als branch-Kopf', () => {
	it('verengt den Rest nicht', () => {
		expectErrorCodes(`g = (x: 1) => x
f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[values.length().add(1)] => 0
		() => g(index)`, [ErrorCode.argumentTypeMismatch]);
	});
	it('Kontrolle: ein Typ als Kopf verengt den Rest', () => {
		expectErrorCodes(`g = (x: 1) => x
f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[GreaterInteger(1)] => 0
		() => g(index)`, []);
	});
	it('macht ein branching ohne Catch-all nicht vollständig', () => {
		expectResolvedReturnType(`f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[1] => 0
		[values.length().add(1)] => 1`, 'Or(0 1 Error)');
	});
	it('Kontrolle: ein Typ als Kopf macht das branching vollständig', () => {
		expectResolvedReturnType(`f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[1] => 0
		[GreaterInteger(1)] => 1`, 'Or(0 1)');
	});
	it('macht spätere branches nicht unerreichbar', () => {
		expectErrorCodes(`f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[values.length().add(1)] => 0
		[5] => 1
	2`, []);
	});
	// Not schließt nur den einen Wert aus: y kann 5 sein.
	it('Not eines berechneten Werts verengt nicht auf das Komplement seines Typs', () => {
		expectErrorCodes(`g = (x: 1) => x
f = (values: List(Integer) x: PositiveInteger) =>
	?(x)
		(y: Not(values.length().add(1))) => g(y)
	0`, [ErrorCode.argumentTypeMismatch]);
	});
	it('Kontrolle: Not eines Typs verengt auf das Komplement', () => {
		expectErrorCodes(`g = (x: 1) => x
f = (values: List(Integer) x: PositiveInteger) =>
	?(x)
		(y: Not(GreaterInteger(1))) => g(y)
	0`, []);
	});
	// Zwei berechnete Werte mit gleichem Typ können verschieden sein: Der zweite Kopf ist erreichbar.
	it('zwei Not berechneter Werte mit gleichem Typ sind nicht dasselbe', () => {
		expectErrorCodes(`f = (values: List(Integer) x: PositiveInteger) =>
	?(x)
		(y: Not(values.length().add(1))) => 0
		(y: Not(values.length().add(2))) => 1
	2`, []);
	});
	// Or mit einem berechneten Wert: Der Kopf fängt 5 und einen Wert, nicht alles ab 2.
	it('Or mit einem berechneten Wert macht das branching nicht vollständig', () => {
		expectResolvedReturnType(`f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[1] => 0
		[Or(5 values.length().add(1))] => 1`, 'Or(0 1 Error)');
	});
	it('Kontrolle: ein Typ als Kopf macht spätere branches unerreichbar', () => {
		expectErrorCodes(`f = (values: List(Integer) index: PositiveInteger) =>
	?(index)
		[GreaterInteger(1)] => 0
		[5] => 1
	2`, [ErrorCode.unreachableBranch]);
	});
});

//#endregion berechneter Wert als branch-Kopf

//#region Warnung ineffectiveNot

describe('Warnung ineffectiveNot', () => {
	const getWarnings = (code: string): CompilerError[] => {
		const parsed = parseCode(code, 'dummy.jul');
		checkTypes(parsed, {});
		return parsed.checked!.errors.filter(error => error.code === ErrorCode.ineffectiveNot);
	};
	// 0.5 ist eine Fraction, kein Float: das Not nimmt aus Float nichts heraus
	it('Not einer Fraction neben Float', () => {
		expectErrorCodes('T = And(Float Not(0.5))', [ErrorCode.ineffectiveNot]);
	});
	it('Not eines Floats neben Float wirkt', () => {
		expectErrorCodes('T = And(Float Not(0.5f))', []);
	});
	it('Not einer anderen Laufzeitart', () => {
		expectErrorCodes('T = And(Integer Not(Text))', [ErrorCode.ineffectiveNot]);
	});
	it('das Not vor den übrigen Choices', () => {
		expectErrorCodes('T = And(Not(Text) Integer)', [ErrorCode.ineffectiveNot]);
	});
	it('Not einer Grenze wirkt', () => {
		expectErrorCodes('T = And(PositiveInteger Not(GreaterInteger(5)))', []);
	});
	it('Not über einen Alias', () => {
		expectErrorCodes('Excluded = Not(Text)\nT = And(Integer Excluded)', [ErrorCode.ineffectiveNot]);
	});
	it('ein Not, das alles herausnimmt, ist nicht wirkungslos', () => {
		expectErrorCodes('T = And(Integer Not(Integer))', []);
	});
	it('nur Not-Choices: nichts, wogegen es wirken könnte', () => {
		expectErrorCodes('T = And(Not(Text) Not(Integer))', []);
	});
	it('eine Grenze, die erst am Aufrufort feststeht, wird nicht beurteilt', () => {
		expectErrorCodes('F = (n: Integer) => And(PositiveInteger Not(GreaterInteger(n)))', []);
	});
	it('Meldung und Position am Not', () => {
		const warnings = getWarnings('T = And(Float Not(0.5))');
		expect(warnings.map(warning => [warning.message, warning.startRowIndex, warning.startColumnIndex, warning.endRowIndex, warning.endColumnIndex]))
			.to.deep.equal([['Not excludes nothing: [\n  numerator: 1\n  denominator: 2\n] has no value in common with the other types of And.', 0, 14, 0, 22]]);
	});
});

//#endregion Warnung ineffectiveNot
