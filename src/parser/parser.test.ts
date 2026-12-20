import { expect } from 'chai';

import { BracketedExpression, DefinitionExpression, forEachChild, ParseFunctionCall, ParseDictionaryLiteral, ParseDictionaryTypeLiteral, ParseExpression, ParseBranching, ParseFunctionLiteral, ParseFunctionTypeLiteral, ParseListLiteral, ParseNestedReference, ParseParameterFields, ParseReference, ParseSingleDictionaryField, ParseSingleDefinition, ParseSingleDictionaryTypeField, ParseValueExpression, PositionedExpression, SymbolDefinition } from '../syntax-tree.js';
import { CompilerError, ErrorCode } from '../compiler-errors.js';
import { isCoreLibPath, parseCode } from './parser.js';
import { coreLibPath, parseFile } from '../compiler/node-host.js';
import { reportAtCaller } from '../test-util.js';
import { setFileSymbolIds, setParentsAndIds } from './parser-utils.js';

const expectParse = reportAtCaller((code: string, { result, errors, filePath }: {
	result?: ParseExpression[];
	errors?: CompilerError[];
	filePath?: string;
} = {}) => {
	const parserResult = parseCode(code, filePath ?? 'dummy.jul');
	// if (parserResult.errors?.length) {
	// 	console.log(parserResult.errors);
	// }
	expect(parserResult.syntax.errors).to.deep.equal(errors ?? []);
	if (result) {
		// Die Ids vergibt der Parser nachgelagert, im erwarteten Baum dieselben Funktionen. Die
		// Symboltabelle der Datei ist die gemessene, sie vergibt dieselben Ids erneut.
		setFileSymbolIds(parserResult.syntax.symbols, setParentsAndIds(result).symbolCount);
		expect(parserResult.syntax.expressions).to.deep.equal(result);
	}
});

/**
 * Die erwarteten Bäume sind zyklisch: Das Symbol zeigt auf seine Definition, die erst danach steht.
 * Im Parser entstehen beide zusammen, deshalb ist das Feld sonst readonly.
 */
function setDefinition(symbol: SymbolDefinition, definition: DefinitionExpression): void {
	(symbol as { definition?: DefinitionExpression; }).definition = definition;
}

const expectTextValue = reportAtCaller((code: string, expected: string) => {
	const parserResult = parseCode(code, 'dummy.jul');
	expect(parserResult.syntax.errors).to.deep.equal([]);
	const text = parserResult.syntax.expressions?.[0];
	if (text?.type !== 'text') {
		throw new Error('text expected');
	}
	const value = text.values.map(part => part.type === 'textToken' ? part.value : '').join('');
	expect(value).to.equal(expected);
});

describe('Parser', () => {
	//#region Literale und Schreibweisen
	// Ohne result wird nur geprüft, dass fehlerfrei geparst wird. Das reicht für
	// Schreibweisen, deren AST anderswo schon abgedeckt ist.
	it('reference-true', () => {
		expectParse('true');
	});
	it('text-multiline-with-escaped-comment', () => {
		expectParse('§\n\t§#\n§');
	});
	it('text-multiline', () => {
		expectParse('§\n\t12\n§');
	});
	it('text-multiline-regex-joins-lines', () => {
		expectTextValue('regex§\n\t^(a)\n\t\t(b)\n§', '^(a)(b)');
	});
	it('text-multiline-regex-single-line-has-no-trailing-newline', () => {
		expectTextValue('regex§\n\t^([^#]*)\n§', '^([^#]*)');
	});
	it('text-multiline-regex-skips-comment-lines', () => {
		expectTextValue('regex§\n\t^(a)\n\t# Kommentar\n\t(b)\n§', '^(a)(b)');
	});
	it('text-multiline-skips-comment-lines', () => {
		expectTextValue('§\n\ta\n\t# Kommentar\n\tb\n§', 'a\nb');
	});
	it('text-multiline-has-no-trailing-newline', () => {
		expectTextValue('§\n\ta\n\tb\n§', 'a\nb');
	});
	it('text-multiline-trailing-comment-line-adds-no-newline', () => {
		expectTextValue('§\n\ta\n\t# Kommentar\n§', 'a');
	});
	it('text-multiline-empty-last-line-adds-trailing-newline', () => {
		expectTextValue('§\n\ta\n\n§', 'a\n');
	});
	it('text-multiline-js-keeps-newlines', () => {
		expectTextValue('js§\n\ta\n\tb\n§', 'a\nb');
	});
	it('text-inline-with-language', () => {
		expectTextValue('regex§^a b§', '^a b');
	});
	it('text-inline-with-language-and-interpolation', () => {
		expectParse('x = 1\nhtml§<b>§(x)</b>§');
	});
	it('text-inline-with-language-starts-at-language', () => {
		const text = parseCode('regex§^a§', 'dummy.jul').syntax.expressions?.[0];
		expect(text).to.deep.include({
			type: 'text',
			language: 'regex',
			startRowIndex: 0,
			startColumnIndex: 0,
			endRowIndex: 0,
			endColumnIndex: 9,
		});
	});
	it('text-multiline-with-language-starts-at-language', () => {
		const text = parseCode('regex§\n\t^a\n§', 'dummy.jul').syntax.expressions?.[0];
		expect(text).to.deep.include({
			type: 'text',
			language: 'regex',
			startRowIndex: 0,
			startColumnIndex: 0,
			endRowIndex: 2,
			endColumnIndex: 1,
		});
	});
	it('text-inline-regex-keeps-spaces', () => {
		// Nur mehrzeilig werden die Zeilen ohne Einrückung verbunden
		expectTextValue('regex§\t^a§', '\t^a');
	});
	it('definition-with-literal-type-guard', () => {
		expectParse('a: 4 = 4');
	});
	it('float-literal', () => {
		expectParse('12.34f');
	});
	it('fraction-literal', () => {
		expectParse('12.34');
	});
	it('comment-before-text', () => {
		expectParse('# Destructuring import\n§a§');
	});
	it('function-type-literal', () => {
		expectParse('(delayMs: Float) :> Stream(Float)');
	});
	it('function-type-literal-pure', () => {
		expectParse('(a: Integer) -> Integer');
	});
	it('function-type-literal-impure', () => {
		expectParse('(a: Integer) ~> Integer');
	});
	it('function-literal-pure-arrow', () => {
		expectParse('(a: Integer) -> Integer => a');
	});
	it('function-literal-impure-arrow', () => {
		expectParse('(a: Integer) ~> Integer => a');
	});
	it('function-type-literal-in-params', () => {
		expectParse('(callback: (v: Integer) -> Integer) :> Integer');
	});
	// Regression: der bestehende :> Zweig bleibt unverändert erreichbar.
	it('function-type-literal-unknown', () => {
		expectParse('(a: Integer) :> Integer');
	});
	it('definition-with-function-type-guard', () => {
		expectParse('x: (b: B c: C) :> [] = []');
	});
	//#endregion Literale und Schreibweisen
	it('field-description', () => {
		expectParse('[\n\t# hallo\n\tsomeKey = 5\n]\n', {
			result: (() => {
				const field: ParseSingleDictionaryField = {
					"description": " hallo",
					"endColumnIndex": 12,
					"endRowIndex": 2,
					"name": {
						"endColumnIndex": 8,
						"endRowIndex": 2,
						"name": "someKey",
						"startColumnIndex": 1,
						"startRowIndex": 2,
						"type": "name",
					},
					"startColumnIndex": 1,
					"startRowIndex": 2,
					"type": "singleDictionaryField",
					"value": {
						"endColumnIndex": 12,
						"endRowIndex": 2,
						"startColumnIndex": 11,
						"startRowIndex": 2,
						"type": "integer",
						"value": 5n,
					},
				};
				field.name.parent = field;
				field.value!.parent = field;
				const dictionary: ParseDictionaryLiteral = {
					"endColumnIndex": 1,
					"endRowIndex": 3,
					"fields": [
						field,
					],
					"symbols": {
						"someKey": {
							"description": " hallo",
							"endColumnIndex": 8,
							"endRowIndex": 2,
							"functionParameterIndex": undefined,
							"startColumnIndex": 1,
							"startRowIndex": 2,
							"typeExpression": undefined as any,
						},
					},
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"type": "dictionary",
				};
				dictionary.fields[0].parent = dictionary;
				setDefinition(dictionary.symbols.someKey!, field);
				const result: ParseExpression[] = [
					dictionary,
				];
				return result;
			})(),
		});
	});
	it('escaped-field', () => {
		expectParse('[\n\t§someKey§ = 5\n]\n', {
			result: (() => {
				const field: ParseSingleDictionaryField = {
					"description": undefined,
					"endColumnIndex": 14,
					"endRowIndex": 1,
					"name": {
						"endColumnIndex": 10,
						"endRowIndex": 1,
						"startColumnIndex": 1,
						"startRowIndex": 1,
						"type": "text",
						values: [
							{
								type: "textToken",
								value: "someKey"
							}
						],
					},
					"startColumnIndex": 1,
					"startRowIndex": 1,
					"type": "singleDictionaryField",
					"value": {
						"endColumnIndex": 14,
						"endRowIndex": 1,
						"startColumnIndex": 13,
						"startRowIndex": 1,
						"type": "integer",
						"value": 5n,
					},
				};
				field.name.parent = field;
				field.value!.parent = field;
				const dictionary: ParseDictionaryLiteral = {
					"endColumnIndex": 1,
					"endRowIndex": 2,
					"fields": [
						field,
					],
					"symbols": {
						"someKey": {
							"description": undefined,
							"endColumnIndex": 10,
							"endRowIndex": 1,
							"functionParameterIndex": undefined,
							"startColumnIndex": 1,
							"startRowIndex": 1,
							"typeExpression": undefined as any,
						},
					},
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"type": "dictionary",
				};
				dictionary.fields[0].parent = dictionary;
				setDefinition(dictionary.symbols.someKey!, field);
				const result: ParseExpression[] = [
					dictionary,
				];
				return result;
			})(),
		});
	});
	// somekey?: Text: das Feld darf im Wert fehlen
	// ein ? außerhalb eines Dictionary-Typs ist ein Fehler am Feld
	it('optional-field-in-dictionary-is-error', () => {
		const parserResult = parseCode('x = [a?: Integer = 1]', 'dummy.jul');
		expect(parserResult.syntax.errors.map(error => error.code)).to.include(ErrorCode.optionalNotAllowedOutsideDictionaryType);
	});
	it('optional-field-in-definition-is-error', () => {
		const parserResult = parseCode('a?: Integer = 1', 'dummy.jul');
		expect(parserResult.syntax.errors.map(error => error.code)).to.include(ErrorCode.optionalNotAllowedOutsideDictionaryType);
	});
	it('optional-parameter-is-error', () => {
		const parserResult = parseCode('f = (a?: Integer) => a', 'dummy.jul');
		expect(parserResult.syntax.errors.map(error => error.code)).to.include(ErrorCode.optionalNotAllowedOutsideDictionaryType);
	});
	it('dictionary-type-optional-field', () => {
		const parserResult = parseCode('[\n\tsomeKey?: Text\n\tother: Integer\n]', 'dummy.jul');
		expect(parserResult.syntax.errors).to.deep.equal([]);
		const dictionaryType = parserResult.syntax.expressions?.[0] as ParseDictionaryTypeLiteral;
		expect(dictionaryType.type).to.equal('dictionaryType');
		expect(dictionaryType.fields.map(field => field.type === 'singleDictionaryTypeField' && field.optional === true))
			.to.deep.equal([true, false]);
		expect((dictionaryType.fields[0] as ParseSingleDictionaryTypeField).name).to.deep.include({ name: 'someKey' });
	});
	it('dictionary-type', () => {
		expectParse('[\n\tsomeKey: Text\n]', {
			result: (() => {
				const field: ParseSingleDictionaryTypeField = {
					description: undefined,
					"endColumnIndex": 14,
					"endRowIndex": 1,
					"name": {
						"endColumnIndex": 8,
						"endRowIndex": 1,
						"name": "someKey",
						"startColumnIndex": 1,
						"startRowIndex": 1,
						"type": "name",
					},
					"startColumnIndex": 1,
					"startRowIndex": 1,
					"type": "singleDictionaryTypeField",
					"typeGuard": {
						"endColumnIndex": 14,
						"endRowIndex": 1,
						"name": {
							"endColumnIndex": 14,
							"endRowIndex": 1,
							"name": "Text",
							"startColumnIndex": 10,
							"startRowIndex": 1,
							"type": "name",
						},
						"startColumnIndex": 10,
						"startRowIndex": 1,
						"type": "reference",
					},
				};
				field.name.parent = field;
				field.typeGuard!.parent = field;
				const dictionaryType: ParseDictionaryTypeLiteral = {
					"endColumnIndex": 1,
					"endRowIndex": 2,
					"fields": [
						field
					],
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"symbols": {
						"someKey": {
							"description": undefined,
							"endColumnIndex": 8,
							"endRowIndex": 1,
							"functionParameterIndex": undefined,
							"startColumnIndex": 1,
							"startRowIndex": 1,
							// Dasselbe Objekt wie im Feld, im Parser auch.
							"typeExpression": field.typeGuard,
						},
					},
					"type": "dictionaryType",
				};
				dictionaryType.fields[0].parent = dictionaryType;
				setDefinition(dictionaryType.symbols.someKey!, field);
				const result: ParseExpression[] = [
					dictionaryType,
				];
				return result;
			})(),
		});
	});
	it('destructuring', () => {
		expectParse('(var var2) = [4 5]');
	});
	//#region Funktionen
	it('function-single-line-body', () => {
		expectParse('(a b) => log(a)');
	});
	it('function-multiline-body', () => {
		expectParse('(a b) =>\n\tlog(a)\n\tlog(b)');
	});
	it('function-param-type-guard', () => {
		expectParse('(a: Text) => a');
	});
	it('function-rest-param', () => {
		expectParse('(a ...restArg) => restArg');
	});
	it('function-multiline-params', () => {
		expectParse('(\n\ta\n) =>\n\trestArg');
	});
	it('function-multiline-params-with-rest', () => {
		expectParse('(\n\ta\n\t...restArg\n) =>\n\trestArg');
	});
	it('function-call-multiline-argument', () => {
		expectParse('myFunc(\n\t§someValue§\n)');
	});
	// Windows-Zeilenenden (CRLF): parseJulCode schneidet das '\r' ab und meldet dafür
	// pro betroffener Zeile einen eigenen Fehler, statt dass die Kaskade aus
	// unparsedRestOfRow/expectedOneOf entsteht.
	it('function-call-multiline-argument-with-crlf', () => {
		expectParse('myFunc(\r\n\t§someValue§\r\n)', {
			errors: [
				{
					code: ErrorCode.windowsLineEnding,
					message: 'Line uses \\r\\n (Windows) instead of \\n as line ending.',
					startRowIndex: 0,
					startColumnIndex: 7,
					endRowIndex: 0,
					endColumnIndex: 8,
				},
				{
					code: ErrorCode.windowsLineEnding,
					message: 'Line uses \\r\\n (Windows) instead of \\n as line ending.',
					startRowIndex: 1,
					startColumnIndex: 12,
					endRowIndex: 1,
					endColumnIndex: 13,
				},
			],
		});
	});
	// Steht nach => gar nichts, fehlt der Rumpf. Der Knoten entsteht trotzdem mit leerem
	// body, damit die Definition ihren Wert behält. Gegenstück in checker.test.ts:
	// function-with-empty-body-does-not-throw.
	it('function-without-body', () => {
		expectParse('f = () =>', {
			errors: [
				{
					"code": ErrorCode.expectedExpression,
					"endColumnIndex": 9,
					"endRowIndex": 0,
					"message": "expression expected after =>",
					"startColumnIndex": 7,
					"startRowIndex": 0,
				},
			],
		});
	});
	//#endregion Funktionen
	//#region Einrückung
	it('space-indentation-single-line', () => {
		expectParse('foo(\n    a = 1\n)', {
			errors: [
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 1 tab(s).',
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 4,
					expectedIndent: 1,
				},
			],
		});
	});
	// Der einzeilige Fall allein reicht als Abdeckung nicht: eine Erkennung, die jede Zeile
	// mit führendem Leerzeichen pauschal als "gleiche Ebene, falsches Zeichen" behandelt,
	// kann ein echtes Dedent (hier die schließende Klammer von bar in Zeile 4) nicht mehr
	// davon unterscheiden, sobald die ganze Datei auf Leerzeichen umgestellt ist. Dann
	// kaskadiert die Fehlinterpretation über die Verschachtelung hinweg.
	it('space-indentation-nested-with-dedent', () => {
		expectParse('foo(\n  a = bar(\n    x = 1\n    y = 2\n  )\n  b = 3\n)', {
			errors: [
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 1 tab(s).',
					startRowIndex: 1,
					startColumnIndex: 0,
					endRowIndex: 1,
					endColumnIndex: 2,
					expectedIndent: 1,
				},
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 2 tab(s).',
					startRowIndex: 2,
					startColumnIndex: 0,
					endRowIndex: 2,
					endColumnIndex: 4,
					expectedIndent: 2,
				},
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 2 tab(s).',
					startRowIndex: 3,
					startColumnIndex: 0,
					endRowIndex: 3,
					endColumnIndex: 4,
					expectedIndent: 2,
				},
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 1 tab(s).',
					startRowIndex: 4,
					startColumnIndex: 0,
					endRowIndex: 4,
					endColumnIndex: 2,
					expectedIndent: 1,
				},
				{
					code: ErrorCode.spaceIndentation,
					message: 'Indentation uses spaces instead of tabs. Expected 1 tab(s).',
					startRowIndex: 5,
					startColumnIndex: 0,
					endRowIndex: 5,
					endColumnIndex: 2,
					expectedIndent: 1,
				},
			],
		});
	});
	//#endregion Einrückung
		it('branching-error', () => {
			expectParse('_ = 4 ?\n\t[4] =>\n\t\tlog(\n\t\t\t4)', {
				errors: [
					{
						code: ErrorCode.closingBracketNotOnOwnLine,
						message: 'Closing bracket must be on its own line after a multiline list.',
						startRowIndex: 3,
						startColumnIndex: 4,
						endRowIndex: 3,
						endColumnIndex: 5,
					},
				],
			});
		});
	it('branching-without-branches-is-error', () => {
		expectParse('f = (value: Integer) =>\n\tvalue ?', {
			errors: [
				{
					code: ErrorCode.branchingHasNoBranches,
					message: 'Branching has no branches.',
					startRowIndex: 1,
					startColumnIndex: 1,
					endRowIndex: 2,
					endColumnIndex: 0,
				},
			],
		});
	});
	it('function-literal-return-type', () => {
		expectParse('() :> [] => []', {
			result: (() => {
				const functionLiteral: ParseFunctionLiteral = {
					"arrow": "unknown",
					"body": [
						{
							"endColumnIndex": 14,
							"endRowIndex": 0,
							"startColumnIndex": 12,
							"startRowIndex": 0,
							"type": "empty",
						},
					],
					"endColumnIndex": 14,
					"endRowIndex": 0,
					"params": {
						"endColumnIndex": 2,
						"endRowIndex": 0,
						"rest": undefined,
						"singleFields": [],
						"startColumnIndex": 0,
						"startRowIndex": 0,
						symbols: {},
						"type": "parameters",
					},
					"returnType": {
						"endColumnIndex": 8,
						"endRowIndex": 0,
						"startColumnIndex": 6,
						"startRowIndex": 0,
						"type": "empty",
					},
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"symbols": {},
					"type": "functionLiteral",
				};
				functionLiteral.body[0]!.parent = functionLiteral;
				functionLiteral.params.parent = functionLiteral;
				functionLiteral.returnType!.parent = functionLiteral;
				return [
					functionLiteral,
				];
			})(),
		});
	});
	it('type-function-type-literal', () => {
		expectParse('true :> []');
	});
	it('uncomplete-nested-reference', () => {
		expectParse('a/', {
			result: (() => {
				const nestedReference: ParseNestedReference = {
					"endColumnIndex": 2,
					"endRowIndex": 0,
					"nestedKey": undefined,
					"source": {
						"endColumnIndex": 1,
						"endRowIndex": 0,
						"name": {
							"endColumnIndex": 1,
							"endRowIndex": 0,
							"name": "a",
							"startColumnIndex": 0,
							"startRowIndex": 0,
							"type": "name",
						},
						"startColumnIndex": 0,
						"startRowIndex": 0,
						"type": "reference",
					},
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"type": "nestedReference",
				};
				nestedReference.source.parent = nestedReference;
				return [
					nestedReference,
				];
			})(),
			errors: [
				{
					"code": ErrorCode.expectedNestedKey,
					"endColumnIndex": 2,
					"endRowIndex": 0,
					"message": "Expected a nested key",
					"startColumnIndex": 1,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('uncomplete-list', () => {
		expectParse('[4 ]', {
			result: (() => {
				const list: ParseListLiteral = {
					"endColumnIndex": 4,
					"endRowIndex": 0,
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"type": "list",
					"values": [
						{
							"endColumnIndex": 2,
							"endRowIndex": 0,
							"startColumnIndex": 1,
							"startRowIndex": 0,
							"type": "integer",
							"value": 4n,
						},
					],
				};
				list.values[0].parent = list;
				return [list];
			})(),
			errors: [
				{
					"code": ErrorCode.expectedExpression,
					"endColumnIndex": 3,
					"endRowIndex": 0,
					"message": "expression expected",
					"startColumnIndex": 3,
					"startRowIndex": 0,
				},
			],
		});
	});
	it('uncomplete-dictionary-field', () => {
		expectParse('[\n\ta = \n]', {
			result: (() => {
				const dictionary: ParseDictionaryLiteral = {
					"endColumnIndex": 1,
					"endRowIndex": 2,
					"fields": [
						{
							"description": undefined,
							"endColumnIndex": 5,
							"endRowIndex": 1,
							"name": {
								"endColumnIndex": 2,
								"endRowIndex": 1,
								"name": "a",
								// "parent": [Circular],
								"startColumnIndex": 1,
								"startRowIndex": 1,
								"type": "name",
							},
							// "parent": [Circular],
							"startColumnIndex": 1,
							"startRowIndex": 1,
							"type": "singleDictionaryField",
							"value": undefined,
						},
					],
					"startColumnIndex": 0,
					"startRowIndex": 0,
					"symbols": {
						"a": {
							"description": undefined,
							"endColumnIndex": 2,
							"endRowIndex": 1,
							"functionParameterIndex": undefined,
							"startColumnIndex": 1,
							"startRowIndex": 1,
							"typeExpression": undefined,
						},
					},
					"type": "dictionary",
				};
				dictionary.fields[0].parent = dictionary;
				(dictionary.fields[0] as any).name.parent = dictionary.fields[0];
				setDefinition(dictionary.symbols.a!, dictionary.fields[0] as any);
				return [
					dictionary,
				];
			})(),
			errors: [
				{
					"code": ErrorCode.assignedValueMissingForDictionaryField,
					"endColumnIndex": 5,
					"endRowIndex": 1,
					"message": "assignedValue missing for singleDictionaryField",
					"startColumnIndex": 1,
					"startRowIndex": 1,
				},
			],
		});
	});
	// Ein Feld eines Dictionary-Literals hat keinen eigenen Typ. Geprüft wird über den Typ des
	// ganzen Literals, z.B. an der Definition: `x: [a: Integer] = [a = 1]`.
	it('dictionary-field-type-guard-not-allowed', () => {
		expectParse('x = [a: Integer = 1]', {
			errors: [
				{
					"code": ErrorCode.typeGuardNotAllowedForDictionaryField,
					"message": "typeGuard is not allowed for dictionary field",
					"startRowIndex": 0,
					"startColumnIndex": 8,
					"endRowIndex": 0,
					"endColumnIndex": 15,
				},
			],
		});
	});
	//#region Datenklammer
	// Ein Datenliteral muss eckig sein. Rund ist eine Bindungsstelle.
	it('data-literal-must-be-square', () => {
		expectParse('x = (1 2)', {
			errors: [
				{
					"code": ErrorCode.dataLiteralMustUseSquareBrackets,
					"message": "data literal must use square brackets [ ]",
					"startRowIndex": 0,
					"startColumnIndex": 4,
					"endRowIndex": 0,
					"endColumnIndex": 9,
				},
			],
		});
	});
	// Die Argumentliste ist rund geschrieben, ihr Inhalt bleibt eine Kollektion.
	it('argument-list-stays-round', () => {
		expectParse('f(1 2)');
	});
	// Leere Parameterliste: bindet nichts, matcht jeden Wert.
	it('empty-parameter-list-stays-round', () => {
		expectParse('() => 1');
	});
	// Eckig vor => ist kein Fehler, sondern der Parametertyp -
	// die beklammerte Entsprechung zu `Text => true`.
	it('square-before-arrow-is-parameter-type', () => {
		expectParse('[Text Float] => true');
	});
	//#endregion Datenklammer
	//#region Import
	// getImportedPaths sammelt Abhängigkeiten nur von der direkten Zuweisung
	// `x = import(...)` - ein bloßer Aufruf ohne Zuweisung wird laut TODO in
	// getImportedPaths (case 'functionCall': return;) heute stillschweigend übersprungen:
	// die Zieldatei landet nie in dependencies/parsedDocuments, der Checker fällt beim
	// Typchecken later lautlos auf Any zurück (checker.ts case 'import'). Das soll
	// stattdessen gemeldet werden, statt lautlos zu verpuffen.
	it('import-without-assignment-is-reported', () => {
		expectParse('import(§./some-file.jul§)', {
			errors: [
				{
					code: ErrorCode.unsupportedImportPosition,
					message: 'import(...) is only supported as the direct value of a top-level definition or destructuring.',
					startRowIndex: 0,
					startColumnIndex: 0,
					endRowIndex: 0,
					endColumnIndex: 25,
				},
			],
		});
	});
	// Sonst gelangten die Tests über den Import in den normalen Build.
	it('test-file-import-outside-test-file-is-reported', () => {
		expectParse('a = import(§./a.test.jul§)', {
			errors: [
				{
					code: ErrorCode.testFileImportedOutsideTests,
					message: 'A *.test.jul file can only be imported from another *.test.jul file.',
					startRowIndex: 0,
					startColumnIndex: 11,
					endRowIndex: 0,
					endColumnIndex: 25,
				},
			],
		});
	});
	it('test-file-import-in-test-file', () => {
		expectParse('a = import(§./a.test.jul§)', { filePath: 'dummy.test.jul' });
	});
	// Die Endzeile des Fehlers ist die Zeile des Ausdrucks, nicht dessen Endspalte.
	it('import-without-arguments-is-reported-in-its-row', () => {
		expectParse('a = x.import', {
			errors: [
				{
					code: ErrorCode.chainLinkArgumentsMissing,
					message: 'A function call in a chain needs an argument list, e.g. .length().',
					startRowIndex: 0,
					startColumnIndex: 6,
					endRowIndex: 0,
					endColumnIndex: 12,
				},
				{
					code: ErrorCode.importArgumentsMissing,
					message: 'arguments missing for import',
					startRowIndex: 0,
					startColumnIndex: 4,
					endRowIndex: 0,
					endColumnIndex: 12,
				},
			],
		});
	});
	//#endregion Import
	//#region Index
	// Indizes sind 1-basiert, 0 ist also nie gültig. Die Meldung soll das sagen und auf
	// der 0 sitzen. Heute akzeptiert indexParser die 0 gar nicht erst, der choiceParser
	// fällt durch und meldet stattdessen "Expected a nested key" auf dem / — plus eine
	// zweite Meldung mit interner Parser-Formulierung.
	it('index-zero', () => {
		expectParse('a/0', {
			errors: [
				{
					"code": ErrorCode.invalidIndexSyntax,
					"endColumnIndex": 3,
					"endRowIndex": 0,
					"message": "Invalid index 0, indexes start at 1",
					"startColumnIndex": 2,
					"startRowIndex": 0,
				},
			],
		});
	});
	// Gegenprobe: ein gültiger Index parst fehlerfrei
	it('index-one', () => {
		expectParse('a/1');
	});
	// Führende Nullen lehnt die Regex selbst ab, dafür braucht es keine eigene Regel.
	// Die Meldung ist hier bewusst nicht poliert: die 1 bleibt liegen und zieht eine
	// Folgemeldung nach sich. Das nimmt der Test in Kauf, weil niemand einen Index mit
	// führender Null tippt — er hält nur fest, dass die Schreibweise ungültig bleibt.
	it('index-leading-zero', () => {
		expectParse('a/01', {
			errors: [
				{
					"code": ErrorCode.invalidIndexSyntax,
					"endColumnIndex": 3,
					"endRowIndex": 0,
					"message": "Invalid index 0, indexes start at 1",
					"startColumnIndex": 2,
					"startRowIndex": 0,
				},
				{
					"code": ErrorCode.unparsedRestOfRow,
					"endColumnIndex": 4,
					"endRowIndex": 0,
					"message": "Unexpected '1'. Expected end of row.",
					"startColumnIndex": 3,
					"startRowIndex": 0,
				},
			],
		});
	});
	//#endregion Index
	// Die core-lib ist der beste Einzelindikator für die Grammatik: gut 1000 Zeilen
	// realistischer JUL-Code mit Parameterlisten, FunctionTypeLiterals, DictionaryTypes,
	// Spread/Rest, Multiline und Interpolation. Fehler dort werden sonst still ignoriert.
	it('core-lib parses without errors', () => {
		expect(parseFile(coreLibPath).syntax.errors).to.deep.equal([]);
	});
	// Die Erkennung darf nicht an coreLibPath hängen: der Sprachserver läuft aus dem out
	// Verzeichnis der installierten Extension, geöffnet wird aber die Quelldatei im Repo.
	it('isCoreLibPath erkennt die core-lib unabhängig vom Verzeichnis', () => {
		expect(isCoreLibPath(coreLibPath)).to.equal(true);
		expect(isCoreLibPath('C:\\Projects\\privat\\JUL\\jul-compiler\\src\\core-lib.jul')).to.equal(true);
		expect(isCoreLibPath('/home/user/jul-compiler/src/core-lib.jul')).to.equal(true);
		expect(isCoreLibPath('C:\\Projects\\some-project\\src\\game-logic.jul')).to.equal(false);
		expect(isCoreLibPath('dummy.jul')).to.equal(false);
	});
	// Die parent-Kette wird beim Parsen gesetzt, also bevor feststeht, welche Hülle im fertigen
	// Baum landet: derselbe Parser-Pfad läuft mehrfach über dieselbe Eingabe und reicht die
	// inneren Ergebnisse weiter, jede Hülle setzt parent auf sich selbst. Von tief innen führt
	// die Kette deshalb an einem verworfenen Knoten vorbei statt an den Baum, der ausgeliefert
	// wird. Still, weil bisher nur eine Ebene hochgeschaut wurde (getNameFromValue).
	it('parent-chain-leads-to-the-delivered-tree', () => {
		const code = `Tree = [
	value: Integer
	children: Or([] List(Tree))
]`;
		const parsed = parseCode(code, 'dummy.jul');
		const definition = parsed.syntax.expressions![0]!;

		function findReference(expression: PositionedExpression): ParseReference | undefined {
			if (expression.type === 'reference'
				&& expression.name.name === 'Tree') {
				return expression;
			}
			return forEachChild(expression, findReference);
		}
		const reference = findReference(definition);
		expect(reference, 'Selbstreferenz Tree nicht gefunden').to.not.equal(undefined);

		let current: PositionedExpression | undefined = reference;
		let top: PositionedExpression | undefined;
		while (current) {
			top = current;
			current = current.parent;
		}
		expect(top).to.equal(definition);
	});
	// Belegt, dass die Pfeil-Art tatsächlich am Knoten ankommt - die Fälle ohne result oben
	// prüfen nur fehlerfreies Parsen, nicht den Inhalt.
	it('arrow landet an functionTypeLiteral und functionLiteral', () => {
		const functionType = parseCode('(a: Integer) -> Integer', 'dummy.jul')
			.syntax.expressions![0] as ParseFunctionTypeLiteral;
		expect(functionType.type).to.equal('functionTypeLiteral');
		expect(functionType.arrow).to.equal('pure');

		const impureFunctionType = parseCode('(a: Integer) ~> Integer', 'dummy.jul')
			.syntax.expressions![0] as ParseFunctionTypeLiteral;
		expect(impureFunctionType.arrow).to.equal('impure');

		const unknownFunctionType = parseCode('(a: Integer) :> Integer', 'dummy.jul')
			.syntax.expressions![0] as ParseFunctionTypeLiteral;
		expect(unknownFunctionType.arrow).to.equal('unknown');

		const functionLiteral = parseCode('(a: Integer) -> Integer => a', 'dummy.jul')
			.syntax.expressions![0] as ParseFunctionLiteral;
		expect(functionLiteral.type).to.equal('functionLiteral');
		expect(functionLiteral.arrow).to.equal('pure');

		const functionLiteralWithoutArrow = parseCode('(a) => a', 'dummy.jul')
			.syntax.expressions![0] as ParseFunctionLiteral;
		expect(functionLiteralWithoutArrow.arrow).to.equal(undefined);
	});
});

//#region Mehrzeiliger Funktionskopf

const expectMultilineHead = reportAtCaller((code: string, { equivalentTo, check, errors, expressionCount }: {
	/** Gültiger Fall: gleiche AST-Struktur wie diese Form, Positionen und parent ausgenommen. */
	equivalentTo?: string;
	/** Zusätzliche Prüfung am ersten Ausdruck, für Fälle ohne einzeilige Entsprechung. */
	check?: (expression: ParseExpression) => void;
	/** Ungültiger Fall: erwartete Fehler, nur Code und Zeile. */
	errors?: { code: ErrorCode; row: number; }[];
	/** Anzahl der Ausdrücke auf oberster Ebene, belegt, dass der Rest der Datei nicht verloren geht. */
	expressionCount?: number;
} = {}) => {
	const parsed = parseCode(code, 'dummy.jul').syntax;
	const actualErrors = parsed.errors.map(error => ({ code: error.code, row: error.startRowIndex }));
	expect(actualErrors).to.deep.equal(errors ?? []);
	for (const error of parsed.errors) {
		expect(error.message).to.not.match(/Parser/);
	}
	if (expressionCount !== undefined) {
		expect(parsed.expressions?.length).to.equal(expressionCount);
	}
	if (equivalentTo !== undefined) {
		const equivalent = parseCode(equivalentTo, 'dummy.jul').syntax;
		expect(equivalent.errors, 'einzeilige Entsprechung muss fehlerfrei sein').to.deep.equal([]);
		expect(stripPositions(parsed.expressions)).to.deep.equal(stripPositions(equivalent.expressions));
		expect(stripPositions(parsed.symbols)).to.deep.equal(stripPositions(equivalent.symbols));
	}
	if (check) {
		check(parsed.expressions![0]!);
	}
});

/**
 * Wert einer Definition auf oberster Ebene, an dem die Fälle den Funktionsknoten prüfen.
 */
function definedValue(expression: ParseExpression): ParseValueExpression {
	expect(expression.type).to.equal('definition');
	const value = (expression as ParseSingleDefinition).value;
	expect(value, 'Definition ohne Wert').to.not.equal(undefined);
	return value!;
}

/**
 * Form, an der die Fälle den Knoten von `:?` prüfen, ohne den Knotentyp zu importieren.
 */
interface TypeBranchingShape {
	type: string;
	args?: BracketedExpression;
	branches: ParseValueExpression[];
}

/**
 * Werte einer Argumentliste, egal ob der Parser sie schon als Kollektion aufgelöst hat.
 */
function argumentValues(args: BracketedExpression | undefined): { type: string; }[] {
	if (!args) {
		return [];
	}
	switch (args.type) {
		case 'empty':
			return [];
		case 'binding':
		case 'data':
			// Ein Positionsargument steht vor der Auflösung im Namen des Felds.
			return args.fields.map(field => field.name);
		case 'dictionary':
		case 'dictionaryType':
			return args.fields;
		case 'list':
		case 'object':
			return args.values;
	}
}

function argumentCount(args: BracketedExpression | undefined): number {
	return argumentValues(args).length;
}

const positionKeys = new Set(['startRowIndex', 'startColumnIndex', 'endRowIndex', 'endColumnIndex', 'parent']);

/**
 * Entfernt Positionen und parent rekursiv, damit sich mehrzeilige und einzeilige Form
 * strukturell vergleichen lassen.
 */
function stripPositions(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stripPositions);
	}
	if (value && typeof value === 'object') {
		const result: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(value)) {
			if (!positionKeys.has(key)) {
				result[key] = stripPositions(child);
			}
		}
		return result;
	}
	return value;
}

describe('Mehrzeiliger Funktionskopf', () => {
	//#region => ohne Rumpf
	it('B1 => ohne Rumpf am Dateiende', () => {
		expectMultilineHead('g = (a: Integer) =>', {
			errors: [{ code: ErrorCode.expectedExpression, row: 0 }],
		});
	});
	it('B2 => ohne Rumpf vor weiterer Definition', () => {
		expectMultilineHead('g = (a: Integer) =>\nx = 1', {
			errors: [{ code: ErrorCode.expectedExpression, row: 0 }],
			expressionCount: 2,
		});
	});
	it('B3 => ohne Rumpf, Block nur mit Kommentar', () => {
		expectMultilineHead('g = (a: Integer) =>\n\t# nur Kommentar\nx = 1', {
			errors: [{ code: ErrorCode.expectedExpression, row: 0 }],
			expressionCount: 2,
		});
	});
	it('B4 => mit eingerücktem Rumpf', () => {
		expectMultilineHead('g = (a: Integer) =>\n\ta');
	});
	//#endregion => ohne Rumpf
	//#region gültig: Rückgabepfeil umgebrochen
	it('G1 Pfeilzeilen mit Operand inline', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G2 Rückgabetyp inline, Rumpf als Block', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer\n\t=>\n\t\tb = a\n\t\tb', {
			equivalentTo: 'f = (a: Integer) -> Integer =>\n\tb = a\n\tb',
		});
	});
	it('G3 Rückgabetyp als Block, Rumpf inline', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tInteger\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G4 Rückgabetyp und Rumpf als Block', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tInteger\n\t=>\n\t\tb = a\n\t\tb', {
			equivalentTo: 'f = (a: Integer) -> Integer =>\n\tb = a\n\tb',
		});
	});
	it('G5 mehrzeilige Parameterliste mit Pfeilzeilen', () => {
		expectMultilineHead('f = (\n\ta: Integer\n\tb: Integer\n)\n\t->\n\t\tInteger\n\t=>\n\t\tadd(a b)', {
			equivalentTo: 'f = (\n\ta: Integer\n\tb: Integer\n) -> Integer =>\n\tadd(a b)',
		});
	});
	it('G6 Rückgabepfeil :>', () => {
		expectMultilineHead('f = (a: Integer)\n\t:> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) :> Integer => a',
		});
	});
	it('G7 Rückgabepfeil ~>', () => {
		expectMultilineHead('f = (a: Integer)\n\t~> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) ~> Integer => a',
		});
	});
	//#endregion gültig: Rückgabepfeil umgebrochen
	//#region gültig: ohne Rumpf
	it('G8 Funktionstyp, Rückgabetyp inline', () => {
		expectMultilineHead('F = (a: Integer)\n\t-> Integer', {
			equivalentTo: 'F = (a: Integer) -> Integer',
		});
	});
	it('G9 Funktionstyp, Rückgabetyp als Block', () => {
		expectMultilineHead('F = (a: Integer)\n\t->\n\t\tInteger', {
			equivalentTo: 'F = (a: Integer) -> Integer',
		});
	});
	//#endregion gültig: ohne Rumpf
	//#region gültig: Typen, die den Block brauchen
	it('G10 Branching als Rückgabetyp', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\ta ?\n\t\t\t[Integer] => Integer\n\t\t\t() => Text\n\t=> a', {
			check: expression => {
				const value = definedValue(expression) as ParseFunctionLiteral;
				expect(value.type).to.equal('functionLiteral');
				const returnType = value.returnType as ParseBranching;
				expect(returnType.type).to.equal('branching');
				expect(returnType.branches).to.have.lengthOf(2);
			},
		});
	});
	it('G11 Funktionstyp als Rückgabetyp', () => {
		expectMultilineHead('F = (a: Integer)\n\t:>\n\t\t(b: Integer) :> Integer', {
			check: expression => {
				const value = definedValue(expression) as ParseFunctionTypeLiteral;
				expect(value.type).to.equal('functionTypeLiteral');
				expect(value.returnType.type).to.equal('functionTypeLiteral');
			},
		});
	});
	it('G12 mehrere Ausdrücke im Typblock, der letzte gilt', () => {
		expectMultilineHead('F = (a: Integer)\n\t->\n\t\tText\n\t\tInteger', {
			equivalentTo: 'F = (a: Integer) -> Integer',
		});
	});
	//#endregion gültig: Typen, die den Block brauchen
	//#region gültig: bedingter Typ im Typblock
	// Der Knoten typeBranching ist unabhängig von branching (G10 bleibt branching).
	it('PA1 bedingter Typ im Typblock', () => {
		expectMultilineHead('F = (a: Integer)\n\t->\n\t\tTypeOf(a) :?\n\t\t\t[Integer] => Integer\n\t\t\t() => Text', {
			check: expression => {
				const value = definedValue(expression) as ParseFunctionTypeLiteral;
				expect(value.type).to.equal('functionTypeLiteral');
				const returnType = value.returnType as unknown as TypeBranchingShape;
				expect(returnType.type).to.equal('typeBranching');
				expect(returnType.branches).to.have.lengthOf(2);
				expect(returnType.branches.map(branch => branch.type)).to.deep.equal(['functionLiteral', 'functionLiteral']);
			},
		});
	});
	it('PA2 bedingter Typ mit zwei Operanden', () => {
		expectMultilineHead('F = (a: Integer b: Integer)\n\t->\n\t\t(TypeOf(a) TypeOf(b)) :?\n\t\t\t[Integer Integer] => Integer', {
			check: expression => {
				const value = definedValue(expression) as ParseFunctionTypeLiteral;
				const returnType = value.returnType as unknown as TypeBranchingShape;
				expect(returnType.type).to.equal('typeBranching');
				expect(argumentCount(returnType.args)).to.equal(2);
				expect(returnType.branches).to.have.lengthOf(1);
			},
		});
	});
	it('PA3 bedingter Typ im Funktionskopf von native', () => {
		expectMultilineHead('f = native(\n\t(a: Integer)\n\t\t->\n\t\t\tTypeOf(a) :?\n\t\t\t\t[Integer] => Integer\n\t\t\t\t() => Text\n\tjs§\n\t\t(a) => a\n\t§\n)', {
			check: expression => {
				const call = definedValue(expression) as ParseFunctionCall;
				expect(call.type).to.equal('functionCall');
				const args = argumentValues(call.arguments);
				expect(args).to.have.lengthOf(2);
				const functionType = args[0] as ParseFunctionTypeLiteral;
				expect(functionType.type).to.equal('functionTypeLiteral');
				expect(functionType.returnType.type).to.equal('typeBranching');
				expect(args[1]!.type).to.equal('text');
			},
		});
	});
	//#endregion gültig: bedingter Typ im Typblock
	//#region gültig: Typ-Parameter als Kopf
	it('G13 Typ-Parameter als Kopf', () => {
		expectMultilineHead('f = [Integer]\n\t-> Integer\n\t=> 1', {
			equivalentTo: 'f = [Integer] -> Integer => 1',
		});
	});
	it('G14 Branching-Zweig mit Pfeilzeilen', () => {
		expectMultilineHead('x = 1 ?\n\t[Integer]\n\t\t-> Integer\n\t\t=> 1', {
			equivalentTo: 'x = 1 ?\n\t[Integer] -> Integer => 1',
		});
	});
	//#endregion gültig: Typ-Parameter als Kopf
	//#region gültig: Umbruch ohne Rückgabetyp
	it('G15 nur =>-Zeile, Rumpf inline', () => {
		expectMultilineHead('f = (a: Integer)\n\t=> a', {
			equivalentTo: 'f = (a: Integer) => a',
		});
	});
	it('G16 nur =>-Zeile, Rumpf als Block', () => {
		expectMultilineHead('f = (a: Integer)\n\t=>\n\t\tb = a\n\t\tb', {
			equivalentTo: 'f = (a: Integer) =>\n\tb = a\n\tb',
		});
	});
	it('G17 mehrzeilige Parameterliste, nur =>-Zeile', () => {
		expectMultilineHead('f = (\n\ta: Integer\n)\n\t=> a', {
			equivalentTo: 'f = (\n\ta: Integer\n) => a',
		});
	});
	//#endregion gültig: Umbruch ohne Rückgabetyp
	//#region gültig: Mischform
	it('G18 Rückgabetyp in der Kopfzeile, =>-Zeile mit Rumpf inline', () => {
		expectMultilineHead('f = (a: Integer) -> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G19 Rückgabetyp in der Kopfzeile, =>-Zeile mit Rumpf als Block', () => {
		expectMultilineHead('f = (a: Integer) -> Integer\n\t=>\n\t\tb = a\n\t\tb', {
			equivalentTo: 'f = (a: Integer) -> Integer =>\n\tb = a\n\tb',
		});
	});
	//#endregion gültig: Mischform
	//#region gültig: Kommentare und Leerzeilen
	it('G20 Kommentar im Typblock', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\t# Typ\n\t\tInteger\n\t=> a', {
			check: expression => {
				const value = definedValue(expression) as ParseFunctionLiteral;
				expect(value.type).to.equal('functionLiteral');
				const returnType = value.returnType as ParseReference;
				expect(returnType.type).to.equal('reference');
				expect(returnType.name.name).to.equal('Integer');
			},
		});
	});
	it('G21 Leerzeile am Anfang des Typblocks', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\n\t\tInteger\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G22 Leerzeile und Kommentar im Rumpf-Block', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer\n\t=>\n\t\tb = a\n\n\t\t# Ergebnis\n\t\tb');
	});
	it('G23 Leerzeile zwischen Typblock und =>-Zeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tInteger\n\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G24 Kommentar zwischen Typblock und =>-Zeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tInteger\n\t# Rumpf\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G25 Kommentar zwischen Kopf und erster Pfeilzeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t# Rückgabetyp\n\t-> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) -> Integer => a',
		});
	});
	it('G26 Rückgabetypzeile auskommentiert', () => {
		expectMultilineHead('f = (a: Integer)\n\t# -> Integer\n\t=> a', {
			equivalentTo: 'f = (a: Integer) => a',
		});
	});
	it('G27 Typblock auskommentiert', () => {
		expectMultilineHead('f = (a: Integer)\n\t# ->\n\t# \tInteger\n\t=> a', {
			equivalentTo: 'f = (a: Integer) => a',
		});
	});
	//#endregion gültig: Kommentare und Leerzeilen
	//#region gültig: Einbettung
	it('G28 Funktionskopf als Argument', () => {
		expectMultilineHead('x = map(\n\tvalues\n\t(v: Integer)\n\t\t-> Integer\n\t\t=> v\n)', {
			equivalentTo: 'x = map(\n\tvalues\n\t(v: Integer) -> Integer => v\n)',
		});
	});
	it('G29 Funktionskopf im Rumpf', () => {
		expectMultilineHead('g = () =>\n\tf = (a: Integer)\n\t\t-> Integer\n\t\t=> a\n\tf', {
			equivalentTo: 'g = () =>\n\tf = (a: Integer) -> Integer => a\n\tf',
		});
	});
	//#endregion gültig: Einbettung
	//#region gültig: in Kauf genommen
	// Eine eingerückte =>-Zeile unter einem beliebigen Ausdruck wird zu dessen
	// Funktionskopf, genau wie die einzeilige Form.
	it('G30 eingerückte =>-Zeile unter einer Referenz', () => {
		expectMultilineHead('x = foo\n\t=> 1', {
			equivalentTo: 'x = foo => 1',
		});
	});
	//#endregion gültig: in Kauf genommen
	//#region ungültig
	it('U1 Rückgabepfeil am Ende der Kopfzeile, Typ darunter', () => {
		expectMultilineHead('f = (a: Integer) ->\n\t\tInteger\n\t=> a', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 0 }],
		});
	});
	it('U2 Rückgabepfeil am Ende der Kopfzeile, nichts darunter', () => {
		expectMultilineHead('F = (a: Integer) ->', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 0 }],
		});
	});
	it('U3 => nach umgebrochenem Rückgabepfeil in derselben Zeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer => a', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 1 }],
		});
	});
	it('U4 Branching als Rückgabetyp in der Kopfzeile', () => {
		expectMultilineHead('f = (a: Integer) -> a ?\n\t[Integer] => Integer', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, row: 0 }],
		});
	});
	it('U5 Branching als Rückgabetyp inline in der Pfeilzeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> a ?\n\t\t[Integer] => Integer\n\t=> a', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, row: 1 }],
		});
	});
	it('U6 :? als Rückgabetyp in der Kopfzeile', () => {
		expectMultilineHead('f = (a: Integer) -> a :?\n\t[Integer] => Integer', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, row: 0 }],
		});
	});
	it('U7 Funktionstyp als Rückgabetyp in der Kopfzeile', () => {
		expectMultilineHead('F = (a: Integer) :> (b: Integer) :> Integer', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, row: 0 }],
		});
	});
	it('U8 Funktionstyp als Rückgabetyp inline in der Pfeilzeile', () => {
		expectMultilineHead('F = (a: Integer)\n\t:> (b: Integer) :> Integer', {
			errors: [{ code: ErrorCode.returnTypeRequiresBlock, row: 1 }],
		});
	});
	// U9-U12: Ohne Pfeilzeilen bleibt vom Kopf nur das runde Datenliteral, daher zusätzlich JUL2105.
	it('U9 Leerzeile zwischen Kopf und Pfeilzeile', () => {
		expectMultilineHead('f = (a: Integer)\n\n\t=> a', {
			errors: [{ code: ErrorCode.dataLiteralMustUseSquareBrackets, row: 0 }, { code: ErrorCode.misplacedArrow, row: 2 }],
		});
	});
	it('U10 Kommentar in Spalte 0 beendet den Kopf', () => {
		expectMultilineHead('f = (a: Integer)\n#\t-> Integer\n\t=> a', {
			errors: [{ code: ErrorCode.dataLiteralMustUseSquareBrackets, row: 0 }, { code: ErrorCode.misplacedArrow, row: 2 }],
		});
	});
	it('U11 Pfeilzeile auf Ebene des Kopfs', () => {
		expectMultilineHead('f = (a: Integer)\n=> a', {
			errors: [{ code: ErrorCode.dataLiteralMustUseSquareBrackets, row: 0 }, { code: ErrorCode.misplacedArrow, row: 1 }],
		});
	});
	it('U12 Pfeilzeile zwei Ebenen zu tief', () => {
		expectMultilineHead('f = (a: Integer)\n\t\t=> a', {
			errors: [{ code: ErrorCode.dataLiteralMustUseSquareBrackets, row: 0 }, { code: ErrorCode.unexpectedIndentation, row: 1 }],
		});
	});
	it('U13 =>-Zeile vor der Rückgabepfeil-Zeile', () => {
		expectMultilineHead('f = (a: Integer)\n\t=> a\n\t-> Integer', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 2 }],
		});
	});
	it('U14 zwei Rückgabepfeil-Zeilen', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer\n\t-> Text\n\t=> a', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 2 }],
		});
	});
	it('U15 zwei =>-Zeilen', () => {
		expectMultilineHead('f = (a: Integer)\n\t=> a\n\t=> a', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 2 }],
		});
	});
	it('U16 Rückgabepfeil-Zeile ohne Operand', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t=> a', {
			errors: [{ code: ErrorCode.expectedExpression, row: 1 }],
		});
	});
	it('U17 =>-Zeile ohne Operand', () => {
		expectMultilineHead('f = (a: Integer)\n\t-> Integer\n\t=>', {
			errors: [{ code: ErrorCode.expectedExpression, row: 2 }],
		});
	});
	it('U18 Definition im Typblock, Rest der Datei bleibt', () => {
		expectMultilineHead('f = (a: Integer)\n\t->\n\t\tA = Integer\n\t\tA\n\t=> a\ng = 1', {
			errors: [{ code: ErrorCode.definitionNotAllowedForValueExpression, row: 2 }],
			expressionCount: 2,
		});
	});
	it('U19 halb getippt: Rückgabepfeil-Zeile ohne Typ', () => {
		expectMultilineHead('f = (a: Integer)\n\t->', {
			errors: [{ code: ErrorCode.expectedExpression, row: 1 }],
			check: expression => {
				expect(definedValue(expression).type).to.equal('functionTypeLiteral');
			},
		});
	});
	it('U20 halb getippt: =>-Zeile ohne Rumpf', () => {
		expectMultilineHead('f = (a: Integer)\n\t=>', {
			errors: [{ code: ErrorCode.expectedExpression, row: 1 }],
			check: expression => {
				const value = definedValue(expression) as ParseFunctionLiteral;
				expect(value.type).to.equal('functionLiteral');
				expect(value.body).to.deep.equal([]);
			},
		});
	});
	it('U21 Rückgabepfeil-Zeile nach Rückgabetyp in der Kopfzeile', () => {
		expectMultilineHead('f = (a: Integer) -> Integer\n\t-> Text\n\t=> a', {
			errors: [{ code: ErrorCode.misplacedArrow, row: 1 }],
		});
	});
	// Nach dem öffnenden Zeichen ist klar, was folgen muss: Fehlt die schließende Klammer, meldet der
	// Parser genau das, statt den Rest der Zeile als unparsedRestOfRow zu verwerfen.
	it('call-without-closing-bracket', () => {
		expectParse('f(1 2', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ).',
				startRowIndex: 0,
				startColumnIndex: 5,
				endRowIndex: 0,
				endColumnIndex: 5,
			}],
		});
	});
	// Ein Leerzeichen am Zeilenende (beim Tippen üblich) soll nicht zusätzlich als unparsedRestOfRow
	// gemeldet werden. Die Meldung steht am Zeilenende, wo die Klammer fehlt.
	// Die Meldung nennt, was an dieser Stelle erlaubt ist, nicht die Namen interner Parser.
	it('expression-expected-at-slash', () => {
		expectParse('/a', {
			errors: [{
				code: ErrorCode.expectedOneOf,
				message: 'Expected a bracket, number, text or reference.',
				startRowIndex: 0,
				startColumnIndex: 0,
				endRowIndex: 0,
				endColumnIndex: 0,
			}],
		});
	});

	it('expression-expected-after-type-guard-token', () => {
		expectParse('a: = 1', {
			errors: [{
				code: ErrorCode.expectedOneOf,
				message: 'Expected a bracket, number, text or reference.',
				startRowIndex: 0,
				startColumnIndex: 3,
				endRowIndex: 0,
				endColumnIndex: 3,
			}],
		});
	});
	// Endet der Code direkt hinter einem Block in der Argumentliste, darf der Fehler der fehlenden
	// Klammer nicht verloren gehen: Der Code ist ungültig und wurde bisher ohne jede Meldung gelesen.
	it('call-with-block-function-without-closing-bracket-at-end-of-code', () => {
		expectParse('[].map((value) =>\n\t§test§', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ).',
				startRowIndex: 1,
				startColumnIndex: 7,
				endRowIndex: 1,
				endColumnIndex: 7,
			}],
		});
	});
	// Ein Text ohne schließendes § meldet genau das, nicht einen fehlenden Wert der Definition.
	it('text-without-closing-marker', () => {
		expectParse('a = §abc', {
			errors: [{
				code: ErrorCode.closingTextMarkerMissing,
				message: 'Expected closing §.',
				startRowIndex: 0,
				startColumnIndex: 8,
				endRowIndex: 0,
				endColumnIndex: 8,
			}],
		});
	});
	// Eine unbekannte Sprachkennung ist ein Fehler, der Text wird trotzdem gelesen.
	it('text-with-unknown-language', () => {
		const syntax = parseCode('a = abc§x§', 'dummy.jul').syntax;
		expect(syntax.errors).to.deep.equal([{
			code: ErrorCode.invalidLanguageIdentifier,
			message: 'Unknown language identifier abc. Expected one of: html, js, regex, sql.',
			startRowIndex: 0,
			startColumnIndex: 4,
			endRowIndex: 0,
			endColumnIndex: 7,
		}]);
		const definition = syntax.expressions?.[0];
		expect(definition?.type === 'definition' && definition.value).to.deep.include({
			type: 'text',
			language: 'abc',
		});
	});
	// Die Kennung hinter dem öffnenden § ist keine Kennung mehr, sondern Text ohne schließendes §.
	it('text-with-language-after-marker', () => {
		const errors = parseCode('a = §js\n\tb\n§', 'dummy.jul').syntax.errors;
		expect(errors[0]).to.deep.equal({
			code: ErrorCode.closingTextMarkerMissing,
			message: 'Expected closing §.',
			startRowIndex: 0,
			startColumnIndex: 7,
			endRowIndex: 0,
			endColumnIndex: 7,
		});
	});
	// Öffnende Klammer ohne jedes Feld dahinter (beim Tippen der erste Zustand)
	it('opening-bracket-only', () => {
		expectParse('[', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ].',
				startRowIndex: 0,
				startColumnIndex: 1,
				endRowIndex: 0,
				endColumnIndex: 1,
			}],
		});
	});

	it('opening-bracket-with-trailing-space', () => {
		expectParse('[ ', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ].',
				startRowIndex: 0,
				startColumnIndex: 2,
				endRowIndex: 0,
				endColumnIndex: 2,
			}],
		});
	});

	it('call-opening-bracket-only', () => {
		expectParse('f(', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ).',
				startRowIndex: 0,
				startColumnIndex: 2,
				endRowIndex: 0,
				endColumnIndex: 2,
			}],
		});
	});
	it('list-without-closing-bracket-trailing-space', () => {
		expectParse('[1 ', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ].',
				startRowIndex: 0,
				startColumnIndex: 3,
				endRowIndex: 0,
				endColumnIndex: 3,
			}],
		});
	});
	it('list-without-closing-bracket', () => {
		expectParse('a = [1 2', {
			errors: [{
				code: ErrorCode.closingBracketMissing,
				message: 'Expected closing bracket ].',
				startRowIndex: 0,
				startColumnIndex: 8,
				endRowIndex: 0,
				endColumnIndex: 8,
			}],
		});
	});
	//#endregion ungültig
});

//#endregion Mehrzeiliger Funktionskopf

//#region Mehrzeilige Klammerlisten

// Zwei Regeln für Klammerlisten, jeweils tolerant geparst und mit einem Fehler gemeldet, damit
// der Baum für den Language Server erhalten bleibt:
// - Ein Feld mit Block-Lambda beginnt in einer eigenen Zeile, nicht in der Zeile der öffnenden
//   Klammer (blockExpressionNotOnOwnLine). Der Name vor dem = spielt keine Rolle. Definitionen
//   außerhalb von Klammern sind nicht betroffen.
// - In einer mehrzeiligen Klammerliste steht die schließende Klammer in einer eigenen Zeile, nicht
//   hinter dem letzten Feld (closingBracketNotOnOwnLine). Trifft beides zu, wird nur
//   blockExpressionNotOnOwnLine gemeldet.
describe('Mehrzeilige Klammerlisten', () => {
	const lambdaOnOwnLine = '[].map(\n\t(value) =>\n\t\t§test§\n)';
	it('Lambda in eigener Zeile bleibt fehlerfrei', () => {
		expectMultilineHead(lambdaOnOwnLine);
	});
	it('einzeiliges Lambda bleibt fehlerfrei', () => {
		expectMultilineHead('[].map((value) => §test§)');
	});
	it('Lambda in der Aufrufzeile, Klammer in eigener Zeile', () => {
		expectMultilineHead('[].map((value) =>\n\t§test§\n)', {
			equivalentTo: lambdaOnOwnLine,
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Lambda in der Aufrufzeile, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('[].map((value) =>\n\t§test§)', {
			equivalentTo: lambdaOnOwnLine,
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Lambda in der Aufrufzeile nach einem Argument', () => {
		expectMultilineHead('[].map(a (value) =>\n\t§test§\n)', {
			equivalentTo: '[].map(\n\ta\n\t(value) =>\n\t\t§test§\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('eckige Klammer, Klammer in eigener Zeile', () => {
		expectMultilineHead('[(value) =>\n\t§test§\n]', {
			equivalentTo: '[\n\t(value) =>\n\t\t§test§\n]',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('eckige Klammer, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('[(value) =>\n\t§test§]', {
			equivalentTo: '[\n\t(value) =>\n\t\t§test§\n]',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Rumpf mit mehreren Zeilen, Klammer in der letzten', () => {
		expectMultilineHead('[].map((value) =>\n\ta = 1\n\ta)', {
			equivalentTo: '[].map(\n\t(value) =>\n\t\ta = 1\n\t\ta\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Folgeausdruck geht nicht verloren', () => {
		expectMultilineHead('[].map((value) =>\n\t§test§)\nx = 1', {
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
			expressionCount: 2,
		});
	});
	it('benanntes Feld in der Klammerzeile, Klammer in eigener Zeile', () => {
		expectMultilineHead('[f = (value) =>\n\t§test§\n]', {
			equivalentTo: '[\n\tf = (value) =>\n\t\t§test§\n]',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('benanntes Feld in der Klammerzeile, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('[f = (value) =>\n\t§test§]', {
			equivalentTo: '[\n\tf = (value) =>\n\t\t§test§\n]',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('benanntes Argument in der Aufrufzeile', () => {
		expectMultilineHead('g(f = (value) =>\n\t§test§\n)', {
			equivalentTo: 'g(\n\tf = (value) =>\n\t\t§test§\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('benanntes Feld in eigener Zeile bleibt fehlerfrei', () => {
		expectMultilineHead('[\n\tf = (value) =>\n\t\t§test§\n]');
	});
	it('Feld in eigener Zeile, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('[\n\tf = (value) =>\n\t\t§test§]', {
			equivalentTo: '[\n\tf = (value) =>\n\t\t§test§\n]',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 2 }],
		});
	});
	it('unbenanntes Lambda in eigener Zeile, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('[].map(\n\t(value) =>\n\t\t§test§)', {
			equivalentTo: lambdaOnOwnLine,
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 2 }],
		});
	});
	it('Fehler liegt auf der Klammer', () => {
		const errors = parseCode('[\n\tf = (value) =>\n\t\t§test§]', 'dummy.jul').syntax.errors;
		expect(errors).to.deep.equal([
			{
				code: ErrorCode.closingBracketNotOnOwnLine,
				message: 'Closing bracket must be on its own line after a multiline list.',
				startRowIndex: 2,
				startColumnIndex: 8,
				endRowIndex: 2,
				endColumnIndex: 9,
			},
		]);
	});
	it('mehrzeilige Liste, Klammer in der Zeile des letzten Elements', () => {
		expectMultilineHead('[\n\t1]', {
			equivalentTo: '[\n\t1\n]',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 1 }],
		});
	});
	it('mehrzeilige Liste mit mehreren Elementen', () => {
		expectMultilineHead('[\n\t1\n\t2]', {
			equivalentTo: '[\n\t1\n\t2\n]',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 2 }],
		});
	});
	it('mehrzeiliges Dictionary mit benanntem Feld', () => {
		expectMultilineHead('[\n\ta = 1]', {
			equivalentTo: '[\n\ta = 1\n]',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 1 }],
		});
	});
	it('mehrzeilige Argumentliste', () => {
		expectMultilineHead('f(\n\t1)', {
			equivalentTo: 'f(\n\t1\n)',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 1 }],
		});
	});
	it('mehrzeilige Parameterliste', () => {
		expectMultilineHead('(\n\ta\n\tb) => a', {
			equivalentTo: '(\n\ta\n\tb\n) => a',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 2 }],
		});
	});
	it('äußere Klammer hinter der schließenden Klammer einer mehrzeiligen Liste', () => {
		expectMultilineHead('[\n\t[\n\t\t1\n\t]]', {
			equivalentTo: '[\n\t[\n\t\t1\n\t]\n]',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 3 }],
		});
	});
	it('Klammer hinter schließender Klammer bleibt fehlerfrei', () => {
		expectMultilineHead('add(...[\n\t1\n\t2\n\t3\n])');
	});
	it('Branching in der Aufrufzeile, Klammer in der Zweigzeile', () => {
		expectMultilineHead('2.add(1 ?\n\t() => 1)', {
			equivalentTo: '2.add(\n\t1 ?\n\t\t() => 1\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Branching in der Aufrufzeile, Klammer in eigener Zeile', () => {
		expectMultilineHead('2.add(1 ?\n\t() => 1\n)', {
			equivalentTo: '2.add(\n\t1 ?\n\t\t() => 1\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Branching in der Aufrufzeile, Zweig mit Blockrumpf, Klammer in der Rumpfzeile', () => {
		expectMultilineHead('2.add(1 ?\n\t() =>\n\t\t1)', {
			equivalentTo: '2.add(\n\t1 ?\n\t\t() =>\n\t\t\t1\n)',
			errors: [{ code: ErrorCode.blockExpressionNotOnOwnLine, row: 0 }],
		});
	});
	it('Branching in eigener Zeile, Klammer in der Zweigzeile', () => {
		expectMultilineHead('2.add(\n\t1 ?\n\t\t() => 1)', {
			equivalentTo: '2.add(\n\t1 ?\n\t\t() => 1\n)',
			errors: [{ code: ErrorCode.closingBracketNotOnOwnLine, row: 2 }],
		});
	});
	it('Branching in eigener Zeile bleibt fehlerfrei', () => {
		expectMultilineHead('2.add(\n\t1 ?\n\t\t() => 1\n)');
	});
	it('Fehler liegt auf dem Branching-Kopf', () => {
		const errors = parseCode('2.add(1 ?\n\t() => 1)', 'dummy.jul').syntax.errors;
		expect(errors).to.deep.equal([
			{
				code: ErrorCode.blockExpressionNotOnOwnLine,
				message: 'Branching must start on its own line.',
				startRowIndex: 0,
				startColumnIndex: 6,
				endRowIndex: 0,
				endColumnIndex: 9,
			},
		]);
	});
	it('Definition mit Blockrumpf bleibt fehlerfrei', () => {
		expectMultilineHead('f = (value) =>\n\t§test§');
	});
	it('Definition mit Blockrumpf in einem Block bleibt fehlerfrei', () => {
		expectMultilineHead('g = (a: Integer) =>\n\tf = (value) =>\n\t\t§test§\n\tf');
	});
	it('Definition mit Blockrumpf als Feld in mehrzeiligen Klammern bleibt fehlerfrei', () => {
		expectMultilineHead('[\n\tf = (value) =>\n\t\t§test§\n]');
	});
	it('Fehler liegt auf dem Funktionskopf', () => {
		const errors = parseCode('[].map((value) =>\n\t§test§\n)', 'dummy.jul').syntax.errors;
		expect(errors).to.deep.equal([
			{
				code: ErrorCode.blockExpressionNotOnOwnLine,
				message: 'A function with a block body must start on its own line.',
				startRowIndex: 0,
				startColumnIndex: 7,
				endRowIndex: 0,
				endColumnIndex: 17,
			},
		]);
	});
});

//#endregion Mehrzeilige Klammerlisten

//#region Klammerlisten mit Feldern abweichend vom Umbruch

// Ob eine Klammerliste einzeilig oder mehrzeilig ist, entscheidet das Zeichen hinter der öffnenden
// Klammer. Passen die Felder nicht dazu, wird trotzdem jedes Feld geparst und die Abweichung
// gemeldet, damit der Formatter die Liste in die passende Form bringen kann:
// - Mehrzeilige Liste mit mehreren Feldern in einer Zeile (multipleFieldsInRow), einmal je Zeile.
// - Einzeilige Liste mit Feldern in tiefer eingerückten Folgezeilen (inlineFieldsSpanRows), einmal
//   je Folgezeile.
describe('Klammerlisten mit Feldern abweichend vom Umbruch', () => {
	//#region mehrzeilig, mehrere Felder in einer Zeile
	it('alle Felder in einer Zeile', () => {
		expectMultilineHead('[\n\t1 2 3\n]', {
			equivalentTo: '[\n\t1\n\t2\n\t3\n]',
			errors: [{ code: ErrorCode.multipleFieldsInRow, row: 1 }],
		});
	});
	it('alle Felder in einer Zeile, Klammer dahinter', () => {
		expectMultilineHead('f(\n\ta b c)', {
			equivalentTo: 'f(\n\ta\n\tb\n\tc\n)',
			errors: [
				{ code: ErrorCode.multipleFieldsInRow, row: 1 },
				{ code: ErrorCode.closingBracketNotOnOwnLine, row: 1 },
			],
		});
	});
	it('nur eine Zeile mit mehreren Feldern', () => {
		expectMultilineHead('[\n\t1\n\t2 3\n]', {
			equivalentTo: '[\n\t1\n\t2\n\t3\n]',
			errors: [{ code: ErrorCode.multipleFieldsInRow, row: 2 }],
		});
	});
	it('mehrere Zeilen mit mehreren Feldern', () => {
		expectMultilineHead('[\n\t1 2\n\t3 4\n]', {
			equivalentTo: '[\n\t1\n\t2\n\t3\n\t4\n]',
			errors: [
				{ code: ErrorCode.multipleFieldsInRow, row: 1 },
				{ code: ErrorCode.multipleFieldsInRow, row: 2 },
			],
		});
	});
	it('benannte Felder in einer Zeile', () => {
		expectMultilineHead('[\n\ta = 1 b = 2\n]', {
			equivalentTo: '[\n\ta = 1\n\tb = 2\n]',
			errors: [{ code: ErrorCode.multipleFieldsInRow, row: 1 }],
		});
	});
	it('Destructuring mit Namen in einer Zeile', () => {
		expectMultilineHead('(\n\ta b\n) = x', {
			equivalentTo: '(\n\ta\n\tb\n) = x',
			errors: [{ code: ErrorCode.multipleFieldsInRow, row: 1 }],
		});
	});
	it('Folgeausdruck geht nicht verloren', () => {
		expectMultilineHead('x = f(\n\ta b)\ny = 1', {
			errors: [
				{ code: ErrorCode.multipleFieldsInRow, row: 1 },
				{ code: ErrorCode.closingBracketNotOnOwnLine, row: 1 },
			],
			expressionCount: 2,
		});
	});
	it('Funktionsrumpf bleibt beim Rest der Zeile', () => {
		const errors = parseCode('f = () =>\n\ta b', 'dummy.jul').syntax.errors;
		expect(errors.map(error => error.code)).to.deep.equal([ErrorCode.unparsedRestOfRow]);
	});
	//#endregion mehrzeilig, mehrere Felder in einer Zeile

	//#region einzeilig, Felder in Folgezeilen
	it('ein Feld in der Folgezeile', () => {
		expectMultilineHead('x = [a b\n\tc]', {
			equivalentTo: 'x = [a b c]',
			errors: [{ code: ErrorCode.inlineFieldsSpanRows, row: 1 }],
		});
	});
	it('je ein Feld in Folgezeilen, Klammer in eigener Zeile', () => {
		expectMultilineHead('x = [a\n\tb\n\tc\n]', {
			equivalentTo: 'x = [a b c]',
			errors: [
				{ code: ErrorCode.inlineFieldsSpanRows, row: 1 },
				{ code: ErrorCode.inlineFieldsSpanRows, row: 2 },
			],
		});
	});
	it('Argumentliste mit Feld in der Folgezeile', () => {
		expectMultilineHead('f(a\n\tb)', {
			equivalentTo: 'f(a b)',
			errors: [{ code: ErrorCode.inlineFieldsSpanRows, row: 1 }],
		});
	});
	it('einzeilig, Folgeausdruck geht nicht verloren', () => {
		expectMultilineHead('x = [a\n\tb]\ny = 1', {
			errors: [{ code: ErrorCode.inlineFieldsSpanRows, row: 1 }],
			expressionCount: 2,
		});
	});
	it('offene Klammer über einer Zeile gleicher Ebene bleibt fehlende Klammer', () => {
		expectMultilineHead('x = [a\ny = 1', {
			errors: [{ code: ErrorCode.closingBracketMissing, row: 0 }],
			expressionCount: 2,
		});
	});
	it('mehrzeiliges Feld mitten in einzeiliger Liste bleibt fehlerfrei', () => {
		expectMultilineHead('x = f(a [\n\tb\n] c)');
	});
	// Entsteht, wenn der Umbruch hinter der öffnenden Klammer mit Entf gelöscht wird: Die
	// Einrückung der Folgezeile rückt hinter die Klammer.
	it('Tab hinter der öffnenden Klammer, Felder in Folgezeilen', () => {
		expectMultilineHead('x = [\ta\n\tb\n]', {
			equivalentTo: 'x = [a b]',
			errors: [
				{ code: ErrorCode.whitespaceAfterOpeningBracket, row: 0 },
				{ code: ErrorCode.inlineFieldsSpanRows, row: 1 },
			],
		});
	});
	it('Leerzeichen hinter der öffnenden Klammer', () => {
		expectMultilineHead('x = f( a b)', {
			equivalentTo: 'x = f(a b)',
			errors: [{ code: ErrorCode.whitespaceAfterOpeningBracket, row: 0 }],
		});
	});
	//#endregion einzeilig, Felder in Folgezeilen
});

//#endregion Klammerlisten mit Feldern abweichend vom Umbruch

//#region Branching als Anweisung und _

/**
 * Erwartet genau diese Codes, in dieser Reihenfolge, je mit Zeile und Spalte des Beginns.
 */
const expectErrorStarts = reportAtCaller((code: string, expected: [code: ErrorCode, row: number, column: number][]) => {
	const errors = parseCode(code, 'dummy.jul').syntax.errors;
	expect(errors.map(error => [error.code, error.startRowIndex, error.startColumnIndex])).to.deep.equal(expected);
});

/** Der Wert der ersten Definition der Datei, eine Funktion. */
function getFirstFunction(code: string): ParseFunctionLiteral {
	const parsed = parseCode(code, 'dummy.jul');
	expect(parsed.syntax.errors).to.deep.equal([]);
	return (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
}

describe('Branching als Anweisung', () => {
	/** Die Funktion der ersten Definition hat als Rumpf genau ein Branching. */
	const getSingleBranching = (code: string): ParseBranching => {
		const functionLiteral = getFirstFunction(code);
		expect(functionLiteral.body).to.have.length(1);
		return functionLiteral.body[0] as ParseBranching;
	};

	it('der Rest hinter dem Branching wird sein letzter Branch', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\ty = 2\n\ty');
		expect(branching.branches).to.have.length(2);
		const rest = branching.branches[1] as ParseFunctionLiteral;
		expect(rest.isRestOfBlock).to.equal(true);
		expect(rest.body.map(expression => expression.type)).to.deep.equal(['definition', 'reference']);
	});
	it('das Branching umfasst den Rest', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\ty = 2\n\ty');
		expect([branching.endRowIndex, branching.endColumnIndex]).to.deep.equal([4, 2]);
	});
	it('die Parameter des Rests liegen in Spalte 0 seiner ersten Zeile', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\ty = 2\n\ty');
		const params = (branching.branches[1] as ParseFunctionLiteral).params;
		expect([params.startRowIndex, params.startColumnIndex, params.endRowIndex, params.endColumnIndex]).to.deep.equal([3, 0, 3, 0]);
	});
	it('die Definitionen des Rests stehen in seiner Symboltabelle', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\ty = 2\n\ty');
		expect(Object.keys((branching.branches[1] as ParseFunctionLiteral).symbols)).to.deep.equal(['y']);
	});
	it('ein Branching im Rest bekommt wieder den Rest dahinter', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\tx ?\n\t\t[1] => 2\n\t3');
		const innerBranching = (branching.branches[1] as ParseFunctionLiteral).body[0] as ParseBranching;
		expect(innerBranching.branches).to.have.length(2);
		expect((innerBranching.branches[1] as ParseFunctionLiteral).isRestOfBlock).to.equal(true);
	});
	it('ein Branching am Ende des Rumpfs bekommt keinen Rest', () => {
		const branching = getSingleBranching('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1');
		expect(branching.branches).to.have.length(1);
	});
	it('ein zugewiesenes Branching bekommt keinen Rest', () => {
		const functionLiteral = getFirstFunction('f = (x: Integer) =>\n\ty = x ?\n\t\t[0] => 1\n\t\t() => 2\n\ty');
		expect(functionLiteral.body).to.have.length(2);
	});
	it('catchAll in einem Branching als Anweisung', () => {
		expectErrorStarts('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\t\t() => 2', []);
	});
	it('Branching als Anweisung auf oberster Ebene', () => {
		expectErrorStarts('1 ?\n\t[1] => 2', [
			[ErrorCode.statementBranchingAtTopLevel, 0, 0],
		]);
	});
	it('_ = … ? auf oberster Ebene', () => {
		expectErrorStarts('_ = 1 ?\n\t[1] => 2\n\t() => 3', []);
	});
	it('Funktionsliteral als Anweisung mitten im Rumpf', () => {
		expectErrorStarts('f = (x: Integer) =>\n\tx ?\n\t\t[0] => 1\n\t[1] => 2\n\tx', [
			[ErrorCode.unusedFunctionLiteral, 3, 1],
		]);
	});
	it('Funktionsliteral als letzter Ausdruck ist das Ergebnis', () => {
		expectErrorStarts('f = (x: Integer) =>\n\tg = 1\n\t(y: Integer) => y', []);
	});
});

/** Der Wert der ersten Definition, ohne Parserfehler. */
function getFirstValue(code: string): ParseValueExpression | undefined {
	const parsed = parseCode(code, 'dummy.jul');
	expect(parsed.syntax.errors).to.deep.equal([]);
	return (parsed.syntax.expressions![0] as ParseSingleDefinition).value;
}

/** Die Argumente vor dem ? sind dieselben wie die eines Aufrufs mit der Argumentliste callArguments. */
const expectBranchingArguments = reportAtCaller((code: string, callArguments: string) => {
	const branching = getFirstValue(code) as ParseBranching;
	expect(branching.type).to.equal('branching');
	const call = getFirstValue(`_ = f${callArguments}`) as ParseFunctionCall;
	expect(stripIds(stripPositions(branching.args))).to.deep.equal(stripIds(stripPositions(call.arguments)));
});

/** Die Ids hängen von der Zahl der Knoten davor ab, ein Aufruf hat einen mehr. */
function stripIds(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stripIds);
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value)
			.filter(([key]) => key !== 'id')
			.map(([key, child]) => [key, stripIds(child)]));
	}
	return value;
}

describe('Branching mit ? am Zeilenende', () => {
	//#region Argumente
	it('ein Ausdruck ohne Klammer ist genau ein Argument', () => {
		expectBranchingArguments('_ = x ?\n\t() => 1', '(x)');
	});
	it('eine runde Klammer ist die Argumentliste', () => {
		expectBranchingArguments('_ = (a b) ?\n\t() => 1', '(a b)');
	});
	it('eine eckige Klammer ist ein Argument', () => {
		expectBranchingArguments('_ = [a b] ?\n\t() => 1', '([a b])');
	});
	it('eine leere runde Klammer ist keine Argumente', () => {
		expectBranchingArguments('_ = () ?\n\t() => 1', '()');
	});
	it('Spread in der Argumentliste', () => {
		expectBranchingArguments('_ = (...xs) ?\n\t() => 1', '(...xs)');
	});
	it('benannte Argumente', () => {
		expectBranchingArguments('_ = (a = 1 b = 2) ?\n\t() => 1', '(a = 1 b = 2)');
	});
	it('eine Aufrufkette ist ein Argument', () => {
		expectBranchingArguments('_ = xs.filter(f).length() ?\n\t() => 1', '(xs.filter(f).length())');
	});
	it('ein Argument über mehrere Zeilen endet mit ) ?', () => {
		expectBranchingArguments('_ = and(\n\ta\n\tb\n) ?\n\t() => 1', '(and(a b))');
	});
	//#endregion Argumente
	//#region Reichweite
	it('das ? reicht bis zum =', () => {
		expect(getFirstValue('a = b.c() ?\n\t() => 1')?.type).to.equal('branching');
	});
	it('das ? reicht bis zum =>', () => {
		const functionLiteral = getFirstValue('f = (x: Integer) => x ?\n\t() => 1') as ParseFunctionLiteral;
		expect(functionLiteral.body.map(expression => expression.type)).to.deep.equal(['branching']);
	});
	it('das ? reicht bis zum : eines Typguards', () => {
		const parsed = parseCode('T = [\n\ta: TypeOf(x) :?\n\t\t[Integer] => Integer\n]', 'dummy.jul');
		const field = ((parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseDictionaryTypeLiteral).fields[0] as ParseSingleDictionaryTypeField;
		expect(field.typeGuard?.type).to.equal('typeBranching');
	});
	it('Typ-Branching mit :? am Zeilenende', () => {
		const functionLiteral = getFirstValue('f = (x: Integer)\n\t->\n\t\tTypeOf(x) :?\n\t\t\t[1] => 2\n\t=> x') as ParseFunctionLiteral;
		expect(functionLiteral.returnType?.type).to.equal('typeBranching');
	});
	it('das ? eines optionalen Felds bleibt beim Feld', () => {
		expectErrorStarts('T = [b?: Integer]', []);
	});
	//#endregion Reichweite
	//#region Fehler
	it('? vor den Argumenten', () => {
		expectErrorStarts('_ = ?(x)\n\t() => 1', [
			[ErrorCode.prefixBranching, 0, 4],
		]);
	});
	it(':? vor den Argumenten', () => {
		expectErrorStarts('f = (x: Integer)\n\t->\n\t\t:?(TypeOf(x))\n\t\t\t[1] => 2\n\t=> x', [
			[ErrorCode.prefixBranching, 2, 2],
		]);
	});
	it('? ohne Leerzeichen davor', () => {
		expectErrorStarts('_ = x?\n\t() => 1', [
			[ErrorCode.operatorSpacing, 0, 5],
		]);
	});
	it('? mitten in der Zeile', () => {
		expectErrorStarts('_ = x ? y', [
			[ErrorCode.branchingNotAtEndOfRow, 0, 6],
		]);
	});
	it('? hinter einer mehrzeiligen Aufrufkette', () => {
		expectErrorStarts('_ = xs\n\t.filter(f)\n\t.length() ?\n\t() => 1', [
			[ErrorCode.branchingAfterMultilineChain, 2, 11],
		]);
	});
	it('? hinter einem mehrzeiligen Argument einer Kette', () => {
		expectErrorStarts('_ = xs.filter(\n\tf\n) ?\n\t() => 1', []);
	});
	//#endregion Fehler
});

describe('_', () => {
	it('_ als Definition bindet nichts', () => {
		expect(Object.keys(getFirstFunction('f = () =>\n\t_ = log(1)\n\t2').symbols)).to.deep.equal([]);
	});
	it('_ mehrfach im selben Rumpf', () => {
		expectErrorStarts('f = () =>\n\t_ = log(1)\n\t_ = log(2)\n\t3', []);
	});
	it('_ mehrfach in einer Parameterliste', () => {
		expectErrorStarts('f = (_ _ c: Integer) => c', []);
	});
	it('_ als Parameter bindet nichts', () => {
		expect(Object.keys(getFirstFunction('f = (_ index: Integer) => index').symbols)).to.deep.equal(['index']);
	});
	it('_ im Destructuring bindet nichts', () => {
		expect(Object.keys(getFirstFunction('f = () =>\n\t(_ b) = [1 2]\n\tb').symbols)).to.deep.equal(['b']);
	});
	it('_ = … als letzter Ausdruck eines Rumpfs', () => {
		expectErrorStarts('f = () =>\n\t_ = log(1)', [
			[ErrorCode.discardAsResult, 1, 1],
		]);
	});
	it('_ = … als letzter Ausdruck der Datei', () => {
		expectErrorStarts('_ = log(1)', []);
	});
	it('_a ist kein gültiger Name', () => {
		expect(parseCode('_a = 1', 'dummy.jul').syntax.errors.map(error => error.code)).to.include(ErrorCode.invalidName);
	});
	it('ein Dictionary-Feld _ ist ein Schlüssel', () => {
		expectErrorStarts('x = [_ = 1]', []);
	});
});

//#endregion Branching als Anweisung und _

//#region Leerzeichen um : und =

describe('Leerzeichen um : und =', () => {
	it('fehlendes Leerzeichen nach :', () => {
		expectErrorStarts('f = (a:Text) => 1', [
			[ErrorCode.operatorSpacing, 0, 6],
		]);
	});
	it('Leerzeichen vor : statt danach', () => {
		expectErrorStarts('f = (a :Text) => 1', [
			[ErrorCode.operatorSpacing, 0, 6],
		]);
	});
	it('Leerzeichen vor und nach :', () => {
		expectErrorStarts('f = (a : Text) => 1', [
			[ErrorCode.operatorSpacing, 0, 6],
		]);
	});
	it('zwei Leerzeichen nach :', () => {
		expectErrorStarts('f = (a:  Text) => 1', [
			[ErrorCode.operatorSpacing, 0, 6],
		]);
	});
	it('der Typ hinter : ohne Leerzeichen wird trotzdem geparst', () => {
		const parsed = parseCode('f = (a:Text) => 1', 'dummy.jul');
		const functionLiteral = (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
		const params = functionLiteral.params as ParseParameterFields;
		const typeGuard = params.singleFields[0]!.typeGuard as ParseReference;
		expect(typeGuard.name.name).to.equal('Text');
	});
	it('= ohne Leerzeichen', () => {
		expectErrorStarts('x=1', [
			[ErrorCode.operatorSpacing, 0, 1],
		]);
	});
	it('= ohne Leerzeichen danach', () => {
		expectErrorStarts('x =1', [
			[ErrorCode.operatorSpacing, 0, 1],
		]);
	});
	it('= ohne Leerzeichen davor', () => {
		expectErrorStarts('x= 1', [
			[ErrorCode.operatorSpacing, 0, 1],
		]);
	});
	it('= ohne Leerzeichen im Dictionary', () => {
		expectErrorStarts('x = [a=1]', [
			[ErrorCode.operatorSpacing, 0, 6],
		]);
	});
	it('== ist kein = mit falschen Leerzeichen', () => {
		const codes = parseCode('x == 1', 'dummy.jul').syntax.errors.map(error => error.code);
		expect(codes).to.not.include(ErrorCode.operatorSpacing);
	});
});

describe('Leerzeichen um Pfeile', () => {
	it('fehlendes Leerzeichen nach =>', () => {
		expectErrorStarts('f = (a) =>1', [
			[ErrorCode.operatorSpacing, 0, 7],
		]);
	});
	it('fehlendes Leerzeichen vor =>', () => {
		expectErrorStarts('f = (a)=> 1', [
			[ErrorCode.operatorSpacing, 0, 7],
		]);
	});
	it('=> ohne Leerzeichen', () => {
		expectErrorStarts('f = (a)=>1', [
			[ErrorCode.operatorSpacing, 0, 7],
		]);
	});
	it('zwei Leerzeichen vor =>', () => {
		expectErrorStarts('f = (a)  => 1', [
			[ErrorCode.operatorSpacing, 0, 7],
		]);
	});
	it('fehlendes Leerzeichen vor => am Zeilenende', () => {
		expectErrorStarts('f = (a)=>\n\t1', [
			[ErrorCode.operatorSpacing, 0, 7],
		]);
	});
	it('der Rumpf hinter => ohne Leerzeichen wird trotzdem geparst', () => {
		const parsed = parseCode('f = (a)=>1', 'dummy.jul');
		const functionLiteral = (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionLiteral;
		expect(functionLiteral.body.map(expression => expression.type)).to.deep.equal(['integer']);
	});
	it('fehlendes Leerzeichen vor => im Branching', () => {
		expectErrorStarts('x = 1 ?\n\t[1]=> 2', [
			[ErrorCode.operatorSpacing, 1, 4],
		]);
	});
	it('fehlendes Leerzeichen nach => im Branching', () => {
		expectErrorStarts('x = 1 ?\n\t[1] =>2', [
			[ErrorCode.operatorSpacing, 1, 4],
		]);
	});
	it('fehlendes Leerzeichen nach => in der Pfeilzeile', () => {
		expectErrorStarts('f = (a: Integer)\n\t=>a', [
			[ErrorCode.operatorSpacing, 1, 1],
		]);
	});
	it(':> ohne Leerzeichen', () => {
		expectErrorStarts('F = [Text]:>Boolean', [
			[ErrorCode.operatorSpacing, 0, 10],
		]);
	});
	it('fehlendes Leerzeichen nach :>', () => {
		expectErrorStarts('F = [Text] :>Boolean', [
			[ErrorCode.operatorSpacing, 0, 10],
		]);
	});
	it('fehlendes Leerzeichen vor ->', () => {
		expectErrorStarts('F = [Text]-> Boolean', [
			[ErrorCode.operatorSpacing, 0, 10],
		]);
	});
	it('fehlendes Leerzeichen nach ~>', () => {
		expectErrorStarts('F = [Text] ~>Boolean', [
			[ErrorCode.operatorSpacing, 0, 10],
		]);
	});
	it('der Rückgabetyp hinter :> ohne Leerzeichen wird trotzdem geparst', () => {
		const parsed = parseCode('F = [Text]:>Boolean', 'dummy.jul');
		const functionType = (parsed.syntax.expressions![0] as ParseSingleDefinition).value as ParseFunctionTypeLiteral;
		expect((functionType.returnType as ParseReference).name.name).to.equal('Boolean');
	});
});

//#endregion Leerzeichen um : und =

//#region Rest der Zeile

/**
 * Erwartet genau einen unparsedRestOfRow-Fehler mit dieser Meldung und diesem Bereich.
 */
const expectRestOfRowError = reportAtCaller((
	code: string,
	[message, row, startColumn, endColumn]: [message: string, row: number, startColumn: number, endColumn: number],
) => {
	const errors = parseCode(code, 'dummy.jul').syntax.errors
		.filter(error => error.code === ErrorCode.unparsedRestOfRow)
		.map(error => [error.message, error.startRowIndex, error.startColumnIndex, error.endColumnIndex]);
	expect(errors).to.deep.equal([[message, row, startColumn, endColumn]]);
});

describe('Rest der Zeile', () => {
	it('zweiter Ausdruck in der Zeile', () => {
		expectRestOfRowError('x = 1 2', [`Unexpected ' '. Expected end of row.`, 0, 5, 7]);
	});
	it('Infix-Operator', () => {
		expectRestOfRowError('x = a+b', [`Unexpected '+'. Expected end of row.`, 0, 5, 7]);
	});
	it('Semikolon am Zeilenende', () => {
		expectRestOfRowError('x = 1;', [`Unexpected ';'. Expected end of row.`, 0, 5, 6]);
	});
	it('zweiter Aufruf in der Zeile', () => {
		expectRestOfRowError('x = f(1) g(2)', [`Unexpected ' '. Expected end of row.`, 0, 8, 13]);
	});
	it('Leerzeichen am Zeilenende', () => {
		expectRestOfRowError('x = 1 ', [`Unexpected ' '. Expected end of row.`, 0, 5, 6]);
	});
	it('Rest hinter dem Rumpf einer Pfeilzeile', () => {
		expectRestOfRowError('f = (a: Integer)\n\t=> a b', [`Unexpected ' '. Expected end of row.`, 1, 5, 7]);
	});
});

//#endregion Rest der Zeile

describe('Parser default-Export', () => {
	const expectHasDefaultExport = reportAtCaller((code: string, filePath: string, hasDefaultExport: boolean) => {
		expect(parseCode(code, filePath).hasDefaultExport).to.equal(hasDefaultExport);
	});

	it('.jul ohne Definition exportiert den letzten Ausdruck', () => expectHasDefaultExport('log(1)\n5', 'a.jul', true));
	it('.jul mit Definition exportiert die Definitionen', () => expectHasDefaultExport('log(1)\na = 5', 'a.jul', false));
	it('leere .jul hat keinen default-Export', () => expectHasDefaultExport('', 'a.jul', false));
	// Ein Destructuring hat keinen Wert, den die Datei liefern könnte.
	it('.jul, die mit einem Destructuring endet, hat keinen default-Export', () => expectHasDefaultExport('(a) = import(§./b.jul§)', 'a.jul', false));
	it('.jul mit Destructuring und Wert danach exportiert den Wert', () => expectHasDefaultExport('(a) = import(§./b.jul§)\na', 'a.jul', true));
	it('JSON mit {} hat einen default-Export', () => expectHasDefaultExport('{}', 'a.json', true));
	it('yaml hat einen default-Export', () => expectHasDefaultExport('a: b', 'a.yaml', true));
});

//#region Mehrzeilige Aufrufkette

const expectChain = reportAtCaller((code: string, { equivalentTo, errors, check }: {
	/** Gleiche AST-Struktur wie diese Form, Positionen und parent ausgenommen. */
	equivalentTo?: string;
	/** Genau diese Fehler, je Code, Zeile und Spalte des Beginns. */
	errors?: [code: ErrorCode, row: number, column: number][];
	/** Zusätzliche Prüfung am ersten Ausdruck. */
	check?: (expression: ParseExpression) => void;
} = {}) => {
	const parsed = parseCode(code, 'dummy.jul').syntax;
	expect(parsed.errors.map(error => [error.code, error.startRowIndex, error.startColumnIndex])).to.deep.equal(errors ?? []);
	if (equivalentTo !== undefined) {
		const equivalent = parseCode(equivalentTo, 'dummy.jul').syntax;
		expect(equivalent.errors, 'Entsprechung muss fehlerfrei sein').to.deep.equal([]);
		expect(stripPositions(parsed.expressions)).to.deep.equal(stripPositions(equivalent.expressions));
	}
	if (check) {
		check(parsed.expressions![0]!);
	}
});

/** Namen der Infix-Aufrufe einer Kette, vom ersten bis zum letzten Glied. */
function chainFunctionNames(expression: ParseValueExpression | undefined): (string | undefined)[] {
	const names: (string | undefined)[] = [];
	let current = expression;
	while (current?.type === 'functionCall' && current.prefixArgument) {
		const functionExpression = current.functionExpression;
		names.unshift(functionExpression?.type === 'reference' ? functionExpression.name.name : undefined);
		current = current.prefixArgument;
	}
	return names;
}

describe('Mehrzeilige Aufrufkette', () => {
	it('drei Glieder', () => {
		expectChain('x = arr\n\t.filter(a)\n\t.filter(b)\n\t.map(c)', {
			equivalentTo: 'x = arr.filter(a).filter(b).map(c)',
		});
	});
	it('Positionen reichen über die Zeilen', () => {
		expectChain('x = arr\n\t.filter(a)\n\t.map(b)', {
			check: expression => {
				const value = definedValue(expression);
				expect([value.startRowIndex, value.startColumnIndex, value.endRowIndex, value.endColumnIndex]).to.deep.equal([0, 4, 2, 8]);
			},
		});
	});
	it('Definition im Funktionsrumpf', () => {
		expectChain('f = (arr) =>\n\tx = arr\n\t\t.filter(a)\n\t\t.map(b)\n\tx', {
			equivalentTo: 'f = (arr) =>\n\tx = arr.filter(a).map(b)\n\tx',
		});
	});
	it('letzte Zeile eines Funktionsrumpfs', () => {
		expectChain('f = (arr) =>\n\tarr\n\t\t.filter(a)', {
			equivalentTo: 'f = (arr) =>\n\tarr.filter(a)',
		});
	});
	it('Basis mit Verschachtelung und Aufruf, Glied mit Verschachtelung', () => {
		expectChain('x = load(p)/items\n\t.find(isMain)/name\n\t.length()', {
			equivalentTo: 'x = load(p)/items.find(isMain)/name.length()',
		});
	});
	it('Kommentarzeile zwischen zwei Gliedern', () => {
		expectChain('x = arr\n\t.filter(a)\n\t# .filter(b)\n\t.map(c)', {
			equivalentTo: 'x = arr.filter(a).map(c)',
		});
	});
	it('Kommentarzeile hinter dem letzten Glied gehört zum Block', () => {
		expectChain('x = arr\n\t.filter(a)\n# Beschreibung\ny = 1', {
			equivalentTo: 'x = arr.filter(a)\n# Beschreibung\ny = 1',
		});
	});
	it('Leerzeile hinter dem letzten Glied beendet die Kette', () => {
		expectChain('x = arr\n\t.filter(a)\n\ny = 1', {
			equivalentTo: 'x = arr.filter(a)\n\ny = 1',
		});
	});
	it('mehrzeiliges Argument mit folgendem Glied', () => {
		expectChain('x = arr\n\t.map(\n\t\t(v) =>\n\t\t\tv\n\t)\n\t.filter(b)', {
			equivalentTo: 'x = arr.map(\n\t(v) =>\n\t\tv\n).filter(b)',
		});
	});
	it('Basis über mehrere Zeilen', () => {
		expectChain('x = [\n\t1\n]\n\t.map(f)', {
			equivalentTo: 'x = [\n\t1\n].map(f)',
		});
	});
	it('Feld einer mehrzeiligen Liste', () => {
		expectChain('x = [\n\tarr\n\t\t.filter(a)\n\tb\n]', {
			equivalentTo: 'x = [\n\tarr.filter(a)\n\tb\n]',
		});
	});
	it('Rumpf eines Branchs', () => {
		expectChain('f = (v) =>\n\tv ?\n\t\t(a: Integer) => a\n\t\t\t.add(1)\n\t\t(a: Text) => a', {
			equivalentTo: 'f = (v) =>\n\tv ?\n\t\t(a: Integer) => a.add(1)\n\t\t(a: Text) => a',
		});
	});
	it('in einer einzeiligen Argumentliste', () => {
		expectChain('x = f(arr\n\t.filter(a)\n\t.map(b))', {
			equivalentTo: 'x = f(arr.filter(a).map(b))',
		});
	});
	it('Spread in der Folgezeile einer mehrzeiligen Liste bleibt ein Feld', () => {
		expectChain('x = [\n\ta\n\t...b\n]', {
			check: expression => {
				expect(argumentCount(definedValue(expression) as BracketedExpression)).to.equal(2);
			},
		});
	});

	//#region Fehler
	it('Glied in der Zeile der Basis', () => {
		expectChain('x = arr.filter(a)\n\t.map(b)', {
			errors: [[ErrorCode.multipleChainLinksInRow, 0, 7]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('zwei Glieder in einer Folgezeile', () => {
		expectChain('x = arr\n\t.filter(a).map(b)', {
			errors: [[ErrorCode.multipleChainLinksInRow, 1, 11]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('Glied auf der Ebene des Ausdrucks hängt am Ausdruck', () => {
		expectChain('f = (arr) =>\n\tx = arr\n\t.filter(a)\n\tx', {
			errors: [[ErrorCode.chainLinkIndentation, 2, 0]],
			check: expression => {
				const body = (definedValue(expression) as ParseFunctionLiteral).body!;
				expect(body.length).to.equal(2);
				expect(chainFunctionNames((body[0] as ParseSingleDefinition).value)).to.deep.equal(['filter']);
			},
		});
	});
	it('Glied zwei Ebenen tiefer', () => {
		expectChain('x = arr\n\t\t.filter(a)', {
			errors: [[ErrorCode.chainLinkIndentation, 1, 0]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter']),
		});
	});
	it('Kommentarzeile auf falscher Tiefe zwischen zwei Gliedern', () => {
		expectChain('x = arr\n\t.filter(a)\n# c\n\t.map(b)', {
			errors: [[ErrorCode.chainLinkIndentation, 2, 0]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('Leerzeile zwischen zwei Gliedern', () => {
		expectChain('x = arr\n\t.filter(a)\n\n\t.map(b)', {
			errors: [[ErrorCode.emptyRowInChain, 2, 0]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('Leerzeile und Kommentarzeile zwischen zwei Gliedern', () => {
		expectChain('x = arr\n\t.filter(a)\n\n\t# c\n\t.map(b)', {
			errors: [[ErrorCode.emptyRowInChain, 2, 0]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('Glied als erste Zeile eines Funktionsrumpfs', () => {
		expectChain('f = (arr) =>\n\t.filter(a)\n\tarr', {
			errors: [[ErrorCode.chainLinkWithoutExpression, 1, 1]],
		});
	});
	it('Glied unter einem Branching', () => {
		expectChain('f = (v) =>\n\tv ?\n\t\t.add(1)\n\t\t(a: Integer) => a', {
			errors: [[ErrorCode.chainLinkWithoutExpression, 2, 2]],
		});
	});
	it('Glied flacher als der Ausdruck darüber', () => {
		expectChain('f = (v) =>\n\tv ?\n\t\t(a: Integer) =>\n\t\t\ta\n\t\t.add(1)', {
			errors: [[ErrorCode.chainLinkWithoutExpression, 4, 2]],
		});
	});
	it('mehrzeilige Argumentliste ohne schließende Klammer, danach ein Glied', () => {
		expectChain('x = arr\n\t.map(\n\t\ta\n\t.filter(b)', {
			// Die Meldung kommt aus der mehrzeiligen Klammerliste, die eine fehlende Klammer noch
			// nicht als solche erkennt. Hier zählt, dass sie nur einmal kommt und die Kette weiterläuft.
			errors: [[ErrorCode.unexpectedCharacter, 3, 1]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['map', 'filter']),
		});
	});
	it('Glied ohne Argumentliste am Zeilenende', () => {
		expectChain('x = a.filter', {
			errors: [[ErrorCode.chainLinkArgumentsMissing, 0, 6]],
		});
	});
	it('Glied ohne Argumentliste, Kette läuft weiter', () => {
		expectChain('x = a.filter.map(b)', {
			errors: [[ErrorCode.chainLinkArgumentsMissing, 0, 6]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('Glied ohne Argumentliste in einer Folgezeile', () => {
		expectChain('x = arr\n\t.filter\n\t.map(b)', {
			errors: [[ErrorCode.chainLinkArgumentsMissing, 1, 2]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal(['filter', 'map']),
		});
	});
	it('beim Tippen: Punkt ohne Namen in einer Folgezeile', () => {
		expectChain('x = arr\n\t.', {
			errors: [[ErrorCode.invalidName, 1, 2]],
			check: expression => expect(chainFunctionNames(definedValue(expression))).to.deep.equal([undefined]),
		});
	});
	//#endregion Fehler
});

//#endregion Mehrzeilige Aufrufkette
